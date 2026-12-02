import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CSS = readFileSync(path.join(D, 'css/strip/05-result.css'), 'utf8');
const TTS = readFileSync(path.join(D, 'src/strip/tts.js'), 'utf8');

const rule = (sel) => {
  const at = CSS.indexOf(sel + ' {');
  return at === -1 ? '' : CSS.slice(at, CSS.indexOf('}', at));
};
const alpha = (sel) => Number((rule(sel).match(/opacity:\s*([0-9.]+)/) || [])[1]);

describe('AI action row icons', () => {
  it('dims inline svg exactly as much as it dims img', () => {
    expect(alpha('.conv-action-btn svg')).toBe(alpha('.conv-action-btn img'));
    expect(alpha('.conv-action-btn:hover svg')).toBe(alpha('.conv-action-btn:hover img'));
  });

  it('drives the svg by colour, not by paint', () => {
    const r = rule('.conv-action-btn svg');
    expect(r).toMatch(/color:\s*#fff/);
    expect(r).not.toMatch(/stroke:/);
  });

  it('lets every coloured state take its icon back', () => {
    const states = CSS.slice(CSS.indexOf('.conv-action-btn.copied svg'));
    const block = states.slice(0, states.indexOf('}'));
    for (const s of ['.conv-action-btn.copied svg', '.conv-action-btn.tts-playing svg', '.conv-action-btn.tts-error svg']) {
      expect(CSS).toContain(s);
    }
    expect(block).toMatch(/color:\s*inherit/);
    expect(block).toMatch(/opacity:\s*1/);
  });

  it('still has states that colour via the button, which is what makes that work', () => {
    expect(rule('.conv-action-btn.copied')).toMatch(/color:\s*#4ade80/);
    expect(CSS).toMatch(/\.conv-action-btn\.tts-error\s*\{[^}]*color:\s*#f87171/);
  });

  it('is styling an icon that really is an inline svg drawn with currentColor', () => {
    expect(TTS).toMatch(/const ICON_SPEAK = '<svg[^']*stroke="currentColor"/);
  });
});
