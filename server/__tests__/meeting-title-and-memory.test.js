import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Two things a Claude directory reviewer saw while testing the connector:
//   1. meetings listed as "This meeting, presented as an episode, discusses the"
//      — the summary's first eight words, cut mid-sentence;
//   2. a memory search whose top result was a whole captured web page under a
//      tracking-laden URL.
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const read = (...p) => readFileSync(path.resolve(ROOT, ...p), 'utf8');
const { meetingTitle, TITLE_MAX } = require_(path.resolve(ROOT, 'server/meetingTitle.js'));
const F = require_(path.resolve(ROOT, 'server/aiAppsFormat.js'));

describe('a meeting is named, not truncated', () => {
  it('drops the "this meeting discussed" opener and keeps the subject', () => {
    expect(meetingTitle({ summary: 'The meeting primarily discussed two Instagram-related business models: content sourcing and repurposing.' }))
      .toBe('Two Instagram-related business models');
    expect(meetingTitle({ summary: '{"summary":"In this call the team reviewed the launch checklist."}' })).toBe('Launch checklist');
    expect(meetingTitle({ summary: 'Discussed pricing tiers. Then hiring.' })).toBe('Pricing tiers');
  });

  it('prefers a topic label to a clause that would have to be cut', () => {
    const m = {
      summary: 'This meeting, presented as an episode, discusses the unprecedented scale of military leadership turnover in both the United States and China.',
      topics_discussed: ['Military leadership purges in the US and China', 'WWII parallels'],
    };
    expect(meetingTitle(m)).toBe('Military leadership purges in the US and China');
  });

  it('when it must shorten, it ends on a whole word, never on "the" or "of"', () => {
    const t = meetingTitle({ summary: 'This meeting, presented as an episode, discusses the unprecedented scale of military leadership turnover in both the United States and China.' });
    expect(t.endsWith('…')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(TITLE_MAX + 1);
    expect(t).not.toMatch(/\b(the|of|in|both|and)…$/i);
    expect(t).not.toMatch(/^(This|The) meeting/);
  });

  it('a clean first sentence is left alone; no summary falls back to the app', () => {
    expect(meetingTitle({ summary: 'Q3 budget review with Dana. We cut ads.' })).toBe('Q3 budget review with Dana');
    expect(meetingTitle({ summary: '', app_context: 'Zoom' })).toBe('Zoom');
    expect(meetingTitle({})).toBe('Meeting');
  });

  it('one title everywhere: the connector, /api/meetings, and the desktop read it', () => {
    expect(read('server/aiAppsFormat.js')).toMatch(/require\('\.\/meetingTitle'\)/);
    expect(read('server/aiAppsService.js')).toMatch(/speaker_names, topics_discussed/);
    const routes = read('server/routes/meetings.js');
    expect(routes).toMatch(/meetings: rows\.map\(\(m\) => \(\{ \.\.\.m, title: meetingTitle\(m\) \}\)\)/);
    expect(routes).toMatch(/\{ \.\.\.rows\[0\], title: meetingTitle\(rows\[0\]\) \}/);
    expect(read('desktop/src/overlay/meetings.js')).toMatch(/if \(m && typeof m\.title === 'string' && m\.title\.trim\(\)\) return m\.title\.trim\(\);/);
  });
});

describe('memory search returns memories, not page dumps', () => {
  const PAGE = '[SOURCE_EXCERPT] (noted 13 days ago) [Focused app: Code — .env — QuickMind]\n\n'
    + '[Browser tab — Codex in ChatGPT · https://chatgpt.com/codex/?utm_source=google&gclid=CjwKCAjw]\n'
    + 'Go to Cloud\n\nAbout\nFeatures\n' + 'Codex reliably completes tasks end to end. '.repeat(40);

  it('an excerpt keeps its age, gains a short source, loses the tracking query, and is capped', () => {
    const r = F.memoryResult(PAGE);
    expect(r.kind).toBe('excerpt');
    expect(r.text.startsWith('(noted 13 days ago; browser tab: Codex in ChatGPT, chatgpt.com/codex) Go to Cloud About Features')).toBe(true);
    expect(r.text).not.toMatch(/utm_|gclid|\[Focused app|\[Browser tab|\n/);
    expect(r.text.length).toBeLessThanOrEqual(F.EXCERPT_MAX_CHARS + 120);
    expect(r.text.endsWith('…')).toBe(true);
  });

  it('a short excerpt and a memory come through as they were', () => {
    expect(F.memoryResult('[SOURCE_EXCERPT] (noted 2d ago) he said ship it')).toEqual({ kind: 'excerpt', text: '(noted 2d ago) he said ship it' });
    expect(F.memoryResult('(noted today) Prefers Friday deploys')).toEqual({ kind: 'memory', text: '(noted today) Prefers Friday deploys' });
  });

  it('memories are listed before raw excerpts', () => {
    const rs = F.orderMemoryResults([F.memoryResult(PAGE), F.memoryResult('Prefers Friday deploys')]);
    expect(rs.map((r) => r.kind)).toEqual(['memory', 'excerpt']);
    expect(read('server/aiAppsService.js')).toMatch(/F\.orderMemoryResults\(rows\.map\(F\.memoryResult\)\)/);
  });
});
