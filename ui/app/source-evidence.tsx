'use client';

import { Fragment } from 'react';
import type { PDFPageProxy } from 'pdfjs-dist';

type Group = 'patient' | 'gp';
type Detail = 'name' | 'dob' | 'phone' | 'email' | 'address';
type Box = { left: number; top: number; right: number; bottom: number };
export type DocumentField = 'reportDate' | 'source';
type DocumentEvidence = { group: 'document'; field: DocumentField; quote?: string; dateLabel?: 'report' | 'date' };
export type HighlightField = Group | DocumentField;
export type HighlightFocus = { field: HighlightField };
export type IdentityHighlight = ({ group: Group; field: Detail } | DocumentEvidence) &
  ({ page: number; boxes: Box[] } | { start: number; end: number });
export type IdentityValue = ({ group: Group; field: 'name' | 'dob' } | DocumentEvidence) & { value: string };
export type PreviewHighlights = { highlights: IdentityHighlight[]; complete: boolean };
export type SourceLocationResult = {
  status: 'rendered' | 'ambiguous' | 'no-text-layer' | 'no-match' | 'no-search-value' | 'search-error' | 'preview-load-error' | 'render-error';
  method?: 'saved' | 'pdf-text' | 'docx-text' | 'image';
  candidates?: Array<{ page?: number; quote?: string }>;
};

export function isDocumentField(field?: HighlightField): field is DocumentField {
  return field === 'reportDate' || field === 'source';
}

export function debugCandidate(highlight: IdentityHighlight, text?: string) {
  const quote = highlight.group === 'document' ? highlight.quote : undefined;
  return 'page' in highlight ? { page: highlight.page, quote: quote?.slice(0, 240) }
    : { quote: (text?.slice(highlight.start, highlight.end) ?? quote)?.slice(0, 240) };
}

type ExtractedValues = { patientName?: string | null; dob?: string | null; gpName?: string | null; reportDate?: string | null; source?: string | null; multipleDocuments?: boolean };

export function forField(highlight: Pick<IdentityHighlight, 'group' | 'field'>, field?: HighlightField) {
  if (highlight.group === 'document') return highlight.field === field;
  return !field || highlight.group === field;
}

export function legacyIdentityValues(fields: ExtractedValues, data: PreviewHighlights): IdentityValue[] {
  if (fields.multipleDocuments) return [];
  const candidates = [
    { group: 'patient', field: 'name', value: fields.patientName },
    { group: 'patient', field: 'dob', value: fields.dob },
    { group: 'gp', field: 'name', value: fields.gpName },
    { group: 'document', field: 'reportDate', value: fields.reportDate },
    { group: 'document', field: 'source', value: fields.source },
  ] as const;
  return candidates.flatMap((candidate): IdentityValue[] =>
    candidate.value && (!data.complete || candidate.group === 'document') &&
    !data.highlights.some(match => match.group === candidate.group && match.field === candidate.field)
      ? [{ ...candidate, value: candidate.value }] : []);
}

const words = (text: string) => text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];
const legacyLabels = {
  dob: ['date of birth', 'birth date', 'd o b', 'dob'],
  patient: ['patient full name', 'patient name', 'patient'],
  gp: ['receiving gp', 'referring gp', 'addressed to', 'referred by', 'referrer', 'gp'],
  reportDate: ['date of report', 'report date', 'date reported', 'issued on', 'date issued', 'date'],
  source: ['contact of source', 'issuing organisation', 'sending organisation', 'sender', 'from'],
};
const labelsFor = (identity: IdentityValue) => legacyLabels[identity.field === 'name' ? identity.group : identity.field];
const dateLabels = [
  ...['date of report', 'report date', 'date reported', 'issued on', 'date issued', 'report issued'].map(text => ({ text, kind: 'report' as const })),
  ...['date of birth', 'birth date', 'dob', 'service date', 'date of service', 'date of procedure', 'procedure date', 'date of examination', 'exam date', 'examination date', 'collection date',
    'date collected', 'printed date', 'date printed', 'date sent', 'fax date'].map(text => ({ text, kind: 'other' as const })),
  { text: 'date', kind: 'date' as const },
].map(label => ({ ...label, tokens: words(label.text) }));

function sameLine(first: Box, second: Box) {
  const centerDifference = Math.abs(first.top + first.bottom - second.top - second.bottom) / 2;
  return centerDifference <= .55 * Math.max(first.bottom - first.top, second.bottom - second.top);
}

type PdfToken = { raw: string; itemIndex: number; start: number; end: number; text?: string; box: Box };

function findDateLabels(tokens: PdfToken[]) {
  const labels: Array<{ kind: 'report' | 'date' | 'other'; words: PdfToken[] }> = [];
  for (let index = 0; index < tokens.length; index++) {
    const first = tokens[index];
    const found = dateLabels.find(label => label.tokens.every((text, offset) =>
      tokens[index + offset]?.text === text && sameLine(first.box, tokens[index + offset].box)));
    if (!found || (found.kind === 'date' && !/^\s*:/.test(first.raw.slice(first.end)) && first.raw.trim().toLowerCase() !== 'date')) continue;
    labels.push({ kind: found.kind, words: tokens.slice(index, index + found.tokens.length) });
    index += found.tokens.length - 1;
  }
  return labels;
}

export function chooseReportDateLocation(matches: Array<Extract<IdentityHighlight, { page: number }>>) {
  if (matches.length <= 1) return matches[0];
  const priority = (match: typeof matches[number]) => match.group === 'document'
    ? match.dateLabel === 'report' ? 2 : Number(match.dateLabel === 'date') : 0;
  const highest = Math.max(...matches.map(priority));
  if (!highest) return undefined;
  const best = matches.filter(match => priority(match) === highest).sort((a, b) => a.page - b.page);
  if (best.length === 1) return best[0];
  const first = best[0];
  const firstBox = first.boxes[0];
  const firstQuote = first.group === 'document' && first.quote;
  const repeatedHeader = firstBox && firstQuote && new Set(best.map(match => match.page)).size === best.length && best.every(match => {
    const box = match.boxes[0];
    return match.group === 'document' && match.quote === firstQuote && box &&
      Math.abs(box.left - firstBox.left) < .015 && Math.abs(box.top - firstBox.top) < .015;
  });
  return repeatedHeader ? first : undefined;
}

function variants({ value, group, field }: IdentityValue) {
  const choices = [value];
  const nameWords = words(value);
  if (field === 'name' && group === 'patient' && nameWords.length === 2) choices.push(nameWords[1] + ' ' + nameWords[0]);
  if (field === 'name' && group === 'gp') choices.push(value.replace(/^dr\.?\s*/i, ''));
  if ((field === 'dob' || field === 'reportDate') && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-');
    const month = new Date(value + 'T12:00:00Z').toLocaleString('en-AU', { month: 'long', timeZone: 'UTC' });
    for (const year of [y, y.slice(-2)]) {
      choices.push(d + ' ' + m + ' ' + year, +d + ' ' + +m + ' ' + year, +d + ' ' + m + ' ' + year, d + ' ' + +m + ' ' + year);
    }
    for (const label of [month, month.slice(0, 3)]) choices.push(d + ' ' + label + ' ' + y, +d + ' ' + label + ' ' + y);
  }
  return choices.map(words).filter(choice => choice.length);
}

export async function findIdentitiesOnPage(page: PDFPageProxy, identities: IdentityValue[]) {
  const { Util } = await import('pdfjs-dist/build/pdf.min.mjs');
  const viewport = page.getViewport({ scale: 1 });
  const { items, styles } = await page.getTextContent();
  const tokens = items.flatMap((item, itemIndex) => {
    if (!('str' in item) || !item.str.trim()) return [];
    const [a, b, c, d, x, y] = Util.transform(viewport.transform, item.transform);
    const angle = Math.atan2(b, a);
    const u = Math.cos(angle);
    const v = Math.sin(angle);
    const height = Math.hypot(c, d);
    const ascent = (styles[item.fontName]?.ascent ?? .8) * height;
    const advance = (item.dir === 'ttb' ? item.height : item.width) / item.str.length;
    const emailSpans = [...item.str.matchAll(/\S+@\S+/g)];
    return [...item.str.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map(match => {
      const start = match.index * advance;
      const end = (match.index + match[0].length) * advance;
      const points = [start, end].flatMap(distance => [ascent, ascent - height].map(offset =>
        [x + u * distance + v * offset, y + v * distance - u * offset]));
      const xs = points.map(point => point[0] / viewport.width);
      const ys = points.map(point => point[1] / viewport.height);
      return {
        raw: item.str, itemIndex, start: match.index, end: match.index + match[0].length,
        text: emailSpans.some(email => match.index >= email.index && match.index < email.index + email[0].length)
          ? undefined : words(match[0])[0],
        box: {
          left: Math.max(0, Math.min(...xs)), right: Math.min(1, Math.max(...xs)),
          top: Math.max(0, Math.min(...ys)), bottom: Math.min(1, Math.max(...ys)),
        },
      };
    });
  });
  const reportDateLabels = identities.some(identity => identity.field === 'reportDate') ? findDateLabels(tokens) : [];
  const matches = identities.flatMap(identity => {
    const candidates = variants(identity);
    const labels = labelsFor(identity).map(words);
    const locations: IdentityHighlight[] = [];
    for (const [index] of tokens.entries()) {
      for (const candidate of candidates) {
        if (!candidate.every((word, offset) => tokens[index + offset]?.text === word)) continue;
        const found = tokens.slice(index, index + candidate.length);
        if (found.some(({ box }) => box.right <= box.left || box.bottom <= box.top)) continue;
        const values = found.map(item => item.box);
        let firstWord = index;
        if (identity.group === 'document' && values.some(box => box.top >= values[0].bottom || box.bottom <= values[0].top)) continue;
        const dateLabel = identity.field === 'reportDate' ? reportDateLabels
          .filter(label => {
            const last = label.words.at(-1)!.box;
            const gap = values[0].left - last.right;
            return gap >= -.005 && gap < .23 && sameLine(last, values[0]);
          })
          .sort((a, b) => b.words.at(-1)!.box.right - a.words.at(-1)!.box.right)[0] : undefined;
        if (dateLabel?.kind === 'other') continue;
        if (dateLabel) {
          const region = [...dateLabel.words.map(item => item.box), ...values];
          values.splice(0, values.length, {
            left: Math.min(...region.map(box => box.left)), right: Math.max(...region.map(box => box.right)),
            top: Math.min(...region.map(box => box.top)), bottom: Math.max(...region.map(box => box.bottom)),
          });
        }
        for (const label of identity.field === 'reportDate' ? [] : labels) {
          const start = index - label.length;
          if (start < 0 || !label.every((word, offset) => tokens[start + offset]?.text === word)) continue;
          const first = values[0];
          const preceding = tokens.slice(start, index).map(item => item.box);
          const last = preceding.at(-1)!;
          if (first.top - last.bottom > .025 || last.top - first.bottom > .025 ||
              first.left - last.right > .35 || last.left - first.right > .08) continue;
          const firstLine = values.filter(box => box.top < first.bottom && box.bottom > first.top);
          const region = [...preceding, ...firstLine];
          const top = Math.min(...region.map(box => box.top));
          const bottom = Math.max(...region.map(box => box.bottom));
          if (bottom - top > .08) continue;
          const boxed = {
            left: Math.min(...region.map(box => box.left)), top,
            right: Math.max(...region.map(box => box.right)), bottom,
          };
          values.splice(0, firstLine.length, boxed);
          firstWord = start;
          break;
        }
        const location = { ...identity, page: page.pageNumber, boxes: values };
        if (identity.group !== 'document') return [location];
        const segments: Array<{ raw: string; itemIndex: number; start: number; end: number }> = [];
        for (const word of [...(dateLabel?.words ?? []), ...tokens.slice(firstWord, index + candidate.length)]) {
          const previous = segments.at(-1);
          if (previous?.itemIndex === word.itemIndex) previous.end = word.end;
          else segments.push({ raw: word.raw, itemIndex: word.itemIndex, start: word.start, end: word.end });
        }
        const quote = segments.map(({ raw, start, end }) => raw.slice(start, raw[end] === ':' ? end + 1 : end)).join(' ');
        locations.push({ group: identity.group, field: identity.field, page: page.pageNumber, boxes: values, quote, dateLabel: dateLabel?.kind });
        break;
      }
    }
    return locations;
  });
  return { matches, hasText: tokens.length > 0 };
}

export function legacyTextHighlights(text: string, identities: IdentityValue[], onAmbiguous?: (matches: IdentityHighlight[]) => void): IdentityHighlight[] {
  const emails = [...text.matchAll(/\S+@\S+/g)];
  return identities.flatMap(identity => {
    const locations = new Map<number, IdentityHighlight>();
    for (const candidate of variants(identity)) {
      const pattern = new RegExp('(?<![\\p{L}\\p{N}@])' + candidate.join('[ \\t./-]+') + '(?![\\p{L}\\p{N}@])', 'giu');
      for (const match of text.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        if (emails.some(email => email.index < end && email.index + email[0].length > start)) continue;
        const prefix = text.slice(Math.max(0, start - 85), start);
        const labelLength = Math.max(0, ...labelsFor(identity).map(label =>
          prefix.match(new RegExp('\\b' + label + '[ \\t]*[:–-]?[ \\t]*(?:\\r?\\n[ \\t]*)?$', 'i'))?.[0].length ?? 0));
        locations.set(start, { ...identity, start: start - labelLength, end });
        if (locations.size > 1) {
          onAmbiguous?.([...locations.values()]);
          return [];
        }
      }
    }
    return [...locations.values()];
  });
}

const highlightLabel = (highlight: IdentityHighlight) => highlight.group === 'document'
  ? highlight.field === 'reportDate' ? 'Report date' : 'Contact of source'
  : (highlight.group === 'patient' ? 'Patient ' : 'GP ') + highlight.field;

function groupLineBoxes(boxes: Box[]) {
  const merged: Box[] = [];
  for (const box of boxes) {
    const previous = merged.at(-1);
    if (!previous || box.left < previous.left || box.left - previous.right > .02 || box.top >= previous.bottom || box.bottom <= previous.top) {
      merged.push({ ...box });
    } else {
      previous.right = Math.max(previous.right, box.right);
      previous.top = Math.min(previous.top, box.top);
      previous.bottom = Math.max(previous.bottom, box.bottom);
    }
  }
  return merged;
}

export function IdentityBoxes({ highlights, page }: { highlights: IdentityHighlight[]; page: number }) {
  const located = highlights.filter(highlight => 'page' in highlight && highlight.page === page);
  if (!located.length) return null;
  return <div className="identity-overlay" aria-label="Source highlights">
    {located.map((highlight, index) => 'boxes' in highlight && (
      <div key={index} aria-label={highlightLabel(highlight)}>
        {groupLineBoxes(highlight.boxes).map((box, word) => <span key={word} className="identity-box" style={{
          left: 100 * box.left + '%', top: 100 * box.top + '%',
          width: 100 * (box.right - box.left) + '%', height: 100 * (box.bottom - box.top) + '%',
        }} />)}
      </div>
    ))}
  </div>;
}

export function IdentityText({ text, highlights }: { text: string; highlights: IdentityHighlight[] }) {
  let cursor = 0;
  const ranges = highlights.filter(highlight => 'start' in highlight).sort((a, b) => a.start - b.start);
  const content = ranges.flatMap(({ start, end }) => {
    if (start < cursor || end <= start || end > text.length) return [];
    const previous = cursor;
    cursor = end;
    return [<Fragment key={start}>{text.slice(previous, start)}<mark>{text.slice(start, end)}</mark></Fragment>];
  });
  return <article className="text-sheet">{content}{text.slice(cursor) || (!text && 'This document has no extractable text.')}</article>;
}
