import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

/**
 * "Hover the dot, then blank, then after ~3 seconds the options appear."
 *
 * The picker's IPC handler used to `await syncPromptsFromServer()` BEFORE
 * returning, so every open paid a full server round-trip — and while auth was
 * failing (a token that could not refresh) that was ~3s of retry before it
 * fell back to the on-disk cache. The prompt list is already cached; render
 * from it instantly and refresh in the background.
 */
const MD = read('ipc', 'magicDot.js');

describe('the picker renders without waiting on the server', () => {
  // From the picker's handler to the next section (the list itself lives in
  // registerPromptList since 2026-11-08, above register()).
  const handler = MD.slice(
    MD.indexOf("ipcMain.handle('quickdot:get-prompts-filtered'"),
    MD.indexOf('// ── QuickDot: run a prompt on the active selection'),
  );
  const H = squeeze(handler);

  it('returns the CACHED prompts, not the awaited server result', () => {
    expect(handler, 'the handler exists').toBeTruthy();
    expect(H).toContain("constcached=store.get('quickDotPrompts',DEFAULT_QUICKDOT_PROMPTS);");
    expect(H).toContain('return{prompts:cached,editable:_isEditable};');
    // The blocking await is gone from the return path.
    expect(H, 'no awaited server sync before returning')
      .not.toContain('constprompts=awaitsyncPromptsFromServer();');
  });

  it('refreshes in the BACKGROUND and pushes an update if it changed', () => {
    // .then, not await — the sync still happens, it just does not hold up render.
    expect(H).toContain('syncPromptsFromServer().then(');
    expect(H).toContain("send('magic-dot:prompts-updated'");
    // Only push when it actually differs, so the picker does not re-render for nothing.
    expect(H).toContain('JSON.stringify(fresh)!==JSON.stringify(cached)');
  });

  it('caps the editability wait so a slow probe cannot stall the picker either', () => {
    // The AX path resolves editability synchronously; the osascript fallback is
    // ~150ms. Bound it rather than await it unconditionally.
    expect(H).toContain('Promise.race([_editablePromise,newPromise((r)=>setTimeout(r,250))])');
  });

  it('the renderer applies a background prompt update in place', () => {
    const PICKER = squeeze(read('magic-dot.js'));
    expect(PICKER).toContain('onQuickDotPromptsUpdated');
    const PRE = squeeze(read('preload-magic-dot.js'));
    expect(PRE).toContain("onQuickDotPromptsUpdated:(cb)=>ipcRenderer.on('magic-dot:prompts-updated'");
  });
});
