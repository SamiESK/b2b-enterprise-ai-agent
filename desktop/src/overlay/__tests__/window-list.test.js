/**
 * The Dock icon's menu listed "QuickMind" twice, and "QuickMind Assistant".
 * macOS lists every titled window there, and a page without a <title> takes
 * the app's name: the second "QuickMind" was the drag grid, a transparent
 * window kept up for the life of the app. Only the windows a person opens
 * belong in that list (lib/windowList.js).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const D = resolve(__dirname, '../../..');
const read = (p) => readFileSync(join(D, p), 'utf8');

describe('keepOutOfWindowList', () => {
  const { keepOutOfWindowList } = require_(join(D, 'lib/windowList.js'));
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  afterEach(() => Object.defineProperty(process, 'platform', real));

  it('on macOS, takes the window out of the list', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const win = { excludedFromShownWindowsMenu: false };
    expect(keepOutOfWindowList(win)).toBe(win);
    expect(win.excludedFromShownWindowsMenu).toBe(true);
    expect(keepOutOfWindowList(null)).toBe(null);
  });

  it('elsewhere, leaves it alone (the setting is macOS only)', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const win = {};
    keepOutOfWindowList(win);
    expect(win.excludedFromShownWindowsMenu).toBeUndefined();
  });
});

describe('every window but the main one and the sign-in one is kept out', () => {
  // Each `new BrowserWindow(` in main-process code, with what follows its
  // constructor (the formatting closes it at the statement's own indent, or
  // on its own line when the options come from elsewhere, as the + menu's do:
  // lib/contextPickerWindow.js).
  const sites = [];
  const files = ['main.js', ...['lib', 'ipc'].flatMap((d) => readdirSync(join(D, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`))];
  const closesOnItsLine = (s) => {
    let depth = 0;
    for (const ch of s) { if (ch === '(') depth++; else if (ch === ')' && --depth === 0) return true; }
    return false;
  };
  for (const f of files) {
    const src = read(f);
    let at = src.indexOf('new BrowserWindow(');
    while (at !== -1) {
      const lineStart = src.lastIndexOf('\n', at) + 1;
      const lineEnd = src.indexOf('\n', at);
      const line = src.slice(lineStart, lineEnd);
      if (!/^\s*(\/\/|\*)/.test(line)) {
        const indent = line.match(/^\s*/)[0];
        const end = closesOnItsLine(src.slice(at, lineEnd)) ? lineEnd : src.indexOf(`\n${indent}});`, at);
        sites.push({ f, line: line.trim(), after: end === -1 ? '' : src.slice(end, end + 400) });
      }
      at = src.indexOf('new BrowserWindow(', at + 1);
    }
  }

  it('finds the windows', () => {
    expect(sites.length).toBeGreaterThanOrEqual(11);
  });

  it('the main window and the sign-in window stay listed, under their own titles', () => {
    const listed = sites.filter((s) => /state\.(mainWindow|onboardingWindow) = new BrowserWindow\(/.test(s.line));
    expect(listed.map((s) => s.line.split(' ')[0])).toEqual(['state.onboardingWindow', 'state.mainWindow']);
    expect(read('overlay.html')).toContain('<title>QuickMind</title>');
    expect(read('onboarding.html')).toContain('<title>QuickMind — Get Started</title>');
  });

  it('every other one is kept out, right after it is made', () => {
    const rest = sites.filter((s) => !/state\.(mainWindow|onboardingWindow) = new BrowserWindow\(/.test(s.line));
    for (const s of rest) expect(s.after, `${s.f}: ${s.line}`).toContain('keepOutOfWindowList(');
    // The drag grid named, since it was the one the Dock showed.
    expect(read('lib/windowManager.js')).toMatch(/\n {2}\}\);\n(?: {2}\/\/[^\n]*\n)*\s*keepOutOfWindowList\(w\);\n {2}try \{ w\.setIgnoreMouseEvents\(true\); \} catch \{\}/);
  });
});
