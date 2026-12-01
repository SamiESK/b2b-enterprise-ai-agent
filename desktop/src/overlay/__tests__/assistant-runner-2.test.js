// @vitest-environment node
/**
 * QuickMind Assistant, slice 2 (ADR 0025): type into an app, edit the document
 * in front, and look and click — each run executed for real against fakes of
 * the overlay, the hands and the server's step endpoint.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);
const { runAction, noteHtml, riskyKey, agentFailure } = require(path.join(DESKTOP, 'lib', 'assistant', 'runner.js'));
const { parseKeys } = require(path.join(DESKTOP, 'lib', 'assistant', 'keys.js'));
const { editsDiff } = require(path.join(DESKTOP, 'lib', 'assistant', 'runner.js'));

// ── fakes ───────────────────────────────────────────────────────────────────
function fakeUi(answers = {}) {
  const log = [];
  const asks = [...(answers.asks || [])];
  const confirms = [...(answers.confirms || [])];
  return {
    log,
    begin: () => log.push(['begin']),
    status: (s) => log.push(['status', s.label]),
    point: (rect, o) => log.push(['point', rect, o && o.label, !!(o && o.fast)]),
    press: () => log.push(['press']),
    acting: (on) => log.push(['acting', on]),
    ask: async (q) => { log.push(['ask', q.question, q.choices.map((c) => c.text)]); return asks.shift() || { stopped: true }; },
    confirm: async (c) => { log.push(['confirm', c.title, c.diff || null, c.preview, c.warning || '']); return confirms.shift() || { yes: true }; },
    finish: (r) => log.push(['finish', r.status, r.message]),
    of: (kind) => log.filter((e) => e[0] === kind),
  };
}
function fakeMac(over = {}) {
  const did = [];
  const m = {
    did,
    frontApp: async () => 'Safari',
    openApp: async (n) => { did.push(['open', n]); },
    appWindow: async () => ({ x: 100, y: 50, w: 1000, h: 700 }),
    focusedWindow: () => ({ x: 100, y: 50, w: 1000, h: 700 }),
    newTextEditDocument: async (t) => { did.push(['textedit', t]); },
    newNote: async (h) => { did.push(['note', h]); },
    inputAllowed: () => true,
    screenAllowed: () => true,
    focusIsEditable: () => true,
    elementAt: () => null,
    click: async (x, y, o) => { did.push(['click', Math.round(x), Math.round(y), o]); },
    key: async (k) => { did.push(['key', k]); },
    scroll: async (x, y, dy) => { did.push(['scroll', Math.round(x), Math.round(y), dy]); },
    moveCursor: async (x, y) => { did.push(['move', x, y]); },
    typeText: async (t, o) => { did.push(['type', t, (o && o.html) || null]); },
    cursor: () => ({ x: 5, y: 5 }),
    displayAt: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    capture: async (rect) => ({ data: 'eA==', mimeType: 'image/jpeg', width: 500, height: 350, rect }),
    readDocument: async () => ({ title: 'Safari — ReelHunter — Phase 1', text: 'Bugs\n☐ Fix login\n☐ Add export' }),
    ...over,
  };
  return m;
}
const deps = (ui, mac, extra) => ({ ui, mac, signal: { aborted: false, reason: null }, platform: 'darwin', ...(extra || {}) });

describe('keys', () => {
  it('names to key codes and modifier flags; anything else is refused', () => {
    expect(parseKeys('cmd+a')).toEqual({ code: 0, flags: 0x100000 });
    expect(parseKeys('cmd+shift+h')).toEqual({ code: 4, flags: 0x100000 | 0x20000 });
    expect(parseKeys('return')).toEqual({ code: 36, flags: 0 });
    expect(parseKeys('cmd+$(rm -rf)')).toBeNull();
    expect(parseKeys('hyper+a')).toBeNull();
    expect(parseKeys('')).toBeNull();
  });

  it('Return can send in a chat or a browser, so it waits for a yes there; in a document it is a new line', () => {
    expect(riskyKey('return', 'Safari')).toBe(true);
    expect(riskyKey('cmd+enter', 'Mail')).toBe(true);
    expect(riskyKey('return', 'TextEdit')).toBe(false);
    expect(riskyKey('cmd+delete', 'Finder')).toBe(true);
    expect(riskyKey('cmd+q', 'Pages')).toBe(true);
    expect(riskyKey('cmd+a', 'Safari')).toBe(false);
  });
});

describe('type into an app (app_type)', () => {
  it('"open TextEdit and type test": a new TextEdit document, exactly', async () => {
    const ui = fakeUi();
    const mac = fakeMac();
    const r = await runAction('app_type', { app: 'TextEdit', new_document: 'true', text: 'test' }, deps(ui, mac));
    expect(r).toEqual({ status: 'done', message: 'Typed it into a new TextEdit document.' });
    expect(mac.did).toEqual([['textedit', 'test']]);
  });

  it('a new note, its text escaped into the body', async () => {
    const mac = fakeMac();
    const r = await runAction('app_type', { app: 'Notes', new_document: true, text: 'Milk & <eggs>\n\nBread' }, deps(fakeUi(), mac));
    expect(r.status).toBe('done');
    expect(mac.did[0]).toEqual(['note', '<div>Milk &amp; &lt;eggs&gt;</div><div><br></div><div>Bread</div>']);
    expect(noteHtml('a')).toBe('<div>a</div>');
  });

  it('where the cursor is: the app in front, pointed at, then the text', async () => {
    const ui = fakeUi();
    const mac = fakeMac();
    const r = await runAction('app_type', { text: 'hello' }, deps(ui, mac));
    expect(r).toEqual({ status: 'done', message: 'Typed it into Safari.' });
    expect(mac.did).toEqual([['open', 'Safari'], ['type', 'hello', null]]);
    expect(ui.of('point')[0][2]).toBe('Typing into Safari');
  });

  it('a new document in any other app is Cmd+N first', async () => {
    const mac = fakeMac();
    await runAction('app_type', { app: 'Pages', new_document: 'true', text: 'x' }, deps(fakeUi(), mac));
    expect(mac.did).toEqual([['open', 'Pages'], ['key', 'cmd+n'], ['type', 'x', null]]);
  });

  it('never types blind, and never into a password manager or Terminal', async () => {
    const blind = fakeMac({ focusIsEditable: () => false });
    const r = await runAction('app_type', { app: 'Safari', text: 'x' }, deps(fakeUi(), blind));
    expect(r.status).toBe('failed');
    expect(blind.did.some((d) => d[0] === 'type')).toBe(false);
    for (const app of ['Terminal', '1Password', 'Keychain Access']) {
      const mac = fakeMac();
      expect((await runAction('app_type', { app, text: 'x' }, deps(fakeUi(), mac))).status, app).toBe('failed');
      expect(mac.did, app).toEqual([]);
    }
  });

  it('an app that is not on the Mac, and a missing grant, say so', async () => {
    const missing = fakeMac({ openApp: async () => { const e = new Error('open failed'); e.stderr = "Unable to find application named 'Foo'"; throw e; } });
    expect((await runAction('app_type', { app: 'Foo', text: 'x' }, deps(fakeUi(), missing))).message).toBe('QuickMind couldn\'t find an app called “Foo” on this Mac.');
    const noAx = fakeMac({ typeText: async () => { const e = new Error('no'); e.permission = 'accessibility'; throw e; } });
    expect((await runAction('app_type', { app: 'Safari', text: 'x' }, deps(fakeUi(), noAx))).permission).toBe('accessibility');
  });
});

describe('edit the document in front (document_edit): in place, never retyped', () => {
  // 2026-10-12: asked to update a Google Doc, it selected all, deleted it and
  // typed a simplified checklist in its place. A change is now made where it
  // is, with the app's own Find, and nothing else in the document is touched.
  //
  // A stand-in app: a document, a Find bar, where the keyboard is, and the
  // selection. It records anything that would have damaged the document.
  function docApp(text, { noFind = false, focus = 'doc', docRole = 'AXTextArea', title = 'Safari — ReelHunter — Phase 1', loseFind = false, noFindTimes = 0 } = {}) {
    const app = { doc: text, focus, find: '', sel: null, caret: null, html: [], harm: [], escapes: 0, title, noFindLeft: noFindTimes };
    const mac = fakeMac({
      readDocument: async () => ({ title: app.title, text: app.doc }),
      key: async (k) => {
        mac.did.push(['key', k]);
        if (k === 'cmd+f') { if (app.noFindLeft > 0) { app.noFindLeft--; return; } if (!noFind) app.focus = 'find'; return; }
        if (k === 'cmd+a') { if (app.focus === 'doc') app.harm.push('select-all in the document'); return; }
        if (k === 'return' && app.focus === 'find') {
          const at = app.doc.toLowerCase().indexOf(app.find.toLowerCase());
          app.sel = at === -1 || !app.find ? null : { start: at, end: at + app.find.length };
          return;
        }
        if (k === 'escape') { app.escapes++; if (app.focus === 'find') app.focus = 'doc'; }
        // Right arrow ends a selection where it ends; Return there starts a new line.
        if (k === 'right' && app.focus === 'doc' && app.sel) { app.caret = app.sel.end; app.sel = null; }
        if (k === 'return' && app.focus === 'doc' && app.caret != null) { app.doc = `${app.doc.slice(0, app.caret)}\n${app.doc.slice(app.caret)}`; app.caret++; }
      },
      typeText: async (t, o) => {
        mac.did.push(['type', t, (o && o.html) || null]);
        if (app.focus === 'find') { app.find = t; if (loseFind) app.focus = 'doc'; return; }
        if (!app.sel && app.caret != null) {   // a paste at the caret: inserted, nothing typed over
          app.doc = app.doc.slice(0, app.caret) + t + app.doc.slice(app.caret);
          app.caret += t.length;
          if (o && o.html) app.html.push(o.html);
          return;
        }
        if (!app.sel) { app.harm.push(`typed "${t}" into the document with nothing selected`); return; }
        app.doc = app.doc.slice(0, app.sel.start) + t + app.doc.slice(app.sel.end);
        app.sel = null;
      },
      focusedRole: () => (app.focus === 'find' ? { role: 'AXTextField', subrole: 'AXSearchField' } : { role: docRole, subrole: '' }),
      focusedFrame: () => (app.focus === 'find' ? { x: 900, y: 80, w: 200, h: 24 } : { x: 100, y: 100, w: 800, h: 600 }),
      selectedText: async () => (app.focus === 'doc' && app.sel ? app.doc.slice(app.sel.start, app.sel.end) : null),
    });
    return { app, mac };
  }

  // A checklist that draws its own boxes, as Google Docs does: the screen
  // reader reads "☐ Fix login", but the box is not text, so Find cannot match
  // it, and a line pasted into the list becomes another item with its box.
  function listApp(items) {
    const app = { items: items.map((i) => ({ ...i })), focus: 'doc', find: '', sel: null, harm: [] };
    const mac = fakeMac({
      readDocument: async () => ({ title: 'Safari — ReelHunter - Google Docs', text: app.items.map((i) => (i.box ? `${i.box} ` : '') + i.text).join('\n') }),
      key: async (k) => {
        mac.did.push(['key', k]);
        if (k === 'cmd+f') { app.focus = 'find'; return; }
        if (k === 'cmd+a') { if (app.focus === 'doc') app.harm.push('select-all in the document'); return; }
        if (k === 'return' && app.focus === 'find') {
          app.sel = null;
          app.items.some((it, line) => {
            const at = it.text.toLowerCase().indexOf(app.find.toLowerCase());
            if (at === -1) return false;
            app.sel = { line, start: at, end: at + app.find.length };
            return true;
          });
          return;
        }
        if (k === 'escape' && app.focus === 'find') app.focus = 'doc';
      },
      typeText: async (t) => {
        mac.did.push(['type', t, null]);
        if (app.focus === 'find') { app.find = t; return; }
        if (!app.sel) { app.harm.push(`typed "${t}" with nothing selected`); return; }
        const it = app.items[app.sel.line];
        const [first, ...more] = t.split('\n');
        const tail = it.text.slice(app.sel.end);
        it.text = it.text.slice(0, app.sel.start) + first + (more.length ? '' : tail);
        if (more.length) more[more.length - 1] += tail;
        app.items.splice(app.sel.line + 1, 0, ...more.map((text) => ({ text, box: it.box })));
        app.sel = null;
      },
      focusedRole: () => (app.focus === 'find' ? { role: 'AXTextField', subrole: '' } : { role: 'AXTextArea', subrole: '' }),
      selectedText: async () => {
        if (app.focus !== 'doc' || !app.sel) return null;
        return app.items[app.sel.line].text.slice(app.sel.start, app.sel.end);
      },
    });
    return { app, mac };
  }
  const DOC = 'Bugs\n☐ Fix login\n☐ Add export\nThe notes under it stay as they are.';
  const TICK_BOTH = [{ find: '☐ Fix login', replace: '☑ Fix login' }, { find: '☐ Add export', replace: '☑ Add export' }];
  const quietDeps = (ui, mac, extra = {}) => {
    const quiet = [];
    return { quiet, d: deps(ui, mac, { quietEscape: async (fn) => { quiet.push('quiet'); return fn(); }, ...extra }) };
  };

  it('makes each change where it is, and nothing else changes', async () => {
    const { app, mac } = docApp(DOC);
    const ui = fakeUi();
    const { quiet, d } = quietDeps(ui, mac);
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 'Ticked 2' }, d);
    expect(r).toMatchObject({ status: 'done', message: 'Made all 2 changes to “Safari — ReelHunter — Phase 1”. Cmd+Z undoes them.', logNote: 'made 2 of 2' });
    // What was made, for the card's list: what was there, what it became.
    expect(r.details).toEqual({ made: [{ from: '☐ Fix login', to: '☑ Fix login' }, { from: '☐ Add export', to: '☑ Add export' }], missed: [] });
    expect(app.doc).toBe('Bugs\n☑ Fix login\n☑ Add export\nThe notes under it stay as they are.');
    expect(app.harm).toEqual([]);
    // Every Esc was QuickMind's own: it never stopped the run.
    expect(quiet.length).toBe(app.escapes);
    // The card shows each change, what was there and what it becomes.
    const [, title, diff, preview] = ui.of('confirm')[0];
    expect(title).toBe('Make these 2 changes to “Safari — ReelHunter — Phase 1”?');
    expect(preview).toBe('Ticked 2');
    expect(diff).toEqual([{ op: '-', text: '☐ Fix login' }, { op: '+', text: '☑ Fix login' }, { op: '-', text: '☐ Add export' }, { op: '+', text: '☑ Add export' }]);
    expect(ui.of('press').length).toBe(2);
  });

  it('a line is added after one that is there, and everything around it stays', async () => {
    const { app, mac } = docApp(DOC);
    const r = await runAction('document_edit', { edits: [{ find: '☐ Add export', replace: '☐ Add export\n☐ Add import' }], summary: 'Added import' }, deps(fakeUi(), mac));
    expect(r.status).toBe('done');
    expect(app.doc).toBe('Bugs\n☐ Fix login\n☐ Add export\n☐ Add import\nThe notes under it stay as they are.');
  });

  it('a change whose text is not in the document, or is there twice, is left out, and the card and the outcome say so', async () => {
    const { app, mac } = docApp('Bugs\n☐ Fix login\n☐ Add export\n☐ Fix login');
    const ui = fakeUi();
    const r = await runAction('document_edit', { edits: [...TICK_BOTH, { find: 'Not in it', replace: 'x' }], summary: 's' }, deps(ui, mac));
    expect(app.doc).toBe('Bugs\n☐ Fix login\n☑ Add export\n☐ Fix login');
    expect(r.status).toBe('done');
    expect(r.message).toBe('Made 1 of 3 changes to “Safari — ReelHunter — Phase 1”. 2 couldn\'t be made; they\'re listed below.');
    // Each one that was not made, and why: the summary lists them.
    expect(r.details.missed).toEqual([
      { text: '☐ Fix login', why: 'in the document more than once' },
      { text: 'Not in it', why: 'not in the document' },
    ]);
    expect(ui.of('confirm')[0][1]).toBe('Make this change to “Safari — ReelHunter — Phase 1”?');
  });

  it('when no Find field takes the keyboard, nothing is typed anywhere', async () => {
    const { app, mac } = docApp(DOC, { noFind: true });
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(fakeUi(), mac));
    expect(r.status).toBe('failed');
    expect(app.doc).toBe(DOC);
    expect(mac.did.some((x) => x[0] === 'type' || x[1] === 'cmd+a')).toBe(false);
    expect(app.harm).toEqual([]);
  });

  it('what Find selected must be exactly the text to change, or nothing is typed over it', async () => {
    // An app's Find ignores case: "☐ fix login" is found for "☐ Fix login",
    // but it is not what the change was written for.
    const { app, mac } = docApp('Bugs\n☐ fix login');
    const r = await runAction('document_edit', { edits: [{ find: '☐ Fix login', replace: '☑ Fix login' }], summary: 's' }, deps(fakeUi(), mac));
    expect(r.status).toBe('failed');
    expect(app.doc).toBe('Bugs\n☐ fix login');
    expect(app.harm).toEqual([]);
  });

  it('nothing changes without a yes', async () => {
    const { app, mac } = docApp(DOC);
    expect((await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(fakeUi({ confirms: [{ yes: false }] }), mac))).status).toBe('cancelled');
    expect(app.doc).toBe(DOC);
    expect(mac.did.every((x) => x[0] === 'open')).toBe(true);   // brought forward to be read, and nothing else
  });

  it('stopped in the middle, it says what was made', async () => {
    const { app, mac } = docApp(DOC);
    const signal = { aborted: false, reason: null };
    const ui = fakeUi();
    ui.press = () => { ui.log.push(['press']); signal.aborted = true; signal.reason = 'escape'; };
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, { ...deps(ui, mac), signal });
    expect(r).toMatchObject({ status: 'stopped', message: 'Stopped after 1 of 2 changes to “Safari — ReelHunter — Phase 1”. Cmd+Z undoes them.' });
    expect(r.details.missed).toEqual([{ text: '☐ Add export', why: 'not tried: stopped' }]);
    expect(app.doc).toBe('Bugs\n☑ Fix login\n☐ Add export\nThe notes under it stay as they are.');
  });

  it('the whole document, retyped, is never accepted', async () => {
    const { app, mac } = docApp(DOC);
    const r = await runAction('document_edit', { text: 'Bugs\n☑ Fix login\n☑ Add export', summary: 's' }, deps(fakeUi(), mac));
    expect(r.status).toBe('failed');
    expect(app.doc).toBe(DOC);
    expect(mac.did).toEqual([]);
  });

  it('an unreadable document, or no Accessibility, changes nothing', async () => {
    expect((await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(fakeUi(), fakeMac({ readDocument: async () => null })))).status).toBe('failed');
    expect((await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(fakeUi(), fakeMac({ inputAllowed: () => false })))).permission).toBe('accessibility');
  });

  it('the card shows each change as what was there and what it becomes, an added line as its own line', () => {
    expect(editsDiff([{ find: 'a', replace: 'b' }, { find: 'c', replace: 'c\nd' }])).toEqual([
      { op: '-', text: 'a' }, { op: '+', text: 'b' },
      { op: '-', text: 'c' }, { op: '+', text: 'c' }, { op: '+', text: 'd' },
    ]);
  });

  it('boxes typed as text: each change is made as written, with one Find', async () => {
    const { app, mac } = docApp(DOC);
    const r = await runAction('document_edit', { edits: [{ find: '☐ Fix login', replace: '☐ Fix login (fixed in 1.2)' }, { find: '☐ Add export', replace: '☐ Add export\n☐ Add import' }], summary: 's' }, deps(fakeUi(), mac));
    expect(r.status).toBe('done');
    expect(app.doc).toBe('Bugs\n☐ Fix login (fixed in 1.2)\n☐ Add export\n☐ Add import\nThe notes under it stay as they are.');
    expect(mac.did.filter((x) => x[1] === 'cmd+f').length).toBe(2);
  });

  it('a checklist that draws its boxes: the words change, the boxes stay, and an added line is another item', async () => {
    const { app, mac } = listApp([{ text: 'Bugs', box: null }, { text: 'Fix login', box: '☐' }, { text: 'Add export', box: '☐' }]);
    const r = await runAction('document_edit', { edits: [{ find: '☐ Fix login', replace: '☐ Fix login (fixed in 1.2)' }, { find: '☐ Add export', replace: '☐ Add export\n☐ Add import' }], summary: 's' }, deps(fakeUi(), mac));
    expect(r).toMatchObject({ status: 'done', message: 'Made all 2 changes to “Safari — ReelHunter - Google Docs”. Cmd+Z undoes them.' });
    expect(app.items).toEqual([
      { text: 'Bugs', box: null },
      { text: 'Fix login (fixed in 1.2)', box: '☐' },
      { text: 'Add export', box: '☐' },
      { text: 'Add import', box: '☐' },
    ]);
    expect(app.harm).toEqual([]);
    // The first change found that the boxes are drawn; the second went straight to the words.
    expect(mac.did.filter((x) => x[0] === 'type').map((x) => x[1])).toEqual([
      '☐ Fix login', 'Fix login', 'Fix login (fixed in 1.2)',
      'Add export', 'Add export\nAdd import',
    ]);
  });

  it('a drawn box is never ticked by typing: ☐ → ☑ there changes nothing', async () => {
    const { app, mac } = listApp([{ text: 'Fix login', box: '☐' }]);
    const r = await runAction('document_edit', { edits: [{ find: '☐ Fix login', replace: '☑ Fix login' }], summary: 's' }, deps(fakeUi(), mac));
    expect(r.status).toBe('failed');
    expect(app.items).toEqual([{ text: 'Fix login', box: '☐' }]);
    expect(app.harm).toEqual([]);
    // Searched for (once more on the second try), never typed over anything.
    expect(mac.did.filter((x) => x[0] === 'type').map((x) => x[1])).toEqual(['☐ Fix login', '☐ Fix login']);
  });

  it('a Find left open is closed first, then the change is made', async () => {
    const { app, mac } = docApp(DOC, { focus: 'find' });
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(fakeUi(), mac));
    expect(r.status).toBe('done');
    expect(app.doc).toBe('Bugs\n☑ Fix login\n☑ Add export\nThe notes under it stay as they are.');
    expect(mac.did.filter((x) => x[0] === 'key')[0]).toEqual(['key', 'escape']);
    expect(app.harm).toEqual([]);
  });

  it('a document that reads as a text field is never selected: nothing is typed, and the log says what had the keyboard', async () => {
    // Cmd+F could not be told apart from the document, so Cmd+A could select all of it.
    const { app, mac } = docApp(DOC, { docRole: 'AXTextField' });
    const lines = [];
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(fakeUi(), mac, { log: (l) => lines.push(l) }));
    expect(r.status).toBe('failed');
    expect(app.doc).toBe(DOC);
    expect(app.harm).toEqual([]);
    expect(mac.did.some((x) => x[0] === 'type' || x[1] === 'cmd+a' || x[1] === 'cmd+f')).toBe(false);
    expect(lines.join('\n')).toContain('the keyboard is in AXTextField before Find');
  });

  it('a change Find could not reach gets a second try, after the rest, with the document brought back first', async () => {
    // The first Cmd+F goes nowhere (another app had the keyboard): nothing is
    // typed, the rest wait, and the second pass makes them all.
    const { app, mac } = docApp(DOC, { noFindTimes: 1 });
    let front = 'Safari';
    mac.frontApp = async () => front;
    const opened = [];
    mac.openApp = async (a) => { mac.did.push(['open', a]); opened.push(a); front = a; };
    const lines = [];
    const ui = fakeUi();
    const confirm = ui.confirm;
    ui.confirm = async (c) => { const a = await confirm(c); front = 'Claude'; return a; };   // the user went elsewhere
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(ui, mac, { log: (l) => lines.push(l) }));
    expect(r).toMatchObject({ status: 'done', message: 'Made all 2 changes to “Safari — ReelHunter — Phase 1”. Cmd+Z undoes them.', logNote: 'made 2 of 2, 2 on a second try' });
    expect(app.doc).toBe('Bugs\n☑ Fix login\n☑ Add export\nThe notes under it stay as they are.');
    expect(app.harm).toEqual([]);
    expect(opened.filter((a) => a === 'Safari').length).toBeGreaterThanOrEqual(2);   // brought back after the user went elsewhere
    expect(ui.of('status').map((x) => x[1])).toContain('Trying again (1 of 2)');
  });

  it('the hand goes where the work is: the find field, then the change', async () => {
    const { mac } = docApp(DOC);
    const ui = fakeUi();
    await runAction('document_edit', { edits: [TICK_BOTH[0]], summary: 's' }, deps(ui, mac));
    const points = ui.of('point').map((x) => [x[2], x[1]]);
    expect(points).toContainEqual(['Finding the text', { x: 900, y: 80, w: 200, h: 24 }]);
    expect(points.some(([label, rect]) => label === 'Changing it' && rect && rect.w === 40)).toBe(true);
  });

  it('while the user uses the Mac it waits, says so, and carries on where it was', async () => {
    const { app, mac } = docApp(DOC);
    let busy = 0;
    const userActivity = { busySince: () => busy-- === 1, quietFor: () => 2000 };
    const ui = fakeUi();
    ui.press = () => { ui.log.push(['press']); busy = 1; };   // the user grabs the mouse after the first change
    const r = await runAction('document_edit', { edits: TICK_BOTH, summary: 's' }, deps(ui, mac, { userActivity }));
    expect(r.status).toBe('done');
    expect(app.doc).toBe('Bugs\n☑ Fix login\n☑ Add export\nThe notes under it stay as they are.');
    expect(ui.of('status').map((x) => x[1])).toContain('Paused while you use your Mac');
  });

  describe('new content after a line, in the document\'s own format (2026-10-12)', () => {
    // "Using the same format, add a section": a change in place is plain text,
    // so a heading or a checklist came out as one plain paragraph.
    const SECTION = '## 3. Problem: Screening videos\n\nThe code screens each video first.\n\n**Done when**\n- [ ] Videos that break the terms are flagged.';

    it('goes after the whole line, as headings, paragraphs and lists, with nothing typed over', async () => {
      const { app, mac } = docApp(DOC);
      const ui = fakeUi();
      const r = await runAction('document_edit', { edits: [{ after: 'stay as they are.', insert: SECTION }], summary: 'Added a section' }, deps(ui, mac));
      expect(r.status).toBe('done');
      expect(app.doc).toBe(`${DOC}\n3. Problem: Screening videos\nThe code screens each video first.\nDone when\n☐ Videos that break the terms are flagged.`);
      expect(app.html).toEqual(['<h2>3. Problem: Screening videos</h2><p>The code screens each video first.</p><p><b>Done when</b></p><ul><li>☐ Videos that break the terms are flagged.</li></ul>']);
      expect(app.harm).toEqual([]);
      // Found, then the caret to its end, then one new paragraph.
      const keys = mac.did.filter((x) => x[0] === 'key').map((x) => x[1]);
      expect(keys.slice(keys.indexOf('right'))).toEqual(['right', 'return']);
      // The card shows where it goes and what it adds.
      expect(ui.of('confirm')[0][2].slice(0, 3)).toEqual([
        { op: '~', text: 'After “stay as they are.”' },
        { op: '+', text: '3. Problem: Screening videos' },
        { op: '+', text: 'The code screens each video first.' },
      ]);
      expect(r.details.made).toEqual([{ from: 'after “stay as they are.”', to: '3. Problem: Screening videos …' }]);
      expect(ui.of('point').map((x) => x[2])).toContain('Adding it');
    });

    it('after a list item, a second Return leaves the list before the new blocks', async () => {
      const { mac } = docApp(DOC);
      await runAction('document_edit', { edits: [{ after: 'Add export', insert: '## New' }], summary: 's' }, deps(fakeUi(), mac));
      const keys = mac.did.filter((x) => x[0] === 'key').map((x) => x[1]);
      expect(keys.slice(keys.indexOf('right'))).toEqual(['right', 'return', 'return']);
    });

    it('never into the middle of a line, nor where its line appears twice', async () => {
      const { app, mac } = docApp(DOC);
      const r = await runAction('document_edit', { edits: [{ after: 'Fix', insert: '## New' }], summary: 's' }, deps(fakeUi(), mac));
      expect(r.status).toBe('failed');
      expect(app.doc).toBe(DOC);
      const two = docApp('Bugs\nSame line\nSame line');
      expect((await runAction('document_edit', { edits: [{ after: 'Same line', insert: 'x' }], summary: 's' }, deps(fakeUi(), two.mac))).status).toBe('failed');
      expect(two.app.doc).toBe('Bugs\nSame line\nSame line');
    });

    it('not in a spreadsheet: its lines would go over the cells below', async () => {
      const { app, mac } = docApp('Rent\nFood', { title: 'Safari — Budget - Google Sheets' });
      const r = await runAction('document_edit', { edits: [{ after: 'Food', insert: 'Fuel' }], summary: 's' }, deps(fakeUi(), mac));
      expect(r.status).toBe('failed');
      expect(app.doc).toBe('Rent\nFood');
    });
  });

  it('Return is never pressed once Find has lost the keyboard: in the document it would be a new line', async () => {
    const { app, mac } = docApp(DOC, { loseFind: true });
    const lines = [];
    const r = await runAction('document_edit', { edits: [TICK_BOTH[0]], summary: 's' }, deps(fakeUi(), mac, { log: (l) => lines.push(l) }));
    expect(r.status).toBe('failed');
    expect(app.doc).toBe(DOC);
    expect(mac.did.some((x) => x[1] === 'return')).toBe(false);
    expect(lines.join('\n')).toContain('Find lost the keyboard before Return');
  });

  it('a spreadsheet: a change that adds lines is left out, since they would go over the cells below', async () => {
    const { app, mac } = docApp('Rent\nFood\nSavings', { title: 'Safari — Budget - Google Sheets' });
    const ui = fakeUi();
    const r = await runAction('document_edit', { edits: [{ find: 'Rent', replace: 'Rent (paid)' }, { find: 'Food', replace: 'Food\nFuel' }], summary: 's' }, deps(ui, mac));
    expect(app.doc).toBe('Rent (paid)\nFood\nSavings');
    expect(r).toMatchObject({ status: 'done', message: 'Made 1 of 2 changes to “Safari — Budget - Google Sheets”. One couldn\'t be made; it\'s listed below.' });
    expect(r.details.missed).toEqual([{ text: 'Food', why: 'adds lines in a spreadsheet' }]);
    expect(ui.of('confirm')[0][4]).toBe('One more change adds lines, which the spreadsheet would paste over the cells below, so it is left out.');
    // When every change adds lines, nothing is made. Numbers is known by its name.
    const only = docApp('Rent\nFood');
    const r2 = await runAction('document_edit', { app: 'Numbers', edits: [{ find: 'Food', replace: 'Food\nFuel' }], summary: 's' }, deps(fakeUi(), only.mac));
    expect(r2.status).toBe('failed');
    expect(r2.message).toContain('paste over the cells below');
    expect(only.app.doc).toBe('Rent\nFood');
  });
});

describe('looking and clicking (computer_task)', () => {
  function agentOf(replies) {
    const calls = [];
    return { calls, step: async (body) => { calls.push(body); const r = replies.shift(); if (r instanceof Error) throw r; return r; } };
  }

  it('looks, clicks where the model points (mapped to the screen), and finishes', async () => {
    const ui = fakeUi();
    const mac = fakeMac();
    // The look is 500×350 of a 1000×700 window at (100,50): ×2, then offset.
    const agent = agentOf([
      { run: 'r1', say: 'Ticking the boxes', actions: [{ type: 'click', x: 20, y: 40, label: 'Fix login' }, { type: 'click', x: 20, y: 60, label: 'Add export' }] },
      { run: 'r2', done: true, summary: 'Ticked both boxes.' },
    ]);
    const r = await runAction('computer_task', { app: 'Safari', goal: 'Tick every box' }, deps(ui, mac, { agent }));
    expect(r).toEqual({ status: 'done', message: 'Ticked both boxes.' });
    expect(mac.did.filter((d) => d[0] === 'click')).toEqual([
      ['click', 140, 130, { button: 'left', count: 1 }],
      ['click', 140, 170, { button: 'left', count: 1 }],
    ]);
    expect(agent.calls[0]).toMatchObject({ run: null, goal: 'Tick every box', app: 'Safari', answer: '' });
    expect(agent.calls[1].run).toBe('r1');
    expect(agent.calls[1].history).toEqual(['clicked "Fix login": ok', 'clicked "Add export": ok']);
    // The hand gets there first, fast; the overlay lets the click through.
    expect(ui.of('point').some((p) => p[2] === 'Clicking “Fix login”' && p[3] === true)).toBe(true);
    expect(ui.of('acting').map((a) => a[1])).toEqual([true, false, true, false]);
    // The user's pointer goes back where it was.
    expect(mac.did[mac.did.length - 1]).toEqual(['move', 5, 5]);
  });

  it('a Send button waits for a yes — by its own name, whatever the model called it', async () => {
    const mac = fakeMac({ elementAt: () => ({ role: 'AXButton', title: 'Send' }) });
    const agent = agentOf([{ run: 'r1', actions: [{ type: 'click', x: 10, y: 10, label: 'the blue button' }] }]);
    const ui = fakeUi({ confirms: [{ yes: false }] });
    const r = await runAction('computer_task', { goal: 'Reply to Dana' }, deps(ui, mac, { agent }));
    expect(r.status).toBe('cancelled');
    expect(ui.of('confirm')[0][1]).toBe('Click “Send”?');
    expect(mac.did.some((d) => d[0] === 'click')).toBe(false);
  });

  it('a question goes to the user, and the answer to the next look', async () => {
    const agent = agentOf([
      { run: 'r1', ask: { question: 'Which list?', choices: ['Bugs', 'Features'] }, actions: [] },
      { run: 'r2', done: true, summary: 'Done.' },
    ]);
    const ui = fakeUi({ asks: [{ choiceId: '1' }] });
    await runAction('computer_task', { goal: 'Tick the list' }, deps(ui, fakeMac(), { agent }));
    expect(ui.of('ask')[0]).toEqual(['ask', 'Which list?', ['Bugs', 'Features']]);
    expect(agent.calls[1].answer).toBe('Features');
  });

  it('moving the mouse pauses the run until the user is still, then it looks again and carries on', async () => {
    // 2026-10-12: scrolling the document while Buddy worked stopped the run.
    // Using the computer is not a stop (Esc and Stop are).
    let n = 0;
    const mac = fakeMac({ cursor: () => (n++ < 2 ? { x: 140, y: 130 } : { x: 600, y: 600 }) });
    const agent = agentOf([
      { run: 'r1', actions: [{ type: 'click', x: 20, y: 40, label: 'Fix login' }] },
      { run: 'r2', actions: [{ type: 'click', x: 20, y: 60, label: 'Add export' }] },
      { run: 'r3', done: true, summary: 'Ticked both.' },
    ]);
    const ui = fakeUi();
    const r = await runAction('computer_task', { goal: 'Tick' }, deps(ui, mac, { agent }));
    expect(r).toMatchObject({ status: 'done', message: 'Ticked both.' });
    expect(mac.did.filter((d) => d[0] === 'click')).toHaveLength(2);
    expect(ui.of('status').map((x) => x[1])).toContain('Paused while you use your Mac');
  });

  it('scrolling, clicking or typing pauses it too (the key listener hears them); the rest of that step waits for a fresh look', async () => {
    let scrolling = false;
    let quiet = 0;
    const userActivity = {
      busySince: () => scrolling,
      quietFor: () => { if (++quiet >= 3) { scrolling = false; return 2000; } return 100; },
    };
    let clicks = 0;
    const mac = fakeMac({ click: async (x, y) => { mac.did.push(['click', Math.round(x), Math.round(y)]); if (!clicks++) scrolling = true; } });
    const agent = agentOf([
      { run: 'r1', actions: [{ type: 'click', x: 20, y: 40, label: 'A' }, { type: 'click', x: 20, y: 60, label: 'B' }] },
      { run: 'r2', actions: [{ type: 'click', x: 20, y: 80, label: 'C' }] },
      { run: 'r3', done: true, summary: 'Done.' },
    ]);
    const lines = [];
    const r = await runAction('computer_task', { goal: 'g' }, deps(fakeUi(), mac, { agent, userActivity, log: (l) => lines.push(l) }));
    expect(r.status).toBe('done');
    // A was clicked, then the user scrolled: B was planned for a screen that has changed.
    expect(mac.did.filter((d) => d[0] === 'click').map((d) => d[2])).toEqual([130, 210]);
    expect(agent.calls[1].history.join('\n')).toContain('paused while the user used the Mac');
    expect(lines.join('\n')).toContain('paused: the user is using the Mac');
    expect(lines.join('\n')).toContain('carrying on');
  });

  it('what the server refuses is said as the server says it', async () => {
    const e = Object.assign(new Error('429'), { statusCode: 429, body: { error: 'QuickMind looked 15 times without finishing, so it stopped.' } });
    const r = await runAction('computer_task', { goal: 'g' }, deps(fakeUi(), fakeMac(), { agent: agentOf([e]) }));
    expect(r).toMatchObject({ status: 'failed', message: 'QuickMind looked 15 times without finishing, so it stopped.' });
    expect(agentFailure(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe('QuickMind lost its connection, so it stopped.');
  });

  it('never works in a password manager, Terminal or System Settings', async () => {
    const r = await runAction('computer_task', { goal: 'g' }, deps(fakeUi(), fakeMac({ frontApp: async () => '1Password' }), { agent: agentOf([]) }));
    expect(r.status).toBe('failed');
  });

  it('needs Screen Recording and Accessibility, and says which', async () => {
    expect((await runAction('computer_task', { goal: 'g' }, deps(fakeUi(), fakeMac({ screenAllowed: () => false }), { agent: agentOf([]) }))).permission).toBe('screen');
    expect((await runAction('computer_task', { goal: 'g' }, deps(fakeUi(), fakeMac({ inputAllowed: () => false }), { agent: agentOf([]) }))).permission).toBe('accessibility');
  });

  it('Return in a browser waits for a yes', async () => {
    const agent = agentOf([{ run: 'r1', actions: [{ type: 'key', keys: 'return' }] }]);
    const ui = fakeUi({ confirms: [{ yes: false }] });
    const mac = fakeMac();
    const r = await runAction('computer_task', { goal: 'g' }, deps(ui, mac, { agent }));
    expect(r.status).toBe('cancelled');
    expect(mac.did.some((d) => d[0] === 'key')).toBe(false);
  });

  it('three failures in a row stop it', async () => {
    const mac = fakeMac({ click: async () => { throw new Error('nope'); } });
    const agent = agentOf([{ run: 'r1', actions: [1, 2, 3].map((i) => ({ type: 'click', x: i, y: i, label: `b${i}` })) }]);
    const r = await runAction('computer_task', { goal: 'g' }, deps(fakeUi(), mac, { agent }));
    expect(r).toMatchObject({ status: 'failed', message: "QuickMind couldn't get that to work, so it stopped." });
  });
});
