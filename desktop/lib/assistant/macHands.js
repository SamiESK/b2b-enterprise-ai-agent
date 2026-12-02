'use strict';


const { execFile } = require('child_process');
const scripts = require('./scripts');

const BUNDLE = Object.freeze({
  messages: { id: 'com.apple.MobileSMS', label: 'Messages' },
  contacts: { id: 'com.apple.AddressBook', label: 'Contacts' },
  systemEvents: { id: 'com.apple.systemevents', label: 'System Events' },
  textEdit: { id: 'com.apple.TextEdit', label: 'TextEdit' },
  notes: { id: 'com.apple.Notes', label: 'Notes' },
});

const CONSENT_WAIT_MS = 60 * 1000;

function createMacHands(opts = {}) {
  const exec = opts.exec || execFile;
  const check = opts.check || ((id) => require('../automationPermission').check(id));
  const onConsent = typeof opts.onConsent === 'function' ? opts.onConsent : () => {};
  const timers = opts.timers || { setTimeout, clearTimeout };
  const inputAllowed = opts.inputAllowed || (() => {
    try { return require('electron').systemPreferences.isTrustedAccessibilityClient(false); } catch { return false; }
  });
  const live = new Set();
  let cancelled = false;

  function _denied(app) {
    const e = new Error(`Not authorized to send Apple events to ${app.label}. (-1743)`);
    e.stderr = e.message;
    return e;
  }

  function _timeoutFor(app, short) {
    let st = 'unknown';
    try { st = check(app.id); } catch { st = 'unknown'; }
    if (st === 'denied') throw _denied(app);
    if (st === 'granted') return { ms: short, known: true };
    if (st === 'not-determined') onConsent(app.label);
    return { ms: CONSENT_WAIT_MS, known: st === 'not-determined' };
  }

  function _run(script, args, { app, shortMs, cancelable = true, lang = null }) {
    if (cancelled && cancelable) return Promise.reject(new Error('stopped'));
    let t;
    try { t = app ? _timeoutFor(app, shortMs) : { ms: shortMs, known: true }; } catch (e) { return Promise.reject(e); }
    return new Promise((resolve, reject) => {
      const argv = lang ? ['-l', lang] : [];
      for (const line of script.split('\n')) if (line.trim()) argv.push('-e', line);
      argv.push(...scripts.toArgv(args));
      let recheck = null;
      if (!t.known) {
        recheck = timers.setTimeout(() => {
          try { if (check(app.id) === 'not-determined') onConsent(app.label); } catch {}
        }, 1500);
      }
      const child = exec('/usr/bin/osascript', argv, { timeout: t.ms, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
        live.delete(child);
        if (recheck) timers.clearTimeout(recheck);
        if (err) {
          err.stderr = String(stderr || err.stderr || '');
          return reject(err);
        }
        resolve(String(stdout || '').replace(/\r?\n$/, ''));
      });
      if (child) {
        child.qmCancelable = cancelable;
        live.add(child);
      }
    });
  }

  function _inputAllowed() { try { return !!inputAllowed(); } catch { return false; } }
  function _input(args) {
    if (!_inputAllowed()) {
      const e = new Error('QuickMind needs Accessibility to use the mouse and keyboard.');
      e.permission = 'accessibility';
      return Promise.reject(e);
    }
    return _run(scripts.INPUT_JXA, args.map(String), { app: null, shortMs: 5000, lang: 'JavaScript' });
  }

  return {
    lookupContacts(name) {
      return _run(scripts.CONTACTS_LOOKUP, [name], { app: BUNDLE.contacts, shortMs: 12000 });
    },
    activateMessages() {
      return _run(scripts.MESSAGES_ACTIVATE, [], { app: BUNDLE.messages, shortMs: 10000 });
    },
    async messagesWindow() {
      let st = 'unknown';
      try { st = check(BUNDLE.systemEvents.id); } catch { st = 'unknown'; }
      if (st !== 'granted') return null;
      for (let i = 0; i < 3 && !cancelled; i++) {
        if (i) await new Promise((r) => timers.setTimeout(r, 300));
        try {
          const b = scripts.parseBounds(await _run(scripts.MESSAGES_WINDOW, [], { app: BUNDLE.systemEvents, shortMs: 3000 }));
          if (b) return b;
        } catch { }
      }
      return null;
    },
    sendMessage(handle, body) {
      return _run(scripts.MESSAGES_SEND, [handle, body], { app: BUNDLE.messages, shortMs: 20000, cancelable: false });
    },

    openApp(name) {
      if (cancelled) return Promise.reject(new Error('stopped'));
      return new Promise((resolve, reject) => {
        const child = exec('/usr/bin/open', ['-a', String(name)], { timeout: 10000 }, (err, _out, stderr) => {
          live.delete(child);
          if (err) { err.stderr = String(stderr || ''); return reject(err); }
          resolve();
        });
        if (child) { child.qmCancelable = true; live.add(child); }
      });
    },
    async appWindow(name) {
      if (!name) return null;
      let st = 'unknown';
      try { st = check(BUNDLE.systemEvents.id); } catch { st = 'unknown'; }
      if (st !== 'granted') return null;
      try { return scripts.parseBounds(await _run(scripts.APP_WINDOW, [name], { app: BUNDLE.systemEvents, shortMs: 3000 })); }
      catch { return null; }
    },
    newTextEditDocument(text) {
      return _run(scripts.TEXTEDIT_NEW, [text], { app: BUNDLE.textEdit, shortMs: 15000 });
    },
    newNote(html) {
      return _run(scripts.NOTES_NEW, [html], { app: BUNDLE.notes, shortMs: 15000 });
    },

    inputAllowed: _inputAllowed,
    click(x, y, { button = 'left', count = 1 } = {}) {
      return _input(['click', Math.round(x), Math.round(y), button === 'right' ? 'right' : 'left', Math.max(1, Math.min(3, count | 0))]);
    },
    moveCursor(x, y) { return _input(['move', Math.round(x), Math.round(y)]); },
    scroll(x, y, lines) { return _input(['scroll', Math.round(x), Math.round(y), Math.max(-30, Math.min(30, Math.round(lines)))]); },
    key(combo) {
      const k = require('./keys').parseKeys(combo);
      if (!k) return Promise.reject(new Error(`Unknown key: ${combo}`));
      return _input(['key', k.code, k.flags]);
    },
    cancel() {
      cancelled = true;
      for (const child of live) {
        if (!child.qmCancelable) continue;
        try { child.kill(); } catch {}
        live.delete(child);
      }
    },
  };
}

module.exports = { createMacHands, BUNDLE, CONSENT_WAIT_MS };
