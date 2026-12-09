import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { importAssessment } from '../src/assessment';
import { contactEvidenceFromOcr, evidenceFromOcr, identityTextLocation, reportDateOnlyMatchesProcedure } from '../src/evidence';
import type { Document, Patient } from '../src/domain';
import { createS3Storage } from '../src/s3-storage';
import { inboxes, matchedPatientIdentifiers, matches, missingReportMetadata, normalizePatientAddress, normalizePatientEmail, normalizePatientPhone, routing,
  shortSubject, suggestPatients, demoPatients, demoDoctors } from '../src/domain';
import { createDemoBatch } from '../src/demo';
import { readDirectWorkspace, saveDirectWorkspace } from '../src/hosted-workspace';

test('source OCR matches exact original tokens and normalises word boxes to the page', () => {
  const page = {
    pageNumber: 3, width: 10, height: 20,
    words: [
      { content: 'Date', polygon: [1, 2, 2, 2, 2, 3, 1, 3], confidence: .98 },
      { content: '23/04/1981', polygon: [3, 2, 5, 2, 5, 3, 3, 3], confidence: .96 },
    ],
  };
  assert.deepEqual(evidenceFromOcr([page], 'dob', '1981-04-23'), {
    page: 3, quote: '23/04/1981', method: 'ocr',
    boxes: [{ left: .3, top: .1, right: .5, bottom: .15 }],
  });
  assert.equal(evidenceFromOcr([page], 'dob', '1981-04-24'), null);
});

test('extracted and displayed subjects use at most five English words', () => {
  assert.equal(shortSubject('Discharge summary from Urgent Care Clinic following treatment'), 'Discharge summary');
  assert.equal(shortSubject('Osteoporosis Refracture Prevention Clinic consultation and treatment'), 'Osteoporosis Refracture Prevention Clinic consultation');
  assert.equal(shortSubject('WorkCover NSW certificate of capacity for work'), 'WorkCover NSW certificate of capacity');
  assert.equal(shortSubject('  Left foot   ultrasound '), 'Left foot ultrasound');
  assert.equal(shortSubject('Ultrasound of the left foot'), 'Ultrasound of the left foot');
  assert.equal(shortSubject('  '), null);
});

test('OCR anchors a split name to its labels and rejects a matching email address', () => {
  const words = ['Surname', 'Bennett', 'First', 'name', 'Harper', 'Harper.Bennett@example.test', 'Sonography', 'left', 'foot'].map((content, i) => {
    const x = i < 5 ? i : i - 5;
    const y = i < 5 ? 2 : 8;
    return { content, polygon: [x, y, x + .8, y, x + .8, y + 1, x, y + 1] };
  });
  const pages = [{ pageNumber: 2, width: 10, height: 20, words }];
  const name = evidenceFromOcr(pages, 'patientName', 'Harper Bennett', 2, ['Harper Bennett']);
  assert.equal(name?.page, 2);
  assert.equal(name?.quote, 'Harper Bennett');
  assert.deepEqual(name?.boxes.map(box => box.left), [.2, 0]);
  assert.equal(evidenceFromOcr([{ ...pages[0], words: words.slice(5) }], 'patientName', 'Harper Bennett', 2, ['Harper Bennett']), null);
  assert.equal(evidenceFromOcr([{ ...pages[0], words: words.slice(5) }], 'patientName', 'Harper Bennett', 2, ['Harper', 'Bennett']), null);
  const subject = evidenceFromOcr(pages, 'subject', 'Left Foot Ultrasound', 2, ['Sonography left foot']);
  assert.equal(subject?.quote, 'Sonography left foot');
});

test('contact highlighting uses an exact, unique OCR location', () => {
  const words = ['patient@example.test', '0400', '555', '019', '104', 'Example', 'Road'].map((content, i) => ({
    content, polygon: [i, 2, i + .8, 2, i + .8, 3, i, 3],
  }));
  const page = { pageNumber: 2, width: 10, height: 20, words };
  assert.equal(contactEvidenceFromOcr([page], '0400 555 019')?.boxes.length, 3);
  assert.equal(contactEvidenceFromOcr([page], '104 Example Road')?.page, 2);
  assert.equal(contactEvidenceFromOcr([page], 'PATIENT@example.test')?.boxes[0].left, 0);
  assert.equal(contactEvidenceFromOcr([page], 'patient@example-test'), null);
  assert.equal(contactEvidenceFromOcr([page, { ...page, pageNumber: 3 }], 'patient@example.test'), null);
});

test('identity highlights cover the nearby label and value in one region', () => {
  const words = ['Date', 'of', 'Birth:', '23/04/1981', 'Email:', 'patient@example.test'].map((content, i) => ({
    content, polygon: [i, 3, i + .8, 3, i + .8, 4, i, 4],
  }));
  const page = { pageNumber: 1, width: 10, height: 20, words };
  assert.deepEqual(evidenceFromOcr([page], 'dob', '1981-04-23')?.boxes, [
    { left: 0, top: .15, right: .38, bottom: .2 },
  ]);
  assert.deepEqual(contactEvidenceFromOcr([page], 'patient@example.test', 'email')?.boxes, [
    { left: .4, top: .15, right: .58, bottom: .2 },
  ]);
  const distant = { ...page, words: words.map((word, i) => i < 3 ? {
    ...word, polygon: [i, 0, i + .8, 0, i + .8, 1, i, 1],
  } : word) };
  assert.equal(evidenceFromOcr([distant], 'dob', '1981-04-23')?.boxes[0].left, .3);
  const documentText = 'New patient form\nDate of birth: 23/04/1981\nEmail: patient@example.test';
  const range = identityTextLocation(documentText, '23/04/1981', 'dob');
  assert.equal(documentText.slice(range?.start, range?.end), 'Date of birth: 23/04/1981');
});

test('filing highlights include source and report-date labels and reject duplicate values', () => {
  const words = ['Report', 'Date:', '23/04/1981', 'Sender:', 'Sample', 'Radiology'].map((content, i) => ({
    content, polygon: [i, 3, i + .8, 3, i + .8, 4, i, 4],
  }));
  const page = { pageNumber: 2, width: 10, height: 20, words };
  const reportDate = evidenceFromOcr([page], 'reportDate', '1981-04-23');
  assert.equal(reportDate?.boxes[0].left, 0);
  assert.equal(reportDate?.boxedText, 'Report Date: 23/04/1981');
  const source = contactEvidenceFromOcr([page], 'Sample Radiology', 'source');
  assert.equal(source?.boxes[0].left, .3);
  assert.equal(source?.quote, 'Sender: Sample Radiology');
  const firstPage = { ...page, pageNumber: 1, words: words.slice(2, 3) };
  assert.equal(evidenceFromOcr([firstPage, page], 'reportDate', '1981-04-23'), null);
  const procedure = 'Gastroscopy report\nDate of procedure: 9 January 2025';
  assert.equal(reportDateOnlyMatchesProcedure(procedure, '2025-01-09'), true);
  assert.equal(reportDateOnlyMatchesProcedure(procedure + '\nDate of report: 09/01/2025', '2025-01-09'), false);
  assert.equal(reportDateOnlyMatchesProcedure(procedure + '\nReport issued: 10 January 2025', '2025-01-10'), false);
});

test('S3 originals use the private document prefix and cannot overwrite an existing object', async context => {
  const bytes = Buffer.from('original');
  const send = context.mock.method(S3Client.prototype, 'send', async (command: unknown) => {
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: async () => bytes } };
    return {};
  });
  const storage = createS3Storage('assessment-private-bucket', 'ap-southeast-2');
  await storage.put('document-id', bytes, 'application/pdf');
  assert.deepEqual(await storage.get('document-id'), bytes);
  await storage.remove('document-id');
  const commands = send.mock.calls.map(call => call.arguments[0]);
  assert(commands[0] instanceof PutObjectCommand);
  assert(commands[1] instanceof GetObjectCommand);
  assert(commands[2] instanceof DeleteObjectCommand);
  assert.deepEqual(commands[0].input, {
    Bucket: 'assessment-private-bucket', Key: 'documents/document-id', Body: bytes,
    ContentType: 'application/pdf', ServerSideEncryption: 'AES256', IfNoneMatch: '*',
  });
  assert.equal(commands[1].input.Key, 'documents/document-id');
  assert.equal(commands[2].input.Key, 'documents/document-id');
});

test('routing and identity require a unique exact name and DOB match', async () => {
  const [sample] = await createDemoBatch();
  assert.deepEqual(matches(sample.fields, demoPatients, demoDoctors), { patientId: 'p-101', doctorId: 'gp-201' });
  assert.equal(matches({ ...sample.fields, dob: null }, demoPatients, demoDoctors).patientId, '');
  assert.equal(matches(sample.fields, [...demoPatients, demoPatients[0]], demoDoctors).patientId, '');
  assert.deepEqual(routing('Medical imaging report'), { inbox: inboxes[0], folder: 'Investigations' });
  assert.deepEqual(routing('Patient consent'), { inbox: inboxes[1], folder: 'Correspondence' });
});

test('patient suggestions explain conflicts without turning a partial match into an automatic match', () => {
  const extraction: NonNullable<Document['extraction']> = {
    patientName: 'Harper Bennett', dob: '1978-04-22', gpName: demoDoctors[0].name,
    reportDate: null, subject: null, source: null, notes: null, category: null, multipleDocuments: false,
  };
  const contact = {
    emails: [normalizePatientEmail(' EXAMPLE@clinic.test ')],
    phones: [normalizePatientPhone('+61 411 123 456')],
    addresses: [normalizePatientAddress('42 Example Street')],
  };
  const patients: Patient[] = [
    { id: 'different-dob', name: 'Harper Bennett', dob: '1993-11-07', email: 'example@clinic.test' },
    { id: 'different-email', name: 'Harper Bennett', dob: '1978-04-22', email: 'other@clinic.test', mobileNumber: '0411 123 456' },
    { id: 'typo', name: 'Harper Bennet', dob: '1978-04-22' },
    { id: 'unrelated', name: 'Sample Person', dob: '1978-04-22' },
    { id: 'missing-dob', name: 'Harper Bennett', dob: null },
  ];
  assert.equal(matches(extraction, patients, demoDoctors).patientId, 'different-email');
  assert.equal(matches(extraction, patients, demoDoctors, contact).patientId, '');
  assert.equal(matches(extraction, patients, demoDoctors, contact).doctorId, 'gp-201');
  const candidates = new Map(suggestPatients(extraction, patients, contact).map(candidate => [candidate.patientId, candidate.reasons]));
  assert.deepEqual([...candidates.keys()], ['different-email', 'different-dob', 'typo', 'missing-dob']);
  assert(candidates.get('different-email')?.includes('Email differs from the document.'));
  assert(candidates.get('different-dob')?.includes('Date of birth differs from the document.'));
  assert.deepEqual(candidates.get('typo'), ['Name differs from the document.']);
  const exactWithoutContact = { ...patients[2], name: extraction.patientName! };
  assert.equal(matches(extraction, [exactWithoutContact], [], contact).patientId, exactWithoutContact.id);
  assert.deepEqual(suggestPatients(extraction, [exactWithoutContact], contact), []);
  assert(candidates.get('missing-dob')?.includes('Date of birth is missing in the directory.'));
  assert.deepEqual(suggestPatients({ ...extraction, multipleDocuments: true }, patients, contact), []);
  assert.equal(matches(extraction, [{ ...patients[1], email: 'example@clinic.test', mobileNumber: '0411 123 457' }], [], contact).patientId, '');
});

test('patient matching ignores titles but still requires a valid matching date of birth', () => {
  const patient = { id: 'patient', name: 'Arthur Example', dob: '1958-02-09' };
  const extraction: NonNullable<Document['extraction']> = {
    patientName: 'MR. Arthur EXAMPLE', dob: patient.dob, gpName: null, reportDate: null,
    subject: null, source: null, notes: null, category: null, multipleDocuments: false,
  };
  assert.equal(matches(extraction, [patient], []).patientId, patient.id);
  assert.equal(matches({ ...extraction, patientName: 'Arthur Example' }, [{ ...patient, name: 'Mr Arthur Example' }], []).patientId, patient.id);
  const invalid = { ...extraction, dob: '1958-02-30' };
  assert.equal(matches(invalid, [patient], []).patientId, '');
  assert.deepEqual(suggestPatients(invalid, [patient]), [
    { patientId: patient.id, reasons: ['Date of birth in the document is invalid.'] },
  ]);
});

test('patient identifier totals count each kind of evidence once', () => {
  const extraction: NonNullable<Document['extraction']> = {
    patientName: 'Ms Test Person', dob: '1981-04-23', gpName: null, reportDate: null,
    subject: null, source: null, notes: null, category: null, multipleDocuments: false,
  };
  const patient: Patient = { id: 'patient', name: 'Test Person', dob: extraction.dob, email: 'PATIENT@example.test',
    phoneNumber: '0411 555 019', mobileNumber: '0411 555 019', address: '24 Example Rd, Sydney NSW 2000' };
  const contact = { emails: ['patient@example.test'], phones: ['0411555019'],
    addresses: [normalizePatientAddress('24 Example Road Sydney NSW 2000')] };
  assert.deepEqual(matchedPatientIdentifiers(extraction, [patient], contact),
    { patient: ['Name', 'Date of birth', 'Email', 'Phone', 'Address'] });
  assert.deepEqual(matchedPatientIdentifiers({ ...extraction, dob: null }, [patient], contact).patient,
    ['Name', 'Email', 'Phone', 'Address']);
});

test("an invalid or conflicting DOB cannot replace the patient's extracted name or create an automatic match", async () => {
  const [sample] = await createDemoBatch();
  const original: Document = {
    id: 'document-one', batchId: 'batch-one', name: 'assessment.pdf', mime: 'application/pdf',
    hash: 'a'.repeat(64), size: 10, createdAt: '2026-12-09T00:00:00.000Z', status: 'review', revision: 1,
    activity: [], extraction: {
      ...sample.fields, patientName: 'Sample Patient', dob: null, notes: 'Dates include an invalid date (30 February) for DOB.',
    },
  };
  const data = [{
    name: original.name, hash: original.hash,
    patients: [{ name: 'Sample Patient', dob: '1922-02-01', page: 1 }], gps: [],
  }];
  const document = structuredClone(original);
  document.extraction!.dob = '1922-02-01';
  document.assessmentIdentityImported = true;
  document.identityObservations = [
    { kind: 'patient', name: 'Sample Patient', dob: '1922-02-01', page: 1, patientId: 'superseded' },
  ];
  const patients: Patient[] = [{ id: 'superseded', name: 'Sample Patient', dob: '1922-02-01', source: 'assessment' }];
  const state = { documents: [document], patients, doctors: [] };
  assert.equal(matches(document.extraction, patients, []).patientId, '');
  assert.equal(importAssessment(state, data, [original]), true);
  assert.equal(document.extraction?.patientName, 'Sample Patient');
  assert.equal(document.extraction?.dob, null);
  assert.equal(document.identityObservations[0].kind, 'patient');
  assert.equal(state.patients.length, 1);
  assert.equal(state.patients[0].dob, null);
  assert.equal(importAssessment(state, data, [original]), false);
});

test('only patient intake forms may omit report metadata', () => {
  assert.equal(missingReportMetadata({ category: 'Medical imaging report', patientCompletedForm: true }).length, 2);
  assert.equal(missingReportMetadata({ category: 'Pathology results', reportDate: '2026-12-04' }).length, 1);
  assert.equal(missingReportMetadata({ category: 'ECG', source: 'Not applicable' }).length, 2);
  assert.equal(missingReportMetadata({ category: 'Consent form' }).length, 2);
  assert.deepEqual(missingReportMetadata({ category: 'New PT registration form', source: 'Not applicable' }), []);
  assert.deepEqual(missingReportMetadata({ category: 'MyHealth registration' }), []);
  assert.equal(missingReportMetadata({ category: 'Form' }).length, 2);
  assert.deepEqual(missingReportMetadata({ category: 'Form', patientCompletedForm: true }), []);
});

test('directory migration preserves existing records, imports contacts and protects later directory edits', async () => {
  const database = new PGlite();
  try {
    for (const migration of ['202612090001_relational_workspace.sql', '202612090002_directory_contacts.sql']) {
      await database.exec(await readFile(join(__dirname, '../../supabase/migrations', migration), 'utf8'));
      if (migration.startsWith('202612090001')) {
        await database.exec("insert into patients (id, name, source) values ('existing', 'Existing Patient', 'practice')");
      }
    }
    const patient = {
      id: 'fixture', name: 'New Patient', dob: '1980-02-03', source: 'practice',
      address: '24 Example Road', mobileNumber: '0400 555 018', phoneNumber: '02 5550 0188', email: 'patient@example.test',
    };
    const gp = { id: 'gp-fixture', name: 'Dr Sample', source: 'practice', phoneNumber: '02 5550 0177', email: 'gp@example.test' };
    const snapshot = { documents: [], patients: [patient], doctors: [gp] };
    await database.query('select public.samantha_write_workspace($1, $2::jsonb)', [null, JSON.stringify(snapshot)]);
    const read = () => database.query<{ state: typeof snapshot }>('select * from public.samantha_read_workspace()');
    const first = (await read()).rows[0].state;
    assert(first.patients.some(record => record.id === 'existing'));
    assert.deepEqual(first.patients.find(record => record.id === patient.id), patient);
    assert.deepEqual(first.doctors, [gp]);
    await database.exec("update patients set mobile_number = '0400 555 099', email = null where id = 'fixture'");
    await database.query('select public.samantha_write_workspace($1, $2::jsonb)', [1, JSON.stringify(snapshot)]);
    const edited = (await read()).rows[0].state.patients.find(record => record.id === patient.id);
    assert.equal(edited?.mobileNumber, '0400 555 099');
    assert.equal(edited?.email, undefined);
  } finally {
    await database.close();
  }
});

test('simplified Supabase tables round-trip documents and never reinsert a row deleted in Studio', async () => {
  const documents = new Map();
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  const client = createClient('https://supabase.example.test', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      const table = url.pathname.split('/').at(-1);
      if (table === 'patients') return json([{ id: 'patient-1', name: 'Sample Patient', dob: '1985-01-02' }]);
      if (table === 'gp_users') return json([]);
      assert.equal(table, 'documents');
      if (init?.method === 'POST') {
        for (const row of JSON.parse(String(init.body))) {
          assert.equal('batch_id' in row, false);
          documents.set(row.id, row);
        }
        return new Response(null, { status: 201 });
      }
      if (init?.method === 'PATCH') {
        const id = url.searchParams.get('id')?.slice(3);
        const row = documents.get(id);
        if (!row) return json([]);
        assert.equal(url.searchParams.get('metadata->>revision'), 'eq.' + row.metadata.revision);
        documents.set(id, { ...row, ...JSON.parse(String(init.body)) });
        return json([{ id }]);
      }
      return json([...documents.values()]);
    } },
  });
  const available = await readDirectWorkspace(client);
  assert.equal(available.patients[0].dob, '1985-01-02');
  assert.equal(available.documents.length, 0);
  const document: Document = {
    id: '10000000-0000-4000-8000-000000000001', batchId: '10000000-0000-4000-8000-000000000002',
    name: 'fixture.pdf', mime: 'application/pdf', hash: 'a'.repeat(64), size: 8,
    createdAt: '2026-12-04T00:00:00.000Z', status: 'queued', revision: 0, activity: [],
  };
  await saveDirectWorkspace(client, available, { ...available, documents: [document] });
  const queued = await readDirectWorkspace(client);
  assert.equal(queued.documents[0].batchId, document.batchId);
  const reviewed = { ...document, status: 'review' as const, revision: 1 };
  await saveDirectWorkspace(client, queued, { ...queued, documents: [reviewed] });
  const snapshot = await readDirectWorkspace(client);
  assert.equal(snapshot.documents[0].status, 'review');
  documents.delete(document.id);
  await assert.rejects(saveDirectWorkspace(client, snapshot, {
    ...snapshot, documents: [{ ...reviewed, status: 'trash', revision: 2 }],
  }), /changed or was removed/);
  assert.equal((await readDirectWorkspace(client)).documents.length, 0);
});

test('workspace supports review, identity checks, batch filing, recycle, split, merge and durable receipts', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'samantha-test-'));
  process.env.SAMANTHA_DATA_DIR = temp;
  process.env.SAMANTHA_DEMO = 'true';
  delete process.env.OPENAI_API_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SAMANTHA_AUTH_REQUIRED;
  const { Documents } = await import('../src/documents');
  const { closeLocalDatabase } = await import('../src/store');
  const service = new Documents();
  await service.onModuleInit();
  const actor = 'test receptionist';
  async function settled() {
    for (let count = 0; count < 100; count++) {
      if (service.list().every(item => !['queued', 'processing'].includes(item.status))) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Extraction queue did not settle');
  }
  try {
    const [imaging, pathology, registration, discharge] = await service.seed(actor);
    assert.equal((await service.seed(actor)).length, 0);
    assert.equal((await service.file(imaging)).content.subarray(0, 5).toString(), '%PDF-');
    await assert.rejects(service.bulkFile([imaging], actor), /approved/);
    await service.setFolder([imaging, pathology], 'Investigations', actor);
    assert(service.list().filter(doc => [imaging, pathology].includes(doc.id)).every(doc => doc.folderOverride === 'Investigations'));
    const doc = service.list().find(item => item.id === imaging)!;
    const fields = {
      patientId: doc.matches.patientId, doctorId: doc.matches.doctorId, category: 'Medical imaging report',
      reportDate: '2026-12-04', subject: 'Reviewed ultrasound of the left foot', source: 'Northbank Radiology', folder: 'Investigations',
    };
    await assert.rejects(service.approve(imaging, fields, doc.revision - 1, actor), /document changed/);
    await assert.rejects(service.approve(imaging, { ...fields, patientId: 'p-102' }, doc.revision, actor), /date of birth/);
    await assert.rejects(service.approve(imaging, { ...fields, doctorId: 'specialist' }, doc.revision, actor), /Select a GP/);
    await assert.rejects(service.approve(imaging, { ...fields, reportDate: '', source: 'Not applicable' }, doc.revision, actor), /Report date is required/);
    await assert.rejects(service.approve(imaging, { ...fields, source: '' }, doc.revision, actor), /Contact of source is required/);
    await service.approve(imaging, fields, doc.revision, actor);
    const form = service.list().find(item => item.id === registration)!;
    assert.equal(form.verified, true);
    await service.approve(registration, {
      ...fields, patientId: form.matches.patientId, doctorId: '', category: 'New PT registration form',
      folder: 'Correspondence', reportDate: 'Not applicable', source: '',
    }, form.revision, actor, true);
    const importedForm = service.list().find(item => item.id === registration)!;
    assert.equal(importedForm.status, 'filed');
    assert.equal(importedForm.receipt?.target, 'Samantha');
    const receipts = await service.bulkFile([imaging, registration], actor);
    assert.equal(receipts[0].fields.subject, fields.subject);
    assert.equal(receipts[1].fields.reportDate, null);
    assert.equal(receipts[1].fields.source, null);
    assert.equal(service.list().find(item => item.id === imaging)?.displaySubject, 'Reviewed ultrasound left foot');
    assert.deepEqual(receipts.map(receipt => receipt.fields.inbox), inboxes);
    assert.equal((await service.bulkFile([imaging], actor))[0].id, receipts[0].id);
    await service.recycle(discharge, actor);
    assert.equal(service.list().find(item => item.id === discharge)!.status, 'trash');
    await service.restore(discharge, actor);
    assert.equal(service.list().find(item => item.id === discharge)!.status, 'review');

    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.addPage();
    const upload = { originalname: 'Two pages.pdf', buffer: Buffer.from(await pdf.save()) };
    const result = await service.upload([upload, upload], actor);
    assert.equal(result.accepted.length, 1);
    assert.equal(result.duplicates.length, 1);
    await settled();
    assert.equal(service.list().find(item => item.id === result.accepted[0])!.status, 'failed');
    await assert.rejects(service.split(result.accepted[0], '1,1', actor), /exactly once/);
    const parts = await service.split(result.accepted[0], '1,2', actor);
    assert.equal(parts.length, 2);
    await settled();
    const combined = await service.merge(parts, actor);
    await settled();
    assert.equal((await PDFDocument.load((await service.file(combined)).content)).getPageCount(), 2);
    const eligible = service.list().filter(item => item.verified);
    assert.deepEqual(new Set(eligible.map(item => item.id)), new Set([pathology, discharge]));
    const automatic = await service.autoBulkImport(actor);
    assert.deepEqual(new Set(automatic.map(receipt => receipt.documentId)), new Set([pathology, discharge]));
    assert.equal(service.list().find(item => item.id === combined)!.status, 'failed');
    assert.equal((await service.autoBulkImport(actor)).length, 0);
    await closeLocalDatabase();
    const restarted = new Documents();
    await restarted.onModuleInit();
    assert.equal(restarted.list().find(item => item.id === imaging)?.receipt?.id, receipts[0].id);
  } finally {
    await settled();
    await closeLocalDatabase();
    await rm(temp, { recursive: true, force: true });
  }
});
