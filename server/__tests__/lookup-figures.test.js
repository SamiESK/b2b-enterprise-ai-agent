import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(__dirname, '..', f), 'utf8');
const { isLookupFigure, withoutLookupFigures, memoriesWithoutLookupFigures, DATA_LOOKUP_ANSWER } = require('../lookupFigures');
const { PROMPTS } = require('../config');

describe('what a data source lookup found leaves the prompt, the rest stays', () => {
  it('cuts the sentences that carry a lookup result', () => {
    expect(withoutLookupFigures('(noted today) User asked about the fleet size. The lookup put the fleet at 124 vehicles.'))
      .toBe('(noted today) User asked about the fleet size.');
    expect(withoutLookupFigures('User checked pay for the month. When checked earlier today, the source held no pay figures.'))
      .toBe('User checked pay for the month.');
    expect(withoutLookupFigures('The fleet database shows 124 active vehicles as of December 2026.')).toBe('');
    expect(withoutLookupFigures('User looked up the public holidays; the data source listed 4 days in December.')).toBe('');
    for (const s of [
      'Your earlier lookups put the fleet at 124.',
      'The records showed 37 open orders.',
      'The query returned none.',
    ]) expect(isLookupFigure(s)).toBe(true);
  });

  it('leaves alone memories about the user', () => {
    for (const s of [
      'User prefers short answers with the key number first.',
      'User manages a team of 5 engineers.',
      'User is building an Electron desktop app called QuickMind',
      'As of April 2026, the user\'s lock firmware drew 40-42 uA',
      'User asked how many vehicles are in the fleet.',
      'User leads the transport team and plans the vehicle rota each week.',
    ]) expect(withoutLookupFigures(s)).toBe(s);
  });

  it('drops a memory left empty', () => {
    expect(memoriesWithoutLookupFigures(['The lookup found 3 drivers on leave.', 'User likes tables.']))
      .toEqual(['User likes tables.']);
  });

  it('the note given to the memory step carries no figure', () => {
    expect(DATA_LOOKUP_ANSWER).not.toMatch(/\d/);
  });
});

describe('every memory prompt says lookup results are not kept', () => {
  it('extraction, narrative, summary and the combined step', () => {
    for (const k of ['extraction', 'narrative', 'conversationSummary']) {
      expect(PROMPTS[k]).toMatch(/Never record what a lookup in the company's data sources returned/);
    }
    expect(PROMPTS.combinedExtraction.match(/Never record what a lookup in the company's data sources returned/g)).toHaveLength(2);
  });
});

describe('the chat marks an answer read from data sources', () => {
  const AI = read('routes/ai.js');
  const MEMORY = read('memory.js');
  it('when a company data source tool ran this turn', () => {
    expect(AI).toMatch(/const _dataLookup = !!\(_orgTools && _googleLive && \(_googleLive\.toolsUsed \|\| \[\]\)\.some\(\(n\) => _orgTools\.has\(n\)\)\);/);
    expect(AI).toMatch(/if \(_dataLookup\) \{\s+await require\('\.\.\/conversationSync'\)\.markLastAnswerDataLookup\(activeConvId, userId\)/);
  });
  it('the memory step and the summary get the note in place of that answer', () => {
    expect(MEMORY).toMatch(/extractAllFromExchange\(userMsg, dataLookup \? DATA_LOOKUP_ANSWER : assistantMsg,/);
    expect(MEMORY).toMatch(/m\.role !== 'user' && m\.dataLookup \? DATA_LOOKUP_ANSWER : m\.content/);
  });
  it('a long task answer is marked too', () => {
    expect(read('longTaskRunner.js')).toMatch(/d\.append\(row\.conversation_id, row\.user_id, out\.text, \{ dataLookup: true \}\)/);
  });
  it('the column is added, never anything removed', () => {
    expect(read('migrations.js')).toMatch(/ALTER TABLE messages ADD COLUMN IF NOT EXISTS data_lookup BOOLEAN/);
  });
});

describe('MEMORY, RECENT ACTIVITY and USER PREFERENCES all go through the cut', () => {
  const MEMORY = read('memory.js');
  const body = (name) => MEMORY.slice(MEMORY.indexOf(`function ${name}(`), MEMORY.indexOf('\n}\n', MEMORY.indexOf(`function ${name}(`)));
  it('each block, before it is written', () => {
    expect(body('formatMemoryContext')).toMatch(/extracted = memoriesWithoutLookupFigures\(extracted\);/);
    expect(body('formatRecentActivityContext')).toMatch(/narratives = memoriesWithoutLookupFigures\(narratives\);/);
    expect(body('formatPreferencesContext')).toMatch(/preferences = memoriesWithoutLookupFigures\(preferences\);/);
    expect(body('formatMemoryContext')).toMatch(/\$\{NO_EARLIER_LOOKUPS\}/);
    expect(body('formatRecentActivityContext')).toMatch(/\$\{NO_EARLIER_LOOKUPS\}/);
  });
});
