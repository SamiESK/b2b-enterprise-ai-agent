import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── A reply keeps its own sources, however the strip draws it ─────────────
//
// A note update in the strip showed its source as a favicon chip; minimized
// and shown again, the same source was a bare number (2026-10-22). Two causes
// behind the one symptom:
//
//  · The strip draws a saved conversation from four places. Two of them (the
//    strip shown again after a minimize, which reads the conversation back
//    from the server, and the earlier replies redrawn when a new message
//    starts) passed each reply without its saved photos and sources, and a
//    citation with no sources stays a number.
//  · strip.js and pill.js put a reply's sources on "the last assistant
//    message" as they arrived. They arrive before done, and the reply is only
//    added at done, so they landed on the reply BEFORE it.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

describe('every redraw of a saved strip reply passes its photos and sources', () => {
  const calls = [];
  for (const f of ['src/strip/conv-renderer.js', 'src/strip/ipc-handlers.js']) {
    for (const m of read(f).matchAll(/_appendCompletedExchange\(([^;]*?)\);/g)) calls.push({ f, args: m[1] });
  }
  // A redraw of a saved reply names that message: `<list>[i + 1].content`.
  const redraws = calls.filter((c) => /\w+\[i \+ 1\]\.content/.test(c.args));

  it('finds all three (the thread, shown again, earlier replies)', () => {
    expect(redraws.map((c) => c.args.match(/(\w+)\[i \+ 1\]\.content/)[1]).sort())
      .toEqual(['conversation', 'msgs', 'priorMsgs']);
  });

  it("each passes the reply's images and sources", () => {
    for (const c of redraws) {
      const list = c.args.match(/(\w+)\[i \+ 1\]\.content/)[1];
      expect(c.args, `${c.f}: ${list}`).toMatch(new RegExp(`${list}\\[i \\+ 1\\]\\.images, ${list}\\[i \\+ 1\\]\\.sources$`));
    }
  });
});

describe("a reply's sources are saved with that reply", () => {
  const branch = (src, from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));

  it('strip.js holds them until done and saves them with the reply', () => {
    const s = read('ipc/strip.js');
    const onSources = branch(s, 'event.type === "sources"', 'event.type === "images"');
    expect(onSources).toMatch(/_turnSources = event\.sources;/);
    // "The last assistant message" is this reply only once done has saved it.
    expect(onSources).toMatch(/if \(_turnSaved\) \{\s*try \{\s*const _attach/);
    expect(s).toMatch(/const _reply = \(\) => \(\{ role: "assistant", content: fullResult, ts: Date\.now\(\), \.\.\.\(_turnSources && _turnSources\.length \? \{ sources: _turnSources \} : \{\}\) \}\);/);
    // Every save of this reply goes through _reply, done, reconnect and give-up alike.
    expect(s).not.toMatch(/\.push\(\{ role: ["']assistant["'], content: fullResult, ts: Date\.now\(\) \}\)/);
    expect(s.match(/\.push\(_reply\(\)\)/g).length).toBeGreaterThanOrEqual(5);
  });

  it('pill.js does the same for a spoken question', () => {
    const p = read('ipc/pill.js');
    const onSources = branch(p, 'event.type === "sources"', 'event.type === "chunk"');
    expect(onSources).toMatch(/_turnSources = event\.sources;/);
    expect(onSources).toMatch(/if \(_turnSaved\) \{/);
    const onDone = branch(p, '} else if (event.type === "done") {', 'saveToChatHistory(scDisplay);');
    expect(onDone).toMatch(/const _srcs = _turnSources && _turnSources\.length \? \{ sources: _turnSources \} : \{\};/);
    expect(onDone).toMatch(/state\.lastConversation\.push\(\{ role: "assistant", content: fullResult, ts: Date\.now\(\), \.\.\._srcs \}\);/);
    expect(onDone).toMatch(/state\.sessionMessages\.push\(\{ role: 'assistant', content: fullResult, ts: Date\.now\(\), \.\.\._srcs \}\);/);
  });

  it('the overlay already held them for done, which is the pattern both now follow', () => {
    const c = read('ipc/conversations.js');
    expect(c).toMatch(/_overlaySources = event\.sources;/);
    expect(c).toMatch(/\.\.\.\(_overlaySources && _overlaySources\.length \? \{ sources: _overlaySources \} : \{\}\)/);
  });
});
