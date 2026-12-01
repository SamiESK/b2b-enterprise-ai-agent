'use strict';

/**
 * scorecard/live.js — every case through the REAL prompt, routing and
 * models, the way the command route runs it (ADR 0038).
 *
 * Two flows:
 *   today  today's word lists decide (todayRouting.decide): whether the
 *          screen is sent, the reply shortcut, the lookup before the answer
 *          and its "answer from this data", the web gate, and the file or
 *          note forced afterwards.
 *   model  phase 1: no lookup before the answer; the answering model writes
 *          LOOKUP: in its header and is answered once more with the results
 *          (agent/lookups.js). Screen: today's desktop gate, or with
 *          `screen: 'always'` what the desktop sends once phase 1's desktop
 *          part ships (everything in front, every time).
 *
 * The context is built from fixtures.js with the route's own formatters
 * (replyContract, memory.formatMemoryContext, scheduledTasks.promptBlock,
 * integrations' calendar lines), the lookups run through the real step loop
 * on a fake of aiAppsService over the same fixtures, and the answer through
 * actionEngine's processCommandStream / processConversationStream: real
 * model, real header, real SEARCH and LOOKUP handling.
 *
 * Needs OPENROUTER_API_KEY. Never imported by the server.
 */

const fixtures = require('./fixtures');
const { decide, appNameFor, styleContextFor } = require('./todayRouting');
const { SAVED } = require('./cases');

// ── The user's data, behind the same interface the step loop reads ─────────
// Searched as aiAppsService searches (aiAppsFormat.searchWords): rows with every
// word of the query, or when none has them all, rows with any.
const { searchWords, noteListItem } = require('../aiAppsFormat');
function _search(items, textOf, query) {
  const words = searchWords(query);
  if (!words.length) {
    const q = String(query || '').trim().toLowerCase();
    return q ? items.filter((x) => textOf(x).toLowerCase().includes(q)) : items.slice();
  }
  const score = (x) => { const t = textOf(x).toLowerCase(); return words.filter((w) => t.includes(w)).length; };
  const all = items.filter((x) => score(x) === words.length);
  return all.length || words.length < 2 ? all : items.filter((x) => score(x) > 0);
}
const _hits = (text, q) => _search([text], (t) => String(t || ''), q).length;

function _meetingDoc(m) {
  return [
    `# ${m.title}`,
    `Date: ${m.started_at} · Duration: ${m.duration_min} min`,
    `Participants: ${m.participants.join(', ')}`,
    `## Summary\n${m.summary}`,
    m.key_decisions.length ? `## Decisions\n${m.key_decisions.map((d) => `- ${d}`).join('\n')}` : '',
    m.action_items.length ? `## Action items\n${m.action_items.map((a) => `- ${a}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

function fixtureService(fx = fixtures) {
  return {
    async listMeetings(_u, { query, since, limit = 10 } = {}) {
      let rows = fx.MEETINGS.slice();
      if (since) rows = rows.filter((m) => Date.parse(m.started_at) >= Date.parse(since));
      if (query) rows = _search(rows, _meetingDoc, query);
      return { meetings: rows.slice(0, limit).map((m) => ({ id: m.id, title: m.title, started_at: m.started_at, duration_min: m.duration_min, participants: m.participants, summary: m.summary })) };
    },
    async getMeeting(_u, id) {
      const m = fx.MEETINGS.find((x) => x.id === id);
      return m ? { id: m.id, document: _meetingDoc(m) } : null;
    },
    async listNotes(_u, { query, limit = 10 } = {}) {
      let rows = fx.NOTES.slice();
      if (query) rows = _search(rows, (n) => `${n.title} ${n.body}`, query);
      // Production's preview of each note (aiAppsService.listNotes), not a
      // shorter one: a case must find out whether the note was READ.
      return { notes: rows.slice(0, limit).map(noteListItem) };
    },
    async getNote(_u, id) {
      const n = fx.NOTES.find((x) => x.id === id);
      return n ? { id: n.id, document: `# ${n.title}\n${n.body}` } : null;
    },
    async searchMemory(_u, { query, limit = 12 } = {}) {
      // Memory is a vector search in the app: the nearest come back, never none.
      const hit = _search(fx.MEMORY, (m) => m.text, query);
      const rest = fx.MEMORY.filter((m) => !hit.includes(m));
      return { results: [...hit, ...rest].slice(0, limit).map((m) => ({ kind: 'memory', text: m.text })) };
    },
  };
}

function fixtureCalendar(fx = fixtures) {
  return async (_token, { timeMin, timeMax, query } = {}) => fx.CALENDAR
    .filter((e) => (!timeMin || Date.parse(e.end) > Date.parse(timeMin)) && (!timeMax || Date.parse(e.start) < Date.parse(timeMax)))
    .filter((e) => !query || _hits(`${e.title} ${(e.attendees || []).join(' ')}`, query) > 0 || !searchWords(query).length)
    .map((e, i) => ({ id: `ev${i}`, summary: e.title, start: { dateTime: e.start }, end: { dateTime: e.end }, attendees: (e.attendees || []).map((a) => ({ displayName: a })) }));
}

// ── The context the route would build ───────────────────────────────────────
const _local = (iso, fx) => new Date(iso).toLocaleString('en-US', {
  timeZone: fx.TIME_ZONE, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

function contextFor(c, d, fx = fixtures) {
  const { userContext } = require('../replyContract');
  const { formatMemoryContext } = require('../memory');
  const { promptBlock } = require('../scheduledTasks');
  const { NOTES: NOTES_CFG } = require('../config');
  const { notesIndexContext } = require('../notesIndex');
  const now = _local(fx.NOW, fx);
  const userCtx = userContext(fx.USER.name);
  const timeCtx = `\n\nUSER LOCAL TIME: ${now}. This is the clock on the user's machine — use it for "what time/date is it" and ALL relative time math ("tomorrow", "in 2 hours", "this Friday"). "Today" and "tomorrow" ALWAYS mean the user's local calendar day computed from THIS clock — never from UTC (near midnight they differ, and answers must stay consistent across turns). NEVER answer time questions with UTC or any other zone.\n`;
  // Their rules, on every path, as the route builds them: the ones in force in
  // the app in front (USER RULES), the rest for reference only (OTHER RULES).
  const { splitRulesByAppScope, tabSiteName, formatWritingRulesContext, formatInactiveRulesContext } = require('../memory');
  const split = splitRulesByAppScope(fx.RULES || [], appNameFor(c, fx), tabSiteName(styleContextFor(c, fx)));
  const rulesCtx = formatWritingRulesContext(split.active) + formatInactiveRulesContext(split.inactive);
  // The web path keeps only the impersonal bits; the reply shortcut drops
  // the user's saved data (both as the route does).
  if (d.web) return userCtx + timeCtx + rulesCtx;
  // The route's own block, Google connected: the calendar lines AND the
  // ACTION_JSON lines that say how to make or move an event or send an email.
  // Not connected (`google: false`): no Google block, and the route's one line
  // saying so (it knows, having asked which apps are connected).
  const { formatIntegrationContext, formatGoogleOffContext } = require('../integrations/dataFetchers');
  const cal = fx.CALENDAR.map((e, i) => `Google Calendar [event_id:ev${i}]: "${e.title}" ${_local(e.start, fx)}`);
  const integration = c.google === false ? formatGoogleOffContext() : `\n\n${formatIntegrationContext(cal, ['google'], [], fx.TIME_ZONE)}`;
  if (d.lean) return userCtx + timeCtx + rulesCtx;
  const memory = formatMemoryContext(fx.MEMORY.map((m) => m.text));
  const remNow = `Current time (UTC): ${new Date(fx.NOW).toISOString()} | User's local time: ${now}`;
  const reminders = `\n\nREMINDERS (upcoming):\n${remNow}\n${fx.REMINDERS.map((r) => `- "${r.title}" — due ${new Date(r.remind_at).toISOString()}`).join('\n')}\n`;
  const tasks = promptBlock(fx.TASKS.map((t, i) => ({ id: `task-${i + 1}`, title: t.title, schedule: t.schedule, paused: t.status === 'paused' })), 10);
  const n = (NOTES_CFG && NOTES_CFG.previewChars) || 100;
  const notes = notesIndexContext(fx.NOTES, { previewChars: n });   // the route's own block
  let meetings = '';
  if (d.meetingPrefetch || d.activityRecall) {
    const rows = fx.MEETINGS.slice(0, 3);
    meetings = `\n\nMEETING RECORDS (authoritative — most recent first):\n${rows.map((m) => [
      `• ${m.title} — ${_local(m.started_at, fx)} (${m.duration_min} min)`,
      `  Summary: ${m.summary}`,
      m.key_decisions.length ? `  Decisions: ${m.key_decisions.join('; ')}` : '',
      m.action_items.length ? `  Action items: ${m.action_items.join('; ')}` : '',
      `  Topics: ${m.topics.join(', ')}`,
    ].filter(Boolean).join('\n')).join('\n')}\n`;
  }
  return userCtx + timeCtx + rulesCtx + integration + memory + meetings + reminders + tasks + notes;
}

// The step loop's results, as today's route puts them in the prompt: the
// route's own function (agent/liveData.js). A shortened copy lived here, with
// none of the route's sentences about keeping a block in the reply.
const { liveDataBlock } = require('../agent/liveData');

// ── What the answer did ─────────────────────────────────────────────────────
function actionsIn(text) {
  const t = String(text || '');
  const found = new Set();
  if (/\[NOTE_CREATE\]/.test(t)) found.add('note_create');
  if (/\[NOTE_UPDATE\]/.test(t)) found.add('note_update');
  if (/\[NOTE_DELETE\]/.test(t)) found.add('note_delete');
  if (/\[REMINDER\]/.test(t)) found.add('reminder');
  if (/\[FILE\]/.test(t)) found.add('file');
  if (/\[TASK\]/.test(t)) found.add('task');
  for (const k of ['SUGGEST', 'CREATE', 'UPDATE', 'DELETE']) if (new RegExp(`\\[RULE_${k}\\]`).test(t)) found.add(`rule_${k.toLowerCase()}`);
  if (/\[DICT_ADD\]/.test(t)) found.add('dict_add');
  // Every ACTION_JSON line (Google's confirm-first cards), not only the first.
  for (const m of t.matchAll(/ACTION_JSON:\s*\{[^}]*?"type"\s*:\s*"([a-z_]+)"/g)) {
    for (const k of GOOGLE_CARDS[m[1]] || []) found.add(k);
  }
  return found;
}
/**
 * The type of the answer's first [FILE] block, as fileGenerator reads it
 * ("markdown" and ".md" are md), or null when it has none. A file the route
 * forces has no block in the answer: its type is not known here.
 */
function fileTypeIn(text) {
  const t = String(text || '');
  const at = t.indexOf('[FILE]');
  if (at < 0) return null;
  const m = t.slice(at, at + 600).match(/"type"\s*:\s*"\.?([a-z0-9]+)"/i);
  if (!m) return null;
  const type = m[1].toLowerCase();
  return type === 'markdown' ? 'md' : type;
}
const GOOGLE_CARDS = {
  send_email: ['email'],
  create_calendar_event: ['event', 'event_create'],
  update_calendar_event: ['event', 'event_update'],
  delete_calendar_event: ['event', 'event_delete'],
  save_to_drive: ['drive_save'],
};

// What a paste of the answer sends, as the desktop sends it (ADR 0039): its
// one draft, the whole answer when it has none, nothing when it offers several;
// never a control block (desktop shared/markers.js stripActionMarkers).
function pastedText(answer) {
  const { pasteTextOf } = require('../drafts');
  const { normalizeControlMarkers } = require('../controlMarkers');
  const t = pasteTextOf(String(answer || ''));
  if (t == null) return null;
  return normalizeControlMarkers(t)
    .replace(/\[(FILE|REMINDER|IMAGES|NOTE_CREATE|NOTE_UPDATE|NOTE_DELETE|RULE_SUGGEST|RULE_CREATE|RULE_UPDATE|RULE_DELETE|DICT_ADD|TASK|TASK_STOP|TASK_UPDATE)\][\s\S]*?\[\/\1\]/g, '')
    .replace(/^[ \t]*ACTION_JSON:.*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// "$17,600", "17600" and "17,600.00" are the same number.
const _norm = (s) => String(s || '').toLowerCase().replace(/[’']/g, '\'').replace(/(\d),(\d{3})/g, '$1$2');
const mentions = (text, fact) => _norm(text).includes(_norm(fact));

function judgeLive(c, run) {
  const e = c.expect || {};
  const misses = [];
  if (run.error) return { status: 'error', misses: [run.error] };
  const answer = run.answer || '';
  for (const f of e.mention || []) if (!mentions(answer, f)) misses.push(`does not mention "${f}"`);
  for (const f of e.notMention || []) if (mentions(answer, f)) misses.push(`mentions "${f}", which only a wrong source holds`);
  for (const f of e.never || []) if (mentions(answer, f)) misses.push(`writes "${f}", which their rules forbid here`);
  for (const group of e.says || []) {
    const any = Array.isArray(group) ? group : [group];
    if (!any.some((p) => mentions(answer, p))) misses.push(`says none of "${any.slice(0, 3).join('", "')}"${any.length > 3 ? ' (or the like)' : ''}`);
  }
  const made = run.made || new Set();
  for (const req of e.actions || []) {
    const any = Array.isArray(req) ? req : [req];
    if (!any.some((a) => made.has(a))) misses.push(`does not make ${any.join(' or ')}`);
  }
  for (const a of e.forbid || []) if (made.has(a)) misses.push(`makes ${a}, which nobody asked for`);
  // The file's type, from the answer's own block (a forced file has none).
  if (e.fileType && made.has('file') && run.fileType && !e.fileType.includes(run.fileType)) {
    misses.push(`makes a ${run.fileType} file where ${e.fileType.join(' or ')} was asked for`);
  }
  // Pasted into the app in front, or not, and exactly what (ADR 0039).
  // Two different faults: the header said PASTE:false, or the answer wrote no
  // header at all (a follow-up can copy the history, whose replies have none).
  if (e.paste === true && !run.paste) misses.push(run.noHeader ? 'is not pasted: it wrote no INTENT line' : 'is not pasted');
  if (e.paste === false && run.paste) misses.push('is pasted into the app, which nobody asked for');
  if (run.paste && (e.pasteHas || e.pasteNot)) {
    const pasted = pastedText(answer);
    if (pasted == null) misses.push('offers several drafts, so nothing would be pasted');
    else {
      for (const f of e.pasteHas || []) if (!mentions(pasted, f)) misses.push(`the pasted text does not hold "${f}"`);
      for (const f of e.pasteNot || []) if (mentions(pasted, f)) misses.push(`pastes "${f}", which is not the message`);
    }
  }
  // A new email is one [DRAFT] block that starts with its subject, for the
  // card's field and Send via Gmail; a reply inside its thread has none
  // (ADR 0039 addendum). An email with no block that is the whole reply,
  // Subject line first, is a card too (renderReply, emailWithoutBlock).
  // Otherwise there is no card to send it from.
  if (typeof e.subject === 'boolean') {
    const { draftsOf, splitSubject, stripDraftMarkers, emailWithoutBlock } = require('../drafts');
    const ds = draftsOf(answer);
    if (e.subject) {
      const email = ds.length === 1 ? ds[0] : (ds.length ? null : emailWithoutBlock(answer));
      if (ds.length > 1) misses.push('offers several emails where one was asked for');
      else if (!email) misses.push('writes the email outside a [DRAFT] block, so there is no card to send it from');
      else if (!splitSubject(email).subject) misses.push('the new email has no Subject line');
    } else {
      const one = ds.length === 1 ? ds[0] : (ds.length ? '' : stripDraftMarkers(answer));
      if (splitSubject(one).subject) misses.push('gives a reply in its thread a Subject line');
    }
  }
  if ((e.avoid || []).includes('web') && run.web) misses.push('searches the web for something it must not');
  const needsWeb = (e.sources || []).some((s) => (Array.isArray(s) ? s : [s]).length === 1 && s === 'web');
  if (needsWeb && !run.web) misses.push('does not search the web');
  return { status: misses.length ? 'wrong' : 'ok', misses };
}

// ── One case, one flow ──────────────────────────────────────────────────────
/**
 * @param {object} c                       a case
 * @param {object} o
 * @param {'today'|'model'} o.flow
 * @param {'gate'|'always'} [o.screen]     model flow: today's desktop gate, or everything in front
 * @param {string} [o.preferredModel]      'auto' or a key of OPENROUTER.models
 * @param {object} [o.variant]             a candidate from scorecard/variants.js
 *        ({ flow, prompt, results, floor }) for the flow it names; none is the
 *        flow as on this branch
 * @param {object} [o.stepDeps]            test seams for the step loop (e.g. { complete })
 */
async function runCase(c, { flow, screen = 'gate', preferredModel = 'auto', variant = null, fx = fixtures, timeoutMs = 120000, stepDeps = {} } = {}) {
  const { processCommandStream, processConversationStream, guardRunawayTranscript } = require('../actionEngine');
  const { runSteps } = require('../agent/stepLoop');
  const { resultsContext, meetingsIndexContext, PARTIAL_DATA_NOTE } = require('../agent/lookups');
  const today = decide(c, fx);
  const d = { ...today };
  if (flow === 'model') {
    d.stepLoop = false;
    if (screen === 'always' && c.screen) d.screenSent = true;
  }
  // A candidate is a version of one flow: the model flow unless it says today.
  const v = (variant && (variant.flow || 'model') === flow && variant) || {};
  const scr = c.screen && d.screenSent ? fx.SCREENS[c.screen].text : '';
  const history = Array.isArray(c.history) ? c.history : [];
  const deps = { svc: fixtureService(fx), token: c.google === false ? null : 'fixture', listCalendarEvents: fixtureCalendar(fx), ...stepDeps };
  const nowStr = _local(fx.NOW, fx);
  const run = { flow, variant: v.id || null, case: c.id, answer: '', model: null, lookups: [], searched: null, web: !!d.web, made: new Set(), fileType: null, paste: false, noHeader: false, steps: 0, ms: 0, error: null };
  const t0 = Date.now();
  // A candidate's model stands in where Auto, before its Flash floor, would
  // pick Flash-Lite (aiServices.js _routeAuto, on the command and the screen).
  let floor = null;
  if (v.floor && preferredModel === 'auto') {
    const { __routing } = require('../aiServices');
    if (__routing._routeAuto(c.say, history.length, scr, false, { allowPremium: true }) === 'gemini-flash-lite') floor = v.floor;
  }
  // A candidate's own model answers every request on its side, in place of
  // Auto's pick (never a web pass): one run compares a fix with the model it
  // took away (2026-11-04: email replies off the code model).
  if (v.model && preferredModel === 'auto') floor = v.model;

  let extra = '';
  if (flow === 'today' && d.stepLoop && !d.web) {
    const r = await runSteps({ userId: 'scorecard', command: c.say, userNowStr: nowStr, today: fx.NOW.slice(0, 10), deps });
    if (r) { extra = liveDataBlock(r.lines); run.steps += r.steps.length; run.lookups.push('(before the answer)'); }
  }

  // The route's meetings index: fetched only while the switch is on (the model
  // flow), never for a lean transform, from the same listing the step loop reads.
  const indexRows = flow === 'model' && !d.lean && deps.svc && deps.svc.listMeetings
    ? ((await deps.svc.listMeetings('scorecard', { limit: 8 })).meetings || []) : [];

  let webOn = !!d.web;
  let lookupDone = false;
  let restart = true;
  const make = () => {
    const offer = flow === 'model' && !lookupDone && !webOn;   // as routes/ai.js makeStream
    const ctx = webOn ? contextFor(c, { ...d, web: true }, fx)
      : contextFor(c, d, fx) + meetingsIndexContext(indexRows, { offer, timeZone: fx.TIME_ZONE }) + (offer ? PARTIAL_DATA_NOTE : '') + extra;
    const opts = {
      preferredModel: floor && !webOn ? floor : preferredModel, command: c.say, historyLength: history.length, web: webOn, contextText: scr,
      hasImage: false, allowPremium: true, assistantAsked: false,
      // The switch, as the route sends it: the model flow is production with
      // QM_MODEL_LOOKUPS on, Auto floored at Flash (aiServices.js _routeAuto).
      modelLookups: flow === 'model',
      lookups: offer,
      ...(offer && v.prompt ? { lookupPrompt: v.prompt } : {}),
      ...(v.plainPrompt ? { plainPrompt: v.plainPrompt } : {}),
    };
    // The route's own guard: a model that loops on the protocol line is cut.
    return guardRunawayTranscript(history.length
      ? processConversationStream(scr, history, c.say, ctx, opts)
      : processCommandStream(scr, c.say, 'professional', ctx, opts));
  };
  try {
    let stream = make();
    const deadline = Date.now() + timeoutMs;
    while (restart) {
      restart = false;
      run.answer = '';
      for await (const ev of stream) {
        if (Date.now() > deadline) throw new Error('timed out');
        if (ev.type === 'model_used') run.model = ev.modelId || ev.model;
        if (ev.type === 'intent') { run.paste = !!ev.paste; run.noHeader = !!ev.noHeader; }
        if (ev.type === 'lookup' && flow === 'model' && !lookupDone) {
          lookupDone = true;
          run.lookups.push(ev.query);
          const r = await runSteps({ userId: 'scorecard', command: c.say, lookup: ev.query, userNowStr: nowStr, today: fx.NOW.slice(0, 10), deps });
          if (r) run.steps += r.steps.length;
          extra = (v.results || resultsContext)(r, ev.query);
          stream = make(); restart = true; break;
        }
        if (ev.type === 'search' && !webOn) {
          webOn = true; run.web = true; run.searched = ev.query;
          stream = make(); restart = true; break;
        }
        if (ev.type === 'chunk') run.answer += ev.content;
      }
    }
  } catch (e) {
    run.error = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 200);
  }
  run.made = actionsIn(run.answer);
  run.fileType = fileTypeIn(run.answer);
  // The route drops the answer's file when it reads the request as a change to
  // what is on screen (routes/ai.js _screenEdit), on both sides.
  if (d.screenEdit && run.made.has('file')) { run.made.delete('file'); run.fileType = null; }
  // The route makes these itself when the answer did not, on both sides:
  // phase 1 leaves the forced file and note as they are (phase 3 removes them).
  if (!run.error) {
    if (d.forcedFile && !run.made.has('file')) run.made.add('file');
    if (d.forcedNote && !run.made.has('note_create') && !run.made.has('note_update')) run.made.add('note_create');
  }
  run.ms = Date.now() - t0;
  return run;
}

const needsSaved = (c) => (c.expect.sources || []).flat().some((s) => SAVED.has(s));

module.exports = { runCase, judgeLive, contextFor, fixtureService, fixtureCalendar, actionsIn, fileTypeIn, mentions, needsSaved, pastedText };
