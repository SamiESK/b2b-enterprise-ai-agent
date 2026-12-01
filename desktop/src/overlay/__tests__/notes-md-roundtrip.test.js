import { describe, it, expect } from 'vitest';
import { notesMdToHtml, notesHtmlToMd, notesMdToPlain } from '../../shared/notes-md.js';

/**
 * The editors render markdown to HTML and serialize the DOM back on every
 * autosave. Measured before this pair existed: one no-op open+save in the strip
 * turned `# Title` into `### Title`, dropped backticks and URLs, and merged the
 * cells of a table into one word. These tests pin the property that stops
 * that class of bug outright: render ∘ serialize is the identity on the
 * markdown the editors produce.
 */

function roundTrip(md) {
  const root = document.createElement('div');
  root.innerHTML = notesMdToHtml(md);
  return notesHtmlToMd(root);
}

const FIXTURE = [
  '# Title',
  '',
  'Call `npm test` before pushing. See [the docs](https://example.com/docs) and **bold**, *em*, ~~gone~~, ++under++.',
  '',
  '## Section',
  '',
  '- one',
  '- two with `code`',
  '  - nested a',
  '  - nested b',
  '- three',
  '',
  '1. first',
  '2. second',
  '',
  '> quoted line',
  '> second quoted line',
  '',
  '```js',
  'const a = 1;',
  '```',
  '',
  '---',
  '',
  '### Sub',
  '',
  'plain paragraph',
  'next line is its own paragraph',
  '',
  'after a blank line',
].join('\n');

describe('notes markdown round-trips through the editor unchanged', () => {
  it('the whole fixture is a fixed point', () => {
    expect(roundTrip(FIXTURE)).toBe(FIXTURE);
  });

  it('every block type alone', () => {
    for (const md of [
      '# H1', '## H2', '### H3',
      'para',
      'a\nb',
      'a\n\nb',
      '- a\n- b',
      '1. a\n2. b',
      '- a\n  - b\n    - c\n- d',
      '1. a\n  - b\n2. c',
      '> q',
      '> a\n> b',
      '```\ncode\n```',
      '```py\nprint(1)\n```',
      '---',
      '**b** *i* ~~s~~ ++u++ `c` [l](https://x.example)',
      '***both***',
      '# T\n\nbody',
      '- a\n\nb',
      'a\n\n- b',
      'a\n# T',
    ]) {
      expect(roundTrip(md), md).toBe(md);
    }
  });

  it('a list butted against the next block gains the blank line the list always writes', () => {
    // Not an identity — a normalisation, and a stable one: the second pass
    // returns exactly what the first produced.
    expect(roundTrip('- a\n# T')).toBe('- a\n\n# T');
    expect(roundTrip('- a\n\n# T')).toBe('- a\n\n# T');
  });

  it('is idempotent after one normalising pass on sloppy input', () => {
    // Three blank lines, trailing spaces, CRLF — the first pass normalises,
    // the second must change nothing.
    const sloppy = '# T   \r\n\r\n\r\n\r\nbody  \r\n\r\n\r\n- a\r\n';
    const once = roundTrip(sloppy);
    expect(roundTrip(once)).toBe(once);
    expect(once).toBe('# T\n\nbody\n\n- a');
  });
});

describe('what the editors actually write comes back as sane markdown', () => {
  const md = (html) => { const d = document.createElement('div'); d.innerHTML = html; return notesHtmlToMd(d); };

  it('bare root text followed by Chromium divs keeps its line', () => {
    // Before the first Enter contenteditable has a bare text node at the root;
    // after it, <div>s. Without a break between them "hello" and "world" fused.
    expect(md('hello<div>world</div>')).toBe('hello\nworld');
  });

  it('an empty Chromium line is a blank line', () => {
    expect(md('<div>a</div><div><br></div><div>b</div>')).toBe('a\n\nb');
  });

  it('formatBlock headings and execCommand marks', () => {
    expect(md('<h1>T</h1><div><b>bold</b> and <i>em</i> and <strike>s</strike></div>')).toBe('# T\n\n**bold** and *em* and ~~s~~');
  });

  it('moves whitespace outside emphasis so it still parses', () => {
    expect(md('<b>bold </b>next')).toBe('**bold** next');
    expect(md('a<b> </b>x')).toBe('a x');
  });

  it('NBSP from contenteditable becomes a space', () => {
    expect(md('<div>a\u00a0b</div>')).toBe('a b');
  });

  it('nested lists indent two spaces per level', () => {
    expect(md('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>')).toBe('- a\n  - b\n- c');
  });

  it('inline code is preserved, links keep https and drop the rest', () => {
    expect(md('<p>x <code>y</code> <a href="https://a.example">z</a> <a href="javascript:1">w</a></p>')).toBe('x `y` [z](https://a.example) w');
  });

  it('h4–h6 (from pasted HTML) clamp to h3 rather than vanishing', () => {
    expect(md('<h5>deep</h5>')).toBe('### deep');
  });

  it('underline survives the save as ++x++ and comes back as <u>', () => {
    // The U button had been in both toolbars since the editor existed, and the
    // underline lasted exactly until the first autosave. CommonMark has no
    // underline; the editors' markdown now does.
    expect(md('<u>u</u>')).toBe('++u++');
    expect(md('a<u>b </u>c')).toBe('a++b++ c');
    expect(notesMdToHtml('++u++')).toBe('<p><u>u</u></p>');
  });
});

describe('rendering is safe', () => {
  it('escapes HTML in every position', () => {
    const html = notesMdToHtml('# <img src=x onerror=1>\n\n<script>1</script>\n\n- <b>x</b>\n\n> <i>q</i>\n\n```\n<s>\n```');
    expect(html).not.toMatch(/<img|<script|<b>|<i>|<s>/);
  });

  it('does not emphasise inside code spans or URLs', () => {
    expect(notesMdToHtml('`**y**`')).toContain('<code>**y**</code>');
    expect(notesMdToHtml('[x](https://a.example/**b**)')).toContain('href="https://a.example/**b**"');
  });

  it('leaves no placeholder behind', () => {
    expect(notesMdToHtml('[see `x`](https://a.example) and `y`')).not.toContain('\u0000');
  });
});

describe('plain text for previews', () => {
  it('strips every marker', () => {
    expect(notesMdToPlain(FIXTURE)).toBe(
      'Title Call npm test before pushing. See the docs and bold, em, gone, under. Section one two with code nested a nested b three first second quoted line second quoted line const a = 1; Sub plain paragraph next line is its own paragraph after a blank line'
    );
  });
});
