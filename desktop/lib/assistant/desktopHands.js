'use strict';

/**
 * assistant/desktopHands.js — the Assistant's hands that live in Electron's
 * main process rather than in a script (ADR 0025): the clipboard it types
 * through, the screenshots it looks at, the pointer, which app is in front,
 * what accessibility says about the focused field, and the text of the
 * document in front. macHands.js has the rest.
 *
 * Every dependency is injected, with the real one as the default, so the
 * runner's tests drive this with fakes.
 */

const OWN = require('../ownApp').exactRe();   // a company's app's name too (ADR 0037)
const MAX_LOOK_WIDTH = 1280;   // the vision model's coordinates are in this image

function createDesktopHands(deps = {}) {
  const electron = () => require('electron');
  const clipboard = deps.clipboard || (() => electron().clipboard);
  const nativeImage = deps.nativeImage || (() => electron().nativeImage);
  const screen = deps.screen || (() => electron().screen);
  const systemPreferences = deps.systemPreferences || (() => electron().systemPreferences);
  const pasteKey = deps.pasteKey || (() => Promise.reject(new Error('no paste key')));
  const copyKey = deps.copyKey || (() => Promise.reject(new Error('no copy key')));
  const recentApps = deps.recentApps || (() => []);
  const setClipboardBusy = deps.setClipboardBusy || (() => {});
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const frontmostApp = deps.frontmostApp || (() => require('../macCapture').getFrontmostAppMac());
  const captureRegion = deps.captureRegion || ((x, y, w, h) => require('../macCapture').captureRegion(x, y, w, h));
  const withOwnHidden = deps.withOwnHidden || ((fn) => require('../screenCapture').withOwnOverlaysHidden(fn));
  const readScreenText = deps.readScreenText || (() => require('../screenCapture').captureScreenContextFromActiveWindow());
  const ax = deps.ax || (() => require('../macSelection'));

  return {
    /**
     * Put `text` where the keyboard is: onto the clipboard (with `html` when
     * the app takes rich text), Cmd+V, then the user's clipboard back — only if
     * it still holds what we put there, so a copy they made meanwhile wins.
     */
    async typeText(text, { html = null } = {}) {
      const cb = clipboard();
      const saved = { text: cb.readText(), html: cb.readHTML() };
      let savedImage = null;
      try { const im = cb.readImage(); if (im && !im.isEmpty()) savedImage = im; } catch {}
      setClipboardBusy(true);
      try {
        if (html) cb.write({ text, html }); else cb.writeText(text);
        await pasteKey();
        await sleep(400);   // the app reads the clipboard after the keystroke lands
      } finally {
        try {
          if (cb.readText() === text) {
            if (savedImage) cb.writeImage(savedImage);
            else if (saved.html) cb.write({ text: saved.text, html: saved.html });
            else cb.writeText(saved.text || '');
          }
        } catch { /* the clipboard is the user's either way */ }
        setClipboardBusy(false);
      }
    },

    /**
     * The text selected where the keyboard is, by copying it (Cmd+C), or null
     * when nothing is selected. A marker goes on the clipboard first, so an
     * empty selection reads as null rather than as whatever the user had
     * copied; the user's clipboard comes back after.
     */
    async selectedText() {
      const cb = clipboard();
      const saved = { text: cb.readText(), html: cb.readHTML() };
      let savedImage = null;
      try { const im = cb.readImage(); if (im && !im.isEmpty()) savedImage = im; } catch { /* no image */ }
      const marker = `\u2063qm-selection-${Date.now()}`;
      setClipboardBusy(true);
      try {
        cb.writeText(marker);
        await copyKey();
        // The app writes the clipboard after the keystroke lands (Google Docs
        // from its own script): look again for a moment before calling it empty.
        let got = marker;
        for (let waited = 0; waited < 800 && got === marker; waited += 100) {
          await sleep(100);
          got = cb.readText();
        }
        return got === marker ? null : got;
      } finally {
        try {
          if (savedImage) cb.writeImage(savedImage);
          else if (saved.html) cb.write({ text: saved.text, html: saved.html });
          else cb.writeText(saved.text || '');
        } catch { /* the clipboard is the user's either way */ }
        setClipboardBusy(false);
      }
    },

    /** The focused element's { role, subrole } from accessibility, or null. */
    focusedRole() {
      try { return ax().focusedRole(); } catch { return null; }
    },

    /** The focused element's frame { x, y, w, h } in screen points, or null. */
    focusedFrame() {
      try { return ax().focusedFrame(); } catch { return null; }
    },

    /** Screen Recording, which every look needs (without it macOS returns the wallpaper). */
    screenAllowed() {
      try { return systemPreferences().getMediaAccessStatus('screen') === 'granted'; } catch { return false; }
    },

    /**
     * A look at a screen rect: a JPEG at most 1280 wide, with QuickMind's own
     * floating windows left out, and the rect it shows so its pixels map back
     * to screen points. Null when nothing could be captured.
     */
    async capture(rect) {
      const r = { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
      if (!(r.w > 0 && r.h > 0)) return null;
      const cap = await withOwnHidden(() => captureRegion(r.x, r.y, r.w, r.h));
      if (!cap || !cap.buffer) return null;
      const img = nativeImage().createFromBuffer(cap.buffer);
      if (!img || img.isEmpty()) return null;
      const size = img.getSize();
      const scaled = size.width > MAX_LOOK_WIDTH ? img.resize({ width: MAX_LOOK_WIDTH, quality: 'best' }) : img;
      const out = scaled.getSize();
      return { data: scaled.toJPEG(75).toString('base64'), mimeType: 'image/jpeg', width: out.width, height: out.height, rect: r };
    },

    /** Where the pointer is, in screen points. */
    cursor() {
      try { return screen().getCursorScreenPoint(); } catch { return null; }
    },

    /** The display a point is on (its bounds), for a look when a window cannot be found. */
    displayAt(point) {
      try { return screen().getDisplayNearestPoint(point).bounds; } catch { return null; }
    },

    /**
     * The app the user is in: the frontmost one, or — when QuickMind itself is
     * in front (they typed into the strip) — the last app the tracker saw.
     */
    async frontApp() {
      let name = '';
      try { name = String((await frontmostApp()) || '').trim(); } catch { name = ''; }
      if (name && !OWN.test(name)) return name;
      for (const a of recentApps() || []) {
        const n = a && String(a.appName || a.name || '').trim();
        if (n && !OWN.test(n)) return n;
      }
      return '';
    },

    /** Does the focused element take text? true / false / null (cannot tell). */
    focusIsEditable() {
      try { return ax().focusedEditable(); } catch { return null; }
    },

    /** The element under a point: { role, title, description }, or null. */
    elementAt(x, y) {
      try { return ax().elementAt(x, y); } catch { return null; }
    },

    /** The focused window's frame, from accessibility, or null. */
    focusedWindow() {
      try { return ax().focusedWindowFrame(); } catch { return null; }
    },

    /**
     * The text of the document in front, as the command's screen context reads
     * it, and its "App — window title" label. Null when nothing could be read.
     */
    async readDocument() {
      let r = null;
      try { r = await readScreenText(); } catch { r = null; }
      const raw = typeof r === 'string' ? r : (r && typeof r.text === 'string' ? r.text : '');
      if (!raw.trim()) return null;
      const m = /^\[Focused app: ([^\]\n]*)\]\n\n/.exec(raw);
      return { title: m ? m[1].trim() : '', text: m ? raw.slice(m[0].length) : raw };
    },
  };
}

module.exports = { createDesktopHands, MAX_LOOK_WIDTH };
