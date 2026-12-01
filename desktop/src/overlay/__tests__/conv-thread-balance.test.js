import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CSS = readFileSync(path.join(D, 'css/strip/05-result.css'), 'utf8');

const block = (selector) => {
  const at = CSS.indexOf(selector + ' {');
  return at === -1 ? '' : CSS.slice(at, CSS.indexOf('}', at));
};
const padX = (sel) => {
  const m = block(sel).match(/(?:^|\n)\s*padding:\s*([^;]+);/);
  if (!m) return null;
  const parts = m[1].trim().split(/\s+/);
  return parts.length === 1 ? parts[0] : parts[1];   // `a b` / `a b c` -> horizontal
};

/**
 * THE TWO SIDES OF THE CONVERSATION HAVE TO BE INSET EQUALLY.
 *
 * .conv-thread pads 18px on both edges, so at first glance both speakers start
 * level. They do not: the user's message sits inside a bubble with a visible
 * background and 16px of its OWN padding, so user text lands 34px from the right
 * edge — while the AI reply, having no background, started at 18px from the
 * left. Replies hugged the edge and questions did not, and the thread read
 * lopsided.
 *
 * The number is not a taste value to be nudged: it is the bubble's padding,
 * copied. If one changes and the other does not, the imbalance comes straight
 * back, which is what this pins.
 */
describe('conversation thread insets', () => {
  it('insets AI text by exactly the user bubble\'s own padding', () => {
    expect(padX('.conv-msg-ai')).toBe(padX('.conv-msg-user'));
  });

  it('does not inset the AI box, only its text', () => {
    // align-self: stretch + a margin would pull the box in, moving the artifact
    // card's visible edge off the user bubble's. Padding must do the work.
    const ai = block('.conv-msg-ai');
    expect(ai).toMatch(/align-self:\s*stretch/);
    expect(ai).not.toMatch(/(?:^|\n)\s*margin(?:-inline|-left|-right)?:/);
  });

  it('leaves the artifact card opting out, because its children pad themselves', () => {
    // A card has a background; its inset comes from .conv-artifact-hdr/-body.
    expect(block('.conv-msg-ai.conv-artifact')).toMatch(/padding:\s*0\s*;/);
    expect(block('.conv-artifact-body')).toMatch(/padding:/);
  });
});
