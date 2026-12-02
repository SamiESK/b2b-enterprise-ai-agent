'use strict';


const EXPLICIT_RE = /\b(the screen|my screen|on screen|the page|the tab|selected|selection|highlight|screenshot|looking at|look at|(check|look|guess)( \w{1,12})? again|look closer|closer look|(can|do)(n'?t)? you (even )?see|you(?:'re| are)? see(?:ing)?(?! fit)|(the|this|that|my|these|those) (\w{1,12} )?(code|error|bug|stack ?trace|log|terminal|console|output|file|document|doc|email|inbox|message|receipt|invoice|bill|statement|charge|table|diagram|chart|text|paragraph|function|snippet|page|form|questions?|fields?|boxes|application|questionnaire|survey|site|website|window|screen))\b/i;


const PRONOUN_RE = /\b(this|that|these|those|here|above|below)\b/i;

const TASK_ON_SCREEN_RE = /\b((responses?|answers?|replies|reply) (for|to) (all (of )?)?(these|those|them|this|the (\w{1,12} )?(questions?|fields?|form|application|page))|(fill|answer|complete|respond to)( (out|in))? (all )?(these|those|them|this|the (\w{1,12} )?(questions?|fields?|form|application))|all of (these|those)|the ones? (i see|you see|on|in|here|there|below|above)|(i )?mean (right )?(here|this|these|those)|(right|over|down|up) here|on here)\b/i;

const GO_AHEAD_RE = /\b((add|insert|put|apply|paste)\s+(it|that|them|this|those|these|the (\w{1,12} )?(changes?|edits?|sections?|lines?|items?|rows?|text))\b|go ahead\b|do it\b)/i;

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

const COMMON_WORDS = new Set(`
about above after again against all also always and another any anyone anything are around ask asked asking away back bad been before being below best better between big both bring but call called came can cannot change check close come could create day days did does doing done down draft during each else even ever every everyone everything explain far feel few find first fix for found from full get gets getting give given going gone good got great had has have having hello help her here hers him his how idea into its just keep kind know last later least left less let like list little long look looking lot made make many may maybe mean means might mine more most much must need needs never new next nice nothing now off okay old once one only open other our out over own part people place please point put question questions quick read real really right said same saw say saying says see seen send sent set shall she short should show side since small some someone something soon start still stop such summarize summary sure take tell than thank thanks that the their them then there these they thing things think this those though thought through time to today told tomorrow too took try two under until update use used using very want wanted was way week well went were what whats when where which while who whole why will with without word words work would write wrote yeah year yes yesterday yet you your yours
`.trim().split(/\s+/));

const _escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

function wantsFreshScreen(command, { isFollowUp = false } = {}) {
  return !!isFollowUp && commandReferencesScreen(command, { isFollowUp: true });
}

function currentFgApp(recentApps, currentId) {
  const list = Array.isArray(recentApps) ? recentApps : [];
  if (currentId != null && currentId !== '') {
    const hit = list.find(a => a && a.id === currentId);
    if (hit) return hit;
  }
  return list[0] || null;
}

function fgSignature(app) {
  if (!app) return null;
  return `${app.id}|${app.displayName || app.name || ''}`;
}

function followUpForGate({ isFollowUp = false, screenChanged = false, screenCtxOn = false } = {}) {
  return !!isFollowUp && !screenChanged && !screenCtxOn;
}

function newerRetargetSource({ lastAt = 0, hasLast = false, currentAt = 0, hasCurrent = false } = {}) {
  if (hasLast && (!hasCurrent || (lastAt || 0) >= (currentAt || 0))) return 'last';
  if (hasCurrent) return 'current';
  return null;
}

module.exports = { commandReferencesScreen, namesScreenContent, wantsFreshScreen, currentFgApp, fgSignature, followUpForGate, newerRetargetSource };
