'use strict';

/**
 * scorecard/score.js — judge where a request was sent against what it means
 * (ADR 0038).
 *
 * judgeToday(case, decision) reads todayRouting.decide()'s output:
 *
 *   wrong   the model cannot get what the request needs (the screen is not
 *           sent, saved data is left out, a needed lookup never runs), or it
 *           is sent where the case says it must not go, or something nobody
 *           asked for is made (a forced file or note).
 *   pushed  the model has what it needs, but is pointed elsewhere first:
 *           a lookup in saved data runs and the model is told to "answer the
 *           user's request from this data", or the request goes to a web search
 *           it did not need. The answer can still come out right; it often
 *           does not.
 *   ok      neither.
 *
 * Model choice is a note, never a verdict: a request about a restaurant's
 * server routed to the code model is answered, just by the wrong model.
 *
 * This judges ROUTING, not answers: whether the answer was right is what the
 * live run with a key measures.
 */

const { SAVED } = require('./cases');

const flat = (sources) => (sources || []).flatMap((s) => (Array.isArray(s) ? s : [s]));

const SOURCE_NAME = {
  screen: 'the screen', notes: 'your saved notes', meetings: 'your recorded meetings', memory: 'what QuickMind remembers',
  calendar: 'your calendar', tasks: 'your scheduled tasks', reminders: 'your reminders', rules: 'your rules', web: 'the web',
  conversation: 'the answer just given', none: 'nothing',
};

function _whyUnreachable(source, d) {
  if (source === 'screen') {
    if (!d.screenSent) return `the screen is not sent (${d.screenWhy})`;
    return 'it goes to a web search, which leaves the screen out';
  }
  if (d.lean) return `the reply shortcut answers from the screen only and leaves out ${SOURCE_NAME[source]}`;
  if (d.web) return `it goes to a web search, which leaves out ${SOURCE_NAME[source]}`;
  if (source === 'notes') return 'no lookup runs, and the notes list shows only the first 100 characters of each note';
  if (source === 'meetings') return 'no lookup runs, so the meeting is never read';
  if (source === 'calendar') return 'no calendar lookup runs';
  return `${SOURCE_NAME[source]} is not reachable`;
}

function judgeToday(c, d) {
  const e = c.expect || {};
  const wrong = [];
  const pushed = [];
  const notes = [];

  for (const req of e.sources || []) {
    const any = Array.isArray(req) ? req : [req];
    // Of several that would do, only the ones holding the case's facts count.
    const homes = d.holds ? any.filter((s) => d.holds[s]) : [];
    const need = homes.length ? homes : any;
    if (need.some((s) => d.reach[s])) continue;
    const reasons = [...new Set(need.map((s) => _whyUnreachable(s, d)))];
    wrong.push(`needs ${need.map((s) => SOURCE_NAME[s]).join(' or ')}, but ${reasons.join('; ')}`);
  }
  // A rule only one app is for is in force only when the app's name names it.
  for (const id of e.rules || []) {
    if ((d.rulesInForce || []).includes(id)) continue;
    const name = (d.ruleNames && d.ruleNames[id]) || id;
    wrong.push(`needs their rule "${name}", but it is not in force: rules are matched to the app's name the desktop sends ("${d.appName || 'none'}"), and the tab is not part of it`);
  }
  if ((e.avoid || []).includes('web') && d.web) {
    wrong.push(`it goes to a web search (${d.webWhy}), which drops what it needs`);
  }
  if ((e.forbid || []).includes('file') && d.forcedFile) {
    wrong.push('a file nobody asked for is made (a file word plus an action word in the request)');
  }
  // The route drops the reply's [FILE] when it reads the request as a change
  // to what is on screen, and forces none (routes/ai.js _screenEdit): a file
  // they asked for is then never made, whatever the AI writes.
  const needsFile = (e.actions || []).some((req) => { const any = Array.isArray(req) ? req : [req]; return any.length === 1 && any[0] === 'file'; });
  if (needsFile && d.screenEdit) {
    wrong.push('the file they asked for is never made: the request reads as a change to what is on screen, so the reply\'s file is dropped');
  }
  if ((e.forbid || []).some((a) => a === 'note_create' || a === 'note_update') && d.forcedNote) {
    wrong.push('a QuickMind note nobody asked for is saved if the AI does not make one');
  }

  const all = flat(e.sources);
  const needsSaved = all.some((s) => SAVED.has(s));
  if (!wrong.length) {
    if (d.stepLoop && !needsSaved) {
      pushed.push('a lookup in your saved data runs first, and the AI is told to answer from what it finds');
    }
    if (d.web && !all.includes('web') && !(e.avoid || []).includes('web')) {
      pushed.push(`it goes to a web search it does not need (${d.webWhy})`);
    }
  }
  if (e.code === false && d.model === 'gpt-4o') notes.push('a word sends it to the code model');
  if (d.stepLoop && !needsSaved) notes.push('an extra lookup round before the answer (0.5 to 1.5 s)');

  return { status: wrong.length ? 'wrong' : (pushed.length ? 'pushed' : 'ok'), wrong, pushed, notes };
}

/** Totals over judged cases: { total, ok, pushed, wrong, byArea: { area: {…} } } */
function tally(results) {
  const t = { total: 0, ok: 0, pushed: 0, wrong: 0, byArea: {} };
  for (const r of results) {
    t.total++; t[r.verdict.status]++;
    const a = (t.byArea[r.case.area] = t.byArea[r.case.area] || { total: 0, ok: 0, pushed: 0, wrong: 0 });
    a.total++; a[r.verdict.status]++;
  }
  return t;
}

module.exports = { judgeToday, tally, SOURCE_NAME };
