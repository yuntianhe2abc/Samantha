import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { demoDoctors, demoPatients, type Extraction } from './domain';

const reports = [
  { name: 'Northbank Radiology — Left foot ultrasound.pdf', source: 'Northbank Radiology', subject: 'Ultrasound of the left foot', category: 'Medical imaging report', patient: 0, doctor: 0, date: '2026-12-04' },
  { name: 'Harbour Pathology — Full blood count.pdf', source: 'Harbour Pathology', subject: 'Full blood count', category: 'Pathology results', patient: 2, doctor: 1, date: '2026-12-03' },
  { name: 'New patient registration — Noah Wilson.pdf', source: null, subject: 'New patient registration', category: 'New PT registration form', patient: 3, doctor: null, date: null },
  { name: 'Wattle Hospital — Discharge summary.pdf', source: 'Wattle Hospital', subject: 'Discharge summary', category: 'Discharge summary', patient: 4, doctor: 2, date: '2026-12-01' },
] as const;

export async function demoReport(report: typeof reports[number]) {
  const patient = demoPatients[report.patient];
  const doctor = report.doctor === null ? null : demoDoctors[report.doctor];
  const fields: Extraction = {
    patientName: patient.name, dob: patient.dob, gpName: doctor?.name ?? null,
    reportDate: report.date, source: report.source, subject: report.subject,
    category: report.category, notes: null, multipleDocuments: false,
  };
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const navy = rgb(0.08, 0.19, 0.21);
  page.drawRectangle({ x: 0, y: 720, width: 595, height: 122, color: rgb(0.92, 0.96, 0.95) });
  page.drawText(report.source ?? report.subject, { x: 44, y: 778, size: 23, font: bold, color: navy });
  page.drawText('SYNTHETIC DEMONSTRATION DOCUMENT', { x: 45, y: 746, size: 10, font: bold, color: navy });
  const rows: Array<[string, string | null]> = [
    ['Document type', report.category], ['Report date', report.date], ['Patient', patient.name],
    ['Date of birth', patient.dob], ['Addressed to', doctor?.name ?? 'Practice administration'],
    ['Subject', report.subject],
  ];
  rows.forEach(([label, value], index) => {
    if (!value) return;
    const y = 671 - index * 35;
    page.drawText(label, { x: 45, y, size: 11, font: bold, color: navy });
    page.drawText(value, { x: 172, y, size: 12, font: normal, color: navy });
  });
  page.drawLine({ start: { x: 45, y: 468 }, end: { x: 550, y: 468 }, thickness: 1, color: rgb(0.8, 0.85, 0.83) });
  page.drawText('Prepared for the Samantha practical assessment.', { x: 45, y: 438, size: 12, font: normal, color: navy });
  page.drawText('This sample contains fictional identities and no clinical findings.', { x: 45, y: 418, size: 12, font: normal, color: navy });
  return { name: report.name, buffer: Buffer.from(await pdf.save()), fields };
}

export const createDemoBatch = () => Promise.all(reports.map(demoReport));
