import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * ONE WAY TO TRANSFORM TEXT (2026-11-05). Notes' transforms, the built-ins and
 * the user's own, run the way QuickDot runs a prompt on a selection: the same
 * request (lib/transformCommand.js), the same lean endpoint, no actions. And a
 * QuickDot prompt the server refused (Free's cap) is no longer kept in the
 * cache until the next sync silently drops it (lib/quickdotPromptSave.js).
 */

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const req = createRequire(import.meta.url);
const { buildTransformCommand, readTransformResult, isTooLongError } = req(path.join(D, 'lib', 'transformCommand.js'));
const { runTransform } = req(path.join(D, 'ipc', 'notes.js'));
const { createPromptSave } = req(path.join(D, 'lib', 'quickdotPromptSave.js'));

// QuickDot's request exactly as ipc/magicDot.js built it inline before the
// move, frozen here: the shared builder must not change what QuickDot sends.
function quickDotBefore(prompt, sel) {
  const formatRule = sel.rich
    ? 'The text is a formatted document written as Markdown: headings (#), **bold**, *italic*, bulleted and numbered lists, ☐/☑ checkboxes and tables. ' +
      'Keep that structure: the same headings and their levels, the same lists and checkboxes, and every table with the same columns and a header row. ' +
      'Keep bold and italics where they mark meaning, and use them the same way in anything you add. ' +
      'Reply in the same Markdown; it is pasted back into the document as formatted text. '
    : 'Keep the original line breaks and layout. Do not add Markdown symbols (**, #, |, -) the original did not use: the result is pasted exactly as written. ';
  return `${prompt.prompt}\n\nText:\n${sel.text}\n\n` +
    `[Output rules: return ONLY the resulting text, with no preamble or commentary. ${formatRule}` +
    'If the text above is empty, gibberish, or otherwise cannot be meaningfully handled for this request, ' +
    'do NOT attempt it or ask a question — respond with exactly "CANNOT_FULFILL:" followed by one short sentence saying why.]';
}

describe('the shared transform request', () => {
  it('is what QuickDot sent before, byte for byte, rich and plain', () => {
    for (const rich of [true, false]) {
      const text = '# Plan\n\n- **one**\n- two';
      expect(buildTransformCommand({ instruction: 'Shorten this.', text, rich }))
        .toBe(quickDotBefore({ prompt: 'Shorten this.' }, { text, rich }));
    }
  });

  it('reads an answer, a decline, and a trailing ACTION_JSON', () => {
    expect(readTransformResult('Tighter text.\nACTION_JSON:{"x":1}')).toEqual({ declined: false, text: 'Tighter text.' });
    expect(readTransformResult('CANNOT_FULFILL: The note is empty.')).toEqual({ declined: true, reason: 'The note is empty.' });
    expect(readTransformResult('CANNOT_FULFILL:').reason).toMatch(/couldn't complete/);
  });

  it('knows the server\'s too-long refusal from any other error', () => {
    expect(isTooLongError({ type: 'error', status: 400, error: 'command must be under 20000 characters' })).toBe(true);
    expect(isTooLongError({ type: 'error', status: 400, error: 'command is required' })).toBe(false);
    expect(isTooLongError({ type: 'error', status: 403, error: 'Daily limit reached' })).toBe(false);
  });

  it('QuickDot builds and reads through it; Notes runs through it on the QuickDot stream', () => {
    const MD = read('ipc', 'magicDot.js');
    expect(MD).toContain("const { buildTransformCommand, readTransformResult } = require('../lib/transformCommand');");
    expect(MD).toContain('const fullCommand = buildTransformCommand({ instruction: prompt.prompt, text: sel.text, rich: sel.rich });');
    expect(MD).toContain('const read = readTransformResult(fullResult);');
    expect(MD).not.toContain('Reply in the same Markdown');   // one copy of the rules, in lib/
    expect(read('main.js')).toContain('ipcNotes.register({ store, getNotes, createNote, updateNote, deleteNote, streamQuickDot });');
    const N = read('ipc', 'notes.js');
    expect(N).toContain("ipcMain.handle('notes:transform', (_e, payload) => runTransform(streamQuickDot, payload || {}));");
    expect(N).toContain('buildTransformCommand({ instruction: ins, text: body, rich: true })');
    expect(read('preload.js')).toContain('notesTransform: (instruction, text) => ipcRenderer.invoke("notes:transform", { instruction, text }),');
  });
});

/** A fake QuickDot stream that yields `events` and records the command. */
function fakeStream(events, seen = []) {
  return async function* stream({ command }) {
    seen.push(command);
    yield { type: 'req' };
    for (const e of events) {
      if (e instanceof Error) throw e;
      yield e;
    }
  };
}

describe('notes:transform (ipc/notes.js runTransform)', () => {
  it('sends the note as Markdown and answers with the text', async () => {
    const seen = [];
    const r = await runTransform(fakeStream([{ type: 'chunk', content: '# Plan\n\n' }, { type: 'chunk', content: '- one' }, { type: 'done' }], seen),
      { instruction: 'Make it shorter.', text: '# Plan\n\n- one\n- two' });
    expect(r).toEqual({ ok: true, result: '# Plan\n\n- one' });
    expect(seen[0]).toBe(buildTransformCommand({ instruction: 'Make it shorter.', text: '# Plan\n\n- one\n- two', rich: true }));
  });

  it('passes on a decline with its reason, never as the text', async () => {
    const r = await runTransform(fakeStream([{ type: 'chunk', content: 'CANNOT_FULFILL: There is nothing to translate.' }]), { instruction: 'Translate.', text: '???' });
    expect(r).toEqual({ ok: false, declined: true, reason: 'There is nothing to translate.' });
  });

  it('passes on the server\'s refusal and its code (a plan cap, a key problem)', async () => {
    const r = await runTransform(fakeStream([{ type: 'error', error: 'Daily limit reached', code: 'plan_limit_ai', status: 403 }]), { instruction: 'Polish.', text: 'hi there' });
    expect(r).toEqual({ ok: false, error: 'Daily limit reached', code: 'plan_limit_ai' });
  });

  // No character cap (2026-11-08): a note of any length goes to the server
  // whole, which changes a long one in pieces (server/transformPieces.js).
  it('sends a note of any length, whole; only a server from before that refuses it says tooLong', async () => {
    const seen = [];
    const big = `${'Paragraph one of a long note. '.repeat(1500)}\n\n${'And the second. '.repeat(1500)}`;
    const r = await runTransform(fakeStream([{ type: 'chunk', content: 'POLISHED' }], seen), { instruction: 'Polish.', text: big });
    expect(r).toEqual({ ok: true, result: 'POLISHED' });
    expect(seen).toHaveLength(1);
    expect(seen[0].length).toBeGreaterThan(60000);
    expect(seen[0]).toContain(big);
    const old = await runTransform(fakeStream([{ type: 'error', status: 400, error: 'command must be under 20000 characters' }]), { instruction: 'Polish.', text: 'short' });
    expect(old).toEqual({ ok: false, tooLong: true });
  });

  it('nothing to change, a dropped connection, an empty answer', async () => {
    expect((await runTransform(fakeStream([]), { instruction: 'Polish.', text: '   ' })).ok).toBe(false);
    expect((await runTransform(fakeStream([]), { instruction: '', text: 'words' })).ok).toBe(false);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dropped = await runTransform(fakeStream([new Error('socket hang up')]), { instruction: 'Polish.', text: 'words' });
    errSpy.mockRestore();
    expect(dropped).toMatchObject({ ok: false, offline: true });
    expect(await runTransform(fakeStream([{ type: 'chunk', content: '   ' }]), { instruction: 'Polish.', text: 'words' }))
      .toEqual({ ok: false, error: 'The transform came back empty.' });
  });
});

/** An in-memory store like electron-store's get/set. */
function memStore(init) {
  const m = new Map(Object.entries(init || {}));
  return { get: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d), set: (k, v) => m.set(k, v), raw: m };
}
const DEFAULTS = [{ id: 'polish', name: 'Polish', prompt: 'p', isBuiltin: true }];

describe('saving a QuickDot prompt (lib/quickdotPromptSave.js)', () => {
  it('a refused save is taken back out of the cache and says why', async () => {
    const store = memStore({ quickDotPrompts: DEFAULTS });
    const err = Object.assign(new Error('403'), { statusCode: 403, body: { error: 'Free plan is limited to 5 QuickDot prompts. Upgrade to Pro for unlimited.', code: 'plan_limit_quickdot' } });
    const onChange = vi.fn();
    const s = createPromptSave({ store, defaults: DEFAULTS, saveApi: async () => { throw err; }, deleteApi: async () => [], onChange });
    const r = await s.save({ id: 'p-6', name: 'Sixth', prompt: 'do it', kind: 'replace' });
    expect(r).toEqual({ ok: false, prompts: DEFAULTS, error: 'Free plan is limited to 5 QuickDot prompts. Upgrade to Pro for unlimited.', code: 'plan_limit_quickdot' });
    expect(store.get('quickDotPrompts')).toEqual(DEFAULTS);   // not left in the cache
    expect(onChange).toHaveBeenCalled();                      // the shortcuts follow the cache
  });

  it('a save the server took replaces the cache with its list', async () => {
    const store = memStore({ quickDotPrompts: DEFAULTS });
    const after = [...DEFAULTS, { id: 'p-1', name: 'Mine', prompt: 'x', isBuiltin: false }];
    const s = createPromptSave({ store, defaults: DEFAULTS, saveApi: async () => after, deleteApi: async () => [] });
    expect(await s.save({ id: 'p-1', name: 'Mine', prompt: 'x' })).toEqual({ ok: true, prompts: after });
    expect(store.get('quickDotPrompts')).toEqual(after);
  });

  it('a save queued offline keeps the new prompt in the cache (it replays later)', async () => {
    const store = memStore({ quickDotPrompts: DEFAULTS });
    const s = createPromptSave({ store, defaults: DEFAULTS, saveApi: async () => null, deleteApi: async () => null });
    const r = await s.save({ id: 'p-2', name: 'Offline', prompt: 'y' });
    expect(r.ok).toBe(true);
    expect(r.queued).toBe(true);
    expect(store.get('quickDotPrompts').map((p) => p.id)).toEqual(['polish', 'p-2']);
    // …and a delete queued offline does not wipe the list either.
    expect((await s.remove('p-2')).map((p) => p.id)).toEqual(['polish']);
    expect(store.get('quickDotPrompts').map((p) => p.id)).toEqual(['polish']);
  });

  it('the API says null for a queued write, not an empty list', () => {
    const A = read('..', 'server', 'apiClient.js');   // the real one (desktop/server is a build copy)
    const save = A.slice(A.indexOf('async function saveQuickDotPromptAPI'), A.indexOf('async function resetQuickDotPromptsAPI'));
    expect(save.match(/return Array\.isArray\(data && data\.prompts\) \? data\.prompts : null;/g)).toHaveLength(2);
    expect(save).not.toContain('data.prompts || []');
  });

  it('every QuickDot save goes through it; the checked one answers with the reason', () => {
    const MD = read('ipc', 'magicDot.js');
    // (registerPromptList, in every app: a company's has no dot, and its Notes'
    // transforms are saved through these same calls — 2026-11-08)
    expect(MD).toContain("ipcMain.handle('quickdot:save-prompt', async (_, prompt) => (await promptSave.save(prompt)).prompts);");
    expect(MD).toContain("ipcMain.handle('quickdot:save-prompt-checked', (_, prompt) => promptSave.save(prompt));");
    expect(MD).toContain("ipcMain.handle('quickdot:delete-prompt', (_, { id }) => promptSave.remove(id));");
    expect(read('preload.js')).toContain("saveQuickDotPromptChecked: (prompt) => ipcRenderer.invoke('quickdot:save-prompt-checked', prompt),");
    // The QuickDot page's Create keeps its modal open with the reason.
    const Q = read('src', 'overlay', 'quickdot.js');
    expect(Q).toContain('const r = await window.electronAPI.saveQuickDotPromptChecked(prompt);');
    expect(Q).toMatch(/if \(r && r\.ok === false\) \{[\s\S]*?showErr\('Couldn\\u2019t save it', r\.error \|\| 'Try again in a moment\.'\);\s*return;/);
  });
});
