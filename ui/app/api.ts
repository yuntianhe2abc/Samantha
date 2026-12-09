import { createClient } from '@supabase/supabase-js';

const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const localDemo = process.env.NODE_ENV === 'development' && process.env.NEXT_PUBLIC_SAMANTHA_REQUIRE_LOGIN === 'false';
export const auth = !localDemo && process.env.NEXT_PUBLIC_SUPABASE_URL && publishableKey
  ? createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, publishableKey)
  : null;

const base = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function request(path: string, token: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (options.body && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const response = await fetch(base + '/api' + path, { ...options, headers, cache: 'no-store' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new ApiError(typeof error.message === 'string' ? error.message : 'Request failed (' + response.status + ').', response.status);
  }
  return response;
}

export async function json<T>(path: string, token: string, options?: RequestInit): Promise<T> {
  return (await request(path, token, options)).json() as Promise<T>;
}

export type Status = 'queued' | 'processing' | 'review' | 'approved' | 'filed' | 'failed' | 'trash';
export type Folder = 'Correspondence' | 'Investigations';
export type Inbox = 'Doctor’s Inbox' | 'Patient’s File';
export type Filing = {
  patientId: string; reportDate: string | null; subject: string; source: string | null;
  folder: Folder; doctorId: string; category: string; verifiedDob?: string;
  overrideReason?: string; singleDocumentConfirmed?: boolean; patientCompletedForm?: boolean;
  acceptedPatientRecommendation?: boolean;
};
export type DirectorySelection = Pick<Filing, 'patientId' | 'doctorId' | 'acceptedPatientRecommendation'>;
export type DirectoryDraft = DirectorySelection & { revision: number };
export type Doc = {
  id: string; batchId: string; name: string; mime: string; createdAt: string; size: number;
  displaySubject?: string | null;
  status: Status; revision: number; folderOverride?: Folder; error?: string; filing?: Filing & { inbox?: Inbox };
  extractionMethod?: string;
  extraction?: {
    patientName: string | null; dob: string | null; reportDate: string | null; subject: string | null;
    source: string | null; gpName: string | null; category: string | null; notes: string | null; multipleDocuments: boolean; patientCompletedForm?: boolean;
  };
  matches: { patientId: string; doctorId: string };
  patientCandidates?: Array<{ patientId: string; reasons: string[] }>;
  patientIdentifierMatches?: Record<string, string[]>;
  verified: boolean;
  reviewReasons: string[];
  identityObservations?: Array<{ kind: 'patient' | 'gp'; name: string; dob?: string | null; role?: string; page: number | null }>;
  receipt?: { id: string; filedAt: string; filedBy: string };
  activity: Array<{ at: string; actor: string; action: string }>;
};
export type Workspace = {
  patients: Array<{ id: string; name: string; dob: string | null; source?: 'demo' | 'assessment' | 'practice' }>;
  doctors: Array<{ id: string; name: string; source?: 'demo' | 'assessment' | 'practice' }>;
  categories: Array<{ name: string; inbox: Inbox; folder: Folder; reportMetadata: 'required' | 'registration' | 'patient-form-only' }>;
  folders: Folder[];
  extractionAvailable: boolean;
  highlightDebug?: boolean;
};

export const labels: Record<Status, string> = {
  queued: 'Queued', processing: 'Extracting', review: 'Review', approved: 'Approved',
  filed: 'Filed', failed: 'Extraction failed', trash: 'Recycled',
};

export function formatDate(value?: string | null) {
  if (!value) return '—';
  const date = new Date(value.length === 10 ? value + 'T12:00:00Z' : value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('en-AU', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Australia/Sydney',
  }).format(date);
}

export function download(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
}
