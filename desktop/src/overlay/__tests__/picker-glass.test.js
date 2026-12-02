import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HTML = readFileSync(path.join(D, 'context-picker.html'), 'utf8');
const CP = readFileSync(path.join(D, 'ipc/contextPicker.js'), 'utf8');

describe('context picker glass', () => {
  it('lets the native material be the surface on macOS', () => {
    expect(HTML).toMatch(/\.platform-mac #ctxRoot\.ctx-popover \{ background: transparent; \}/);
  });

  it('keeps the fill on the platform that actually needs it as a fallback', () => {
    const base = HTML.slice(HTML.indexOf('#ctxRoot.ctx-popover {'));
    expect(base.slice(0, base.indexOf('}'))).toMatch(/background:\s*var\(--qm-glass-shade,\s*rgba\(/);
  });

  it('is overriding something the window really does apply', () => {
    expect(readFileSync(path.join(D, 'lib/contextPickerWindow.js'), 'utf8')).toContain("{ type: 'panel', ...(material || {}) }");
    expect(CP).toContain(".options({ material: liquidGlass.popupMaterialOptions() })");
    const LG = readFileSync(path.join(D, 'lib/liquidGlass.js'), 'utf8');
    expect(LG).toContain("return popupsUseGlass(opts) ? {} : { vibrancy: 'hud', visualEffectState: 'active' };");
    expect(LG).toContain("try { win.setVibrancy('hud'); } catch { /* window mid-teardown */ }");
    expect(CP).toContain("liquidGlass.popupCss('#ctxRoot.ctx-popover'");
  });

  it('still tags the platform before paint, or the override never applies', () => {
    expect(HTML).toMatch(/platform-detect\.js/);
  });
});
