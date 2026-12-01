import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { applySegmentFixes, FixError, MAX_CHANGES } from '../transcriptFix.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * A USER'S CORRECTION LANDS EXACTLY WHERE THEY POINTED, WITHIN BOUNDS.
 *
 * The desktop's one-click fix sends { index, speaker, all? }. The server
 * applies it to the stored transcript with limits a client cannot exceed,
 * refuses reserved labels as targets, keeps speaker_names consistent, and
 * the route wires it in with the same ownership check every meeting route has.
 */

const segs = () => [
  { speaker: 'Speaker 1', text: 'a', start: 0, end: 5, confidence: 0.6 },
  { speaker: 'Speaker 2', text: 'b', start: 6, end: 10, confidence: 0.4, flags: ['screen-disagrees:Dana'] },
  { speaker: 'Speaker 1', text: 'c', start: 11, end: 15, confidence: 0.6 },
  { speaker: 'Me', text: 'd', start: 16, end: 20, confidence: 0.95 },
];
const names = () => ({ 'Speaker 1': 'Speaker 1', 'Speaker 2': 'Speaker 2', Me: 'Me' });

describe('applySegmentFixes', () => {
  it('fixes one line: new speaker, full confidence, flags gone, name registered, input untouched', () => {
    const input = segs();
    const r = applySegmentFixes(input, names(), [{ index: 1, speaker: '  Dana  Cruz ' }]);
    expect(r.applied).toBe(1);
    expect(r.segments[1]).toEqual({ speaker: 'Dana Cruz', text: 'b', start: 6, end: 10, confidence: 0.99, fixedBy: 'user' });
    expect(r.segments[0].speaker).toBe('Speaker 1');
    expect(r.speakerNames).toEqual({ 'Speaker 1': 'Speaker 1', Me: 'Me', 'Dana Cruz': 'Dana Cruz' });   // Speaker 2 has no lines now
    expect(input[1].speaker).toBe('Speaker 2');
  });

  it('fixes every line by that speaker with all: true', () => {
    const r = applySegmentFixes(segs(), names(), [{ index: 0, speaker: 'John Smith', all: true }]);
    expect(r.applied).toBe(2);
    expect(r.segments.map((s) => s.speaker)).toEqual(['John Smith', 'Speaker 2', 'John Smith', 'Me']);
    expect(Object.keys(r.speakerNames).sort()).toEqual(['John Smith', 'Me', 'Speaker 2']);
  });

  it('refuses what a client must not do', () => {
    const bad = (changes, re) => expect(() => applySegmentFixes(segs(), names(), changes)).toThrow(re);
    bad([], /non-empty/);
    bad([{ index: 9, speaker: 'X' }], /outside the transcript/);
    bad([{ index: -1, speaker: 'X' }], /outside the transcript/);
    bad([{ index: 0, speaker: '' }], /1–80 characters/);
    bad([{ index: 0, speaker: 'x'.repeat(81) }], /1–80 characters/);
    bad([{ index: 0, speaker: 'Speaker 7' }], /reserved label/);
    bad([{ index: 0, speaker: 'me' }], /reserved label/);
    bad([{ index: 0, speaker: 'a\u0007b' }], /control characters/);
    bad([null], /each change is an object/);
    bad(Array.from({ length: MAX_CHANGES + 1 }, () => ({ index: 0, speaker: 'X' })), /at most 200/);
    expect(() => applySegmentFixes('nope', {}, [{ index: 0, speaker: 'X' }])).toThrow(FixError);
    try { applySegmentFixes(segs(), names(), []); } catch (e) { expect(e.status).toBe(400); }
  });
});

describe('the route', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'meetings.js'), 'utf8');
  it('PATCH /:id/segments loads the user\'s own meeting, applies the fixes, saves both columns, 400s on FixError', () => {
    const i = src.indexOf("router.patch('/:id/segments'");
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, src.indexOf('// ── Helper', i));
    expect(body).toContain("SELECT transcript_json, speaker_names FROM meetings WHERE id = $1 AND user_id = $2");
    expect(body).toContain('applySegmentFixes(');
    expect(body).toContain('UPDATE meetings SET transcript_json = $1, speaker_names = $2 WHERE id = $3 AND user_id = $4');
    expect(body).toMatch(/err instanceof FixError[\s\S]*status\(400\)/);
  });
});
