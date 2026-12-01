import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * A COMPANY'S APP HAS NO MEETINGS AND NO MAGICDOT (2026-11-08, the owner):
 * "company apps only will have the quickdot and meetings removed. including the
 * whisper.cpp models from the package and libraries … keep notes and
 * transforms. for transforms, just remove the quickdot options. keep the
 * custom transforms."
 *
 * One list (lib/companyFeatures.js) drives all of it. In a company's app:
 *   - main never loads the recorder: ipc/meetingOff.js answers the pages with
 *     "no meetings", and removes what earlier builds' meetings left on disk;
 *   - the dot never starts (no selection watch, window, preset hotkeys or
 *     right-click presets), while the prompt list Notes' transforms are made
 *     of stays;
 *   - every way into either is marked data-qm-feature and hidden by
 *     brand-preload.js, and what pages say leaves both out;
 *   - the package has no meeting engine (company-build.test.js).
 * QuickMind's own app is exactly as before.
 */
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const CF = require_(path.join(D, 'lib', 'companyFeatures.js'));

afterEach(() => { CF._setEnterpriseForTests(null); });

describe('lib/companyFeatures.js: one list', () => {
  it('QuickMind\'s own app has every feature; a company\'s has neither meetings nor MagicDot', () => {
    CF._setEnterpriseForTests(() => false);
    expect(CF.has('meetings')).toBe(true);
    expect(CF.has('quickDot')).toBe(true);
    expect(CF.off()).toEqual([]);
    CF._setEnterpriseForTests(() => true);
    expect(CF.has('meetings')).toBe(false);
    expect(CF.has('quickDot')).toBe(false);
    expect(CF.off()).toEqual(['meetings', 'quickDot']);
    expect(CF.offIn(true)).toEqual(['meetings', 'quickDot']);
    expect(CF.offIn(false)).toEqual([]);
  });

  it('a feature it does not know is a mistake, not a quiet yes', () => {
    expect(() => CF.has('meeting')).toThrow(/no feature named meeting/);
  });

  it('a company\'s app gets the meetings module that records nothing', () => {
    CF._setEnterpriseForTests(() => true);
    expect(CF.meetingsIpc()).toBe(require_(path.join(D, 'ipc', 'meetingOff.js')));
  });

  it('the brand carries the list to every page, only in a company\'s app', () => {
    const B = require_(path.join(D, 'lib', 'brand.js'));
    B._reset({ edition: { enterprise: true, company: { id: 'x', name: 'Acme', logoFile: null, iconFile: null } } });
    expect(B.get().off).toEqual(['meetings', 'quickDot']);
    B._reset({});
    expect(B.get().off).toBeUndefined();
  });
});

describe('ipc/meetingOff.js: "no meetings", never "No handler registered"', () => {
  const OFF = require_(path.join(D, 'ipc', 'meetingOff.js'));
  const REAL = read('ipc/meeting.js');
  const invoked = new Set();
  for (const f of ['preload.js', 'preload-strip.js', 'preload-context-picker.js']) {
    for (const m of read(f).matchAll(/ipcRenderer\.(?:invoke|sendSync)\(\s*'((?:meeting|voice-profiles):[a-z0-9:-]+)'/g)) invoked.add(m[1]);
  }
  const handledByRecorder = new Set([...REAL.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]));

  it('answers every channel a page asks the recorder', () => {
    expect(invoked.size).toBeGreaterThan(15);
    for (const ch of invoked) {
      if (!handledByRecorder.has(ch)) continue;   // nobody answers it in QuickMind's app either
      expect(Object.keys(OFF.ANSWERS), ch).toContain(ch);
    }
    for (const ch of handledByRecorder) expect(Object.keys(OFF.ANSWERS), ch).toContain(ch);
  });

  it('answers as an app with no meetings', async () => {
    const A = OFF.ANSWERS;
    expect(await A['meeting:get-list']()).toEqual({ meetings: [] });
    expect(await A['meeting:get-count']()).toBe(0);
    expect(await A['meeting:is-recording']()).toBe(false);
    expect(await A['meeting:check-support']()).toMatchObject({ supported: false });
    expect(await A['meeting:start']()).toMatchObject({ success: false, code: 'meetings_off' });
    expect(await A['meeting:live-state']()).toMatchObject({ recording: false, processing: false });
    expect(await A['voice-profiles:list']()).toEqual({ ok: true, people: [], persistent: false });
  });

  it('exports what the recorder exports, so every caller works with either', () => {
    const names = REAL.match(/module\.exports = \{ ([^}]+) \};/)[1].split(',').map((s) => s.trim());
    for (const n of names) expect(typeof OFF[n], n).toBe('function');
    expect(OFF.meetingBusy()).toBe(false);
    expect(OFF.voiceProfiles()).toBe(null);
    expect(OFF.recordingInfo()).toMatchObject({ recording: false });
  });

  it('every caller in main goes through companyFeatures, never to the recorder directly', () => {
    expect(read('main.js')).toContain("const ipcMeeting          = require('./lib/companyFeatures').meetingsIpc();");
    expect(read('main.js')).not.toMatch(/require\(['"]\.\/ipc\/meeting['"]\)/);
    for (const f of ['ipc/updater.js', 'ipc/conversations.js', 'ipc/auth.js']) {
      expect(read(f), f).toContain("require('../lib/companyFeatures').meetingsIpc()");
      expect(read(f), f).not.toMatch(/require\('\.\/meeting'\)/);
    }
    expect(read('lib/trayController.js')).toContain("require('./companyFeatures').meetingsIpc()");
  });

  describe('what earlier builds\' meetings left in the app\'s data folder', () => {
    let dir;
    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'qm-meetings-'));
      mkdirSync(path.join(dir, 'whisper-models'));
      writeFileSync(path.join(dir, 'whisper-models', 'ggml-base.en.bin'), 'model');
      writeFileSync(path.join(dir, 'voice-profiles.bin'), 'prints');
      mkdirSync(path.join(dir, 'meeting-diagnostics', 'b1'), { recursive: true });
      mkdirSync(path.join(dir, 'pending-meetings'));
      writeFileSync(path.join(dir, 'pending-meetings', 'm1.json'), '{}');
      writeFileSync(path.join(dir, 'settings.json'), '{}');
    });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('the models, the voiceprints and the diagnostics go; an unsaved meeting and everything else stay', () => {
      const said = [];
      expect(OFF.forgetLeftovers(dir, { log: (m) => said.push(m) })).toEqual(['whisper-models', 'voice-profiles.bin', 'meeting-diagnostics']);
      for (const gone of ['whisper-models', 'voice-profiles.bin', 'meeting-diagnostics']) expect(existsSync(path.join(dir, gone)), gone).toBe(false);
      expect(existsSync(path.join(dir, 'pending-meetings', 'm1.json'))).toBe(true);
      expect(existsSync(path.join(dir, 'settings.json'))).toBe(true);
      expect(said.join('\n')).toMatch(/removed what they left on this computer \(whisper-models, voice-profiles\.bin, meeting-diagnostics\)/);
      expect(said.join('\n')).toMatch(/1 meeting\(s\) whose notes were never saved stay/);
      // a second start finds nothing to do
      expect(OFF.forgetLeftovers(dir, { log: () => {} })).toEqual([]);
    });

    it('register answers every channel, and clears the leftovers off the startup path', async () => {
      const handled = {};
      OFF.register({ ipcMain: { handle: (ch, fn) => { handled[ch] = fn; } }, userDataDir: dir, leftoversAfterMs: 5 });
      expect(Object.keys(handled).sort()).toEqual(Object.keys(OFF.ANSWERS).sort());
      expect(existsSync(path.join(dir, 'voice-profiles.bin'))).toBe(true);   // not yet: off the startup path
      await new Promise((r) => setTimeout(r, 40));
      expect(existsSync(path.join(dir, 'voice-profiles.bin'))).toBe(false);
    });
  });
});

describe('ipc/magicDot.js: a company\'s app keeps the prompt list and has no dot', () => {
  let origLoad, handlers, required, state;
  const MD = path.join(D, 'ipc', 'magicDot.js');
  // Anything Electron: a function that answers every property with itself.
  const chameleon = () => {
    const f = function () { return p; };
    const p = new Proxy(f, { get: (t, k) => (k === 'then' ? undefined : (k in t ? t[k] : p)), apply: () => p });
    return p;
  };

  beforeEach(() => {
    handlers = {}; required = [];
    const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; }, on: (ch, fn) => { handlers[ch] = fn; } };
    const fake = new Proxy({ ipcMain, app: { whenReady: () => new Promise(() => {}), getPath: () => os.tmpdir(), on: () => {} } }, {
      get: (t, k) => (k in t ? t[k] : chameleon()),
    });
    const hook = { on: () => { required.push('uiohook.on'); }, off: () => {} };
    origLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') return fake;
      if (request === 'uiohook-napi') { required.push('uiohook-napi'); return { uIOhook: hook, UiohookKey: {} }; }
      return origLoad.call(this, request, ...rest);
    };
    delete require_.cache[MD];
    state = require_(path.join(D, 'lib', 'appState.js'));
    delete state.listQuickDotPresets; delete state.runQuickDotPreset; delete state.registerQuickDotShortcuts;
  });
  afterEach(() => { Module._load = origLoad; delete require_.cache[MD]; });

  const store = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) }; };
  const deps = (s) => ({
    store: s, streamAICommand: () => {}, streamQuickDot: () => {},
    getQuickDotPromptsAPI: async () => [{ id: 'p1', name: 'Action items', prompt: 'Turn it into steps', kind: 'replace' }],
    saveQuickDotPromptAPI: async (p) => p, deleteQuickDotPromptAPI: async () => ({}), resetQuickDotPromptsAPI: async () => [],
  });

  it('in a company\'s app: the prompt list\'s five calls, and nothing of the dot', async () => {
    CF._setEnterpriseForTests(() => true);
    const s = store();
    require_(MD).register(deps(s));
    expect(Object.keys(handlers).sort()).toEqual(['quickdot:delete-prompt', 'quickdot:get-prompts', 'quickdot:reset-prompts', 'quickdot:save-prompt', 'quickdot:save-prompt-checked']);
    expect(required).toEqual([]);   // no selection watch: uiohook is never even loaded
    expect(state.listQuickDotPresets).toBeUndefined();   // so the right-click menu offers none
    expect(state.runQuickDotPreset).toBeUndefined();
    expect(state.registerQuickDotShortcuts).toBeUndefined();   // no preset hotkeys taken from other apps
    // ...and the list works: Notes' transforms are made of it
    expect(await handlers['quickdot:get-prompts']()).toEqual([{ id: 'p1', name: 'Action items', prompt: 'Turn it into steps', kind: 'replace' }]);
    expect(s.get('quickDotPrompts')).toHaveLength(1);
  });

  it('in QuickMind\'s own app: the list and the dot, as before', () => {
    CF._setEnterpriseForTests(() => false);
    require_(MD).register(deps(store()));
    for (const ch of ['quickdot:get-prompts', 'quickdot:save-prompt-checked', 'quickdot:get-prompts-filtered', 'quickdot:run-prompt', 'magic-dot:command']) {
      expect(Object.keys(handlers), ch).toContain(ch);
    }
    expect(required).toContain('uiohook-napi');
    expect(required).toContain('uiohook.on');
    expect(typeof state.listQuickDotPresets).toBe('function');
    expect(typeof state.registerQuickDotShortcuts).toBe('function');
  });
});

describe('the pages: every way in is marked, and brand-preload.js hides it', () => {
  it('brand-preload.js has one rule per feature the brand leaves out, and none in QuickMind\'s app', () => {
    const SRC = read('brand-preload.js');
    const boot = (brand) => {
      document.documentElement.innerHTML = '<head></head><body></body>';
      const fake = { ipcRenderer: { sendSync: () => brand, on: () => {} }, contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } } };
      // eslint-disable-next-line no-new-func
      new Function('require', SRC)((m) => (m === 'electron' ? fake : null));
      const st = document.querySelector('style[data-qm-brand="style"]');
      return st ? st.textContent : '';
    };
    const css = boot({ enterprise: true, name: 'Acme', off: ['meetings', 'quickDot'] });
    expect(css).toContain('[data-qm-feature~="meetings"],[data-qm-feature~="quickDot"]{display:none !important;}');
    expect(css).toContain('.home-stats{grid-template-columns:repeat(3,1fr) !important;}');
    expect(boot({ enterprise: false, name: 'QuickMind' })).toBe('');
  });

  it('the main window: the Meetings and QuickDot pages, the Home card, the switch, voice profiles', () => {
    const html = read('overlay.html');
    expect(html).toContain('<button class="nav-btn" data-view="meetingsView" data-qm-feature="meetings">');
    expect(html).toContain('<button class="nav-btn" data-view="quickDotView" data-qm-feature="quickDot">');
    expect(html).toMatch(/<div class="home-stat-card" data-qm-feature="meetings">\s*<div class="home-stat-label">MEETINGS CAPTURED<\/div>/);
    expect(html).toMatch(/<div class="qm-row" data-qm-feature="quickDot">\s*<div class="qm-row__main">\s*<div class="qm-row__label">Quick Dot<\/div>/);
    expect(html).toMatch(/<div class="qm-row qm-row--top" data-qm-feature="meetings">\s*<div class="qm-row__main">\s*<div class="qm-row__label">Voice profiles<\/div>/);
    expect(html).toContain('recapping yesterday\'s <span data-qm-feature="meetings">meetings, action items and </span>activity.');
    // a page that still asks for either lands on Home
    expect(read('src/overlay/views.js')).toContain("if (viewOff(id)) id = 'homeView';");
  });

  it('the strip: its record button and meeting pill, its notes view, its QuickDot switch', () => {
    const html = read('mini-strip.html');
    for (const s of ['<div class="meeting-pill-wrap" data-qm-feature="meetings">', 'id="meetingNotesView" data-qm-feature="meetings"', 'id="meetingPill" data-qm-feature="meetings"', 'id="meetingConfirmOverlay" data-qm-feature="meetings"']) expect(html).toContain(s);
    expect(html).toMatch(/<div class="setting-row" data-qm-feature="quickDot">\s*<div class="setting-row-label">\s*<span>QuickDot<\/span>/);
  });

  it('the three + menus: Meeting Notes', () => {
    for (const f of ['src/strip/app-context.js', 'context-picker.js']) expect(read(f), f).toMatch(/(meetingBtn|meetBtn)\.dataset\.qmFeature = 'meetings';/);
    expect(read('src/overlay/context-picker.js')).toContain("meetingBtn.dataset.qmFeature = 'meetings';");
  });
});

describe('src/shared/company-features.js: what a page decides in code', () => {
  it('reads the brand\'s list, and QuickMind\'s app has everything', async () => {
    const M = await import('../../shared/company-features.js');
    delete window.qmBrand;
    expect(M.featureOff('meetings')).toBe(false);
    expect(M.viewOff('meetingsView')).toBe(false);
    window.qmBrand = { get: () => ({ enterprise: true, name: 'Acme', off: ['meetings', 'quickDot'] }) };
    expect(M.featureOff('meetings')).toBe(true);
    expect(M.featureOff('quickDot')).toBe(true);
    expect(M.viewOff('meetingsView')).toBe(true);
    expect(M.viewOff('quickDotView')).toBe(true);
    expect(M.viewOff('notesView')).toBe(false);
    delete window.qmBrand;
  });
});

describe('Help: no guide, note or shortcut for what is not there', () => {
  it('drops the Meeting notes and QuickDot guides and their release notes, and words the rest without them', async () => {
    const H = await import('../help-content.js');
    expect(H.docsFor([])).toBe(H.DOCS);
    expect(H.changelogFor([])).toBe(H.CHANGELOG);
    const docs = H.docsFor(['meetings', 'quickDot']);
    expect(docs.map((d) => d.id)).not.toEqual(expect.arrayContaining(['meetings']));
    expect(docs.map((d) => d.id)).not.toContain('quickdot');
    for (const id of ['start', 'command', 'memory', 'privacy', 'notes', 'dictation']) {
      const d = docs.find((x) => x.id === id);
      expect(JSON.stringify({ ...d, without: undefined }), id).not.toMatch(/meeting|quick\s?dot/i);
    }
    expect(docs.find((d) => d.id === 'start').steps).toHaveLength(2);
    expect(H.changelogFor(['meetings']).map((r) => r.title)).not.toEqual(expect.arrayContaining(['Meetings you can see from anywhere', 'Who said what, measured']));
  });

  it('the shortcuts sheet lists no QuickDot hotkeys and offers no "Turn on Quick Dot" there', () => {
    const src = read('src/overlay/help-resources.js');
    expect(src).toContain("const dotHere = !featureOff('quickDot');");
    expect(src).toContain('const dots = dotHere ? prompts.filter((p) => p && p.shortcut) : [];');
    expect(src).toContain("(s.magicDotEnabled || !dotHere ? '' :");
  });
});

describe('Notes\' transforms: the custom ones stay, every QuickDot word is marked', () => {
  it('the menu, empty or not, says nothing of QuickDot once the marked parts are hidden', async () => {
    const T = await import('../note-transforms.js');
    for (const mine of [[], [{ id: 'p1', name: 'Action items', prompt: 'Steps', kind: 'replace' }]]) {
      const host = document.createElement('div');
      host.innerHTML = T.transformsMenuHtml({ mine });
      expect(host.textContent).toMatch(/QuickDot/);   // QuickMind's own app: as before
      host.querySelectorAll('[data-qm-feature~="quickDot"]').forEach((e) => e.remove());
      expect(host.textContent).not.toMatch(/quick\s?dot/i);
      expect(host.querySelector('[data-new]')).not.toBe(null);   // New transform stays
      if (!mine.length) expect(host.querySelector('.xf-empty').textContent).toBe('Make your own.');
      else expect(host.querySelector('[data-mine="p1"]')).not.toBe(null);
    }
  });

  it('the dialog\'s "in QuickDot too" row is marked, and the save and delete words leave QuickDot out there', () => {
    expect(read('src/overlay/note-transforms.js')).toContain('<div class="nt-xf-shared" data-qm-feature="quickDot">');
    const notes = read('src/overlay/notes.js');
    expect(notes).toContain("body: inQuickDot ? 'It goes from Notes and from QuickDot.' : 'It goes from Notes.',");
    expect(notes).toContain("inQuickDot ? 'It’s in QuickDot too.' : undefined");
  });
});

describe('the menu bar and Dock menus', () => {
  const T = require_(path.join(D, 'lib', 'trayMenu.js'));
  const now = new Date('2026-11-08T10:00:00');
  const snap = {
    now, platform: 'darwin', signedIn: true, tasks: [],
    calendar: { connected: true, meetings: [{ id: 'a', title: 'Standup', start: new Date(now.getTime() + 5 * 60000).toISOString(), joinUrl: 'https://zoom.us/j/1' }] },
    pastNotes: [{ id: 1, title: 'Sync', started_at: now }],
  };
  const labels = (t) => JSON.stringify(t.map((i) => [i.label, i.submenu && i.submenu.map((x) => x.label)]));

  it('a company\'s: no meeting item, no calendar, no countdown', () => {
    const off = { ...snap, meetings: false };
    expect(labels(T.buildTrayTemplate(off, {}))).not.toMatch(/meeting|Standup|Past notes|calendar/i);
    expect(labels(T.buildDockTemplate(off, {}))).not.toMatch(/meeting|Standup|Join/i);
    expect(T.menuBarTitle(off, now)).toBe('');
    expect(T.menuBarTitle({ ...off, recording: { startedAt: now.getTime() } }, now)).toBe('');
    expect(labels(T.buildTrayTemplate(off, {}))).toMatch(/Ask .*Tasks/);
  });

  it('QuickMind\'s: as before', () => {
    expect(labels(T.buildTrayTemplate(snap, {}))).toMatch(/Take meeting notes/);
    expect(labels(T.buildDockTemplate(snap, {}))).toMatch(/Meeting notes/);
    expect(T.menuBarTitle(snap, now)).toBe('Standup in 5m');
  });

  it('the controller asks for no calendar or meeting notes in a company\'s app', () => {
    const src = read('lib/trayController.js');
    expect(src).toContain("if (meetings && (what === 'all' || what === 'calendar')) jobs.push(_refreshCalendar(api));");
    expect(src).toContain("if (meetings && (what === 'all' || what === 'notes')) jobs.push(_refreshNotes(api));");
  });
});
