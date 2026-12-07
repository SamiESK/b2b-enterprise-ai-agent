'use strict';


const path = require('path');
const screenRef = require(path.join(__dirname, '..', '..', 'desktop', 'lib', 'screenRef.js'));
const { asksAboutOwnData } = require('../ownDataIntent');
const noteIntent = require('../noteIntent');
const { isQuestion } = require('../questionIntent');
const { withoutClockPhrases } = require('../clockIntent');
const { editsWhatsOnScreen, asksForDeck } = require('../screenEditIntent');
const { planTaskLimit, looksLikeStandingTask } = require('../scheduledTaskRules');
const { searchFirst, carriesOwnNumbers } = require('../webGate');
const { PLANS, NOTES: NOTES_CFG } = require('../config');
const fixtures = require('./fixtures');

const AI_JS = {
  RECALL_RE: /\b(remind|remember|recall|again|what was|how much|total|summary|told me|said|previously|last time|earlier|before)\b/i,
  CAL_WRITE_RE: /\b(create|add|schedule|set\s*up|book|make|put|move|reschedule|update|change|cancel|delete|remove|invite|rsvp)\b[^.?!]{0,50}\b(events?|meetings?|appointments?|invites?|calls?)\b/i,
  CAL_READ_RE: /\b(what(?:'?s| is| do| does| are)?|when|where|how many|do i have|have i got|am i|are we|any|list|show|check|tell me|look at|pull up)\b[^.?!]{0,60}\b(calendar|schedule|agenda|events?|meetings?|appointments?)\b|\b(calendar|schedule|agenda)\b[^.?!]{0,50}\b(today|tonight|tomorrow|this (?:week|month|weekend)|next (?:week|month))\b|\bwhat(?:'?s| is) on my (?:day|week|calendar|schedule|agenda|plate)\b|\b(?:am i|are we)\s+(?:free|busy|available)\b/i,
  EXPLICIT_SEARCH_RE: /\b(?:web\s*search|search\s+(?:the\s+)?(?:web|internet|online)|search\s+online|search\s+it\s+up|google\s+(?:it|that|this|for|the)\b|look\s+(?:it|this|that|them)\s+up|run\s+a\s+(?:web\s+)?search|do\s+a\s+(?:web\s+)?search|can\s+you\s+search)\b/i,
  TRANSFORM_RE: /\b(repl(?:y|ies)|respond|response|write back|rewrite|reword|rephrase|paraphrase|proofread|polish|fix|correct|shorten|lengthen|expand|translate|make (?:this|it|that)|turn (?:this|it|that)|improve|clean up|tidy)\b/i,
  MEETING_RE: /\b(meetings?|stand-?ups?|1:1s?|one-on-ones?)\b/i,
  RECALL_VERB_RE: /\b(what (did|have|was|were) i|what have i been|recap|catch me up|fill me in|what happened|summar(?:y|ize|ise) (?:of )?(?:my|the))\b/i,
  RECALL_TIME_RE: /\b(week|weeks|yesterday|today|recently|lately|last (?:few )?days|this month|last month)\b/i,
  STEP_INTENT_RE: /\b(meetings?|calls?|stand-?ups?|syncs?|1:1s?|one[- ]on[- ]ones?|notes?|promised|promises?|owe|committed|commitments?|action items?|follow[- ]?ups?|decisions?|prep(?:are)? me|brief me|plan my|my (?:day|week|schedule|calendar)|what did (?:i|we|they|he|she)|who (?:said|asked|mentioned)|last (?:week|time|month)|this (?:week|month)|yesterday|remember|remind me what|what do (?:you|i) know)\b/i,
  PLACE_RE: /\b(museum|restaurant|hotel|cafe|bar|shop|store|park|beach|landmark|building|campus|gallery|theater|cinema|zoo|aquarium|airport|church|cathedral|temple|monument|bridge|tower|stadium|arena|library|garden|resort|brewery|winery)\b|what does .{3,40} look like/i,
  PHOTO_RE: /\b(show|find|get|search).{0,20}\b(photos?|images?|pictures?|pics?)\b|\b(photos?|images?|pictures?|pics?)\s+(of|about|from)\b/i,
  NEARBY_RE: /\bnear ?(me|by|us)\b|\bnearby\b|\bclosest\b|\bclose (to me|by)\b|\bin my (area|city|town|neighborhood)\b|\baround (me|here)\b|\bwithin \d+\s*(miles?|mi|minutes?|mins?|km)\b|\bzip ?code\b|\bmy (city|town|location)\b/i,
  STRONG_CURRENT_RE: /\b(stock price|share price|ticker|exchange rate|conversion rate|market cap|spot price|gas prices?|bitcoin|btc|ethereum|eth|crypto price|weather|forecast|temperature|humidity|who won|final score|scores?|standings|box score|election results?)\b|\b(trading|priced)\s+at\b|\bhow much (is|are|does)\b.{1,40}\b(worth|cost|trading|sell for|go for)\b|\$[A-Z]{2,5}\b/i,
  WEAK_CURRENT_RE: /\b(latest|current|currently|recent|recently|news|headlines|trending|right now|at the moment|nowadays|these days|this (week|month|year)|prices?)\b|\bas of (today|now)\b|\btoday'?s\b/i,
  NEG_CURRENT_RE: /\b(current|latest|recent)\s+(directory|folder|dir|branch|commit|version|file|function|method|class|variable|value|state|line|page|view|tab|status|selection|user|session|password|token|config|setting|error|output|result)s?\b|\b(this|my|the)\s+(code|file|function|document|doc|screen|page|email|message|project|repo|script|note|text|paragraph|selection)\b|\b(git|npm|yarn|node|build|deploy|compile|refactor|debug|commit|merge|rebase|lint)\b/i,
  FILE_NOUN_RE: /\b(pdf|docx?|word doc|spreadsheet|xlsx?|excel|sheet|workbook|\bcsv\b|document|report|resume|letter|file)\b/i,
  FILE_VERB_RE: /\b(creat|generat|\bmake\b|export|\bwrit|draft|produc|save|download|send|give me|turn (this|it|that|the \w+) into|convert|updat|revis|edit|rewrit|regenerat|\bput\b|insert|embed|place|attach|\badd\b|include)/i,
};
const SCREEN_MATCH_STOP = ['what', 'whats', 'where', 'when', 'which', 'that', 'this', 'with', 'from', 'your', 'have', 'about', 'show', 'tell', 'find', 'give', 'please', 'current', 'latest', 'price', 'prices', 'today', 'todays', 'much', 'many', 'does', 'will', 'the', 'and', 'for', 'are', 'was', 'how'];
const _STOP = new Set(SCREEN_MATCH_STOP);

function screenMatchesCommand(command, text) {
  if (!text || !text.trim()) return false;
  const qWords = (command.toLowerCase().match(/[a-z0-9$]{3,}/g) || []).filter((w) => !_STOP.has(w));
  if (!qWords.length) return false;
  const screen = text.toLowerCase();
  return qWords.some((w) => screen.includes(w));
}

let _routing = null;
function routeAuto(...args) {
  if (!_routing) _routing = require('../aiServices').__routing;
  return _routing._routeAuto(...args);
}

const lc = (s) => String(s || '').toLowerCase();
function _noteIndexText(fx) {
  const n = (NOTES_CFG && NOTES_CFG.previewChars) || 100;
  return fx.NOTES.map((x) => `${x.title}: ${String(x.body || '').replace(/\s+/g, ' ').slice(0, n)}`).join('\n');
}
function _meetingPrefetchText(fx, recap) {
  const now = Date.parse(fx.NOW);
  const rows = recap
    ? fx.MEETINGS.filter((m) => now - Date.parse(m.started_at) < 8 * 86400e3).slice(0, 8)
    : fx.MEETINGS.slice(0, 3);
  return rows.map((m) => [m.summary, ...(m.key_decisions || []), ...(m.action_items || []), ...(m.topics || [])].join(' ')).join('\n');
}
const _fullNotes = (fx) => fx.NOTES.map((x) => `${x.title} ${x.body}`).join('\n');
const _fullMeetings = (fx) => fx.MEETINGS.map((m) => [m.title, m.summary, ...(m.participants || []), ...(m.key_decisions || []), ...(m.action_items || []), ...(m.topics || [])].join(' ')).join('\n');
const _calendarText = (fx) => fx.CALENDAR.map((e) => `${e.title} ${e.start}`).join('\n');
const _fullMemory = (fx) => fx.MEMORY.map((m) => m.text).join('\n');
const _fullTasks = (fx) => fx.TASKS.map((t) => `${t.title} ${t.schedule}`).join('\n');
const _fullReminders = (fx) => fx.REMINDERS.map((r) => `${r.title} ${r.remind_at}`).join('\n');

function factHomes(c, fx = fixtures) {
  const mention = (c.expect && c.expect.mention) || [];
  const scr = c.screen ? fx.SCREENS[c.screen] : null;
  const text = {
    screen: scr ? scr.text : '',
    conversation: (c.history || []).map((m) => m.content).join('\n'),
    notes: _fullNotes(fx), meetings: _fullMeetings(fx), memory: _fullMemory(fx),
    calendar: _calendarText(fx), tasks: _fullTasks(fx), reminders: _fullReminders(fx),
    rules: (fx.RULES || []).map((r) => `${r.name}: ${r.instructions}`).join('\n'),
    file: c.file && fx.FILES[c.file] ? fx.FILES[c.file].text : '',
  };
  const holds = {};
  for (const [s, t] of Object.entries(text)) holds[s] = mention.some((m) => lc(t).includes(lc(m)));
  return holds;
}

function _shortViewHolds(mention, full, short) {
  const facts = (mention || []).filter((m) => lc(full).includes(lc(m)));
  return facts.every((m) => lc(short).includes(lc(m)));
}

function decide(c, fx = fixtures) {
  const R = AI_JS;
  const say = String(c.say || '');
  const history = Array.isArray(c.history) ? c.history : [];
  const isFollowUp = history.length > 0;
  const scr = c.screen ? fx.SCREENS[c.screen] : null;
  if (c.screen && !scr) throw new Error(`case ${c.id}: unknown screen "${c.screen}"`);

  let screenSent = false;
  let screenWhy = scr ? 'no screen word in the request' : 'nothing on screen';
  if (scr) {
    const gateFollowUp = screenRef.followUpForGate({ isFollowUp, screenChanged: false, screenCtxOn: false });
    if (screenRef.commandReferencesScreen(say, { isFollowUp: gateFollowUp })) { screenSent = true; screenWhy = 'a screen word'; }
    else if (screenRef.namesScreenContent(say, scr.text)) { screenSent = true; screenWhy = 'it names something on screen'; }
  }
  const screenText = screenSent ? scr.text : '';
  const hasScreenText = screenText.trim().length > 40;

  const appName = appNameFor(c, fx);
  const { splitRulesByAppScope, tabSiteName } = require('../memory');
  const { active: _rulesOn } = splitRulesByAppScope(fx.RULES || [], appName, tabSiteName(styleContextFor(c, fx)));
  const rulesInForce = _rulesOn.map((r) => r.id);

  const lean = R.TRANSFORM_RE.test(say) && hasScreenText && !R.MEETING_RE.test(say) && !R.RECALL_RE.test(say);
  const calendarQuery = R.CAL_READ_RE.test(say) && !R.CAL_WRITE_RE.test(say);
  const explicitSearch = R.EXPLICIT_SEARCH_RE.test(say);
  const stepLoop = !lean && !explicitSearch && (calendarQuery || R.STEP_INTENT_RE.test(say));
  const meetingPrefetch = R.MEETING_RE.test(say);
  const activityRecall = R.RECALL_VERB_RE.test(say) && R.RECALL_TIME_RE.test(say);

  const standingAsk = planTaskLimit(PLANS.pro) > 0 && looksLikeStandingTask(say);
  const ownData = asksAboutOwnData(say);
  const noteWrite = noteIntent.writesNote(say, history);
  const local = R.NEARBY_RE.test(say);
  const looksCurrent = R.STRONG_CURRENT_RE.test(say)
    || (R.WEAK_CURRENT_RE.test(withoutClockPhrases(say)) && !R.NEG_CURRENT_RE.test(say));
  const file = c.file ? fx.FILES[c.file] : null;
  if (c.file && !file) throw new Error(`case ${c.id}: unknown file "${c.file}"`);
  const fileCtx = file ? `[Attached file: ${file.name}]\n${file.text}` : '';
  const screenAnswers = screenMatchesCommand(say, [fileCtx, screenText].filter(Boolean).join('\n\n'));
  const fileThisTurn = !!file && c.fileFrom !== 'earlier';
  const dataSources = !!c.org && fx.ORG.sources.some((s) => s.ready);
  const library = !!c.library && (fx.LIBRARY || []).length > 0;
  const wantsWeb = searchFirst({
    screenshot: false, fileThisTurn, dataSources, ownNumbers: carriesOwnNumbers(say),
    standingAsk, ownDataAsk: ownData, noteWrite,
    strongCurrent: R.STRONG_CURRENT_RE.test(say), local,
    place: R.PLACE_RE.test(say), photo: R.PHOTO_RE.test(say),
    looksCurrent, screenAnswers,
  });
  const web = wantsWeb || explicitSearch;

  const question = isQuestion(say);
  const screenEdit = editsWhatsOnScreen(say);
  const aboutNotes = noteIntent.suppressForcedFile(say, '');
  const forcedFile = !screenEdit && !aboutNotes && !question && ((R.FILE_NOUN_RE.test(say) && R.FILE_VERB_RE.test(say)) || asksForDeck(say));
  const forcedNote = noteIntent.needsForcedNote(say, '', { isQuestion: question, history });

  const model = routeAuto(say, history.length, screenText, false, { payloadChars: screenText.length, allowPremium: true });

  const cut = lean || web;
  const mention = (c.expect && c.expect.mention) || [];
  const reach = {
    none: true,
    web: true,
    conversation: isFollowUp,
    screen: screenSent && (!web || screenAnswers),
    notes: !cut && (stepLoop || _shortViewHolds(mention, _fullNotes(fx), _noteIndexText(fx))),
    meetings: !cut && (stepLoop || ((meetingPrefetch || activityRecall)
      && _shortViewHolds(mention, _fullMeetings(fx), _meetingPrefetchText(fx, activityRecall)))),
    memory: !cut,
    calendar: c.google !== false && !cut && (stepLoop || _shortViewHolds(mention, _calendarText(fx), _calendarText(fx))),
    tasks: !cut,
    reminders: !cut,
    rules: true,
    file: !!file && !web,
    datasource: dataSources && !cut,
    skill: !!c.skillId || (!!c.skills && !web),
    library: library && !cut,
  };

  return {
    screenSent, screenWhy, lean, stepLoop, meetingPrefetch, activityRecall,
    web, webWhy: explicitSearch ? 'asked for a search' : (wantsWeb ? 'a word that sounds live' : ''),
    fileThisTurn, dataSources,
    forcedFile, forcedNote, question, screenEdit, model, reach, holds: factHomes(c, fx),
    appName, rulesInForce, ruleNames: Object.fromEntries((fx.RULES || []).map((r) => [r.id, r.name])),
  };
}

function appNameFor(c, fx = fixtures) {
  const scr = c.screen ? fx.SCREENS[c.screen] : null;
  return scr ? scr.app : '';
}
function styleContextFor(c, fx = fixtures) {
  const scr = c.screen ? fx.SCREENS[c.screen] : null;
  return scr ? `${scr.app} — ${scr.title}` : '';
}

module.exports = { decide, factHomes, appNameFor, styleContextFor, AI_JS, SCREEN_MATCH_STOP, screenMatchesCommand };
