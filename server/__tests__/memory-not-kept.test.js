import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * ADR 0021 — what memory does not keep. memory.js and routes/ai.js need a live
 * DB at call time, so these are source-shape assertions, one per rule.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(__dirname, '..', f), 'utf8');
const MEMORY = read('memory.js');
const AI = read('routes/ai.js');
const CONFIG = read('config.js');
const MIGRATIONS = read('migrations.js');

const fnBody = (src, name) => {
  const at = src.indexOf(`async function ${name}(`);
  return src.slice(at, src.indexOf('\n}\n', at));
};

describe('screen text is not memory', () => {
  it('the command route saves no screen-text chunk', () => {
    expect(AI).not.toMatch(/saveChunks\([^)]*'highlighted'/);
  });
  it('attached documents are still kept', () => {
    expect(AI).toMatch(/saveChunks\(userId, 'imported', activeConvId, String\(fileText\)\)/);
  });
  it('screen text still informs the extraction of the exchange it came with', () => {
    expect(AI).toMatch(/extractAndSaveMemories\(userId, activeConvId, command, fullResponse, exchangeCount, textScreenContext\)/);
  });
});

describe('only the user\'s own words are saved verbatim', () => {
  const body = fnBody(MEMORY, 'extractAndSaveMemories');
  it('the user message is chunked, the assistant reply is not', () => {
    expect(body).toMatch(/saveChunks\(userId, 'conversation', conversationId, userMsg,/);
    expect(body).not.toMatch(/saveChunks\([^)]*assistantMsg/);
  });
});

describe('one narrative per conversation', () => {
  it('an exchange saves its narrative only as the conversation\'s first', () => {
    const body = fnBody(MEMORY, 'extractAndSaveMemories');
    expect(body).toMatch(/const saveNarrative = narrative && exchangeCount === 1;/);
    expect(body).toMatch(/if \(saveNarrative\)\s+await saveMemories\(userId, conversationId, \[narrative\], 'narrative'/);
  });
  it('a summary replaces every earlier narrative of its conversation, after it is saved', () => {
    const body = fnBody(MEMORY, 'extractAndSaveConversationSummary');
    const save = body.indexOf("const inserted = await saveMemories(userId, conversationId, [summary], 'narrative', true");
    const del = body.indexOf('DELETE FROM user_memory');
    expect(save).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(save);
    expect(body).toMatch(/if \(conversationId && inserted\.length\)/);
    expect(body).toMatch(/source_conversation_id = \$2 AND id <> ALL\(\$3::uuid\[\]\)/);
    expect(body).toMatch(/_cacheInvalidate\(userId\)/);
  });
});

describe('a one-off question is not a fact', () => {
  it('neither extraction prompt asks for curiosities or questions any more', () => {
    expect(CONFIG).not.toMatch(/Curiosities, interests, and questions the user had/);
    expect(CONFIG).not.toMatch(/User had a curiosity about/);
    expect(CONFIG).not.toMatch(/the only memory worth saving is the user's curiosity/);
  });
  it('both say a single question is not an interest', () => {
    expect(CONFIG).toMatch(/A single question is NOT an interest/);
    expect(CONFIG).toMatch(/A one-off question is NOT an interest and NOT a fact/);
    expect(CONFIG).toMatch(/save NOTHING — neither the answer nor "User was curious about X"/);
  });
});

describe('rows saved under the old rules are cleaned up once', () => {
  const at = MIGRATIONS.indexOf('_memory_trim_v1 (done BOOLEAN)');
  const block = MIGRATIONS.slice(at, MIGRATIONS.indexOf('END $$`', at));
  it('behind a marker table', () => {
    expect(at).toBeGreaterThan(-1);
    expect(block).toMatch(/IF NOT EXISTS \(SELECT 1 FROM _memory_trim_v1\) THEN/);
    expect(block).toMatch(/INSERT INTO _memory_trim_v1 VALUES \(true\);/);
  });
  it('removes screen text, reply-only chunks and all but one narrative per conversation', () => {
    expect(block).toMatch(/DELETE FROM memory_chunks WHERE source_type = 'highlighted';/);
    expect(block).toMatch(/m\.role = 'assistant'[\s\S]*AND NOT EXISTS[\s\S]*m\.role = 'user'/);
    expect(block).toMatch(/DELETE FROM user_memory u\s+WHERE u\.memory_type = 'narrative' AND u\.source_conversation_id IS NOT NULL/);
  });
  it('and never touches facts, preferences, meetings or documents', () => {
    expect(block).not.toMatch(/memory_type = 'fact'|memory_type = 'preference'/);
    expect(block).not.toMatch(/'meeting'|'imported'/);
  });
});

describe('secrets never reach memory', () => {
  it('saveChunks scrubs before chunking, so neither text nor embedding carries them', () => {
    const body = fnBody(MEMORY, 'saveChunks');
    expect(MEMORY).toMatch(/const \{ scrubSecrets \} = require\('\.\/secretScrub'\);/);
    expect(body.indexOf('const scrubbed = scrubSecrets(text);')).toBeGreaterThan(-1);
    expect(body).toMatch(/let chunks = chunkText\(scrubbed\.text\);/);
  });
  it('saveMemories scrubs every extracted entry before dedup and embedding', () => {
    const body = fnBody(MEMORY, 'saveMemories');
    const scrubAt = body.indexOf('memories = memories.map(m => scrubSecrets(m).text);');
    expect(scrubAt).toBeGreaterThan(-1);
    expect(scrubAt).toBeLessThan(body.indexOf('getBatchEmbeddings'));
  });
});

describe('what the user chose to keep is not aged out', () => {
  const CONFIG_MOD = read('config.js');
  const JOBS = read('jobs.js');
  it('Kept meetings and attached/imported documents are the exempt sources', () => {
    expect(CONFIG_MOD).toMatch(/chunkKeptSources:\s*\['meeting', 'imported'\]/);
  });
  it('the 90-day prune skips them', () => {
    expect(JOBS).toMatch(/DELETE FROM memory_chunks WHERE created_at < \$1 AND NOT \(source_type = ANY\(\$2::text\[\]\)\)/);
    expect(JOBS).toMatch(/\[cutoff, MEM\.chunkKeptSources\]/);
  });
  it('the per-user cap neither counts nor evicts them', () => {
    const body = fnBody(MEMORY, 'saveChunks');
    expect(body).toMatch(/WHERE user_id = \$1 AND NOT \(source_type = ANY\(\$3::text\[\]\)\)\s+ORDER BY created_at DESC\s+OFFSET \$2/);
    expect(body).toMatch(/\[userId, MEM\.maxChunksPerUser, MEM\.chunkKeptSources\]/);
  });
});

describe('keyword retrieval is index-driven', () => {
  const body = fnBody(MEMORY, 'retrieveRelevantMemories');
  it('both keyword queries admit only rows containing a term', () => {
    expect(body).toMatch(/const kwAny = words\.map\(\(_, i\) => `lower\(content\) LIKE \$\$\{i \+ 2\}`\)\.join\(' OR '\);/);
    expect((body.match(/AND \(\$\{kwAny\}\)/g) || []).length).toBe(2);
  });
  it('the trigram indexes match that expression, and cannot fail the boot', () => {
    expect(MIGRATIONS).toMatch(/CREATE EXTENSION IF NOT EXISTS pg_trgm;\s+EXCEPTION WHEN OTHERS THEN/);
    expect(MIGRATIONS).toMatch(/ON user_memory USING gin \(lower\(content\) %I\.gin_trgm_ops\)/);
    expect(MIGRATIONS).toMatch(/ON memory_chunks USING gin \(lower\(content\) %I\.gin_trgm_ops\)/);
    expect(MIGRATIONS).toMatch(/trigram indexes not created \(%\), keyword retrieval stays unindexed/);
  });
});
