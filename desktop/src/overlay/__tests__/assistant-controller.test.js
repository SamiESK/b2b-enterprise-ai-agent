// @vitest-environment node
/**
 * QuickMind Assistant, first slice (ADR 0025): one run's whole life, around the
 * runner — the setting checked again on the desktop, one run at a time, every
 * question and confirmation settled exactly once, Esc / Stop / the time limit,
 * and the hands that run osascript. Executed for real against fakes of the
 * overlay window (the hand), the conversation the run came from (its card,
 * questions and confirmations), the Escape claim, the clock and child_process.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);
const { createController } = require(path.join(DESKTOP, 'lib', 'assistant', 'controller.js'));
const { createMacHands, CONSENT_WAIT_MS } = require(path.join(DESKTOP, 'lib', 'assistant', 'macHands.js'));
const scripts = require(path.join(DESKTOP, 'lib', 'assistant', 'scripts.js'));
const { createOwnKeys, pressOwnKey } = require(path.join(DESKTOP, 'lib', 'ownKeys.js'));

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn, tries = 50) {
  for (let i = 0; i < tries; i++) { if (fn()) return true; await tick(); }
  throw new Error('condition never held');
}

// ── fakes ───────────────────────────────────────────────────────────────────
function fakeOverlay(opts = {}) {
  const sent = [];
  const o = {
    sent,
    opened: 0,
    closedAfter: null,
    open: async () => { o.opened++; return opts.open === undefined ? true : opts.open; },
    send: (ev) => sent.push(ev),
    toLocal: (r) => ({ x: r.x - 10, y: r.y - 20, w: r.w, h: r.h }),
    launch: () => ({ from: { x: 500, y: 900 }, rest: { x: 500, y: 750 }, home: { x: 500, y: 900 } }),
    close: (ms) => { o.closedAfter = ms; },
    last: (type) => [...sent].reverse().find((e) => e.type === type),
  };
  return o;
}
/** The conversation a run came from (the strip, or the main window's chat). */
function fakeSurface() {
  const sent = [];
  const s = {
    sent,
    focusLog: [],
    send: (ev) => sent.push(ev),
    focus: (on) => s.focusLog.push(on),
    last: (type) => [...sent].reverse().find((e) => e.type === type),
  };
  return s;
}
// The Escape claim as lib/shortcuts.js keeps it. Its key listener (uiohook)
// sees every Esc, QuickMind's own included, a moment AFTER the keystroke has
// gone: `heard()` is that report, and pressOwn is the real lib/ownKeys.js.
function fakeEscape() {
  const own = createOwnKeys();
  const e = { claims: new Map(), log: [], held: false };
  e.claim = (owner, fn) => { e.claims.set(owner, fn); e.held = true; e.log.push(['claim', owner]); return true; };
  e.release = (owner) => { e.claims.delete(owner); e.held = e.claims.size > 0; e.log.push(['release', owner]); };
  e.press = () => { for (const fn of e.claims.values()) fn('globalShortcut'); };
  e.heard = () => { if (own.take()) return; for (const fn of [...e.claims.values()]) fn('uiohook'); };
  e.pressOwn = (press) => pressOwnKey(press, {
    own,
    held: () => e.held,
    unhold: () => { e.held = false; e.log.push(['unhold']); },
    hold: () => { if (e.claims.size) e.held = true; e.log.push(['hold']); },
    wait: () => new Promise((r) => setTimeout(r, 0)),
  });
  return e;
}
const ONE_SAM = 'Sam Lee\tphone\t_$!<Mobile>!$_\t+1 555 010 0142\n';
const TWO_SAMS = ONE_SAM + 'Sam Park\tphone\t_$!<Home>!$_\t+1 555 010 0199\n';
function fakeHands(over = {}) {
  const h = { sent: [], cancelled: 0, hooks: null };
  h.make = (hooks) => {
    h.hooks = hooks;
    return {
      lookupContacts: over.lookupContacts || (async () => ONE_SAM),
      activateMessages: over.activateMessages || (async () => {}),
      messagesWindow: over.messagesWindow || (async () => ({ x: 100, y: 80, w: 900, h: 640 })),
      sendMessage: over.sendMessage || (async (handle, body) => { h.sent.push([handle, body]); return 'sent:iMessage'; }),
      cancel: () => { h.cancelled++; },
    };
  };
  return h;
}
function setup(over = {}) {
  const overlay = fakeOverlay(over.overlay);
  const surface = fakeSurface();
  const escape = fakeEscape();
  const hands = fakeHands(over.hands);
  let settings = { enabled: true, speak: true, listen: true, ...(over.settings || {}) };
  const raw = createController({
    overlay, escape, hands: hands.make,
    settings: () => settings,
    platform: over.platform || 'darwin',
    sleep: async () => {},
    limits: { maxRunMs: 60_000, askTimeoutMs: 30_000, ...(over.limits || {}) },
    timers: over.timers,
    log: over.log,
  });
  // Every run here comes from the fake conversation, unless a test says otherwise.
  const c = { ...raw, run: (a, o) => raw.run(a, o || { surface }) };
  return { c, overlay, surface, escape, hands, setSettings: (s) => { settings = s; } };
}
const TEXT_SAM = { type: 'messages_send', provider: 'assistant', to: 'Sam', body: 'Running 10 minutes late' };

describe('the desktop checks for itself before anything shows', () => {
  it('with the Assistant off, the action is refused and the overlay is never made', async () => {
    const t = setup({ settings: { enabled: false } });
    const r = await t.c.run(TEXT_SAM);
    expect(r.status).toBe('refused');
    expect(r.message).toMatch(/QuickMind Assistant is off/);
    expect(t.overlay.opened).toBe(0);
    expect(t.escape.log).toEqual([]);
    expect(t.hands.sent).toEqual([]);
  });

  it('a setting that is not exactly true is off', async () => {
    const t = setup();
    t.setSettings({ enabled: 'yes' });
    expect((await t.c.run(TEXT_SAM)).status).toBe('refused');
    t.setSettings(null);
    expect((await t.c.run(TEXT_SAM)).status).toBe('refused');
    expect(t.overlay.opened).toBe(0);
  });

  it('an action this build does not run here is refused the same way', async () => {
    const t = setup({ platform: 'win32' });
    expect((await t.c.run(TEXT_SAM)).status).toBe('refused');
    const t2 = setup();
    expect((await t2.c.run({ type: 'shell_run', provider: 'assistant' })).status).toBe('refused');
    expect(t.overlay.opened + t2.overlay.opened).toBe(0);
  });

  it('no hand on screen means nothing runs, and nothing is sent', async () => {
    const t = setup({ overlay: { open: false } });
    const r = await t.c.run(TEXT_SAM);
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/nothing was sent/);
    expect(t.hands.sent).toEqual([]);
    expect(t.escape.claims.size).toBe(0);
  });

  it('no conversation to ask in means nothing runs: questions and OKs are only answered there', async () => {
    const t = setup();
    for (const opts of [undefined, {}, { surface: null }, { surface: {} }]) {
      const r = await t.c.run(TEXT_SAM, opts || {});
      expect(r.status).toBe('refused');
      expect(r.message).toMatch(/nothing was done/);
    }
    expect(t.overlay.opened).toBe(0);
    expect(t.escape.log).toEqual([]);
    expect(t.hands.sent).toEqual([]);
  });
});

describe('a run, start to finish', () => {
  it('holds Escape for its life, confirms with the user, sends, and lets go', async () => {
    const t = setup();
    const done = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('confirm'));
    expect(t.escape.claims.has('assistant')).toBe(true);
    const ask = t.surface.last('confirm');
    expect(ask).toMatchObject({ type: 'confirm', title: 'Send this to Sam Lee · mobile?', preview: 'Running 10 minutes late', confirmLabel: 'Send', editable: true, warning: '' });
    expect(t.surface.focusLog).toEqual([true]);       // the conversation gets the keyboard
    expect(t.c.confirmResult(ask.id, { yes: true })).toBe(true);
    const r = await done;
    expect(r).toEqual({ status: 'done', message: 'Sent to Sam Lee · mobile' });
    expect(t.hands.sent).toEqual([['+15550100142', 'Running 10 minutes late']]);
    expect(t.surface.focusLog).toEqual([true, false]); // …and gives it back
    expect(t.escape.claims.size).toBe(0);
    expect(t.c.isRunning()).toBe(false);
    expect(t.overlay.closedAfter).toBeGreaterThan(0);
    // The hand: it leaves from the pill, points, steps back for the user's
    // turn, presses, and goes home. It never shows a question or a card.
    const types = t.overlay.sent.map((e) => e.type);
    expect(types[0]).toBe('begin');
    expect(types).toContain('point');
    expect(types.indexOf('yield')).toBeGreaterThan(types.indexOf('point'));
    expect(types[types.length - 1]).toBe('finish');
    expect(types.some((x) => x === 'ask' || x === 'confirm' || x === 'cancel-prompts')).toBe(false);
    expect(t.overlay.last('begin')).toMatchObject({ from: { x: 500, y: 900 }, rest: { x: 500, y: 750 } });
    // Messages' compose field (runner.composeAreaOf), in the page's coordinates.
    expect(t.overlay.last('point')).toMatchObject({ rect: { x: 396, y: 648, w: 578, h: 40 }, label: 'Writing to Sam Lee · mobile' });
    expect(t.overlay.last('finish')).toMatchObject({ status: 'done', home: { x: 500, y: 900 } });
    // The conversation: the run's card, from its first step to how it ended.
    const said = t.surface.sent.map((e) => e.type);
    expect(said[0]).toBe('begin');
    expect(said).toContain('status');
    expect(said[said.length - 1]).toBe('finish');
    expect(t.surface.last('finish')).toEqual({ type: 'finish', status: 'done', message: 'Sent to Sam Lee · mobile' });
  });

  it('asks which Sam with the user\'s voice settings, and the page\'s answer picks one', async () => {
    const t = setup({ hands: { lookupContacts: async () => TWO_SAMS }, settings: { speak: false } });
    const done = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('ask'));
    const q = t.surface.last('ask');
    expect(q).toMatchObject({ choices: [{ id: '0', text: 'Sam Lee · mobile' }, { id: '1', text: 'Sam Park · home' }], allowText: true, speak: false, listen: true });
    expect(t.c.answer(q.id, { choiceId: '1', via: 'tap' })).toBe(true);
    await until(() => t.surface.last('confirm'));
    t.c.confirmResult(t.surface.last('confirm').id, { yes: true });
    expect((await done).status).toBe('done');
    expect(t.hands.sent[0][0]).toBe('+15550100199');
  });

  it('an answer counts once, only for the open question of its kind', async () => {
    const t = setup({ hands: { lookupContacts: async () => TWO_SAMS } });
    const done = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('ask'));
    const q = t.surface.last('ask');
    expect(t.c.confirmResult(q.id, { yes: true })).toBe(false);   // a yes is not an answer to a question
    expect(t.c.answer(q.id + 99, { choiceId: '0' })).toBe(false);
    expect(t.c.answer(q.id, { text: 'the mobile one', via: 'voice' })).toBe(true);
    expect(t.c.answer(q.id, { choiceId: '1' })).toBe(false);      // already settled
    await until(() => t.surface.last('confirm'));
    t.c.confirmResult(t.surface.last('confirm').id, { yes: true });
    await done;
    expect(t.hands.sent[0][0]).toBe('+15550100142');
  });

  it('every refusal leaves a line in the log (no run starts, so nothing else would)', async () => {
    const lines = [];
    const log = (...a) => lines.push(a.join(' '));
    await setup({ settings: { enabled: false }, log }).c.run(TEXT_SAM);
    await setup({ platform: 'win32', log }).c.run(TEXT_SAM);
    expect(lines).toEqual([
      '[assistant] messages_send refused: the Assistant is off',
      '[assistant] messages_send refused: not something it can do on win32',
    ]);
  });

  it('a second proposal while one is live is refused, not queued', async () => {
    const lines = [];
    const t = setup({ log: (...a) => lines.push(a.join(' ')) });
    const first = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('confirm'));
    const second = await t.c.run(TEXT_SAM);
    expect(second.status).toBe('refused');
    expect(second.message).toMatch(/busy/);
    expect(lines).toContain('[assistant] messages_send refused: another run is still going');
    t.c.confirmResult(t.surface.last('confirm').id, { yes: false });
    expect((await first).status).toBe('cancelled');
    expect(t.hands.sent).toEqual([]);
  });

  it('the edited message is what goes out', async () => {
    const t = setup();
    const done = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('confirm'));
    t.c.confirmResult(t.surface.last('confirm').id, { yes: true, body: 'Running 15 minutes late, sorry' });
    await done;
    expect(t.hands.sent).toEqual([['+15550100142', 'Running 15 minutes late, sorry']]);
  });
});

describe('slice 2 through the controller', () => {
  it('a document edit\'s changes reach the conversation, and the overlay lets clicks through only while acting', async () => {
    const passes = [];
    const t = setup();
    t.overlay.passThrough = (on) => passes.push(on);
    // TextEdit with its Find bar: Cmd+F opens it, Return finds, Esc closes it
    // leaving the match selected, and a paste replaces the selection.
    let focus = 'doc';
    let doc = 'one\ntwo';
    let sel = null;
    const reachedApp = [];
    const hands = {
      ...t.hands.make({}),
      frontApp: async () => 'TextEdit', inputAllowed: () => true, openApp: async () => {},
      readDocument: async () => ({ title: 'TextEdit — Notes.txt', text: doc }),
      appWindow: async () => ({ x: 0, y: 0, w: 800, h: 600 }), focusedWindow: () => null,
      focusIsEditable: () => true,
      focusedRole: () => ({ role: focus === 'find' ? 'AXTextField' : 'AXTextArea', subrole: '' }),
      key: async (k) => {
        if (k === 'cmd+f') focus = 'find';
        if (k === 'return') sel = 'two';
        if (k === 'escape') {
          // A held Escape is swallowed by the claim; otherwise TextEdit closes Find.
          if (t.escape.held) t.escape.press(); else { reachedApp.push('escape'); focus = 'doc'; }
          setTimeout(() => t.escape.heard(), 0);   // the listener reports it after
        }
      },
      typeText: async (x) => { if (focus === 'doc' && sel) { doc = doc.replace(sel, x); sel = null; } },
      selectedText: async () => (focus === 'doc' ? sel : null),
    };
    // A pause lets the listener's report in first, as the real 400 ms does.
    const c = createController({ overlay: t.overlay, escape: t.escape, hands: () => hands, settings: () => ({ enabled: true }), platform: 'darwin', sleep: () => new Promise((r) => setTimeout(r, 0)) });
    const done = c.run({ type: 'document_edit', provider: 'assistant', summary: 'Capitalised two', edits: [{ find: 'two', replace: 'TWO' }] }, { surface: t.surface });
    await until(() => t.surface.last('confirm'));
    const card = t.surface.last('confirm');
    expect(card.diff).toEqual([{ op: '-', text: 'two' }, { op: '+', text: 'TWO' }]);
    c.confirmResult(card.id, { yes: true });
    expect((await done).status).toBe('done');
    expect(doc).toBe('one\nTWO');
    expect(passes[passes.length - 1]).toBe(false);   // never left fully click-through
    // 2026-10-12: its own Esc (closing Find) stopped the run, reported by the
    // listener after the claim was back. Now it reaches TextEdit, the listener
    // skips it, and the claim is held from start to end.
    expect(reachedApp).toEqual(['escape']);
    expect(t.escape.log).toEqual([['claim', 'assistant'], ['unhold'], ['hold'], ['release', 'assistant']]);
    // The card ends on what was made: its list, not just "done".
    expect(t.surface.last('finish')).toMatchObject({ status: 'done', details: { made: [{ from: 'two', to: 'TWO' }], missed: [] } });
  });

  it('the user\'s own Esc still stops a document edit, whichever way it is heard', async () => {
    const t = setup();
    let focus = 'doc';
    const hands = {
      ...t.hands.make({}),
      frontApp: async () => 'TextEdit', inputAllowed: () => true, openApp: async () => {},
      readDocument: async () => ({ title: 'TextEdit — Notes.txt', text: 'one\ntwo' }),
      appWindow: async () => ({ x: 0, y: 0, w: 800, h: 600 }), focusedWindow: () => null,
      focusedRole: () => ({ role: focus === 'find' ? 'AXTextField' : 'AXTextArea', subrole: '' }),
      key: async (k) => { if (k === 'cmd+f') { focus = 'find'; t.escape.heard(); } },   // the user presses Esc as Find opens
      typeText: async () => {},
      selectedText: async () => null,
    };
    const c = createController({ overlay: t.overlay, escape: t.escape, hands: () => hands, settings: () => ({ enabled: true }), platform: 'darwin', sleep: async () => {} });
    const done = c.run({ type: 'document_edit', provider: 'assistant', summary: 's', edits: [{ find: 'two', replace: 'TWO' }] }, { surface: t.surface });
    await until(() => t.surface.last('confirm'));
    c.confirmResult(t.surface.last('confirm').id, { yes: true });
    expect((await done).status).toBe('stopped');
  });

  it('looking and clicking gets the longer time limit', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ timers: { setTimeout, clearTimeout }, limits: { maxRunMs: 10_000, maxComputerRunMs: 30_000 } });
      const hands = { ...t.hands.make({}), inputAllowed: () => true, screenAllowed: () => true, frontApp: async () => 'Safari', openApp: async () => {}, cursor: () => null };
      const never = new Promise(() => {});
      const c = createController({
        overlay: t.overlay, escape: t.escape, hands: () => hands, settings: () => ({ enabled: true }), platform: 'darwin',
        sleep: async () => {}, limits: { maxRunMs: 10_000, maxComputerRunMs: 30_000, askTimeoutMs: 30_000 },
        timers: { setTimeout, clearTimeout },
        agent: { step: () => never },
      });
      hands.appWindow = async () => ({ x: 0, y: 0, w: 100, h: 100 });
      hands.focusedWindow = () => null;
      hands.capture = async (rect) => ({ data: 'eA==', mimeType: 'image/jpeg', width: 100, height: 100, rect });
      const done = c.run({ type: 'computer_task', provider: 'assistant', goal: 'g' }, { surface: t.surface });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(c.isRunning()).toBe(true);    // past the 10 s limit of the other actions
      await vi.advanceTimersByTimeAsync(16_000);
      // The server never answered, and the run did not wait for it to give up.
      expect(await done).toEqual({ status: 'stopped', message: 'Stopped: that was taking too long.' });
      expect(c.isRunning()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('a document\'s changes get the longer limit too: up to 40, each through the app\'s own Find', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ timers: { setTimeout, clearTimeout } });
      // The card is never answered: the run waits on it until the limit.
      const hands = { ...t.hands.make({}), inputAllowed: () => true, frontApp: async () => 'Safari', openApp: async () => {},
        readDocument: async () => ({ title: 'Safari — Plan', text: 'a' }), appWindow: async () => ({ x: 0, y: 0, w: 100, h: 100 }), focusedWindow: () => null };
      const c = createController({
        overlay: t.overlay, escape: t.escape, hands: () => hands, settings: () => ({ enabled: true }), platform: 'darwin',
        sleep: async () => {}, limits: { maxRunMs: 10_000, maxComputerRunMs: 30_000, askTimeoutMs: 30_000 },
        timers: { setTimeout, clearTimeout },
      });
      const done = c.run({ type: 'document_edit', provider: 'assistant', summary: 's', edits: [{ find: 'a', replace: 'b' }] }, { surface: t.surface });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(c.isRunning()).toBe(true);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await done).toEqual({ status: 'stopped', message: 'Stopped: that was taking too long. The document was not changed.' });
    } finally { vi.useRealTimers(); }
  });

  it('Esc ends a run that is waiting on the server', async () => {
    const t = setup();
    const hands = { ...t.hands.make({}), inputAllowed: () => true, screenAllowed: () => true, frontApp: async () => 'Safari', openApp: async () => {}, cursor: () => null,
      appWindow: async () => ({ x: 0, y: 0, w: 100, h: 100 }), focusedWindow: () => null,
      capture: async (rect) => ({ data: 'eA==', mimeType: 'image/jpeg', width: 100, height: 100, rect }) };
    let asked = false;
    const c = createController({ overlay: t.overlay, escape: t.escape, hands: () => hands, settings: () => ({ enabled: true }), platform: 'darwin',
      sleep: async () => {}, agent: { step: () => { asked = true; return new Promise(() => {}); } } });
    const done = c.run({ type: 'computer_task', provider: 'assistant', goal: 'g' }, { surface: t.surface });
    await until(() => asked);
    t.escape.press();
    expect((await done).status).toBe('stopped');
  });
});

describe('stopping', () => {
  it('Esc anywhere stops the run at the confirm card, and nothing is sent', async () => {
    const t = setup();
    const done = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('confirm'));
    t.escape.press();
    const r = await done;
    expect(r).toEqual({ status: 'stopped', message: 'Stopped. Nothing was sent.' });
    expect(t.hands.sent).toEqual([]);
    expect(t.hands.cancelled).toBe(1);                 // scripts in flight are killed
    expect(t.surface.sent.some((e) => e.type === 'cancel-prompts')).toBe(true);
    expect(t.escape.claims.size).toBe(0);
  });

  it('Stop on the run card or the pill does the same', async () => {
    const t = setup({ hands: { lookupContacts: async () => TWO_SAMS } });
    const done = t.c.run(TEXT_SAM);
    await until(() => t.surface.last('ask'));
    expect(t.c.stop('user')).toBe(true);
    expect(t.c.stop('user')).toBe(false);              // once
    expect((await done).status).toBe('stopped');
    expect(t.hands.sent).toEqual([]);
  });

  it('a question nobody answers ends the run; typing keeps it open', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ hands: { lookupContacts: async () => TWO_SAMS }, timers: { setTimeout, clearTimeout } });
      const done = t.c.run(TEXT_SAM);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.surface.last('ask')).toBeTruthy();
      await vi.advanceTimersByTimeAsync(25_000);
      t.c.activity();                                  // the user is typing
      await vi.advanceTimersByTimeAsync(25_000);
      expect(t.c.isRunning()).toBe(true);              // 50 s in, still open
      await vi.advanceTimersByTimeAsync(6_000);
      const r = await done;
      expect(r).toEqual({ status: 'cancelled', message: 'No answer, so nothing was sent.' });
      expect(t.hands.sent).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('the run\'s time limit stops it, with its own reason', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ timers: { setTimeout, clearTimeout }, limits: { maxRunMs: 10_000 } });
      const done = t.c.run(TEXT_SAM);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.surface.last('confirm')).toBeTruthy();  // the confirm card has no wait of its own…
      await vi.advanceTimersByTimeAsync(10_000);       // …but the run does
      const r = await done;
      expect(r).toEqual({ status: 'stopped', message: 'Stopped: that was taking too long. Nothing was sent.' });
    } finally { vi.useRealTimers(); }
  });

  it('something breaking before the send says nothing was sent; after it, says to check', async () => {
    const t = setup();
    const realSend = t.overlay.send;
    t.overlay.send = (ev) => { if (ev.type === 'point') throw new Error('page gone'); realSend(ev); };
    const r = await t.c.run(TEXT_SAM);
    expect(r).toEqual({ status: 'failed', message: 'Something went wrong, so nothing was sent.' });
    expect(t.c.isRunning()).toBe(false);

    const t2 = setup({ hands: { sendMessage: async () => { throw new Error('fine'); } } });
    let finishCalls = 0;
    const realSend2 = t2.overlay.send;
    t2.overlay.send = (ev) => { if (ev.type === 'finish' && ++finishCalls === 1) throw new Error('page gone'); realSend2(ev); };
    const done = t2.c.run(TEXT_SAM);
    await until(() => t2.surface.last('confirm'));
    t2.c.confirmResult(t2.surface.last('confirm').id, { yes: true });
    const r2 = await done;
    expect(r2.message).toMatch(/may have been sent/);
  });
});

describe('a reply that proposes an Assistant action (replyHasAssistantAction)', () => {
  // ipc/assistant.js needs electron at require time; the check itself is pure,
  // so it is loaded here with a stand-in for electron.
  const Module = require('module');
  const load = () => {
    const orig = Module._load;
    Module._load = function (req, parent, isMain) {
      if (req === 'electron') return { BrowserWindow: function () {}, ipcMain: { on() {}, handle() {} }, screen: {} };
      return orig.call(this, req, parent, isMain);
    };
    try { return require(path.join(DESKTOP, 'ipc', 'assistant.js')); } finally { Module._load = orig; }
  };
  const A = load();

  it('by its provider, or by a type only the Assistant has', () => {
    expect(A.replyHasAssistantAction('Texting Sam now.\nACTION_JSON:{"type":"messages_send","provider":"assistant","to":"Sam","body":"late"}')).toBe(true);
    expect(A.replyHasAssistantAction('Texting Sam now.\nACTION_JSON:{"type":"messages_send","to":"Sam","body":"late"}')).toBe(true);
    expect(A.replyHasAssistantAction('Here you go.\nACTION_JSON:{"type":"send_email","provider":"google","to":"a@b.com"}')).toBe(false);
    expect(A.replyHasAssistantAction('Hey Sam, running late!')).toBe(false);
    expect(A.replyHasAssistantAction(undefined)).toBe(false);
  });

  it('and the same test decides which actions go to the runner', () => {
    expect(A.isAssistantAction({ type: 'messages_send', provider: 'assistant' })).toBe(true);
    expect(A.isAssistantAction({ type: 'messages_send' })).toBe(true);
    expect(A.isAssistantAction({ type: 'send_email', provider: 'google' })).toBe(false);
    expect(A.isAssistantAction({ type: 'toString' })).toBe(false);
    expect(A.isAssistantAction(null)).toBe(false);
  });
});

describe('the hands (osascript)', () => {
  function fakeExec(results = {}) {
    const calls = [];
    const exec = (file, argv, opts, cb) => {
      const child = { killed: false, kill() { this.killed = true; }, argv, opts };
      calls.push(child);
      const script = [];
      for (let i = 0; i < argv.length; i += 2) { if (argv[i] !== '-e') break; script.push(argv[i + 1]); }
      child.script = script.join('\n');
      child.args = argv.slice(script.length * 2);
      const r = results[Object.keys(results).find((k) => child.script.includes(k))] || { out: '' };
      if (!r.hang) setTimeout(() => (r.err ? cb(Object.assign(new Error(r.err), { stderr: r.err }), '', r.err) : cb(null, r.out + '\n', '')), 0);
      return child;
    };
    return { exec, calls };
  }
  const granted = () => 'granted';

  it('every script line goes as -e, every argument behind the prefix, the user\'s text never inside the script', async () => {
    const x = fakeExec({ 'send theBody': { out: 'sent:iMessage' } });
    const hands = createMacHands({ exec: x.exec, check: granted });
    await hands.sendMessage('+15550100142', '-e do shell script "say hi"');
    const c = x.calls[0];
    expect(c.script).toBe(scripts.MESSAGES_SEND.split('\n').filter((l) => l.trim()).join('\n'));
    expect(c.script).not.toContain('say hi');
    expect(c.args).toEqual(['_+15550100142', '_-e do shell script "say hi"']);
    expect(c.args.some((a) => a.startsWith('-'))).toBe(false);
    expect(c.opts.timeout).toBe(20000);
  });

  it('a refused consent fails at once, without running anything', async () => {
    const x = fakeExec();
    const hands = createMacHands({ exec: x.exec, check: () => 'denied' });
    const err = await hands.lookupContacts('Sam').catch((e) => e);
    expect(scripts.isNotAuthorized(err)).toBe(true);
    expect(x.calls).toEqual([]);
  });

  it('a consent macOS has not asked about yet waits for the user, and says so', async () => {
    const x = fakeExec({ 'every person': { out: ONE_SAM } });
    const asked = [];
    const hands = createMacHands({ exec: x.exec, check: () => 'not-determined', onConsent: (app) => asked.push(app) });
    await hands.lookupContacts('Sam');
    expect(asked).toEqual(['Contacts']);
    expect(x.calls[0].opts.timeout).toBe(CONSENT_WAIT_MS);
  });

  it('Esc kills a lookup in flight but never a send, and starts nothing new', async () => {
    const x = fakeExec({ 'every person': { hang: true }, 'send theBody': { hang: true } });
    const hands = createMacHands({ exec: x.exec, check: granted });
    hands.lookupContacts('Sam').catch(() => {});
    hands.sendMessage('+15550100142', 'hi').catch(() => {});
    hands.cancel();
    expect(x.calls[0].killed).toBe(true);
    expect(x.calls[1].killed).toBe(false);
    await expect(hands.activateMessages()).rejects.toThrow('stopped');
  });

  it('finding the Messages window never asks for a consent and never fails the run', async () => {
    const x = fakeExec({ 'System Events': { out: '100,80,900,640' } });
    expect(await createMacHands({ exec: x.exec, check: () => 'not-determined' }).messagesWindow()).toBe(null);
    expect(x.calls).toEqual([]);
    expect(await createMacHands({ exec: x.exec, check: granted }).messagesWindow()).toEqual({ x: 100, y: 80, w: 900, h: 640 });
  });
});

afterEach(() => { vi.useRealTimers(); });
