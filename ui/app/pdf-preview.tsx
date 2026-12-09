'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react';
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from 'pdfjs-dist';
import { chooseReportDateLocation, debugCandidate, findIdentitiesOnPage, forField, IdentityBoxes,
  type HighlightFocus, type IdentityHighlight, type IdentityValue, type SourceLocationResult } from './source-evidence';

type PageHighlight = Extract<IdentityHighlight, { page: number }>;

export function PdfPreview({ url, name, highlights, legacy, focus, onPageCount, onLocation }: {
  url: string; name: string; highlights: IdentityHighlight[]; legacy: IdentityValue[]; focus?: HighlightFocus; onPageCount: (count: number) => void;
  onLocation?: (selection: HighlightFocus, result: SourceLocationResult) => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState<{ message: string; status: 'preview-load-error' | 'render-error' }>();
  const [renderedPage, setRenderedPage] = useState(0);
  const [localHighlights, setLocalHighlights] = useState<IdentityHighlight[]>([]);
  const [located, setLocated] = useState<{ focus: HighlightFocus; match: PageHighlight; method: 'saved' | 'pdf-text' }>();
  const [unavailable, setUnavailable] = useState<HighlightFocus>();
  const handled = useRef<HighlightFocus>(undefined);
  const reported = useRef<HighlightFocus>(undefined);
  const canvasSlot = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const report = useCallback((selection: HighlightFocus, result: SourceLocationResult) => {
    if (!onLocation || reported.current === selection) return;
    reported.current = selection;
    onLocation(selection, result);
  }, [onLocation]);

  useEffect(() => {
    if (focus && error) report(focus, { status: error.status });
  }, [error, focus, report]);

  useEffect(() => {
    let active = true;
    let loading: PDFDocumentLoadingTask | undefined;
    async function load() {
      try {
        const library = await import('pdfjs-dist/build/pdf.min.mjs');
        if (!active) return;
        library.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
        loading = library.getDocument({ url, isEvalSupported: false, useSystemFonts: true });
        const document = await loading.promise;
        if (active) {
          setPdf(document);
          onPageCount(document.numPages);
        }
      } catch (failure) {
        if (active) {
          if (process.env.NODE_ENV === 'development') console.warn('PDF preview failed.', failure);
          setError({ message: 'This PDF could not be previewed. Download the original to open it.', status: 'preview-load-error' });
        }
      }
    }
    void load();
    return () => { active = false; void loading?.destroy().catch(() => undefined); };
  }, [url, onPageCount]);

  useEffect(() => {
    if (!pdf) return;
    let active = true;
    let rendering: RenderTask | undefined;
    async function draw(document: PDFDocumentProxy) {
      try {
        const source = await document.getPage(page);
        if (!active) return;
        const viewport = source.getViewport({ scale: 1.6 });
        const canvas = window.document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        rendering = source.render({ canvas, viewport });
        await rendering.promise;
        if (active) {
          canvasSlot.current?.replaceChildren(canvas);
          setRenderedPage(page);
        }
      } catch {
        if (active) setError({ message: 'This PDF page could not be rendered. Download the original to open it.', status: 'render-error' });
      }
    }
    void draw(pdf);
    return () => { active = false; rendering?.cancel(); };
  }, [pdf, page]);

  useEffect(() => {
    const identities = legacy.filter(value => value.group !== 'document');
    if (!pdf || !identities.length) return;
    let active = true;
    void pdf.getPage(page).then(source => findIdentitiesOnPage(source, identities)).then(({ matches }) => {
      if (active) setLocalHighlights(matches);
    }).catch(() => { if (active) setLocalHighlights([]); });
    return () => { active = false; };
  }, [page, pdf, legacy]);

  useEffect(() => {
    if (!focus || !pdf || handled.current === focus) return;
    let active = true;
    const current = focus;
    function show(match: PageHighlight, method: 'saved' | 'pdf-text') {
      if (!active) return;
      handled.current = current;
      setLocated({ focus: current, match, method });
      setPage(match.page);
    }
    const saved = highlights.filter((match): match is PageHighlight =>
      'page' in match && match.page <= pdf.numPages && forField(match, current.field));
    const best = saved.find(match => match.field === 'name') ?? saved[0];
    if (best) show(best, 'saved');
    else {
      const candidates = legacy.filter(value => forField(value, current.field));
      const document = pdf;
      function unavailable(status: SourceLocationResult['status'], matches?: PageHighlight[]) {
        if (!active) return;
        setUnavailable(current);
        report(current, { status, method: 'pdf-text', candidates: matches?.map(match => debugCandidate(match)) });
      }
      async function search() {
        if (!candidates.length) return unavailable('no-search-value');
        const requireUnique = candidates.some(candidate => candidate.group === 'document');
        const found: PageHighlight[] = [];
        let hasText = false;
        for (const number of new Set([page, ...Array.from({ length: document.numPages }, (_, index) => index + 1)])) {
          if (!active) return;
          const result = await findIdentitiesOnPage(await document.getPage(number), candidates);
          if (!active) return;
          hasText ||= result.hasText;
          for (const match of result.matches) {
            if (!('page' in match)) continue;
            if (!requireUnique) return show(match, 'pdf-text');
            found.push(match);
            if (found.length > 1 && current.field !== 'reportDate') return unavailable('ambiguous', found);
          }
        }
        const best = current.field === 'reportDate' ? chooseReportDateLocation(found) : found[0];
        if (best) show(best, 'pdf-text');
        else if (found.length) unavailable('ambiguous', found.slice(0, 4));
        else unavailable(hasText ? 'no-match' : 'no-text-layer');
      }
      void search().catch(() => unavailable('search-error'));
    }
    return () => { active = false; };
  }, [focus, highlights, legacy, page, pdf, report]);

  useEffect(() => {
    if (!located || located.focus !== focus || located.match.page !== renderedPage || renderedPage !== page) return;
    const container = scroller.current;
    const target = located.match.boxes[0];
    const paper = canvasSlot.current;
    if (!container || !target || !paper) return;
    const containerRect = container.getBoundingClientRect();
    const paperRect = paper.getBoundingClientRect();
    container.scrollTo({ top: container.scrollTop + paperRect.top - containerRect.top + target.top * paperRect.height - container.clientHeight / 3 });
    report(located.focus, { status: container.querySelector('.identity-box') ? 'rendered' : 'render-error',
      method: located.method, candidates: [debugCandidate(located.match)] });
  }, [focus, located, page, renderedPage, report]);

  const matches = [...highlights, ...localHighlights.filter(match => 'page' in match && match.page === page &&
    legacy.some(value => value.group === match.group && value.field === match.field))].filter(match => forField(match, focus?.field));
  if (focus && located?.focus === focus && !matches.some(match => match.group === located.match.group && match.field === located.match.field && 'page' in match && match.page === page)) {
    matches.push(located.match);
  }

  function turn(next: number) {
    setPage(next);
    scroller.current?.scrollTo({ top: 0, left: 0 });
  }

  if (error) return <div className="empty small" role="alert"><AlertCircle size={23} /><p>{error.message}</p></div>;
  return <div className="pdf-viewer">
    <div className="pdf-toolbar" aria-label="PDF controls">
      <div className="icon-group">
        <button className="icon-button" type="button" aria-label="Previous page" disabled={page === 1} onClick={() => turn(page - 1)}><ChevronLeft size={16} /></button>
        <span aria-live="polite">{pdf ? 'Page ' + page + ' of ' + pdf.numPages : 'Loading pages…'}</span>
        <button className="icon-button" type="button" aria-label="Next page" disabled={!pdf || page === pdf.numPages} onClick={() => turn(page + 1)}><ChevronRight size={16} /></button>
      </div>
      <div className="icon-group">
        <button className="icon-button" type="button" aria-label="Zoom out" disabled={!pdf || zoom <= 1} onClick={() => setZoom(value => value - .25)}><Minus size={15} /></button>
        <span>{Math.round(zoom * 100)}%</span>
        <button className="icon-button" type="button" aria-label="Zoom in" disabled={!pdf || zoom >= 2} onClick={() => setZoom(value => value + .25)}><Plus size={15} /></button>
      </div>
    </div>
    {focus && focus === unavailable && located?.focus !== focus && <p className="source-unavailable" role="status">Source location unavailable</p>}
    <div className="pdf-scroll" ref={scroller} aria-busy={page !== renderedPage}>
      <div className="pdf-paper" style={{ width: 100 * zoom + '%' }} role="img" aria-label={name + ', page ' + page}>
        <div ref={canvasSlot} />
        {renderedPage === page && <IdentityBoxes highlights={matches} page={page} />}
      </div>
    </div>
  </div>;
}
