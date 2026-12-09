import { createHash } from 'node:crypto';
import { z } from 'zod';
import { hasInvalidDobNote, isDate, normalize, type Doctor, type Document, type IdentityObservation, type Patient } from './domain';

const pageSchema = z.number().int().positive().nullable();
const fileSchema = z.object({
  name: z.string(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  patients: z.array(z.object({ name: z.string(), dob: z.string().nullable(), page: pageSchema })),
  gps: z.array(z.object({ name: z.string(), role: z.enum(['receiving', 'referring']), page: pageSchema })),
});
export const assessmentSchema = z.array(fileSchema);

const cleanName = (name: string) => name.trim().replace(/\s+/g, ' ');
const personName = (name: string) => {
  const key = normalize(name);
  return Boolean(key && !/^(?:x+|redacted|unknown|unavailable|not provided|patient|n a|anonymous)+$/i.test(key));
};
const idFor = (prefix: string, value: string) => prefix + createHash('sha256').update(value).digest('hex').slice(0, 24);

export function importAssessment(
  state: { patients: Patient[]; doctors: Doctor[]; documents: Document[] },
  input: unknown,
  originalDocuments: Document[] = [],
) {
  const files = assessmentSchema.parse(input);
  const byHash = new Map(files.map(file => [file.hash, file]));
  const recorded = new Set(state.documents.map(document => document.hash));
  if (files.some(file => !recorded.has(file.hash))) {
    throw new Error('Upload the assessment documents to the workspace before importing their identity observations.');
  }
  const patients = new Map(state.patients.map(patient => [patient.id, patient]));
  const doctors = new Map(state.doctors.map(doctor => [doctor.id, doctor]));
  const originals = new Map(originalDocuments.map(document => [document.id, document.extraction]));
  const superseded = new Set<string>();
  let changed = false;
  for (const document of state.documents) {
    const file = byHash.get(document.hash);
    if (!file || document.assessmentDobReconciled || (document.assessmentIdentityImported && !originals.has(document.id))) continue;
    const previouslyImported = document.assessmentIdentityImported;
    const previousObservations = document.identityObservations ?? [];
    const primary = previouslyImported ? originals.get(document.id) : document.extraction;
    const invalidSource = hasInvalidDobNote(primary?.notes);
    const observations: IdentityObservation[] = [];
    const datesByName = new Map<string, Set<string>>();
    for (const patient of file.patients) {
      const key = normalize(patient.name);
      if (patient.dob && isDate(patient.dob)) {
        const dates = datesByName.get(key) ?? new Set();
        dates.add(patient.dob);
        datesByName.set(key, dates);
      }
    }
    for (const candidate of file.patients.filter(patient => personName(patient.name))) {
      const name = cleanName(candidate.name);
      const key = normalize(name);
      const sameDocumentDates = [...(datesByName.get(key) ?? [])];
      const reportedDob = sameDocumentDates.length === 1 ? sameDocumentDates[0] : null;
      const dob = !invalidSource && primary?.dob && isDate(primary.dob) &&
        normalize(primary.patientName ?? '') === key && primary.dob === reportedDob ? reportedDob : null;
      const patientId = idFor('assessment-p-', key + '|' + (dob ?? document.id));
      if (!patients.has(patientId)) patients.set(patientId, { id: patientId, name, dob, source: 'assessment' });
      observations.push({
        kind: 'patient', name, dob, page: candidate.page, patientId,
        dobIssue: invalidSource ? 'invalid_source' : !dob && sameDocumentDates.length ? 'needs_verification' : undefined,
      });
    }
    for (const candidate of file.gps.filter(doctor => personName(doctor.name))) {
      const name = cleanName(candidate.name);
      const doctorId = idFor('assessment-gp-', normalize(name));
      if (!doctors.has(doctorId)) doctors.set(doctorId, { id: doctorId, name, source: 'assessment' });
      observations.push({ kind: 'gp', name, role: candidate.role, page: candidate.page, doctorId });
    }
    document.identityObservations = observations;
    document.assessmentIdentityImported = true;
    document.assessmentDobReconciled = true;
    changed = true;
    const foundPatients = [...new Set(observations.flatMap(item => item.kind === 'patient' ? [item.patientId] : []))];
    const recipients = [...new Set(observations.flatMap(item =>
      item.kind === 'gp' && item.role === 'receiving' ? [item.doctorId] : []))];
    const referrals = [...new Set(observations.flatMap(item =>
      item.kind === 'gp' && item.role === 'referring' ? [item.doctorId] : []))];
    const foundGps = recipients.length ? recipients : referrals;
    if (document.extraction) {
      const onePatient = foundPatients.length === 1 ? patients.get(foundPatients[0]) : undefined;
      document.extraction.patientName = onePatient?.name ?? (foundPatients.length ? null : primary?.patientName ?? null);
      document.extraction.dob = onePatient?.dob ?? null;
      document.extraction.gpName = foundGps.length === 1 ? doctors.get(foundGps[0])!.name : null;
      document.extraction.multipleDocuments ||= foundPatients.length > 1;
    }
    const edited = !previouslyImported || observations.some(observation => observation.kind === 'patient' &&
      !previousObservations.some(previous => previous.kind === 'patient' && previous.patientId === observation.patientId &&
        previous.dob === observation.dob));
    if (edited) {
      for (const observation of previousObservations) {
        if (observation.kind === 'patient') superseded.add(observation.patientId);
      }
      document.activity.push({
        at: new Date().toISOString(), actor: 'system',
        action: previouslyImported ? 'Withheld conflicting assessment dates of birth' : 'Imported assessment identity observations',
      });
      document.revision++;
    }
  }
  if (superseded.size) {
    const referenced = new Set(state.documents.flatMap(document => [
      document.filing?.patientId, document.receipt?.fields.patientId,
      ...(document.identityObservations ?? []).flatMap(observation => observation.kind === 'patient' ? [observation.patientId] : []),
    ]));
    for (const id of superseded) {
      if (!referenced.has(id) && patients.get(id)?.source === 'assessment') patients.delete(id);
    }
  }
  state.patients = [...patients.values()];
  state.doctors = [...doctors.values()];
  return changed;
}
