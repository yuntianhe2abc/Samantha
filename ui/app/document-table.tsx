'use client';

import { useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, CircleAlert, CircleCheck, FileText, Inbox as InboxIcon } from 'lucide-react';
import { formatDate, labels, type DirectoryDraft, type Doc, type Workspace } from './api';
import { StatusBadge } from './review';

const columns = [
  ['status', 'Status'], ['inbox', 'Inbox'], ['patient', 'Patient'], ['gp', 'GP user'],
] as const;
type SortKey = typeof columns[number][0];

export function DocumentTable({ documents, workspace, currentId, checked, selectable, filtered, directoryDrafts, onOpen, onCheck, onCheckAll }: {
  documents: Doc[];
  workspace: Workspace;
  currentId?: string;
  checked: string[];
  selectable: boolean;
  filtered: boolean;
  directoryDrafts: Record<string, DirectoryDraft>;
  onOpen: (id: string) => void;
  onCheck: (id: string, checked: boolean) => void;
  onCheckAll: (checked: boolean) => void;
}) {
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>();
  const table = useRef<HTMLTableElement>(null);
  const patientById = new Map(workspace.patients.map(patient => [patient.id, patient]));
  const doctorById = new Map(workspace.doctors.map(doctor => [doctor.id, doctor]));
  const routes = new Map(workspace.categories.map(route => [route.name, route]));
  const rows = documents.map(document => {
    const inbox = document.filing?.inbox ?? routes.get(document.filing?.category ?? document.extraction?.category ?? '')?.inbox;
    const draft = directoryDrafts[document.id]?.revision === document.revision ? directoryDrafts[document.id] : undefined;
    const patient = patientById.get(draft?.patientId ?? document.filing?.patientId ?? document.matches.patientId);
    const doctor = doctorById.get(draft?.doctorId ?? document.filing?.doctorId ?? document.matches.doctorId);
    const gpNotRequired = inbox === 'Patient’s File' && !document.extraction?.gpName;
    return {
      document, inbox, patient, doctor, gpNotRequired, draft,
      values: {
        status: document.verified ? 'Verified' : document.status === 'approved' ? labels.review : labels[document.status],
        inbox: inbox ?? '',
        patient: patient?.name ?? document.extraction?.patientName ?? '',
        gp: doctor?.name ?? document.extraction?.gpName ?? '',
      },
    };
  });
  if (sort) rows.sort((first, second) => first.values[sort.key].localeCompare(second.values[sort.key], 'en-AU') * (sort.descending ? -1 : 1));
  const selected = rows.find(({ document }) => document.id === currentId && checked.includes(document.id))
    ?? rows.find(({ document }) => checked.includes(document.id));

  function goToSelected() {
    if (!selected) return;
    const id = selected.document.id;
    onOpen(id);
    const row = table.current?.querySelector<HTMLButtonElement>('[data-document-id="' + id + '"]');
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    row?.focus({ preventScroll: true });
  }

  return <>
    <div className="table-summary">
      <span>{rows.length ? '1–' + rows.length + ' of ' + rows.length + (rows.length === 1 ? ' document' : ' documents') : '0 documents'}
        {checked.length ? ' · ' + checked.length + ' selected' : ''}</span>
      {selectable && <button className="button secondary compact" type="button" disabled={!selected} onClick={goToSelected}>Go to selected</button>}
    </div>
    <div className="document-list">
      {rows.length ? <table ref={table} className="queue-table" aria-label="Document queue table">
        <colgroup>
          <col className="table-number" />
          <col className="table-status" />
          <col className="table-inbox" />
          <col className="table-identity" />
          <col className="table-identity" />
        </colgroup>
        <thead><tr>
          <th scope="col" className="number-cell">
            {selectable ? <input type="checkbox" aria-label="Select all" checked={checked.length === rows.length} onChange={event => onCheckAll(event.target.checked)} /> : '#'}
          </th>
          {columns.map(([key, name]) => <th key={key} scope="col" aria-sort={sort?.key === key ? (sort.descending ? 'descending' : 'ascending') : undefined}>
            <button type="button" title={'Sort by ' + name.toLowerCase()} onClick={() => setSort(previous => ({
              key, descending: previous?.key === key && !previous.descending,
            }))}>{name}{sort?.key !== key ? <ArrowUpDown size={11} /> : sort.descending ? <ArrowDown size={11} /> : <ArrowUp size={11} />}</button>
          </th>)}
        </tr></thead>
        {rows.map(({ document, inbox, patient, doctor, gpNotRequired, draft }, index) => {
          const subject = document.displaySubject || document.filing?.subject || document.extraction?.subject || document.name;
          const details = document.filing ?? document.extraction;
          const source = details?.source;
          const report = details?.reportDate;
          const ready = ['review', 'approved', 'failed', 'filed'].includes(document.status);
          const patientState = draft?.acceptedPatientRecommendation ? 'Accepted'
            : !draft || document.filing?.patientId === patient?.id || document.matches.patientId === patient?.id ? 'Verified' : 'Selected';
          return <tbody key={document.id} className={document.id === currentId ? 'queue-item active' : 'queue-item'}>
            <tr>
              <td rowSpan={2} className="number-cell">
                {selectable && <input type="checkbox" aria-label={'Select ' + document.name} checked={checked.includes(document.id)}
                  onChange={event => onCheck(document.id, event.target.checked)} />}
                <span>{index + 1}</span>
              </td>
              <td colSpan={4} className="document-title-cell">
                <button type="button" className="row-button" data-document-id={document.id} title={document.filing?.subject || document.extraction?.subject || document.name}
                  onClick={() => onOpen(document.id)} aria-pressed={document.id === currentId}>
                  <FileText size={14} />
                  <span className="row-text"><strong>{subject}</strong>
                    <small>{[source, report ? formatDate(report) : 'Uploaded ' + formatDate(document.createdAt)].filter(Boolean).join(' · ')}</small>
                  </span>
                </button>
              </td>
            </tr>
            <tr className="document-facts" onClick={() => onOpen(document.id)}>
              <td><StatusBadge status={document.status} verified={document.verified} /></td>
              <td>{inbox ?? '—'}</td>
              <td>{patient?.name ? <>
                  <span title={patient.name}>{patient.name}</span>
                  <small className={'directory-indicator ' + (patientState === 'Selected' ? 'pending' : 'confirmed')}>
                    {patientState === 'Selected' ? <CircleAlert size={12} /> : <CircleCheck size={12} />}{patientState}</small>
                </>
                : ready && document.extraction?.patientName ? <>
                  <span title={document.extraction.patientName}>{document.extraction.patientName}</span>
                  <small className="directory-indicator pending"><CircleAlert size={12} />Not verified</small>
                </> : ready ? <small className="directory-indicator pending"><CircleAlert size={12} />Name unavailable</small> : '—'}</td>
              <td>{doctor?.name ? <>
                  <span title={doctor.name}>{doctor.name}</span>
                  <small className="directory-indicator confirmed"><CircleCheck size={12} />{draft?.doctorId && draft.doctorId !== document.matches.doctorId ? 'Selected' : 'Matched'}</small>
                </>
                : gpNotRequired ? <span className="muted-cell">Not required</span>
                  : ready ? <small className="directory-indicator pending"><CircleAlert size={12} />Not matched</small> : '—'}</td>
            </tr>
          </tbody>;
        })}
      </table> : <div className="empty small"><InboxIcon size={23} /><p>{filtered ? 'No matching documents.' : 'No documents here yet.'}</p></div>}
    </div>
  </>;
}
