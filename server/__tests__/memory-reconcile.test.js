import { describe, it, expect } from 'vitest';

const {
  RECONCILE_PROMPT, buildReconcileContent, parseReconcileDecisions,
} = await import('../memoryReconcile.js');

const items = [
  {
    index: 0,
    fact: "User's flight departs at 5pm",
    candidates: [
      { label: 'C1', content: "User's flight departs at 3pm" },
      { label: 'C2', content: 'User is flying to Denver' },
    ],
  },
  {
    index: 2,
    fact: 'User now works at Meta',
    candidates: [{ label: 'C3', content: 'User works at Google' }],
  },
];

describe('buildReconcileContent', () => {
  it('lists each new fact with its labeled candidates', () => {
    const content = buildReconcileContent(items);
    expect(content).toContain('NEW fact 0: User\'s flight departs at 5pm');
    expect(content).toContain('OLD C1: User\'s flight departs at 3pm');
    expect(content).toContain('NEW fact 2: User now works at Meta');
    expect(content).toContain('OLD C3: User works at Google');
  });
});

describe('parseReconcileDecisions', () => {
  it('parses a valid supersession decision', () => {
    const raw = '[{"new": 0, "supersedes": ["C1"]}, {"new": 2, "supersedes": ["C3"]}]';
    const d = parseReconcileDecisions(raw, items);
    expect([...d.get(0)]).toEqual(['C1']);
    expect([...d.get(2)]).toEqual(['C3']);
  });

  it('returns empty for an explicit no-op decision', () => {
    expect(parseReconcileDecisions('[]', items).size).toBe(0);
  });

  it('extracts JSON even when wrapped in prose', () => {
    const raw = 'Here is my analysis:\n[{"new": 0, "supersedes": ["C1"]}]\nDone.';
    const d = parseReconcileDecisions(raw, items);
    expect(d.get(0).has('C1')).toBe(true);
  });

  it('drops labels that do not belong to that new fact (no cross-fact deletion)', () => {
    // C3 belongs to fact 2, not fact 0 — a hallucinated cross-reference must be ignored
    const raw = '[{"new": 0, "supersedes": ["C3", "C1"]}]';
    const d = parseReconcileDecisions(raw, items);
    expect([...d.get(0)]).toEqual(['C1']);
  });

  it('drops unknown labels, unknown indices, and malformed entries', () => {
    const raw = JSON.stringify([
      { new: 0, supersedes: ['C99'] },        // unknown label
      { new: 7, supersedes: ['C1'] },         // unknown index
      { new: '0', supersedes: ['C1'] },       // non-integer index
      { new: 2, supersedes: 'C3' },           // supersedes not an array
      null,
      'garbage',
    ]);
    expect(parseReconcileDecisions(raw, items).size).toBe(0);
  });

  it('supersedes nothing on garbage / empty / non-JSON output', () => {
    expect(parseReconcileDecisions('I cannot help with that.', items).size).toBe(0);
    expect(parseReconcileDecisions('', items).size).toBe(0);
    expect(parseReconcileDecisions(null, items).size).toBe(0);
    expect(parseReconcileDecisions('{"new": 0}', items).size).toBe(0); // object, not array
  });

  it('merges duplicate entries for the same new fact', () => {
    const raw = '[{"new": 0, "supersedes": ["C1"]}, {"new": 0, "supersedes": ["C2"]}]';
    const d = parseReconcileDecisions(raw, items);
    expect([...d.get(0)].sort()).toEqual(['C1', 'C2']);
  });
});

describe('RECONCILE_PROMPT', () => {
  it('instructs conservative behavior and JSON-only output', () => {
    expect(RECONCILE_PROMPT).toContain('when in doubt, keep');
    expect(RECONCILE_PROMPT).toContain('ONLY a JSON array');
  });
});
