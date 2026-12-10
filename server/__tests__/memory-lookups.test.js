import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(__dirname, '..', f), 'utf8');
const { PROMPTS, DATA_SOURCE_MEMORY: DSM } = require('../config');
const M = require('../memory');

describe('the lookup lines are there only for users with data sources', () => {
  it('the stored memory prompts do not carry them', () => {
    for (const k of ['extraction', 'narrative', 'conversationSummary', 'combinedExtraction', 'preferences']) {
      expect(PROMPTS[k]).not.toContain(DSM.NOT_A_LOOKUP_RESULT);
    }
  });

  it('MEMORY and RECENT ACTIVITY say to look figures up again only with data sources', () => {
    const mem = ['User leads the transport team.'];
    expect(M.formatMemoryContext(mem)).not.toContain(DSM.NO_EARLIER_LOOKUPS);
    expect(M.formatMemoryContext(mem, { dataSources: true })).toContain(DSM.NO_EARLIER_LOOKUPS);
    expect(M.formatRecentActivityContext(mem)).not.toContain(DSM.NO_EARLIER_LOOKUPS);
    expect(M.formatRecentActivityContext(mem, { dataSources: true })).toContain(DSM.NO_EARLIER_LOOKUPS);
    expect(M.formatMemoryContext(mem, { dataSources: true })).toContain('User leads the transport team.');
  });

  it('the note given to the memory step carries no figure', () => {
    expect(DSM.DATA_LOOKUP_ANSWER).not.toMatch(/\d/);
  });
});

describe('the chat marks an answer read from data sources', () => {
  const AI = read('routes/ai.js');
  const MEMORY = read('memory.js');
  it('when a company data source tool ran this turn, in the same insert as the answer', () => {
    expect(AI).toMatch(/const _dataLookup = !!\(_orgTools && _googleLive && \(_googleLive\.toolsUsed \|\| \[\]\)\.some\(\(n\) => _orgTools\.has\(n\)\)\);\s+const savedCount = await appendExchange\([^)]*_sources, \{ dataLookup: _dataLookup \}\);/);
    expect(read('db/messages.js')).toMatch(/images, sources, data_lookup\) VALUES/);
    expect(read('db/messages.js')).not.toMatch(/markLastAnswerDataLookup/);
  });
  it('the prompts learn whether the user has data sources', () => {
    expect(AI).toMatch(/formatMemoryContext\(memories, \{ dataSources: !!_orgTools \}\)/);
    expect(AI).toMatch(/formatRecentActivityContext\(recentNarratives, \{ dataSources: !!_orgTools \}\)/);
    expect(AI).toMatch(/extractAndSaveConversationSummary\(userId, activeConvId, msgs, \{ dataSources: !!_orgTools \}\)/);
    expect(AI).toMatch(/\{ dataLookup: _dataLookup, dataSources: !!_orgTools \}/);
  });
  it('the memory step and the summary get the note in place of that answer', () => {
    expect(MEMORY).toMatch(/extractAllFromExchange\(userMsg, dataLookup \? DSM\.DATA_LOOKUP_ANSWER : assistantMsg,/);
    expect(MEMORY).toMatch(/m\.role !== 'user' && m\.dataLookup \? DSM\.DATA_LOOKUP_ANSWER : m\.content/);
  });
  it('only a data job answer from a long task is marked', () => {
    expect(read('longTaskRunner.js')).toMatch(/d\.append\(row\.conversation_id, row\.user_id, out\.text, \{ dataLookup: row\.kind === 'data_job' \}\)/);
  });
  it('the column is added, never anything removed', () => {
    expect(read('migrations.js')).toMatch(/ALTER TABLE messages ADD COLUMN IF NOT EXISTS data_lookup BOOLEAN/);
  });
});
