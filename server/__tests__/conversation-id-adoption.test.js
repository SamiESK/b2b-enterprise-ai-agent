import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * The desktop mints a thread id before the first request so the server saves
 * under the id the client caches under. The ownership check used to refuse
 * any id it had not seen, mint its own, and the client uploaded the same
 * exchange under the original — one conversation, two rows, two titles.
 */
describe('a client-minted conversation id is adopted, a forged one is not', () => {
  const src = read('server/routes/ai.js');
  const block = src.slice(src.indexOf('if (activeConvId) {'), src.indexOf('let activeConvId') + 2000).slice(0, 900);

  it('only an id that exists under ANOTHER user is dropped', () => {
    expect(block).toMatch(/SELECT user_id FROM conversations WHERE id = \$1/);
    expect(block).toMatch(/if \(_row\.rows\.length && _row\.rows\[0\]\.user_id !== userId\) \{[\s\S]*?activeConvId = null;/);
    expect(src).not.toMatch(/SELECT 1 FROM conversations WHERE id = \$1 AND user_id = \$2',\s*\[activeConvId, userId\]/);
  });

  it('the row is created under the caller, never the body', () => {
    // appendExchange takes userId from the authenticated request. (The 4th arg
    // is _savedResponse, not fullResponse: the ACTION_JSON control line is
    // stripped before persisting so it cannot render as prose in history.)
    expect(src).toMatch(/appendExchange\(activeConvId, userId, command, _savedResponse/);
  });

  it('the twins already in the database are removed, narrowly and idempotently', () => {
    const mig = read('server/migrations.js');
    const at = mig.indexOf("DELETE FROM conversations h");
    expect(at).toBeGreaterThan(0);
    const sql = mig.slice(at, mig.indexOf(')`,', at));
    // Only hist_ rows…
    expect(sql).toMatch(/WHERE h\.id LIKE 'hist\\\\_%'/);
    // …that have a non-hist twin, same user, started within two minutes…
    expect(sql).toMatch(/q\.user_id = h\.user_id/);
    expect(sql).toMatch(/q\.id NOT LIKE 'hist\\\\_%'/);
    expect(sql).toMatch(/ABS\(EXTRACT\(EPOCH FROM \(q\.created_at - h\.created_at\)\)\) <= 120/);
    // …holding at least as much, with the identical first user message.
    expect(sql).toMatch(/COALESCE\(q\.message_count, 0\) >= COALESCE\(h\.message_count, 0\)/);
    expect(sql).toMatch(/m\.role = 'user' ORDER BY m\.position LIMIT 1\)\s*=\s*\(SELECT m\.content FROM messages m WHERE m\.conversation_id = h\.id/);
    // Messages go with the row.
    expect(mig).toMatch(/conversation_id TEXT NOT NULL REFERENCES conversations\(id\) ON DELETE CASCADE,\s*role/);
  });

  it('conversation_saved carries the title the server settled on', () => {
    expect(src).toMatch(/_savedTitle = generated;/);
    expect(src).toMatch(/SELECT title FROM conversations WHERE id = \$1/);
    expect(src).toMatch(/type: 'conversation_saved', conversationId: activeConvId, \.\.\.\(_savedTitle \? \{ title: _savedTitle \} : \{\}\)/);
  });
});
