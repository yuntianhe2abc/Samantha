import 'dotenv/config';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { extractIdentities } from '../dist/extractor.js';

if (!process.env.OPENAI_API_KEY) throw new Error('Set OPENAI_API_KEY before collecting assessment identities.');
const source = resolve(process.argv[2] ?? 'test-docs');
const dataDirectory = resolve(process.env.SAMANTHA_DATA_DIR ?? 'api/.samantha');
const files = (await readdir(source)).filter(name => /\.(pdf|docx)$/i.test(name)).sort();
if (files.length === 0) throw new Error('No PDF or DOCX assessment files were found.');
const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(3, files.length) }, async () => {
  while (next < files.length) {
    const name = files[next++];
    const bytes = await readFile(resolve(source, name));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const mime = /\.pdf$/i.test(name) ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    let identities;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        identities = await extractIdentities(bytes, name, mime);
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await wait(1000 * (attempt + 1));
      }
    }
    results.push({ name, hash, ...identities });
  }
}));
await mkdir(dataDirectory, { recursive: true });
await writeFile(resolve(dataDirectory, 'assessment-identities.json'),
  JSON.stringify(results.sort((a, b) => a.name.localeCompare(b.name)), null, 2), { flag: 'wx' });
console.log('Collected patient and GP observations from ' + results.length + ' assessment documents.');
