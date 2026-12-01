/* ══ NOTE SAVER — the one autosave state machine both editors run ══
 *
 * The overlay editor and the strip editor each had their own save logic, and
 * each lost data in its own way. Measured with the real renderer modules
 * against the real DOM:
 *
 *   · A create that resolved after the user had moved on stamped its id onto
 *     the now-blank editor; the next save was an UPDATE of the previous note
 *     with the new note's text. "Meeting with Bob" became "Groceries".
 *   · The strip's "flush pending save before switching" was a clearTimeout —
 *     it dropped the save. The overlay saved only on blur, and its two blur
 *     handlers could fire two CREATEs for one note.
 *   · Every failure (offline, 4xx, 5xx, a crashed API) came back as `null`
 *     and was shown as "Auto Saved". Offline, each debounce tick queued
 *     another POST; reconnecting replayed all of them.
 *   · Nothing flushed on quit or sign-out.
 *
 * This module owns the rule once. It knows nothing about the DOM or IPC — the
 * editor hands it `read()` for the current title/body and `create`/`update`
 * for the wire — so vitest can drive every race with fake timers.
 *
 * The invariants:
 *   1. A save is a SNAPSHOT taken synchronously, tagged with the editor
 *      GENERATION it came from. Opening a note bumps the generation. A response
 *      only rebinds the editor (id, base version) if its generation is current.
 *   2. Switching notes never drops a pending save — the snapshot is taken first
 *      and queued. One snapshot per generation in the queue; newer replaces.
 *   3. One request on the wire at a time. A create that finishes hands its id
 *      to any queued snapshot of the same generation, so nothing creates twice.
 *   4. A failed save leaves the editor DIRTY and says so ("Not saved"); it
 *      retries. A conflict (someone else saved this note first) rebases onto
 *      the current version and re-sends — the copy under the user's cursor
 *      wins, because that is the one they are looking at.
 *   5. What is on screen is also in a local draft until the server confirms it,
 *      so a crash or a killed process is recoverable on the next open.
 */

const DRAFT_PREFIX = 'qm-note-draft:';
const MAX_REBASES = 3;

function _defaultStorage() {
  try { if (globalThis.localStorage) return globalThis.localStorage; } catch {}
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
}

/** IPC used to return the note or null; it now returns { ok, note, … }. Accept both. */
function _normalize(res) {
  if (!res) return { ok: false, error: 'no response' };
  if (res.ok === true || res.ok === false) return res;
  if (res.id != null) return { ok: true, note: res };
  return { ok: false, error: 'malformed response' };
}

/**
 * @param {object} o
 * @param {(title:string, body:string) => Promise<object>} o.create
 * @param {(id, title:string, body:string, base:string|null) => Promise<object>} o.update
 * @param {() => {title:string, body:string}} o.read   current editor content
 * @param {(state:'saving'|'saved'|'unsaved'|'idle', info?:object) => void} [o.onState]
 * @param {object} [o.storage]  localStorage-shaped; defaults to window.localStorage
 */
export function createNoteSaver({
  create, update, read, onState = () => {}, storage = _defaultStorage(),
  debounceMs = 700, retryMs = 5000, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t),
}) {
  let gen = 0;
  let id = null;
  let base = null;         // updated_at of the version this editor started from — the server's precondition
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
    // Never CREATE an empty note. Emptying an existing one is a real edit and
    // is saved — otherwise "delete all the text" silently does not stick.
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
      // A create's id belongs to every later snapshot of the same editor
      // generation — that is what stops a second CREATE for the same note.
      for (const q of queue) if (q.gen === snap.gen) { if (q.id == null) q.id = note.id; q.base = note.updated_at; }
      if (live) { id = note.id; base = note.updated_at; }
      clearDraft(snap.id);            // 'new' or the id — whichever this snapshot was filed under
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
      // Saved elsewhere since this editor loaded the note. The text under the
      // cursor is what the user means; rebase and re-send it. The other surface
      // hears 'notes-updated' and, being idle, takes this version.
      snap.base = res.note.updated_at;
      snap.rebases++;
      if (live) base = res.note.updated_at;
      enqueue(snap);
      pump();
      return;
    }

    if (res.status === 404 || res.gone) {
      // The note no longer exists (deleted elsewhere, wiped). Nothing to save
      // it to; the draft is the only copy and it stays until the user opens a
      // new note.
      if (live) { dirty = false; onState('idle'); }
      pump();
      return;
    }

    // Offline, a server error, a validation rejection: the text is NOT saved
    // and the chip must say so. Live → mark dirty so the retry re-reads the
    // editor (fresher than the snapshot). Stale → the snapshot is all there is;
    // keep it queued — at the BACK, so one note the server keeps refusing
    // cannot hold up the note the user is typing in now.
    if (live) { dirty = true; onState('unsaved', res); }
    else queue.push(snap);
    scheduleRetry();
    settleWaiters();
  }

  return {
    /**
     * Switch the editor to `note` (null = new). Flushes whatever the previous
     * note had pending FIRST, then bumps the generation so late responses
     * cannot rebind. Returns the content to render — the server's, or a local
     * draft that is newer than it (crash / offline recovery).
     */
    open(note) {
      saveNow();
      gen++;
      id = note && note.id != null ? note.id : null;
      base = (note && note.updated_at) || null;
      dirty = false;
      if (debounce != null) { clearTimer(debounce); debounce = null; }
      const server = { title: (note && note.title) || '', body: (note && note.body) || '' };
      const key = draftKey(id);
      // A draft has exactly one owner. If the text it holds is on the wire
      // right now, the response settles it (success clears the draft; failure
      // re-queues the snapshot) — restoring it here too would file it twice.
      // If it is merely QUEUED, this editor takes it over: the queued copy goes,
      // the draft is restored, and the next save carries it.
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

    /** The editor changed. Debounced save. */
    markDirty() { dirty = true; schedule(); },

    /** Save now (if dirty) and resolve once nothing is pending — or after `timeoutMs`. */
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

    /**
     * Another surface (or the AI) saved this note. 'apply' → the caller should
     * re-render from `note`; the editor was idle so nothing is lost. 'defer' →
     * the user is mid-edit here; keep their text, the next save reconciles.
     */
    externalUpdate(note) {
      if (!note || note.id == null || String(note.id) !== String(id)) return 'ignore';
      if (isIdle()) { base = note.updated_at || base; return 'apply'; }
      return 'defer';
    },

    /** The note was deleted or everything was wiped: drop anything aimed at it. */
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
