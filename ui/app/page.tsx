'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive, ArrowDownToLine, CircleHelp, FileStack,
  FolderOpen, GitMerge, Inbox, Menu, Plus, Search, Trash2, UploadCloud, X,
} from 'lucide-react';
import { ApiError, auth, json, type DirectoryDraft, type DirectorySelection, type Doc, type Filing, type Folder, type Workspace } from './api';
import { DocumentPreview, Review } from './review';
import { DocumentTable } from './document-table';
import type { HighlightField, HighlightFocus } from './source-evidence';

const views = [
  { id: 'queue', label: 'Document queue', icon: Inbox, title: 'Document queue', sub: 'Review incoming documents and prepare them for filing.' },
  { id: 'filed', label: 'Filed documents', icon: Archive, title: 'Filed documents', sub: 'Find archived documents and their filing receipts.' },
  { id: 'trash', label: 'Recycle bin', icon: Trash2, title: 'Recycle bin', sub: 'Restore documents that were removed from the queue.' },
] as const;
type View = typeof views[number]['id'];
type Dialog = 'upload' | 'folder' | 'split' | 'trash' | 'merge' | 'help';
const belongs = (doc: Doc, view: View) => view === 'queue'
  ? ['queued', 'processing', 'review', 'approved', 'failed'].includes(doc.status)
  : doc.status === view;
const requiresReview = (doc: Doc) => !doc.verified && ['review', 'failed', 'approved'].includes(doc.status);

function queuePriority(doc: Doc) {
  if (requiresReview(doc)) return 0;
  return doc.verified ? 2 : 1;
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.';
const inExtraction = (doc: Doc) => doc.status === 'queued' || doc.status === 'processing';

function Brand() {
  return <div className="brand"><div className="brand-mark"><FileStack size={21} strokeWidth={1.9} /></div>
    <div><strong>Samantha</strong><span>Document filing</span></div></div>;
}

export default function Home() {
  const [token, setToken] = useState<string | null>(auth ? null : '');
  const [signedIn, setSignedIn] = useState(!auth);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [workspace, setWorkspace] = useState<Workspace>();
  const [documents, setDocuments] = useState<Doc[]>([]);
  const [directoryDrafts, setDirectoryDrafts] = useState<Record<string, DirectoryDraft>>({});
  const [reviewError, setReviewError] = useState<{ id: string; message: string }>();
  const [view, setView] = useState<View>('queue');
  const [active, setActive] = useState('');
  const [sourceFocus, setSourceFocus] = useState<(HighlightFocus & { documentId: string; revision: number })>();
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<Dialog>();
  const [uploads, setUploads] = useState<File[]>([]);
  const [batchFolder, setBatchFolder] = useState<Folder | ''>('');
  const [ranges, setRanges] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [menu, setMenu] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const lastWorkspaceRefresh = useRef(0);

  useEffect(() => {
    if (!auth) return;
    let live = true;
    const { data } = auth.auth.onAuthStateChange((_event, session) => {
      if (!live) return;
      setToken(session?.access_token ?? '');
      setSignedIn(Boolean(session));
      if (!session) {
        lastWorkspaceRefresh.current = 0;
        setWorkspace(undefined);
        setDocuments([]);
        setDirectoryDrafts({});
        setReviewError(undefined);
      }
    });
    return () => { live = false; data.subscription.unsubscribe(); };
  }, []);

  const refresh = useCallback(async (access: string, signal?: AbortSignal) => {
    const [data, list] = await Promise.all([
      json<Workspace>('/workspace', access, { signal }),
      json<Doc[]>('/documents', access, { signal }),
    ]);
    if (!signal?.aborted) {
      lastWorkspaceRefresh.current = Date.now();
      setWorkspace(data);
      setDocuments(list);
      setConnectionError('');
    }
    return list;
  }, []);

  useEffect(() => {
    if (!signedIn || token === null || busy) return;
    const abort = new AbortController();
    let timer: number | undefined;
    async function poll(access: string) {
      let delay = 8000;
      try {
        const needsWorkspace = Date.now() - lastWorkspaceRefresh.current >= 60_000;
        const list = needsWorkspace
          ? await refresh(access, abort.signal)
          : await json<Doc[]>('/documents', access, { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (!needsWorkspace) {
          setDocuments(list);
          setConnectionError('');
        }
        delay = list.some(inExtraction) ? 2400 : 15_000;
      } catch (failure) {
        if (abort.signal.aborted) return;
        setConnectionError(errorMessage(failure));
        if (failure instanceof ApiError && (failure.status === 401 || failure.status === 403)) {
          lastWorkspaceRefresh.current = 0;
          setWorkspace(undefined);
          setDocuments([]);
          return;
        }
      }
      timer = window.setTimeout(() => void poll(access), delay);
    }
    void poll(token);
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [signedIn, token, busy, refresh]);

  useEffect(() => {
    if (dialog && modal.current && !modal.current.open) modal.current.showModal();
  }, [dialog]);

  useEffect(() => {
    if (menu && menuButton.current?.getClientRects().length) {
      navigation.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
    }
  }, [menu]);

  const action = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setError('');
    try { await work(); } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  };

  const mutate = <T,>(path: string, body?: unknown, method = 'POST') => json<T>(path, token ?? '', {
    method, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const current = views.find(item => item.id === view)!;
  const counts = useMemo(() => Object.fromEntries(views.map(group =>
    [group.id, documents.filter(doc => belongs(doc, group.id)).length])), [documents]);
  const queued = documents.filter(inExtraction).length;
  const verified = documents.filter(doc => doc.verified).length;
  const needsReview = documents.filter(requiresReview).length;
  const visible = documents.filter(doc => belongs(doc, view) && [
    doc.name, doc.filing?.subject, doc.extraction?.subject, doc.extraction?.patientName, doc.extraction?.source,
    doc.extraction?.gpName, doc.filing?.inbox,
    workspace?.patients.find(patient => patient.id === (doc.filing?.patientId ?? doc.matches.patientId))?.name,
    workspace?.doctors.find(doctor => doctor.id === (doc.filing?.doctorId ?? doc.matches.doctorId))?.name,
  ].some(value => value?.toLowerCase().includes(filter.trim().toLowerCase())));
  if (view === 'queue') visible.sort((first, second) => queuePriority(first) - queuePriority(second));
  const item = visible.find(doc => doc.id === active) ?? visible[0];
  const draft = item && directoryDrafts[item.id]?.revision === item.revision ? directoryDrafts[item.id] : undefined;
  function changeDirectory(selection: DirectorySelection) {
    if (!item) return;
    setReviewError(undefined);
    setDirectoryDrafts(previous => ({ ...previous, [item.id]: { ...selection, revision: item.revision } }));
  }
  const focus = item && sourceFocus?.documentId === item.id && sourceFocus.revision === item.revision ? sourceFocus : undefined;
  function focusField(field: HighlightField) {
    if (!item) return;
    setSourceFocus({ field, documentId: item.id, revision: item.revision });
  }
  function openDocument(id: string) {
    if (id !== item?.id) setSourceFocus(undefined);
    setActive(id);
  }
  const checked = selected.filter(id => visible.some(doc => doc.id === id));
  const chosen = documents.filter(doc => checked.includes(doc.id));
  const canEditBatch = chosen.every(doc => ['queued', 'review', 'failed'].includes(doc.status));
  const showUpload = () => { setUploads([]); setBatchFolder(''); setDialog('upload'); };
  const openFolder = () => { setBatchFolder(''); setDialog('folder'); };
  const tool = (name: 'split' | 'trash' | 'restore') => {
    if (name === 'restore' && item) return void action(async () => {
      await mutate('/documents/' + item.id + '/restore');
      await refresh(token ?? '');
      setSelected([]);
      setMessage('Document restored.');
    });
    setRanges('');
    if (name !== 'restore') setDialog(name);
  };
  const go = (next: View) => {
    setView(next); setSelected([]); setActive(''); setSourceFocus(undefined); setFilter(''); setMenu(false);
    if (menu) menuButton.current?.focus();
  };
  const autoBulkImport = () => action(async () => {
    const receipts = await mutate<unknown[]>('/documents/auto-bulk-import');
    await refresh(token ?? '');
    setSelected([]);
    setMessage(receipts.length
      ? receipts.length + (receipts.length === 1 ? ' verified document imported.' : ' verified documents imported.')
      : 'No verified documents are available to import.');
  });
  const submitReview = (fields: Filing) => item && action(async () => {
    setReviewError(undefined);
    try {
      await mutate('/documents/' + item.id + '/approve', { fields, revision: item.revision, importNow: true });
      setActive(item.id);
      await refresh(token ?? '');
      setDirectoryDrafts(previous => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
      setSelected(previous => previous.filter(id => id !== item.id));
      setMessage('Document imported. View it in Filed documents.');
    } catch (failure) {
      setReviewError({ id: item.id, message: errorMessage(failure) });
    }
  });
  const submitDialog = () => action(async () => {
    let feedback = '';
    if (dialog === 'upload') {
      const body = new FormData();
      uploads.forEach(file => body.append('files', file));
      if (batchFolder) body.append('folder', batchFolder);
      const result = await mutate<{ accepted: string[]; duplicates: string[] }>('/documents/upload', body);
      feedback = result.accepted.length + ' queued' + (result.duplicates.length ? ' · ' + result.duplicates.length + ' duplicate(s) skipped' : '') + '.';
      go('queue');
      setActive(result.accepted[0] ?? '');
    } else if (dialog === 'folder') {
      await mutate('/documents/folder', { ids: checked, folder: batchFolder }, 'PATCH');
      feedback = 'Storage folder applied to ' + checked.length + ' documents.';
    } else if (dialog === 'merge') {
      const { id } = await mutate<{ id: string }>('/documents/merge', { ids: checked });
      setFilter('');
      setActive(id);
      feedback = 'Merged PDF queued. Originals moved to the recycle bin.';
    } else if (dialog === 'split' && item) {
      const ids = await mutate<string[]>('/documents/' + item.id + '/split', { ranges });
      setFilter('');
      setActive(ids[0] ?? '');
      feedback = 'Split documents queued. Original moved to the recycle bin.';
    } else if (dialog === 'trash' && item) {
      await mutate('/documents/' + item.id + '/trash');
      feedback = 'Document moved to the recycle bin.';
    }
    setDialog(undefined);
    setSelected([]);
    await refresh(token ?? '');
    setMessage(feedback);
  });

  const signInClient = auth;
  if (signInClient && !signedIn) return <main className="login-page">
    <form className="panel login" onSubmit={event => {
      event.preventDefault();
      void action(async () => {
        const result = await signInClient.auth.signInWithPassword({ email, password });
        if (result.error) throw result.error;
      });
    }}>
      <Brand /><h1>Practice sign-in</h1>
      <label className="field"><span>Email</span><input type="email" autoComplete="username" value={email} onChange={event => setEmail(event.target.value)} required /></label>
      <label className="field"><span>Password</span><input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required /></label>
      {error && <p role="alert" className="notice warning">{error}</p>}
      <button className="button primary" disabled={busy || token === null}>Sign in</button>
    </form>
  </main>;

  const dialogTitle: Record<Dialog, string> = {
    upload: 'Upload documents', folder: 'Set storage folder', split: 'Split PDF', merge: 'Merge PDFs',
    trash: 'Move document to recycle bin?', help: 'Filing workspace help',
  };

  return <div className="shell">
    <aside className={'sidebar' + (menu ? ' open' : '')} onKeyDown={event => {
      if (event.key === 'Escape' && menu) {
        setMenu(false);
        menuButton.current?.focus();
      }
    }}>
      <Brand />
      <nav ref={navigation} id="workspace-navigation" aria-label="Workspace">
        {views.map(({ id, label, icon: Icon }) => <button key={id} className={id === view ? 'nav active' : 'nav'}
          aria-label={label} aria-current={id === view ? 'page' : undefined} type="button" onClick={() => go(id)}>
          <Icon size={18} /><span>{label}</span>{counts[id] > 0 && <small>{counts[id]}</small>}
        </button>)}
      </nav>
      <div className="sidebar-footer">
        <button className="nav" type="button" aria-label="Workspace help" onClick={() => { setMenu(false); setDialog('help'); }}><CircleHelp size={18} /><span>Workspace help</span></button>
        <div className="operator">
          <span className="avatar">{email ? email.slice(0, 2).toUpperCase() : 'RE'}</span>
          <div><strong>{email || 'Reception desk'}</strong><small>{auth ? 'Signed in' : 'Local workspace'}</small></div>
        </div>
        {signInClient && <button className="link-button signout" type="button" onClick={() => void signInClient.auth.signOut()}>Sign out</button>}
      </div>
    </aside>
    <main className="main">
      <div className="content">
        <header className="page-heading">
          <div className="page-heading-title">
            <button ref={menuButton} type="button" className="icon-button mobile-menu" aria-label="Toggle workspace menu" aria-expanded={menu} aria-controls="workspace-navigation" onClick={() => setMenu(!menu)}><Menu size={22} /></button>
            <div><h1>{current.title}</h1><p>{current.sub}</p></div>
          </div>
          <div className="heading-actions">
            {view === 'queue' && <button type="button" className="button primary" disabled={!workspace || busy} onClick={showUpload}><Plus size={18} /> Upload documents</button>}
          </div>
        </header>
        {view === 'queue' && workspace && <div className="overview">
          <div><strong>{needsReview}</strong><small>Needs review</small></div>
          <div><strong>{queued}</strong><small>In extraction</small></div>
          <div><strong>{verified}</strong><small>Verified for import</small></div>
          <div><strong>{counts.filed}</strong><small>Filed documents</small></div>
        </div>}
        {(error || connectionError || message) && <div className={'feedback ' + (error || connectionError ? 'warning' : 'good')} role={error || connectionError ? 'alert' : 'status'}>
          <span>{error || connectionError || message}</span><button type="button" className="icon-button" aria-label="Dismiss message" onClick={() => { setError(''); setMessage(''); setConnectionError(''); }}><X size={16} /></button>
        </div>}
        {dialog && error && <span className="sr-only" role="alert">{error}</span>}
        {!workspace ? <section className="panel empty"><FileStack size={30} /><h2>{connectionError ? 'Workspace unavailable' : 'Connecting to the workspace…'}</h2>{connectionError && <button className="button secondary" onClick={() => window.location.reload()}>Retry connection</button>}</section> :
          <div className="workbench">
            <section className="panel queue" aria-label="Documents">
              <div className="panel-head queue-head"><h2>Documents</h2>
                {view === 'queue' && <button className="button secondary compact" type="button" disabled={busy || verified === 0}
                  onClick={() => void autoBulkImport()} title="Import all verified documents using saved or extracted filing details">
                  <ArrowDownToLine size={15} /> Auto Bulk Import ({verified})
                </button>}
              </div>
              <div className="queue-controls">
                <label className="search"><Search size={16} /><input aria-label="Search documents" placeholder="Search documents…" value={filter} onChange={event => setFilter(event.target.value)} /></label>
                {item && <div className="mobile-jump"><a href="#source-document">View source</a><a href="#filing-details">Filing details</a></div>}
                {view === 'queue' && !!checked.length && <div className="batch-tools">
                  <button type="button" className="button secondary compact" disabled={busy || !canEditBatch} onClick={openFolder}><FolderOpen size={15} /> Set folder</button>
                  <button type="button" className="button secondary compact" disabled={busy || !canEditBatch || checked.length < 2 || checked.length > 8 || chosen.some(doc => doc.mime !== 'application/pdf')} onClick={() => setDialog('merge')}><GitMerge size={15} /> Merge</button>
                </div>}
              </div>
              <DocumentTable key={view} documents={visible} workspace={workspace} currentId={item?.id} directoryDrafts={directoryDrafts}
                checked={checked} selectable={view !== 'trash' && view !== 'filed'} filtered={Boolean(filter.trim())}
                onOpen={openDocument}
                onCheck={(id, selected) => setSelected(previous => selected ? [...new Set([...previous, id])] : previous.filter(key => key !== id))}
                onCheckAll={selected => setSelected(selected ? visible.map(doc => doc.id) : [])} />
            </section>
            {item ? <>
              <DocumentPreview key={item.id} item={item} token={token ?? ''} busy={busy} tool={tool} focus={focus} resetFocus={() => setSourceFocus(undefined)}
                highlightDebug={workspace.highlightDebug} />
              <Review key={item.id + ':' + item.revision} item={item} workspace={workspace} busy={busy} approve={fields => void submitReview(fields)}
                focus={focus?.field} focusField={focusField} draft={draft} changeDirectory={changeDirectory} clearSubmitError={() => setReviewError(undefined)}
                submitError={reviewError?.id === item.id ? reviewError.message : undefined}
                retry={() => void action(async () => {
                  await mutate('/documents/' + item.id + '/retry');
                  await refresh(token ?? '');
                })} />
            </> : <section className="panel empty blank-workbench">
              <span className="empty-icon"><FileStack size={29} /></span>
              <h2>{filter ? 'No matching documents' : view === 'queue' ? 'Your queue is clear' : current.title}</h2>
              <p>{filter ? 'Try searching for a different document.' : view === 'queue' ? 'Upload a document to begin the filing workflow.' : current.sub}</p>
              {view === 'queue' && !filter && <button type="button" className="button secondary" onClick={showUpload}><UploadCloud size={17} /> Upload documents</button>}
            </section>}
          </div>}
      </div>
    </main>
    {dialog && <dialog ref={modal} className="dialog" onCancel={event => { event.preventDefault(); if (!busy) setDialog(undefined); }}>
      <form onSubmit={event => { event.preventDefault(); void submitDialog(); }}>
        <div className="dialog-title"><h2>{dialogTitle[dialog]}</h2><button type="button" className="icon-button" aria-label="Close dialog" disabled={busy} onClick={() => setDialog(undefined)}><X size={19} /></button></div>
        {dialog === 'upload' && <>
          <div className="drop-zone" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); if (!busy) setUploads(Array.from(event.dataTransfer.files)); }}>
            <UploadCloud size={28} />
            <button type="button" className="button secondary" disabled={busy} onClick={() => fileInput.current?.click()}>Choose files</button>
            <small>PDF, DOCX, JPEG or PNG · up to 8 files · 12 MB each</small>
            <input type="file" ref={fileInput} accept=".pdf,.docx,.png,.jpg,.jpeg" multiple hidden onChange={event => setUploads(Array.from(event.target.files ?? []))} />
          </div>
          {uploads.length > 0 && <ul className="upload-list">{uploads.map((file, index) => <li key={index}>{file.name}</li>)}</ul>}
        </>}
        {(dialog === 'upload' || dialog === 'folder') && <label className="field"><span>Store in</span>
          <select value={batchFolder} onChange={event => setBatchFolder(event.target.value as Folder | '')} required={dialog === 'folder'}>
            <option value="">{dialog === 'upload' ? 'Use category default' : 'Select folder'}</option>
            {workspace?.folders.map(folder => <option key={folder}>{folder}</option>)}
          </select></label>}
        {dialog === 'split' && <><p>Enter page groups or leave the field empty to create one PDF per page. The original goes to the recycle bin.</p>
          <label className="field"><span>Page groups</span><input value={ranges} onChange={event => setRanges(event.target.value)} placeholder="1-2, 3-4" /></label></>}
        {dialog === 'merge' && <><p>The PDFs will be combined in the order shown below. The originals go to the recycle bin.</p>
          <ol className="upload-list">{checked.map(id => <li key={id}>{documents.find(doc => doc.id === id)?.name}</li>)}</ol></>}
        {dialog === 'trash' && <p>{item?.name} can be restored from the recycle bin.</p>}
        {dialog === 'help' && <ol className="help-list"><li>Upload incoming files to the document queue.</li><li>Check the patient, GP and filing details against the source document.</li><li>Use Approve to import the reviewed document, or Auto Bulk Import to import all verified documents.</li><li>Open Filed documents to view receipts and activity.</li></ol>}
        {error && <p className="notice warning" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => { setDialog(undefined); setError(''); }}>{dialog === 'help' ? 'Close' : 'Cancel'}</button>
          {dialog !== 'help' && <button className="button primary" disabled={busy || (dialog === 'upload' && (!uploads.length || uploads.length > 8 || uploads.some(file => file.size > 12 * 1024 * 1024)))}>
            {busy ? 'Working…' : dialog === 'upload' ? 'Add to queue' : dialog === 'folder' ? 'Apply folder' : dialog === 'trash' ? 'Move to recycle bin' : dialog === 'split' ? 'Split PDF' : 'Merge PDFs'}
          </button>}
        </div>
      </form>
    </dialog>}
  </div>;
}
