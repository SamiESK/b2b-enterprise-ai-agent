'use strict';


const OWN = require('../ownApp').exactRe();
const MAX_LOOK_WIDTH = 1280;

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
    async typeText(text, { html = null } = {}) {
      const cb = clipboard();
      const saved = { text: cb.readText(), html: cb.readHTML() };
      let savedImage = null;
      try { const im = cb.readImage(); if (im && !im.isEmpty()) savedImage = im; } catch {}
      setClipboardBusy(true);
      try {
        if (html) cb.write({ text, html }); else cb.writeText(text);
        await pasteKey();
        await sleep(400);
      } finally {
        try {
          if (cb.readText() === text) {
            if (savedImage) cb.writeImage(savedImage);
            else if (saved.html) cb.write({ text: saved.text, html: saved.html });
            else cb.writeText(saved.text || '');
          }
        } catch { }
        setClipboardBusy(false);
      }
    },

    async selectedText() {
      const cb = clipboard();
      const saved = { text: cb.readText(), html: cb.readHTML() };
      let savedImage = null;
      try { const im = cb.readImage(); if (im && !im.isEmpty()) savedImage = im; } catch { }
      const marker = `\u2063qm-selection-${Date.now()}`;
      setClipboardBusy(true);
      try {
        cb.writeText(marker);
        await copyKey();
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
        } catch { }
        setClipboardBusy(false);
      }
    },

    focusedRole() {
      try { return ax().focusedRole(); } catch { return null; }
    },

    focusedFrame() {
      try { return ax().focusedFrame(); } catch { return null; }
    },

    screenAllowed() {
      try { return systemPreferences().getMediaAccessStatus('screen') === 'granted'; } catch { return false; }
    },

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

    cursor() {
      try { return screen().getCursorScreenPoint(); } catch { return null; }
    },

    displayAt(point) {
      try { return screen().getDisplayNearestPoint(point).bounds; } catch { return null; }
    },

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

    focusIsEditable() {
      try { return ax().focusedEditable(); } catch { return null; }
    },

    elementAt(x, y) {
      try { return ax().elementAt(x, y); } catch { return null; }
    },

    focusedWindow() {
      try { return ax().focusedWindowFrame(); } catch { return null; }
    },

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
