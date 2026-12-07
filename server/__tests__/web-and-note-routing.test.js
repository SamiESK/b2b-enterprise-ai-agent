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
    expect(searchFirst({ looksCurrent: true, ownNumbers: true })).toBe(false);
    expect(read('scorecard/todayRouting.js')).toContain("const { searchFirst, carriesOwnNumbers } = require('../webGate');");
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

  it('"add a note: export the Q3 report tomorrow" is a note', () => {
    const say = byId['notes-add-a-note-export'].say;
    expect(NI.asksForNote(say)).toBe(true);
    expect(NI.writesNote(say, [])).toBe(true);
    expect(NI.needsForcedNote(say, 'Noted.', { isQuestion: false, history: [] })).toBe(true);
  });
});

describe('a note and a file asked for together: the net still makes the one the model left out', () => {
  const PDF = 'Here it is.\n[FILE]{"type":"pdf","filename":"Plan.pdf","title":"Plan","sections":[{"heading":"Plan","body":"x"}]}[/FILE]';
  const NOTE = 'Saved.\n[NOTE_CREATE]{"title":"Spring catalog plan","body":"x"}[/NOTE_CREATE]';

  it('a PDF made and a note asked for: the note is still forced', () => {
    const say = 'Make me a PDF of this plan and add a note that I sent it to Bob';
    expect(NI.madeFile(PDF)).toBe(true);
    expect(NI.needsForcedNote(say, PDF, { isQuestion: false, history: [] })).toBe(true);
  });

  it('a note made and a PDF asked for: the file is still forced', () => {
    const say = byId['notes-note-and-a-pdf'].say;
    expect(NI.suppressForcedFile(say, NOTE)).toBe(false);
  });

  it('both are scorecard cases that need a file and a note', () => {
    for (const id of ['files-pdf-and-a-note', 'notes-note-and-a-pdf']) {
      const acts = byId[id].expect.actions.flat();
      expect(acts, id).toContain('file');
      expect(acts, id).toContain('note_create');
    }
  });

  it('the net is as before #65: "save a note that …" was never one it caught, so the model must write that note itself', () => {
    const say = byId['files-pdf-and-a-note'].say;
    expect(NI.asksForNote(say)).toBe(false);
    expect(NI.needsForcedNote(say, PDF, { isQuestion: false, history: [] })).toBe(false);
  });

  it('a claim of a note beside a file the model made forces nothing; a note block with no file asked for stops a forced file', () => {
    expect(NI.needsForcedNote('turn this into something I can print', `${PDF}\nI also saved it to your notes.`, { isQuestion: false, history: [] })).toBe(false);
    expect(NI.suppressForcedFile('ok also add Monday', NOTE)).toBe(true);
  });
});

describe('a note asked for inside a file: the model decides', () => {
  const c = byId['data-spreadsheet-with-a-note'];

  it('the net still asks for the note, and the model that writes it may answer NONE when the note belongs in the file', () => {
    const reply = 'Here is the spreadsheet.\n[FILE]{"type":"xlsx","filename":"Open orders.xlsx","sheets":[{"name":"Orders","headers":["Region","Open"],"rows":[["North","12"]]}]}[/FILE]';
    expect(NI.needsForcedNote(c.say, reply, { isQuestion: false, history: [] })).toBe(true);
    expect(NI.FORCED_NOTE_SYSTEM).toContain('Output exactly NONE, and no block, when the note the user asked for is part of a file they asked for');
    expect(NI.FORCED_NOTE_SYSTEM).toContain('Decide from the user\'s request, and from FILE below when there is one');
    expect(NI.FORCED_NOTE_SYSTEM).toContain('A note they asked for besides the file (kept in their notes, saved for later) is always written.');
    const hook = read('routes/ai.js');
    const at = hook.indexOf('const _forcedNoteBeforeDone = async () => {');
    expect(hook.slice(at, hook.indexOf('\n    };', at))).toMatch(/const block = forced && forced\.match\(\/\\\[NOTE_\(CREATE\|UPDATE\)\\\]/);
  });

  it('the note writer is shown the file the reply made: its name, type and what is in it', () => {
    const reply = 'Here is the spreadsheet.\n[FILE]{"type":"xlsx","filename":"Open orders.xlsx","sheets":[{"name":"Orders","headers":["Region","Open"],"rows":[["North","12"],["Note","Results were limited to 100 rows"]]}]}[/FILE]';
    const msg = NI.forcedNoteUserMessage(c.say, reply, [], '');
    expect(msg).toContain(`The user asked: "${c.say}"`);
    expect(msg).toContain('FILE: the reply made "Open orders.xlsx" (xlsx). What is in it:');
    expect(msg).toContain('Region | Open');
    expect(msg).toContain('Note | Results were limited to 100 rows');
    expect(msg.indexOf('FILE:')).toBeLessThan(msg.indexOf('The assistant\'s reply this turn'));
  });

  it('with no file in the reply yet, the writer is told the app still makes the file asked for, so it decides from the request', () => {
    const msg = NI.forcedNoteUserMessage(c.say, 'I looked in the warehouse but found no open orders.', [], '');
    expect(msg).toContain('FILE: the reply has made no file yet. When the user asked for a file, the app still makes it from their request');
  });

  it('a PDF, a deck or a markdown file is shown too, and a broken spec shows its start', () => {
    expect(NI.fileSummary('[FILE]{"type":"pdf","filename":"Plan.pdf","title":"Plan","sections":[{"heading":"Dates","body":"Print March 16"}]}[/FILE]')).toContain('Print March 16');
    expect(NI.fileSummary('[FILE]{"type":"pptx","filename":"d.pptx","title":"D","slides":[{"title":"S1","bullets":["one"]}]}[/FILE]')).toContain('one');
    expect(NI.fileSummary('[FILE]{"type":"md","filename":"a.md","content":"# Hello"}[/FILE]')).toContain('# Hello');
    expect(NI.fileSummary('[FILE]not json at all')).toMatch(/^FILE: the reply made a file/);
  });

  it('the prompt says so, in words that are not the scorecard\'s', () => {
    const p = read('actionEngine.js');
    expect(p).toContain('is a line in that file, with no [NOTE_CREATE]. A note asked for on its own is a QuickMind note, even when it is about a file.');
    expect(p).not.toContain('Add a note saying whether the results were limited');
  });
});
