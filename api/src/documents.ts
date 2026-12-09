import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnApplicationShutdown, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { createDemoBatch } from './demo';
import { filingSchema, inboxes, matchedPatientIdentifiers, matches, missingReportMetadata, routing, shortSubject, suggestPatients,
  type Document, type Extraction, type Filing, type Folder, type Status } from './domain';
import { extract, extractionDebugEnabled } from './extractor';
import type { HighlightDebugEvent, IdentityHighlight } from './evidence';
import { closeLocalDatabase, demoEnabled, getFile, loadState, putFile, readHostedWorkspace, removeFile, saveState, supabase, unreferencedFiles, type State } from './store';

export const maxFileSize = 12 * 1024 * 1024;
export interface Upload { originalname: string; buffer: Buffer }
const zipType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const time = () => new Date().toISOString();
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const pdfType = 'application/pdf';

function identify({ originalname, buffer }: Upload) {
  if (!buffer.length || buffer.length > maxFileSize) throw new BadRequestException('Each document must be 1 byte to 12 MB.');
  if (buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) return pdfType;
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (/\.docx$/i.test(originalname) && buffer.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) return zipType;
  throw new BadRequestException('Upload a PDF, DOCX, JPEG, or PNG document.');
}

function documentById(state: State, id: string) {
  const document = state.documents.find(item => item.id === id);
  if (!document) throw new NotFoundException('Document not found.');
  return document;
}

function record(document: Document, actor: string, action: string, status?: Status) {
  document.activity.push({ at: time(), actor, action });
  document.revision++;
  if (status) document.status = status;
}

function trash(document: Document, actor: string, action: string) {
  document.previousStatus = document.status;
  record(document, actor, action, 'trash');
}

function reviewIssues(document: Document, fields: Filing, state: State) {
  const patient = state.patients.find(item => item.id === fields.patientId);
  const auto = matches(document.extraction, state.patients, state.doctors, document.patientContact);
  const reasons: string[] = [];
  const accepted = fields.acceptedPatientRecommendation && suggestPatients(document.extraction, state.patients, document.patientContact)
    .some(recommendation => recommendation.patientId === fields.patientId);
  if (fields.acceptedPatientRecommendation && !accepted && fields.patientId !== auto.patientId) {
    reasons.push('The patient recommendation changed. Review the patient again.');
  } else if (!patient || (!accepted && (!patient.dob || (patient.id !== auto.patientId &&
    (patient.dob !== fields.verifiedDob || !fields.overrideReason))))) {
    reasons.push('Select a patient and verify their date of birth. A manual match requires a reason.');
  }
  if ((fields.inbox === inboxes[0] || fields.doctorId) && !state.doctors.some(doctor => doctor.id === fields.doctorId)) {
    reasons.push('Select a GP from the practice directory.');
  }
  reasons.push(...missingReportMetadata(fields));
  if (document.extraction?.multipleDocuments && !fields.singleDocumentConfirmed) {
    reasons.push('Split the document or confirm that it belongs to one patient and one filing item.');
  }
  return reasons;
}

function importReadiness(document: Document, state: State): { fields?: Filing; reasons: string[] } {
  if (document.status === 'approved' && document.filing) {
    const reasons = reviewIssues(document, document.filing, state);
    return { fields: reasons.length ? undefined : document.filing, reasons };
  }
  if (document.status !== 'review' || !document.extraction) return { reasons: [] };

  const fields = document.extraction;
  const route = routing(fields.category);
  const ids = matches(fields, state.patients, state.doctors, document.patientContact);
  const reasons: string[] = [];
  if (fields.multipleDocuments) reasons.push('Multiple filing items need review.');
  if (!ids.patientId) reasons.push(fields.patientName
    ? 'Confirm the patient against the practice directory.'
    : 'Patient identity was not extracted.');
  if (!fields.subject?.trim()) reasons.push('Subject is required.');
  reasons.push(...missingReportMetadata(fields));
  if (!route) reasons.push('Category is required.');
  if ((route?.inbox === inboxes[0] || fields.gpName?.trim()) && !ids.doctorId) {
    reasons.push('Verify the receiving GP against the practice directory.');
  }
  if (reasons.length || !route) return { reasons };
  const parsed = filingSchema.safeParse({ ...fields, ...ids, subject: shortSubject(fields.subject), folder: document.folderOverride ?? route.folder });
  if (!parsed.success) return { reasons: ['One or more filing fields need correction.'] };
  return { fields: { ...parsed.data, inbox: route.inbox }, reasons };
}

function fileDocuments(documents: Document[], actor: string) {
  // The filing receipt and queue update commit together.
  return documents.map(document => {
    if (!document.receipt) {
      document.receipt = {
        id: 'SAM-' + document.id.slice(0, 8).toUpperCase(), filedAt: time(),
        filedBy: actor, target: 'Samantha', fields: document.filing!,
      };
      record(document, actor, 'Document imported', 'filed');
    }
    return { documentId: document.id, ...document.receipt };
  });
}

@Injectable()
export class Documents implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(Documents.name);
  private state!: State;
  private version: number | null = null;
  private changes: Promise<unknown> = Promise.resolve();
  private refreshInFlight?: Promise<void>;
  private working = false;

  async onModuleInit() {
    ({ state: this.state, version: this.version } = await loadState());
    if (this.state.documents.some(document => document.status === 'processing')) {
      await this.change(state => {
        state.documents.filter(document => document.status === 'processing')
          .forEach(document => record(document, 'system', 'Recovered interrupted extraction', 'queued'));
      });
    }
    this.startWorker();
  }

  async onApplicationShutdown() {
    await this.changes;
    await closeLocalDatabase();
  }

  private async reloadHosted() {
    if (!supabase) return;
    this.refreshInFlight ??= readHostedWorkspace().then(snapshot => {
      if (!snapshot) throw new Error('Supabase workspace is not initialized.');
      this.state = snapshot.state;
      this.version = snapshot.version;
    }).catch(error => {
      this.log.warn(error instanceof Error ? error.message : 'Supabase workspace unavailable.');
      throw new ServiceUnavailableException('Could not read the current Supabase workspace.');
    }).finally(() => { this.refreshInFlight = undefined; });
    await this.refreshInFlight;
  }

  async refreshHosted() {
    if (!supabase) return;
    await this.changes;
    await this.reloadHosted();
    this.startWorker();
  }

  private change<T>(apply: (state: State, newFiles: string[]) => T | Promise<T>): Promise<T> {
    const task = this.changes.then(async () => {
      await this.reloadHosted();
      const previous = this.state;
      const state = structuredClone(previous);
      const newFiles: string[] = [];
      try {
        const result = await apply(state, newFiles);
        this.version = await saveState(state, this.version, previous);
        this.state = state;
        return result;
      } catch (error) {
        await Promise.allSettled((await unreferencedFiles(newFiles)).map(removeFile));
        throw error;
      }
    });
    this.changes = task.catch(() => undefined);
    return task;
  }

  list() {
    return this.state.documents.map(document => {
      const readiness = importReadiness(document, this.state);
      const { fieldEvidence, identityHighlights, patientContact, ...summary } = document;
      const directoryMatches = matches(document.extraction, this.state.patients, this.state.doctors, patientContact);
      const patientCandidates = !directoryMatches.patientId && !document.filing?.patientId && ['review', 'approved', 'failed'].includes(document.status)
        ? suggestPatients(document.extraction, this.state.patients, patientContact) : [];
      return {
        ...summary,
        displaySubject: shortSubject(document.filing?.subject ?? document.extraction?.subject),
        matches: directoryMatches,
        patientCandidates,
        patientIdentifierMatches: document.extraction ? matchedPatientIdentifiers(document.extraction, this.state.patients, patientContact) : {},
        verified: Boolean(readiness.fields),
        reviewReasons: readiness.reasons,
      };
    });
  }

  directory() {
    return {
      patients: this.state.patients.map(({ id, name, dob, source }) => ({ id, name, dob, source })),
      doctors: this.state.doctors.map(({ id, name, source }) => ({ id, name, source })),
    };
  }

  async file(id: string) {
    await this.refreshHosted();
    const document = documentById(this.state, id);
    return { document, content: await getFile(id) };
  }

  async highlights(id: string) {
    await this.refreshHosted();
    const document = documentById(this.state, id);
    const legacy: IdentityHighlight[] = [];
    const complete = Boolean(document.identityHighlights || document.extraction?.multipleDocuments);
    if (!complete) {
      for (const [key, group, field] of [['patientName', 'patient', 'name'], ['dob', 'patient', 'dob'], ['gpName', 'gp', 'name']] as const) {
        const saved = document.fieldEvidence?.[key];
        if (saved?.boxes.length && (field !== 'name' || !saved.quote.includes('@'))) {
          legacy.push({ group, field, page: saved.page, boxes: saved.boxes });
        }
      }
    }
    const highlights = [...(document.identityHighlights ?? legacy)];
    if (!document.extraction?.multipleDocuments) {
      for (const field of ['reportDate', 'source'] as const) {
        const saved = document.fieldEvidence?.[field];
        if (saved?.boxes.length && !highlights.some(highlight => highlight.group === 'document' && highlight.field === field)) {
          highlights.push({ group: 'document', field, page: saved.page, boxes: saved.boxes, quote: saved.boxedText ?? saved.quote });
        }
      }
    }
    return { highlights, complete };
  }

  logHighlight(id: string, event: HighlightDebugEvent) {
    if (event.status === 'clicked') return;
    const document = documentById(this.state, id);
    const hasSavedLocation = Boolean(document.identityHighlights?.some(highlight => highlight.group === 'document' && highlight.field === event.field) ||
      document.fieldEvidence?.[event.field]?.boxes.length);
    this.log.log('Source highlight ' + JSON.stringify({
      file: document.name, field: event.field === 'reportDate' ? 'Report date' : 'Contact of source',
      value: document.extraction?.[event.field] ?? null, result: event.status, hasSavedLocation,
      ...(event.candidates?.length ? { matches: event.candidates } : {}),
    }));
  }

  private async add(state: State, newFiles: string[], item: Upload, actor: string, batchId: string, folder?: Folder, fields?: Extraction) {
    const id = randomUUID();
    const mime = identify(item);
    const document: Document = {
      id, batchId, mime, name: item.originalname.slice(0, 220), hash: hash(item.buffer),
      size: item.buffer.length, createdAt: time(), revision: 0, status: fields ? 'review' : 'queued',
      folderOverride: folder, extraction: fields, extractionMethod: fields ? 'Synthetic fixture' : undefined,
      activity: [{ at: time(), actor, action: fields ? 'Loaded synthetic demo document' : 'Queued document' }],
    };
    await putFile(id, item.buffer, mime);
    newFiles.push(id);
    state.documents.unshift(document);
    return document;
  }

  async upload(items: Upload[], actor: string, folder?: Folder) {
    if (!items.length || items.length > 8) throw new BadRequestException('Select between 1 and 8 documents.');
    items.forEach(identify);
    const batchId = randomUUID();
    const result = await this.change(async (state, newFiles) => {
      const accepted: string[] = [];
      const duplicates: string[] = [];
      for (const item of items) {
        if (state.documents.some(document => document.status !== 'trash' && document.hash === hash(item.buffer))) {
          duplicates.push(item.originalname);
          continue;
        }
        accepted.push((await this.add(state, newFiles, item, actor, batchId, folder)).id);
      }
      return { batchId, accepted, duplicates };
    });
    this.startWorker();
    return result;
  }

  async seed(actor: string) {
    if (!demoEnabled()) throw new NotFoundException();
    const reports = await createDemoBatch();
    return this.change(async (state, newFiles) => {
      const batchId = randomUUID();
      const added: string[] = [];
      for (const report of reports) {
        if (state.documents.some(document => document.name === report.name && document.extractionMethod === 'Synthetic fixture')) continue;
        const document = await this.add(state, newFiles, { originalname: report.name, buffer: report.buffer }, actor, batchId, undefined, report.fields);
        added.push(document.id);
      }
      return added;
    });
  }

  private startWorker() {
    if (this.working || !this.state.documents.some(document => document.status === 'queued' || document.status === 'processing')) return;
    this.working = true;
    void this.processQueue().then(
      () => { this.working = false; this.startWorker(); },
      () => {
        this.working = false;
        this.log.error('Extraction worker paused after a storage error.');
        setTimeout(() => this.startWorker(), 5000).unref();
      },
    );
  }

  private async processQueue() {
    while (this.state.documents.some(document => document.status === 'queued' || document.status === 'processing')) {
      const job = await this.change(state => {
        const document = state.documents.findLast(item => item.status === 'queued' || item.status === 'processing');
        if (document?.status === 'queued') record(document, 'system', 'Started extraction', 'processing');
        return document;
      });
      if (!job) return;
      let result: Awaited<ReturnType<typeof extract>> | undefined;
      let failure: string | undefined;
      try {
        result = await extract(await getFile(job.id), job.mime);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        failure = /^(Azure OCR |OpenAI |No DOCX |The extracted text )/.test(message) ? message : 'Could not extract the document. Retry or enter the fields manually.';
        this.log.warn('Extraction failed for ' + job.id + ': ' + failure);
      }
      const completed = await this.change(state => {
        const document = documentById(state, job.id);
        if (document.status !== 'processing' || document.revision !== job.revision) return;
        if (result) {
          document.extraction = result.fields;
          document.extractionMethod = result.method;
          document.patientContact = result.patientContact;
          document.identityHighlights = result.identityHighlights;
          document.fieldEvidence = undefined;
        }
        document.error = failure;
        record(document, 'system', result ? 'Extraction complete' : 'Extraction failed', result ? 'review' : 'failed');
        return document;
      });
      if (result && completed && extractionDebugEnabled()) {
        const fields = result.fields;
        const route = routing(fields.category);
        this.log.log('Filing fields ' + JSON.stringify({ file: completed.name, fields: {
          'Patient name': fields.patientName, 'Report date': fields.reportDate, Subject: fields.subject,
          'Contact of source': fields.source, 'Inbox type': route?.inbox ?? null,
          'Store in': completed.folderOverride ?? route?.folder ?? null, 'GP doctor': fields.gpName, Category: fields.category,
        } }));
      }
    }
  }

  async retry(id: string, actor: string) {
    await this.change(state => {
      const item = documentById(state, id);
      if (!['failed', 'review'].includes(item.status)) throw new ConflictException('Only unapproved documents can be re-extracted.');
      item.error = undefined;
      record(item, actor, 'Retried extraction', 'queued');
    });
    this.startWorker();
  }

  approve(id: string, payload: unknown, revision: number, actor: string, importNow = false) {
    const parsed = filingSchema.safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BadRequestException('Check ' + issue.path.join('.') + ' — ' + issue.message);
    }
    const fields = parsed.data;
    return this.change(state => {
      const document = documentById(state, id);
      if (!['review', 'failed', 'approved'].includes(document.status) || revision !== document.revision) {
        throw new ConflictException('The document changed. Refresh the review and try again.');
      }
      const auto = matches(document.extraction, state.patients, state.doctors, document.patientContact);
      const inbox = routing(fields.category)!.inbox;
      const filing = { ...fields, inbox };
      const [issue] = reviewIssues(document, filing, state);
      if (issue) throw new BadRequestException(issue);
      document.filing = filing;
      const action = auto.patientId === fields.patientId ? 'Review approved'
        : fields.acceptedPatientRecommendation ? 'Review approved with accepted patient recommendation' : 'Review approved with manual identity match';
      record(document, actor, action, 'approved');
      if (importNow) fileDocuments([document], actor);
      return document;
    });
  }

  bulkFile(ids: string[], actor: string) {
    return this.change(state => {
      const documents = [...new Set(ids)].map(id => documentById(state, id));
      if (!documents.length) throw new BadRequestException('Select approved documents.');
      if (documents.some(document => !['approved', 'filed'].includes(document.status) || !document.filing)) {
        throw new ConflictException('Only reviewed and approved documents can be filed.');
      }
      if (documents.some(document => document.status === 'approved' && !importReadiness(document, state).fields)) {
        throw new ConflictException('Some approved documents need to be reviewed again before filing.');
      }
      return fileDocuments(documents, actor);
    });
  }

  autoBulkImport(actor: string) {
    return this.change(state => {
      const eligible: Document[] = [];
      for (const document of state.documents) {
        const { fields } = importReadiness(document, state);
        if (!fields) continue;
        if (document.status === 'review') {
          document.filing = fields;
          record(document, actor, 'Verified fields accepted through Auto Bulk Import');
        }
        eligible.push(document);
      }
      return fileDocuments(eligible, actor);
    });
  }

  setFolder(ids: string[], folder: Folder, actor: string) {
    return this.change(state => {
      const documents = [...new Set(ids)].map(id => documentById(state, id));
      if (documents.some(document => !['queued', 'review', 'failed'].includes(document.status))) {
        throw new ConflictException('Apply a batch destination to queued documents or documents awaiting review.');
      }
      documents.forEach(document => {
        document.folderOverride = folder;
        record(document, actor, 'Set storage folder to ' + folder);
      });
    });
  }

  recycle(id: string, actor: string) {
    return this.change(state => {
      const item = documentById(state, id);
      if (['trash', 'filed', 'processing'].includes(item.status)) throw new ConflictException('This document cannot be recycled.');
      trash(item, actor, 'Sent to recycle bin');
    });
  }

  async restore(id: string, actor: string) {
    await this.change(state => {
      const item = documentById(state, id);
      if (item.status !== 'trash') throw new ConflictException('This document is not in the recycle bin.');
      record(item, actor, 'Restored document', item.previousStatus ?? 'review');
      item.previousStatus = undefined;
    });
    this.startWorker();
  }

  private async editablePdf(state: State, id: string) {
    const document = documentById(state, id);
    if (document.mime !== pdfType || !['queued', 'review', 'failed'].includes(document.status)) {
      throw new ConflictException('Split and merge apply to unapproved PDFs outside active extraction.');
    }
    const pdf = await PDFDocument.load(await getFile(id)).catch(() => {
      throw new BadRequestException('This PDF cannot be edited. Check whether it is encrypted or damaged.');
    });
    return { document, pdf };
  }

  async split(id: string, ranges: string, actor: string) {
    const result = await this.change(async (state, newFiles) => {
      const { document, pdf } = await this.editablePdf(state, id);
      const pageCount = pdf.getPageCount();
      const groups = (ranges.trim() || Array.from({ length: pageCount }, (_, i) => i + 1).join(',')).split(',');
      if (groups.length < 2 || groups.length > 40) throw new BadRequestException('Enter two to forty page groups.');
      const used = new Set<number>();
      const pages = groups.map(group => {
        const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(group.trim());
        const start = Number(match?.[1]);
        const end = Number(match?.[2] ?? match?.[1]);
        if (!match || start < 1 || end < start || end > pageCount) {
          throw new BadRequestException('Use valid page ranges, for example 1-2, 3-4.');
        }
        return Array.from({ length: end - start + 1 }, (_, i) => {
          const index = start + i - 1;
          if (used.has(index)) throw new BadRequestException('Each source page must appear exactly once.');
          used.add(index);
          return index;
        });
      });
      if (used.size !== pageCount) throw new BadRequestException('Every source page must be included.');
      const accepted: string[] = [];
      for (const [index, group] of pages.entries()) {
        const child = await PDFDocument.create();
        (await child.copyPages(pdf, group)).forEach(page => child.addPage(page));
        const name = document.name.replace(/\.pdf$/i, '') + ' — Part ' + (index + 1) + '.pdf';
        const item = await this.add(state, newFiles, { originalname: name, buffer: Buffer.from(await child.save()) },
          actor, document.batchId, document.folderOverride);
        accepted.push(item.id);
      }
      trash(document, actor, 'Split into ' + accepted.length + ' queued documents');
      return accepted;
    });
    this.startWorker();
    return result;
  }

  async merge(ids: string[], actor: string) {
    const unique = [...new Set(ids)];
    if (unique.length < 2 || unique.length > 8) throw new BadRequestException('Select between 2 and 8 PDFs.');
    const result = await this.change(async (state, newFiles) => {
      const output = await PDFDocument.create();
      const inputs: Document[] = [];
      for (const id of unique) {
        const { document, pdf } = await this.editablePdf(state, id);
        inputs.push(document);
        (await output.copyPages(pdf, pdf.getPageIndices())).forEach(page => output.addPage(page));
      }
      const name = inputs[0].name.replace(/\.pdf$/i, '') + ' — Merged.pdf';
      const merged = await this.add(state, newFiles, { originalname: name, buffer: Buffer.from(await output.save()) }, actor, randomUUID());
      inputs.forEach(item => trash(item, actor, 'Merged into ' + merged.id));
      return merged.id;
    });
    this.startWorker();
    return result;
  }
}
