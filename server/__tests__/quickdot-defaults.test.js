import { describe, it, expect } from 'vitest';
import mod from '../quickdotDefaults.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * QuickDot's built-ins are Polish, Shorten and Explain. Prompt Engineer and
 * Improve retire, but only where the user never touched them.
 */
const { DEFAULT_PROMPTS, RETIRED, planRetirement } = mod;
const ROUTE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'routes', 'quickdot.js'), 'utf8');
const untouched = (id, extra = {}) => ({ id, name: RETIRED[id].name, prompt: RETIRED[id].prompt, is_builtin: true, shortcut: 'Alt+9', position: 4, ...extra });

describe('QuickDot built-in presets', () => {
  it('are Polish, Shorten and Explain on Alt+1/2/3; Explain is a read action', () => {
    expect(DEFAULT_PROMPTS.map((p) => [p.id, p.shortcut])).toEqual([['polish', 'Alt+1'], ['shorten', 'Alt+2'], ['explain', 'Alt+3']]);
    expect(DEFAULT_PROMPTS.find((p) => p.id === 'explain').settings.kind).toBe('read');
    expect(DEFAULT_PROMPTS.find((p) => p.id === 'shorten').settings.kind).toBeUndefined();   // replace
  });

  it('an untouched Prompt Engineer becomes Shorten, an untouched Improve becomes Explain', () => {
    const plan = planRetirement([untouched('prompt-engineer'), untouched('improve')]);
    expect(plan.map((p) => [p.from.id, p.to.id])).toEqual([['prompt-engineer', 'shorten'], ['improve', 'explain']]);
  });

  it('an edited one is the user\'s and stays (prompt or name changed, or no longer built in)', () => {
    expect(planRetirement([untouched('improve', { prompt: 'Make it sound like a pirate.' })])).toEqual([]);
    expect(planRetirement([untouched('improve', { name: 'Formal' })])).toEqual([]);
    expect(planRetirement([untouched('improve', { is_builtin: false })])).toEqual([]);
  });

  it('never duplicates: a user who already has the replacement keeps what they have', () => {
    expect(planRetirement([untouched('improve'), { id: 'explain', name: 'Explain', is_builtin: true }])).toEqual([]);
  });

  it('whitespace and line-ending differences do not count as an edit', () => {
    expect(planRetirement([untouched('prompt-engineer', { prompt: RETIRED['prompt-engineer'].prompt.replace(/\n/g, '\r\n') + '  ' })])).toHaveLength(1);
  });

  it('the route swaps in place: same shortcut, same position, still built in; GET runs it', () => {
    expect(ROUTE).toMatch(/await ensureDefaults\(userId\);\s*await retireOldDefaults\(userId\);/);
    expect(ROUTE).toMatch(/\[to\.id, userId, to\.name, to\.description, to\.prompt, from\.shortcut, JSON\.stringify\(to\.settings\), from\.position\]/);
  });
});
