import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');
const NI = require('../noteIntent');
const { CASES } = require('../scorecard/cases');
const { decide } = require('../scorecard/todayRouting');
const { judgeToday } = require('../scorecard/score');

const byId = Object.fromEntries(CASES.map((c) => [c.id, c]));
const today = (c) => { const d = decide(c); return { d, v: judgeToday(c, d) }; };
const AI = read('routes/ai.js');

describe('a file remembered from earlier in the chat never switches web search off (#87)', () => {
  it('a cached earlier attachment and "what is the EUR/USD rate right now?" gets web search', () => {
    const c = byId['web-rate-after-an-attachment'];
    expect(c.file && c.fileFrom).toBe('earlier');
    const { d, v } = today(c);
    expect(d.fileThisTurn).toBe(false);
    expect(d.web).toBe(true);
    expect(v.status).toBe('ok');
  });

  it('the route decides on the file attached to this request, not on a file recovered from the cache', () => {
    const gate = AI.slice(AI.indexOf('const _wantsWeb ='), AI.indexOf('const _explicitSearch ='));
    expect(gate).toContain("require('../webGate').searchFirst({");
    expect(gate).toContain('fileThisTurn: _freshAttachment');
    expect(gate).not.toContain('_hasFile');
    const fresh = AI.indexOf('const _freshAttachment = !!(fileText && typeof fileText === \'string\' && fileText.trim());');
    expect(fresh).toBeGreaterThan(0);
    expect(fresh).toBeLessThan(AI.indexOf('Recovered conversation document from cache'));
    expect(AI.match(/\b_freshAttachment\s*=(?!=)/g)).toHaveLength(1);
  });
});

describe('a request that brings its own data is not sent to web search by a word; the model can still search', () => {
  it('a CSV attached to this request with "totals by region and a bar chart" keeps the file', () => {
    const c = byId['data-csv-bar-chart'];
    const { d, v } = today(c);
    expect(d.fileThisTurn).toBe(true);
    expect(d.web).toBe(false);
    expect(d.reach.file).toBe(true);
    expect(v.status).toBe('ok');
  });

  it('a request on a connected company data source keeps its tools, whatever words it uses', () => {
    for (const id of ['data-only-these-tools', 'data-spreadsheet-with-a-note']) {
      const { d } = today(byId[id]);
      expect(d.dataSources, id).toBe(true);
      expect(d.web, id).toBe(false);
      expect(d.reach.datasource, id).toBe(true);
    }
    expect(today(byId['data-only-these-tools']).v.status).toBe('ok');
  });

  it('it is the data that decides, not a word: the same words with no file or data source still go to web search', () => {
    for (const id of ['data-csv-bar-chart', 'data-only-these-tools']) {
      const { file, org, ...bare } = byId[id];
      expect(decide(bare).web, id).toBe(true);
    }
  });

  it('the gate is the same rule in the route and in the scorecard', () => {
    const { searchFirst } = require('../webGate');
    expect(searchFirst({ looksCurrent: true })).toBe(true);
    expect(searchFirst({ looksCurrent: true, fileThisTurn: true })).toBe(false);
    expect(searchFirst({ looksCurrent: true, dataSources: true })).toBe(false);
    expect(searchFirst({ place: true, screenshot: true })).toBe(false);
    expect(read('scorecard/todayRouting.js')).toContain("const { searchFirst } = require('../webGate');");
    expect(AI).toContain('screenshot: _hasShot, fileThisTurn: _freshAttachment, dataSources: !!_orgTools,');
  });

  it('on those turns the model is still offered web search, and a search it asks for runs', () => {
    const { d } = today(byId['data-news-with-sources-connected']);
    expect(d.web).toBe(false);
    expect(read('actionEngine.js')).toMatch(/SEARCH field rules/);
    expect(AI).toContain("if (!_continuing && !_webActive && !_searchRetried && event.query) {");
    expect(AI).toMatch(/const useOpenRouterWeb = !_continuing && \(_wantsWeb \|\| _explicitSearch\);/);
  });
});

describe('the word lists from #65 and #74 are gone (#86)', () => {
  it('no source-name match, no "only the X tools", no bar chart exception', () => {
    expect(fs.existsSync(path.join(SERVER, 'webRouteIntent.js'))).toBe(false);
    expect(AI).not.toMatch(/webRouteIntent|_namesOrgSource/);
    expect(AI).toContain('|cafe|bar|shop|');
  });

  it('no "note means in the file" list and no "nothing was saved" text', () => {
    expect(NI.noteMeansInFile).toBeUndefined();
    expect(NI.claimsUnaskedNote).toBeUndefined();
    expect(NI.UNASKED_NOTE_TEXT).toBeUndefined();
    expect(AI).not.toMatch(/claimsUnaskedNote|UNASKED_NOTE_TEXT/);
  });
});

describe('notes asked for are saved again (#86 regressions)', () => {
  it('"oh and add sunscreen" after a note two turns ago, with a reply that says it was added, saves it', () => {
    const c = byId['notes-add-two-turns-later'];
    expect(NI.needsForcedNote(c.say, 'I added sunscreen to your note.', { isQuestion: false, history: c.history })).toBe(true);
  });

  it('"take a note: Bob wants the PDF by Monday" is a note', () => {
    const say = byId['notes-take-a-note-pdf'].say;
    expect(NI.asksForNote(say)).toBe(true);
    expect(NI.writesNote(say, [])).toBe(true);
    expect(NI.needsForcedNote(say, 'Noted.', { isQuestion: false, history: [] })).toBe(true);
  });

  it('"add a note: export the Q3 report tomorrow" is a note, and the note the model made is not turned into a file', () => {
    const say = byId['notes-add-a-note-export'].say;
    expect(NI.asksForNote(say)).toBe(true);
    expect(NI.writesNote(say, [])).toBe(true);
    expect(NI.needsForcedNote(say, 'Noted.', { isQuestion: false, history: [] })).toBe(true);
    const withNote = 'Saved.\n[NOTE_CREATE]{"title":"Q3 report","body":"Export the Q3 report tomorrow"}[/NOTE_CREATE]';
    expect(NI.suppressForcedFile(say, withNote)).toBe(true);
  });
});

describe('a note asked for inside a file goes where the model put it', () => {
  const c = byId['data-spreadsheet-with-a-note'];

  it('when the reply made the file, no note is forced on top of it', () => {
    const reply = 'Here is the spreadsheet.\n[FILE]{"type":"xlsx","filename":"Open orders.xlsx","sheets":[{"name":"Orders","headers":["Region","Open"],"rows":[["North","12"]]}]}[/FILE]';
    expect(NI.madeFile(reply)).toBe(true);
    expect(NI.needsForcedNote(c.say, reply, { isQuestion: false, history: [] })).toBe(false);
  });

  it('a file the model made with a note beside it still gets its file', () => {
    const both = '[FILE]{"type":"pdf","filename":"a.pdf","title":"A","sections":[]}[/FILE]\n[NOTE_CREATE]{"title":"a","body":"b"}[/NOTE_CREATE]';
    expect(NI.suppressForcedFile('make a PDF of the plan', both)).toBe(false);
  });

  it('the prompt says so, in words that are not the scorecard\'s', () => {
    const p = read('actionEngine.js');
    expect(p).toContain('is a line in that file, with no [NOTE_CREATE]. A note asked for on its own is a QuickMind note, even when it is about a file.');
    expect(p).not.toContain('Add a note saying whether the results were limited');
  });
});
