/**
 * QuickMind Assistant, first slice (ADR 0025): the safety rules, who "Mom" is,
 * the constant AppleScripts, and one whole run of "send a message", executed
 * for real against fakes of the overlay and the Mac.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);
const policy = require(path.join(DESKTOP, 'lib', 'assistant', 'policy.js'));
const recipients = require(path.join(DESKTOP, 'lib', 'assistant', 'recipients.js'));
const scripts = require(path.join(DESKTOP, 'lib', 'assistant', 'scripts.js'));
const { runAction, composeAreaOf } = require(path.join(DESKTOP, 'lib', 'assistant', 'runner.js'));

// ── fakes ───────────────────────────────────────────────────────────────────
function fakeUi(answers = {}) {
  const log = [];
  const asks = [...(answers.asks || [])];
  return {
    log,
    begin: () => log.push(['begin']),
    status: (s) => log.push(['status', s.label, s.face]),
    point: (rect, o) => log.push(['point', rect, o && o.label]),
    press: () => log.push(['press']),
    ask: async (q) => { log.push(['ask', q.question, q.choices.map((c) => c.text)]); return asks.shift() || { stopped: true }; },
    confirm: async (c) => { log.push(['confirm', c.title, c.preview, c.warning]); return answers.confirm || { yes: true }; },
    finish: (r) => log.push(['finish', r.status, r.message]),
  };
}
const MOM_ROWS = 'Mom\tphone\t_$!<Mobile>!$_\t+1 (555) 010-0142\nMom\tphone\t_$!<Work>!$_\t+1 555 010 0199\n';
function fakeMac(over = {}) {
  const sent = [];
  return {
    sent,
    lookupContacts: over.lookupContacts || (async () => MOM_ROWS),
    activateMessages: over.activateMessages || (async () => {}),
    messagesWindow: over.messagesWindow || (async () => ({ x: 100, y: 80, w: 900, h: 640 })),
    sendMessage: over.sendMessage || (async (h, b) => { sent.push([h, b]); return 'sent:iMessage'; }),
  };
}
const deps = (ui, mac, extra) => ({ ui, mac, signal: { aborted: false }, platform: 'darwin', ...(extra || {}) });

describe('a document change (policy: cleanEdits, matchEdits)', () => {
  it('a change is { find, replace }: one line or less, changing something; the whole document retyped is not one', () => {
    expect(policy.cleanEdits([{ find: '☐ Fix login', replace: '☑ Fix login' }])).toEqual([{ find: '☐ Fix login', replace: '☑ Fix login' }]);
    expect(policy.cleanEdits('[{"find":"a  b","replace":"c"}]')).toEqual([{ find: 'a b', replace: 'c' }]);
    expect(policy.cleanEdits([{ find: 'one\ntwo', replace: 'x' }])).toBeNull();
    expect(policy.cleanEdits([{ find: 'same', replace: 'same' }])).toBeNull();
    expect(policy.cleanEdits('the whole new document')).toBeNull();
    expect(policy.cleanEdits(undefined)).toBeNull();
    expect(policy.validatePayload('document_edit', { text: 'the whole new document', summary: 's' }).ok).toBe(false);
    expect(policy.validatePayload('document_edit', { edits: [{ find: 'a', replace: 'b' }], summary: 's' }))
      .toEqual({ ok: true, value: { app: '', edits: [{ find: 'a', replace: 'b' }], summary: 's' } });
  });

  it('a change is made only when its text is in the document exactly once', () => {
    const doc = 'Bugs\n☐ Fix login\nBug\nbug report';
    const r = policy.matchEdits([{ find: '☐ Fix login', replace: 'x' }, { find: 'Bug', replace: 'y' }, { find: 'gone', replace: 'z' }], doc);
    expect(r.ready.map((e) => e.find)).toEqual(['☐ Fix login']);
    expect(r.missing.map((e) => e.find)).toEqual(['Bug', 'gone']);   // "Bug" is in three lines, ignoring case
    expect(policy.countInDocument('a\u00a0b', 'a b')).toBe(1);      // a no-break space reads as a space
  });

  it('without its leading box or bullet, for a list that draws its own; never when the box itself changes', () => {
    expect(policy.bareEdit({ find: '\u2610 Fix login', replace: '\u2610 Fix login (done)' })).toEqual({ find: 'Fix login', replace: 'Fix login (done)' });
    // Added lines lose the same mark: the list draws theirs.
    expect(policy.bareEdit({ find: '\u2022 Milk', replace: '\u2022 Milk\n\u2022 Eggs\nNot an item' })).toEqual({ find: 'Milk', replace: 'Milk\nEggs\nNot an item' });
    expect(policy.bareEdit({ find: '\u2705\ufe0f Ship it', replace: '\u2705 Ship it today' })).toEqual({ find: 'Ship it', replace: 'Ship it today' });
    expect(policy.bareEdit({ find: '\u2610 Fix login', replace: '\u2611 Fix login' })).toBeNull();   // a tick is a click
    expect(policy.bareEdit({ find: 'Fix login', replace: 'Fix login (done)' })).toBeNull(); // no mark
  });

  it('a Google Doc\'s export writes its bullets and numbers as text: those come off too, and an added step loses its number', () => {
    // As written first (runner.js): in TextEdit "- Fix login" is typed text, and is found as it is.
    expect(policy.bareEdit({ find: '* \u2610 Fix login', replace: '* \u2611 Fix login' })).toEqual({ find: '\u2610 Fix login', replace: '\u2611 Fix login' });
    expect(policy.bareEdit({ find: '- Fix login', replace: '- Fixed' })).toEqual({ find: 'Fix login', replace: 'Fixed' });
    expect(policy.bareEdit({ find: '3. Click Preview (next to Render).', replace: '3. Click Preview (next to Render).\n4. Check the preview plays.' }))
      .toEqual({ find: 'Click Preview (next to Render).', replace: 'Click Preview (next to Render).\nCheck the preview plays.' });
    // Indented added items lose their marks the same way.
    expect(policy.bareEdit({ find: '* Milk', replace: '* Milk\n   * Eggs' })).toEqual({ find: 'Milk', replace: 'Milk\nEggs' });
    expect(policy.bareEdit({ find: '3. Step', replace: '4. Step' })).toBeNull();   // the number itself changes
  });

  it('a spreadsheet, by its app or its document, and the changes that would spill into other cells', () => {
    expect(policy.isSpreadsheet('Safari', 'Safari \u2014 Budget - Google Sheets')).toBe(true);
    expect(policy.isSpreadsheet('Numbers', '')).toBe(true);
    expect(policy.isSpreadsheet('Microsoft Excel', '')).toBe(true);
    expect(policy.isSpreadsheet('Safari', 'Safari \u2014 ReelHunter - Google Docs')).toBe(false);
    expect(policy.addsLines({ find: 'a', replace: 'a\nb' })).toBe(true);
    expect(policy.addsLines({ find: 'a', replace: 'b\n' })).toBe(false);   // a trailing break adds nothing to see
  });
});

describe('what a command request reports (policy.requestFields)', () => {
  const store = (v) => ({ get: (k) => (k === 'assistantEnabled' ? v : undefined) });
  it('nothing while the Assistant is off, or unreadable', () => {
    expect(policy.requestFields(store(false), 'darwin')).toEqual({});
    expect(policy.requestFields(store(undefined), 'darwin')).toEqual({});
    expect(policy.requestFields(store('true'), 'darwin')).toEqual({});
    expect(policy.requestFields({ get: () => { throw new Error('locked'); } }, 'darwin')).toEqual({});
    expect(policy.requestFields(null, 'darwin')).toEqual({});
  });
  it('when on, the actions this build runs on this platform', () => {
    expect(policy.requestFields(store(true), 'darwin', true)).toEqual({ assistant: { platform: 'darwin', actions: ['messages_send', 'app_type', 'document_edit', 'computer_task'] } });
    expect(policy.requestFields(store(true), 'win32', true)).toEqual({});
  });
  it('nothing while the Assistant is unreleased (alpha, 2026-10-13), even switched on: that is the default', () => {
    expect(policy.requestFields(store(true), 'darwin', false)).toEqual({});
    expect(policy.requestFields(store(true), 'darwin')).toEqual({});
  });
});

describe('the safety rules (policy)', () => {
  it('a send always waits for a yes, and anything unknown is treated the same (fail closed)', () => {
    expect(policy.CONFIRM_KINDS).toEqual(['send', 'post', 'pay', 'delete', 'share', 'install', 'replace']);
    expect(policy.needsConfirm('document_edit')).toBe(true);   // replacing a document's text
    expect(policy.needsConfirm('app_type')).toBe(false);        // new text, nothing leaves the Mac
    expect(policy.needsConfirm('messages_send')).toBe(true);
    expect(policy.needsConfirm('wire_money')).toBe(true);
  });

  it('only known actions, on the platform their hand exists for', () => {
    expect(policy.isKnownAction('messages_send', 'darwin')).toBe(true);
    expect(policy.isKnownAction('messages_send', 'win32')).toBe(false);
    expect(policy.isKnownAction('do_anything', 'darwin')).toBe(false);
    expect(policy.isKnownAction('toString', 'darwin')).toBe(false);   // no prototype keys
  });

  it('never touches password managers, terminals, security settings or itself; users can add more', () => {
    expect(policy.isNeverTouch({ bundleId: 'com.1password.1password' })).toBe(true);
    expect(policy.isNeverTouch({ name: 'Keychain Access' })).toBe(true);
    expect(policy.isNeverTouch({ bundleId: 'com.apple.Terminal' })).toBe(true);
    expect(policy.isNeverTouch({ bundleId: 'com.apple.systempreferences' })).toBe(true);
    expect(policy.isNeverTouch({ bundleId: 'com.quickmind.app' })).toBe(true);
    expect(policy.isNeverTouch({ bundleId: 'com.apple.MobileSMS', name: 'Messages' })).toBe(false);
    expect(policy.isNeverTouch({ name: 'My Bank' }, [{ name: 'My Bank' }])).toBe(true);
    expect(policy.isNeverTouch({})).toBe(false);
  });

  it('checks a message before anything runs, and keeps the body exactly as written', () => {
    expect(policy.validatePayload('messages_send', { to: ' Mom ', body: ' hi\nthere ' })).toEqual({ ok: true, value: { to: 'Mom', body: ' hi\nthere ' } });
    expect(policy.validatePayload('messages_send', { to: '', body: 'x' }).ok).toBe(false);
    expect(policy.validatePayload('messages_send', { to: 'Mom', body: '   ' }).ok).toBe(false);
    expect(policy.validatePayload('messages_send', { to: 'Mom', body: 'x'.repeat(4001) }).ok).toBe(false);
    expect(policy.validatePayload('rm_rf', {}).ok).toBe(false);
  });
});

describe('who "Mom" is (recipients)', () => {
  it('a number or an email is used as is', () => {
    expect(recipients.isHandle('+1 (555) 010-0142')).toBe(true);
    expect(recipients.isHandle('dana@example.com')).toBe(true);
    expect(recipients.isHandle('Mom')).toBe(false);
    expect(recipients.isHandle('555')).toBe(false);
    expect(recipients.normalizeHandle('+1 (555) 010-0142')).toBe('+15550100142');
    expect(recipients.normalizeHandle('Dana@Example.com')).toBe('dana@example.com');
  });

  it('reads Contacts rows and their labels', () => {
    const rows = recipients.parseContactRows(MOM_ROWS + 'Dana Reyes\temail\tmissing value\tdana@example.com\nbroken line\n');
    expect(rows).toEqual([
      { name: 'Mom', kind: 'phone', label: 'mobile', value: '+1 (555) 010-0142' },
      { name: 'Mom', kind: 'phone', label: 'work', value: '+1 555 010 0199' },
      { name: 'Dana Reyes', kind: 'email', label: 'email', value: 'dana@example.com' },
    ]);
    expect(recipients.cleanLabel('iPhone', 'phone')).toBe('iPhone');
  });

  it('one match is used, several are asked about, none asks for a number', () => {
    const rows = recipients.parseContactRows(MOM_ROWS);
    const many = recipients.resolveRecipient('Mom', rows);
    expect(many.status).toBe('many');
    expect(many.choices.map((c) => c.text)).toEqual(['Mom · mobile', 'Mom · work']);
    expect(recipients.resolveRecipient('Mom', rows.slice(0, 1)).status).toBe('one');
    expect(recipients.resolveRecipient('Mom', []).status).toBe('none');
    expect(recipients.resolveRecipient('+15550100142', []).status).toBe('direct');
  });

  it('an exact name beats a partial one, and a number listed twice is offered once', () => {
    const rows = recipients.parseContactRows('Samantha\tphone\tmobile\t+1 555 222 3333\nSam\tphone\tmobile\t+1 555 444 5555\nSam\tphone\thome\t+1 (555) 444-5555\n');
    const r = recipients.resolveRecipient('Sam', rows);
    expect(r).toEqual({ status: 'one', choice: { name: 'Sam', label: 'mobile', handle: '+15554445555', text: 'Sam · mobile' } });
  });

  it('an answer picks a choice by label, name, number or position — never "one" as "first" by accident', () => {
    const choices = recipients.resolveRecipient('Mom', recipients.parseContactRows(MOM_ROWS)).choices;
    expect(recipients.matchAnswer('The mobile one', choices).label).toBe('mobile');
    expect(recipients.matchAnswer('work', choices).label).toBe('work');
    expect(recipients.matchAnswer('the one ending 0199', choices).label).toBe('work');
    expect(recipients.matchAnswer('the second one', choices).label).toBe('work');
    expect(recipients.matchAnswer('two', choices).label).toBe('work');
    expect(recipients.matchAnswer('1', choices).label).toBe('mobile');
    expect(recipients.matchAnswer('Mom · work', choices).label).toBe('work');
    expect(recipients.matchAnswer('Mom', choices)).toBe(null);          // both are Mom
    expect(recipients.matchAnswer('the blue one', choices)).toBe(null);
  });
});

describe('the AppleScript is constant: what people say travels as arguments, never as code', () => {
  it('no template holes, and the user text comes from argv', () => {
    for (const s of [scripts.MESSAGES_SEND, scripts.CONTACTS_LOOKUP, scripts.MESSAGES_ACTIVATE, scripts.MESSAGES_WINDOW]) {
      expect(s).not.toMatch(/\$\{/);
    }
    expect(scripts.MESSAGES_SEND).toMatch(/^on run argv\n\tset theHandle to my arg\(1, argv\)\n\tset theBody to my arg\(2, argv\)/);
    expect(scripts.CONTACTS_LOOKUP).toMatch(/^on run argv\n\tset q to my arg\(1, argv\)/);
  });

  it('no argument can be read as an osascript option ("-e" runs a statement)', () => {
    // osascript parses its options from the same list the script's argv comes
    // from: every argument travels behind a prefix no option starts with, and
    // each script drops it before using the value.
    const argv = scripts.toArgv(['-e', '-l JavaScript', 'do shell script "rm -rf ~"', '', null]);
    expect(argv.every((a) => a.startsWith(scripts.ARG_PREFIX) && !a.startsWith('-'))).toBe(true);
    expect(argv[0]).toBe('_-e');
    expect(argv[3]).toBe('_');
    for (const s of [scripts.MESSAGES_SEND, scripts.CONTACTS_LOOKUP]) {
      expect(s).toContain('on arg(n, argv)\n\tset s to item n of argv\n\tif (count of s) < 2 then return ""\n\treturn text 2 thru -1 of s\nend arg');
      expect(s).not.toMatch(/item \d of argv/);
    }
  });

  it('a lookup leaves Contacts as it found it', () => {
    expect(scripts.CONTACTS_LOOKUP).toContain('set wasRunning to application "Contacts" is running');
    expect(scripts.CONTACTS_LOOKUP).toMatch(/if not wasRunning then\n\t\ttry\n\t\t\ttell application "Contacts" to quit/);
  });

  it('Messages: iMessage, then SMS; a refused consent (-1743) is passed through, not swallowed', () => {
    expect(scripts.MESSAGES_SEND).toContain('1st account whose service type = iMessage');
    expect(scripts.MESSAGES_SEND).toContain('1st account whose service type = SMS');
    expect((scripts.MESSAGES_SEND.match(/if errNum is -1743 then error errText number errNum/g) || []).length).toBe(2);
    expect(scripts.isNotAuthorized({ stderr: 'execution error: Not authorized to send Apple events to Messages. (-1743)' })).toBe(true);
    expect(scripts.isNotAuthorized(new Error('Messages could not send (1001)'))).toBe(false);
  });

  it('the window frame parses, or is nothing', () => {
    expect(scripts.parseBounds('100, 80, 900, 640')).toEqual({ x: 100, y: 80, w: 900, h: 640 });
    expect(scripts.parseBounds('')).toBe(null);
    expect(scripts.parseBounds('1,2,0,4')).toBe(null);
  });
});

describe('one run: "text Mom the grocery list"', () => {
  const PAYLOAD = { to: 'Mom', body: 'Groceries: eggs, bread, milk' };

  it('asks which Mom, points at Messages, checks with the user, then sends to the chosen number', async () => {
    const ui = fakeUi({ asks: [{ text: 'the mobile one', via: 'voice' }] });
    const mac = fakeMac();
    const r = await runAction('messages_send', PAYLOAD, deps(ui, mac));
    expect(r).toEqual({ status: 'done', message: 'Sent to Mom · mobile' });
    expect(mac.sent).toEqual([['+15550100142', 'Groceries: eggs, bread, milk']]);
    const kinds = ui.log.map((e) => e[0]);
    expect(kinds).toEqual(['begin', 'status', 'ask', 'status', 'point', 'confirm', 'press', 'status', 'finish']);
    expect(ui.log.find((e) => e[0] === 'ask')[2]).toEqual(['Mom · mobile', 'Mom · work']);
    expect(ui.log.find((e) => e[0] === 'point')[1]).toEqual(composeAreaOf({ x: 100, y: 80, w: 900, h: 640 }));
    expect(ui.log.find((e) => e[0] === 'confirm')[1]).toBe('Send this to Mom · mobile?');
  });

  it('a tapped choice works the same as a spoken one', async () => {
    const mac = fakeMac();
    const r = await runAction('messages_send', PAYLOAD, deps(fakeUi({ asks: [{ choiceId: '1', via: 'tap' }] }), mac));
    expect(r.status).toBe('done');
    expect(mac.sent[0][0]).toBe('+15550100199');
  });

  it('nothing is sent without a yes; Cancel says so', async () => {
    const mac = fakeMac({ lookupContacts: async () => MOM_ROWS.split('\n')[0] });
    const r = await runAction('messages_send', PAYLOAD, deps(fakeUi({ confirm: { yes: false } }), mac));
    expect(r).toEqual({ status: 'cancelled', message: 'Not sent.' });
    expect(mac.sent).toEqual([]);
  });

  it('Edit sends the edited text, and an emptied message is not sent', async () => {
    const one = async () => MOM_ROWS.split('\n')[0];
    const mac = fakeMac({ lookupContacts: one });
    await runAction('messages_send', PAYLOAD, deps(fakeUi({ confirm: { yes: true, body: 'Groceries: eggs, milk' } }), mac));
    expect(mac.sent).toEqual([['+15550100142', 'Groceries: eggs, milk']]);
    const mac2 = fakeMac({ lookupContacts: one });
    const r = await runAction('messages_send', PAYLOAD, deps(fakeUi({ confirm: { yes: true, body: '  ' } }), mac2));
    expect(r.status).toBe('cancelled');
    expect(mac2.sent).toEqual([]);
  });

  it('Esc or Stop at any question ends the run and sends nothing', async () => {
    const mac = fakeMac();
    const r = await runAction('messages_send', PAYLOAD, deps(fakeUi({ asks: [{ stopped: true }] }), mac));
    expect(r).toEqual({ status: 'stopped', message: 'Stopped. Nothing was sent.' });
    expect(mac.sent).toEqual([]);
    const mac2 = fakeMac({ lookupContacts: async () => MOM_ROWS.split('\n')[0] });
    const r2 = await runAction('messages_send', PAYLOAD, deps(fakeUi({ confirm: { stopped: true } }), mac2));
    expect(r2.status).toBe('stopped');
    expect(mac2.sent).toEqual([]);
  });

  it('an aborted signal stops it between steps', async () => {
    const signal = { aborted: false };
    const mac = fakeMac({ lookupContacts: async () => { signal.aborted = true; return MOM_ROWS; } });
    const r = await runAction('messages_send', PAYLOAD, { ui: fakeUi(), mac, signal, platform: 'darwin' });
    expect(r.status).toBe('stopped');
    expect(mac.sent).toEqual([]);
  });

  it('nobody found: asks for a number, sends to it, refuses an answer that is not one', async () => {
    const mac = fakeMac({ lookupContacts: async () => '' });
    const r = await runAction('messages_send', { to: 'Ayub', body: 'see you at 5' }, deps(fakeUi({ asks: [{ text: '+1 555 010 7777' }] }), mac));
    expect(r.status).toBe('done');
    expect(mac.sent[0][0]).toBe('+15550107777');
    const mac2 = fakeMac({ lookupContacts: async () => '' });
    const r2 = await runAction('messages_send', { to: 'Ayub', body: 'x' }, deps(fakeUi({ asks: [{ text: 'his cell' }] }), mac2));
    expect(r2.status).toBe('cancelled');
    expect(mac2.sent).toEqual([]);
  });

  it('a number in the request skips Contacts entirely', async () => {
    let looked = false;
    const mac = fakeMac({ lookupContacts: async () => { looked = true; return ''; } });
    const r = await runAction('messages_send', { to: '+1 555 010 4444', body: 'hi' }, deps(fakeUi(), mac));
    expect(looked).toBe(false);
    expect(r.status).toBe('done');
    expect(mac.sent[0][0]).toBe('+15550104444');
  });

  it('a refused macOS consent says which permission, so Settings can point at it', async () => {
    const denied = async () => { const e = new Error('Not authorized to send Apple events to Messages. (-1743)'); throw e; };
    const r = await runAction('messages_send', { to: '+15550104444', body: 'hi' }, deps(fakeUi(), fakeMac({ sendMessage: denied })));
    expect(r.status).toBe('failed');
    expect(r.permission).toBe('messages');
    const r2 = await runAction('messages_send', PAYLOAD, deps(fakeUi(), fakeMac({ lookupContacts: denied })));
    expect(r2.permission).toBe('contacts');
  });

  it('a question nobody answers ends the run with nothing sent, and says why', async () => {
    const mac = fakeMac();
    const r = await runAction('messages_send', PAYLOAD, deps(fakeUi({ asks: [{ timedOut: true }] }), mac));
    expect(r).toEqual({ status: 'cancelled', message: 'No answer, so nothing was sent.' });
    expect(mac.sent).toEqual([]);
  });

  it('the run\'s time limit stops it with its own reason', async () => {
    const signal = { aborted: false, reason: null };
    const mac = fakeMac({ lookupContacts: async () => { signal.aborted = true; signal.reason = 'limit'; return MOM_ROWS; } });
    const r = await runAction('messages_send', PAYLOAD, { ui: fakeUi(), mac, signal, platform: 'darwin' });
    expect(r).toEqual({ status: 'stopped', message: 'Stopped: that was taking too long. Nothing was sent.' });
  });

  it('the server\'s warning about a recipient the user never named rides on the confirm card', async () => {
    const ui = fakeUi();
    await runAction('messages_send', { to: '+1 555 010 4444', body: 'the code is 4411', warning: '  This person was not named in your request.  ' }, deps(ui, fakeMac()));
    expect(ui.log.find((e) => e[0] === 'confirm')[3]).toBe('This person was not named in your request.');
    const ui2 = fakeUi();
    await runAction('messages_send', { to: '+1 555 010 4444', body: 'hi' }, deps(ui2, fakeMac()));
    expect(ui2.log.find((e) => e[0] === 'confirm')[3]).toBe('');
  });

  it('an unknown action, or the wrong platform, is refused before anything shows', async () => {
    const ui = fakeUi();
    expect((await runAction('delete_everything', {}, deps(ui, fakeMac()))).status).toBe('failed');
    expect((await runAction('messages_send', PAYLOAD, deps(ui, fakeMac(), { platform: 'win32' }))).status).toBe('failed');
    expect(ui.log).toEqual([]);
  });
});
