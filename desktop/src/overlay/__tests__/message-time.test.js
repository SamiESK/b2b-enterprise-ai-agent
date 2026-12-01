import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// ── Per-message timestamps ───────────────────────────────────────────────────
//
// "while I go back to other past conversations, I dont see timestamps of each
// message sent. we need to store and display that accurately based on timezone
// of course."
//
// The storage half is one word — `ts: Date.now()` at each push site — and the
// correctness of the whole feature rests on it being an INSTANT, never a
// formatted string and never a local wall clock. Every conversion happens at
// render time in the viewer's zone, which is what keeps a thread right after
// the user travels or opens it from a machine in another country.
//
// src/shared/message-time.js is pure so the formatting rules are tested at
// fixed instants rather than "looks right on my machine".

const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const { formatMessageTime, formatMessageTimeFull, needsTimeStamp } =
  require_(path.join(DESKTOP, 'src', 'shared', 'message-time.js'));

// A fixed "now" so these assertions mean the same thing in every run and on
// every machine. Local-time constructor on purpose: the formatter renders in
// the machine's zone, so the fixture has to be built in it too.
const NOW = new Date(2026, 7, 22, 14, 30, 0).getTime();   // 22 Aug 2026, 2:30pm
const at = (...args) => new Date(...args).getTime();

describe('formatMessageTime', () => {
  it('shows just the clock inside today', () => {
    // Inside the thread you are reading, the date is noise.
    const out = formatMessageTime(at(2026, 7, 22, 3, 18), NOW);
    expect(out).toMatch(/3:18|03:18/);
    expect(out).not.toMatch(/Aug|2026/);
  });

  it('names yesterday rather than making you compute it', () => {
    expect(formatMessageTime(at(2026, 7, 21, 22, 5), NOW)).toMatch(/^Yesterday /);
  });

  it('goes absolute further back — a bare clock would mislead', () => {
    const out = formatMessageTime(at(2026, 7, 3, 9, 0), NOW);
    expect(out).toMatch(/Aug/);
    expect(out).not.toMatch(/2026/);   // same year needs no year
  });

  it('adds the year once the year differs', () => {
    expect(formatMessageTime(at(2025, 2, 14, 9, 0), NOW)).toMatch(/2025/);
  });

  it('midnight and 23:59 land on the right side of the day boundary', () => {
    // Off-by-one here would put last night's message under "today".
    expect(formatMessageTime(at(2026, 7, 22, 0, 0), NOW)).not.toMatch(/Yesterday/);
    expect(formatMessageTime(at(2026, 7, 21, 23, 59), NOW)).toMatch(/^Yesterday /);
  });

  it('returns EMPTY for anything unusable, so callers render nothing', () => {
    // Every message stored before this shipped has no ts. A confidently wrong
    // timestamp is worse than an absent one, so there is no fallback to invent.
    for (const bad of [undefined, null, '', NaN, 'nonsense', {}]) {
      expect(formatMessageTime(bad, NOW)).toBe('');
    }
  });

  it('accepts the shapes a store round trip can produce', () => {
    const ms = at(2026, 7, 22, 3, 18);
    expect(formatMessageTime(ms, NOW)).toBe(formatMessageTime(String(ms), NOW));
    expect(formatMessageTime(new Date(ms), NOW)).toBe(formatMessageTime(ms, NOW));
  });
});

describe('formatMessageTimeFull — the hover form', () => {
  it('is absolute and names the zone, so a relative label can be resolved', () => {
    const out = formatMessageTimeFull(at(2026, 7, 21, 22, 5));
    expect(out).toMatch(/2026/);
    expect(out).toMatch(/Aug/);
    expect(out.length).toBeGreaterThan(10);
  });
  it('is empty for an unusable value', () => {
    expect(formatMessageTimeFull(undefined)).toBe('');
  });
});

describe('needsTimeStamp', () => {
  it('suppresses a stamp inside a rapid exchange', () => {
    const t = at(2026, 7, 22, 3, 18);
    expect(needsTimeStamp(t, t + 30_000)).toBe(false);
  });
  it('stamps again across a real gap', () => {
    const t = at(2026, 7, 22, 3, 18);
    expect(needsTimeStamp(t, t + 10 * 60_000)).toBe(true);
  });
  it('always stamps the first message, never an unusable one', () => {
    expect(needsTimeStamp(undefined, at(2026, 7, 22, 3, 18))).toBe(true);
    expect(needsTimeStamp(at(2026, 7, 22, 3, 18), undefined)).toBe(false);
  });
});

describe('storage: an instant, at every site that creates a message', () => {
  // A surface that forgets to stamp does not fail loudly — it just silently
  // produces a thread with no times, which is the bug being fixed. Pin each.
  const sites = [
    ['ipc', 'conversations.js'],   // the overlay chat
    ['ipc', 'strip.js'],           // the mini strip
    ['ipc', 'pill.js'],            // the collapsed pill
  ];
  for (const f of sites) {
    it(`${f.join('/')} stamps both roles`, () => {
      const src = read(...f);
      const pushes = src.match(/push\(\{\s*role:[\s\S]{0,240}?\}\)/g) || [];
      expect(pushes.length, 'found message pushes').toBeGreaterThan(0);
      for (const p of pushes) {
        // `Date.now()` OR a captured moment (`_pendingUserTs`) — a timestamp
        // taken when the user actually spoke beats one taken when the reply
        // finished, so the pin requires a ts, not one particular source.
        expect(p, `every stored message needs ts — ${p.slice(0, 60)}`).toMatch(/\bts:\s*\S/);
      }
    });
  }

  it('stores epoch ms, never a preformatted or zoned string', () => {
    // toISOString/toLocaleString here would bake in a zone (or a rendering) and
    // the value could never be shown correctly from anywhere else.
    const src = read('ipc', 'conversations.js') + read('ipc', 'strip.js');
    expect(src).not.toMatch(/ts:\s*new Date\(\)\.toISOString\(\)/);
    expect(src).not.toMatch(/ts:\s*.*toLocale/);
  });
});

describe('render: the viewer’s zone, and nothing when there is no time', () => {
  const H = read('src', 'overlay', 'ipc-handlers.js');
  const S = squeeze(H);

  it('formats through the shared module rather than ad-hoc in the view', () => {
    expect(H).toContain("import { formatMessageTime, formatMessageTimeFull } from '../shared/message-time.js';");
    expect(S).toContain('constlabel=formatMessageTime(m&&m.ts);');
    expect(S).toContain('el.title=formatMessageTimeFull(m.ts);');
  });

  it('renders nothing at all for a message with no timestamp', () => {
    const fn = squeeze(H.slice(H.indexOf('function _buildMsgTime'), H.indexOf('window._qm_openConversation')));
    expect(fn).toContain('if(!label)returnnull;');
    // …and every call site honours the null rather than appending an empty row.
    // (The replayed answer's stamp is first offered to the action row; the
    // guard below is its "own line" fallback, still null-safe.)
    expect((H.match(/if \(_[a-zA-Z]+Time( && !_[a-zA-Z]+Time\.parentElement)?\) [a-zA-Z]+Div\.appendChild\(_[a-zA-Z]+Time\);/g) || []).length)
      .toBeGreaterThanOrEqual(4);
  });

  it('stamps live messages too, so a sent message matches a reopened one', () => {
    expect(S).toContain('const_liveUserTime=_buildMsgTime({ts:Date.now()});');
    expect(S).toContain('const_liveAiTime=_buildMsgTime({ts:Date.now()});');
  });

  it('on an answer with an action row, the stamp rides that row right of the speaker', () => {
    // It used to sit on its own line under the icons — a line under a line.
    const fn = squeeze(H.slice(H.indexOf('function _buildChatActionRow'), H.indexOf('function _finishOverlayDone')));
    // (The fourth argument leaves Regenerate off a task's update, ADR 0023.)
    expect(fn).toContain('function_buildChatActionRow(getText,getUserText,timeEl=null,{regen=true}={})');
    expect(fn).toContain('actions.appendChild(makeSpeakBtn(getText));if(timeEl)actions.appendChild(timeEl);');
    // Live: the stamp placed at stream start is moved onto the row at finish.
    expect(S).toContain("_aiDiv.querySelector(':scope>.chat-msg-time'):null;constactions=_buildChatActionRow(()=>cleanText,()=>_lastUserText,_stamp);");
    // Replay: built first, handed to the row; its own line only when no row.
    expect(S).toContain('bubble.appendChild(_buildChatActionRow(()=>_t,()=>_u,_aTime,{regen:!m.taskRun}));');
    expect(S).toContain('if(_aTime&&!_aTime.parentElement)aiDiv.appendChild(_aTime);');
    const css = squeeze(read('css', 'overlay', '06-history.css'));
    expect(css).toContain('.chat-msg-ai.chat-msg-actions.chat-msg-time{width:auto;padding:0006px;margin-top:0;align-self:center;}');
  });

  it('the stamp clears the assistant logo gutter instead of becoming a column', () => {
    // .chat-msg-ai is one column 34px in, the logo pinned in the gutter beside
    // it (answer-logo-gutter.test.js), so the time flows under the answer,
    // aligned with it, with no indent of its own to fake.
    const css = squeeze(read('css', 'overlay', '06-history.css'));
    expect(css).toContain('.chat-msg-ai{display:block;position:relative;padding-left:34px;}');
    expect(css).toContain('.chat-msg-ai.chat-msg-time{margin-top:2px;}');
    expect(css).toContain('.chat-msg-user.chat-msg-time{text-align:right;}');
  });
});
