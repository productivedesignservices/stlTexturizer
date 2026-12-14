/*
 * Copyright (c) 2026 CNCKitchen (Stefan Hermann) and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * startPage.js — what the viewport shows before a project is open: recently
 * opened projects (plus the last session's unsaved work), a box to drop or
 * browse for a project / 3D model, and "New project" (the 50 mm cube).
 *
 * Recent projects live in IndexedDB. A project whose file is known on disk
 * (the desktop launcher's server, js/personal.js) is kept by its path; one
 * opened as a plain web page has no path, so its bytes are kept instead.
 */

const DB = 'bm-recent-projects';
const MAX_RECENT = 12;
const MAX_STORED_BYTES = 8;   // entries carrying their own project file (no path)

let _opts = null;
let _openPath = null;   // js/personal.js, with the launcher's server: opens a project file by its path
const $ = (id) => document.getElementById(id);

function _db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('recent', { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function _tx(mode, fn) {
  const db = await _db();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('recent', mode);
      const req = fn(tx.objectStore('recent'));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

const _all = async () => ((await _tx('readonly', s => s.getAll())) || []).sort((a, b) => b.time - a.time);

let _queue = Promise.resolve();

/**
 * Add or refresh a recent project: { name, path?, zip?, thumb? }. With a path
 * it replaces a path-less entry of the same name (the same project, opened
 * before its location was known). `onlyThumb` just updates the picture of an
 * entry that is still listed. Calls run one after another.
 */
export function rememberProject(entry, { onlyThumb = false } = {}) {
  _queue = _queue.then(() => _remember(entry, onlyThumb));
  return _queue;
}

async function _remember({ name, path = null, zip = null, thumb = null }, onlyThumb) {
  try {
    const key = path ? 'path:' + path.toLowerCase() : 'file:' + name.toLowerCase();
    const items = await _all();
    const prev = items.find(e => e.key === key);
    if (onlyThumb) {
      if (prev && thumb) await _tx('readwrite', s => s.put({ ...prev, thumb }));
      if (isStartPageShown()) render();
      return;
    }
    const drop = items.filter(e => e.key !== key && path && !e.path && e.name.toLowerCase() === name.toLowerCase());
    const entry = { key, name, path, zip: path ? null : zip, thumb: thumb || prev?.thumb || null, time: Date.now() };
    const keep = [entry, ...items.filter(e => e.key !== key && !drop.includes(e))];
    let stored = 0;
    const evict = keep.filter((e, i) => i >= MAX_RECENT || (e.zip && ++stored > MAX_STORED_BYTES));
    await _tx('readwrite', (s) => {
      for (const e of [...drop, ...evict]) s.delete(e.key);
      return s.put(entry);
    });
  } catch (err) { console.warn('Recent projects: could not save', err); }
  if (isStartPageShown()) render();
}

/** js/personal.js: how to open a project by its path on disk. */
export function setPathOpener(fn) { _openPath = fn; }

async function _openRecent(e) {
  if (e.path) {
    if (!_openPath) throw new Error('opening files by their location needs the BumpMesh desktop launcher');
    await _openPath(e.path);
  } else if (e.zip) {
    await _opts.openFile(new File([e.zip], `${e.name}.bumpmesh`));
  }
}

export function isStartPageShown() {
  return !!$('start-page') && !$('start-page').classList.contains('hidden');
}

export function hideStartPage() { $('start-page')?.classList.add('hidden'); }

export function showStartPage() {
  $('start-page')?.classList.remove('hidden');
  render();
}

function _when(ms) {
  const d = new Date(ms), now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today ${time}`;
  if (new Date(now - 864e5).toDateString() === d.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString([], { year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric', month: 'short', day: 'numeric' }) + ' ' + time;
}

function _card({ title, sub, thumb, tip, onOpen, onRemove, removeTip }) {
  const card = document.createElement('div');
  card.className = 'start-card';
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.title = tip;
  const img = document.createElement('div');
  img.className = 'start-thumb';
  if (thumb) img.style.backgroundImage = `url("${thumb}")`;
  else img.innerHTML = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>';
  const name = document.createElement('div');
  name.className = 'start-name';
  name.textContent = title;
  const meta = document.createElement('div');
  meta.className = 'start-meta';
  meta.textContent = sub;
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'start-x';
  x.title = removeTip;
  x.setAttribute('aria-label', removeTip);
  x.innerHTML = '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/></svg>';
  x.addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });
  card.append(img, name, meta, x);
  const open = async () => {
    if (card.classList.contains('busy')) return;
    card.classList.add('busy');
    try { await onOpen(); }
    catch (err) { alert(`Couldn't open ${title}: ${err.message}`); }
    finally { card.classList.remove('busy'); }
  };
  card.addEventListener('click', open);
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  return card;
}

let _renderSeq = 0;
export async function render() {
  const list = $('start-recent');
  if (!list || !_opts) return;
  const seq = ++_renderSeq;
  let items = [], session = null;
  try { items = await _all(); } catch { /* IndexedDB unavailable (private mode) */ }
  try { session = await _opts.lastSession(); } catch { /* none */ }
  if (seq !== _renderSeq) return;
  list.textContent = '';
  _renderResume(session);
  for (const e of items) {
    list.append(_card({
      title: e.name,
      sub: _when(e.time),
      thumb: e.thumb,
      tip: e.path || `${e.name}.bumpmesh (kept in this browser)`,
      onOpen: () => _openRecent(e),
      removeTip: 'Remove from recent projects (the file itself stays)',
      onRemove: async () => { try { await _tx('readwrite', s => s.delete(e.key)); } catch { /* ignore */ } render(); },
    }));
  }
  $('start-recent-empty').classList.toggle('hidden', !!items.length);
  $('start-page').classList.remove('loading');
}

/** The last session, big at the top: its picture, Resume and Start fresh. */
function _renderResume(session) {
  const box = $('start-resume');
  box.textContent = '';
  box.classList.toggle('hidden', !session);
  if (!session) return;
  const img = document.createElement('div');
  img.className = 'start-resume-img';
  if (session.thumb) img.style.backgroundImage = `url("${session.thumb}")`;
  const info = document.createElement('div');
  info.className = 'start-resume-info';
  const h = document.createElement('h2');
  h.className = 'start-h';
  h.textContent = 'Resume your last session?';
  const name = document.createElement('div');
  name.className = 'start-resume-name';
  name.textContent = session.name || 'Untitled';
  const when = document.createElement('div');
  when.className = 'start-meta';
  when.textContent = `Saved ${_when(session.time)}`;
  const btns = document.createElement('div');
  btns.className = 'start-resume-btns';
  const fresh = document.createElement('button');
  fresh.type = 'button';
  fresh.className = 'start-btn';
  fresh.textContent = 'Start fresh';
  fresh.title = 'Forget the last session (saved project files stay)';
  fresh.addEventListener('click', async () => { await _opts.forgetSession(); render(); });
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'start-btn primary';
  go.textContent = 'Resume';
  go.title = 'Pick up where you left off: the models, paint, settings and variants of your last session';
  const resume = async () => {
    go.disabled = fresh.disabled = true;
    try { await _opts.resumeSession(); }
    catch (err) { alert(`Couldn't resume the last session: ${err.message}`); }
    finally { go.disabled = fresh.disabled = false; }
  };
  go.addEventListener('click', resume);
  img.addEventListener('click', resume);
  img.title = go.title;
  btns.append(fresh, go);
  info.append(h, name, when, btns);
  box.append(img, info);
}

/**
 * opts: {
 *   newProject(),                 the cube
 *   openFile(file),               a project file kept in this browser
 *   lastSession() → { name, time, thumb } | null,
 *   resumeSession(), forgetSession(),
 * }
 */
export function initStartPage(opts) {
  _opts = opts;
  $('start-new').addEventListener('click', () => opts.newProject());
  // Dragging a file over the start page lights up its drop box (the drop itself is the viewport's).
  const page = $('start-page'), box = $('start-drop');
  let depth = 0;
  page.addEventListener('dragenter', () => { if (++depth === 1) box.classList.add('hot'); });
  page.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; box.classList.remove('hot'); } });
  page.addEventListener('drop', () => { depth = 0; box.classList.remove('hot'); });
  render();
}
