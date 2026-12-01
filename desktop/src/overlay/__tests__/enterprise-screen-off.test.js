// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A COMPANY'S APP WITH SCREEN CONTEXT OFF (2026-11-07, ADR 0037 addendum).
// The owner, on a company build where the admins turned screen context off:
//   1. "the screen context should not be visible on the strip and on the
//      overlay main chip";
//   2. the pill's middle button "shouldn't be changing the middle icon that
//      shows which app I'm focusing on … It should just be the open-to-strip
//      option";
//   3. "we shouldn't have any blue button behind the icon of the command mode
//      on the pill. It should just be the icon of the app";
//   4. "The context menu, I can't scroll. I can't do anything. It's, like,
//      frozen." The open strip's window is click-through wherever the page
//      says the mouse is not over the strip (strip-init.js), and the
//      screen-context menu, added to <body> outside `.strip`, was not on that
//      list: every click and every scroll over it went to the app behind.
//
// The real pages with the real mouse are scripts/company-policy-probe.js (each
// of the four red on the old code). These pin the rules and their wiring.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');

describe('1. the Screen Context chip', () => {
  it('a company\'s app shows none while screen context is off; QuickMind\'s own app always shows its toggle', async () => {
    const { showsScreenChip } = await import('../../shared/screen-context-menu.js');
    expect(showsScreenChip({ active: true, on: false })).toBe(false);
    expect(showsScreenChip({ active: true, on: true })).toBe(true);
    expect(showsScreenChip({ active: false, on: false })).toBe(true);
    expect(showsScreenChip({ active: false, on: true })).toBe(true);
  });

  it('the strip asks it for the chip and for the list of chips', () => {
    const s = read('src/strip/app-context.js');
    expect(s).toMatch(/function _screenChipShown\(\) \{\s*return showsScreenChip\(\{ active: !!_policy\.active, on: !_focusDismissed \}\);/);
    // No chip: the app in front is not one of its own; a pin still shows.
    expect(s).toMatch(/export function getDisplayApps\(\) \{[^}]*if \(!_screenChipShown\(\)\) return appContextApps\.filter\(a => pinnedAppIds\.has\(a\.id\)\);/);
    // Both renderers label the front app as the Screen Context chip only when it shows.
    expect(s.match(/const isFocused {2}= screenChip && a\.id === currentFocusedId;/g)).toHaveLength(2);
  });

  it('the main window\'s composer asks it too', () => {
    const s = read('src/overlay/context-picker.js');
    expect(s).toMatch(/if \(showsScreenChip\(\{ active: !!_policy\.active, on: screenCtxEnabled \}\)\) \{/);
  });
});

describe('2. the pill\'s middle button', () => {
  const FB = read('floating-btn.js');

  it('follows the same rule as the chips (restated: the pill is a page script, it cannot import)', async () => {
    const { showsScreenChip } = await import('../../shared/screen-context-menu.js');
    const m = FB.match(/function _pillShowsFocusedApp\(\) \{ return ([^;]+); \}/);
    expect(m, 'the pill names its rule').toBeTruthy();
    const pill = new Function('_pillPolicyActive', '_pillScreenOn', `return (${m[1]});`);
    for (const active of [true, false]) {
      for (const on of [true, false]) expect(!!pill(active, on), `active=${active} on=${on}`).toBe(showsScreenChip({ active, on }));
    }
  });

  it('every paint goes through it: the app in front, the policy and the switch', () => {
    // updateAppIcon is called from one place only, which asks the rule.
    expect(FB.match(/updateAppIcon\(/g)).toHaveLength(2);   // its definition and _paintAppIcon
    expect(FB).toMatch(/function _paintAppIcon\(\) \{ updateAppIcon\(_pillShowsFocusedApp\(\) \? _pillFocusedApp : null\); \}/);
    expect(FB).toMatch(/_pillFocusedApp = focused;\s*_paintAppIcon\(\);/);
    for (const call of ['companyPolicyGet', 'onCompanyPolicyChanged', 'getScreenContext', 'onScreenContextChanged']) {
      expect(FB, call).toMatch(new RegExp(`window\\.stripAPI\\?\\.${call}\\?\\.\\(`));
    }
  });

  it('the pill\'s page has those four calls (the pill and the strip share preload-strip.js\'s stripAPI)', () => {
    const P = read('preload-strip.js');
    const stripApi = P.slice(P.indexOf('contextBridge.exposeInMainWorld("stripAPI"'), P.indexOf('contextBridge.exposeInMainWorld("floatAPI"'));
    for (const call of ['companyPolicyGet', 'onCompanyPolicyChanged', 'getScreenContext', 'onScreenContextChanged']) {
      expect(stripApi, call).toMatch(new RegExp(`\\b${call}:`));
    }
  });
});

describe('3. the pill\'s command button in a company\'s app', () => {
  const SRC = read('brand-preload.js');
  const STRIP = read('mini-strip.html');
  const CMD = (() => {
    const at = STRIP.indexOf('<button class="circle-btn btn-ai" id="btnCommand">');
    return STRIP.slice(at, STRIP.indexOf('</button>', at) + '</button>'.length);
  })();

  /** The real company preload on the pill's markup, as Electron runs it. */
  function page(brand, pillClass) {
    const { window } = new JSDOM(`<!doctype html><html><head></head><body><div class="${pillClass}" id="pill">${CMD}</div></body></html>`);
    const electron = {
      ipcRenderer: { sendSync: () => brand, on: () => {} },
      contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
    };
    new Function('require', 'window', 'document', 'MutationObserver', SRC)(
      (n) => (n === 'electron' ? electron : null), window, window.document, window.MutationObserver);
    return window.document;
  }
  /** Rules of the company's stylesheet that take the blue away. */
  const clearing = (doc) => {
    const el = doc.querySelector('style[data-qm-brand="style"]');
    if (!el) return [];
    return [...el.sheet.cssRules].filter((r) => r.style
      && r.style.getPropertyValue('background') === 'transparent'
      && r.style.getPropertyValue('box-shadow') === 'none');
  };
  const applies = (doc) => {
    const btn = doc.getElementById('btnCommand');
    return clearing(doc).some((r) => r.selectorText.split(',').some((sel) => !/:hover/.test(sel) && btn.matches(sel.trim())));
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('is the company\'s logo with nothing behind it', async () => {
    const doc = page({ enterprise: true, name: 'MODHS', logoDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }, 'pill');
    await flush();
    expect(applies(doc)).toBe(true);
    // …hovered too: the blue's hover glow is cleared with it.
    const sels = clearing(doc).flatMap((r) => r.selectorText.split(',').map((s) => s.trim()));
    expect(sels).toContain('.pill:not(.mtg-controls) .btn-ai:hover');
  });

  it('a meeting\'s Stop keeps its own look', async () => {
    const doc = page({ enterprise: true, name: 'MODHS' }, 'pill mtg-controls');
    await flush();
    expect(applies(doc)).toBe(false);
  });

  it('QuickMind\'s own app keeps its blue button (the company preload does nothing there)', async () => {
    const doc = page({ enterprise: false, name: 'QuickMind' }, 'pill');
    await flush();
    expect(doc.querySelector('style[data-qm-brand]')).toBeNull();
    expect(read('css/collapsed-pill.css')).toMatch(/\.btn-ai \{\s*background: var\(--ai-bg\);/);
  });
});

describe('4. the open strip keeps the mouse over its screen-context menu', () => {
  let menu, takesMouse;
  beforeEach(async () => {
    document.body.innerHTML = '<div class="strip"><div class="app-chip" id="chip">Screen Context</div></div><div id="elsewhere"></div>';
    menu = await import('../../shared/screen-context-menu.js');
    ({ takesMouse } = await import('../../strip/takes-mouse.js'));
    menu.closeScreenContextMenu();
  });

  it('the menu, its words and its button take the mouse; the empty window does not', () => {
    menu.openScreenContextMenu({ anchor: document.getElementById('chip'), on: true, locked: false, company: 'MODHS', onSet: () => {} });
    const m = document.querySelector('.qm-scm');
    expect(m.parentElement).toBe(document.body);   // outside .strip: why it has to be listed
    for (const sel of ['.qm-scm', '.qm-scm__title', '.qm-scm__body', '.qm-scm__btn']) {
      expect(takesMouse(document.querySelector(sel)), sel).toBe(true);
    }
    expect(takesMouse(document.getElementById('elsewhere'))).toBe(false);
    expect(takesMouse(document.body)).toBe(false);
    expect(takesMouse(null)).toBe(false);
  });

  it('locked, the menu has no button and still takes the mouse', () => {
    menu.openScreenContextMenu({ anchor: document.getElementById('chip'), on: true, locked: true, company: 'MODHS' });
    expect(takesMouse(document.querySelector('.qm-scm__lock'))).toBe(true);
  });

  it('the strip still takes the mouse over itself and its other popups', () => {
    for (const cls of ['strip', 'settings-panel', 'qm-dlg-backdrop', 'qm-lightbox', 'qm-img-lightbox', 'qm-draft-menu']) {
      const el = document.createElement('div');
      el.className = cls;
      el.innerHTML = '<span>x</span>';
      document.body.appendChild(el);
      expect(takesMouse(el.firstChild), cls).toBe(true);
    }
  });

  it('strip-init asks takesMouse on every move, and keeps no list of its own', () => {
    const s = read('src/strip/strip-init.js');
    expect(s).toContain("import { takesMouse } from './takes-mouse.js';");
    expect(s).toMatch(/const onStrip = takesMouse\(el\);/);
    expect(s).not.toMatch(/closest\(['"]\.strip['"]\)/);
  });

  it('a window\'s drag region never takes the menu\'s mouse', () => {
    expect(read('src/shared/screen-context-menu.js')).toMatch(/\.qm-scm \{ -webkit-app-region: no-drag;/);
  });
});
