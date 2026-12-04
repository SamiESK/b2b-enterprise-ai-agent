import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { namesSource, PLACE_RE } = require('../webRouteIntent');
const NI = require('../noteIntent');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const AI = readFileSync(path.resolve(HERE, '..', 'routes/ai.js'), 'utf8');
const SERVICES = readFileSync(path.resolve(HERE, '..', 'aiServices.js'), 'utf8');

const SOURCES = [{ name: 'datafabric' }, { name: 'hr' }];

describe('a chart request is not a question about a place', () => {
  it('bar chart and bar graph do not look like a place', () => {
    expect(PLACE_RE.test('Give me the totals by region and a bar chart.')).toBe(false);
    expect(PLACE_RE.test('make a bar graph of sales')).toBe(false);
    expect(PLACE_RE.test('add bar charts to the deck')).toBe(false);
    expect(PLACE_RE.test('build a 5-slide PowerPoint with one bar chart')).toBe(false);
  });

  it('a real bar or another place still looks like a place', () => {
    expect(PLACE_RE.test('is there a good bar in Dubai Marina')).toBe(true);
    expect(PLACE_RE.test('best restaurant in Riyadh')).toBe(true);
    expect(PLACE_RE.test('what does the Burj Khalifa look like')).toBe(true);
  });
});

describe('a prompt that names a connected data source', () => {
  it('names the source', () => {
    expect(namesSource('Using only the datafabric tools, build a PowerPoint of the latest rigs', SOURCES)).toBe(true);
    expect(namesSource('From DataFabric, list the current holidays', SOURCES)).toBe(true);
  });

  it('says only the X tools, even for a source not listed', () => {
    expect(namesSource('use only the finance tools for this', [])).toBe(true);
    expect(namesSource('just the crm tools please', null)).toBe(true);
  });

  it('a web or search tool request is not a data source', () => {
    expect(namesSource('use only the web tools for the latest news', SOURCES)).toBe(false);
    expect(namesSource('only the search tools', SOURCES)).toBe(false);
  });

  it('a short name or a name inside another word does not count', () => {
    expect(namesSource('what are the latest hr news headlines', SOURCES)).toBe(false);
    expect(namesSource('latest news about datafabrics in general', SOURCES)).toBe(false);
    expect(namesSource('latest AI news', SOURCES)).toBe(false);
  });
});

describe('the web search turn is skipped for files and named data sources', () => {
  const at = AI.indexOf('const _wantsWeb =');
  const line = AI.slice(at, AI.indexOf('\n', at));

  it('an attached file or a named data source turns the web heuristic off', () => {
    expect(line).toMatch(/!_hasShot && !_hasFile && !_namesOrgSource/);
    expect(AI).toMatch(/const _namesOrgSource = require\('\.\.\/webRouteIntent'\)\.namesSource\(command, orgSources && orgSources\.sources\);/);
  });

  it('an explicit web search request is still honoured', () => {
    expect(AI).toMatch(/const useOpenRouterWeb = !_continuing && \(_wantsWeb \|\| _explicitSearch\);/);
  });

  it('data source tools are still not offered on a web turn', () => {
    expect(AI).toMatch(/const _offer = _modelLookups && !_lookupDone && !webOn && !_continuing;/);
  });

  it('the log names the real route', () => {
    expect(AI).not.toMatch(/routing via OpenRouter web/);
    expect(SERVICES).not.toMatch(/Routing to OpenRouter/);
    expect(SERVICES).toMatch(/Routing via \$\{_routeName\(model\.id\)\}/);
  });
});

describe('a note is written only when the user asked', () => {
  const reply = 'Here are the first 150 service types. I have saved this partial list to a note for you.';

  it('a reply that claims a note does not force one when nobody asked', () => {
    const cmd = 'Using only the datafabric tools, build an Excel spreadsheet named Service types';
    expect(NI.needsForcedNote(cmd, reply, { history: [] })).toBe(false);
    expect(NI.claimsUnaskedNote(cmd, reply, { history: [] })).toBe(true);
  });

  it('a reply that claims a note still forces one when the user asked', () => {
    const cmd = 'Save the service types to a note';
    expect(NI.needsForcedNote(cmd, reply, { history: [] })).toBe(true);
    expect(NI.claimsUnaskedNote(cmd, reply, { history: [] })).toBe(false);
  });

  it('a reply with a real note block is left alone', () => {
    const withBlock = `${reply}\n[NOTE_CREATE]{"title":"t","body":"b"}[/NOTE_CREATE]`;
    expect(NI.claimsUnaskedNote('build a spreadsheet', withBlock, { history: [] })).toBe(false);
  });

  it('the route tells the user nothing was saved', () => {
    const hookAt = AI.indexOf('const _forcedNoteBeforeDone = async () => {');
    const hook = AI.slice(hookAt, AI.indexOf('\n    };', hookAt));
    expect(hook).toMatch(/NI\.claimsUnaskedNote\(command, fullResponse/);
    expect(hook).toMatch(/NI\.UNASKED_NOTE_TEXT/);
  });
});
