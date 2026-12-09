import { z } from 'zod';

export const evidenceField = z.enum(['patientName', 'dob', 'reportDate', 'subject', 'source', 'gpName', 'category']);
export type EvidenceField = z.infer<typeof evidenceField>;
export const filingEvidenceField = z.enum(['reportDate', 'source']);
export type FilingEvidenceField = z.infer<typeof filingEvidenceField>;
export const highlightDebugEvent = z.object({
  field: filingEvidenceField,
  status: z.enum(['clicked', 'rendered', 'ambiguous', 'no-text-layer', 'no-match', 'no-search-value', 'search-error', 'preview-load-error', 'render-error']),
  method: z.enum(['saved', 'pdf-text', 'docx-text', 'image']).optional(),
  candidates: z.array(z.object({
    page: z.number().int().positive().optional(), quote: z.string().max(240).optional(),
  })).max(4).optional(),
});
export type HighlightDebugEvent = z.infer<typeof highlightDebugEvent>;
export type EvidenceBox = { left: number; top: number; right: number; bottom: number };
export type FieldEvidence = { page: number; boxes: EvidenceBox[]; quote: string; boxedText?: string; method: 'ocr' | 'text' };
export type OcrPage = {
  pageNumber: number;
  width: number;
  height: number;
  unit?: string;
  words?: Array<{ content: string; polygon: number[]; confidence?: number }>;
};
export type IdentityGroup = 'patient' | 'gp';
export type IdentityDetail = 'name' | 'dob' | 'phone' | 'email' | 'address';
export type IdentityHighlight = ({ group: IdentityGroup; field: IdentityDetail } |
  { group: 'document'; field: FilingEvidenceField; quote?: string }) &
  ({ page: number; boxes: EvidenceBox[] } | { start: number; end: number });

const contactText = (text: string) => text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');
const token = (text: string) => text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];
const givenLabels = ['first name', 'given names', 'given name'];
const surnameLabels = ['surname', 'family name', 'last name'];
const fieldLabels: Partial<Record<EvidenceField | IdentityDetail, string[]>> = {
  patientName: ['patient full name', 'patient name', 'full name', 'patient', ...givenLabels, ...surnameLabels],
  dob: ['date of birth', 'birth date', 'd o b', 'dob'],
  gpName: ['receiving gp', 'referring gp', 'receiving doctor', 'referring doctor', 'referred by', 'addressed to', 'referrer', 'gp'],
  reportDate: ['date of report', 'report date', 'date reported', 'issued on', 'date issued', 'date'],
  source: ['contact of source', 'issuing organisation', 'sending organisation', 'sender', 'from'],
  phone: ['patient phone', 'gp phone', 'mobile phone number', 'mobile number', 'phone number', 'telephone number',
    'home phone', 'work phone', 'mobile', 'phone', 'telephone', 'tel'],
  email: ['patient email address', 'gp email address', 'patient email', 'gp email', 'email address', 'e mail', 'email'],
  address: ['patient address', 'gp address', 'practice address', 'residential address', 'postal address', 'street address', 'address'],
};

export function identityTextLocation(text: string, quote: string, field: EvidenceField | IdentityDetail) {
  const start = text.indexOf(quote);
  if (start < 0 || text.indexOf(quote, start + 1) >= 0) return null;
  const before = text.slice(Math.max(0, start - 85), start);
  let prefixLength = 0;
  for (const label of fieldLabels[field] ?? []) {
    const suffix = new RegExp('\\b' + label.replace(/ /g, '[ .-]*') + '[ \\t]*(?:[:.\\-–][ \\t]*)?(?:\\r?\\n[ \\t]*)?$', 'i');
    prefixLength = Math.max(prefixLength, before.match(suffix)?.[0].length ?? 0);
  }
  return { start: start - prefixLength, end: start + quote.length };
}

export function contactEvidenceFromOcr(pages: OcrPage[], quote: string, field?: EvidenceField | IdentityDetail) {
  const target = contactText(quote);
  if (!target || target.length > 200) return null;
  let match: { page: number; boxes: EvidenceBox[]; quote: string } | null = null;
  for (const page of pages) {
    if (!(page.width > 0 && page.height > 0)) continue;
    const words = page.words ?? [];
    for (const [start, word] of words.entries()) {
      const first = contactText(word.content);
      if (first !== target && !target.startsWith(first + ' ')) continue;
      let phrase = '';
      for (let i = start; i < words.length; i++) {
        const current = words[i];
        phrase += (i === start ? '' : ' ') + contactText(current.content);
        if (!target.startsWith(phrase)) break;
        if (phrase !== target) continue;
        const matched = words.slice(start, i + 1);
        const boxes = matched.map(value => wordBox(page, value));
        if (!boxes.every(box => box !== null)) break;
        const region = includeLabel(page, start, boxes, field ? fieldLabels[field] : undefined);
        const location = { page: page.pageNumber, boxes: region.boxes, quote: words.slice(region.start, i + 1).map(value => value.content).join(' ') };
        if (match) return null;
        match = location;
        break;
      }
    }
  }
  return match;
}

export function evidenceValues(field: EvidenceField, value: string) {
  const variants = [value];
  if ((field === 'dob' || field === 'reportDate') && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-');
    const date = new Date(value + 'T12:00:00Z');
    if (!Number.isNaN(date.getTime())) {
      for (const y of [year, year.slice(-2)]) {
        for (const d of new Set([day, String(Number(day))])) {
          for (const m of new Set([month, String(Number(month))])) variants.push(d + '/' + m + '/' + y);
        }
      }
      for (const style of ['short', 'long'] as const) {
        const name = new Intl.DateTimeFormat('en-AU', { month: style, timeZone: 'UTC' }).format(date);
        variants.push(Number(day) + ' ' + name + ' ' + year, day + ' ' + name + ' ' + year);
      }
    }
  }
  const names = token(value);
  if (field === 'patientName' && names.length === 2) variants.push(names[1] + ' ' + names[0]);
  if (field === 'gpName' && /^dr\.?\s/i.test(value)) variants.push(value.replace(/^dr\.?\s+/i, ''));
  return variants.map(token);
}

export function reportDateOnlyMatchesProcedure(text: string, value: string) {
  const variants = evidenceValues('reportDate', value).map(words => words.join('[\\s./-]+'));
  const dates = new RegExp('\\b(?:' + [...new Set(variants)].join('|') + ')\\b', 'gi');
  let procedureDate = false;
  for (const match of text.matchAll(dates)) {
    const prefix = text.slice(Math.max(0, match.index - 85), match.index);
    if (/\b(?:date\s+of\s+(?:report|issue)|report\s+(?:date|issued)|date\s+(?:reported|issued)|issued\s+on)\s*[:.-]?\s*$/i.test(prefix)) return false;
    if (/\b(?:date\s+of\s+(?:procedure|examination|service)|(?:procedure|examination|exam|service)\s+date)\s*[:.-]?\s*$/i.test(prefix)) procedureDate = true;
  }
  return procedureDate;
}

export function evidenceFromOcr(pages: OcrPage[], field: EvidenceField, value: string, hint?: number, sourceQuotes: string[] = []): FieldEvidence | null {
  const variants = evidenceValues(field, value);
  const quotes = sourceQuotes.map(token).filter(words => words.length && words.length <= 14).slice(0, 4);
  const inferred = field === 'subject' || field === 'category';
  // Quotes support inferred labels. A name in separate form cells must still match the complete extracted name.
  const splitName = field === 'patientName' && quotes.length > 1 &&
    quotes.flat().sort().join(' ') === token(value).sort().join(' ');
  const ordered = [...pages].sort((a, b) => Number(b.pageNumber === hint) - Number(a.pageNumber === hint));
  const requireUnique = field === 'reportDate' || field === 'source';
  const exact = new Map<string, FieldEvidence>();
  for (const page of ordered) {
    if (!(page.width > 0 && page.height > 0)) continue;
    const words = page.words ?? [];
    const tokens = words.flatMap((word, wordIndex) => token(word.content).map(text => ({ text, wordIndex })));
    const matchesAt = (index: number, variant: string[]) =>
      variant.every((text, offset) => tokens[index + offset]?.text === text);
    const boxAt = (index: number, variant: string[], labels = fieldLabels[field]): FieldEvidence | null => {
      if (!variant.length || !matchesAt(index, variant)) return null;
      const end = index + variant.length - 1;
      const first = tokens[index].wordIndex;
      const last = tokens[end].wordIndex;
      const matched = words.slice(first, last + 1);
      const quote = matched.map(word => word.content).join(' ');
      if (tokens[index - 1]?.wordIndex === first || tokens[end + 1]?.wordIndex === last) return null;
      if ((field === 'patientName' || field === 'gpName') && matched.some(word => word.content.includes('@'))) return null;
      const boxes = matched.map(word => wordBox(page, word));
      if (!boxes.every(box => box !== null)) return null;
      const region = includeLabel(page, first, boxes, labels);
      const boxedText = requireUnique ? words.slice(region.start, last + 1).map(word => word.content).join(' ') : undefined;
      return { page: page.pageNumber, boxes: region.boxes, quote, ...(boxedText ? { boxedText } : {}), method: 'ocr' };
    };
    const find = (variant: string[]): FieldEvidence | null => {
      for (const [index] of tokens.entries()) {
        const match = boxAt(index, variant);
        if (match) return match;
      }
      return null;
    };
    const combine = (matches: Array<FieldEvidence | null>): FieldEvidence | null => {
      if (matches.every(match => match !== null)) {
        const boxes = matches.flatMap(match => match.boxes);
        if (Math.max(...boxes.map(box => box.bottom)) - Math.min(...boxes.map(box => box.top)) < .16) {
          return { page: page.pageNumber, boxes, quote: matches.map(match => match.quote).join(' '), method: 'ocr' };
        }
      }
      return null;
    };
    if (field === 'patientName') {
      const name = variants[0];
      const afterLabel = (labels: string[], part: string[]) => {
        const candidates = labels.map(token);
        for (const [index] of tokens.entries()) {
          for (const label of candidates) {
            if (!matchesAt(index, label)) continue;
            const match = boxAt(index + label.length, part, labels);
            if (match) return match;
          }
        }
        return null;
      };
      for (let split = 1; split < name.length; split++) {
        const match = combine([
          afterLabel(givenLabels, name.slice(0, split)),
          afterLabel(surnameLabels, name.slice(split)),
        ]);
        if (match) return match;
      }
    }
    if (splitName) {
      const match = combine(quotes.map(find));
      if (match) return match;
    }
    for (const variant of inferred ? [...quotes, ...variants] : variants) {
      if (requireUnique) {
        for (const [index] of tokens.entries()) {
          const match = boxAt(index, variant);
          if (match) exact.set(JSON.stringify([match.page, match.boxes]), match);
          if (exact.size > 1) return null;
        }
        continue;
      }
      const match = find(variant);
      if (match) return match;
    }
  }
  return exact.values().next().value ?? null;
}

function wordBox(page: OcrPage, word: NonNullable<OcrPage['words']>[number]) {
  if (word.polygon?.length !== 8 || (word.confidence !== undefined && word.confidence < .55)) return null;
  const x = word.polygon.filter((_, i) => i % 2 === 0);
  const y = word.polygon.filter((_, i) => i % 2 === 1);
  return checkedBox(Math.min(...x) / page.width, Math.min(...y) / page.height,
    Math.max(...x) / page.width, Math.max(...y) / page.height);
}

function includeLabel(page: OcrPage, valueIndex: number, values: EvidenceBox[], labels: string[] = []) {
  const value = { boxes: values, start: valueIndex };
  if (!values.length || !labels.length) return value;
  const words = page.words ?? [];
  const accepted = new Set(labels.map(label => token(label).join(' ')));
  let labelStart = valueIndex;
  const preceding: string[] = [];
  for (let i = valueIndex - 1; i >= Math.max(0, valueIndex - 7); i--) {
    preceding.unshift(...token(words[i].content));
    if (accepted.has(preceding.join(' '))) labelStart = i;
  }
  if (labelStart === valueIndex) return value;
  const label = bounds(words.slice(labelStart, valueIndex).flatMap(word => {
    const box = wordBox(page, word);
    return box ? [box] : [];
  }));
  const first = values[0];
  if (!label || first.top - label.bottom > .025 || label.top - first.bottom > .025 ||
      first.left - label.right > .35 || label.left - first.right > .08) return value;
  const firstLine = values.filter(box => box.top < first.bottom && box.bottom > first.top);
  const combined = bounds([label, ...firstLine]);
  return combined && combined.bottom - combined.top <= .08
    ? { boxes: [combined, ...values.filter(box => !firstLine.includes(box))], start: labelStart }
    : value;
}

function bounds(boxes: EvidenceBox[]) {
  if (!boxes.length) return null;
  return checkedBox(Math.min(...boxes.map(box => box.left)), Math.min(...boxes.map(box => box.top)),
    Math.max(...boxes.map(box => box.right)), Math.max(...boxes.map(box => box.bottom)));
}

export function checkedBox(left: number, top: number, right: number, bottom: number): EvidenceBox | null {
  if (![left, top, right, bottom].every(Number.isFinite) || left < 0 || top < 0 || right > 1 || bottom > 1 ||
      left >= right || top >= bottom || bottom - top > .3) return null;
  return { left, top, right, bottom };
}
