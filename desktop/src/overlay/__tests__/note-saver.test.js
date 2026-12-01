import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createNoteSaver } from '../../shared/note-saver.js';

/**
 * Each test here is one of the measured data-loss races from the notes
 * lifecycle audit, driven against the pure state machine with fake timers.
 * The editors are thin over this; if it holds here it holds on both surfaces.
 */

function deferred() { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; }
const ok = (note) => ({ ok: true, note });

function harness(overrides = {}) {
  const content = { title: '', body: '' };
  const states = [];
  const create = vi.fn(async (title, body) => ok({ id: 'N' + (create.mock.calls.length), title, body, updated_at: 't1' }));
  const update = vi.fn(async (id, title, body) => ok({ id, title, body, updated_at: 't2' }));
  const storage = new Map();
  const saver = createNoteSaver({
    create, update,
    read: () => ({ ...content }),
    onState: (s, info) => states.push(s),
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
    now: () => Date.now(),
    ...overrides,
  });
  const type = (title, body) => { content.title = title; content.body = body; saver.markDirty(); };
  return { saver, create, update, content, states, storage, type };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a late create never rebinds the editor to the old note (F1)', () => {
  it('Back + New within the create round trip yields TWO notes, not one overwritten', async () => {
    const h = harness();
    const d = deferred();
    h.create.mockReturnValueOnce(d.p);

    h.saver.open(null);
    h.type('Meeting with Bob', '');
    await vi.advanceTimersByTimeAsync(700);          // debounce → create pending
    expect(h.create).toHaveBeenCalledTimes(1);

    h.content.title = ''; h.content.body = '';        // user hit Back, then New
    h.saver.open(null);                               // new generation, blank editor
    d.resolve(ok({ id: 'A', title: 'Meeting with Bob', body: '', updated_at: 't1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.saver.noteId()).toBe(null);              // the blank editor did NOT take id A

    h.type('Groceries', '');
    await vi.advanceTimersByTimeAsync(700);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.create.mock.calls[1][0]).toBe('Groceries');
  });

  it('a late update of note A does not rebind an editor now showing note B', async () => {
    const h = harness();
    const d = deferred();
    h.update.mockReturnValueOnce(d.p);
    h.saver.open({ id: 'A', title: 'A', body: 'a', updated_at: 't0' });
    h.type('A', 'a more');
    await vi.advanceTimersByTimeAsync(700);
    h.saver.open({ id: 'B', title: 'B', body: 'b', updated_at: 't0' });
    d.resolve(ok({ id: 'A', title: 'A', body: 'a more', updated_at: 't1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.saver.noteId()).toBe('B');
    h.type('B', 'b edited');
    await vi.advanceTimersByTimeAsync(700);
    expect(h.update).toHaveBeenLastCalledWith('B', 'B', 'b edited', 't0');
  });
});

describe('switching notes flushes the pending save instead of dropping it (F8)', () => {
  it('sends the old note text typed within the debounce window', async () => {
    const h = harness();
    h.saver.open({ id: 'B', title: 'B', body: 'old', updated_at: 't0' });
    h.type('B', 'old plus new words');
    await vi.advanceTimersByTimeAsync(300);           // < debounce
    h.saver.open({ id: 'C', title: 'C', body: 'c', updated_at: 't0' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.update).toHaveBeenCalledWith('B', 'B', 'old plus new words', 't0');
  });

  it('text typed while a create is in flight is saved as an UPDATE of the created id, once', async () => {
    const h = harness();
    const d = deferred();
    h.create.mockReturnValueOnce(d.p);
    h.saver.open(null);
    h.type('T', 'one');
    await vi.advanceTimersByTimeAsync(700);
    h.type('T', 'one two');                            // still in flight
    await vi.advanceTimersByTimeAsync(700);            // debounce fires: queued, not sent
    expect(h.create).toHaveBeenCalledTimes(1);
    d.resolve(ok({ id: 'A', title: 'T', body: 'one', updated_at: 't1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith('A', 'T', 'one two', 't1');
  });

  it('the old note keeps its own snapshot even when a create for it is in flight at switch time', async () => {
    const h = harness();
    const d = deferred();
    h.create.mockReturnValueOnce(d.p);
    h.saver.open(null);
    h.type('Old', 'v1');
    await vi.advanceTimersByTimeAsync(700);            // create(Old) pending
    h.type('Old', 'v1 v2');                            // more typing, then immediately switch
    h.content.title = 'New'; h.content.body = '';
    // NB: open() snapshots BEFORE the caller replaces the DOM; emulate the order.
    h.content.title = 'Old'; h.content.body = 'v1 v2';
    h.saver.open(null);
    h.content.title = ''; h.content.body = '';
    d.resolve(ok({ id: 'A', title: 'Old', body: 'v1', updated_at: 't1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.update).toHaveBeenCalledWith('A', 'Old', 'v1 v2', 't1');
    expect(h.saver.noteId()).toBe(null);
  });
});

describe('failure is failure (F6)', () => {
  it('a null / failed result leaves the editor dirty, reports unsaved, and retries', async () => {
    const h = harness();
    h.update.mockResolvedValueOnce(null).mockResolvedValueOnce({ ok: false, offline: true, error: 'ENOTFOUND' });
    h.saver.open({ id: 'D', title: 'D', body: 'x', updated_at: 't0' });
    h.type('D', 'x y');
    await vi.advanceTimersByTimeAsync(700);
    expect(h.states).toContain('unsaved');
    expect(h.states).not.toContain('saved');
    expect(h.saver.isDirty()).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);          // retry #1 → offline
    expect(h.update).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);          // retry #2 → ok
    expect(h.update).toHaveBeenCalledTimes(3);
    expect(h.states.at(-1)).toBe('saved');
    expect(h.saver.isDirty()).toBe(false);
  });

  it('offline never creates the same note twice', async () => {
    const h = harness();
    h.create.mockResolvedValueOnce({ ok: false, offline: true }).mockResolvedValueOnce(ok({ id: 'A', title: 'T', body: 'b', updated_at: 't1' }));
    h.saver.open(null);
    h.type('T', 'b');
    await vi.advanceTimersByTimeAsync(700);
    h.type('T', 'b more');
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.create).toHaveBeenCalledTimes(2);        // the retry, not a duplicate per keystroke
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.saver.noteId()).toBe('A');
  });

  it('a deleted note (404) stops retrying', async () => {
    const h = harness();
    h.update.mockResolvedValue({ ok: false, status: 404 });
    h.saver.open({ id: 'G', title: 'G', body: 'g', updated_at: 't0' });
    h.type('G', 'g2');
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(20000);
    expect(h.update).toHaveBeenCalledTimes(1);
  });
});

describe('conflicts (F2)', () => {
  it('rebases onto the current version and re-sends the text on screen', async () => {
    const h = harness();
    h.update
      .mockResolvedValueOnce({ ok: false, conflict: true, note: { id: 'A', title: 'A', body: 'theirs', updated_at: 't5' } })
      .mockResolvedValueOnce(ok({ id: 'A', title: 'A', body: 'mine', updated_at: 't6' }));
    h.saver.open({ id: 'A', title: 'A', body: 'a', updated_at: 't0' });
    h.type('A', 'mine');
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.update.mock.calls[0][3]).toBe('t0');
    expect(h.update.mock.calls[1][3]).toBe('t5');
    expect(h.saver.baseUpdatedAt()).toBe('t6');
  });

  it('externalUpdate applies when idle and defers when the user is typing', () => {
    const h = harness();
    h.saver.open({ id: 'A', title: 'A', body: 'a', updated_at: 't0' });
    expect(h.saver.externalUpdate({ id: 'A', updated_at: 't9' })).toBe('apply');
    expect(h.saver.baseUpdatedAt()).toBe('t9');
    h.type('A', 'typing');
    expect(h.saver.externalUpdate({ id: 'A', updated_at: 't10' })).toBe('defer');
    expect(h.saver.externalUpdate({ id: 'Z', updated_at: 't10' })).toBe('ignore');
  });
});

describe('drafts survive a crash (F5)', () => {
  it('unsaved text is in storage until the server confirms, then gone', async () => {
    const h = harness();
    const d = deferred();
    h.create.mockReturnValueOnce(d.p);
    h.saver.open(null);
    h.type('T', 'b');
    await vi.advanceTimersByTimeAsync(700);
    expect(h.storage.has('qm-note-draft:new')).toBe(true);
    d.resolve(ok({ id: 'A', title: 'T', body: 'b', updated_at: 't1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.storage.has('qm-note-draft:new')).toBe(false);
  });

  it('reopening restores a draft newer than the server copy and saves it', async () => {
    const h = harness();
    h.storage.set('qm-note-draft:A', JSON.stringify({ title: 'A', body: 'typed before the crash', at: Date.parse('2026-09-09T00:00:10Z') }));
    const r = h.saver.open({ id: 'A', title: 'A', body: 'server copy', updated_at: '2026-09-09T00:00:00Z' });
    expect(r).toEqual({ title: 'A', body: 'typed before the crash', restored: true });
    h.content.title = 'A'; h.content.body = r.body;
    await vi.advanceTimersByTimeAsync(700);
    expect(h.update).toHaveBeenCalledWith('A', 'A', 'typed before the crash', '2026-09-09T00:00:00Z');
  });

  it('a draft whose text is on the wire is NOT restored into the next new note', async () => {
    // Type, Back, New within the create's round trip: the draft for "new" still
    // exists (cleared only on success). Restoring it would put the same text in
    // a second editor and file the note twice.
    const h = harness();
    const d = deferred();
    h.create.mockReturnValueOnce(d.p);
    h.saver.open(null);
    h.type('Meeting with Bob', '');
    await vi.advanceTimersByTimeAsync(700);
    const r = h.saver.open(null);
    expect(r).toEqual({ title: '', body: '', restored: false });
    d.resolve(ok({ id: 'A', title: 'Meeting with Bob', body: '', updated_at: 't1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.storage.has('qm-note-draft:new')).toBe(false);
  });

  it('a draft that is only QUEUED is taken over by the editor that restores it', async () => {
    const h = harness();
    const d = deferred();
    h.create.mockReturnValueOnce(d.p).mockResolvedValue(ok({ id: 'B', title: 'Second', body: '', updated_at: 't2' }));
    h.saver.open(null);
    h.type('First', '');
    await vi.advanceTimersByTimeAsync(700);          // create(First) in flight
    h.saver.open({ id: 'Z', title: 'Z', body: 'z', updated_at: 't0' });
    h.content.title = 'Z'; h.content.body = 'z';
    d.resolve({ ok: false, offline: true });         // First fails → queued (stale), draft kept
    await vi.advanceTimersByTimeAsync(0);
    h.content.title = ''; h.content.body = '';
    const r = h.saver.open(null);                    // new note: takes the draft over
    expect(r.restored).toBe(true);
    expect(r.title).toBe('First');
    h.content.title = 'First';
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.create.mock.calls.filter((c) => c[0] === 'First').length).toBe(2);   // the failed one + the restored editor's, not three
  });

  it('a note the server keeps refusing does not block the note being typed now', async () => {
    const h = harness();
    h.update.mockImplementation(async (id) => (id === 'BAD' ? { ok: false, status: 500 } : ok({ id, updated_at: 't9' })));
    h.saver.open({ id: 'BAD', title: 'b', body: 'b', updated_at: 't0' });
    h.type('b', 'b2');
    await vi.advanceTimersByTimeAsync(700);
    h.saver.open({ id: 'GOOD', title: 'g', body: 'g', updated_at: 't0' });
    h.type('g', 'g2');
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.update).toHaveBeenCalledWith('GOOD', 'g', 'g2', 't0');
  });

  it('an OLDER draft is ignored — the server copy is the truth', () => {
    const h = harness();
    h.storage.set('qm-note-draft:A', JSON.stringify({ title: 'A', body: 'stale', at: Date.parse('2026-09-08T00:00:00Z') }));
    const r = h.saver.open({ id: 'A', title: 'A', body: 'server copy', updated_at: '2026-09-09T00:00:00Z' });
    expect(r.restored).toBe(false);
    expect(r.body).toBe('server copy');
  });
});

describe('flush()', () => {
  it('resolves once the wire is quiet, and caps the wait', async () => {
    const h = harness();
    const d = deferred();
    h.update.mockReturnValueOnce(d.p);
    h.saver.open({ id: 'A', title: 'A', body: 'a', updated_at: 't0' });
    h.type('A', 'a2');
    let done = false;
    h.saver.flush({ timeoutMs: 1500 }).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.update).toHaveBeenCalledTimes(1);        // sent immediately, not after 700ms
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(done).toBe(true);                          // capped — quitting must not hang
  });

  it('is a no-op when nothing is dirty', async () => {
    const h = harness();
    h.saver.open({ id: 'A', title: 'A', body: 'a', updated_at: 't0' });
    await h.saver.flush();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('never CREATES an empty note but does save an emptied existing one', async () => {
    const h = harness();
    h.saver.open(null);
    h.type('', '');
    await vi.advanceTimersByTimeAsync(700);
    expect(h.create).not.toHaveBeenCalled();
    h.saver.open({ id: 'A', title: 'A', body: 'a', updated_at: 't0' });
    h.type('', '');
    await vi.advanceTimersByTimeAsync(700);
    expect(h.update).toHaveBeenCalledWith('A', '', '', 't0');
  });
});
