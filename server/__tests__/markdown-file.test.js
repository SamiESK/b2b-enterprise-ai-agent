import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// "The app should be able to generate .md files" (2026-11-08). A Markdown file
// is made like a PDF or a Word file: a [FILE] block the model writes (or the
// route's forced retry), built by fileGenerator, with Download, Save to Drive,
// OneDrive and an email attachment, on the desktop and the phone. A request for
// an answer only FORMATTED in Markdown is not a file.
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const { generateFile } = require_(path.resolve(SERVER, 'fileGenerator.js'));
const md = async (spec) => { const f = await generateFile(spec); return { ...f, text: f.buffer.toString('utf8') }; };

describe('a Markdown file', () => {
  it('is the model\'s own text, as written: line endings made \\n, one newline at the end, text/markdown', async () => {
    const f = await md({ type: 'md', filename: 'README.md', content: '# Todo\r\n\r\nA small app.\r\n\r\n```bash\nnpm i\n```\n\n\n' });
    expect(f.filename).toBe('README.md');
    expect(f.mime).toBe('text/markdown');
    expect(f.text).toBe('# Todo\n\nA small app.\n\n```bash\nnpm i\n```\n');
  });

  it('whatever the model calls the type: md, MD, markdown, .md', async () => {
    for (const type of ['md', 'MD', 'markdown', 'Markdown', '.md']) {
      const f = await md({ type, filename: 'a.md', content: 'x' });
      expect([f.mime, f.text], type).toEqual(['text/markdown', 'x\n']);
    }
  });

  it('a spec in the PDF / Word shape is written out as Markdown: title, headings, body, a table', async () => {
    const f = await md({
      type: 'md', filename: 'recap.md', title: 'Q3 recap',
      sections: [
        { heading: 'Wins', body: '- Shipped **drafts**\r\n- Faster updates', image: { index: 0, caption: 'chart' } },
        { heading: 'Numbers', table: { headers: ['Metric', 'Value'], rows: [['Signups', '1,200'], ['Churn | net', '2%'], ['Only one'], ['Two\nlines', 3]] } },
      ],
    });
    expect(f.text).toBe([
      '# Q3 recap', '', '## Wins', '', '- Shipped **drafts**', '- Faster updates', '', '## Numbers', '',
      '| Metric | Value |', '| --- | --- |', '| Signups | 1,200 |', '| Churn \\| net | 2% |', '| Only one |  |', '| Two lines | 3 |', '',
    ].join('\n'));
    // An image has nowhere to go in a .md file: no placeholder, no failure.
    expect(f.text).not.toMatch(/image|chart/i);
  });

  it('so does a table\'s spec: headers and rows, or sheets', async () => {
    expect((await md({ type: 'md', headers: ['Item', 'Cost'], rows: [['Flights', 7200]] })).text)
      .toBe('| Item | Cost |\n| --- | --- |\n| Flights | 7200 |\n');
    expect((await md({ type: 'md', sheets: [{ name: 'Budget', headers: ['A'], rows: [['1']] }] })).text)
      .toBe('## Budget\n\n| A |\n| --- |\n| 1 |\n');
  });

  it('nothing to write is an empty file, never an error', async () => {
    expect((await md({ type: 'md', filename: 'x.md' })).text).toBe('\n');
  });
});

describe('its name ends in its type', () => {
  const nameOf = async (spec) => (await generateFile(spec)).filename;

  it('a Markdown file is .md whatever the model named it', async () => {
    expect(await nameOf({ type: 'md', filename: 'README', content: 'x' })).toBe('README.md');
    expect(await nameOf({ type: 'md', filename: 'notes.txt', content: 'x' })).toBe('notes.md');
    expect(await nameOf({ type: 'md', filename: 'budget.pdf', content: 'x' })).toBe('budget.md');
    expect(await nameOf({ type: 'md', filename: 'notes.markdown', content: 'x' })).toBe('notes.markdown');
    expect(await nameOf({ type: 'md', filename: 'v1.2', content: 'x' })).toBe('v1.2.md');
  });

  it('no name: file.md, never one that says QuickMind (ADR 0037)', async () => {
    expect(await nameOf({ type: 'md', content: 'x' })).toBe('file.md');
    expect(await nameOf({ type: 'csv', headers: ['a'], rows: [] })).toBe('file.csv');
  });

  it('the other types too, and a name already right is left alone', async () => {
    expect(await nameOf({ type: 'csv', filename: 'Report', headers: ['a'], rows: [] })).toBe('Report.csv');
    expect(await nameOf({ type: 'csv', filename: 'data.txt', headers: ['a'], rows: [] })).toBe('data.csv');
    expect(await nameOf({ type: 'csv', filename: 'Q3 numbers.csv', headers: ['a'], rows: [] })).toBe('Q3 numbers.csv');
    // A type fileGenerator does not make keeps the name it was given.
    expect(await nameOf({ type: 'txt', filename: 'notes.log', content: 'x' })).toBe('notes.log');
  });
});

describe('it goes wherever a file goes', () => {
  it('Drive keeps it a .md (a name with an unknown extension was renamed .pdf)', async () => {
    const D = require_(path.resolve(SERVER, 'integrations/driveUpload.js'));
    expect(D.MIME_BY_EXT.md).toBe('text/markdown');
    expect(D.safeName('notes.md', 'text/markdown')).toBe('notes.md');
    expect(D.safeName('notes', 'text/markdown')).toBe('notes.md');
    expect(D.mimeFor('notes.md', '')).toBe('text/markdown');
    const calls = [];
    const fetchImpl = async (url, opts) => { calls.push(opts); return { ok: true, status: 200, json: async () => ({ id: 'a', name: 'README.md', webViewLink: 'https://x' }) }; };
    const r = await D.uploadToDrive('tok', { filename: 'README.md', mime: 'text/markdown', buffer: Buffer.from('# Hi\n') }, { fetchImpl });
    expect(r.ok).toBe(true);
    expect(calls[0].body.toString('utf8')).toContain('{"name":"README.md","mimeType":"text/markdown"}');
  });

  it('an email attachment says text/markdown; OneDrive takes the type as it is', () => {
    const { buildMimeMessage } = require_(path.resolve(SERVER, 'integrations/actions.js'));
    const raw = buildMimeMessage({ to: 'a@b.co', subject: 'Notes', body: 'Here.', boundary: 'b1', attachment: { filename: 'notes.md', mime: 'text/markdown', buffer: Buffer.from('# Notes\n') } });
    expect(raw).toContain('Content-Type: text/markdown; name="notes.md"');
    expect(read('integrations/actions.js')).toMatch(/'Content-Type': \/\^\[\\w\.\+-\]\+\\\/\[\\w\.\+-\]\+\$\/\.test\(String\(file\.mime \|\| ''\)\) \? file\.mime/);
  });

  it('save to Drive and to OneDrive say it is one of the files they save', () => {
    const { ACTION_CAPABILITIES } = require_(path.resolve(SERVER, 'integrations/actions.js'));
    const all = JSON.stringify(ACTION_CAPABILITIES);
    expect(all).toContain('the most recent PDF, Word, Excel, CSV or Markdown file) to the user\'s Google Drive');
    expect(all).toContain('the most recent PDF, Word, Excel, CSV or Markdown file) to the user\'s OneDrive');
  });
});

describe('the model is told', () => {
  const { __prompt } = require_(path.resolve(SERVER, 'actionEngine.js'));

  it('how to write one, with its line breaks and quotes escaped, and that Markdown FORMATTING is not a file', () => {
    for (const p of [__prompt.COMBINED_SYSTEM_PROMPT, __prompt.COMBINED_SYSTEM_PROMPT_LOOKUPS]) {
      expect(p).toContain('(CSV, PDF, Word document, Excel spreadsheet, Markdown .md file)');
      expect(p).toContain('- MD:   [FILE]{"type":"md","filename":"name.md","content":"# Title\\n\\nThe whole document, in Markdown"}[/FILE]');
      expect(p).toContain('every line break written \\n and every double quote \\"');
      expect(p).toContain('Asking for an answer written or formatted in Markdown is NOT a request for a file: answer in the chat.');
      // A change to what is on screen is still no file of any kind.
      expect(p).toContain('never answer it with a file of any kind (CSV, Excel, PDF, Word, Markdown)');
    }
  });

  it('the route\'s forced retry can make one when the reply promised a .md file and left it out', () => {
    const ai = read('routes/ai.js');
    const spec = ai.slice(ai.indexOf('const _specSys = `'), ai.indexOf('`;', ai.indexOf('const _specSys = `')));
    expect(spec).toContain('- MD:   [FILE]{"type":"md","filename":"name.md","content":"# Title\\\\n\\\\nThe whole document, in Markdown"}[/FILE]');
    expect(spec).toContain('Pick the format the user asked for (default PDF; a markdown or .md file is MD).');
  });

  it('and so is anyone who asks what QuickMind can make', () => {
    const guide = read('productGuide.js');
    expect(guide).toContain('files (PDF, Word, Excel, CSV, Markdown) with Download and Save to Drive');
    expect(guide).toContain('- Files: PDF, Word, Excel (several sheets), CSV and Markdown (.md).');
  });
});

describe('asking for a .md file is asking for a file; asking for Markdown is not', () => {
  const S = require_(path.resolve(SERVER, 'screenEditIntent.js'));
  const N = require_(path.resolve(SERVER, 'noteIntent.js'));

  it('a markdown FILE of what is on screen is made, like "give me a PDF of it"', () => {
    for (const c of ['fix the typos in this doc and give me a markdown file of it', 'clean up this page and make a .md of it', 'update this doc and export it as an md file']) {
      expect(S.namesFile(c), c).toBe(true);
      expect(S.editsWhatsOnScreen(c), c).toBe(false);
    }
  });

  it('Markdown as a way of writing a change to what is on screen is still that change, no file', () => {
    for (const c of ['rewrite this doc in markdown', 'format this doc in markdown']) {
      expect(S.namesFile(c), c).toBe(false);
      expect(S.editsWhatsOnScreen(c), c).toBe(true);
    }
  });

  it('a note asked for as a .md file is a file: no note is forced in its place, even when the reply talks of their notes', () => {
    // A reply that says it saved something to their notes is what forces a
    // note, and what calls off a forced file, unless the request named a file.
    const reply = 'Done: I saved it to your notes as a Markdown file.';
    expect(N.claimsNote(reply)).toBe(true);
    for (const c of ['save my Acme note as a markdown file', 'put my Acme note in a .md']) {
      expect(N.suppressForcedFile(c, reply), c).toBe(false);
      expect(N.needsForcedNote(c, reply, { isQuestion: false, history: [] }), c).toBe(false);
    }
  });
});
