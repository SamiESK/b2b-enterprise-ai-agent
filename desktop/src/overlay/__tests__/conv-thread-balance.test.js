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
  return parts.length === 1 ? parts[0] : parts[1];
};

describe('conversation thread insets', () => {
  it('insets AI text by exactly the user bubble\'s own padding', () => {
    expect(padX('.conv-msg-ai')).toBe(padX('.conv-msg-user'));
  });

  it('does not inset the AI box, only its text', () => {
    const ai = block('.conv-msg-ai');
    expect(ai).toMatch(/align-self:\s*stretch/);
    expect(ai).not.toMatch(/(?:^|\n)\s*margin(?:-inline|-left|-right)?:/);
  });

  it('leaves the artifact card opting out, because its children pad themselves', () => {
    expect(block('.conv-msg-ai.conv-artifact')).toMatch(/padding:\s*0\s*;/);
    expect(block('.conv-artifact-body')).toMatch(/padding:/);
  });
});
