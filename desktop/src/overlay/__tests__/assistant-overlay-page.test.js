/**
 * QuickMind Assistant's overlay page (ADR 0025), driven the way main drives
 * it: events in through window.qmAssistant.onEvent. Runs the real
 * assistant-overlay.html and .js.
 *
 * The page only draws the hand: where QuickMind is acting. The run's
 * questions, confirmations and outcome are in the conversation it came from
 * (assistant-run.test.js), and nothing on this page takes the mouse or the
 * keyboard.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const HTML = readFileSync(path.join(D, 'assistant-overlay.html'), 'utf8');
const JS = readFileSync(path.join(D, 'assistant-overlay.js'), 'utf8');
const PRELOAD = readFileSync(path.join(D, 'preload-assistant.js'), 'utf8');

let api;
let emit;
const $ = (id) => document.getElementById(id);

function boot() {
  const body = HTML.slice(HTML.indexOf('<body>') + 6, HTML.indexOf('<script src='));
  document.body.innerHTML = body;
  document.body.className = '';
  api = {
    calls: [],
    onEvent: (cb) => { emit = cb; },
    ready: () => api.calls.push(['ready']),
  };
  window.qmAssistant = api;
  if (!window.requestAnimationFrame) window.requestAnimationFrame = (f) => setTimeout(f, 0);
  new Function(JS)();
}

beforeEach(() => boot());

describe('the overlay page draws the hand, and only the hand', () => {
  it('says ready once it is listening', () => {
    expect(api.calls).toEqual([['ready']]);
  });

  it('takes the screen on begin, and hands it back on finish', () => {
    emit({ type: 'begin', from: { x: 500, y: 900 }, rest: { x: 500, y: 750 } });
    expect(document.body.classList.contains('qa-live')).toBe(true);
    expect($('hand').classList.contains('on')).toBe(true);
    emit({ type: 'finish', status: 'done', home: { x: 500, y: 900 } });
    expect(document.body.classList.contains('qa-live')).toBe(false);
    expect($('hand').style.left).toBe('500px');
  });

  it('rings what it points at, and labels what it is doing', () => {
    emit({ type: 'begin' });
    emit({ type: 'point', rect: { x: 396, y: 648, w: 578, h: 40 }, label: 'Writing to Sam Lee · mobile' });
    expect($('ring').classList.contains('on')).toBe(true);
    expect($('ring').style.left).toBe('392px');
    expect($('labelText').textContent).toBe('Writing to Sam Lee · mobile');
    expect($('label').hidden).toBe(false);
    emit({ type: 'point', rect: null });
    expect($('ring').classList.contains('on')).toBe(false);
  });

  it('the hand arrives quickly for a click, and glides for a step', () => {
    emit({ type: 'point', rect: { x: 10, y: 10, w: 28, h: 28 }, label: 'Clicking “Fix login”', fast: true });
    expect($('hand').classList.contains('fast')).toBe(true);
    emit({ type: 'point', rect: { x: 10, y: 10, w: 400, h: 300 }, label: 'Typing into TextEdit' });
    expect($('hand').classList.contains('fast')).toBe(false);
  });

  it('on the user\'s turn the hand steps back and the ring stays; its next move brings it back', () => {
    emit({ type: 'begin' });
    emit({ type: 'point', rect: { x: 396, y: 648, w: 578, h: 40 }, label: 'Writing to Sam Lee · mobile' });
    emit({ type: 'yield' });
    expect($('hand').classList.contains('away')).toBe(true);
    expect($('ring').classList.contains('on')).toBe(true);
    emit({ type: 'press' });
    expect($('hand').classList.contains('away')).toBe(false);
    emit({ type: 'yield' });
    emit({ type: 'point', rect: { x: 1, y: 1, w: 10, h: 10 } });
    expect($('hand').classList.contains('away')).toBe(false);
  });

  it('a press leaves a ripple at the hand', () => {
    emit({ type: 'press' });
    expect($('rippleHost').querySelectorAll('.ripple').length).toBe(1);
  });

  it('has no question, card, tab, toast or button: nothing to answer or click here', () => {
    expect(document.querySelectorAll('button, input, textarea, form, [role="dialog"]').length).toBe(0);
    for (const id of ['tab', 'ask', 'confirm', 'toast', 'stopBtn']) expect($(id), id).toBe(null);
    // Questions and confirmations sent here by mistake draw nothing.
    emit({ type: 'ask', id: 1, question: 'Which Sam?', choices: [{ id: '0', text: 'Sam Lee' }] });
    emit({ type: 'confirm', id: 2, title: 'Send?', preview: 'hi', confirmLabel: 'Send' });
    expect(document.body.textContent).not.toMatch(/Which Sam|Send\?/);
  });

  it('its bridge can only listen and say ready: it answers nothing', () => {
    expect(PRELOAD).toMatch(/onEvent: \(cb\) => ipcRenderer\.on\("assistant:event"/);
    expect(PRELOAD).toMatch(/ready: \(\) => ipcRenderer\.send\("assistant:ready"\)/);
    for (const ch of ['assistant:answer', 'assistant:confirm-result', 'assistant:stop', 'assistant:set-interactive', 'assistant:transcribe', 'assistant:speak']) {
      expect(PRELOAD, ch).not.toContain(ch);
    }
  });
});
