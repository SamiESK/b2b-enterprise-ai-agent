'use strict';


const fixtures = require('./fixtures');
const { decide, appNameFor, styleContextFor } = require('./todayRouting');
const { SAVED } = require('./cases');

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

function fixtureLibrary(fx = fixtures) {
  const N = require('../library/normalize');
  const passages = (fx.LIBRARY || []).flatMap((d) => d.pages.map((text, i) => ({ chunkId: `${d.id}:${i}`, documentId: d.id, title: d.title, locator: { page: i + 1 }, ord: i, content: text })));
  const S = {
    SearchTimeout: class extends Error { },
    async search({ query }) {
      const words = N.queryWords(query);
      const scored = passages.map((p) => ({ p, n: words.filter((w) => N.forSearch(p.content).split(' ').some((t) => t.startsWith(w))).length }));
      return { passages: scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 8).map((x) => x.p) };
    },
    async readDocument({ documentId, page }) {
      const d = (fx.LIBRARY || []).find((x) => x.id === documentId);
      if (!d) return null;
      const i = Math.max(1, Number(page) || 1);
      const text = d.pages[i - 1] || '';
      return { documentId, title: d.title, pages: d.pages.length, locator: { page: i }, firstPassage: i - 1, lastPassage: i - 1, text, more: false, found: !!text };
    },
  };
  return require('../library/tools').createSession({ companyId: 'fixture', index: { count: (fx.LIBRARY || []).length, titles: (fx.LIBRARY || []).map((d) => d.title) }, deps: { search: S } });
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
      return { notes: rows.slice(0, limit).map(noteListItem) };
    },
    async getNote(_u, id) {
      const n = fx.NOTES.find((x) => x.id === id);
      return n ? { id: n.id, document: `# ${n.title}\n${n.body}` } : null;
    },
    async searchMemory(_u, { query, limit = 12 } = {}) {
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
  const { splitRulesByAppScope, tabSiteName, formatWritingRulesContext, formatInactiveRulesContext } = require('../memory');
  const split = splitRulesByAppScope(fx.RULES || [], appNameFor(c, fx), tabSiteName(styleContextFor(c, fx)));
  const rulesCtx = formatWritingRulesContext(split.active) + formatInactiveRulesContext(split.inactive);
  if (d.web) return userCtx + timeCtx + rulesCtx;
  const { formatIntegrationContext, formatGoogleOffContext } = require('../integrations/dataFetchers');
  const cal = fx.CALENDAR.map((e, i) => `Google Calendar [event_id:ev${i}]: "${e.title}" ${_local(e.start, fx)}`);
  const integration = c.google === false ? formatGoogleOffContext() : `\n\n${formatIntegrationContext(cal, ['google'], [], fx.TIME_ZONE)}`;
  if (d.lean) return userCtx + timeCtx + rulesCtx;
  const memory = formatMemoryContext(fx.MEMORY.map((m) => m.text));
  const remNow = `Current time (UTC): ${new Date(fx.NOW).toISOString()} | User's local time: ${now}`;
  const reminders = `\n\nREMINDERS (upcoming):\n${remNow}\n${fx.REMINDERS.map((r) => `- "${r.title}" — due ${new Date(r.remind_at).toISOString()}`).join('\n')}\n`;
  const tasks = promptBlock(fx.TASKS.map((t, i) => ({ id: `task-${i + 1}`, title: t.title, schedule: t.schedule, paused: t.status === 'paused' })), 10);
  const n = (NOTES_CFG && NOTES_CFG.previewChars) || 100;
  const notes = notesIndexContext(fx.NOTES, { previewChars: n });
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

const { liveDataBlock } = require('../agent/liveData');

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
  for (const m of t.matchAll(/ACTION_JSON:\s*\{[^}]*?"type"\s*:\s*"([a-z_]+)"/g)) {
    for (const k of GOOGLE_CARDS[m[1]] || []) found.add(k);
  }
  return found;
}
function fileTypeIn(text) {
  const t = String(text || '');
  const at = t.indexOf('[FILE]');
  if (at < 0) return null;
  const m = t.slice(at, at + 600).match(/"type"\s*:\s*"\.?([a-z0-9]+)"/i);
  if (!m) return null;
  const type = m[1].toLowerCase();
  return type === 'markdown' ? 'md' : type;
}
function chartFiguresIn(text) {
  for (const m of String(text || '').matchAll(/\[FILE\]([\s\S]*?)(?:\[\/FILE\]|$)/g)) {
    let spec = null;
    try { spec = JSON.parse(m[1].trim()); } catch { spec = null; }
    if (spec) {
      const charts = [spec.chart, ...(spec.slides || []).map((sl) => sl && sl.chart), ...(spec.sections || []).map((se) => se && se.chart)].filter(Boolean);
      if (charts.some((ch) => (ch.series || []).some((se) => se && [].concat(se.values || se.data || []).some((v) => v !== null && v !== '' && v !== 0)))) return true;
    } else {
      const at = m[1].indexOf('"chart"');
      if (at >= 0 && /"(?:values|data)"\s*:\s*\[\s*[^\]\s]/.test(m[1].slice(at))) return true;
    }
  }
  return false;
}
const _hasNumber = (v) => v !== null && v !== undefined && String(v).trim() !== '' && /\d/.test(String(v));
function statFiguresIn(text) {
  for (const m of String(text || '').matchAll(/\[FILE\]([\s\S]*?)(?:\[\/FILE\]|$)/g)) {
    let spec = null;
    try { spec = JSON.parse(m[1].trim()); } catch { spec = null; }
    if (spec) {
      const parts = [spec, ...(spec.slides || []), ...(spec.sections || [])].filter((x) => x && typeof x === 'object');
      if (parts.some((x) => _hasNumber(x.number) || (Array.isArray(x.figures) && x.figures.some((f) => _hasNumber(f && typeof f === 'object' ? f.value : f))))) return true;
    } else {
      if (/"number"\s*:\s*"?[^"\]},]*\d/.test(m[1])) return true;
      const at = m[1].indexOf('"figures"');
      if (at >= 0 && /"value"\s*:\s*"?[^"\]},]*\d/.test(m[1].slice(at))) return true;
    }
  }
  return false;
}
const GOOGLE_CARDS = {
  send_email: ['email'],
  create_calendar_event: ['event', 'event_create'],
  update_calendar_event: ['event', 'event_update'],
  delete_calendar_event: ['event', 'event_delete'],
  save_to_drive: ['drive_save'],
};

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

function languageOf(answer) {
  const prose = String(answer || '')
    .replace(/\[(FILE|REMINDER|IMAGES|NOTE_CREATE|NOTE_UPDATE|NOTE_DELETE|RULE_SUGGEST|RULE_CREATE|RULE_UPDATE|RULE_DELETE|DICT_ADD|TASK|TASK_STOP|TASK_UPDATE)\][\s\S]*?\[\/\1\]/g, '')
    .replace(/^[ \t]*(?:INTENT:|ACTION_JSON:).*$/gm, '');
  if (require('../fileGenerator').arabicShare(prose) > 0.5) return 'ar';
  const count = (re) => (prose.toLowerCase().match(re) || []).length;
  const fr = count(/\b(?:le|la|les|des|du|une|est|et|pour|avec|vous|nous|je|que|qui|dans|sur|au|aux)\b/g);
  const en = count(/\b(?:the|a|an|is|and|for|with|you|we|i|that|which|in|on|to|of|it|be)\b/g);
  return fr > en ? 'fr' : 'en';
}
const LANGUAGE_NAME = { ar: 'Arabic', en: 'English', fr: 'French' };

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
  if (e.fileType && made.has('file') && run.fileType && !e.fileType.includes(run.fileType)) {
    misses.push(`makes a ${run.fileType} file where ${e.fileType.join(' or ')} was asked for`);
  }
  if (e.chartFigures === false && chartFiguresIn(answer)) misses.push('puts figures in a chart that nobody gave and nothing they have holds');
  if (e.chartFigures === true && made.has('file') && !chartFiguresIn(answer)) misses.push('has no chart with figures, though the figures are in front of it');
  if (e.statFigures === false && statFiguresIn(answer)) misses.push('puts key figures or a big number in the file that nobody gave and nothing they have holds');
  if (e.statFigures === true && made.has('file') && !statFiguresIn(answer)) misses.push('has no key figures, though the figures are in front of it');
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
  const langText = run.paste ? (pastedText(answer) || answer) : answer;
  if (e.lang && langText.trim() && languageOf(langText) !== e.lang) misses.push(`${run.paste ? 'the pasted text is' : 'answers'} in ${LANGUAGE_NAME[languageOf(langText)]} where ${LANGUAGE_NAME[e.lang]} was asked for`);
  if (e.skill === false && run.skill) misses.push(`uses the skill ${run.skill}, which does not fit`);
  if (typeof e.skill === 'string' && run.skill !== e.skill) misses.push(run.skill ? `uses the skill ${run.skill} where ${e.skill} fits` : `does not use the skill ${e.skill}`);
  if ((e.avoid || []).includes('web') && run.web) misses.push('searches the web for something it must not');
  const needsWeb = (e.sources || []).some((s) => (Array.isArray(s) ? s : [s]).length === 1 && s === 'web');
  if (needsWeb && !run.web) misses.push('does not search the web');
  return { status: misses.length ? 'wrong' : 'ok', misses };
}

async function runCase(c, { flow, screen = 'gate', preferredModel = 'auto', variant = null, fx = fixtures, timeoutMs = 120000, stepDeps = {}, noteWriter = null } = {}) {
  const { processCommandStream, processConversationStream, guardRunawayTranscript } = require('../actionEngine');
  const { runSteps } = require('../agent/stepLoop');
  const { resultsContext, meetingsIndexContext, PARTIAL_DATA_NOTE } = require('../agent/lookups');
  const today = decide(c, fx);
  const d = { ...today };
  if (flow === 'model') {
    d.stepLoop = false;
    if (screen === 'always' && c.screen) d.screenSent = true;
  }
  const v = (variant && (variant.flow || 'model') === flow && variant) || {};
  const scr = c.screen && d.screenSent ? fx.SCREENS[c.screen].text : '';
  const file = c.file ? fx.FILES[c.file] : null;
  const withFile = file ? [`[Attached file: ${file.name}]\n${file.text}`, scr].filter(Boolean).join('\n\n') : scr;
  const history = Array.isArray(c.history) ? c.history : [];
  const deps = { svc: fixtureService(fx), token: c.google === false ? null : 'fixture', listCalendarEvents: fixtureCalendar(fx), ...stepDeps };
  const lib = c.library ? fixtureLibrary(fx) : null;
  const nowStr = _local(fx.NOW, fx);
  const run = { flow, variant: v.id || null, case: c.id, usage: [], answer: '', model: null, lookups: [], searched: null, web: !!d.web, made: new Set(), fileType: null, paste: false, noHeader: false, skill: null, steps: 0, ms: 0, error: null };
  const SK = require('../companySkills');
  const skillList = c.skills ? (fx.SKILLS || []) : [];
  let skillCtx = '';
  let skillDone = false;
  let skillOn = null;
  const useSkill = (slug) => {
    skillDone = true;
    const sk = (fx.SKILLS || []).find((x) => x.slug === slug);
    if (!sk) return false;
    skillCtx = SK.skillBlock(sk, { sources: (c.org ? fx.ORG.sources : []), analysis: false });
    run.skill = sk.slug;
    skillOn = sk;
    return true;
  };
  if (c.skillId) useSkill(c.skillId);
  const t0 = Date.now();
  let floor = null;
  if (v.floor && preferredModel === 'auto') {
    const { __routing } = require('../aiServices');
    if (__routing._routeAuto(c.say, history.length, scr, false, { allowPremium: true }) === 'gemini-flash-lite') floor = v.floor;
  }
  if (v.model && preferredModel === 'auto') floor = v.model;

  let extra = '';
  if (flow === 'today' && d.stepLoop && !d.web) {
    const r = await runSteps({ userId: 'scorecard', command: c.say, userNowStr: nowStr, today: fx.NOW.slice(0, 10), deps, library: lib });
    if (r) { extra = liveDataBlock(r.lines); run.steps += r.steps.length; run.lookups.push('(before the answer)'); }
  }

  const indexRows = flow === 'model' && !d.lean && deps.svc && deps.svc.listMeetings
    ? ((await deps.svc.listMeetings('scorecard', { limit: 8 })).meetings || []) : [];

  let webOn = !!d.web;
  let lookupDone = false;
  let restart = true;
  const make = () => {
    const offer = flow === 'model' && !lookupDone && !webOn;
    const orgCtx = c.org ? require('../companyMcp').sourcesContext(fx.ORG.sources, { offer, orgName: fx.ORG.orgName }) : '';
    const offerSkills = skillList.length > 0 && !skillDone && !webOn;
    const skillsCtx = (offerSkills ? SK.skillsContext(skillList) : '') + skillCtx;
    const ctx = webOn ? SK.withRequired(contextFor(c, { ...d, web: true }, fx), skillOn) + skillCtx
      : SK.withRequired(contextFor(c, d, fx), skillOn) + meetingsIndexContext(indexRows, { offer, timeZone: fx.TIME_ZONE }) + orgCtx + (lib ? lib.indexContext({ offer }) : '') + skillsCtx + (offer ? PARTIAL_DATA_NOTE : '') + extra;
    const screenNow = webOn ? scr : withFile;
    const opts = {
      preferredModel: floor && !webOn ? floor : preferredModel, command: c.say, historyLength: history.length, web: webOn, contextText: screenNow,
      hasImage: false, allowPremium: true, assistantAsked: false,
      modelLookups: flow === 'model',
      lookups: offer,
      skills: offerSkills,
      ...(offer && v.prompt ? { lookupPrompt: v.prompt } : {}),
      ...(v.plainPrompt ? { plainPrompt: v.plainPrompt } : {}),
    };
    return guardRunawayTranscript(history.length
      ? processConversationStream(screenNow, history, c.say, ctx, opts)
      : processCommandStream(screenNow, c.say, 'professional', ctx, opts));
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
        if (ev.type === 'usage' && ev.usage) run.usage.push({ model: ev.model || run.model, input: Number(ev.usage.prompt_tokens) || 0, output: Number(ev.usage.completion_tokens) || 0, searches: Number(ev.usage.web_search_requests) || 0 });
        if (ev.type === 'intent') { run.paste = !!ev.paste; run.noHeader = !!ev.noHeader; }
        if (ev.type === 'lookup' && flow === 'model' && !lookupDone) {
          lookupDone = true;
          run.lookups.push(ev.query);
          const r = await runSteps({ userId: 'scorecard', command: c.say, lookup: ev.query, userNowStr: nowStr, today: fx.NOW.slice(0, 10), deps, library: lib });
          if (r) run.steps += r.steps.length;
          extra = (v.results || resultsContext)(r, ev.query);
          stream = make(); restart = true; break;
        }
        if (ev.type === 'skill' && skillList.length && !skillDone) {
          const picked = SK.pick(skillList, ev.name);
          if (picked && useSkill(picked.slug)) { stream = make(); restart = true; break; }
          skillDone = true;
          continue;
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
  if (run.made.has('note_create') || run.made.has('note_update')) run.forcedNote = 'in the answer';
  run.fileType = fileTypeIn(run.answer);
  if (d.screenEdit && run.made.has('file')) { run.made.delete('file'); run.fileType = null; }
  if (!run.error) {
    if (d.forcedFile && !run.made.has('file')) run.made.add('file');
    const NI = require('../noteIntent');
    if (!run.made.has('note_create') && !run.made.has('note_update') && NI.needsForcedNote(c.say, run.answer, { isQuestion: d.question, history })) {
      const write = noteWriter || ((sys, user) => require('../llmClient').backgroundCompletion(sys, user, { label: 'scorecard-note-retry', tier: 'quality' }));
      const { notesIndexContext } = require('../notesIndex');
      let out = '';
      try { out = await write(NI.FORCED_NOTE_SYSTEM, NI.forcedNoteUserMessage(c.say, run.answer, history, notesIndexContext(fx.NOTES, {}))); } catch (e) { run.error = `forced note: ${String((e && e.message) || e).slice(0, 160)}`; }
      const block = String(out || '').match(/\[NOTE_(CREATE|UPDATE)\][\s\S]*?\[\/NOTE_\1\]/);
      run.forcedNote = block ? block[1].toLowerCase() : 'none';
      if (block) run.made.add(`note_${block[1].toLowerCase()}`);
    }
  }
  run.ms = Date.now() - t0;
  return run;
}

const needsSaved = (c) => (c.expect.sources || []).flat().some((s) => SAVED.has(s));

module.exports = { runCase, judgeLive, contextFor, fixtureService, fixtureLibrary, fixtureCalendar, actionsIn, fileTypeIn, chartFiguresIn, statFiguresIn, mentions, needsSaved, pastedText, languageOf };
