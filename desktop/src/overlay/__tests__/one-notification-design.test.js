import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(desktopRoot, rel), 'utf8');

const floatBtn = read('floating-btn.js');
const html = read('mini-strip.html');
const css = read('css/collapsed-pill.css');


describe('there is exactly one notification design', () => {
  it('the #dictToast element is gone from the markup', () => {
    expect(html).not.toMatch(/id="dictToast/);
    expect(html).not.toMatch(/class="ptoast"/);
  });

  it('its stylesheet is gone', () => {
    expect(css).not.toMatch(/^\.ptoast\s*\{/m);
    expect(css).not.toMatch(/^\.d-tile\s*\{/m);
    expect(css).not.toMatch(/^\.undo-btn\s*\{/m);
    expect(css).not.toMatch(/^\.countbar\s*\{/m);
    expect(css).not.toMatch(/^@keyframes countbar\b/m);
  });

  it('no anchor rule still positions it', () => {
    expect(css).not.toMatch(/\.ptoast\s*\{[^}]*\}/);
    expect(css).not.toMatch(/body\.qm-anch[^\n]*\.ptoast/);
  });

  it('the renderer never reaches for those elements again', () => {
    expect(floatBtn).not.toMatch(/getElementById\(['"]dictToast/);
    expect(floatBtn).not.toMatch(/_setToastTile/);
    expect(floatBtn).not.toMatch(/TOAST_ICONS/);
  });

  it('the dead interactivity flag went with it', () => {
    expect(floatBtn).not.toMatch(/_dictToastActive\s*=/);
    expect(floatBtn).not.toMatch(/_dictToastTimer/);
  });
});

describe('the notifier repairs itself instead of falling back to another look', () => {
  it('a missing driver is installed late, not routed around', () => {
    expect(floatBtn).toMatch(/function _notifier\(\)/);
    expect(floatBtn).toMatch(/core\.installPillDriver\(document, window\)/);
  });

  it('an unusable driver drops the notification loudly rather than drawing one', () => {
    expect(floatBtn).toMatch(/NO NOTIFIER — dropping this notification rather than drawing a second design/);
  });

  it('the surviving renderer toast goes through it', () => {
    const plain = floatBtn.slice(floatBtn.indexOf('function showDictToast'));
    expect(plain).toMatch(/_notify\(\{/);
    expect(plain.slice(0, plain.indexOf('\n}'))).not.toMatch(/style\.opacity/);
  });

  it('the dictionary undo is no longer a renderer concern', () => {
    expect(floatBtn).not.toMatch(/showDictUndoToast/);
    expect(floatBtn).not.toMatch(/onDictionaryAutoAdded/);
    const preload = read('preload-strip.js');
    expect(preload).not.toMatch(/dictionary-auto-added/);
  });
});
