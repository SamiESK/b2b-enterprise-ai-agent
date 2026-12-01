// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// NO QUICKMIND PICTURE IN A COMPANY'S APP (ADR 0037).
//
// A tester's GOFSCO app on Windows (2026-11-02): the pill's command button wore
// QuickMind's brain mark. Its markup lists 1-icon.png twice, as `src` and as
// the `srcset` 2x copy; the company preload swapped `src` only, and Chromium
// draws the 2x copy at ANY scale above 100% (measured in Chromium: 117%, 125%,
// 150%; the tester's Windows Text size made it ~117%). The same
// sweep found the main process drawing QuickMind's own files on Windows: the
// tray icon, the windows' taskbar icon (overriding the exe's, which is the
// company's), a toast's icon, QuickMind's row in Insights, and on macOS the
// permission coach's drag icon.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const SRC = read('brand-preload.js');
const LOGO = 'data:image/png;base64,iVBORw0KGgo=';
// QuickMind's own pictures, wherever a page names them.
const QM_MARK = /assets\/icons\/(?:1-icon|dock-icon|icon(?:-[\w-]+)?)\.(?:png|svg)|quickmind-wordmark\.svg/i;

/** The real preload, run on a fresh page as Electron would (sandboxed: only
 *  `electron` may be required). One page per test: an observer started for one
 *  brand would otherwise keep working on the next test's document. */
function page(brand, body) {
  const { window } = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`);
  const electron = {
    ipcRenderer: { sendSync: () => brand, on: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  new Function('require', 'window', 'document', 'MutationObserver', SRC)(
    (m) => (m === 'electron' ? electron : null), window, window.document, window.MutationObserver);
  return window.document;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

/** Every <img>/<source> attribute that still names a QuickMind picture. */
function quickmindPictures(doc) {
  const out = [];
  for (const el of doc.querySelectorAll('img, source')) {
    for (const a of ['src', 'srcset']) {
      const v = el.getAttribute(a);
      if (v && QM_MARK.test(v)) out.push(`<${el.tagName.toLowerCase()} ${a}="${v}">`);
    }
  }
  return out;
}

// The pill's command button, exactly as mini-strip.html has it.
const STRIP = read('mini-strip.html');
const CMD = (() => {
  const at = STRIP.indexOf('<button class="circle-btn btn-ai" id="btnCommand">');
  return STRIP.slice(at, STRIP.indexOf('</button>', at) + '</button>'.length);
})();

describe('the company preload leaves no QuickMind picture on a page', () => {
  it('the pill\'s command button shows the company\'s logo at every screen scale (its 2x copy was QuickMind\'s)', async () => {
    expect(CMD).toMatch(/srcset="assets\/icons\/1-icon\.png 2x"/);   // the markup that showed it
    const doc = page({ enterprise: true, name: 'GOFSCO', logoDataUrl: LOGO }, CMD);
    await flush();
    const img = doc.querySelector('#btnCommand img');
    expect(img.getAttribute('src')).toBe(LOGO);
    expect(img.hasAttribute('srcset')).toBe(false);
    expect(quickmindPictures(doc)).toEqual([]);
  });

  it('a company with no logo yet shows its initial, never QuickMind\'s mark', async () => {
    const doc = page({ enterprise: true, name: 'gofsco', logoDataUrl: null }, CMD);
    await flush();
    const src = doc.querySelector('#btnCommand img').getAttribute('src');
    expect(src.startsWith('data:image/svg+xml')).toBe(true);
    expect(decodeURIComponent(src)).toContain('>G</text>');
    expect(quickmindPictures(doc)).toEqual([]);
  });

  it('a srcset a page sets later is caught too', async () => {
    const doc = page({ enterprise: true, name: 'GOFSCO', logoDataUrl: LOGO }, '<img id="x" src="assets/icons/meta-color.svg">');
    await flush();
    const img = doc.getElementById('x');
    expect(img.getAttribute('src')).toBe('assets/icons/meta-color.svg');   // not QuickMind's: left alone
    img.setAttribute('srcset', 'assets/icons/meta-color.svg 1x, assets/icons/1-icon.png 2x');
    await flush();
    expect(img.hasAttribute('srcset')).toBe(false);
    expect(img.getAttribute('src')).toBe(LOGO);
  });

  it('a <picture>\'s <source> cannot bring it back', async () => {
    const doc = page({ enterprise: true, name: 'GOFSCO', logoDataUrl: LOGO },
      '<picture><source srcset="assets/icons/1-icon.png 2x"><img src="assets/icons/1-icon.png"></picture>');
    await flush();
    expect(quickmindPictures(doc)).toEqual([]);
    expect(doc.querySelector('picture img').getAttribute('src')).toBe(LOGO);
  });

  it('a new logo replaces every picture that was swapped', async () => {
    let onChanged = null;
    const { window } = new JSDOM(`<!doctype html><html><head></head><body>${CMD}</body></html>`);
    const electron = {
      ipcRenderer: { sendSync: () => ({ enterprise: true, name: 'GOFSCO', logoDataUrl: null }), on: (ch, cb) => { if (ch === 'brand:changed') onChanged = cb; } },
      contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
    };
    new Function('require', 'window', 'document', 'MutationObserver', SRC)((m) => (m === 'electron' ? electron : null), window, window.document, window.MutationObserver);
    await flush();
    onChanged({}, { enterprise: true, name: 'GOFSCO', logoDataUrl: LOGO });
    await flush();
    expect(window.document.querySelector('#btnCommand img').getAttribute('src')).toBe(LOGO);
  });

  it('QuickMind\'s own app keeps its picture, 2x copy and all', async () => {
    const doc = page({ enterprise: false, name: 'QuickMind' }, CMD);
    await flush();
    const img = doc.querySelector('#btnCommand img');
    expect(img.getAttribute('src')).toBe('assets/icons/1-icon.png');
    expect(img.getAttribute('srcset')).toBe('assets/icons/1-icon.png 2x');
  });
});

// ── the whole app, read as files ────────────────────────────────────────────

function files(dir, exts, skip = /node_modules|dist|__tests__|dist-renderer|native[/\\]|scripts[/\\]|build[/\\]/) {
  const out = [];
  for (const name of readdirSync(path.join(D, dir))) {
    const rel = path.join(dir, name);
    if (skip.test(rel + path.sep)) continue;
    const st = statSync(path.join(D, rel));
    if (st.isDirectory()) out.push(...files(rel, exts, skip));
    else if (exts.some((e) => name.endsWith(e))) out.push(rel);
  }
  return out;
}
const noComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

describe('every QuickMind picture in the app is one a company\'s app replaces', () => {
  it('a stylesheet that paints one has an override in the company preload', () => {
    // An <img> is swapped wherever it appears; a CSS background cannot be, so
    // each one must be named in the preload's own stylesheet.
    const brandCss = SRC;
    const misses = [];
    for (const f of files('.', ['.css', '.html'])) {
      const css = f.endsWith('.html') ? [...read(f).matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n') : read(f);
      for (const m of noComments(css).matchAll(/([^{}]+)\{[^{}]*url\(\s*['"]?([^'")]+)['"]?\s*\)[^{}]*\}/g)) {
        if (!QM_MARK.test(m[2])) continue;
        const sel = m[1].trim();
        if (!brandCss.includes(`${sel}{background-image:`)) misses.push(`${f}: ${sel} → ${m[2]}`);
      }
    }
    expect(misses).toEqual([]);
  });

  it('no script paints one as an inline background (only <img> and stylesheets can be replaced)', () => {
    // A CSS url() built in a script: the one shape the preload cannot see.
    // (An `icon:` drawn as an <img src> is fine, and is swapped like any other.)
    const IN_URL = new RegExp(`url\\(\\s*['"\`]?[^'"\`)]*(?:${QM_MARK.source})`, 'i');
    const misses = [];
    for (const f of [...files('src', ['.js']), ...files('.', ['.js']).filter((x) => !x.includes(path.sep))]) {
      for (const line of noComments(read(f)).split('\n')) {
        if (IN_URL.test(line)) misses.push(`${f}: ${line.trim().slice(0, 120)}`);
      }
    }
    expect(misses).toEqual([]);
  });

  it('the main process names QuickMind\'s pictures only behind the brand (appImage / isEnterprise)', () => {
    const MAIN_MARK = /1-icon\.png|dock-icon\.png|icon-win\.ico|tray-win-rounded\.ico|icon-black-transparent\.png|quickmind-wordmark\.svg|WIN_ICON_PATH|WIN_TRAY_ICON_PATH|APP_ICON_PATH/;
    const DEFINITION = /^\s*const\s+\w+\s*=\s*path\.join\(|module\.exports/;
    const misses = [];
    for (const f of ['main.js', ...files('lib', ['.js']), ...files('ipc', ['.js'])]) {
      const lines = noComments(read(f)).split('\n');
      lines.forEach((line, i) => {
        if (!MAIN_MARK.test(line) || DEFINITION.test(line)) return;
        const near = lines.slice(Math.max(0, i - 8), i + 1).join('\n');
        if (!/appImage\(|isEnterprise\(\)/.test(near)) misses.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(misses).toEqual([]);
  });
});

describe('brand.appImage: the picture for where QuickMind shows its own mark', () => {
  const B = require_(path.join(D, 'lib', 'brand.js'));
  afterEach(() => B._reset());
  const ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';

  it('QuickMind\'s own app: QuickMind\'s file', () => {
    B._reset();
    expect(B.appImage('/qm/dock-icon.png')).toBe('/qm/dock-icon.png');
  });

  it('a company\'s app: its app icon tile, else its logo, else nothing — never QuickMind\'s', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-appimage-'));
    const icon = path.join(dir, 'company-icon.png');
    const logo = path.join(dir, 'company-logo.png');
    writeFileSync(icon, 'png'); writeFileSync(logo, 'png');
    B._reset({ edition: { enterprise: true, company: { id: ID, name: 'Acme', logoFile: logo, iconFile: icon } } });
    expect(B.appImage('/qm/dock-icon.png')).toBe(icon);
    B._reset({ edition: { enterprise: true, company: { id: ID, name: 'Acme', logoFile: logo, iconFile: null } } });
    expect(B.appImage('/qm/dock-icon.png')).toBe(logo);
    B._reset({ edition: { enterprise: true, company: { id: ID, name: 'Acme', logoFile: null, iconFile: null } } });
    expect(B.appImage('/qm/dock-icon.png')).toBe(null);
  });

  it('a per-company build finds the app icon it ships beside its logo', () => {
    const E = require_(path.join(D, 'lib', 'edition.js'));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-ed-icon-'));
    writeFileSync(path.join(dir, 'company.json'), JSON.stringify({ companyId: ID, name: 'Acme' }));
    writeFileSync(path.join(dir, 'company-logo.png'), 'png');
    expect(E.detect({ env: {}, resourcesPath: dir }).company.iconFile).toBe(null);   // a build from before it
    writeFileSync(path.join(dir, 'company-icon.png'), 'png');
    expect(E.detect({ env: {}, resourcesPath: dir }).company.iconFile).toBe(path.join(dir, 'company-icon.png'));
  });
});
