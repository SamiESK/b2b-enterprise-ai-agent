/**
 * QuickMind Assistant in the conversation (ADR 0025): the run card under the
 * answer (src/shared/assistant-run.js) and what drives it in the strip and the
 * main window's chat (src/shared/assistant-surface.js).
 *
 * 2026-10-11: the Assistant felt like its own separate thing: a tab at the top
 * of the screen and cards by the hand, while the pill sat idle. Its questions,
 * confirmations and outcome now live where the conversation is; the overlay
 * only draws the hand (assistant-overlay-page.test.js).
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAssistantRun, buddySvg } from '../../shared/assistant-run.js';
import { createAssistantSurface } from '../../shared/assistant-surface.js';

beforeEach(() => { document.body.innerHTML = ''; });

const SAMS = { id: 7, question: '2 contacts match “Sam”. Which one gets it?', choices: [{ id: '0', text: 'Sam Lee · mobile' }, { id: '1', text: 'Sam Park · home' }], allowText: true };
const SEND = { id: 9, title: 'Send this to Sam Lee · mobile?', preview: 'Running 10 minutes late', confirmLabel: 'Send', editable: true, warning: '' };

function mounted(opts) {
  const run = createAssistantRun(opts);
  document.body.appendChild(run.el);
  return run;
}
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
// The head line fades between steps (run-card.js head): the new words land 110 ms later.
const settled = () => new Promise((r) => setTimeout(r, 130));
const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text);

describe('the run card', () => {
  it('Buddy takes the spinner\'s place, the head says the step, and Stop stops', async () => {
    const onStop = vi.fn();
    const run = mounted({ onStop });
    expect(run.el.classList.contains('qmrun--assistant')).toBe(true);
    expect(run.el.querySelector('.qmrun-st .qmbuddy')).toBeTruthy();
    expect(run.el.querySelector('.qmac-spin')).toBe(null);
    run.status({ label: 'Opening Messages', face: 'work' });
    await settled();
    expect(run.el.querySelector('.qmrun-txt').textContent).toBe('Opening Messages');
    click(run.el.querySelector('.qmrun-stop'));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('a question: a tap on a choice answers it, once, in the shape the controller reads', async () => {
    const run = mounted();
    const reply = vi.fn();
    run.ask(SAMS, reply);
    expect(run.waiting).toBe(true);
    await settled();
    expect(run.el.querySelector('.qmrun-txt').textContent).toBe('Your turn');
    const choice = btn(run.el, 'Sam Park · home');
    click(choice);
    click(choice);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith({ choiceId: '1', via: 'tap' });
    expect(run.waiting).toBe(false);
    expect(run.el.textContent).toContain('You said: Sam Park · home');
  });

  it('a question: a typed answer works, and typing tells main the user is still there', () => {
    const run = mounted();
    const reply = vi.fn();
    const onActivity = vi.fn();
    run.ask({ ...SAMS, onActivity }, reply);
    const input = run.el.querySelector('.qmast-input');
    input.value = 'the mobile one';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('input'));
    expect(onActivity).toHaveBeenCalledTimes(1);   // once a second at most
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(reply).toHaveBeenCalledWith({ text: 'the mobile one', via: 'text' });
  });

  it('a spoken answer goes through the same door, and the mic shows it is listening', () => {
    const run = mounted();
    const reply = vi.fn();
    const pid = run.ask(SAMS, reply);
    run.voiceState(pid, 'listening', { level: 0.05 });
    expect(run.el.querySelector('.qmast-mic').classList.contains('on')).toBe(true);
    expect(run.el.querySelector('.qmast-hint').textContent).toBe('Listening, just say it');
    expect(run.answerPrompt(pid, { text: 'Sam Lee', via: 'voice' }, 'Sam Lee')).toBe(true);
    expect(run.answerPrompt(pid, { text: 'again', via: 'voice' }, 'again')).toBe(false);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith({ text: 'Sam Lee', via: 'voice' });
  });

  it('a confirmation shows exactly what goes, the warning, and its button; Send says yes with the message', () => {
    const run = mounted();
    const reply = vi.fn();
    run.confirm({ ...SEND, warning: 'This person was not named in your request.' }, reply);
    expect(run.el.querySelector('.qmac-ctitle').textContent).toBe('Send this to Sam Lee · mobile?');
    expect(run.el.querySelector('.qmac-quote').textContent).toBe('Running 10 minutes late');
    expect(run.el.querySelector('.aef-warn').textContent).toBe('This person was not named in your request.');
    expect(run.el.querySelector('.qmast-keys').textContent).toBe('Enter to send · Esc stops');
    expect(run.confirming).toBe(true);
    click(btn(run.el, 'Send'));
    expect(reply).toHaveBeenCalledWith({ yes: true, body: 'Running 10 minutes late' });
    expect(run.waiting).toBe(false);
  });

  it('Edit sends the edited message; Don’t send says no', () => {
    const run = mounted();
    const reply = vi.fn();
    run.confirm(SEND, reply);
    click(btn(run.el, 'Edit'));
    run.el.querySelector('textarea').value = 'Running 15 minutes late, sorry';
    click(btn(run.el, 'Send'));
    expect(reply).toHaveBeenCalledWith({ yes: true, body: 'Running 15 minutes late, sorry' });

    const run2 = mounted();
    const no = vi.fn();
    run2.confirm({ ...SEND, id: 10 }, no);
    click(btn(run2.el, 'Don’t send'));
    expect(no).toHaveBeenCalledWith({ yes: false });
  });

  it('a document change shows what changes, line by line, and Replace says yes without a body', () => {
    const run = mounted();
    const reply = vi.fn();
    run.confirm({ id: 11, title: 'Make these changes to “Notes.txt”?', preview: 'Capitalised two', confirmLabel: 'Replace', editable: false,
      diff: [{ op: ' ', text: 'one' }, { op: '-', text: 'two' }, { op: '+', text: 'TWO' }, { op: '~', text: '…' }] }, reply);
    const rows = [...run.el.querySelectorAll('.qmac-dl')];
    expect(rows.map((r) => r.className)).toEqual(['qmac-dl qmac-rem', 'qmac-dl qmac-add', 'qmac-dl qmac-more']);
    expect(run.el.querySelector('.qmac-csub').textContent).toBe('Capitalised two');
    expect(run.el.querySelector('textarea')).toBe(null);
    click(btn(run.el, 'Replace'));
    expect(reply).toHaveBeenCalledWith({ yes: true });
  });

  it('a stop closes every open question and confirmation without answering it', () => {
    const run = mounted();
    const a = vi.fn();
    const c = vi.fn();
    run.ask(SAMS, a);
    run.confirm(SEND, c);
    run.cancelPrompts();
    expect(run.waiting).toBe(false);
    expect(a).not.toHaveBeenCalled();
    expect(c).not.toHaveBeenCalled();
    expect(run.el.querySelectorAll('.qmast-row button').length).toBe(0);
  });

  it('it ends on its outcome, with Buddy\'s face for it, and no Stop', () => {
    const run = mounted();
    run.finish({ status: 'done', message: 'Sent to Sam Lee · mobile' });
    expect(run.finished).toBe(true);
    expect(run.el.querySelector('.qmrun-txt').textContent).toBe('Sent to Sam Lee · mobile');
    expect(run.el.dataset.status).toBe('done');
    expect(run.el.querySelector('.qmrun-stop')).toBe(null);
    expect(run.el.querySelector('.qmbuddy--happy')).toBeTruthy();
    const stopped = mounted();
    stopped.finish({ status: 'stopped', message: 'Stopped. Nothing was sent.' });
    expect(stopped.el.querySelector('.qmbuddy--stopped')).toBeTruthy();
  });

  it('it ends with what it changed and what it could not, open when something is missing (2026-10-12)', () => {
    // A run that made 18 of 26 changes ended on "done" alone, and nobody could tell which were missing.
    const run = mounted();
    run.finish({
      status: 'done',
      message: 'Made 1 of 2 changes to “Plan”. One couldn’t be made; it’s listed below.',
      details: { made: [{ from: '☐ Fix login', to: '☑ Fix login' }], missed: [{ text: '☐ Add export', why: 'Find could not reach it' }] },
    });
    expect(run.el.classList.contains('qmast-over')).toBe(true);   // the outcome may wrap: it is read in full
    const sum = run.el.querySelector('.qmast-sum');
    expect(sum.querySelector('.qmast-sum-head').textContent).toContain('✓ 1 made');
    expect(sum.querySelector('.qmast-sum-head').textContent).toContain('✕ 1 not made');
    const list = sum.querySelector('.qmast-sum-list');
    expect(list.hidden).toBe(false);                               // something is missing: shown at once
    expect([...list.querySelectorAll('.qmast-sum-no .qmast-sum-a')].map((e) => e.textContent)).toEqual(['☐ Add export']);
    expect(list.querySelector('.qmast-sum-no .qmast-sum-b').textContent).toBe('Find could not reach it');
    expect([...list.querySelectorAll('.qmast-sum-ok .qmast-sum-a')].map((e) => e.textContent)).toEqual(['☑ Fix login']);
    click(sum.querySelector('.qmast-sum-head'));
    expect(list.hidden).toBe(true);
    // All made: the count line, folded; and the document's words are text, never markup.
    const all = mounted();
    all.finish({ status: 'done', message: 'Made all 1 changes.', details: { made: [{ from: '<b>x</b>', to: '<img src=x>' }], missed: [] } });
    expect(all.el.querySelector('.qmast-sum-list').hidden).toBe(true);
    expect(all.el.querySelector('.qmast-sum-list img')).toBe(null);
    // Nothing to list: no summary at all.
    const plain = mounted();
    plain.finish({ status: 'done', message: 'Sent to Sam' });
    expect(plain.el.querySelector('.qmast-sum')).toBe(null);
  });

  it('the model\'s words are text, never markup', () => {
    const run = mounted();
    run.ask({ ...SAMS, question: '<img src=x onerror="window.__pwned=1">', choices: [{ id: '0', text: '<b>Sam</b>' }] }, () => {});
    run.confirm({ ...SEND, title: '<script>x</script>', preview: '<img src=y>', warning: '<i>w</i>' }, () => {});
    expect(run.el.querySelector('img')).toBe(null);
    expect(run.el.querySelector('script')).toBe(null);
    expect(run.el.querySelector('.qmast-choices b')).toBe(null);
    expect(run.el.textContent).toContain('<img src=x onerror="window.__pwned=1">');
    expect(buddySvg('"><img src=z>', 16)).not.toMatch(/<img/);
  });
});

describe('the run in a conversation window (assistant-surface)', () => {
  function surface(extra = {}) {
    const calls = [];
    const states = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const api = {
      answer: (id, p) => calls.push(['answer', id, p]),
      confirm: (id, p) => calls.push(['confirm', id, p]),
      activity: () => calls.push(['activity']),
      stop: () => calls.push(['stop']),
    };
    const voice = extra.voice || { speak: async () => {}, listenOnce: async () => null, transcribe: async () => '', stopListening() {}, stopSpeaking() {} };
    const s = createAssistantSurface({ api, mount: extra.mount || ((el) => { host.appendChild(el); return true; }), onState: (x) => states.push(x), voice });
    return { s, calls, states, host };
  }

  it('the run shows as one card in the conversation, and the window learns how it is going', () => {
    const t = surface();
    t.s.event({ type: 'begin' });
    t.s.event({ type: 'status', label: 'Opening Messages', face: 'work' });
    expect(t.host.querySelectorAll('.qmrun--assistant').length).toBe(1);
    expect(t.s.live).toBe(true);
    expect(t.states[t.states.length - 1]).toMatchObject({ live: true, waiting: false, label: 'Opening Messages', face: 'work' });
    t.s.event({ type: 'ask', ...SAMS, speak: false, listen: false });
    expect(t.states[t.states.length - 1]).toMatchObject({ waiting: true, turn: true, face: 'ask' });
    click(btn(t.host, 'Sam Lee · mobile'));
    expect(t.calls).toEqual([['answer', 7, { choiceId: '0', via: 'tap' }]]);
    t.s.event({ type: 'confirm', ...SEND });
    click(btn(t.host, 'Send'));
    expect(t.calls[1]).toEqual(['confirm', 9, { yes: true, body: 'Running 10 minutes late' }]);
    t.s.event({ type: 'finish', status: 'done', message: 'Sent to Sam Lee · mobile' });
    expect(t.states[t.states.length - 1]).toMatchObject({ live: false, done: true, status: 'done', message: 'Sent to Sam Lee · mobile', face: 'happy' });
    expect(t.host.querySelectorAll('.qmrun--assistant').length).toBe(1);   // one card, start to finish
  });

  it('a card the window took down (the strip folding away resets it) goes back under its request before it changes', () => {
    // 2026-10-12: the strip folded away mid-run and its reset emptied the
    // thread; the run's outcome landed on a card nobody could see.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const reattached = [];
    const s = createAssistantSurface({
      api: {}, mount: (el) => { host.appendChild(el); return true; },
      reattach: (el) => { reattached.push(el); host.appendChild(el); return true; },
      onState: () => {}, voice: { speak: async () => {}, listenOnce: async () => null, transcribe: async () => '', stopListening() {}, stopSpeaking() {} },
    });
    s.event({ type: 'begin' });
    const card = s.card;
    host.replaceChildren();                       // the reset
    expect(card.isConnected).toBe(false);
    s.event({ type: 'finish', status: 'done', message: 'Made all 2 changes.', details: { made: [{ from: 'a', to: 'b' }], missed: [] } });
    expect(reattached).toEqual([card]);
    expect(card.isConnected).toBe(true);
    expect(card.querySelector('.qmrun-txt').textContent).toBe('Made all 2 changes.');
    expect(s.card).toBe(card);                    // the strip puts it back again after a rebuild
  });

  it('Enter says yes to a waiting confirmation, but not from a field or a button', () => {
    const t = surface();
    t.s.event({ type: 'begin' });
    t.s.event({ type: 'confirm', ...SEND });
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    const inField = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(inField, 'target', { value: field });
    expect(t.s.keydown(inField)).toBe(false);
    expect(t.calls).toEqual([]);
    const onBody = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(onBody, 'target', { value: document.body });
    expect(t.s.keydown(onBody)).toBe(true);
    expect(t.calls).toEqual([['confirm', 9, { yes: true, body: 'Running 10 minutes late' }]]);
  });

  it('a question is said out loud, then heard: the spoken answer is the answer', async () => {
    const said = [];
    const voice = {
      speak: async (q) => { said.push(q); },
      listenOnce: async (onLevel) => { onLevel(0.2); return new Blob(['x']); },
      transcribe: async (_blob, hints) => { said.push(hints); return 'Sam Park'; },
      stopListening() {}, stopSpeaking() {},
    };
    const t = surface({ voice });
    t.s.event({ type: 'begin' });
    t.s.event({ type: 'ask', ...SAMS, speak: true, listen: true });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(said[0]).toBe(SAMS.question);
    expect(said[1]).toEqual(['Sam Lee', 'mobile', 'Sam Park', 'home']);   // the choices bias the transcript
    expect(t.calls).toEqual([['answer', 7, { text: 'Sam Park', via: 'voice' }]]);
  });

  it('a run that got a card says so once, so its outcome is not said twice', () => {
    const t = surface();
    t.s.event({ type: 'begin' });
    t.s.event({ type: 'finish', status: 'done', message: 'Typed it.' });
    expect(t.s.takeShown()).toBe(true);
    expect(t.s.takeShown()).toBe(false);
    const nowhere = surface({ mount: () => false });
    nowhere.s.event({ type: 'begin' });
    expect(nowhere.s.takeShown()).toBe(false);
  });
});
