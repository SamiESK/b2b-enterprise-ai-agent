import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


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
    const fallback = fn.slice(fn.indexOf('constmaxST'));
    expect(fallback).toContain('convThread.scrollHeight-convThread.clientHeight');
  });

  it('the jump targets the last message, never the end of the scroll range', () => {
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
    const fn = squeeze(CR.slice(CR.indexOf('export function refreshScrollAffordance')));
    expect(fn).toContain('[80,220,420].forEach');
    expect(fn).toContain('_userScrolledUp=!_atBottom();');
  });
});
