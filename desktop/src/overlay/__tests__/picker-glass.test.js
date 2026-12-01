import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HTML = readFileSync(path.join(D, 'context-picker.html'), 'utf8');
const CP = readFileSync(path.join(D, 'ipc/contextPicker.js'), 'utf8');

/**
 * TWO GROUNDS FOR ONE WINDOW, AND THE TINT WON.
 *
 * The picker window is created with vibrancy:'hud' — already a dark translucent
 * material. #ctxRoot.ctx-popover then painted rgba(22,22,30,0.5) across all of
 * it. What that looks like is the acrylic for the instant before the content
 * paints, and a flat panel from then on: the material was still there, entirely
 * covered by the thing meant to stand in for it.
 *
 * The fill is not wrong everywhere. On Windows it IS the documented fallback for
 * when WCA acrylic is unavailable. macOS has no equivalent gap — vibrancy is set
 * at window creation, and reduced-transparency makes it opaque rather than
 * absent — so there is nothing there to degrade to.
 */
describe('context picker glass', () => {
  it('lets the native material be the surface on macOS', () => {
    expect(HTML).toMatch(/\.platform-mac #ctxRoot\.ctx-popover \{ background: transparent; \}/);
  });

  it('keeps the fill on the platform that actually needs it as a fallback', () => {
    // The ground is the tint slider's shade now, with the old hardcoded rgba
    // kept as the var() fallback — which is exactly this test's subject: a
    // platform whose main never pushes the var still paints a real fill.
    const base = HTML.slice(HTML.indexOf('#ctxRoot.ctx-popover {'));
    expect(base.slice(0, base.indexOf('}'))).toMatch(/background:\s*var\(--qm-glass-shade,\s*rgba\(/);
  });

  it('is overriding something the window really does apply', () => {
    // If the material ever stops being set at creation, `transparent` becomes a
    // window with no ground at all rather than a window showing its material.
    // It is the vibrancy, or Liquid Glass when the main window is on it, and a
    // glass that will not attach puts the vibrancy back (lib/liquidGlass.js).
    // (The window's options live in lib/contextPickerWindow.js; main hands
    // them the material.)
    expect(readFileSync(path.join(D, 'lib/contextPickerWindow.js'), 'utf8')).toContain("{ type: 'panel', ...(material || {}) }");
    expect(CP).toContain(".options({ material: liquidGlass.popupMaterialOptions() })");
    const LG = readFileSync(path.join(D, 'lib/liquidGlass.js'), 'utf8');
    expect(LG).toContain("return popupsUseGlass(opts) ? {} : { vibrancy: 'hud', visualEffectState: 'active' };");
    expect(LG).toContain("try { win.setVibrancy('hud'); } catch { /* window mid-teardown */ }");
    // …and over the glass the page paints the app's ground, not `transparent`.
    expect(CP).toContain("liquidGlass.popupCss('#ctxRoot.ctx-popover'");
  });

  it('still tags the platform before paint, or the override never applies', () => {
    expect(HTML).toMatch(/platform-detect\.js/);
  });
});
