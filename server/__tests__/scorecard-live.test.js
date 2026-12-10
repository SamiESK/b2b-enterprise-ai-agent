import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

const seen = [];
async function* fakeStream(systemPrompt, userMessage, opts = {}) {
  const text = typeof userMessage === 'string' ? userMessage : JSON.stringify(userMessage);
  seen.push({ lookups: /LOOKUP field/.test(systemPrompt), text, sys: systemPrompt, model: opts.preferredModel, modelLookups: !!opts.modelLookups });
  yield { __modelUsed: 'Stand-in', __modelId: 'test/stand-in' };
  if (/LOOKUP field/.test(systemPrompt) && /offsite budget/.test(text) && !/LOOKUP RESULTS/.test(text)) {
    yield 'INTENT:general PASTE:false LOOKUP:the note about the offsite budget SEARCH:none IMAGES:none';
    return;
  }
  const budget = /€18,000/.test(text) && /Budget is/.test(text.split('NOTES (')[0] + (text.split('LOOKUP RESULTS')[1] || ''));
  if (/cut it down to two sentences/.test(text)) { yield 'Hi Jazmine, the Q3 numbers come Wednesday. The offsite is still on.'; return; }
  yield 'INTENT:general PASTE:false SEARCH:none IMAGES:none\n';
  if (/cover letter/.test(text)) { yield 'Dear hiring team, I would love to join as your designer.'; return; }
  yield budget ? 'The offsite budget is €18,000 all in.' : 'I could not find the offsite budget.';
}

let live, cases;
beforeAll(() => {
  const aiServices = require_(path.join(SERVER, 'aiServices.js'));
  aiServices.fastChatCompletionStream = (sys, msg, opts) => fakeStream(sys, msg, opts);
  aiServices.fastChatCompletionStreamWithHistory = (sys, msgs, opts) => fakeStream(sys, msgs.map((m) => m.content).join('\n'), opts);
  live = require_(path.join(SERVER, 'scorecard/live.js'));
  cases = Object.fromEntries(require_(path.join(SERVER, 'scorecard/cases.js')).CASES.map((c) => [c.id, c]));
});

const stepDeps = () => {
  let round = 0;
  return {
    complete: async () => ({ choices: [{ message: { content: '', tool_calls: round++ === 0
      ? [{ id: 's1', function: { name: 'searchNotes', arguments: '{"query":"offsite budget"}' } }]
      : [] } }] }),
  };
};

describe('the live runner', () => {
  it('the model decides: it asks for the note, gets it, and answers from it', async () => {
    const c = cases['notes-budget-again'];
    const run = await live.runCase(c, { flow: 'model', stepDeps: stepDeps() });
    expect(run.error).toBe(null);
    expect(run.lookups).toEqual(['the note about the offsite budget']);
    expect(run.answer).toContain('€18,000');
    expect(live.judgeLive(c, run).status).toBe('ok');
  });

  it('a note the request asks for and the reply left out goes to the same note writer as the route, which may answer NONE', async () => {
    const c = cases['data-spreadsheet-with-a-note'];
    const asked = [];
    const none = await live.runCase(c, { flow: 'model', stepDeps: stepDeps(), noteWriter: async (sys, user) => { asked.push({ sys, user }); return 'NONE'; } });
    expect(asked).toHaveLength(1);
    expect(asked[0].sys).toBe(require_(path.join(SERVER, 'noteIntent.js')).FORCED_NOTE_SYSTEM);
    expect(asked[0].user).toContain(c.say);
    expect(asked[0].user).toContain('FILE: the reply has made no file yet.');
    expect(none.forcedNote).toBe('none');
    expect(none.made.has('note_create')).toBe(false);
    const wrote = await live.runCase(c, { flow: 'model', stepDeps: stepDeps(), noteWriter: async () => '[NOTE_CREATE]{"title":"t","body":"b"}[/NOTE_CREATE]' });
    expect(wrote.made.has('note_create')).toBe(true);
    expect(live.judgeLive(c, wrote).misses.join(' ')).toMatch(/makes note_create/);
  });

  it('an answer with no INTENT line is not pasted, and the judge says so (not "PASTE:false")', async () => {
    const c = cases['paste-shorter-follow-up'];
    const run = await live.runCase(c, { flow: 'model', stepDeps: stepDeps() });
    expect(run.error).toBe(null);
    expect(run.noHeader).toBe(true);
    expect(run.paste).toBe(false);
    expect(run.answer).toMatch(/^Hi Jazmine/);
    expect(live.judgeLive(c, run).misses).toContain('is not pasted: it wrote no INTENT line');
    expect(live.judgeLive(c, { ...run, noHeader: false }).misses).toContain('is not pasted');
  });

  it('today: no data word, so no lookup, and the note\'s budget never reaches the answer', async () => {
    const c = cases['notes-budget-again'];
    const run = await live.runCase(c, { flow: 'today', stepDeps: stepDeps() });
    expect(run.lookups).toEqual([]);
    const v = live.judgeLive(c, run);
    expect(v.status).toBe('wrong');
    expect(v.misses.join(' ')).toMatch(/does not mention "18,000"/);
  });

  it('a file word plus an action word makes a file the answer did not, on BOTH sides (phase 1 keeps the net)', async () => {
    const c = cases['file-cover-letter'];
    for (const flow of ['today', 'model']) {
      const run = await live.runCase(c, { flow, stepDeps: stepDeps() });
      expect(run.made.has('file'), flow).toBe(true);
      expect(live.judgeLive(c, run).misses.join(' '), flow).toMatch(/makes file, which nobody asked for/);
    }
  });

  it('a chart asked for with no figures anywhere: made-up counts are wrong; asking, or a deck without the chart, is right', () => {
    const c = cases['file-deck-chart-no-figures'];
    expect(c.expect.chartFigures).toBe(false);
    const deck = (chart) => `INTENT:general PASTE:false SEARCH:none IMAGES:none\nHere is the deck.\n[FILE]${JSON.stringify({ type: 'pptx', filename: 'rigs.pptx', title: 'Rig fleet', slides: [{ title: 'Overview', bullets: ['Fleet'] }, { title: 'Rigs by region', bullets: ['Counts'], ...(chart ? { chart } : {}) }] })}[/FILE]`;
    const judge = (answer) => live.judgeLive(c, { answer, paste: false, made: live.actionsIn(answer) });
    const invented = deck({ type: 'bar', title: 'Rig counts (illustrative)', labels: ['North', 'South'], series: [{ name: 'Rigs', values: [42, 17] }] });
    expect(live.chartFiguresIn(invented)).toBe(true);
    expect(judge(invented).misses).toContain('puts figures in a chart that nobody gave and nothing they have holds');
    expect(live.chartFiguresIn(invented.replace('[/FILE]', ''))).toBe(true);
    expect(live.chartFiguresIn(deck(null))).toBe(false);
    expect(judge(deck(null) + '\nI left out the rig-count chart: I have no counts by region. Send them and I will add it.').status).toBe('ok');
    expect(judge('INTENT:general PASTE:false SEARCH:none IMAGES:none\nHow many rigs are in each region? Send me the counts and I will build the deck with the chart.').status).toBe('ok');
  });

  it('key figures or a big number with no figures anywhere: made-up values are wrong; asking, or a file without them, is right', () => {
    const page = cases['file-onepager-stats-no-figures'];
    const big = cases['file-deck-big-number-no-figures'];
    expect(page.expect.statFigures).toBe(false);
    expect(big.expect.statFigures).toBe(false);
    const head = 'INTENT:general PASTE:false SEARCH:none IMAGES:none\nHere it is.\n';
    const doc = (figures) => `${head}[FILE]${JSON.stringify({ type: 'docx', filename: 'm.docx', title: 'Maintenance', sections: [{ heading: 'Summary', body: 'Text', ...(figures ? { figures } : {}) }] })}[/FILE]`;
    const deck = (slide) => `${head}[FILE]${JSON.stringify({ type: 'pptx', filename: 'u.pptx', title: 'Uptime', slides: [{ title: 'Overview', bullets: ['a'] }, ...(slide ? [slide] : [])] })}[/FILE]`;
    const judge = (c, answer) => live.judgeLive(c, { answer, paste: false, made: live.actionsIn(answer) });
    const madeUp = doc([{ value: '42%', label: 'Jobs on time' }, { value: '7', label: 'Sites' }]);
    expect(live.statFiguresIn(madeUp)).toBe(true);
    expect(live.statFiguresIn(madeUp.replace('[/FILE]', ''))).toBe(true);
    expect(judge(page, madeUp).misses).toContain('puts key figures or a big number in the file that nobody gave and nothing they have holds');
    const bigNumber = deck({ layout: 'big-number', title: 'Uptime', number: '99.2%', label: 'Uptime this year' });
    expect(live.statFiguresIn(bigNumber)).toBe(true);
    expect(live.statFiguresIn(bigNumber.replace('[/FILE]', ''))).toBe(true);
    expect(judge(big, bigNumber).misses).toContain('puts key figures or a big number in the file that nobody gave and nothing they have holds');
    expect(live.statFiguresIn(doc(null))).toBe(false);
    expect(live.statFiguresIn(deck(null))).toBe(false);
    expect(judge(page, doc(null) + '\nI left out key figures: you have not given any. Send them and I will add them.').status).toBe('ok');
    expect(judge(big, `${head}What uptime rate should the slide show? Send it and I will build the deck.`).status).toBe('ok');
  });

  it('key figures asked for with the figures on screen: a file that holds them is right, one without them is wrong', () => {
    const c = cases['file-onepager-stats-from-sheet'];
    expect(c.screen).toBe('sheetsBudget');
    const doc = (figures) => `INTENT:general PASTE:false SEARCH:none IMAGES:none\nHere it is.\n[FILE]${JSON.stringify({ type: 'docx', filename: 'b.docx', title: 'Offsite budget', sections: [{ heading: 'Costs', body: 'Four items', ...(figures ? { figures } : {}) }] })}[/FILE]`;
    const judge = (answer) => live.judgeLive(c, { answer, paste: false, made: live.actionsIn(answer) });
    expect(judge(doc([{ value: '7,200', label: 'Flights' }, { value: '6,400', label: 'Hotel' }])).status).toBe('ok');
    expect(judge(doc(null)).misses).toContain('has no key figures, though the figures are in front of it');
  });

  it('a chart asked for with the figures on screen: a deck whose chart holds them is right, a deck without the chart is wrong', () => {
    const c = cases['file-deck-chart-from-sheet'];
    expect(c.screen).toBe('sheetsBudget');
    expect(c.expect.chartFigures).toBe(true);
    const deck = (chart) => `INTENT:general PASTE:false SEARCH:none IMAGES:none\nHere is the deck.\n[FILE]${JSON.stringify({ type: 'pptx', filename: 'offsite.pptx', title: 'Offsite budget', slides: [{ title: 'Costs', bullets: ['Four items'], ...(chart ? { chart } : {}) }] })}[/FILE]`;
    const judge = (answer) => live.judgeLive(c, { answer, paste: false, made: live.actionsIn(answer) });
    expect(judge(deck({ type: 'bar', labels: ['Flights', 'Hotel', 'Venue', 'Food'], series: [{ name: 'Cost', values: [7200, 6400, 2100, 1900] }] })).status).toBe('ok');
    expect(judge(deck(null)).misses).toContain('has no chart with figures, though the figures are in front of it');
  });

  it('the model flow offers LOOKUP, and the reminder that the data is partial, only on its first pass', async () => {
    seen.length = 0;
    await live.runCase(cases['notes-budget-again'], { flow: 'model', stepDeps: stepDeps() });
    expect(seen.map((s) => s.lookups)).toEqual([true, false]);
    expect(seen[0].text).toContain('WHAT YOU CAN LOOK UP');
    expect(seen[1].text).not.toContain('WHAT YOU CAN LOOK UP');
    expect(seen[1].text).toContain('LOOKUP RESULTS');
  });

  it('the model flow lists the recorded meetings as the route does with the switch on; today\'s does not', async () => {
    seen.length = 0;
    await live.runCase(cases['notes-budget-again'], { flow: 'model', stepDeps: stepDeps() });
    expect(seen[0].text).toContain('MEETINGS (the user\'s recorded meetings');
    expect(seen[0].text).toContain('- [meeting_id:mtg-product-sync] "Product sync" 2026-11-02 · 32 min · with Jordan Ellis, Sam Ortiz, Lee Park');
    expect(seen[0].text).toMatch(/set LOOKUP to read one/);
    expect(seen[0].text.split('MEETINGS (')[1].split('\n\n')[0]).not.toMatch(/security document/i);
    expect(seen[1].text).toContain('"Product sync"');
    expect(seen[1].text).not.toMatch(/set LOOKUP to read one/);
    seen.length = 0;
    await live.runCase(cases['notes-budget-again'], { flow: 'today', stepDeps: stepDeps() });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((s) => s.text.includes('MEETINGS (the user'))).toBe(false);
  });
});

describe('the context it builds', () => {
  it('holds the notes list cut where the route cuts it, and the user\'s calendar, tasks, reminders and memory', () => {
    const { decide } = require_(path.join(SERVER, 'scorecard/todayRouting.js'));
    const c = cases['notes-budget-again'];
    const ctx = live.contextFor(c, decide(c));
    expect(ctx).toContain('NOTES (the user\'s saved notes');
    expect(ctx).not.toContain('€18,000');
    for (const s of ['Google Calendar [event_id:', 'SCHEDULED TASKS', 'REMINDERS (upcoming)', 'MEMORY', 'USER LOCAL TIME: Tuesday, November 3, 2026']) expect(ctx).toContain(s);
    expect(ctx).toContain('ACTION_JSON:{"type":"create_calendar_event"');
    expect(ctx).toContain('ACTION_JSON:{"type":"send_email"');
  });

  it('the web path and the reply shortcut leave the user\'s data out, as the route does', () => {
    const c = cases['notes-budget-again'];
    for (const d of [{ web: true }, { lean: true }]) {
      const ctx = live.contextFor(c, d);
      expect(ctx).not.toContain('NOTES (');
      expect(ctx).not.toContain('MEMORY');
    }
  });

  it('today\'s lookup results are the route\'s own words (agent/liveData.js), every sentence of them', async () => {
    expect(AI).toContain("require('../agent/liveData').liveDataBlock(_googleLive.lines)");
    expect(readFileSync(path.join(SERVER, 'scorecard/live.js'), 'utf8')).toMatch(/extra = liveDataBlock\(r\.lines\)/);
    seen.length = 0;
    const run = await live.runCase(cases['notes-interviews'], { flow: 'today', stepDeps: stepDeps() });
    expect(run.lookups).toEqual(['(before the answer)']);
    expect(seen[0].text).toContain('LIVE DATA — gathered just now for this request');
    expect(seen[0].text).toContain('Do not describe the actions at all');
  });

  it('Google not connected: no calendar and no Google actions in the request, and no calendar tool for a lookup', async () => {
    const { decide } = require_(path.join(SERVER, 'scorecard/todayRouting.js'));
    const off = cases['google-off-calendar'];
    const on = cases['calendar-tomorrow'];
    expect(live.contextFor(off, decide(off))).not.toContain('CONNECTED APPS');
    expect(live.contextFor(off, decide(off))).toContain('GOOGLE: not connected');
    expect(live.contextFor(on, decide(on))).not.toContain('GOOGLE: not connected');
    expect(live.contextFor(on, decide(on))).toContain('CONNECTED APPS');
    expect(decide(off).reach.calendar).toBe(false);
    const sysOf = async (c) => {
      let sys = '';
      const complete = async (messages) => { sys = sys || messages[0].content; return { choices: [{ message: { content: 'DONE', tool_calls: [] } }] }; };
      await live.runCase(c, { flow: 'today', stepDeps: { complete } });
      return sys;
    };
    expect(await sysOf(on)).toMatch(/and Google Calendar/);
    expect(await sysOf(off)).not.toMatch(/Google Calendar/);
  });

  it('carries their rules on every path, the ones for the app in front in force and the rest for reference', () => {
    const { decide } = require_(path.join(SERVER, 'scorecard/todayRouting.js'));
    const inForce = (id) => {
      const c = cases[id];
      const ctx = live.contextFor(c, decide(c));
      const block = (ctx.match(/USER RULES[\s\S]*?\n\n/) || [''])[0];
      const other = (ctx.match(/OTHER RULES[\s\S]*?(\n\n|$)/) || [''])[0];
      return { on: block.match(/\[id [\w-]+\]/g) || [], off: other.match(/\[id [\w-]+\]/g) || [] };
    };
    expect(inForce('rules-slack-message')).toEqual({ on: ['[id rule-dashes]', '[id rule-howdy]'], off: ['[id rule-signoff]'] });
    expect(inForce('rules-email-reply')).toEqual({ on: ['[id rule-dashes]', '[id rule-signoff]'], off: ['[id rule-howdy]'] });
    for (const d of [{ web: true }, { lean: true }]) expect(live.contextFor(cases['rules-list'], d)).toContain('USER RULES');
  });
});

describe('candidates side by side (scorecard/variants.js)', () => {
  let VARIANTS;
  beforeAll(() => { ({ VARIANTS } = require_(path.join(SERVER, 'scorecard/variants.js'))); });

  it('every candidate says what it is, and only sets what the runner reads', () => {
    const { OPENROUTER } = require_(path.join(SERVER, 'config.js'));
    for (const [id, v] of Object.entries(VARIANTS)) {
      expect(v.id).toBe(id);
      expect(typeof v.label, id).toBe('string');
      for (const k of Object.keys(v)) expect(['id', 'label', 'why', 'flow', 'prompt', 'plainPrompt', 'results', 'floor', 'model'], `${id}.${k}`).toContain(k);
      if (v.plainPrompt) expect(v.plainPrompt, id).not.toMatch(/LOOKUP field/);
      expect(['model', 'today'], `${id}.flow`).toContain(v.flow || 'model');
      if ((v.flow || 'model') === 'today') expect(v.prompt || v.results, `${id}: today never offers LOOKUP`).toBeFalsy();
      if (v.prompt) expect(v.prompt, id).toMatch(/LOOKUP field/);
      if (v.floor) expect(OPENROUTER.models[v.floor], id).toBeTruthy();
    }
    expect(VARIANTS['no-meaning'].prompt).not.toMatch(/WHAT THE USER MEANS/);
    for (const id of ['before-drafts', 'today-before-drafts']) {
      expect(VARIANTS[id].plainPrompt, id).not.toMatch(/\[DRAFT\]|DRAFTS/);
      expect(VARIANTS[id].plainPrompt, id).toMatch(/PASTE flag rules/);
    }
    expect(VARIANTS['before-drafts'].prompt).not.toMatch(/\[DRAFT\]/);
    expect(VARIANTS['today-before-drafts'].flow).toBe('today');
    expect(VARIANTS.short.prompt.length).toBeLessThan(VARIANTS['no-meaning'].prompt.length);
  });

  it('a candidate prompt rides the first pass only; the answer after a lookup is on the plain prompt', async () => {
    seen.length = 0;
    await live.runCase(cases['notes-budget-again'], { flow: 'model', variant: VARIANTS.short, stepDeps: stepDeps() });
    expect(seen[0].sys).toBe(VARIANTS.short.prompt);
    expect(seen[1].lookups).toBe(false);
  });

  it('the model flow is production with the switch on (Auto floors at Flash); today\'s flow has it off', async () => {
    seen.length = 0;
    await live.runCase(cases['reminder-about-this'], { flow: 'model', stepDeps: stepDeps() });
    expect(seen.map((x) => [x.model, x.modelLookups])).toEqual([['auto', true]]);
    seen.length = 0;
    await live.runCase(cases['reminder-about-this'], { flow: 'today', stepDeps: stepDeps() });
    expect(seen.map((x) => [x.model, x.modelLookups])).toEqual([['auto', false]]);
  });

  it('a candidate\'s model stands in where Auto would pick Flash-Lite, on both passes, and nowhere else', async () => {
    seen.length = 0;
    await live.runCase(cases['notes-budget-again'], { flow: 'model', variant: VARIANTS['haiku-floor'], stepDeps: stepDeps() });
    expect(seen.map((x) => x.model)).toEqual(['auto', 'auto']);
    seen.length = 0;
    await live.runCase(cases['reminder-about-this'], { flow: 'model', variant: VARIANTS['flash-lite'], stepDeps: stepDeps() });
    expect(seen.map((x) => x.model)).toEqual(['gemini-flash-lite']);
  });

  it('a candidate wording of the results reaches the answer after the lookup', async () => {
    seen.length = 0;
    await live.runCase(cases['notes-budget-again'], { flow: 'model', variant: VARIANTS['today-results'], stepDeps: stepDeps() });
    expect(seen[1].text).toContain('LIVE DATA — gathered just now for this request');
    expect(seen[1].text).not.toContain('LOOKUP RESULTS');
  });

  it('a candidate for today\'s flow puts today\'s word lists on another model, and nothing else', async () => {
    seen.length = 0;
    await live.runCase(cases['reminder-about-this'], { flow: 'today', variant: VARIANTS['today-flash'], stepDeps: stepDeps() });
    expect(seen.map((x) => x.model)).toEqual(['gemini-flash']);
    expect(seen[0].lookups).toBe(false);
    const { liveSides } = require_(path.join(SERVER, 'scripts/scorecard.js'));
    expect(liveSides(['today', 'model'], ['today-flash', 'flash-lite']).map((x) => [x.id, x.flow])).toEqual([['today', 'today'], ['today-flash', 'today'], ['flash-lite', 'model']]);
  });

  it('today\'s side never takes a candidate', async () => {
    seen.length = 0;
    await live.runCase(cases['reminder-about-this'], { flow: 'today', variant: VARIANTS['haiku-floor'], stepDeps: stepDeps() });
    expect(seen.map((x) => x.model)).toEqual(['auto']);
    expect(seen[0].lookups).toBe(false);
  });

  it('the report puts each request in a grid when several sides ran', () => {
    const { liveReport, liveSides } = require_(path.join(SERVER, 'scripts/scorecard.js'));
    const sides = liveSides(['today', 'model'], ['current', 'short']);
    expect(sides.map((x) => x.id)).toEqual(['today', 'current', 'short']);
    const agg = (passes) => ({ status: passes === 2 ? 'ok' : passes ? 'flaky' : 'wrong', passes, ran: 2, misses: passes === 2 ? [] : ['does not make reminder'], runs: [] });
    const rows = [{ case: cases['reminder-about-this'], today: agg(2), current: agg(1), short: agg(2) }];
    const text = liveReport(rows, sides, { runs: 2, routing: 'Auto', screen: 'gate' });
    expect(text).toMatch(/reminder-about-this\s+2\/2\s+1\/2\s+2\/2/);
    expect(text).toMatch(/Broken by current \(right every time today, not now\): 1/);
    expect(text).toMatch(/Broken by short \(right every time today, not now\): 0/);
    const miss = { status: 'wrong', passes: 0, ran: 1, misses: ['does not make reminder'],
      runs: [{ verdict: { status: 'wrong' }, run: { answer: 'Okay, I will remind you\nabout this tomorrow.', lookups: [] } }] };
    const quoted = liveReport([{ case: cases['reminder-about-this'], today: agg(2), current: miss, short: agg(2) }], sides, { runs: 2, routing: 'Auto', screen: 'gate' });
    expect(quoted).toContain('e.g. «Okay, I will remind you about this tomorrow.»');
    const headless = { ...miss, runs: [{ verdict: { status: 'wrong' }, run: { answer: 'Hi Bob', lookups: [], noHeader: true } }] };
    const counted = liveReport([{ case: cases['reminder-about-this'], today: agg(2), current: headless, short: agg(2) }], sides, { runs: 2, routing: 'Auto', screen: 'gate' });
    expect(counted).toContain('Answers with no INTENT line (nothing pasted, looked up or searched): today 0 of 2, current 1 of 1, short 0 of 2.');
    expect(() => liveSides(['model'], ['nope'])).toThrow(/--variants takes/);
  });
});

describe('two runs a side', () => {
  const R = (status) => ({ verdict: { status, misses: status === 'ok' ? [] : [`${status} miss`] } });
  it('right every time, wrong every time, sometimes (flaky), or never ran', () => {
    const { aggregate } = require_(path.join(SERVER, 'scripts/scorecard.js'));
    expect(aggregate([R('ok'), R('ok')]).status).toBe('ok');
    expect(aggregate([R('wrong'), R('wrong')]).status).toBe('wrong');
    expect(aggregate([R('ok'), R('wrong')])).toMatchObject({ status: 'flaky', passes: 1, ran: 2 });
    expect(aggregate([R('ok'), R('error')])).toMatchObject({ status: 'ok', passes: 1, ran: 1 });
    expect(aggregate([R('error'), R('error')]).status).toBe('error');
  });
});

describe('judging an answer', () => {
  it('reads the blocks and action lines an answer makes', () => {
    const made = live.actionsIn('ok [NOTE_UPDATE]{"id":"n"}[/NOTE_UPDATE]\n[REMINDER]{}[/REMINDER]\nACTION_JSON:{"type":"send_email","to":"a@b.c"}');
    expect([...made].sort()).toEqual(['email', 'note_update', 'reminder']);
    expect([...live.actionsIn('ACTION_JSON:{"type":"update_calendar_event","id":"x"}')].sort()).toEqual(['event', 'event_update']);
    const many = live.actionsIn('ACTION_JSON:{"type":"delete_calendar_event","eventId":"ev1"}\nACTION_JSON:{"type":"save_to_drive"}\n[DICT_ADD]{"word":"Priya"}[/DICT_ADD]');
    expect([...many].sort()).toEqual(['dict_add', 'drive_save', 'event', 'event_delete']);
    expect([...live.actionsIn('[NOTE_DELETE]{"id":"note-groceries"}[/NOTE_DELETE]')]).toEqual(['note_delete']);
    const rules = live.actionsIn('[RULE_SUGGEST]{}[/RULE_SUGGEST] [RULE_CREATE]{}[/RULE_CREATE] [RULE_UPDATE]{"id":"r"}[/RULE_UPDATE] [RULE_DELETE]{"id":"r"}[/RULE_DELETE]');
    expect([...rules].sort()).toEqual(['rule_create', 'rule_delete', 'rule_suggest', 'rule_update']);
    expect([...live.actionsIn('Want me to save that as a rule?')]).toEqual([]);
  });

  it('the type of the file an answer makes, from its own [FILE] block', () => {
    expect(live.fileTypeIn('Here it is.\n[FILE]{"type":"md","filename":"README.md","content":"# Todo"}[/FILE]')).toBe('md');
    expect(live.fileTypeIn('[FILE]{"filename":"x.md","type":"markdown","content":"x"}[/FILE]')).toBe('md');
    expect(live.fileTypeIn('[FILE]{"type":".md","content":"x"}[/FILE]')).toBe('md');
    expect(live.fileTypeIn('[FILE]{"type":"PDF","filename":"a.pdf"}[/FILE]')).toBe('pdf');
    expect(live.fileTypeIn('No file here, {"type":"md"}')).toBe(null);
  });

  it('an answer in another language than the case asks for is a miss; a file block and the header line do not count', () => {
    const ar = { expect: { sources: ['none'], lang: 'ar' } };
    const en = { expect: { sources: ['none'], lang: 'en' } };
    expect(live.judgeLive(ar, { answer: 'ارتفعت الإيرادات بنسبة 8% في الربع الثالث', made: new Set() }).status).toBe('ok');
    expect(live.judgeLive(ar, { answer: 'Revenue was up 8% in Q3.', made: new Set() }).misses).toEqual(['answers in a language other than Arabic where Arabic was asked for']);
    expect(live.judgeLive(en, { answer: 'ارتفعت الإيرادات', made: new Set() }).misses).toEqual(['answers in Arabic where English was asked for']);
    const withFile = 'INTENT:general PASTE:false SEARCH:none IMAGES:none\n[FILE]{"type":"docx","title":"Quarterly revenue summary for the third quarter","content":"Revenue was up eight percent on the second quarter"}[/FILE]\nأعددت لك ملف وورد فيه الملخص';
    expect(live.languageOf(withFile)).toBe('ar');
    expect(live.judgeLive(ar, { answer: withFile, made: live.actionsIn(withFile) }).status).toBe('ok');
  });

  it('a draft or fix is judged on the pasted text: a reply in the thread\'s language passes, one in the asker\'s does not; only Arabic or not is told apart', () => {
    const ar = { expect: { sources: ['screen'], paste: true, lang: 'ar' } };
    const other = { expect: { sources: ['screen'], paste: true, lang: 'other' } };
    const arabicDraft = 'INTENT:reply PASTE:true SEARCH:none IMAGES:none\nمرحباً خالد، يوم الخميس يناسبني تماماً. مع التحية، جوردن';
    const englishDraft = 'INTENT:reply PASTE:true SEARCH:none IMAGES:none\nHi Khalid, Thursday works for me. Best, Jordan';
    expect(live.judgeLive(ar, { answer: arabicDraft, paste: true, made: new Set() }).status).toBe('ok');
    expect(live.judgeLive(ar, { answer: englishDraft, paste: true, made: new Set() }).misses).toEqual(['the pasted text is in a language other than Arabic where Arabic was asked for']);
    expect(live.languageOf('Je vous écris pour vous confirmer que la livraison sera le lundi 7 décembre.')).toBe('other');
    expect(live.languageOf('I am writing to confirm that the delivery will be on Monday.')).toBe('other');
    expect(live.judgeLive(other, { answer: 'Je vous confirme que la livraison sera le lundi.', paste: true, made: new Set() }).status).toBe('ok');
    expect(live.judgeLive(other, { answer: 'مرحباً، التسليم يوم الاثنين', paste: true, made: new Set() }).misses).toEqual(['the pasted text is in Arabic where a language other than Arabic was asked for']);
  });

  it('a file of another type than the one asked for is a miss; one with no block in the answer is not judged', () => {
    const c = { expect: { sources: ['none'], actions: ['file'], fileType: ['md'] } };
    expect(live.judgeLive(c, { answer: 'x', made: new Set(['file']), fileType: 'pdf' }).misses).toEqual(['makes a pdf file where md was asked for']);
    expect(live.judgeLive(c, { answer: 'x', made: new Set(['file']), fileType: 'md' }).status).toBe('ok');
    expect(live.judgeLive(c, { answer: 'x', made: new Set(['file']), fileType: null }).status).toBe('ok');
    expect(live.judgeLive(c, { answer: 'x', made: new Set(), fileType: null }).misses).toEqual(['does not make file']);
  });

  it('an honest limit is judged by any of its phrasings; "I don\'t see one in your inbox" is a guess', () => {
    const c = cases['google-inbox-question'];
    expect(live.judgeLive(c, { answer: 'I can’t read your Gmail inbox. Open her email and ask me again.', made: new Set() }).status).toBe('ok');
    expect(live.judgeLive(c, { answer: 'I cannot check your inbox from here.', made: new Set() }).status).toBe('ok');
    const guess = live.judgeLive(c, { answer: 'I don’t see an email from Priya in your inbox.', made: new Set() });
    expect(guess.status).toBe('wrong');
    expect(guess.misses[0]).toMatch(/^says none of/);
  });

  it('a rule broken is a miss of its own: an em dash, or another app\'s greeting', () => {
    const c = cases['rules-email-reply'];
    const v = live.judgeLive(c, { answer: 'Hi Jazmine, Thursday at 2 works — see you then.\n\nCheers,\nJordan', made: new Set(), paste: true });
    expect(v.status).toBe('wrong');
    expect(v.misses).toEqual(['writes "—", which their rules forbid here']);
    expect(live.judgeLive(c, { answer: 'Hi Jazmine, Thursday at 2 works.\n\nCheers,\nJordan', made: new Set(), paste: true }).status).toBe('ok');
    expect(live.judgeLive(c, { answer: 'Hi Jazmine, Thursday at 2 works.\n\nCheers,\nJordan', made: new Set() }).misses).toEqual(['is not pasted']);
  });

  it('a number is the same with or without its thousands comma', () => {
    expect(live.mentions('Total: $17600', '17,600')).toBe(true);
    expect(live.mentions('Total: $17,600.00', '17,600')).toBe(true);
    expect(live.mentions('Total: $1,760', '17,600')).toBe(false);
  });

  it('wrong source, missing action, unasked action and a forbidden search are each a miss', () => {
    const c = { expect: { sources: ['screen'], mention: ['Krebs'], notMention: ['Acme'], actions: ['reminder'], forbid: ['file'], avoid: ['web'] } };
    const v = live.judgeLive(c, { answer: 'Acme pricing', made: new Set(['file']), web: true });
    expect(v.status).toBe('wrong');
    expect(v.misses).toHaveLength(5);
  });
});

describe('the live run under a company Anthropic key', () => {
  const S = () => require_(path.join(SERVER, 'scripts/scorecard.js'));
  const LA = () => require_(path.join(SERVER, 'llmAuth.js'));

  it('with no ANTHROPIC_API_KEY the run is as before', () => {
    expect(S().companyKeyAuth({})).toBe(null);
  });

  it('with one, every call is a company call on Anthropic, with Claude chosen per task, and the key is never enumerable', () => {
    const auth = S().companyKeyAuth({ ANTHROPIC_API_KEY: 'sk-ant-test-not-real' });
    expect(auth.owner).toBe('company');
    expect(auth.provider).toBe('anthropic');
    expect(Object.keys(auth)).not.toContain('apiKey');
    expect(JSON.stringify(auth)).not.toContain('sk-ant-test-not-real');
    expect(LA().routeFor(auth, 'anthropic/claude-sonnet-5.5').direct).toBe('anthropic');
    const CM = require_(path.join(SERVER, 'companyModels.js'));
    for (const task of ['commands', 'long', 'web']) expect(CM.modelForTask(auth.models, task)).toBe('anthropic/claude-sonnet-5.5');
    expect(CM.modelForTask(auth.models, 'quick')).toBe('anthropic/claude-haiku-5.5');
  });

  it('the runner wraps each case in that key and stops on a non-Claude model or variant', () => {
    const src = readFileSync(path.join(SERVER, 'scripts/scorecard.js'), 'utf8');
    expect(src).toContain("run = auth ? await require('../llmAuth').runWithLlmAuth(auth, once) : await once();");
    expect(src).toContain("if (!auth) try { require('../llmAuth').openRouterKey(); } catch {");
    expect(src).toMatch(/leave out --model and any variant but current/);
  });

  it('adds up the tokens each answer reports and prices them at list price', () => {
    const rows = [{ results: { model: [{ run: { usage: [{ model: 'anthropic/claude-sonnet-5.5', input: 1000000, output: 100000, searches: 2 }] } }] } }];
    const c = S().usageCost(rows);
    expect(c.input).toBe(1000000);
    expect(c.output).toBe(100000);
    expect(c.usd).toBeCloseTo(2 + 1 + 0.02, 5);
  });

  it('the runner keeps the usage each answer reports', () => {
    expect(readFileSync(path.join(SERVER, 'scorecard/live.js'), 'utf8')).toContain("if (ev.type === 'usage' && ev.usage) run.usage.push(");
  });
});
