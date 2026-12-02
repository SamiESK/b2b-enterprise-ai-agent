
const DRAFT_PREFIX = 'qm-note-draft:';
const MAX_REBASES = 3;

function _defaultStorage() {
  try { if (globalThis.localStorage) return globalThis.localStorage; } catch {}
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
}

function _normalize(res) {
  if (!res) return { ok: false, error: 'no response' };
  if (res.ok === true || res.ok === false) return res;
  if (res.id != null) return { ok: true, note: res };
  return { ok: false, error: 'malformed response' };
}

export function createNoteSaver({
  create, update, read, onState = () => {}, storage = _defaultStorage(),
  debounceMs = 700, retryMs = 5000, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t),
}) {
  let gen = 0;
  let id = null;
  let base = null;
  let dirty = false;
  let debounce = null;
  let retry = null;
  let inflight = null;
  const queue = [];
  const flushWaiters = [];

  const draftKey = (noteId) => `${DRAFT_PREFIX}${noteId == null ? 'new' : noteId}`;
  const readDraft = (key) => { try { const raw = storage.getItem(key); return raw ? JSON.parse(raw) : null; } catch { return null; } };
  const writeDraft = (snap) => { try { storage.setItem(draftKey(snap.id), JSON.stringify({ title: snap.title, body: snap.body, at: now() })); } catch {} };
  const clearDraft = (noteId) => { try { storage.removeItem(draftKey(noteId)); } catch {} };

  const isIdle = () => !dirty && !inflight && queue.length === 0 && debounce == null;
  const settleWaiters = () => {
    if (inflight || queue.length) return;
    while (flushWaiters.length) flushWaiters.shift()();
  };

  function snapshot() {
    let c = { title: '', body: '' };
    try { c = read() || c; } catch {}
    return { gen, id, base, title: String(c.title || '').trim(), body: String(c.body || ''), rebases: 0 };
  }

  function enqueue(snap) {
    const i = queue.findIndex((q) => q.gen === snap.gen);
    if (i >= 0) queue[i] = snap; else queue.push(snap);
  }

  function schedule() {
    if (debounce != null) clearTimer(debounce);
    debounce = setTimer(() => { debounce = null; saveNow(); }, debounceMs);
  }

  function scheduleRetry() {
    if (retry != null) return;
    retry = setTimer(() => { retry = null; if (dirty) saveNow(); else pump(); }, retryMs);
  }

  function saveNow() {
    if (debounce != null) { clearTimer(debounce); debounce = null; }
    if (!dirty) { settleWaiters(); return; }
    const snap = snapshot();
    dirty = false;
    if (snap.id == null && !snap.title && !snap.body) { clearDraft(null); settleWaiters(); return; }
    writeDraft(snap);
    enqueue(snap);
    pump();
  }

  function pump() {
    if (inflight || !queue.length) { settleWaiters(); return; }
    inflight = queue.shift();
    if (inflight.gen === gen) onState('saving');
    send(inflight);
  }

  async function send(snap) {
    let res;
    try {
      res = _normalize(snap.id == null
        ? await create(snap.title, snap.body)
        : await update(snap.id, snap.title, snap.body, snap.base));
    } catch (e) {
      res = { ok: false, error: (e && e.message) || String(e) };
    }
    inflight = null;
    const live = snap.gen === gen;

    if (res.ok && res.note) {
      const note = res.note;
      for (const q of queue) if (q.gen === snap.gen) { if (q.id == null) q.id = note.id; q.base = note.updated_at; }
      if (live) { id = note.id; base = note.updated_at; }
      clearDraft(snap.id);
      if (snap.id == null) clearDraft(note.id);
      if (live) {
        const pendingHere = dirty || queue.some((q) => q.gen === gen);
        onState(pendingHere ? 'saving' : 'saved', { note });
        if (dirty && debounce == null) schedule();
      }
      pump();
      return;
    }

    if (res.conflict && res.note && snap.rebases < MAX_REBASES) {
      snap.base = res.note.updated_at;
      snap.rebases++;
      if (live) base = res.note.updated_at;
      enqueue(snap);
      pump();
      return;
    }

    if (res.status === 404 || res.gone) {
      if (live) { dirty = false; onState('idle'); }
      pump();
      return;
    }

    if (live) { dirty = true; onState('unsaved', res); }
    else queue.push(snap);
    scheduleRetry();
    settleWaiters();
  }

  return {
    open(note) {
      saveNow();
      gen++;
      id = note && note.id != null ? note.id : null;
      base = (note && note.updated_at) || null;
      dirty = false;
      if (debounce != null) { clearTimer(debounce); debounce = null; }
      const server = { title: (note && note.title) || '', body: (note && note.body) || '' };
      const key = draftKey(id);
      if (inflight && draftKey(inflight.id) === key) return { ...server, restored: false };
      const draft = readDraft(key);
      const serverAt = base ? Date.parse(base) : 0;
      if (draft && (draft.title || draft.body) && (id == null || (draft.at || 0) > serverAt) &&
          (draft.title !== server.title || draft.body !== server.body)) {
        for (let i = queue.length - 1; i >= 0; i--) if (draftKey(queue[i].id) === key) queue.splice(i, 1);
        dirty = true;
        schedule();
        return { title: draft.title || '', body: draft.body || '', restored: true };
      }
      return { ...server, restored: false };
    },

    markDirty() { dirty = true; schedule(); },

    flush({ timeoutMs = 1500 } = {}) {
      saveNow();
      if (!inflight && !queue.length) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        flushWaiters.push(finish);
        setTimer(finish, timeoutMs);
      });
    },

    externalUpdate(note) {
      if (!note || note.id == null || String(note.id) !== String(id)) return 'ignore';
      if (isIdle()) { base = note.updated_at || base; return 'apply'; }
      return 'defer';
    },

    forget(noteId) {
      for (let i = queue.length - 1; i >= 0; i--) if (noteId == null || String(queue[i].id) === String(noteId)) queue.splice(i, 1);
      if (noteId == null || String(id) === String(noteId)) {
        gen++; id = null; base = null; dirty = false;
        if (debounce != null) { clearTimer(debounce); debounce = null; }
      }
      clearDraft(noteId);
    },

    noteId() { return id; },
    baseUpdatedAt() { return base; },
    isDirty() { return dirty || !!inflight || queue.length > 0; },
    isIdle,
    generation() { return gen; },
  };
}

export { DRAFT_PREFIX };
