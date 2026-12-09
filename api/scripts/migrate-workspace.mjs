import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { config } from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { applyLocalMigrations, openLocalDatabase } from '../dist/store.js';
import { createS3Storage } from '../dist/s3-storage.js';

config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });
const directory = resolve(fileURLToPath(new URL('../', import.meta.url)), process.env.SAMANTHA_DATA_DIR ?? '.samantha');
const apply = process.argv.includes('--apply');
const localFiles = process.argv.includes('--local-files');
const copyOriginals = process.argv.includes('--copy-originals');
if ((localFiles && !apply) || (copyOriginals && apply)) {
  throw new Error('Use --apply --local-files for a local cutover, or --copy-originals on its own.');
}
const { SUPABASE_URL: url, S3_DOCUMENTS_BUCKET: bucket, AWS_REGION: region } = process.env;
const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const remote = apply || copyOriginals ? (() => {
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY.');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
})() : undefined;

async function verifyOriginal(doc) {
  const bytes = await readFile(resolve(directory, doc.id));
  if (bytes.length !== doc.size || digest(bytes) !== doc.hash) throw new Error('Local document integrity check failed for ' + doc.id);
  return bytes;
}

async function copyFiles(documents) {
  const storage = createS3Storage(bucket, region ?? 'ap-southeast-2');
  for (const doc of documents) {
    const bytes = await verifyOriginal(doc);
    await storage.put(doc.id, bytes, doc.mime).catch(error => {
      if (error?.$metadata?.httpStatusCode !== 412) throw error;
    });
    if (digest(await storage.get(doc.id)) !== doc.hash) throw new Error('S3 object integrity check failed for ' + doc.id);
  }
}

if (copyOriginals) {
  if (!bucket) throw new Error('Set S3_DOCUMENTS_BUCKET to copy originals.');
  const result = await remote.rpc('samantha_read_workspace').single();
  if (result.error) throw new Error('Could not read the Supabase workspace.');
  await copyFiles(result.data.state.documents);
  console.log('Verified S3 copies for ' + result.data.state.documents.length + ' Supabase document records.');
  process.exit(0);
}

const client = await openLocalDatabase(directory);
let state;
try {
  state = (await client.query('select * from public.samantha_read_workspace()')).rows[0]?.state;
} finally {
  await client.close();
}
if (!state) throw new Error('Start the local API to initialise its database before migration.');
for (const doc of state.documents) await verifyOriginal(doc);
console.log(JSON.stringify({
  documents: state.documents.length,
  assessmentDocuments: state.documents.filter(doc => doc.assessmentIdentityImported).length,
  patients: state.patients.length,
  assessmentPatients: state.patients.filter(row => row.source === 'assessment').length,
  incompleteAssessmentPatients: state.patients.filter(row => row.source === 'assessment' && !row.dob).length,
  gpUsers: state.doctors.length,
  assessmentGpUsers: state.doctors.filter(row => row.source === 'assessment').length,
  linkedObservations: state.documents.reduce((sum, doc) => sum + (doc.identityObservations?.length ?? 0), 0),
  auditEvents: state.documents.reduce((sum, doc) => sum + doc.activity.length, 0),
}, null, 2));

if (process.argv.includes('--verify-roundtrip')) {
  const copy = new PGlite();
  try {
    await applyLocalMigrations(copy);
    await copy.query('select public.samantha_write_workspace($1, $2::jsonb)', [null, JSON.stringify(state)]);
    const restored = (await copy.query('select * from public.samantha_read_workspace()')).rows[0].state;
    assert.deepEqual(restored, state);
    console.log('The PostgreSQL schema restored the complete snapshot and preserved all relationships.');
  } finally {
    await copy.close();
  }
}

if (!apply) process.exit(0);
if (!localFiles && !bucket) throw new Error('Set S3_DOCUMENTS_BUCKET or use --apply --local-files.');
if (localFiles && bucket) throw new Error('Leave S3_DOCUMENTS_BUCKET empty for a local-files cutover.');
const schema = await remote.from('patients').select('address,mobile_number,phone_number,email').limit(0);
if (schema.error) throw new Error('Apply the Supabase directory contacts migration first.');
const planned = await remote.rpc('samantha_read_workspace').maybeSingle();
if (planned.error) throw new Error('Could not read the target. Apply the Supabase migrations first.');
const legacy = await remote.from('samantha_workspace').select('state').eq('id', 1).maybeSingle();
if (legacy.error) throw new Error('Could not check the target legacy workspace.');
if (planned.data?.state?.documents?.length || legacy.data?.state?.documents?.length ||
    [planned.data?.state?.patients, planned.data?.state?.doctors].flat().some(row => row && row.source !== 'demo') ||
    (legacy.data?.state?.patients?.length ?? 0) || (legacy.data?.state?.doctors?.length ?? 0)) {
  throw new Error('The target workspace already contains data. Use an empty Supabase workspace.');
}

const contactFields = ['address', 'mobileNumber', 'phoneNumber', 'email'];
for (const directoryKey of ['patients', 'doctors']) {
  const existing = new Map(planned.data?.state?.[directoryKey]?.map(row => [row.id, row]));
  for (const row of state[directoryKey]) {
    const target = existing.get(row.id);
    if (target && contactFields.some(field => row[field] !== target[field])) {
      throw new Error('An existing target directory record has different contact details. Use an empty Supabase workspace.');
    }
  }
}
if (!localFiles) await copyFiles(state.documents);
const written = await remote.rpc('samantha_write_workspace', {
  p_expected_version: planned.data?.version ?? null, p_state: state,
});
if (written.error) throw new Error('Could not commit the target database. Uploaded originals can be reused on retry.');
const verified = await remote.rpc('samantha_read_workspace').single();
if (verified.error || verified.data?.state?.documents?.length !== state.documents.length) {
  throw new Error('The target verification could not confirm the imported document count.');
}
console.log(localFiles
  ? 'Supabase database migration complete. Document originals remain in the local file directory.'
  : 'Supabase migration complete. Document IDs, storage keys and directory relationships were preserved.');
