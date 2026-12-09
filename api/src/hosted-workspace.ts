import { isDeepStrictEqual } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { DirectorySource, Document, Doctor, Patient } from './domain';
import type { State } from './store';

type DocumentRow = {
  id: string;
  filename: string;
  mime_type: string;
  sha256: string;
  byte_size: number;
  created_at: string;
  status: Document['status'];
  metadata: Partial<Document> | null;
};

type PatientRow = {
  id: string; name: string; dob: string | null; source?: DirectorySource;
  address: string | null; mobile_number: string | null; phone_number: string | null; email: string | null;
};
type DoctorRow = { id: string; name: string; source?: DirectorySource; phone_number: string | null; email: string | null };
type LegacyExtraction = { document_id: string; method?: string; fields?: Document['extraction'] };
type LegacyFiling = { document_id: string; fields?: Document['filing'] };
type LegacyReceipt = { document_id: string; payload?: Document['receipt'] };
type LegacyEvent = { document_id: string; event: Document['activity'][number] };

const knownRevisions = new WeakMap<Document, number | undefined>();

async function readRows<Row>(client: SupabaseClient, table: string, columns: string, order = 'id') {
  const rows: Row[] = [];
  for (let start = 0; ; start += 500) {
    const query = client.from(table).select(columns).order(order);
    if (order !== 'id') query.order('id');
    const { data, error } = await query.range(start, start + 499);
    if (error) throw new Error('Could not read Supabase ' + table + ': ' + error.message);
    const page = data as Row[];
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}

async function legacyRows<Row>(client: SupabaseClient, table: string, columns: string, ids: string[], order: string) {
  const rows: Row[] = [];
  for (let index = 0; index < ids.length; index += 25) {
    const { data, error } = await client.from(table).select(columns).in('document_id', ids.slice(index, index + 25)).order(order);
    if (error?.code === 'PGRST205') return [];
    if (error) throw new Error('Could not read Supabase ' + table + ': ' + error.message);
    rows.push(...data as Row[]);
  }
  return rows;
}

export async function readDirectWorkspace(client: SupabaseClient): Promise<State> {
  const [rows, patients, doctors] = await Promise.all([
    readRows<DocumentRow>(client, 'documents', 'id,filename,mime_type,sha256,byte_size,created_at,status,metadata', 'queue_position'),
    readRows<PatientRow>(client, 'patients', 'id,name,dob,source,address,mobile_number,phone_number,email'),
    readRows<DoctorRow>(client, 'gp_users', 'id,name,source,phone_number,email'),
  ]);
  const legacyIds = rows.filter(row => !Array.isArray(row.metadata?.activity)).map(row => row.id);
  const [extractions, filings, receipts, events] = await Promise.all([
    legacyRows<LegacyExtraction>(client, 'document_extractions', 'document_id,method,fields', legacyIds, 'document_id'),
    legacyRows<LegacyFiling>(client, 'filing_reviews', 'document_id,fields', legacyIds, 'document_id'),
    legacyRows<LegacyReceipt>(client, 'filing_receipts', 'document_id,payload', legacyIds, 'document_id'),
    legacyRows<LegacyEvent>(client, 'document_audit_events', 'document_id,event', legacyIds, 'ordinal'),
  ]);
  const extracted = new Map(extractions.map(row => [row.document_id, row]));
  const filed = new Map(filings.map(row => [row.document_id, row.fields]));
  const receiptsByDocument = new Map(receipts.map(row => [row.document_id, row.payload]));
  const activity = new Map<string, Document['activity']>();
  for (const row of events) {
    if (!activity.has(row.document_id)) activity.set(row.document_id, []);
    activity.get(row.document_id)!.push(row.event);
  }

  const documents = rows.map(row => {
    const details = extracted.get(row.id);
    const document: Document = {
      extraction: details?.fields, extractionMethod: details?.method,
      filing: filed.get(row.id), receipt: receiptsByDocument.get(row.id),
      ...row.metadata,
      id: row.id, batchId: row.metadata?.batchId ?? row.id, name: row.filename, mime: row.mime_type,
      hash: row.sha256, size: row.byte_size, createdAt: new Date(row.created_at).toISOString(), status: row.status,
      revision: row.metadata?.revision ?? 0, activity: row.metadata?.activity ?? activity.get(row.id) ?? [],
    };
    knownRevisions.set(document, row.metadata?.revision);
    return document;
  });
  return {
    documents,
    patients: patients.map((row): Patient => ({
      id: row.id, name: row.name, dob: row.dob, source: row.source, address: row.address ?? undefined,
      mobileNumber: row.mobile_number ?? undefined, phoneNumber: row.phone_number ?? undefined, email: row.email ?? undefined,
    })),
    doctors: doctors.map((row): Doctor => ({
      id: row.id, name: row.name, source: row.source, phoneNumber: row.phone_number ?? undefined, email: row.email ?? undefined,
    })),
  };
}

function documentMetadata(document: Document) {
  const { id, name, mime, hash, size, createdAt, status, ...metadata } = document;
  return metadata;
}

export async function saveDirectWorkspace(client: SupabaseClient, previous: State, next: State) {
  const before = new Map(previous.documents.map(document => [document.id, document]));
  const added = next.documents.filter(document => !before.has(document.id));
  if (added.length) {
    const queueStart = -Date.now() * 1000;
    const { error } = await client.from('documents').insert(added.map((document, index) => ({
      id: document.id, filename: document.name, mime_type: document.mime, sha256: document.hash,
      byte_size: document.size, created_at: document.createdAt, status: document.status,
      queue_position: queueStart + index, metadata: documentMetadata(document),
    })));
    if (error) throw new Error('Could not add Supabase documents: ' + error.message);
  }

  for (const document of next.documents) {
    const old = before.get(document.id);
    if (!old || isDeepStrictEqual(document, old)) continue;
    const revision = knownRevisions.get(old);
    const update = client.from('documents').update({ status: document.status, metadata: documentMetadata(document) })
      .eq('id', document.id).eq('status', old.status);
    const { data, error } = await (revision === undefined
      ? update.is('metadata->>revision', null)
      : update.eq('metadata->>revision', String(revision))).select('id');
    if (error) throw new Error('Could not update a Supabase document: ' + error.message);
    if (data?.length !== 1) throw new Error('A document changed or was removed. Refresh the queue and try again.');
  }
}
