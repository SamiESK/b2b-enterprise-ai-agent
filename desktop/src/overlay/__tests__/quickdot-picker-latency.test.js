import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const MD = read('ipc', 'magicDot.js');

describe('the picker renders without waiting on the server', () => {
  const _from = MD.indexOf("ipcMain.handle('quickdot:get-prompts-filtered'");
  const _to = MD.indexOf("ipcMain.handle('quickdot:run-prompt'", _from);
  if (_from < 0 || _to < 0) throw new Error('the picker handler is not where it was');
  const handler = MD.slice(_from, _to);
  const H = squeeze(handler);

  it('returns the CACHED prompts, not the awaited server result', () => {
    expect(handler, 'the handler exists').toBeTruthy();
    expect(H).toContain("constcached=store.get('quickDotPrompts',DEFAULT_QUICKDOT_PROMPTS);");
    expect(H).toContain('return{prompts:cached,editable:_isEditable};');
    expect(H, 'no awaited server sync before returning')
      .not.toContain('constprompts=awaitsyncPromptsFromServer();');
  });

  it('refreshes in the BACKGROUND and pushes an update if it changed', () => {
    expect(H).toContain('syncPromptsFromServer().then(');
    expect(H).toContain("send('magic-dot:prompts-updated'");
    expect(H).toContain('JSON.stringify(fresh)!==JSON.stringify(cached)');
  });

  it('caps the editability wait so a slow probe cannot stall the picker either', () => {
    expect(H).toContain('Promise.race([_editablePromise,newPromise((r)=>setTimeout(r,250))])');
  });

  it('the renderer applies a background prompt update in place', () => {
    const PICKER = squeeze(read('magic-dot.js'));
    expect(PICKER).toContain('onQuickDotPromptsUpdated');
    const PRE = squeeze(read('preload-magic-dot.js'));
    expect(PRE).toContain("onQuickDotPromptsUpdated:(cb)=>ipcRenderer.on('magic-dot:prompts-updated'");
  });
});
