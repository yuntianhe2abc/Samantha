import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createDemoBatch } from '../dist/demo.js';

const base = process.env.SAMANTHA_TEST_URL || 'http://localhost:4000';
const call = async (path, options) => {
  const response = await fetch(base + '/api' + path, options);
  if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status + ': ' + await response.text());
  return response.json();
};
const post = (path, body) => call(path, {
  method: 'POST',
  headers: body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
  body: body instanceof FormData ? body : JSON.stringify(body),
});

const [fixture] = await createDemoBatch();
const pdf = await PDFDocument.load(fixture.buffer);
const contacts = pdf.addPage();
const font = await pdf.embedFont(StandardFonts.Helvetica);
contacts.drawText([
  'Patient contact details for ' + fixture.fields.patientName,
  'Patient phone: 0400 555 019',
  'Patient email: patient@example.test',
  'Patient address: 10 Example Road, Sydney NSW 2000',
  '',
  'Receiving GP: ' + fixture.fields.gpName,
  'GP email: gp@example.test',
  'GP phone: 02 5550 0198',
  '',
  'Emergency contact email: emergency@example.test',
].join('\n'), { x: 40, y: 765, font, size: 12, lineHeight: 22 });
const data = new FormData();
data.append('files', new Blob([await pdf.save()], { type: 'application/pdf' }), 'Synthetic OCR smoke test.pdf');
if (process.argv[2]) {
  const dir = resolve(process.argv[2]);
  const files = await readdir(dir);
  for (const extension of ['.pdf', '.docx']) {
    const name = files.find(file => file.toLowerCase().endsWith(extension));
    if (name) data.append('files', new Blob([await readFile(resolve(dir, name))]), name);
  }
}
const { accepted } = await post('/documents/upload', data);
assert.equal(accepted.length, data.getAll('files').length);
let uploaded = [];
for (let i = 0; i < 160; i++) {
  const list = await call('/documents');
  uploaded = accepted.map(id => list.find(item => item.id === id));
  if (uploaded.every(item => ['review', 'failed'].includes(item.status))) break;
  await pause(1500);
}
for (const [index, item] of uploaded.entries()) {
  console.log({
    input: index ? 'de-identified attachment ' + index : 'synthetic PDF',
    status: item.status,
    method: item.extractionMethod,
    populatedFields: item.extraction ? Object.entries(item.extraction).filter(([key, value]) =>
      !['notes', 'multipleDocuments'].includes(key) && Boolean(value)).length : 0,
    error: item.error,
  });
}
const item = uploaded[0];
assert.equal(item.status, 'review');
assert.equal(item.extractionMethod, 'Azure OCR + OpenAI');
for (const field of ['patientName', 'dob', 'reportDate', 'source', 'gpName', 'category']) {
  assert.equal(item.extraction[field]?.toLowerCase(), fixture.fields[field]?.toLowerCase(), field);
}
assert.match(item.extraction.subject, /left\s+foot/i);
assert.match(item.extraction.subject, /ultrasound/i);
assert.equal(item.matches.patientId, 'p-101');
assert.equal(item.matches.doctorId, 'gp-201');
const { highlights, complete } = await call('/documents/' + item.id + '/identity-highlights');
assert.equal(complete, true);
for (const [group, field, page] of [
  ['patient', 'name', 1], ['patient', 'dob', 1], ['gp', 'name', 1],
  ['patient', 'phone', 2], ['patient', 'email', 2], ['patient', 'address', 2], ['gp', 'email', 2], ['gp', 'phone', 2],
]) {
  assert(highlights.some(item => item.group === group && item.field === field && item.page === page && item.boxes?.length), group + ' ' + field);
}
assert.equal(highlights.filter(item => item.field === 'email').length, 2);
const dobBox = highlights.find(item => item.group === 'patient' && item.field === 'dob')?.boxes?.[0];
assert(dobBox && dobBox.left < .16 && dobBox.right > .30, 'DOB highlight should cover the label and value');
const filed = await post('/documents/' + item.id + '/approve', { revision: item.revision, importNow: true, fields: {
  patientId: item.matches.patientId, doctorId: item.matches.doctorId,
  reportDate: item.extraction.reportDate, category: item.extraction.category,
  source: item.extraction.source, subject: item.extraction.subject, folder: 'Investigations',
} });
assert.equal(filed.receipt.fields.inbox, 'Doctor’s Inbox');
assert.equal(filed.receipt.target, 'Samantha');
console.log('Live Azure OCR + OpenAI extraction, source boxes, identity matching and direct import passed.');
assert(uploaded.every(document => document.status === 'review'), 'One or more attachments did not reach review');
