import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { importAssessment } from './assessment';
import { demoDoctors, demoPatients, type Doctor, type Document, type Patient } from './domain';
import { readDirectWorkspace, saveDirectWorkspace } from './hosted-workspace';
import { createS3Storage } from './s3-storage';

export const demoEnabled = () => process.env.SAMANTHA_DEMO === 'true';
export const authRequired = () => process.env.SAMANTHA_AUTH_REQUIRED === 'true';
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const supplied = Boolean(process.env.SUPABASE_URL || supabaseKey);
if (supplied && !(process.env.SUPABASE_URL && supabaseKey)) {
  throw new Error('Set both SUPABASE_URL and SUPABASE_SECRET_KEY.');
}
export const supabase = supplied ? createClient(
  process.env.SUPABASE_URL!, supabaseKey!,
  { auth: { persistSession: false, autoRefreshToken: false } },
) : null;
if (authRequired() && !supabase) throw new Error('Supabase is required when sign-in is enforced.');

const directory = resolve(process.env.SAMANTHA_DATA_DIR ?? '.samantha');
const bucket = process.env.S3_DOCUMENTS_BUCKET;
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(process.env.SAMANTHA_BIND_HOST ?? '127.0.0.1');
const s3 = bucket ? createS3Storage(bucket, process.env.AWS_REGION ?? 'ap-southeast-2') : null;
const statePath = resolve(directory, 'state.json');
const assessmentPath = resolve(directory, 'assessment-identities.json');
let database: Promise<PGlite> | undefined;
let useDirectTables = false;

export interface State { documents: Document[]; patients: Patient[]; doctors: Doctor[] }
export interface Snapshot { state: State; version: number | null }

export async function readHostedWorkspace(): Promise<Snapshot | null> {
  if (!supabase) return null;
  if (useDirectTables) return { state: await readDirectWorkspace(supabase), version: null };
  const { data, error } = await supabase.rpc('samantha_read_workspace').maybeSingle();
  if (!error) return data as Snapshot | null;
  if (['42703', '42P01', 'PGRST202'].includes(error.code)) {
    const batchColumn = await supabase.from('documents').select('batch_id').limit(0);
    if (batchColumn.error?.code === '42703') {
      const state = await readDirectWorkspace(supabase);
      useDirectTables = true;
      return { state, version: null };
    }
  }
  throw new Error('Could not load Supabase workspace: ' + error.message);
}

function initialState(): State {
  return {
    documents: [],
    patients: demoEnabled() ? demoPatients : [],
    doctors: demoEnabled() ? demoDoctors : [],
  };
}

export async function applyLocalMigrations(client: PGlite) {
  const installed = await client.query<{ installed: boolean }>(
    "select to_regprocedure('public.samantha_read_workspace()') is not null as installed",
  );
  if (!installed.rows[0].installed) {
    const schema = await readFile(resolve(__dirname, '../../supabase/migrations/202612090001_relational_workspace.sql'), 'utf8');
    await client.exec(schema);
  }
  const contacts = await client.query<{ installed: boolean }>(
    "select exists (select from information_schema.columns where table_schema = 'public' and table_name = 'patients' and column_name = 'mobile_number') as installed",
  );
  if (!contacts.rows[0].installed) {
    const schema = await readFile(resolve(__dirname, '../../supabase/migrations/202612090002_directory_contacts.sql'), 'utf8');
    await client.exec(schema);
  }
  const reportDate = await client.query<{ required: boolean }>(
    "select is_nullable = 'NO' as required from information_schema.columns where table_schema = 'public' and table_name = 'filing_reviews' and column_name = 'report_date'",
  );
  if (reportDate.rows[0]?.required) {
    const schema = await readFile(resolve(__dirname, '../../supabase/migrations/202612090003_optional_report_date.sql'), 'utf8');
    await client.exec(schema);
  }
}

export async function openLocalDatabase(dataDirectory = directory) {
  await mkdir(dataDirectory, { recursive: true });
  const client = new PGlite(resolve(dataDirectory, 'postgres'));
  try {
    await client.waitReady;
    await applyLocalMigrations(client);
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

function localDatabase() {
  return database ??= openLocalDatabase();
}

export async function closeLocalDatabase() {
  const client = database;
  database = undefined;
  if (client) await (await client).close();
}

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function loadState(): Promise<Snapshot> {
  if (supabase) {
    if (!s3 && (!loopback || process.env.NODE_ENV === 'production')) {
      throw new Error('Set S3_DOCUMENTS_BUCKET for the hosted workspace.');
    }
    if (!s3) await mkdir(directory, { recursive: true });
    const schemas = await Promise.all([
      supabase.from('patients').select('address,mobile_number,phone_number,email').limit(0),
      supabase.from('gp_users').select('phone_number,email').limit(0),
    ]);
    if (schemas.some(result => result.error)) throw new Error('Could not read the Supabase directory. Check the server key and apply the directory contacts migration.');
    const data = await readHostedWorkspace();
    if (data) return data;
    const legacy = await supabase.from('samantha_workspace').select('state').eq('id', 1).maybeSingle();
    if (legacy.error) throw new Error('Could not load the legacy Supabase workspace.');
    const previous = legacy.data?.state as State | undefined;
    for (const document of previous?.documents ?? []) {
      const original = await getFile(document.id).catch(() => undefined);
      if (!original || createHash('sha256').update(original).digest('hex') !== document.hash) {
        throw new Error('Copy the original files to the configured storage before migrating the legacy Supabase workspace.');
      }
    }
    const state = previous && (previous.documents.length || previous.patients.length || previous.doctors.length) ? previous : initialState();
    return { state, version: await saveState(state, null) };
  }

  const client = await localDatabase();
  const snapshot = (await client.query<Snapshot>('select * from public.samantha_read_workspace()')).rows[0];
  const legacy = await readJson(statePath) as State | undefined;
  const state = snapshot?.state ?? legacy ?? initialState();
  const assessment = await readJson(assessmentPath);
  const changed = assessment ? importAssessment(state, assessment, legacy?.documents) : false;
  if (!snapshot || changed) {
    return { state, version: await saveState(state, snapshot?.version ?? null) };
  }
  return snapshot;
}

export async function saveState(state: State, version: number | null, previous?: State): Promise<number | null> {
  if (supabase) {
    if (useDirectTables) {
      if (!previous) throw new Error('Read the Supabase document list before writing.');
      await saveDirectWorkspace(supabase, previous, state);
      return null;
    }
    const { data, error } = await supabase.rpc('samantha_write_workspace', { p_expected_version: version, p_state: state });
    if (error || typeof data !== 'number') throw new Error('Could not save Supabase workspace. Use one active API instance.');
    return data;
  }
  const client = await localDatabase();
  const result = await client.query<{ version: number }>(
    'select public.samantha_write_workspace($1, $2::jsonb) as version',
    [version, JSON.stringify(state)],
  );
  return result.rows[0].version;
}

export async function unreferencedFiles(ids: string[]): Promise<string[]> {
  if (!supabase || !ids.length) return ids;
  const { data, error } = await supabase.from('documents').select('id').in('id', ids);
  if (error) return [];
  const retained = new Set(data.map(item => item.id));
  return ids.filter(id => !retained.has(id));
}

export async function putFile(id: string, data: Buffer, mime: string) {
  if (s3) return s3.put(id, data, mime);
  await writeFile(resolve(directory, id), data, { flag: 'wx' });
}

export async function getFile(id: string) {
  if (s3) return s3.get(id);
  return readFile(resolve(directory, id));
}

export async function removeFile(id: string) {
  if (s3) return s3.remove(id);
  const { rm } = await import('node:fs/promises');
  await rm(resolve(directory, id), { force: true });
}
