import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const L = require_(path.join(SERVER, 'agent/stepLabels.js'));
const { runSteps, MAX_STEPS } = require_(path.join(SERVER, 'agent/stepLoop.js'));
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

describe('step labels: actions, not thoughts', () => {
  it('names calendar windows in the user’s words', () => {
    expect(L.windowLabel('2026-09-29T00:00:00-04:00', '2026-09-30T00:00:00-04:00', '2026-09-29')).toBe('today');
    expect(L.windowLabel('2026-09-30T09:00:00-04:00', '2026-09-30T18:00:00-04:00', '2026-09-29')).toBe('tomorrow');
    expect(L.windowLabel('2026-10-02T00:00:00-04:00', '2026-10-04T00:00:00-04:00', '2026-09-29')).toBe('Fri Oct 2 – Sat Oct 3');
  });

  it('writes each line from the call, and each result from its data', () => {
    expect(L.stepLabel('searchMeetings', { since: '2026-09-28' })).toBe('Looking through your recent meetings');
    expect(L.stepDone('searchMeetings', { since: '2026-09-28' }, { meetings: [{}, {}, {}] })).toEqual({ label: 'Looking through your recent meetings', result: '3 meetings' });
    expect(L.stepDone('readMeeting', { id: 'x' }, { title: 'Product sync', durationMin: 32 })).toEqual({ label: 'Reading Product sync', result: '32 min' });
    expect(L.stepDone('searchMemory', { query: 'Dana' }, { results: [{ kind: 'memory' }, { kind: 'memory' }, { kind: 'excerpt' }] }).result).toBe('2 facts');
    expect(L.stepDone('searchNotes', { query: 'pricing' }, { notes: [{}] })).toEqual({ label: 'Searching your notes for “pricing”', result: '1 note' });
  });

  it('says so when a step fails', () => {
    expect(L.stepFailed('readNote', { id: 'x' })).toEqual({ label: 'Reading a note', result: 'couldn’t read' });
    expect(L.stepFailed('listCalendarEvents', {}).result).toBe('couldn’t reach');
  });

  it('keeps lines short', () => {
    expect(L.stepLabel('searchNotes', { query: 'x'.repeat(200) }).length).toBeLessThanOrEqual(L.MAX_LABEL);
  });
});

const scripted = (rounds) => {
  let i = 0;
  return async () => {
    const calls = rounds[i++] || [];
    return { choices: [{ message: { content: calls.length ? '' : 'DONE', tool_calls: calls.map((c, j) => ({ id: `t${i}${j}`, function: { name: c[0], arguments: JSON.stringify(c[1] || {}) } })) } }] };
  };
};
const svc = {
  listMeetings: async () => ({ meetings: [{ id: 'm1', title: 'Product sync', started_at: '2026-09-29T14:00:00Z', duration_min: 32, participants: ['Sam'], summary: 'Launch plan' }] }),
  getMeeting: async (_u, id) => (id === 'm1' ? { id, document: '# Product sync\nDate: x · Duration: 32 min\n## Action items\n- Sami: send Sam the launch email' } : null),
  listNotes: async () => ({ notes: [] }),
  getNote: async () => null,
  searchMemory: async () => ({ results: [{ kind: 'memory', text: 'Sam leads marketing' }] }),
};

describe('runSteps', () => {
  it('runs each tool call as a step, in order, and gathers context', async () => {
    const events = [];
    const r = await runSteps({
      userId: 'u', command: 'what did I promise this week', userNowStr: '2026-09-29 14:05 (UTC-4)',
      onStep: (s) => events.push(s),
      deps: { token: null, svc, complete: scripted([[['searchMeetings', { since: '2026-09-28' }]], [['readMeeting', { id: 'm1' }], ['searchMemory', { query: 'Sam' }]], []]) },
    });
    expect(events.map((e) => `${e.id}:${e.state}`)).toEqual(['s1:run', 's1:done', 's2:run', 's2:done', 's3:run', 's3:done']);
    expect(r.steps.map((s) => s.result)).toEqual(['1 meeting', '32 min', '1 fact']);
    expect(r.steps[1].label).toBe('Reading Product sync');
    expect(r.lines.join('\n')).toMatch(/Meeting notes \[meeting_id:m1\] "Product sync":\n│ # Product sync/);
    expect(r.toolsUsed).toEqual(['searchMeetings', 'readMeeting', 'searchMemory']);
  });

  it('a failing step says so and the rest carry on', async () => {
    const events = [];
    const r = await runSteps({
      userId: 'u', command: 'x', onStep: (s) => events.push(s),
      deps: { token: null, svc, complete: scripted([[['readMeeting', { id: 'nope' }], ['searchMemory', { query: 'Sam' }]]]) },
    });
    expect(r.steps.map((s) => s.state)).toEqual(['fail', 'done']);
    expect(r.steps[0].result).toBe('couldn’t read');
  });

  it('zero steps when the model needs no lookup: the request looks like today', async () => {
    const events = [];
    const r = await runSteps({ userId: 'u', command: 'thanks', onStep: (s) => events.push(s), deps: { token: null, svc, complete: scripted([[]]) } });
    expect(r).toBe(null);
    expect(events).toEqual([]);
  });

  it('stops at the step limit', async () => {
    const many = Array.from({ length: MAX_STEPS + 3 }, () => ['searchMemory', { query: 'x' }]);
    const r = await runSteps({ userId: 'u', command: 'x', deps: { token: null, svc, complete: scripted([many]) } });
    expect(r.steps.length).toBe(MAX_STEPS);
  });

  it('never throws: a model outage returns what was gathered', async () => {
    const r = await runSteps({ userId: 'u', command: 'x', deps: { token: null, svc, complete: async () => { throw new Error('down'); } } });
    expect(r).toBe(null);
  });

  it('offers the calendar only with a Google connection, and never Gmail or Drive', async () => {
    const src = readFileSync(path.join(SERVER, 'agent/stepLoop.js'), 'utf8');
    expect(src).toMatch(/const tools = \[\.\.\.\(token \? \[CALENDAR_SCHEMA\] : \[\]\), \.\.\.\(ms \? MS\.TOOL_SCHEMAS : \[\]\), \.\.\.data, \.\.\.\(web \? \[web\.files \? WEB_FILE_SCHEMA : WEB_PAGE_SCHEMA\] : \[\]\), \.\.\.\(library \? library\.tools : \[\]\), \.\.\.\(ext \? ext\.tools : \[\]\), \.\.\.\(calc \? calc\.tools : \[\]\)\];/);
    expect(src).toContain("const data = meetings ? DATA_SCHEMAS : DATA_SCHEMAS.filter((t) => !MEETING_TOOLS.has(t.function.name));");
    expect(src).not.toMatch(/searchGmail|searchDrive|readDriveFile/);
  });
});

describe('runSteps without meetings (a company\'s people)', () => {
  it('offers no meeting tools, and QuickMind\'s own people still get them', async () => {
    const offeredWith = async (meetings) => {
      let offered = null;
      const complete = async (_messages, _remaining, tools) => { offered = tools; return { choices: [{ message: { content: 'DONE', tool_calls: [] } }] }; };
      await runSteps({ userId: 'u', command: 'x', meetings, deps: { token: null, svc, complete } });
      return offered.map((t) => t.function.name);
    };
    const off = await offeredWith(false);
    expect(off).not.toContain('searchMeetings');
    expect(off).not.toContain('readMeeting');
    expect(off).toEqual(expect.arrayContaining(['searchNotes', 'readNote', 'searchMemory']));
    expect(await offeredWith(true)).toEqual(expect.arrayContaining(['searchMeetings', 'readMeeting', 'searchNotes']));
  });

  it('refuses a meeting tool the model names anyway, and never reads one', async () => {
    let listed = 0;
    const svc2 = { ...svc, listMeetings: async (...a) => { listed++; return svc.listMeetings(...a); }, getMeeting: async (...a) => { listed++; return svc.getMeeting(...a); } };
    const r = await runSteps({
      userId: 'u', command: 'what did we decide in the meeting', meetings: false,
      deps: { token: null, svc: svc2, complete: scripted([[['searchMeetings', {}], ['readMeeting', { id: 'm1' }], ['searchMemory', { query: 'Sam' }]], []]) },
    });
    expect(listed).toBe(0);
    expect(r.toolsUsed).toEqual(['searchMemory']);
  });

  it('never falls back to the meetings list', async () => {
    let listed = 0;
    const svc2 = { ...svc, listMeetings: async (...a) => { listed++; return svc.listMeetings(...a); } };
    const r = await runSteps({
      userId: 'u', command: 'Go through the meeting I had yesterday', meetings: false,
      deps: { token: null, svc: svc2, complete: scripted([[]]) },
    });
    expect(listed).toBe(0);
    expect(r).toBe(null);
  });

  it('the command route turns them off for a company\'s people only', () => {
    expect(AI).toContain('const _meetingsHere = !req.company;');
    expect((AI.match(/meetings: _meetingsHere,/g) || []).length).toBe(2);
    expect(AI).toContain('(_meetingsHere && (isMeetingQuery || isActivityRecall))');
    expect(AI).toContain("(_leanContext || !_meetingsHere || !require('../agent/lookups').enabled()) ? Promise.resolve([])");
  });
});

describe('a request about meetings always looks', () => {
  it('lists meetings when the model picks no lookup for a meeting request', async () => {
    const events = [];
    const r = await runSteps({
      userId: 'u', command: 'Go through the meeting I had yesterday and make a PDF of it', today: '2026-09-29',
      onStep: (s) => events.push(s),
      deps: { token: null, svc, complete: scripted([[], [['readMeeting', { id: 'm1' }]], []]) },
    });
    expect(r.steps.map((s) => s.label)).toEqual(['Looking through your meetings', 'Reading Product sync']);
  });

  it('asks the tool model for room to answer and little thinking, and retries without on a 400', () => {
    const src = readFileSync(path.join(SERVER, 'agent/stepLoop.js'), 'utf8');
    expect(src).toMatch(/const TOOL_EXTRA = \{ max_tokens: 4096, reasoning: \{ effort: 'low', exclude: true \} \};/);
    expect(src).toMatch(/if \(e && e\.status === 400 && extra !== undefined\)/);
    expect(src).toMatch(/logger\.info\('steps', `no lookup chosen/);
  });

  it('takes the local date from the route, not from the prose clock', () => {
    const src = readFileSync(path.join(SERVER, 'agent/stepLoop.js'), 'utf8');
    expect(src).toMatch(/today: todayIn/);
    expect(AI).toMatch(/today: _userToday,/);
  });
});

describe('a lookup reads what it found', () => {
  const NOTE = '# Acme renewal\nUpdated: 2026-10-30\n\nRenewal is due March 1. Pricing: $40 a seat for the first 50 seats, $32 a seat after that.';
  const notesSvc = (found) => ({
    ...svc,
    listNotes: async () => ({ notes: found.map((id) => ({ id, title: id === 'n1' ? 'Acme renewal' : `Note ${id}`, snippet: 'Renewal is due March 1. Pricing: $40 a seat…' })) }),
    getNote: async (_u, id) => (id === 'n1' ? { id, document: NOTE } : { id, document: `# Note ${id}\nUpdated: x\n\nother` }),
  });
  const ask = (found, rounds, extra = {}) => runSteps({
    userId: 'u', command: 'summarize my notes on the Acme renewal', lookup: 'Acme renewal note',
    deps: { token: null, svc: notesSvc(found), complete: scripted(rounds) }, ...extra,
  });

  it('opens the note a search found when the loop stopped at the preview', async () => {
    const events = [];
    const r = await ask(['n1'], [[['searchNotes', { query: 'Acme renewal' }]], []], { onStep: (s) => events.push(s) });
    expect(r.toolsUsed).toEqual(['searchNotes', 'readNote']);
    expect(r.lines.join('\n')).toMatch(/\$32 a seat after that/);
    expect(r.steps.map((s) => s.label)).toEqual(['Searching your notes for “Acme renewal”', 'Reading “Acme renewal”']);
    expect(events.map((e) => `${e.id}:${e.state}`)).toEqual(['s1:run', 's1:done', 's2:run', 's2:done']);
  });

  it('the top hit of a short list; a long list is the answer itself', async () => {
    const few = await ask(['n1', 'n2', 'n3'], [[['searchNotes', { query: 'Acme' }]], []]);
    expect(few.toolsUsed).toEqual(['searchNotes', 'readNote']);
    expect(few.lines.join('\n')).toMatch(/Note \[note_id:n1\] "Acme renewal":/);
    const many = await ask(['n1', 'n2', 'n3', 'n4'], [[['searchNotes', { query: 'notes' }]], []]);
    expect(many.toolsUsed).toEqual(['searchNotes']);
  });

  it('reads nothing twice: a note the model opened is enough', async () => {
    const r = await ask(['n1'], [[['searchNotes', { query: 'Acme renewal' }]], [['readNote', { id: 'n1' }]], []]);
    expect(r.toolsUsed).toEqual(['searchNotes', 'readNote']);
    expect(r.steps).toHaveLength(2);
  });

  it('a meeting too: its summary in a search is not what was said', async () => {
    const r = await runSteps({
      userId: 'u', command: 'what did I promise Sam?', lookup: 'the product sync',
      deps: { token: null, svc, complete: scripted([[['searchMeetings', { query: 'product sync' }]], []]) },
    });
    expect(r.toolsUsed).toEqual(['searchMeetings', 'readMeeting']);
    expect(r.lines.join('\n')).toMatch(/send Sam the launch email/);
  });

  it('only for a lookup the answering model asked for: the old flow is as it was', async () => {
    const r = await runSteps({
      userId: 'u', command: 'summarize my notes on the Acme renewal',
      deps: { token: null, svc: notesSvc(['n1']), complete: scripted([[['searchNotes', { query: 'Acme renewal' }]], []]) },
    });
    expect(r.toolsUsed).toEqual(['searchNotes']);
  });
});

describe('write steps: what the answer made, in the same trail', () => {
  const ctx = { tz: 'America/New_York', today: '2026-09-29' };
  it('labels each from the created row or proposed action', () => {
    expect(L.writeStep('reminder', { title: 'Talk to Ayub', remind_at: '2026-09-29T21:00:00Z' }, ctx)).toEqual({ state: 'done', label: 'Set a reminder “Talk to Ayub”', result: 'today 5:00 PM' });
    expect(L.writeStep('file', { filename: 'Meeting Summary.pdf', size: 2210 }, ctx)).toEqual({ state: 'done', label: 'Made Meeting Summary.pdf', result: 'PDF · 2 KB' });
    expect(L.writeStep('email', { to: 'ayoub@gmail.com', attachment: 'Meeting Summary.pdf' }, ctx)).toEqual({ state: 'wait', label: 'Email to ayoub@gmail.com with the PDF', result: 'waiting for you' });
  });

  it('says tomorrow and a date in the user’s zone', () => {
    expect(L.whenLabel('2026-09-30T13:30:00Z', 'America/New_York', '2026-09-29')).toBe('tomorrow 9:30 AM');
    expect(L.whenLabel('2026-10-02T21:00:00Z', 'America/New_York', '2026-09-29')).toBe('Fri Oct 2 5:00 PM');
  });

  it('announces them as queued when the answer ends, then updates each live', () => {
    expect(AI).toMatch(/const _wsOn = !!\(_googleLive && Array\.isArray\(_googleLive\.steps\) && _googleLive\.steps\.length\);/);
    expect(AI).toMatch(/const _WS_ID = \{ reminder: 'w1', note: 'w2', file: 'w3', email: 'w4', event: 'w4' \};/);
    const plan = AI.slice(AI.indexOf('if (_wsOn) {'), AI.indexOf('if (_wsOn) {') + 1400);
    const order = ["'reminder'", "'note'", "'file'", "'email'"].map((k) => plan.indexOf(`_wsSend(${k}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(AI).toMatch(/_wsSend\('reminder', _SL\.writeStep\('reminder', rows\[0\], _wctx\)\)/);
    expect(AI).toMatch(/_wsSend\('file', _SL\.pendingStep\('file', spec, 'run'\)\)/);
    expect(AI).toMatch(/_wsSend\('file', _SL\.writeStep\('file', _made\.file, _wctx\)\)/);
    expect(AI).toMatch(/_wsSend\('email', _SL\.writeStep\('email', action, _wctx\)\)/);
    expect(AI).toMatch(/for \(const kind of Object\.keys\(_wsOpen\)\) _wsSend\(kind, \{ state: 'fail', label: _wsOpen\[kind\], result: 'not done' \}\);/);
  });

  it('creates the reminder before the file and the email, the order the trail reads', () => {
    const reminder = AI.indexOf('const reminderMatch = fullResponse.match(/\\[REMINDER\\]');
    const action = AI.indexOf("const _actionJsonText = require('../actionJson').extractActionJson(fullResponse);");
    const file = AI.indexOf("_wsSend('file', _SL.pendingStep('file', spec, 'run'))");
    expect(reminder).toBeGreaterThan(-1);
    expect(reminder).toBeLessThan(action);
    expect(action).toBeLessThan(file);
  });

  it('pending labels say what is about to happen', () => {
    expect(L.pendingStep('file', { type: 'pdf' })).toEqual({ state: 'queued', label: 'Making the PDF' });
    expect(L.pendingStep('email', { to: 'ayoub@gmail.com' }, 'run')).toEqual({ state: 'run', label: 'Drafting the email to ayoub@gmail.com' });
    expect(L.writeFailed('reminder')).toEqual({ state: 'fail', label: 'Setting a reminder', result: 'couldn’t set' });
  });
});

describe('the email the user asked for always gets its card', () => {
  it('asks once more for just the action when the reply left it out', () => {
    expect(AI).toMatch(/const _emailAsked = _EMAIL_ADDR_RE\.test\(command \|\| ''\) && \/\\b\(e-\?mail\|send\|mail\)\\b\/i\.test\(command \|\| ''\)/);
    expect(AI).toMatch(/if \(!_made\.action && _emailAsked\) \{/);
    expect(AI).toMatch(/label: 'email-action-retry'/);
    expect(AI).toMatch(/_mailAction\.spec = _fileForMail\.spec;/);
    expect(AI).toMatch(/_mailAction\._recipientUnverified = true;/);
  });

  it('keeps the connected-apps list when the slow context misses its deadline', () => {
    expect(AI).toMatch(/integResult = \{ connectedProviders: _cp\.list, lines: \[\], mcpServers: \[\], known: _cp\.known \};/);
  });

  it('tells the answer to put every block in this reply and keep the prose short', () => {
    expect(AI).toContain("require('../agent/liveData').liveDataBlock(_googleLive.lines)");
    const block = require_(path.join(SERVER, 'agent/liveData.js')).liveDataBlock(['Note [note_id:n1]: "A" | b']);
    expect(block).toMatch(/a \[REMINDER\] block, a \[FILE\] block and the ACTION_JSON line can all appear together/);
    expect(block).toMatch(/Never say you "will now" send or do something/);
    expect(block).toMatch(/Do not describe the actions at all: no "I've set a reminder…"/);
    expect(block).toContain('Note [note_id:n1]: "A" | b');
  });
});

describe('the command route', () => {
  it('runs steps only outside lean transforms and the web-search path', () => {
    expect(AI).toMatch(/if \(!_continuing && !_leanContext && !EXPLICIT_SEARCH_RE\.test\(command\) && \(_stepIntent \|\| _restrictedReadIntent\)\)/);
  });

  it('sends each step to the app, plus a status line for older builds', () => {
    expect(AI).toMatch(/_sse\(\{ type: 'step', step: st \}\);/);
    expect(AI).toMatch(/if \(st\.state === 'run'\) _sse\(\{ type: 'status', phase: 'search', label: `\$\{st\.label\}(…|\\u2026)`, step: true \}\);/);
  });

  it('meters every round', () => {
    const src = readFileSync(path.join(SERVER, 'agent/stepLoop.js'), 'utf8');
    expect(src).toMatch(/meterLLM\(userId, \{\s*\n\s*model: TL\._toolModel\(\), endpoint: meterLabel,/);
    expect(src).toMatch(/meterLabel = 'steps'/);
  });
});
