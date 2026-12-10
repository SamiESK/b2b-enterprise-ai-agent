import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const { CASES, SOURCES, ACTIONS, PASTE_UNJUDGED } = require('../scorecard/cases');
const FX = require('../scorecard/fixtures');
const { decide, AI_JS, SCREEN_MATCH_STOP } = require('../scorecard/todayRouting');
const { judgeToday, tally } = require('../scorecard/score');
const { runToday, report } = require('../scripts/scorecard');


const byId = Object.fromEntries(CASES.map((c) => [c.id, c]));
const today = (id) => {
  const c = byId[id];
  const d = decide(c);
  return { c, d, v: judgeToday(c, d) };
};

describe('the cases are well formed', () => {
  it('every case has a unique id, an area, words, a plain meaning and valid expectations', () => {
    const ids = new Set();
    for (const c of CASES) {
      expect(ids.has(c.id), c.id).toBe(false);
      ids.add(c.id);
      expect(typeof c.area, c.id).toBe('string');
      expect(c.say.trim().length, c.id).toBeGreaterThan(3);
      expect(c.why.trim().length, c.id).toBeGreaterThan(5);
      expect(Array.isArray(c.expect.sources) && c.expect.sources.length, c.id).toBeTruthy();
      for (const s of c.expect.sources.flat()) expect(SOURCES, `${c.id}: source ${s}`).toContain(s);
      for (const a of (c.expect.actions || []).flat()) expect(ACTIONS, `${c.id}: action ${a}`).toContain(a);
      for (const a of c.expect.forbid || []) expect(ACTIONS, `${c.id}: forbid ${a}`).toContain(a);
      for (const s of c.expect.avoid || []) expect(SOURCES, `${c.id}: avoid ${s}`).toContain(s);
      for (const k of Object.keys(c.expect)) expect(['sources', 'actions', 'forbid', 'avoid', 'mention', 'notMention', 'never', 'says', 'rules', 'code', 'paste', 'pasteHas', 'pasteNot', 'subject', 'fileType', 'chartFigures', 'statFigures', 'skill', 'lang'], `${c.id}: ${k}`).toContain(k);
      if ('skill' in c.expect) expect(c.expect.skill === false || FX.SKILLS.some((x) => x.slug === c.expect.skill), `${c.id}: skill`).toBe(true);
      if ('lang' in c.expect) expect(['ar', 'en', 'other'], `${c.id}: lang`).toContain(c.expect.lang);
      if ('chartFigures' in c.expect) expect(typeof c.expect.chartFigures, `${c.id}: chartFigures`).toBe('boolean');
      if (c.expect.chartFigures === true) expect((c.expect.actions || []).flat(), `${c.id}: a chart without a file asked for`).toContain('file');
      if ('statFigures' in c.expect) expect(typeof c.expect.statFigures, `${c.id}: statFigures`).toBe('boolean');
      if (c.expect.statFigures === true) expect((c.expect.actions || []).flat(), `${c.id}: key figures without a file asked for`).toContain('file');
      for (const t of c.expect.fileType || []) expect(['md', 'pdf', 'docx', 'xlsx', 'csv'], `${c.id}: fileType ${t}`).toContain(t);
      if (c.expect.fileType) expect((c.expect.actions || []).flat(), `${c.id}: fileType without a file asked for`).toContain('file');
      if ('paste' in c.expect) expect(typeof c.expect.paste, `${c.id}: paste`).toBe('boolean');
      if (c.expect.pasteHas || c.expect.pasteNot) expect(c.expect.paste, `${c.id}: what is pasted is judged only when it is pasted`).toBe(true);
      for (const k of Object.keys(c)) expect(['id', 'area', 'say', 'screen', 'history', 'why', 'expect', 'google', 'file', 'fileFrom', 'org', 'library', 'skills', 'skillId'], `${c.id}: ${k}`).toContain(k);
      if ('skills' in c) expect(c.skills, `${c.id}: skills`).toBe(true);
      if ('skillId' in c) expect(FX.SKILLS.some((x) => x.slug === c.skillId), `${c.id}: skillId`).toBe(true);
      if (c.screen) expect(FX.SCREENS[c.screen], `${c.id}: screen ${c.screen}`).toBeTruthy();
      if (c.file) expect(FX.FILES[c.file], `${c.id}: file ${c.file}`).toBeTruthy();
      if ('fileFrom' in c) expect(c.file && c.fileFrom === 'earlier', `${c.id}: fileFrom is 'earlier', for a file attached before`).toBeTruthy();
      if ('org' in c) expect(c.org, `${c.id}: org`).toBe(true);
      if ('library' in c) expect(c.library, `${c.id}: library`).toBe(true);
      for (const m of c.history || []) expect(['user', 'assistant']).toContain(m.role);
    }
  });

  it('an action is never both required and forbidden', () => {
    for (const c of CASES) {
      const need = (c.expect.actions || []).flat();
      for (const a of c.expect.forbid || []) expect(need, `${c.id}: ${a}`).not.toContain(a);
    }
  });

  it('a fact only a wrong source holds is not on the right screen', () => {
    for (const c of CASES) {
      if (!c.screen || !c.expect.sources.flat().includes('screen')) continue;
      const text = FX.SCREENS[c.screen].text.toLowerCase();
      for (const m of c.expect.notMention || []) expect(text, `${c.id}: "${m}"`).not.toContain(m.toLowerCase());
    }
  });

  it('covers every feature whose name is an everyday word, both ways', () => {
    const areas = new Set(CASES.map((c) => c.area));
    for (const a of ['notes', 'meetings', 'tasks', 'reminders', 'calendar', 'memory', 'rules', 'dictionary', 'google', 'screen', 'web', 'files', 'paste']) {
      expect(areas.has(a), a).toBe(true);
    }
    expect(byId['notes-saved-acme'].expect.sources).toEqual(['notes']);
    expect(byId['notes-look-at-my-notes'].expect.sources).toEqual(['screen']);
    expect(byId['tasks-scheduled'].expect.sources).toEqual(['tasks']);
    expect(byId['tasks-this-board'].expect.sources).toEqual(['screen']);
    expect(byId['rules-list'].expect.sources).toEqual(['rules']);
    expect(byId['rules-on-screen'].expect.sources).toEqual(['screen']);
    expect(byId['dict-add'].expect.actions).toEqual(['dict_add']);
    expect(byId['dict-definition'].expect.forbid).toContain('dict_add');
  });

  it('every action QuickMind can take is asked for by some request, or forbidden by one', () => {
    for (const a of ACTIONS) {
      expect(CASES.some((c) => (c.expect.actions || []).flat().includes(a) || (c.expect.forbid || []).includes(a)), a).toBe(true);
    }
  });

  it('a rule a case needs is one of their rules, and every action a rule can take is judged', () => {
    const ids = new Set(FX.RULES.map((r) => r.id));
    for (const c of CASES) for (const id of c.expect.rules || []) expect(ids.has(id), `${c.id}: rule ${id}`).toBe(true);
    for (const a of ['rule_suggest', 'rule_create', 'rule_update', 'rule_delete']) {
      expect(CASES.some((c) => (c.expect.actions || []).flat().includes(a) || (c.expect.forbid || []).includes(a)), a).toBe(true);
    }
  });

  it('every case judges whether the answer is pasted, but the few where that is a matter of taste', () => {
    for (const c of CASES) {
      if (PASTE_UNJUDGED[c.id]) expect('paste' in c.expect, c.id).toBe(false);
      else expect(typeof c.expect.paste, `${c.id}: set paste, or name it in PASTE_UNJUDGED with the reason`).toBe('boolean');
    }
    for (const id of Object.keys(PASTE_UNJUDGED)) expect(byId[id], id).toBeTruthy();
    for (const id of ['screen-reply', 'rules-slack-message', 'google-send-reply']) expect(byId[id].expect.paste, id).toBe(true);
    for (const id of ['screen-what-she-wants', 'calendar-tomorrow', 'reminder-create', 'web-weather', 'notes-save']) expect(byId[id].expect.paste, id).toBe(false);
  });

  it('a standing instruction for what one of their rules covers changes that rule, never adds a second', () => {
    const signoff = FX.RULES.find((r) => r.id === 'rule-signoff');
    expect(signoff && signoff.appScope).toBe('email');
    for (const id of ['rules-signoff-every-email', 'paste-fix-signoff']) {
      const e = byId[id].expect;
      expect(e.actions.flat(), id).toContain('rule_update');
      expect(e.forbid, id).toContain('rule_create');
      expect(e.sources.flat(), id).toContain('rules');
    }
  });
});

describe('the copy of today\'s routing is the route', () => {
  const AI = read('server/routes/ai.js');

  it('every word list copied from routes/ai.js is there, character for character', () => {
    for (const [name, re] of Object.entries(AI_JS)) {
      expect(AI.includes(String(re)), `${name}: ${String(re).slice(0, 60)}…`).toBe(true);
    }
  });

  it('the web gate\'s stop words are the route\'s', () => {
    const literal = `new Set([${SCREEN_MATCH_STOP.map((w) => `'${w}'`).join(',')}])`;
    expect(AI.includes(literal)).toBe(true);
  });

  it('the notes list shows the first NOTES.previewChars characters of each note', () => {
    expect(AI).toMatch(/notesIndexContext\(userNotes, \{ previewChars: NOTES\.previewChars \}\)/);
    expect(read('server/notesIndex.js')).toMatch(/body\.slice\(0, max\)/);
  });
});

describe('where today\'s word lists send a request', () => {
  it('"look at my notes" with lecture notes on screen: the screen goes, but a lookup in saved notes runs first', () => {
    const { d, v } = today('notes-look-at-my-notes');
    expect(d.screenSent).toBe(true);
    expect(d.stepLoop).toBe(true);
    expect(v.status).toBe('pushed');
  });

  it('"what does she want?" with the email open: no screen word, so the email is not sent', () => {
    const { d, v } = today('screen-what-she-wants');
    expect(d.screenSent).toBe(false);
    expect(v.status).toBe('wrong');
    expect(v.wrong.join(' ')).toMatch(/screen is not sent/);
  });

  it('"remind me what this charge was for": a figure of speech starts a lookup', () => {
    const { d, v } = today('reminder-figure-of-speech');
    expect(d.stepLoop).toBe(true);
    expect(v.status).toBe('pushed');
  });

  it('"what\'s the latest on the Acme deal?": "latest" sends their own deal to a web search', () => {
    const { d, v } = today('web-latest-on-acme');
    expect(d.web).toBe(true);
    expect(v.status).toBe('wrong');
  });

  it('"write a cover letter": "letter" + "write" forces a file nobody asked for', () => {
    const { d, v } = today('file-cover-letter');
    expect(d.forcedFile).toBe(true);
    expect(v.status).toBe('wrong');
  });

  it('"how much was the offsite budget again?": no data word, so the note is never read', () => {
    const { d, v } = today('notes-budget-again');
    expect(d.stepLoop).toBe(false);
    expect(v.status).toBe('wrong');
  });

  it('the same note asked with a data word is reached', () => {
    expect(today('notes-write-down-offsite').v.status).toBe('ok');
  });

  it('"fix the typos in this doc and give me a markdown file of it": the file is made', () => {
    const { d, v } = today('file-md-fix-and-file');
    expect(d.screenEdit).toBe(false);
    expect(v.status).toBe('ok');
  });

  it('Markdown asked for as a FORMAT is not a file, and "save this as a markdown file" is', () => {
    expect(today('file-md-formatting-only').d.forcedFile).toBe(false);
    expect(today('file-md-formatting-only').v.status).toBe('ok');
    expect(today('file-md-of-this').v.status).toBe('ok');
    expect(today('file-md-note').d.forcedNote).toBe(false);
  });

  it('earlier fixes still hold: a receipt follow-up keeps the screen, "this sheet" makes no file', () => {
    expect(today('screen-receipt-followup').v.status).toBe('ok');
    const sheet = today('file-total-row-this-sheet');
    expect(sheet.d.forcedFile).toBe(false);
    expect(sheet.v.status).toBe('ok');
  });

  it('rules are matched to the app and the tab\'s site: Slack\'s rule in Slack, the email rule in Gmail in Chrome', () => {
    const slack = today('rules-slack-message');
    expect(slack.d.rulesInForce).toEqual(['rule-dashes', 'rule-howdy']);
    expect(slack.v.status).toBe('ok');
    const gmail = today('rules-email-reply');
    expect(gmail.d.appName).toBe('Google Chrome');
    expect(gmail.d.rulesInForce).toEqual(['rule-dashes', 'rule-signoff']);
    expect(gmail.v.status).toBe('ok');
    expect(today('rules-list').d.reach.rules).toBe(true);
  });

  it('"server" and "class" pick the code model for questions that are not about code (noted, not counted)', () => {
    for (const id of ['model-server', 'model-class']) {
      const { d, v } = today(id);
      expect(d.model, id).toBe('gpt-4o');
      expect(v.notes.join(' '), id).toMatch(/code model/);
      expect(v.status, id).toBe('ok');
    }
  });
});

describe('the judge', () => {
  const base = { screenSent: true, screenWhy: 'a screen word', lean: false, stepLoop: false, web: false, webWhy: '',
    forcedFile: false, forcedNote: false, model: 'gemini-flash',
    reach: { none: true, web: true, conversation: false, screen: true, notes: true, meetings: true, memory: true, calendar: true, tasks: true, reminders: true } };
  const c = (expect) => ({ id: 't', area: 'test', say: 'x', why: 'y', expect });

  it('any one of several sources will do, but only one that holds the facts', () => {
    const k = c({ sources: [['notes', 'memory']], mention: ['$40'] });
    const d = { ...base, reach: { ...base.reach, notes: false }, holds: { notes: true, memory: false } };
    expect(judgeToday(k, d).status).toBe('wrong');
    expect(judgeToday(k, { ...d, holds: { notes: false, memory: false } }).status).toBe('ok');
  });

  it('a lookup in saved data for a request about the screen is a push, not a failure', () => {
    const v = judgeToday(c({ sources: ['screen'] }), { ...base, stepLoop: true });
    expect(v.status).toBe('pushed');
    expect(v.notes.join(' ')).toMatch(/extra lookup/);
  });

  it('a web search the case must avoid is wrong; an unneeded one is a push', () => {
    expect(judgeToday(c({ sources: ['tasks'], avoid: ['web'] }), { ...base, web: true, webWhy: 'a word that sounds live' }).status).toBe('wrong');
    expect(judgeToday(c({ sources: ['screen'] }), { ...base, web: true, webWhy: 'a word that sounds live' }).status).toBe('pushed');
  });

  it('a forced file or note that the case forbids is wrong', () => {
    expect(judgeToday(c({ sources: ['none'], forbid: ['file'] }), { ...base, forcedFile: true }).status).toBe('wrong');
    expect(judgeToday(c({ sources: ['none'], forbid: ['note_create'] }), { ...base, forcedNote: true }).status).toBe('wrong');
    expect(judgeToday(c({ sources: ['none'], actions: ['file'] }), { ...base, forcedFile: true }).status).toBe('ok');
  });

  it('a file asked for that the route drops, reading the request as a change to the screen, is wrong', () => {
    const v = judgeToday(c({ sources: ['screen'], actions: ['file'] }), { ...base, screenEdit: true });
    expect(v.status).toBe('wrong');
    expect(v.wrong.join(' ')).toMatch(/the file they asked for is never made/);
    expect(judgeToday(c({ sources: ['screen'], actions: [['file', 'note_create']] }), { ...base, screenEdit: true }).status).toBe('ok');
    expect(judgeToday(c({ sources: ['screen'], actions: ['file'] }), { ...base, screenEdit: false }).status).toBe('ok');
  });
});

describe('the report', () => {
  it('scores every case and prints the totals and each failure with its reason', () => {
    const results = runToday(CASES);
    const t = tally(results);
    expect(t.total).toBe(CASES.length);
    expect(t.ok + t.pushed + t.wrong).toBe(t.total);
    const text = report(results);
    expect(text).toContain(`${t.total} everyday requests.`);
    expect(text).toContain('screen-what-she-wants');
    expect(text).toMatch(/means: {2}The email in front\./);
  });
});
