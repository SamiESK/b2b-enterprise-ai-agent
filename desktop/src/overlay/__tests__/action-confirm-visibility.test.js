import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { stripControlBlocks } from '../../shared/control-blocks.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const STRIP_IPC = read('src', 'strip', 'ipc-handlers.js');
const STRIP_CONV = read('src', 'strip', 'conv-renderer.js');
const OVERLAY = read('src', 'overlay', 'ipc-handlers.js');
const STRIP_HISTORY = read('src', 'strip', 'history.js');
const AI = read('..', 'server', 'routes', 'ai.js');

// ── APPROVED, CREATED, AND NEVER ACKNOWLEDGED ───────────────────────────────
//
// The user approved a calendar event, the event really was created in Google
// Calendar, and the app said nothing at all. Then reopening the conversation
// from history showed a wall of raw ACTION_JSON where the reply should be.
//
// Two independent causes:
//
//   1. The success note was appended to '.msg-bubble.assistant' — a class that
//      exists NOWHERE in this app; strip bubbles are '.conv-msg-ai'. The
//      querySelector returned null and the `if (lastBubble)` guard swallowed
//      it, so no successful action has ever been confirmed on screen. Failures
//      were worse: a console.error only, leaving the user believing the thing
//      they approved had happened.
//
//   2. ACTION_JSON is a control line for the confirm card, not prose, but
//      nothing stripped it — not the renderers (whose marker detection is
//      bracket-based, and ACTION_JSON has no bracket) and not the server before
//      persisting the message.

describe('a completed action says so on screen', () => {
  const handler = STRIP_IPC.slice(STRIP_IPC.indexOf("actionSend.addEventListener('click'"), STRIP_IPC.indexOf("actionCancel.addEventListener"));

  it('no longer queries a class that does not exist', () => {
    // Comments in these files still NAME the dead selector to explain the bug,
    // so assert on the call, not on the bare string.
    for (const src of [STRIP_IPC, STRIP_CONV, OVERLAY]) {
      expect(src).not.toMatch(/querySelector\(\s*['"][^'"]*msg-bubble\.assistant/);
    }
    // And the class is genuinely absent from the markup it claimed to match.
    expect(STRIP_CONV).not.toMatch(/className\s*=\s*['"][^'"]*msg-bubble[^'"]*assistant/);
  });

  it('takes the LAST assistant bubble in document order', () => {
    expect(handler).toContain("const bubbles = convThread.querySelectorAll('.conv-msg-ai');");
    expect(handler).toContain('bubbles.length ? bubbles[bubbles.length - 1] : null');
  });

  it('the overlay inserts its card beside the real last message, not by position', () => {
    const dispatch = OVERLAY.slice(OVERLAY.indexOf('window.electronAPI.onActionPending'), OVERLAY.indexOf('// Note action executed server-side'));
    expect(dispatch).toContain("msgList.querySelectorAll('.chat-msg-ai')");
    expect(dispatch).toContain('_ais.length ? _ais[_ais.length - 1] : null');
  });

  it('no renderer scopes a CLASS with a positional pseudo-class on a message list', () => {
    // '.cls:last-child' / '.cls:last-of-type' mean "has this class AND happens
    // to be last among its siblings" — both produced real bugs here.
    for (const [name, src] of [['strip-ipc', STRIP_IPC], ['strip-conv', STRIP_CONV], ['overlay', OVERLAY]]) {
      expect(src, name).not.toMatch(/querySelector\([^)]*\.(chat-msg-ai|conv-msg-ai|conv-exchange)\s*:\s*(last|first|nth)-/);
    }
  });

  it('never uses :last-of-type, which matches by tag and picked a bubble from the top', () => {
    // '.conv-msg-ai:last-of-type' means "has this class AND is the last <div>
    // of its parent" — it attached the confirmation to an early message.
    expect(STRIP_IPC).not.toMatch(/querySelector\([^)]*last-of-type/);
  });

  it('scrolls the confirmation into view, so it cannot land below the fold', () => {
    expect(handler).toContain("note.scrollIntoView({ block: 'nearest' })");
  });

  it('names what actually happened rather than a bare "Done"', () => {
    expect(STRIP_IPC).toContain('const ACTION_DONE_LABEL = {');
    expect(STRIP_IPC).toContain("create_calendar_event: 'Added to your Google Calendar',");
    // Whose calendar it went to: the account the server routed it to (ADR 0043).
    expect(handler).toContain('actionDoneLabel(a)');
    expect(STRIP_IPC).toContain(": (ACTION_DONE_LABEL[a && a.type] || 'Done');");
  });

  it('a FAILURE is shown too, not just logged to a console nobody has open', () => {
    expect(handler).toMatch(/note\.textContent = '✕ '/);
    expect(handler).toMatch(/#f87171/);           // the error colour
    // the thrown-error path also reports, rather than dying silently
    const catchBlock = handler.slice(handler.indexOf('} catch (e) {'));
    expect(catchBlock).toContain('✕ Couldn’t complete that');
  });
});

describe('every action type is covered, on both surfaces', () => {
  const TYPES = ['send_email', 'create_calendar_event', 'update_calendar_event', 'delete_calendar_event', 'mcp_tool_call'];

  it('the strip confirms all five by name', () => {
    const labels = STRIP_IPC.slice(STRIP_IPC.indexOf('const ACTION_DONE_LABEL = {'), STRIP_IPC.indexOf('function formatCalTime'));
    for (const t of TYPES) expect(labels, t).toContain(t + ':');
  });

  it('the strip already offered all five as confirm cards', () => {
    const meta = STRIP_IPC.slice(STRIP_IPC.indexOf('const ACTION_META = {'), STRIP_IPC.indexOf('const ACTION_DONE_LABEL'));
    for (const t of TYPES) expect(meta, t).toContain(t + ':');
  });

  it('the overlay no longer drops calendar actions on the floor', () => {
    const dispatch = OVERLAY.slice(OVERLAY.indexOf('window.electronAPI.onActionPending'), OVERLAY.indexOf('// Note action executed server-side'));
    for (const t of TYPES) expect(dispatch, t).toContain(t);
    expect(dispatch).toContain('buildCalendarCard(action)');
  });

  it('the overlay calendar card confirms, cancels and reports failure', () => {
    // From _calWhen, which formats the start/end, through the card itself.
    const fn = OVERLAY.slice(OVERLAY.indexOf('function _calWhen'), OVERLAY.indexOf('// Confirm-first MCP tool call card'));
    expect(fn).toContain("badge: 'done'");
    expect(fn).toContain('Added to your Google Calendar');
    expect(fn).toContain('Deleted from your calendar');
    expect(fn).toContain("sub: ['Canceled']");
    expect(fn).toContain('Couldn’t do that: ');
    // start/end carry a UTC offset, so new Date() is right here — the opposite
    // of remind_at, which is naive UTC and needs parseUtcInstant.
    expect(fn).toContain('new Date(startIso)');
  });
});

describe('stripControlBlocks — the one list, exercised directly', () => {
  it('removes every block type, including the unbracketed one', () => {
    const cases = [
      ['ACTION_JSON:{"type":"create_calendar_event","title":"x"}', ''],
      ['[REMINDER]{"title":"a"}[/REMINDER]', ''],
      ['[FILE]{"filename":"a.txt"}[/FILE]', ''],
      ['[IMAGES]["a"][/IMAGES]', ''],
      ['[NOTE_CREATE]{"title":"n"}[/NOTE_CREATE]', ''],
      ['[NOTE_UPDATE]{"id":"1"}[/NOTE_UPDATE]', ''],
      ['[RULE_SUGGEST]{"r":1}[/RULE_SUGGEST]', ''],
    ];
    for (const [input, want] of cases) expect(stripControlBlocks(input), input.slice(0, 24)).toBe(want);
  });

  it('keeps the prose around them', () => {
    const out = stripControlBlocks('I have created it.\nACTION_JSON:{"type":"create_calendar_event"}');
    expect(out).toBe('I have created it.');
  });

  it('leaves ordinary text alone, including the words themselves in prose', () => {
    expect(stripControlBlocks('The reminder is set.')).toBe('The reminder is set.');
    // No colon+brace, so it is not a control line.
    expect(stripControlBlocks('I will emit ACTION_JSON next.')).toBe('I will emit ACTION_JSON next.');
  });

  it('survives junk', () => {
    for (const v of ['', null, undefined]) expect(stripControlBlocks(v)).toBe(v);
  });
});

describe('ACTION_JSON never reaches the user as text', () => {

  it('the server strips it before the message is persisted', () => {
    const block = AI.slice(AI.indexOf('const _stripped = fullResponse'), AI.indexOf('const savedCount'));
    expect(block).toContain('ACTION_JSON');
    // …and when the model wrote NOTHING else, a sentence stands in rather than
    // the JSON being restored by a `|| fullResponse` fallback.
    expect(block).toContain('_ACTION_SUMMARY');
    expect(block).toContain("create_calendar_event: 'Prepared a calendar event for you to confirm.'");
    expect(block).not.toMatch(/\|\|\s*fullResponse\s*;/);
  });

  it('every display surface routes through the one shared stripper', () => {
    for (const [name, src] of [['strip-conv', STRIP_CONV], ['overlay', OVERLAY], ['strip-history', STRIP_HISTORY]]) {
      expect(src, name).toContain("from '../shared/control-blocks.js'");
      expect(src, name).toMatch(/stripControlBlocks\(/);
    }
  });

  it('both renderers also cut a half-streamed one, which has no closing brace yet', () => {
    for (const [name, src] of [['strip', STRIP_CONV], ['overlay', OVERLAY]]) {
      expect(src, name).toContain("const actIdx = t.search(/\\bACTION_JSON\\s*:?/);");
      expect(src, name).toContain('if (actIdx !== -1) t = t.slice(0, actIdx);');
    }
  });

  it('the overlay marker detector knows about it — it has no bracket to find', () => {
    // ACTION_JSON, or its markdown-escaped form ACTION\_JSON (control-markers.test.js)
    expect(OVERLAY).toMatch(/const _MARKER_OPEN_RE = .*\|ACTION(\\\\\?)?_JSON\//);
  });

  it('history paths strip it too, for conversations saved before the server did', () => {
    expect(OVERLAY).toContain('let cleanText = stripControlBlocks(full);');
    // Stripped for display from the normalized raw text, which is what the
    // cards are read from (ADR 0018: reading them from the stripped text found none).
    expect(STRIP_CONV).toContain('let _cleanAiText = stripControlBlocks(_histRaw);');
    expect(STRIP_CONV).toContain('let snapshotText = stripControlBlocks(_raw);');
    // The HISTORY VIEWER is the surface that was still printing raw JSON: its
    // hand-written list knew REMINDER/RULE_*/FILE but not NOTE_* or ACTION_JSON.
    expect(STRIP_HISTORY).toContain('content = stripControlBlocks(content);');
    expect(STRIP_HISTORY).not.toMatch(/content\.replace\(\/\\\[REMINDER/);
  });
});
