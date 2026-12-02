import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (r) => readFileSync(path.join(ROOT, r), 'utf8');
const MSGS = read('server/db/messages.js');
const CONVS = read('server/db/conversations.js');
const MIGR = read('server/migrations.js');
const RENDER = read('desktop/src/strip/conv-renderer.js');

describe('message timestamps survive a restart', () => {
  it('the column exists and is populated by default', () => {
    expect(MIGR).toMatch(/created_at\s+TIMESTAMPTZ DEFAULT NOW\(\)/);
  });

  it('the single-conversation load selects it and maps it to ts', () => {
    const q = MSGS.slice(MSGS.indexOf('async function getConversationMessages'));
    expect(q).toMatch(/SELECT role, content,[^`]*created_at FROM messages/);
    expect(q).toMatch(/ts: r\.created_at\.toISOString\(\)/);
  });

  it('the BULK startup sync does too — the path that made this visible', () => {
    const q = CONVS.slice(CONVS.indexOf('SELECT conversation_id, role, content'));
    expect(q.slice(0, 200)).toMatch(/created_at/);
    expect(q).toMatch(/ts: m\.created_at\.toISOString\(\)/);
  });

  it('tolerates a row without one instead of throwing on null', () => {
    for (const src of [MSGS, CONVS]) {
      expect(src).toMatch(/\.\.\.\((?:r|m)\.created_at \? \{ ts:/);
    }
  });

  it('sends a shape the renderer already accepts', () => {
    expect(RENDER).toMatch(/aiTs \? new Date\(aiTs\) : undefined/);
    expect(CONVS).toMatch(/timestamp:\s+c\.created_at\.toISOString\(\)/);
  });
});
