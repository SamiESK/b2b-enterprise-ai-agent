import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const N = require('../library/normalize');
const { chunkParts } = require('../library/chunk');

describe('Arabic and English are normalised the same way for passages and questions', () => {
  it('spelling variants of Arabic match each other', () => {
    const same = (a, b) => expect(N.forSearch(a), `${a} / ${b}`).toBe(N.forSearch(b));
    same('أحمد', 'احمد');
    same('إدارة', 'اداره');
    same('آخر', 'اخر');
    same('مستشفى', 'مستشفي');
    same('مَدْرَسَةٌ', 'مدرسه');
    same('ســـفر', 'سفر');
    same('رقم ١٥٠', 'رقم 150');
    same('السفر', 'سفر');
    same('والموظفين', 'موظفين');
  });

  it('English is lower-cased and otherwise left alone; nothing outside a-z is dropped', () => {
    expect(N.forSearch('Travel Allowance, 2026!')).toBe('travel allowance 2026');
    expect(N.forSearch('café naïve')).toBe('café naïve');
    expect(N.forSearch('بدل Travel')).toBe('بدل travel');
  });

  it('a question keeps its words, not its filler, and becomes a safe prefix query', () => {
    expect(N.queryWords('What is our travel allowance for the conference?')).toEqual(['travel', 'allowance', 'conference']);
    expect(N.queryWords('ما هو بدل السفر في الخارج؟')).toEqual(['بدل', 'سفر', 'خارج']);
    expect(N.tsQuery(["o'brien", 'x'])).toBe("'obrien':* | 'x':*");
    expect(N.tsQuery([])).toBe('');
  });

  it('cleaning keeps the text and its line breaks, turns presentation forms into letters, drops control characters', () => {
    expect(N.clean('ﺍﻟﺴﻔﺮ\r\nline\u0000 two\n\n\n\nend')).toBe('السفر\nline two\n\nend');
  });
});

describe('passages', () => {
  it('none is longer than the embedder takes, and each keeps its page', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence ${i} of a long policy paragraph about travel.`).join(' ');
    const parts = [{ locator: { page: 1 }, text: `Short intro.\n\n${long}` }, { locator: { page: 2 }, text: 'Page two.' }];
    const chunks = chunkParts(parts, { maxChars: 500 });
    expect(chunks.every((c) => c.content.length <= 500)).toBe(true);
    expect(chunks.filter((c) => c.locator.page === 1).map((c) => c.content).join(' ').replace(/\s+/g, ' ')).toBe(`Short intro. ${long}`.replace(/\s+/g, ' '));
    expect(chunks[chunks.length - 1]).toEqual({ ord: chunks.length - 1, locator: { page: 2 }, content: 'Page two.' });
    expect(chunks.map((c) => c.ord)).toEqual(chunks.map((_, i) => i));
  });

  it('a text with no spaces is still cut to size', () => {
    const chunks = chunkParts([{ locator: {}, text: 'x'.repeat(4500) }], { maxChars: 2000 });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((c) => c.content.length <= 2000)).toBe(true);
    expect(chunks.map((c) => c.content).join('')).toBe('x'.repeat(4500));
  });
});
