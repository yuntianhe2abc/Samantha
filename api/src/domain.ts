import { z } from 'zod';
import type { EvidenceField, FieldEvidence, IdentityHighlight } from './evidence';

export const categories = [
  'Admissions summary', 'Advance care planning', 'Allied health letter', 'Certificate',
  'Clinical notes', 'Clinical photograph', 'Consent form', 'DAS21', 'Discharge summary',
  'ECG', 'Email', 'Form', 'Immunisation', 'Indigenous PIP', 'Letter',
  'Medical imaging report', 'MyHealth registration', 'New PT registration form',
  'Pathology results', 'Patient consent', 'Record request', 'Referral letter',
  'Workcover', 'Workcover consent',
] as const;

const doctorReview = new Set<string>([
  'Admissions summary', 'Advance care planning', 'Allied health letter', 'Clinical notes',
  'Clinical photograph', 'DAS21', 'Discharge summary', 'ECG', 'Immunisation', 'Letter',
  'Medical imaging report', 'Pathology results', 'Referral letter', 'Workcover',
]);
const investigations = new Set<string>(['ECG', 'Medical imaging report', 'Pathology results']);
export const folders = ['Correspondence', 'Investigations'] as const;
export type Folder = typeof folders[number];
export const inboxes = ['Doctor’s Inbox', 'Patient’s File'] as const;
export type Category = typeof categories[number];
export type Status = 'queued' | 'processing' | 'review' | 'approved' | 'filed' | 'failed' | 'trash';

export function reportMetadataPolicy(category: Category | null): 'required' | 'registration' | 'patient-form-only' {
  if (category === 'New PT registration form' || category === 'MyHealth registration') return 'registration';
  return category === 'Form' ? 'patient-form-only' : 'required';
}

export function missingReportMetadata(fields: {
  category: Category | null; patientCompletedForm?: boolean; reportDate?: string | null; source?: string | null;
}) {
  const policy = reportMetadataPolicy(fields.category);
  if (policy === 'registration' || (policy === 'patient-form-only' && fields.patientCompletedForm)) return [];
  const issues: string[] = [];
  if (!fields.reportDate || !isDate(fields.reportDate)) issues.push('Report date is required for this category.');
  if (!applicableValue(fields.source)) issues.push('Contact of source is required for this category.');
  return issues;
}

export function applicableValue(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && !/^(not applicable|n\/a)$/i.test(trimmed) ? trimmed : null;
}

export function routing(category: Category | null) {
  if (!category) return null;
  return {
    inbox: doctorReview.has(category) ? inboxes[0] : inboxes[1],
    folder: investigations.has(category) ? folders[1] : folders[0],
  };
}

export function isDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export const extractionSchema = z.object({
  patientName: z.string().nullable(),
  dob: z.string().nullable(),
  reportDate: z.string().nullable(),
  subject: z.string().nullable(),
  source: z.string().nullable(),
  gpName: z.string().nullable(),
  category: z.enum(categories).nullable(),
  patientCompletedForm: z.boolean().optional(),
  notes: z.string().nullable(),
  multipleDocuments: z.boolean(),
});
export type Extraction = z.infer<typeof extractionSchema>;

export function shortSubject(value: string | null | undefined): string | null {
  const subject = value?.trim().replace(/\s+/g, ' ');
  if (!subject) return null;
  const words = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu;
  if ([...subject.matchAll(words)].length <= 5) return subject;
  const lead = subject.split(/\s+(?:from|regarding|following|and)\s+|\s+[—–]\s+/i)[0];
  const leadWords = [...lead.matchAll(words)].length;
  if (leadWords >= 2 && leadWords <= 5) return lead;
  const condensed = subject.replace(/\bof (?:the|an?) /gi, '');
  const sixth = [...condensed.matchAll(words)][5];
  return sixth ? condensed.slice(0, sixth.index).trimEnd().replace(/[\s,;:/—–(]+$/u, '') : condensed;
}

export function hasInvalidDobNote(notes: string | null | undefined) {
  return (notes ?? '').split(/[.;]/).some(clause =>
    /\b(?:DOB|date of birth|birth date)\b/i.test(clause) && /\b(?:invalid|impossible)\b/i.test(clause));
}

const optionalMetadata = z.string().nullish().transform(applicableValue);

export const filingSchema = z.object({
  patientId: z.string().min(1).max(100),
  reportDate: optionalMetadata.pipe(z.string().refine(isDate, 'Use a valid report date').nullable()),
  subject: z.string().trim().min(1).max(200),
  source: optionalMetadata.pipe(z.string().max(200).nullable()),
  folder: z.enum(folders),
  doctorId: z.string().max(100),
  category: z.enum(categories),
  patientCompletedForm: z.boolean().optional(),
  verifiedDob: z.string().max(10).optional(),
  overrideReason: z.string().trim().max(300).optional(),
  acceptedPatientRecommendation: z.boolean().optional(),
  singleDocumentConfirmed: z.boolean().optional(),
});
export type Filing = z.infer<typeof filingSchema> & { inbox: typeof inboxes[number] };

export interface Activity { at: string; actor: string; action: string }
export interface Receipt { id: string; filedAt: string; target: 'Samantha' | 'PMS sandbox'; filedBy: string; fields: Filing }
export interface Document {
  id: string;
  batchId: string;
  name: string;
  mime: string;
  hash: string;
  size: number;
  createdAt: string;
  status: Status;
  previousStatus?: Status;
  revision: number;
  folderOverride?: Folder;
  extraction?: Extraction;
  extractionMethod?: string;
  patientContact?: PatientContact;
  fieldEvidence?: Partial<Record<EvidenceField, FieldEvidence>>;
  identityHighlights?: IdentityHighlight[];
  identityObservations?: IdentityObservation[];
  assessmentIdentityImported?: boolean;
  assessmentDobReconciled?: boolean;
  filing?: Filing;
  error?: string;
  receipt?: Receipt;
  activity: Activity[];
}
export type DirectorySource = 'demo' | 'assessment' | 'practice';
export interface Patient {
  id: string;
  name: string;
  dob: string | null;
  address?: string;
  mobileNumber?: string;
  phoneNumber?: string;
  email?: string;
  source?: DirectorySource;
}
export interface Doctor {
  id: string;
  name: string;
  phoneNumber?: string;
  email?: string;
  source?: DirectorySource;
}
export type PatientContact = { emails: string[]; phones: string[]; addresses?: string[] };
export type IdentityObservation =
  | { kind: 'patient'; name: string; dob: string | null; page: number | null; patientId: string;
      dobIssue?: 'invalid_source' | 'needs_verification' }
  | { kind: 'gp'; name: string; role: 'receiving' | 'referring'; page: number | null; doctorId: string };
export const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/^dr\.?\s+/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const normalizePatientName = (value: string) => normalize(value).replace(/^(?:mr|mrs|ms|miss|mx|master|dr|prof)\s+/, '');

export function normalizePatientEmail(value: string | undefined) {
  const email = value?.trim().toLowerCase() ?? '';
  return /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(email) ? email : '';
}

export function normalizePatientPhone(value: string | undefined) {
  const phone = value?.trim() ?? '';
  if (!/^\+?[\d() .-]+$/.test(phone)) return '';
  const digits = phone.replace(/\D/g, '').replace(/^(?:00)?61(\d{9})$/, '0$1');
  return /^0[234578]\d{8}$/.test(digits) ? digits : '';
}

const addressWords: Record<string, string> = {
  ave: 'avenue', blvd: 'boulevard', cr: 'crescent', ct: 'court', dr: 'drive', ln: 'lane',
  pde: 'parade', pl: 'place', rd: 'road', st: 'street', tce: 'terrace',
};
export function normalizePatientAddress(value?: string) {
  return (value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').map(word => addressWords[word] ?? word).join(' ');
}

function patientIdentity(extraction: Extraction | undefined) {
  const name = normalizePatientName(extraction?.patientName ?? '');
  const invalidDob = hasInvalidDobNote(extraction?.notes) || Boolean(extraction?.dob && !isDate(extraction.dob));
  const dob = invalidDob ? null : extraction?.dob ?? null;
  return { name, dob, invalidDob };
}

type ContactCheck = 'match' | 'different' | 'missing' | 'unavailable';

function checkContact(document: string[] | undefined, directory: string[]): ContactCheck {
  if (!document?.length) return 'unavailable';
  const values = directory.filter(Boolean);
  if (!values.length) return 'missing';
  return values.some(value => document.includes(value)) ? 'match' : 'different';
}

function comparePatientContact(patient: Patient, contact?: PatientContact) {
  const email = checkContact(contact?.emails, [normalizePatientEmail(patient.email)]);
  const phone = checkContact(contact?.phones, [normalizePatientPhone(patient.mobileNumber), normalizePatientPhone(patient.phoneNumber)]);
  const directoryAddress = normalizePatientAddress(patient.address);
  const address = checkContact(contact?.addresses, [/\d/.test(directoryAddress) && /\p{L}/u.test(directoryAddress) ? directoryAddress : '']);
  return { email, phone, address };
}

export function matchedPatientIdentifiers(extraction: Extraction, patients: Patient[], contact?: PatientContact) {
  if (extraction.multipleDocuments) return {};
  const { name, dob } = patientIdentity(extraction);
  return Object.fromEntries(patients.flatMap(patient => {
    const { email, phone, address } = comparePatientContact(patient, contact);
    const matches = [
      name && name === normalizePatientName(patient.name) && 'Name',
      dob && dob === patient.dob && 'Date of birth',
      email === 'match' && 'Email', phone === 'match' && 'Phone', address === 'match' && 'Address',
    ].filter((value): value is string => typeof value === 'string' && Boolean(value));
    return matches.length ? [[patient.id, matches] as const] : [];
  }));
}

export function matches(extraction: Extraction | undefined, patients: Patient[], doctors: Doctor[], contact?: PatientContact) {
  const { name, dob } = patientIdentity(extraction);
  const gpName = normalize(extraction?.gpName ?? '');
  const sameIdentity = dob && name ? patients.filter(patient => patient.dob === dob && normalizePatientName(patient.name) === name) : [];
  const candidate = sameIdentity.length === 1 ? sameIdentity[0] : undefined;
  const { email, phone } = candidate ? comparePatientContact(candidate, contact) : {};
  const sameGp = doctors.filter(doctor => gpName && normalize(doctor.name) === gpName);
  return {
    patientId: candidate && !extraction?.multipleDocuments && email !== 'different' && phone !== 'different' ? candidate.id : '',
    doctorId: sameGp.length === 1 ? sameGp[0].id : '',
  };
}

function isNearNamePart(first: string, second: string) {
  if (first === second) return true;
  if (Math.min(first.length, second.length) < 3 || Math.abs(first.length - second.length) > 1) return false;
  const [short, long] = first.length <= second.length ? [first, second] : [second, first];
  const offset = short.split('').findIndex((letter, index) => letter !== long[index]);
  if (offset < 0) return true;
  if (short.length !== long.length) return short.slice(offset) === long.slice(offset + 1);
  return short.slice(offset + 1) === long.slice(offset + 1) ||
    (short[offset] === long[offset + 1] && short[offset + 1] === long[offset] && short.slice(offset + 2) === long.slice(offset + 2));
}

export function suggestPatients(extraction: Extraction | undefined, patients: Patient[], contact?: PatientContact) {
  if (!extraction || extraction.multipleDocuments) return [];
  const { name, dob, invalidDob } = patientIdentity(extraction);
  const names = name.split(' ').filter(Boolean).sort();
  const sameIdentityCount = name && dob ? patients.filter(patient => patient.dob === dob && normalizePatientName(patient.name) === name).length : 0;
  return patients.flatMap(patient => {
    const directoryName = normalizePatientName(patient.name);
    const parts = directoryName.split(' ').filter(Boolean).sort();
    const nameMatches = Boolean(name && name === directoryName);
    const similarName = names.length >= 2 && parts.length === names.length && parts.some(part => names.includes(part)) &&
      parts.every((part, index) => isNearNamePart(part, names[index]));
    const dobMatches = Boolean(dob && dob === patient.dob);
    const { email, phone, address } = comparePatientContact(patient, contact);
    const contactMatches = Number(email === 'match') + Number(phone === 'match');
    const sharesName = parts.some(part => names.includes(part));
    if (!similarName && !nameMatches && !contactMatches && !(dobMatches && (sharesName || address === 'match')) &&
      !(sharesName && address === 'match')) return [];

    const reasons: string[] = [];
    if (!nameMatches) reasons.push(name ? 'Name differs from the document.' : 'Patient name could not be read from the document.');
    if (!patient.dob) reasons.push('Date of birth is missing in the directory.');
    if (!dob) reasons.push(invalidDob ? 'Date of birth in the document is invalid.' : 'Date of birth could not be read from the document.');
    else if (patient.dob && !dobMatches) reasons.push('Date of birth differs from the document.');
    if (nameMatches && dobMatches && sameIdentityCount > 1) reasons.push('More than one patient has this name and date of birth.');
    if (email === 'different') reasons.push('Email differs from the document.');
    if (email === 'missing') reasons.push('Email is missing in the directory.');
    if (phone === 'different') reasons.push('Phone number differs from the document.');
    if (phone === 'missing') reasons.push('Phone number is missing in the directory.');
    if (address === 'different') reasons.push('Address differs from the document.');
    if (address === 'missing') reasons.push('Address is missing in the directory.');
    if (!reasons.length) return [];
    return [{ patientId: patient.id, reasons, score: Number(nameMatches) * 4 + Number(similarName) * 2 + Number(dobMatches) * 4 + contactMatches * 3 + Number(address === 'match') * 2 }];
  }).sort((first, second) => second.score - first.score).map(({ patientId, reasons }) => ({ patientId, reasons }));
}

export const demoPatients: Array<Patient & { dob: string }> = [
  { id: 'p-101', name: 'Harper Bennett', dob: '1978-04-22' },
  { id: 'p-102', name: 'Harper Bennett', dob: '1993-11-07' },
  { id: 'p-103', name: 'Maya Chen', dob: '1987-09-15' },
  { id: 'p-104', name: 'Noah Wilson', dob: '1969-02-08' },
  { id: 'p-105', name: 'Avery Patel', dob: '1994-06-12' },
  { id: 'p-106', name: 'Ruby Nguyen', dob: '1981-01-26' },
];
export const demoDoctors: Doctor[] = [
  { id: 'gp-201', name: 'Dr Amelia Fraser' },
  { id: 'gp-202', name: 'Dr Oliver Tan' },
  { id: 'gp-203', name: 'Dr Priya Shah' },
];
