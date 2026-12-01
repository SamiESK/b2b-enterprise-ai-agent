import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseUtcInstant } from '../../shared/message-time.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');

// ── "1:30 PM" CAME BACK AS "5:30 PM" ────────────────────────────────────────
//
// Reminders are stored in UTC. The model converts from the user's local time
// and writes remind_at — but often without the trailing Z. An ISO string with
// no zone is parsed by JavaScript as LOCAL, so a reminder correctly converted
// to 17:30 UTC rendered on the confirmation card as 5:30 PM for a user in
// Eastern time: the right instant, shown four hours wrong, in the one place
// the user actually reads it.
//
// The DB round trip never exposed this — Postgres returns a Date that
// serializes with the Z. Only the cards, built from the model's raw string,
// saw the naive form.

describe('parseUtcInstant', () => {
  const iso = (v) => { const d = parseUtcInstant(v); return d && d.toISOString(); };

  it('reads a zone-less ISO string as UTC, not local — the actual bug', () => {
    expect(iso('2026-09-23T17:30:00')).toBe('2026-09-23T17:30:00.000Z');
  });

  it('leaves a string that already declares its zone alone', () => {
    expect(iso('2026-09-23T17:30:00Z')).toBe('2026-09-23T17:30:00.000Z');
    // An explicit offset must NOT be re-interpreted as UTC — Google Calendar
    // events legitimately carry one.
    expect(iso('2026-09-23T13:30:00-04:00')).toBe('2026-09-23T17:30:00.000Z');
    expect(iso('2026-09-23T19:30:00+02:00')).toBe('2026-09-23T17:30:00.000Z');
  });

  it('accepts the space separator and fractional seconds', () => {
    expect(iso('2026-09-23 17:30:00')).toBe('2026-09-23T17:30:00.000Z');
    expect(iso('2026-09-23T17:30:00.250')).toBe('2026-09-23T17:30:00.250Z');
    expect(iso('2026-09-23T17:30')).toBe('2026-09-23T17:30:00.000Z');
  });

  it('passes Dates and epoch numbers through', () => {
    const d = new Date('2026-09-23T17:30:00Z');
    expect(iso(d)).toBe('2026-09-23T17:30:00.000Z');
    expect(iso(d.getTime())).toBe('2026-09-23T17:30:00.000Z');
  });

  it('absent stays absent rather than becoming the epoch', () => {
    for (const v of [null, undefined, '', '   ', 'not a date', {}, []]) {
      expect(parseUtcInstant(v), String(v)).toBeNull();
    }
  });

  it('all four spellings of the same instant agree', () => {
    const forms = ['2026-09-23T17:30:00', '2026-09-23T17:30:00Z', '2026-09-23 17:30:00', '2026-09-23T13:30:00-04:00'];
    const times = forms.map((f) => parseUtcInstant(f).getTime());
    expect(new Set(times).size).toBe(1);
  });
});

describe('every reminder card parses remind_at as UTC', () => {
  it('the overlay card and its history path both use the helper', () => {
    const js = read('src', 'overlay', 'ipc-handlers.js');
    expect(js).toContain("import { parseUtcInstant } from '../shared/message-time.js';");
    expect(js).toContain('d.remind_at ? parseUtcInstant(d.remind_at) : null');
    expect(js).toContain('rData.remind_at ? parseUtcInstant(rData.remind_at) : null');
    expect(js).not.toMatch(/remind_at\s*\?\s*new Date\(/);
  });

  it('the strip card uses it too, so the two surfaces cannot drift', () => {
    const js = read('src', 'strip', 'conv-renderer.js');
    expect(js).toContain("import { parseUtcInstant } from '../shared/message-time.js';");
    expect(js).toContain('d.remind_at ? parseUtcInstant(d.remind_at) : null');
    expect(js).not.toMatch(/remind_at\s*\?\s*new Date\(/);
  });
});
