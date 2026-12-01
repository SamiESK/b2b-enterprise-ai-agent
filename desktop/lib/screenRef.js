'use strict';

/**
 * screenRef.js — deterministic "does this command reference the screen?" gate,
 * shared by the strip's typed path (ipc/strip.js) and the pill's voice path
 * (ipc/pill.js).
 *
 * A bare-hotkey screen capture is only SENT when the question is actually
 * about what's on screen. The subtlety is follow-ups: on a FIRST question,
 * bare pronouns are pointing at the screen ("what does this mean?"). On a
 * FOLLOW-UP, those same pronouns almost always point at the assistant's
 * previous answer ("can you expand on that?") — and the first turn's screen
 * text is already in the conversation history the model sees. So re-capturing
 * there is pure overhead. Follow-ups only re-attach the screen for EXPLICIT
 * screen nouns: "look at the screen", "the error", "the page", "highlighted"…
 * A follow-up from ANOTHER app or tab is gated like a first question
 * (followUpForGate below): the strip's thread can continue there now
 * (lib/stripChat.js), and "write a follow up message here" means the new
 * screen.
 */

// Explicit screen nouns — always count, first turn or follow-up. The "again"/
// "can you see" forms matter on follow-ups: when the model got the screen
// WRONG, the correction is phrased exactly like "check again" / "look again" —
// without these, the retry never re-captured and the model had to re-answer
// from the same broken (or missing) first look.
// The noun list includes financial-artifact nouns (receipt|invoice|bill|
// statement|charge) so a visible receipt stays attached on a follow-up. Without
// them, "how much was the receipt?" — asked with the receipt right there on
// screen — dropped the capture, and the model, with the amount in NO context,
// invented a figure. These read as source-of-truth when present (see
// actionEngine's screen-is-authoritative rule).
// Content nouns accept ANY common determiner — "spell THIS email out word for
// word" is as unambiguous a screen reference as "the email", but the old
// the-only pattern dropped it on follow-ups (PRONOUN_RE ignores bare "this"
// there by design), so the freshly-extracted email text was discarded and the
// model answered from nothing.
// One optional adjective is allowed between determiner and noun — "the LAST
// text", "this WHOLE email", "my FIRST message" are screen references too;
// requiring adjacency dropped them (field case: "what was the last text at
// the bottom?" → context discarded, model answered from stale history).
const EXPLICIT_RE = /\b(the screen|my screen|on screen|the page|the tab|selected|selection|highlight|screenshot|looking at|look at|(check|look|guess)( \w{1,12})? again|look closer|closer look|(can|do)(n'?t)? you (even )?see|you(?:'re| are)? see(?:ing)?(?! fit)|(the|this|that|my|these|those) (\w{1,12} )?(code|error|bug|stack ?trace|log|terminal|console|output|file|document|doc|email|inbox|message|receipt|invoice|bill|statement|charge|table|diagram|chart|text|paragraph|function|snippet|page|form|questions?|fields?|boxes|application|questionnaire|survey|site|website|window|screen))\b/i;

// ANY "what you see" PHRASING, not just the interrogative forms. The list used
// to hold `(can|do) you see` only, which caught "do you see X?" and missed
// "tell me more of what you see" — the same request, asked the way people
// actually ask it. On a follow-up that dropped the capture, so the answer came
// from whatever the FIRST turn had photographed, and the conversation quietly
// carried on describing a screen that had since changed. Every later turn then
// agreed with that description, because agreeing with itself is the cheapest
// thing a model can do.

// Bare deictic pronouns — "pointing" words. Screen references only on the
// FIRST turn; in a follow-up they refer to the previous answer.
const PRONOUN_RE = /\b(this|that|these|those|here|above|below)\b/i;

// A TASK ON WHAT IS IN FRONT OF THEM — these point at the screen on a follow-up
// too. Field case (a job-application form): "give me good responses for all of
// these", then "the ones I see in my screen", then "i mean here" — the thread
// was about the form from the start, and every one of these is the user
// re-pointing at it after the answer missed. Read as "about the previous
// answer", they dropped the screen and the model answered about QuickMind.
// Kept narrow: a fill/answer verb aimed at a pointing word, "all of these",
// "the ones I see / on …", and a pointing correction ("i mean here").
const TASK_ON_SCREEN_RE = /\b((responses?|answers?|replies|reply) (for|to) (all (of )?)?(these|those|them|this|the (\w{1,12} )?(questions?|fields?|form|application|page))|(fill|answer|complete|respond to)( (out|in))? (all )?(these|those|them|this|the (\w{1,12} )?(questions?|fields?|form|application))|all of (these|those)|the ones? (i see|you see|on|in|here|there|below|above)|(i )?mean (right )?(here|this|these|those)|(right|over|down|up) here|on here)\b/i;

// GOING AHEAD WITH A CHANGE TO WHAT IS ON SCREEN — "okay add it", "put it
// in", "insert that", "apply the changes", "go ahead": on a follow-up these
// act on the document the thread is about, so the screen comes too.
// 2026-10-12: "okay add it", after QuickMind had written a new section for
// the Google Doc on screen, dropped the screen; QuickMind Assistant was not
// offered, and the section was pasted wherever the cursor was. Narrow on
// purpose: "make it shorter" is about the answer, and matches nothing here.
const GO_AHEAD_RE = /\b((add|insert|put|apply|paste)\s+(it|that|them|this|those|these|the (\w{1,12} )?(changes?|edits?|sections?|lines?|items?|rows?|text))\b|go ahead\b|do it\b)/i;

// A CONVERSATION ON SCREEN, and LOOKING AGAIN. 2026-10-28, WhatsApp in front:
// "read to me exactly the conversation here" passed only by its "here", and
// "how about now" (after an answer that read nothing) passed nothing, so the
// retry went out without the screen and got the same answer.
const CONVERSATION_RE = /\b(the|this|that|my|our|these|those) (\w{1,12} )?(conversation|convo|chats?|thread|group( chat)?|dms?|messages|texts|emails)\b/i;
const LOOK_AGAIN_RE = /\b(try (it |that )?again|(how|what) about now|(can|could|will) you (now )?read)\b/i;

function commandReferencesScreen(command, { isFollowUp = false } = {}) {
  const c = command || '';
  if (EXPLICIT_RE.test(c)) return true;
  if (CONVERSATION_RE.test(c)) return true;
  if (LOOK_AGAIN_RE.test(c)) return true;
  if (TASK_ON_SCREEN_RE.test(c)) return true;
  if (GO_AHEAD_RE.test(c)) return true;
  if (!isFollowUp && PRONOUN_RE.test(c)) return true;
  return false;
}

// A question's own words, and words on nearly every screen: none of them says
// which screen the question is about.
const COMMON_WORDS = new Set(`
about above after again against all also always and another any anyone anything are around ask asked asking away back bad been before being below best better between big both bring but call called came can cannot change check close come could create day days did does doing done down draft during each else even ever every everyone everything explain far feel few find first fix for found from full get gets getting give given going gone good got great had has have having hello help her here hers him his how idea into its just keep kind know last later least left less let like list little long look looking lot made make many may maybe mean means might mine more most much must need needs never new next nice nothing now off okay old once one only open other our out over own part people place please point put question questions quick read real really right said same saw say saying says see seen send sent set shall she short should show side since small some someone something soon start still stop such summarize summary sure take tell than thank thanks that the their them then there these they thing things think this those though thought through time to today told tomorrow too took try two under until update use used using very want wanted was way week well went were what whats when where which while who whole why will with without word words work would write wrote yeah year yes yesterday yet you your yours
`.trim().split(/\s+/));

const _escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Does the request NAME something the screen shows? "what did bob last say?"
 * with a group chat in front where Bob writes has no screen word in it, and is
 * still a question about that chat. 2026-10-28: as a follow-up it went out
 * without the screen, and the answer was "I don't have access to … messages
 * from Bob". A word of three letters or more, not a common one, found whole in
 * the screen text read for this turn.
 */
function namesScreenContent(command, screenText) {
  if (typeof screenText !== 'string' || screenText.length < 40) return false;
  const hay = screenText.toLowerCase();
  const words = String(command || '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || [];
  for (const raw of words) {
    const w = raw.replace(/['’]s$/, '');
    if (w.length < 3 || COMMON_WORDS.has(w)) continue;
    if (new RegExp(`(?<![\\p{L}\\p{N}])${_escapeRe(w)}(?![\\p{L}\\p{N}])`, 'u').test(hay)) return true;
  }
  return false;
}

/**
 * The strip resends the previous turn's screen text with every follow-up (the
 * renderer keeps it as its "original" context). When the user points at the
 * screen again, that replay is exactly what they are correcting — "tell me what
 * you see", "i mean here" — so the caller drops it and captures the screen as
 * it is now. A follow-up that does not point at the screen keeps the old rules.
 */
function wantsFreshScreen(command, { isFollowUp = false } = {}) {
  return !!isFollowUp && commandReferencesScreen(command, { isFollowUp: true });
}

/**
 * The focus tracker's entry for the app in front NOW.
 *
 * recentApps[0] is not reliably that. macOS updates an app it has seen before
 * IN PLACE without moving it to the head (focusTracker _handleMacApp /
 * syncBrowserTabMac), and Windows does the same for a revisited browser tab
 * (syncBrowserTabWin), so after switching back recentApps[0] can still name
 * the previous app — and every "what is in front" judgement built
 * on it (screen-changed, is-this-capture-current, the failure marker's app
 * name) was wrong. state.currentFocusedExe is the id the tracker sets on EVERY
 * switch, on both platforms; recentApps[0] is only the fallback.
 */
function currentFgApp(recentApps, currentId) {
  const list = Array.isArray(recentApps) ? recentApps : [];
  if (currentId != null && currentId !== '') {
    const hit = list.find(a => a && a.id === currentId);
    if (hit) return hit;
  }
  return list[0] || null;
}

/**
 * Which app/tab is in front, as a comparable string — the focus tracker's
 * recentApps[0] id + label. Two turns with different signatures mean the user
 * moved to something new in between.
 */
function fgSignature(app) {
  if (!app) return null;
  return `${app.id}|${app.displayName || app.name || ''}`;
}

/**
 * Should THIS turn's gate treat bare pronouns the follow-up way (= about the
 * previous answer, not the screen)? Only when it is a follow-up AND nothing
 * says the user is pointing at something new:
 *   · screenChanged — the focused app/tab changed since the last turn, so
 *     "and what about this?" is about content the history has never seen;
 *   · screenCtxOn  — the Screen Context chip is on, the explicit "this turn
 *     looks at my screen" signal.
 * ONE definition for the typed path (commandContext) and the voice path
 * (ipc/pill.js): the voice path kept the bare `isFollowUp` after the typed path
 * was fixed, so a spoken "what is this one?" after a tab switch answered about
 * the old page.
 */
function followUpForGate({ isFollowUp = false, screenChanged = false, screenCtxOn = false } = {}) {
  return !!isFollowUp && !screenChanged && !screenCtxOn;
}

/**
 * With QuickMind in front, which remembered app is the one the user means:
 * the app recorded at the hotkey / strip expand (lastFocusedApp), or the focus
 * tracker's current app? Whichever was recorded MORE RECENTLY.
 *   · lastFocusedApp alone went stale: from the overlay it could be an app from
 *     a hotkey long ago (Slack, while the user is now in Chrome).
 *   · the tracker alone missed apps it deliberately ignores (File Explorer,
 *     UWP apps, System Settings): hotkey from Explorer, ask a second question
 *     in the open strip, and the answer was about the previous Chrome tab.
 * @returns {'last'|'current'|null}
 */
function newerRetargetSource({ lastAt = 0, hasLast = false, currentAt = 0, hasCurrent = false } = {}) {
  if (hasLast && (!hasCurrent || (lastAt || 0) >= (currentAt || 0))) return 'last';
  if (hasCurrent) return 'current';
  return null;
}

module.exports = { commandReferencesScreen, namesScreenContent, wantsFreshScreen, currentFgApp, fgSignature, followUpForGate, newerRetargetSource };
