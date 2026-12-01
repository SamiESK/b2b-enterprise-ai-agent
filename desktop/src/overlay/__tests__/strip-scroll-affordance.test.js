import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── The strip's jump-to-bottom button ────────────────────────────────────────
//
// "when i open the mini strip, the arrow down to go to the bottom of the chat
// shows even though I already am at the bottom last message of the chat. if I
// click it, it just pushes me down a bit more."
//
// Two independent causes, one per half of that sentence:
//
//  SHOWS WHEN IT SHOULDN'T — the strip's DOM outlives its visibility. Expanding
//  re-shows the same document rather than rebuilding it, so the button keeps
//  whatever `show` state it held when the strip last closed (set mid-stream,
//  where being detached from the follow legitimately warrants it). Nothing
//  re-asked the question on the way back in.
//
//  CLICKING OVERSHOOTS — `scrollHeight` includes `.conv-bottom-spacer`, which
//  _trimSpacer deliberately keeps after a response so the last exchange can
//  still be pulled to the top of the viewport. Jumping to
//  `scrollHeight - clientHeight` therefore lands past the last message, in
//  empty space. The button's own visibility test already measured CONTENT
//  while `_atBottom` measured SCROLL ROOM — two answers to one question.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('one definition of "at the bottom"', () => {
  const CR = read('src', 'strip', 'conv-renderer.js');
  const S = squeeze(CR);

  it('_atBottom measures content, not scroll range', () => {
    const fn = squeeze(CR.slice(CR.indexOf('function _atBottom()'), CR.indexOf('function _contentMaxScrollTop')));
    expect(fn).toContain('querySelectorAll(\'.conv-exchange\')');
    expect(fn).toContain('last.getBoundingClientRect().bottom<=convThread.getBoundingClientRect().bottom+8');
    // The scroll-geometry form survives ONLY as the empty-thread fallback,
    // where there is no spacer to distort it.
    const fallback = fn.slice(fn.indexOf('constmaxST'));
    expect(fallback).toContain('convThread.scrollHeight-convThread.clientHeight');
  });

  it('the jump targets the last message, never the end of the scroll range', () => {
    // Every target in the smooth scroll goes through the content measurement —
    // start, per-frame recompute, and the final settle.
    const smooth = squeeze(CR.slice(CR.indexOf('function _smoothScrollToBottom'), CR.indexOf('function _jumpToBottom')));
    expect((smooth.match(/_contentMaxScrollTop\(\)/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(smooth, 'no raw scrollHeight target left in the jump path')
      .not.toContain('convThread.scrollHeight-convThread.clientHeight');
  });

  it('_contentMaxScrollTop stays inside the real scroll range', () => {
    const fn = squeeze(CR.slice(CR.indexOf('function _contentMaxScrollTop'), CR.indexOf('convThread.addEventListener(\'wheel\'')));
    expect(fn).toContain('Math.max(0,Math.min(scrollMax,contentEnd-convThread.clientHeight))');
  });

  it('the spacer is still trimmed, not deleted — pulling the last turn up survives', () => {
    // _trimSpacer keeps range on purpose so the finished exchange can be
    // scrolled to the top. Fixing the overshoot must not remove that.
    expect(S).toContain('function_trimSpacer()');
    expect(S).toContain('constdesired=Math.max(exTop-14,exBottom+14-clientH,0);');
  });
});

describe('re-evaluating on the way in', () => {
  const CR = read('src', 'strip', 'conv-renderer.js');
  const SM = read('src', 'strip', 'state-machine.js');

  it('the strip re-asks the question when it expands', () => {
    expect(CR).toContain('export function refreshScrollAffordance()');
    expect(SM).toContain("import { refreshScrollAffordance } from './conv-renderer.js';");
    expect(squeeze(SM)).toContain("if(mode==='expanded'){try{refreshScrollAffordance();}catch{}}");
  });

  it('it re-checks across the morph, not once before layout settles', () => {
    // clientHeight is wrong until the expand animation finishes, so a single
    // check at the start would measure the collapsed box.
    const fn = squeeze(CR.slice(CR.indexOf('export function refreshScrollAffordance')));
    expect(fn).toContain('[80,220,420].forEach');
    // …and the detach flag is recomputed too, or the button re-shows on the
    // next scroll event from a stale value.
    expect(fn).toContain('_userScrolledUp=!_atBottom();');
  });
});
