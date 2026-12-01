import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { distillNotes, normalizeSections, bulletKey, DEFAULTS } from '../meetingNotesDistill.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// "It is a bit TOO MUCH information with the notes. It needs to grab the most
// important info, not literally everything." The saved Notes were the live
// log verbatim — built to grow and never shrink. Now they are the summary
// model's distilled sections from the full transcript, hard-capped, with the
// live notes only as the fallback.

const live = {
  title: 'Content sourcing',
  summary: 'How clips get found and repurposed.',
  sections: Array.from({ length: 12 }, (_, i) => ({
    heading: `Topic ${i}`,
    bullets: Array.from({ length: 9 }, (_, j) => `Point ${i}.${j} about the workflow and the process.`),
  })),
  decisions: ['Use Instagram as the sourcing pool.'],
  action_items: [{ task: 'Download the original scene', owner: 'Abu', deadline: null }],
};

describe('distillNotes — the saved Notes are the model\'s distilled sections', () => {
  it('prefers the model\'s sections and reports it', () => {
    const out = distillNotes([{ heading: 'Repost detection', bullets: ['Cutting a scene from the original movie is treated as new content, not a repost.'] }], live);
    expect(out.distilled).toBe('model');
    expect(out.sections).toEqual([{ heading: 'Repost detection', bullets: ['Cutting a scene from the original movie is treated as new content, not a repost.'] }]);
    // metadata still comes from the live notes
    expect(out.title).toBe('Content sourcing');
    expect(out.decisions).toEqual(live.decisions);
    expect(out.action_items).toEqual(live.action_items);
  });

  it('falls back to the live notes when the model gave nothing usable — capped, so the page can never be worse than the caps', () => {
    for (const bad of [null, undefined, [], 'x', [{ heading: '', bullets: ['a'] }], [{ heading: 'H', bullets: [] }]]) {
      const out = distillNotes(bad, live);
      expect(out.distilled).toBe('live');
      expect(out.sections.length).toBe(DEFAULTS.maxSections);
      for (const s of out.sections) expect(s.bullets.length).toBeLessThanOrEqual(DEFAULTS.maxBullets);
    }
  });

  it('caps the model\'s sections too — the prompt asks for few, the caps make it a guarantee', () => {
    const out = distillNotes(live.sections, null, { maxSections: 3, maxBullets: 2 });
    expect(out.sections.length).toBe(3);
    expect(out.sections.every((s) => s.bullets.length === 2)).toBe(true);
  });

  it('is null only when there is nothing at all, and keeps decisions/action items even with no sections', () => {
    expect(distillNotes(null, null)).toBeNull();
    expect(distillNotes([], { sections: [], decisions: [], action_items: [] })).toBeNull();
    const out = distillNotes([], { sections: [], decisions: ['Ship it.'], action_items: [] });
    expect(out.distilled).toBe('none');
    expect(out.sections).toEqual([]);
    expect(out.decisions).toEqual(['Ship it.']);
  });
});

describe('normalizeSections — cleaning that the model cannot be trusted to do', () => {
  it('folds near-duplicate bullets (case, punctuation, filler opener, one a prefix of the other)', () => {
    const [s] = normalizeSections([{ heading: 'H', bullets: [
      'The budget is $40k.', 'budget is $40k', 'Budget is $40k for Q3, approved by Dana.', 'Launch moves to May.',
    ] }], DEFAULTS);
    expect(s.bullets).toEqual(['The budget is $40k.', 'Launch moves to May.']);
  });

  it('drops empty bullets and headings, duplicate headings, and truncates long text', () => {
    const out = normalizeSections([
      { heading: '  ', bullets: ['x'] },
      { heading: 'Plan', bullets: ['', '  ', 42, null, 'Real point.'] },
      { heading: 'plan', bullets: ['Duplicate heading, dropped.'] },
      { heading: 'Long', bullets: ['y'.repeat(1000)] },
    ], DEFAULTS);
    expect(out.map((s) => s.heading)).toEqual(['Plan', 'Long']);
    expect(out[0].bullets).toEqual(['Real point.']);
    expect(out[1].bullets[0].length).toBe(DEFAULTS.maxBulletChars);
  });

  it('bulletKey strips what makes two identical sentences look different', () => {
    expect(bulletKey('The budget is $40k.')).toBe(bulletKey('budget is 40k'));
    expect(bulletKey('This process aims to…')).toBe(bulletKey('process aims to'));
  });
});

describe('wiring in routes/meetings.js', () => {
  const src = read('routes/meetings.js');

  it('the summary prompt asks for distilled "notes" with the density rule, and the parser reads them', () => {
    const p = src.slice(src.indexOf('const MEETING_NOTES_PROMPT'), src.indexOf('const LIVE_NOTES_PROMPT'));
    expect(p).toContain('"notes": [ { "heading": "Topic name", "bullets": ["one point that matters"] } ]');
    expect(p).toMatch(/At most 6 sections, 2-4 bullets each/);
    expect(p).toMatch(/Drop process narration/);
    expect(src).toContain('notesSections = Array.isArray(parsed.notes) ? parsed.notes : null;');
  });

  it('/summarize stores the distilled notes, not the raw live log; /resummarize replaces them the same way', () => {
    expect(src).toContain('const savedNotes = distillNotes(notesSections, _cleanLive);');
    expect(src).toContain('JSON.stringify(savedNotes),');
    expect(src).not.toMatch(/JSON\.stringify\(_sanitizeLiveNotes\(liveNotes\)\),\s*\]/);
    expect(src).toContain('live_notes = COALESCE($8::jsonb, live_notes)');
  });

  it('the live prompt now asks for density too, while keeping its never-shrink contract for the live panel', () => {
    const p = src.slice(src.indexOf('const LIVE_NOTES_PROMPT'), src.indexOf('// ── Resolve user ID'));
    expect(p).toMatch(/A bullet earns its place/);
    expect(p).toMatch(/Aim for 3-5 bullets per section/);
    expect(p).toMatch(/NEVER return fewer sections than you were given/);
  });
});
