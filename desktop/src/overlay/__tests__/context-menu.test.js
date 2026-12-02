import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const cm = createRequire(import.meta.url)(path.join(D, 'lib/contextMenu.js'));
const { buildContextMenuTemplate: build, MENU_IDS: M } = cm;

const WM    = read('lib/windowManager.js');
const DOT   = read('ipc/magicDot.js');
const DICT  = read('ipc/dictionary.js');
const MAIN  = read('main.js');
const STRIP = read('src/strip/ipc-handlers.js');


const ALL_ON  = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true };
const PRESETS = [{ id: 'polish', name: 'Polish' }, { id: 'improve', name: 'Improve' }];

const ids    = (items) => items.filter((i) => i.id).map((i) => i.id);
const byId   = (items, id) => items.find((i) => i.id === id);
const labels = (items) => items.filter((i) => i.label).map((i) => i.label);

describe('what the menu contains', () => {
  it('shows NOTHING for a right-click on plain chrome — no selection, not editable', () => {
    expect(build({ selectionText: '', isEditable: false, editFlags: ALL_ON, presets: PRESETS })).toEqual([]);
    expect(build({ selectionText: '   \n ', isEditable: false, presets: PRESETS })).toEqual([]);
    expect(build()).toEqual([]);
  });

  it('editable, nothing selected: the four edit items and no QuickMind actions', () => {
    const t = build({ selectionText: '', isEditable: true, editFlags: ALL_ON, presets: PRESETS });
    expect(ids(t)).toEqual([M.CUT, M.COPY, M.PASTE, M.SELECT_ALL]);
    expect(t.some((i) => i.type === 'separator'), 'no dangling separator').toBe(false);
  });

  it('editable with a selection: edit items, then the QuickMind actions', () => {
    const t = build({ selectionText: 'hello world', isEditable: true, editFlags: ALL_ON, presets: PRESETS });
    expect(ids(t)).toEqual([M.CUT, M.COPY, M.PASTE, M.SELECT_ALL, M.PRESET, M.PRESET, M.ADD_TO_DICTIONARY, M.ASK]);
    expect(t[4].type).toBe('separator');
  });

  it('read-only with a selection: Copy only, then the QuickMind actions', () => {
    const t = build({ selectionText: 'a highlighted answer', isEditable: false, editFlags: { canCopy: true }, presets: PRESETS });
    expect(ids(t)).toEqual([M.COPY, M.PRESET, M.PRESET, M.ADD_TO_DICTIONARY, M.ASK]);
    expect(labels(t)).not.toContain('Cut');
    expect(labels(t)).not.toContain('Paste');
  });

  describe('each edit flag disables exactly its item', () => {
    const cases = [
      ['canCut', M.CUT], ['canCopy', M.COPY], ['canPaste', M.PASTE], ['canSelectAll', M.SELECT_ALL],
    ];
    for (const [flag, id] of cases) {
      it(`${flag}=false → ${id} disabled, the other three enabled`, () => {
        const t = build({ selectionText: 'x', isEditable: true, editFlags: { ...ALL_ON, [flag]: false } });
        for (const other of [M.CUT, M.COPY, M.PASTE, M.SELECT_ALL]) {
          expect(byId(t, other).enabled, other).toBe(other !== id);
        }
      });
    }

    it('a missing flag means enabled — a wrongly disabled item is a feature nobody can reach', () => {
      const t = build({ selectionText: 'x', isEditable: true, editFlags: {} });
      for (const id of [M.CUT, M.COPY, M.PASTE, M.SELECT_ALL]) expect(byId(t, id).enabled).toBe(true);
    });
  });

  describe('QuickDot presets', () => {
    it('one row per preset, named by the preset, carrying its id for the wiring', () => {
      const t = build({ selectionText: 'x', isEditable: false, presets: PRESETS });
      const rows = t.filter((i) => i.id === M.PRESET);
      expect(rows.map((r) => r.label)).toEqual(['Polish', 'Improve']);
      expect(rows.map((r) => r.presetId)).toEqual(['polish', 'improve']);
    });

    it('with NO presets the group is omitted — no empty submenu, no doubled separator', () => {
      const t = build({ selectionText: 'x', isEditable: false, presets: [] });
      expect(ids(t)).toEqual([M.COPY, M.ADD_TO_DICTIONARY, M.ASK]);
      expect(t.some((i) => i.submenu)).toBe(false);
      const seps = t.map((i, n) => (i.type === 'separator' ? n : -1)).filter((n) => n >= 0);
      expect(seps).toEqual([1]);
      expect(ids(build({ selectionText: 'x', isEditable: false }))).toEqual([M.COPY, M.ADD_TO_DICTIONARY, M.ASK]);
      expect(ids(build({ selectionText: 'x', isEditable: false, presets: [null, {}, { id: 'p', name: '  ' }] })))
        .toEqual([M.COPY, M.ADD_TO_DICTIONARY, M.ASK]);
    });

    it('a long list folds into one QuickDot submenu instead of a wall of rows', () => {
      const many = Array.from({ length: cm.PRESET_FLAT_MAX + 1 }, (_, n) => ({ id: `p${n}`, name: `Preset ${n}` }));
      const t = build({ selectionText: 'x', isEditable: false, presets: many });
      const sub = t.find((i) => i.submenu);
      expect(sub, 'a submenu').toBeTruthy();
      expect(sub.label).toBe('QuickDot');
      expect(sub.submenu.map((r) => r.presetId)).toEqual(many.map((p) => p.id));
      expect(t.filter((i) => i.id === M.PRESET), 'no flat preset rows beside it').toEqual([]);
      const flat = build({ selectionText: 'x', isEditable: false, presets: many.slice(0, cm.PRESET_FLAT_MAX) });
      expect(flat.some((i) => i.submenu)).toBe(false);
      expect(flat.filter((i) => i.id === M.PRESET).length).toBe(cm.PRESET_FLAT_MAX);
    });
  });

  describe('Add to Dictionary is offered for a word, not a paragraph', () => {
    it('quotes the word in the label', () => {
      const t = build({ selectionText: '  Kubernetes ', isEditable: false });
      expect(byId(t, M.ADD_TO_DICTIONARY).label).toBe('Add “Kubernetes” to Dictionary');
    });

    it('accepts a short multi-word term and rejects sentences, newlines and length', () => {
      expect(cm.canAddToDictionary('Jira Cloud')).toBe(true);
      expect(cm.canAddToDictionary('one two three four')).toBe(true);
      expect(cm.canAddToDictionary('one two three four five')).toBe(false);
      expect(cm.canAddToDictionary('two\nlines')).toBe(false);
      expect(cm.canAddToDictionary('x'.repeat(cm.DICTIONARY_MAX_CHARS + 1))).toBe(false);
      expect(cm.canAddToDictionary('')).toBe(false);
      const t = build({ selectionText: 'This is a whole sentence that nobody would file as a word.', isEditable: false });
      expect(ids(t)).not.toContain(M.ADD_TO_DICTIONARY);
      expect(ids(t), 'Ask survives on its own').toContain(M.ASK);
    });

    it('clips a long term in the label so it cannot stretch the menu', () => {
      expect(cm.truncateForLabel('abcdefghijklmnopqrstuvwxyz0123456789', 10)).toBe('abcdefghi…');
      expect(cm.truncateForLabel('  spaced   out  ')).toBe('spaced out');
    });
  });

  it('Ask QuickMind is there whenever anything is selected, editable or not', () => {
    expect(byId(build({ selectionText: 'q', isEditable: true, editFlags: ALL_ON }), M.ASK).label).toBe('Ask QuickMind');
    expect(byId(build({ selectionText: 'q', isEditable: false }), M.ASK).label).toBe('Ask QuickMind');
  });

  it('never smuggles a click handler out of the pure function', () => {
    const t = build({ selectionText: 'x', isEditable: true, editFlags: ALL_ON, presets: PRESETS });
    const walk = (items) => items.forEach((i) => { expect(i.click).toBeUndefined(); expect(i.role).toBeUndefined(); if (i.submenu) walk(i.submenu); });
    walk(t);
  });
});

describe('one wiring, both windows', () => {
  it('attaches through ONE function from the overlay constructor AND the pill/strip constructor', () => {
    const calls = [...WM.matchAll(/^\s*attachContextMenu\((.+?)\);/gm)].map((m) => m[1]);
    expect(calls.sort()).toEqual([
      "state.mainWindow, store, 'overlay'",
      "win, store, 'strip'",
    ]);
    const overlayFn = WM.slice(WM.indexOf('function createOverlayWindow('), WM.indexOf('function createOverlayWindow(') + 40000);
    expect(overlayFn.indexOf("attachContextMenu(state.mainWindow, store, 'overlay')")).toBeGreaterThan(-1);
    const pillFn = WM.slice(WM.indexOf('function createPillWindow('), WM.indexOf('function createOverlayWindow('));
    expect(pillFn).toMatch(/attachContextMenu\(win, store, 'strip'\)/);
  });

  it('drives the menu from the main-process context-menu event, never a renderer DOM read', () => {
    expect(WM).toMatch(/webContents\.on\('context-menu', \(_e, params\)/);
    expect(WM).toMatch(/selectionText: params\.selectionText,\s*\n\s*isEditable: params\.isEditable,\s*\n\s*editFlags: params\.editFlags,/);
    for (const f of ['src/overlay', 'src/strip']) {
      expect(read(`${f}/main.js`)).not.toMatch(/contextmenu/i);
    }
  });

  it('pops nothing when the template is empty, and nothing at all on the collapsed pill', () => {
    const fn = cutBetween(WM, 'function _popContextMenu(', "const _uiScale = require('./uiScale');");
    expect(fn).toMatch(/if \(!template\.length\) return;/);
    expect(fn).toMatch(/if \(surface === 'strip' && state\.pillViewMode !== 'expanded'\) return;/);
    const gate = fn.indexOf("state.pillViewMode !== 'expanded'");
    const buildAt = fn.indexOf('buildContextMenuTemplate(');
    expect(gate, 'the pill gate runs before any template is built').toBeLessThan(buildAt);
  });

  it('exports attachContextMenu so the wiring can be reached, and requires the pure module', () => {
    expect(WM).toMatch(/const contextMenu = require\('\.\/contextMenu'\);/);
    expect(WM).toMatch(/module\.exports = \{\s*\n\s*attachContextMenu,/);
  });
});

describe('the strip is a special window — verified, restored', () => {
  const fn = cutBetween(WM, 'function _popContextMenu(', "const _uiScale = require('./uiScale');");

  it('checks isFocusable before popping, and only ever flips it for the strip', () => {
    expect(fn).toMatch(/if \(surface === 'strip'\) \{\s*\n\s*try \{\s*\n\s*if \(typeof win\.isFocusable === 'function' && !win\.isFocusable\(\)\) \{\s*\n\s*win\.setFocusable\(true\);/);
    expect(fn, 'setFocusable, never focus() — the app under the user keeps focus').not.toMatch(/win\.focus\(\)/);
  });

  it('restores on BOTH exits — the popup callback and menu-will-close — idempotently', () => {
    expect(fn).toMatch(/const onClosed = \(\) => \{ if \(restoreFocusable\) restoreFocusable\(\); \};/);
    expect(fn).toMatch(/menu\.once\('menu-will-close', onClosed\);/);
    expect(fn).toMatch(/menu\.popup\(\{ window: win, \.\.\.pos, callback: onClosed \}\);/);
    expect(fn).toMatch(/restoreFocusable = \(\) => \{\s*\n\s*restoreFocusable = null;/);
    expect(fn).toMatch(/if \(!win\.isDestroyed\(\) && state\.pillViewMode !== 'expanded'\) win\.setFocusable\(false\);/);
  });

  it('leaves click-through alone', () => {
    expect(fn).not.toMatch(/setIgnoreMouseEvents/);
  });

  it('edits go to the right-clicked window\'s webContents, not to whatever is focused', () => {
    expect(fn).toMatch(/case M\.CUT:\s+return wc\.cut\(\);/);
    expect(fn).toMatch(/case M\.COPY:\s+return wc\.copy\(\);/);
    expect(fn).toMatch(/case M\.PASTE:\s+return wc\.paste\(\);/);
    expect(fn).toMatch(/case M\.SELECT_ALL:\s+return wc\.selectAll\(\);/);
    expect(fn, 'no roles — they resolve against the focused webContents').not.toMatch(/role:/);
    expect(fn).toMatch(/out\.registerAccelerator = false;/);
  });
});

describe('the actions reuse what exists', () => {
  it('presets run through the dot\'s ONE auto-run path — shared with the hotkey', () => {
    expect((DOT.match(/webContents\.send\('magic-dot:auto-run'/g) || []).length).toBe(1);
    expect(DOT).toMatch(/function _showDotAndAutoRun\(prompt, text, via\)/);
    expect(DOT).toMatch(/_showDotAndAutoRun\(currentPrompt, text, `Hotkey \$\{sc\}`\);/);
    expect(DOT).toMatch(/return _showDotAndAutoRun\(prompt, t, 'Context menu'\);/);
    const run = cutBetween(DOT, 'state.runQuickDotPreset = ', "const { app } = require('electron');");
    expect(run).toMatch(/_pendingSelectionRead = false;/);
    expect(run).toMatch(/_isEditable = !!editable;/);
    expect(run).toMatch(/_editablePromise = Promise\.resolve\(_isEditable\);/);
    expect(run).toMatch(/_targetHwnd = targetHwnd \|\| null;/);
    expect(DOT).toMatch(/state\.listQuickDotPresets = \(\) => store\.get\('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS\);/);
    expect(WM).not.toMatch(/DEFAULT_QUICKDOT_PROMPTS/);
    expect(WM).not.toMatch(/store\.get\('quickDotPrompts'/);
    expect(WM).toMatch(/state\.runQuickDotPreset\(item\.presetId, \{\s*\n\s*text: selection, editable: !!params\.isEditable, anchor, targetHwnd: hwnd,/);
  });

  it('Add to Dictionary is the settings page\'s add, as a function', () => {
    expect(DICT).toMatch(/async function addEntry\(word(?:, soundsLike)?\)/);
    expect(DICT).toMatch(/ipcMain\.handle\('dictionary:add', \(_, \{ word(?:, soundsLike)? \}\) => addEntry\(word(?:, soundsLike)?\)\);/);
    expect(DICT).toMatch(/return \{ addEntry, deleteEntry, noteAdded, noteServerAdded \};/);
    expect(MAIN).toMatch(/state\.addDictionaryEntry = _dictionaryOps\.addEntry;/);
    expect(WM).toMatch(/state\.addDictionaryEntry\(word\)/);
    const fn = WM.slice(WM.indexOf('case M.ADD_TO_DICTIONARY'), WM.indexOf('case M.ASK'));
    expect(fn).toMatch(/webContents\.send\('dictionary-changed'\)/);
  });

  it('Ask QuickMind rides the existing pending-message delivery, with a run flag the strip honours', () => {
    expect(WM).toMatch(/state\._pendingStripUserMessage = \{ transcript: selection\.trim\(\), run: true \};\s*\n\s*return expandStrip\(store, \{ mode: 'command' \}\);/);
    const deliver = cutBetween(WM, 'function _deliverPendingStripUserMessage(', 'function expandStrip(store,');
    expect(deliver).toMatch(/typeof _raw === 'string' \? \{ transcript: _raw \} : \{ \.\.\._raw \}/);
    expect(deliver).toMatch(/webContents\.send\('strip-user-message', payload\)/);
    expect(read('ipc/pill.js')).toMatch(/state\._pendingStripUserMessage = transcript;/);
    expect(STRIP).toMatch(/onUserMessage\(\(\{ transcript, run \}\) =>/);
    expect(STRIP).toMatch(/if \(run\) \{ runCommand\(transcript\); return; \}/);
    expect(STRIP).toMatch(/import \{[^}]*\brunCommand\b[^}]*\} from '\.\/run-command\.js';/);
    const h = cutBetween(STRIP, 'onUserMessage(({ transcript, run })', "let stripMode = 'command';");
    expect(h.indexOf('if (run)')).toBeLessThan(h.indexOf('beginStreamingBubble('));
  });
});
