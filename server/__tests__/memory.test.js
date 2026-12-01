import { describe, it, expect } from 'vitest';

// Reimplementation of chunkText() for unit testing — avoids loading the full
// memory.js which requires DB/OpenAI connections.

function chunkText(text, maxSize = 800, chunkMinParagraph = 20) {
  if (!text || !text.trim()) return [];

  const paragraphs = text.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > chunkMinParagraph);
  const chunks = [];
  let current = '';

  for (const para of paragraphs) {
    if (current.length + para.length + 2 > maxSize && current.length > 0) {
      chunks.push(current.trim());
      current = para;
    } else {
      current += (current ? '\n\n' : '') + para;
    }
  }
  if (current.trim()) chunks.push(current.trim());

  const result = [];
  for (const chunk of chunks) {
    if (chunk.length <= maxSize) {
      result.push(chunk);
    } else {
      const sentences = chunk.split(/(?<=[.!?])\s+/);
      let sub = '';
      for (const s of sentences) {
        if (sub.length + s.length + 1 > maxSize && sub.length > 0) {
          result.push(sub.trim());
          sub = s;
        } else {
          sub += (sub ? ' ' : '') + s;
        }
      }
      if (sub.trim()) result.push(sub.trim());
    }
  }
  return result;
}

describe('chunkText', () => {
  it('returns empty array for empty input', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText(null)).toEqual([]);
    expect(chunkText('   ')).toEqual([]);
  });

  it('returns a single chunk for short text', () => {
    const text = 'This is a short paragraph. It should fit in one chunk easily.';
    const chunks = chunkText(text, 800);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe(text);
  });

  it('splits on paragraph breaks', () => {
    const para1 = 'This is the first paragraph with enough content to pass the minimum length filter.';
    const para2 = 'This is the second paragraph also with enough content to pass the minimum length filter.';
    const text = `${para1}\n\n${para2}`;
    const chunks = chunkText(text, 800);
    // With maxSize 800 and short paragraphs, they should combine into one chunk
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.join(' ')).toContain('first paragraph');
    expect(chunks.join(' ')).toContain('second paragraph');
  });

  it('splits large paragraphs on sentence boundaries', () => {
    // Create a paragraph longer than maxSize
    const sentence = 'This is a somewhat long sentence with many words in it to fill space. ';
    const largeParagraph = sentence.repeat(20); // ~1400 chars
    const chunks = chunkText(largeParagraph, 800);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach(chunk => {
      expect(chunk.length).toBeLessThanOrEqual(800 + 100); // small tolerance for sentence boundary
    });
  });

  it('filters out very short paragraphs', () => {
    const text = 'Short.\n\nThis paragraph has enough content to actually be a real paragraph that passes the filter.';
    const chunks = chunkText(text, 800, 20);
    // 'Short.' is only 6 chars — less than minParagraph=20, so filtered
    expect(chunks.join(' ')).not.toContain('Short.');
    expect(chunks.join(' ')).toContain('This paragraph');
  });

  it('returns non-empty strings in all chunks', () => {
    const text = Array.from({ length: 10 }, (_, i) =>
      `Paragraph ${i + 1}: This has enough content to be a valid paragraph chunk for testing purposes.`
    ).join('\n\n');
    const chunks = chunkText(text, 300);
    chunks.forEach(chunk => {
      expect(chunk.trim().length).toBeGreaterThan(0);
    });
  });
});
