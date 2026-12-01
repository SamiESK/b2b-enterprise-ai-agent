// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// THE + MENU FROZE IN A COMPANY'S APP (a MODHS tester, Windows and a Mac,
// 2026-11-07): "when i open this menu, the whole app just freezes. i cant
// scroll, can do anything."
//
// brand-preload.js runs in every window of a company's app and watches each
// page for "QuickMind" to rewrite. It wrote an attribute back whenever the
// value MATCHED /quick\s?(mind|dot)/i, changed or not, and writing an
// attribute, even to the value it already has, is a mutation its own
// observer hears. A value that matches but that rewrite() leaves alone
// ("tryquickmind.com": lowercase, inside a word) was written back forever:
// the page's thread never came out of it, so it took no click, drew no frame
// and ran no code again. The + menu met one in the tester's own Chrome tabs:
// "QuickMind Admin" is short, so the menu adds its site, and the row's title
// read "QuickMind Admin — tryquickmind.com".
//
// The real preload on a page, as enterprise-logo.test.js runs it. A loop
// would never end (a button's `value` loops without a setAttribute at all),
// so the observer's runs are counted and the 200th is not passed on, which
// ends it; a page that settles takes a handful.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC = readFileSync(path.join(D, 'brand-preload.js'), 'utf8');
const BRAND = { enterprise: true, name: 'MODHS AI Agent', logoDataUrl: null, updates: true };
const LIMIT = 200;

function page(body = '') {
  const { window } = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`);
  const electron = {
    ipcRenderer: { sendSync: () => BRAND, on: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  const writes = { n: 0 };   // the observer's runs
  function CountedObserver(cb) {
    return new window.MutationObserver((records, mo) => {
      if (++writes.n >= LIMIT) { mo.disconnect(); return; }
      cb(records, mo);
    });
  }
  new Function('require', 'window', 'document', 'MutationObserver', SRC)(
    (m) => (m === 'electron' ? electron : null), window, window.document, CountedObserver);
  return { window, doc: window.document, writes };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

// Everything /quick\s?(mind|dot)/i finds that rewrite() leaves as it is.
const UNCHANGED = [
  'tryquickmind.com',
  'https://tryquickmind.com/licenses.html',
  'Quickmind notes',
  'quickMind',
  'quick mind map',
  'TRYQUICKMIND',
  'quickdot.app',
];

describe('the brand observer settles on a value it does not change', () => {
  it('the + menu\'s row for the tester\'s "QuickMind Admin" tab', async () => {
    const { doc, writes } = page();
    await flush();
    writes.n = 0;
    // context-picker.js tabRows: a title of 15 characters or less gets its
    // site; renderItems puts it in the label's text and its title.
    const label = doc.createElement('span');
    label.className = 'ctx-item__label';
    label.textContent = 'QuickMind Admin — tryquickmind.com';
    label.title = 'QuickMind Admin — tryquickmind.com';
    doc.body.appendChild(label);
    await flush(); await flush();
    expect(writes.n).toBeLessThan(5);
    expect(label.getAttribute('title')).toBe('MODHS AI Agent Admin — tryquickmind.com');
    expect(label.textContent).toBe('MODHS AI Agent Admin — tryquickmind.com');
  });

  for (const attr of ['title', 'aria-label', 'placeholder', 'alt', 'data-tooltip', 'data-tip', 'data-label', 'data-title']) {
    it(`${attr}: every value it leaves as it is, set later or there from the start`, async () => {
      for (const v of UNCHANGED) {
        const { doc, writes } = page(`<div id="first" ${attr}="${v}"></div>`);
        await flush();
        expect(writes.n, `${attr}="${v}" in the page as it loads`).toBeLessThan(5);
        writes.n = 0;
        const el = doc.createElement('div');
        el.setAttribute(attr, v);
        doc.body.appendChild(el);
        await flush(); await flush();
        el.setAttribute(attr, `${v} again`);
        await flush(); await flush();
        expect(writes.n, `${attr}="${v}" added, then changed`).toBeLessThan(5);
        expect(doc.getElementById('first').getAttribute(attr)).toBe(v);
      }
    });
  }

  it('a button input\'s value', async () => {
    const { doc, writes } = page('<input id="b" type="button" value="Open tryquickmind.com">');
    await flush();
    // (Setting a button's value sets its attribute: the observer hears it.)
    expect(writes.n, 'the button in the page as it loads').toBeLessThan(5);
    writes.n = 0;
    const b = doc.getElementById('b');
    b.value = 'Visit tryquickmind.com';
    await flush(); await flush();
    expect(writes.n).toBeLessThan(5);
    expect(b.value).toBe('Visit tryquickmind.com');
  });

  it('and still rewrites what says QuickMind, once', async () => {
    const { doc, writes } = page('<button id="a" title="Open QuickMind" aria-label="QuickDot menu">QuickMind</button>');
    await flush();
    const a = doc.getElementById('a');
    expect(a.getAttribute('title')).toBe('Open MODHS AI Agent');
    expect(a.getAttribute('aria-label')).toBe('MagicDot menu');
    expect(a.textContent).toBe('MODHS AI Agent');
    writes.n = 0;
    a.setAttribute('title', 'QuickMind settings');
    await flush(); await flush();
    expect(a.getAttribute('title')).toBe('MODHS AI Agent settings');
    expect(writes.n).toBeLessThan(5);
  });
});
