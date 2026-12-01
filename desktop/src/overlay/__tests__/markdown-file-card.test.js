import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseFileMeta } from '../../shared/action-cards.js';

// "The app should be able to generate .md files" (2026-11-08). The server makes
// it (server/__tests__/markdown-file.test.js); here, what the desktop shows of
// it. Its finished card, Download and Save to Drive read the file's own name
// and bytes, so a .md needs nothing of its own there.
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);

describe('a Markdown file on the desktop', () => {
  it('the card says what it is making while the block streams in', () => {
    expect(parseFileMeta('Here you go.\n[FILE]{"type":"md","filename":"README.md"')).toEqual({ format: 'MD', name: 'README' });
    expect(parseFileMeta('[FILE]{"type":"markdown","filename":"notes.md","content":"# N')).toEqual({ format: 'MD', name: 'notes' });
  });

  it('a card from history is made again by the generator the server uses, which the app carries', async () => {
    const { generateFile } = require_(path.resolve(D, '..', 'server', 'fileGenerator.js'));
    const f = await generateFile({ type: 'md', filename: 'README', content: '# Todo\r\n' });
    expect([f.filename, f.mime, f.buffer.toString('utf8')]).toEqual(['README.md', 'text/markdown', '# Todo\n']);
    expect(read('scripts/stage-server.js')).toContain("'fileGenerator.js'");
  });

  it('Help says it can make one', () => {
    expect(read('src/overlay/help-content.js')).toContain('a file (PDF, Word, Excel, CSV or Markdown)');
  });
});
