'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { AlertCircle, Check, CheckCircle2, ChevronDown, Download, FileText, History, Maximize2, RotateCcw, ScanLine, Scissors, Search, Trash2, X } from 'lucide-react';
import { download, formatDate, json, labels, request, type DirectorySelection, type Doc, type Filing, type Folder, type Workspace } from './api';
import { PdfPreview } from './pdf-preview';
import { DateInput } from './date-input';
import { debugCandidate, forField, IdentityBoxes, IdentityText, isDocumentField, legacyIdentityValues, legacyTextHighlights,
  type HighlightField, type HighlightFocus, type PreviewHighlights, type SourceLocationResult } from './source-evidence';

export function StatusBadge({ status, verified = false }: { status: Doc['status']; verified?: boolean }) {
  const display = verified ? 'verified' : status === 'approved' ? 'review' : status;
  return <span className={'status-pill status-pill--' + display}><span />{display === 'verified' ? 'Verified' : labels[display]}</span>;
}

const emptyHighlights: PreviewHighlights = { highlights: [], complete: true };

export function DocumentPreview({ item, token, busy, tool, focus, resetFocus, highlightDebug }: {
  item: Doc; token: string; busy: boolean; tool: (name: 'split' | 'trash' | 'restore') => void;
  focus?: HighlightFocus; resetFocus: () => void; highlightDebug?: boolean;
}) {
  const [asset, setAsset] = useState<{ url: string; text?: string } | null>(null);
  const [error, setError] = useState('');
  const [pageCount, setPageCount] = useState<number>();
  const [savedHighlights, setSavedHighlights] = useState<{ revision: number; data: PreviewHighlights }>();
  const previewBody = useRef<HTMLDivElement>(null);
  const word = item.mime.includes('wordprocessingml');
  const pdf = item.mime === 'application/pdf';
  const hasExtraction = Boolean(item.extraction);
  const loadedHighlights = savedHighlights?.revision === item.revision ? savedHighlights.data : undefined;
  const identity = loadedHighlights ?? emptyHighlights;
  const { patientName, dob, gpName, reportDate, source, multipleDocuments } = item.extraction ?? {};
  const legacy = useMemo(() => legacyIdentityValues({ patientName, dob, gpName, reportDate, source, multipleDocuments }, identity),
    [patientName, dob, gpName, reportDate, source, multipleDocuments, identity]);
  const selection = focus?.field;
  const logLocation = useCallback((current: HighlightFocus, result: SourceLocationResult) => {
    if (!highlightDebug || !isDocumentField(current.field)) return;
    void request('/documents/' + item.id + '/highlight-debug', token, {
      method: 'POST', body: JSON.stringify({ field: current.field, ...result }),
    }).catch(error => console.warn('Could not send local source highlight diagnostics.', error));
  }, [highlightDebug, item.id, token]);
  const { shown, ambiguousText } = useMemo(() => {
    const matches = identity.highlights.filter(match => forField(match, selection));
    const text = asset?.text;
    const ambiguousText: typeof matches = [];
    const shown = text ? matches.concat(legacyTextHighlights(text, legacy.filter(value => forField(value, selection)),
      candidates => ambiguousText.push(...candidates))) : matches;
    return { shown, ambiguousText };
  }, [asset?.text, identity, legacy, selection]);

  useEffect(() => {
    if (!focus || !highlightDebug) return;
    if (error) logLocation(focus, { status: 'preview-load-error' });
    else if (!pdf && asset && loadedHighlights) {
      const method = identity.highlights.some(match => forField(match, focus.field)) ? 'saved' : word ? 'docx-text' : 'image';
      const candidates = shown.length ? shown : ambiguousText;
      logLocation(focus, { status: shown.length ? 'rendered' : ambiguousText.length ? 'ambiguous' : 'no-match', method,
        candidates: candidates.slice(0, 4).map(match => debugCandidate(match, asset.text)) });
    }
  }, [ambiguousText, asset, error, focus, highlightDebug, identity, loadedHighlights, logLocation, pdf, shown, word]);

  useEffect(() => {
    if (!hasExtraction) return;
    const controller = new AbortController();
    void json<PreviewHighlights>('/documents/' + item.id + '/identity-highlights', token, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setSavedHighlights({ revision: item.revision, data: result }); })
      .catch(() => { if (!controller.signal.aborted) setSavedHighlights({ revision: item.revision, data: { highlights: [], complete: false } }); });
    return () => controller.abort();
  }, [item.id, item.revision, hasExtraction, token]);

  useEffect(() => {
    const abort = new AbortController();
    let url = '';
    async function load() {
      try {
        const path = '/documents/' + item.id;
        const contents = await request(path + '/content', token, { signal: abort.signal });
        const blob = await contents.blob();
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        const result = word
          ? await json<{ text: string }>(path + '/text', token, { signal: abort.signal })
          : undefined;
        if (!abort.signal.aborted) setAsset({ url, text: result?.text });
      } catch (failure) {
        if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : 'Preview unavailable.');
      }
    }
    void load();
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [item.id, token, word]);

  useEffect(() => {
    if (!focus || pdf) return;
    const container = previewBody.current;
    const target = container?.querySelector('mark, .identity-box');
    if (!container || !target) return;
    container.scrollTo({ top: container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientHeight / 3 });
  }, [focus, pdf, shown]);

  const editablePdf = item.mime === 'application/pdf' && ['queued', 'review', 'failed'].includes(item.status);
  return <section id="source-document" className="preview panel" aria-label="Document preview">
    <div className="panel-head preview-head">
      <div className="panel-title"><FileText size={17} /><h2>Document preview</h2></div>
      <div className="icon-group">
        {focus && <Tooltip.Provider delayDuration={350}><Tooltip.Root>
          <Tooltip.Trigger asChild><button className="icon-button reset-source" type="button" aria-label="Reset source highlights" onClick={resetFocus}><X size={15} /></button></Tooltip.Trigger>
          <Tooltip.Portal><Tooltip.Content className="control-tooltip" sideOffset={6}>Show patient and GP highlights</Tooltip.Content></Tooltip.Portal>
        </Tooltip.Root></Tooltip.Provider>}
        {asset && !word && <a className="icon-button" href={asset.url} target="_blank" rel="noreferrer" title="Open preview in new tab" aria-label="Open preview in new tab"><Maximize2 size={16} /></a>}
        <button className="icon-button" type="button" disabled={!asset} title="Download original" aria-label="Download original" onClick={() => asset && download(asset.url, item.name)}><Download size={17} /></button>
      </div>
    </div>
    {!pdf && focus && loadedHighlights && asset && !shown.length && <p className="source-unavailable" role="status">Source location unavailable</p>}
    <div className="preview-body" ref={previewBody}>
      {error ? <div className="empty small"><AlertCircle size={24} /><p>{error}</p></div> :
        !asset ? <div className="empty small"><FileText size={24} /><p>Loading source document…</p></div> :
        word ? <IdentityText text={asset.text ?? ''} highlights={shown} /> :
        pdf ? <PdfPreview url={asset.url} name={item.name} highlights={identity.highlights} legacy={legacy} focus={loadedHighlights ? focus : undefined} onPageCount={setPageCount}
          onLocation={highlightDebug ? logLocation : undefined} /> :
        <div className="image-source">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img alt={'Uploaded source: ' + item.name} src={asset.url} />
          <IdentityBoxes highlights={shown} page={1} />
        </div>}
    </div>
    <div className="preview-foot">
      <span title={item.name}>{item.name}</span>
      <div className="icon-group">
        {editablePdf && <button type="button" className="icon-button" title={pageCount === 1 ? 'This PDF has only one page' : 'Split PDF'} aria-label="Split PDF" disabled={busy || pageCount === 1} onClick={() => tool('split')}><Scissors size={16} /></button>}
        {!['trash', 'filed', 'processing'].includes(item.status) && <button type="button" className="icon-button" title="Move to recycle bin" aria-label="Move to recycle bin" disabled={busy} onClick={() => tool('trash')}><Trash2 size={16} /></button>}
        {item.status === 'trash' && <button type="button" className="button secondary compact" disabled={busy} onClick={() => tool('restore')}><RotateCcw size={15} /> Restore</button>}
      </div>
    </div>
  </section>;
}

function Labeled({ name, children, hint, action, onLocate, selected }: {
  name: string; children: ReactNode; hint?: ReactNode; action?: ReactNode; onLocate?: () => void; selected?: boolean;
}) {
  const pointerFocus = useRef(false);
  return <div className={'field' + (action ? ' has-action' : '')}>
    <label className={'field-control' + (selected ? ' source-selected' : '')}
      onPointerDown={event => {
        if (!onLocate || event.button !== 0) return;
        pointerFocus.current = true;
        onLocate();
        requestAnimationFrame(() => { pointerFocus.current = false; });
      }}
      onFocus={() => { if (!selected && !pointerFocus.current) onLocate?.(); }}>
      <span>{name}{onLocate && <ScanLine className="source-indicator" size={13} aria-hidden="true" />}</span>{children}
    </label>
    {action}
    {hint && <small>{hint}</small>}
  </div>;
}

const sourceLabel = 'Contact of source';
const gpLabel = 'GP doctor (User)';

function reportMetadataOptional(route: Workspace['categories'][number] | undefined, patientCompletedForm?: boolean) {
  return route?.reportMetadata === 'registration' || (route?.reportMetadata === 'patient-form-only' && patientCompletedForm === true);
}

type SourceControls = { focus?: HighlightField; focusField: (field: HighlightField) => void };

function FilingSummary({ item, fields, workspace, focus, focusField }: { item: Doc; fields: Filing; workspace: Workspace } & SourceControls) {
  const patient = workspace.patients.find(record => record.id === fields.patientId);
  const doctor = workspace.doctors.find(record => record.id === fields.doctorId);
  const route = workspace.categories.find(category => category.name === fields.category);
  const inbox = item.filing?.inbox ?? route?.inbox;
  const emptyReportMetadata = reportMetadataOptional(route, fields.patientCompletedForm) ? 'Not applicable' : '—';
  const extracted = item.extraction;
  const rows: Array<[string, string | null | undefined, HighlightField?]> = [
    ['Patient name', patient?.name ?? extracted?.patientName, extracted?.patientName ? 'patient' : undefined],
    ['Report date', fields.reportDate ? formatDate(fields.reportDate) : emptyReportMetadata, extracted?.reportDate ? 'reportDate' : undefined],
    ['Subject', item.displaySubject || fields.subject],
    [sourceLabel, fields.source || emptyReportMetadata, extracted?.source ? 'source' : undefined],
    ['Inbox type', inbox],
    ['Store in', fields.folder],
    [gpLabel, doctor?.name ?? (inbox === 'Patient’s File' ? 'Not required' : undefined), extracted?.gpName ? 'gp' : undefined],
    ['Category', fields.category],
  ];
  return <div className="filing-summary">
    <dl>{rows.map(([name, value, field]) => <div key={name}><dt>{name}</dt><dd>{field
      ? <button type="button" className={'summary-source' + (focus === field ? ' source-selected' : '')}
        aria-label={'Locate source for ' + name} aria-pressed={focus === field} onClick={() => focusField(field)}>{value || '—'}<ScanLine size={13} aria-hidden="true" /></button>
      : value || '—'}</dd></div>)}</dl>
  </div>;
}

function identifierSummary(identifiers: string[]) {
  return `${identifiers.length} ${identifiers.length === 1 ? 'identifier' : 'identifiers'} matched` +
    (identifiers.length ? ' · ' + identifiers.join(', ') : '');
}

export function Review({ item, workspace, busy, approve, retry, focus, focusField, draft, changeDirectory, submitError, clearSubmitError }: {
  item: Doc; workspace: Workspace; busy: boolean;
  approve: (fields: Filing) => void; retry: () => void;
  draft?: DirectorySelection; changeDirectory: (selection: DirectorySelection) => void; submitError?: string;
  clearSubmitError: () => void;
} & SourceControls) {
  const extracted = item.extraction;
  const initialRouting = workspace.categories.find(category => category.name === extracted?.category);
  const [fields, setFields] = useState<Filing>(() => ({ ...(item.filing ?? {
    patientId: item.matches.patientId, doctorId: item.matches.doctorId, category: extracted?.category ?? '',
    reportDate: extracted?.reportDate ?? null, source: extracted?.source ?? null, subject: item.displaySubject ?? extracted?.subject ?? '',
    patientCompletedForm: extracted?.category === 'Form' && extracted.patientCompletedForm,
    folder: item.folderOverride ?? initialRouting?.folder ?? 'Correspondence',
  }), ...draft }));
  const [edited, setEdited] = useState(Boolean(draft));
  const [patientSearch, setPatientSearch] = useState('');
  const [showPatientSearch, setShowPatientSearch] = useState(false);
  const [folderEdited, setFolderEdited] = useState(Boolean(item.folderOverride || item.filing));
  function markEdited() {
    if (submitError) clearSubmitError();
    setEdited(true);
  }
  const set = <K extends keyof Filing,>(key: K, value: Filing[K]) => {
    markEdited();
    setFields(previous => ({ ...previous, [key]: value }));
  };
  const category = workspace.categories.find(route => route.name === fields.category);
  const metadataRequired = !reportMetadataOptional(category, fields.patientCompletedForm);
  const accepted = Boolean(fields.patientId && fields.acceptedPatientRecommendation);
  const manual = Boolean(fields.patientId && !accepted && item.matches.patientId !== fields.patientId);
  const readOnly = ['filed', 'trash', 'queued', 'processing'].includes(item.status);
  const terms = patientSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const options = workspace.patients.filter(person => person.id === fields.patientId ||
    terms.every(term => person.name.toLowerCase().includes(term) || person.dob?.includes(term)));
  const directory = new Map(workspace.patients.map(patient => [patient.id, patient]));
  const candidates = (item.patientCandidates ?? []).flatMap(candidate => {
    const patient = directory.get(candidate.patientId);
    return patient ? [{ patient, reasons: candidate.reasons }] : [];
  });
  const selectedPatient = directory.get(fields.patientId);
  const selectedDoctor = workspace.doctors.find(doctor => doctor.id === fields.doctorId);
  const identifiers = item.patientIdentifierMatches?.[fields.patientId] ?? [];
  const recommendedIdentifiers = item.patientIdentifierMatches?.[candidates[0]?.patient.id] ?? [];
  const documentConfirmed = item.status === 'approved' && item.verified && !edited;

  function selectPatient(id: string, acceptRecommendation = false) {
    if (fields.patientId !== id || accepted !== acceptRecommendation) {
      const choice = { patientId: id, doctorId: fields.doctorId, acceptedPatientRecommendation: acceptRecommendation };
      changeDirectory(choice);
      markEdited();
      setFields(previous => ({ ...previous, ...choice, verifiedDob: '', overrideReason: '' }));
    }
    setShowPatientSearch(false);
    setPatientSearch('');
  }
  function selectDoctor(id: string) {
    changeDirectory({ patientId: fields.patientId, doctorId: id, acceptedPatientRecommendation: accepted });
    set('doctorId', id);
  }

  const issues: string[] = [];
  if (submitError) issues.push(submitError);
  if (item.error) issues.push(item.error);
  if (!readOnly && !documentConfirmed) {
    if (!selectedPatient) {
      issues.push(candidates.length ? 'Patient: choose a recommendation or search the directory.' : 'Patient: no verified directory match.');
      if (candidates.length === 1) issues.push(...candidates[0].reasons);
    } else if (manual && (!selectedPatient.dob || fields.verifiedDob !== selectedPatient.dob || !fields.overrideReason?.trim())) {
      issues.push('Patient: verify the date of birth and enter a confirmation reason.');
      issues.push(...(candidates.find(candidate => candidate.patient.id === fields.patientId)?.reasons ?? []));
    }
    if (!selectedDoctor && (category?.inbox === 'Doctor’s Inbox' || (extracted?.gpName && !fields.doctorId))) {
      issues.push(extracted?.gpName ? 'GP doctor: no directory match for ' + extracted.gpName + '.' : 'GP doctor: select the receiving doctor.');
    }
    if (!category) issues.push('Category: select a document category.');
    if (!fields.subject.trim()) issues.push('Subject: enter a subject.');
    if (category && metadataRequired && !fields.reportDate) issues.push('Report date: enter the report date.');
    if (category && metadataRequired && (!fields.source?.trim() || /^(?:n\/a|not applicable)$/i.test(fields.source.trim()))) issues.push('Contact of source: enter the issuing organisation or contact.');
    if (extracted?.multipleDocuments && !fields.singleDocumentConfirmed) issues.push('Confirm that these pages belong to one patient and one filing item.');
  }
  const noticeTitle = item.receipt ? 'Document imported' : documentConfirmed ? 'Document confirmed' : issues.length ? 'Needs review'
    : item.status === 'queued' || item.status === 'processing' ? 'Waiting for extraction'
    : item.status === 'trash' ? 'Document in recycle bin' : item.verified && !edited ? 'Verified for import' : 'Ready to confirm';
  const locate = (field: HighlightField, value?: string | null) => ({
    onLocate: value ? () => focusField(field) : undefined, selected: focus === field,
  });

  return <section id="filing-details" className="review-panel panel" aria-label="Filing fields">
    <div className="panel-head"><h2>Filing details</h2><div className="icon-group">
      {item.status === 'review' && workspace.extractionAvailable && <button className="icon-button" type="button"
        title="Run extraction again" aria-label="Run extraction again" disabled={busy} onClick={retry}><RotateCcw size={15} /></button>}
      <StatusBadge status={item.status} verified={item.verified} />
    </div></div>
    <div className="review-body">
      <div className={'notice review-notice ' + (issues.length ? 'warning' : readOnly && !item.receipt ? '' : 'good')} role="status" aria-label="Review notice">
        {issues.length ? <AlertCircle size={17} /> : readOnly && !item.receipt ? <FileText size={17} /> : <CheckCircle2 size={17} />}
        <div>
          <strong>{noticeTitle}</strong>
          {item.receipt && <p>{item.receipt.id} · {formatDate(item.receipt.filedAt)}</p>}
          {documentConfirmed && <p>Ready for Auto Bulk Import.</p>}
          {accepted && <p>Patient recommendation accepted.</p>}
          {selectedPatient ? <p>{identifierSummary(identifiers)}</p> : candidates.length > 0 && <p>Best recommendation · {identifierSummary(recommendedIdentifiers)}</p>}
          {issues.length > 0 && <ul>{issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
          {!selectedPatient && candidates.length > 1 && <details>
            <summary>Why patients did not match</summary>
            <ul>{candidates.map(({ patient, reasons }) => <li key={patient.id}>{patient.name} · {patient.dob ? formatDate(patient.dob) + ' · ' : ''}{reasons.join(' ')}</li>)}</ul>
          </details>}
          {item.status === 'failed' && workspace.extractionAvailable && <button className="link-button" disabled={busy} type="button" onClick={retry}>Retry extraction</button>}
        </div>
      </div>
      {item.status === 'filed' || item.status === 'trash' ? <FilingSummary item={item} fields={fields} workspace={workspace} focus={focus} focusField={focusField} /> : !readOnly &&
      <form id="review-form" onSubmit={event => {
        event.preventDefault();
        approve(fields);
      }}>
        <fieldset disabled={busy}>
          <section className="field-section" aria-label="Patient identification">
          <Labeled name="Patient name" {...locate('patient', extracted?.patientName)}
            action={workspace.patients.length > 5 && <button type="button" className="patient-search" title="Search patient directory"
                aria-label="Search patient directory" aria-expanded={showPatientSearch}
                onClick={() => { setShowPatientSearch(!showPatientSearch); setPatientSearch(''); }}><Search size={15} /></button>}
            hint={selectedPatient ? identifierSummary(identifiers) : extracted?.patientName ? 'From document: ' + extracted.patientName : undefined}>
            <select required value={fields.patientId} onChange={event => selectPatient(event.target.value)}>
              <option value="">Select patient</option>
              {options.map(patient => <option key={patient.id} value={patient.id} disabled={!patient.dob && !(accepted && patient.id === fields.patientId)}>{patient.name} · {patient.dob ? formatDate(patient.dob) : 'DOB unavailable'}</option>)}
            </select>
          </Labeled>
          {showPatientSearch && <label className="field">
            <span className="sr-only">Filter patient directory</span>
            <input value={patientSearch} onChange={event => setPatientSearch(event.target.value)} placeholder="Search by patient name or DOB" />
          </label>}
          {!!candidates.length && <section className="patient-candidates" aria-label="Patient recommendations">
            <h3>Recommendations</h3>
            <ul className="patient-candidate-list">{candidates.map(({ patient }) => <li key={patient.id}>
              <div className="patient-candidate-heading">
                <div><strong>{patient.name}</strong><small>{patient.dob ? formatDate(patient.dob) + ' · ' : ''}
                  {identifierSummary(item.patientIdentifierMatches?.[patient.id] ?? [])}</small></div>
                <button type="button" className="button secondary compact"
                  aria-label={'Accept recommendation for ' + patient.name + (patient.dob ? ' · ' + formatDate(patient.dob) : '')}
                  aria-pressed={accepted && fields.patientId === patient.id} onClick={() => selectPatient(patient.id, true)}>
                  {accepted && fields.patientId === patient.id ? 'Accepted' : 'Accept'}
                </button>
              </div>
            </li>)}</ul>
          </section>}
          {manual && <div className="manual-fields">
            <Labeled name="Verified date of birth"><DateInput key={fields.patientId} value={fields.verifiedDob ?? ''} onChange={value => set('verifiedDob', value)} /></Labeled>
            <Labeled name="Manual match reason"><input required maxLength={300} value={fields.overrideReason ?? ''} onChange={event => set('overrideReason', event.target.value)} placeholder="How you confirmed the identity" /></Labeled>
          </div>}
          </section>
          <section className="field-section" aria-label="Document details">
          <Labeled name="Report date" {...locate('reportDate', extracted?.reportDate)}><DateInput required={metadataRequired} value={fields.reportDate ?? ''} onChange={value => set('reportDate', value || null)} /></Labeled>
          <Labeled name="Subject"><input required maxLength={200} value={fields.subject} onChange={event => set('subject', event.target.value)} placeholder="Document subject" /></Labeled>
          <Labeled name={sourceLabel} {...locate('source', extracted?.source)}>
            <input required={metadataRequired} maxLength={200} value={fields.source ?? ''} onChange={event => set('source', event.target.value || null)}
              placeholder={metadataRequired ? 'Organisation or contact' : 'Not applicable'} />
          </Labeled>
          </section>
          <section className="field-section" aria-label="Filing destination">
          <Labeled name="Category">
            <select required value={fields.category} onChange={event => {
              const name = event.target.value;
              const next = workspace.categories.find(route => route.name === name);
              markEdited();
              setFields(previous => ({ ...previous, category: name, patientCompletedForm: false, folder: !folderEdited && next ? next.folder : previous.folder }));
            }}>
              <option value="">Select category</option>{workspace.categories.map(route => <option key={route.name}>{route.name}</option>)}
            </select>
          </Labeled>
          {category?.reportMetadata === 'patient-form-only' && <label className="check-line"><input type="checkbox"
            checked={Boolean(fields.patientCompletedForm)} onChange={event => set('patientCompletedForm', event.target.checked)} />
            Patient-completed information form</label>}
          <div className="field-grid">
            <Labeled name="Inbox type"><input value={category?.inbox ?? ''} placeholder="By category" readOnly /></Labeled>
            <Labeled name="Store in">
              <select value={fields.folder} onChange={event => { set('folder', event.target.value as Folder); setFolderEdited(true); }}>
                {workspace.folders.map(folder => <option key={folder}>{folder}</option>)}
              </select>
            </Labeled>
          </div>
          <Labeled name={gpLabel} {...locate('gp', extracted?.gpName)} hint={selectedDoctor?.id === item.matches.doctorId
            ? identifierSummary(['Name']) : selectedDoctor ? 'Selected from the practice directory' : extracted?.gpName ? 'From document: ' + extracted.gpName : undefined}>
            <select required={category?.inbox === 'Doctor’s Inbox'} value={fields.doctorId} onChange={event => selectDoctor(event.target.value)}>
              <option value="">{category?.inbox === 'Patient’s File' ? 'Optional for patient file' : 'Select receiving GP'}</option>
              {workspace.doctors.map(doctor => <option key={doctor.id} value={doctor.id}>{doctor.name}</option>)}
            </select>
          </Labeled>
          {extracted?.multipleDocuments && <label className="check-line warning"><input type="checkbox" required checked={Boolean(fields.singleDocumentConfirmed)} onChange={event => set('singleDocumentConfirmed', event.target.checked)} /> I confirm these pages are one filing item for this patient.</label>}
          </section>
        </fieldset>
      </form>}
      {item.status === 'filed' && <details className="activity">
        <summary><History size={15} /> Activity <ChevronDown size={15} /></summary>
        <ol>{[...item.activity].reverse().map((entry, index) => <li key={index}>
          <strong>{entry.action === 'Filed in PMS sandbox' ? 'Document imported' : entry.action}</strong><small>{entry.actor} · {formatDate(entry.at)}</small>
        </li>)}</ol>
      </details>}
    </div>
    {!readOnly && <div className="review-foot">
      <button className="button primary" type="submit" form="review-form" disabled={busy}><Check size={17} /> Approve</button>
    </div>}
  </section>;
}
