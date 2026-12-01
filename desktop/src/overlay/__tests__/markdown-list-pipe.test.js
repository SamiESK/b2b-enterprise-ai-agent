import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../../shared/markdown.js';

// ── A BULLET IS NOT A TABLE ─────────────────────────────────────────────────
//
// Asked "what do I have in my calendar?", the model answers with lines like
//
//   * **Title**: Project Brainstorm | **Time**: Sep 23, 2026, 10:00 AM
//
// The table detector accepted ANY line containing a pipe as a possible table
// header, so those lines went into the table buffer, never reached the list
// branch, and flushTable re-emitted them as paragraphs. The user saw a literal
// "*" at the start of every row and no bullets at all.
//
// Block constructs now win over the loose header guess. A real table still
// opens with a pipe, or with a bare header followed by a delimiter row, and
// both are unaffected.

describe('list items that contain a pipe still render as lists', () => {
  it('renders the exact calendar answer as a real list, with no stray asterisk', () => {
    const html = renderMarkdown(
      'Here are your upcoming calendar events:\n\n' +
      '* **Title**: Project Brainstorm | **Time**: Sep 23, 2026, 10:00 AM - 11:00 AM EDT\n' +
      '* **Title**: Client Meeting | **Time**: Sep 24, 2026, 2:00 PM - 3:00 PM EDT'
    );
    expect(html).toContain('<ul>');
    expect(html).toContain('<li><strong>Title</strong>: Project Brainstorm | <strong>Time</strong>:');
    expect(html).toContain('</ul>');
    // The bug's fingerprint: a paragraph beginning with a bare bullet marker.
    expect(html).not.toMatch(/<p>\s*\*/);
  });

  it('works for every bullet marker and for ordered lists', () => {
    for (const marker of ['-', '*', '+']) {
      expect(renderMarkdown(`${marker} a | b`), marker).toContain('<li>a | b</li>');
    }
    expect(renderMarkdown('1. a | b')).toContain('<ol><li>a | b</li></ol>');
  });

  it('still nests indented items that contain pipes', () => {
    const html = renderMarkdown('* top | x\n  * child | y');
    expect(html).toContain('<li>top | x');
    expect(html).toContain('<li>child | y');
    expect((html.match(/<ul>/g) || []).length).toBe(2);
  });
});

describe('real tables are untouched', () => {
  it('renders a pipe-led table', () => {
    const html = renderMarkdown('| Name | Age |\n| --- | --- |\n| Ana | 31 |');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>Name</th>');
    expect(html).toContain('<td>Ana</td>');
  });

  it('renders a bare-header table (no leading pipe)', () => {
    const html = renderMarkdown('Name | Age\n--- | ---\nAna | 31');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>Age</th>');
  });
});

describe('the other block constructs a pipe used to swallow', () => {
  it('a heading containing a pipe is still a heading', () => {
    expect(renderMarkdown('## Costs | 2026')).toMatch(/<h4>Costs \| 2026<\/h4>/);
  });

  it('a blockquote containing a pipe is still a blockquote', () => {
    expect(renderMarkdown('> a | b')).toContain('<blockquote>a | b</blockquote>');
  });
});
