/* ══ PLAN CARD COPY — the feature lines, derived from the plan itself ══
 *
 * The cards in Profile → Subscription used to be hand-written HTML: "All AI
 * commands & unlimited meetings", "3× larger premium-model pool", "Heaviest
 * Opus / GPT / Gemini use". None of it was wrong exactly, and none of it said
 * what the plan actually grants, and every limit is an env var on the server
 * (config.js PLANS) that the HTML could not follow. Now /api/subscription
 * sends the plan table and each card's lines are computed from its numbers —
 * so what the card promises is what planGate enforces, by construction.
 *
 * Pure: the server's plan object in, an array of strings out.
 */

const fmt = (n) => Number(n).toLocaleString('en-US');
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

/**
 * @param {object} p  one entry of the server's `plans` table
 * @returns {string[]} feature lines, top to bottom
 */
export function planFeatures(p) {
  if (!p) return [];
  const lines = [];
  const unlimitedCore = p.dailyAiCommands == null && p.dailyDictationMin == null && p.meetingsPerDay == null;

  if (unlimitedCore) {
    lines.push('Unlimited AI commands, dictation & meetings');
  } else {
    if (p.dailyAiCommands != null) lines.push(`${plural(p.dailyAiCommands, 'AI command', 'AI commands')} a day`);
    if (p.dailyDictationMin != null) lines.push(`${plural(p.dailyDictationMin, 'minute', 'minutes')} of dictation a day`);
    if (p.meetingsPerDay != null) {
      lines.push(`${plural(p.meetingsPerDay, 'meeting', 'meetings')} a day${p.meetingMaxMinutes != null ? `, up to ${fmt(p.meetingMaxMinutes)} minutes` : ''}`);
    }
  }

  if (p.modelSelection) lines.push('Choose your model — Claude, GPT, Gemini');
  else lines.push('Auto model only');

  if (p.premiumModels && p.monthlyPremiumCredits > 0) {
    lines.push(`${fmt(p.monthlyPremiumCredits)} premium-model credits a month`);
  }

  const extras = [p.memory && 'long-term memory', p.rules && 'custom rules', p.chatImport && 'chat import'].filter(Boolean);
  if (extras.length) {
    const s = extras.length > 1 ? `${extras.slice(0, -1).join(', ')} & ${extras[extras.length - 1]}` : extras[0];
    lines.push(s[0].toUpperCase() + s.slice(1));
  }

  // Scheduled tasks (ADR 0023): paid plans only, so Free's card says nothing.
  if (p.scheduledTasks > 0) lines.push(`Up to ${plural(p.scheduledTasks, 'scheduled task', 'scheduled tasks')}`);

  if (p.connectedApps == null) lines.push('Unlimited connected apps');
  else lines.push(plural(p.connectedApps, 'connected app', 'connected apps'));

  return lines;
}

/**
 * Bring Your Own is Pro with the AI on the user's own key (ADR 0022). Its card
 * says that, not Pro's list again: the credit line would be a promise it does
 * not make. Falls back to the full list without a base or without an own key.
 */
export function planFeaturesOwnKey(p, base) {
  if (!p || !p.ownKeyRequired) return planFeatures(p);
  const lines = [];
  if (base) lines.push(`Everything in ${base.name || 'Pro'}`);
  lines.push('AI runs on your own OpenRouter, Anthropic or OpenAI key');
  lines.push('No credit limits on AI: you pay your provider');
  lines.push('Dictation and meetings included');
  return lines;
}

/**
 * Max is Pro plus more; say only the "more". `base` is the plan it builds on.
 * Falls back to the full list if there is nothing to compare against.
 */
export function planFeaturesRelativeTo(p, base) {
  if (!p || !base) return planFeatures(p);
  const lines = [`Everything in ${base.name || 'Pro'}`];
  if (p.monthlyPremiumCredits > (base.monthlyPremiumCredits || 0)) {
    const ratio = base.monthlyPremiumCredits ? Math.round(p.monthlyPremiumCredits / base.monthlyPremiumCredits) : 0;
    lines.push(`${fmt(p.monthlyPremiumCredits)} premium-model credits a month${ratio > 1 ? ` — ${ratio}× ${base.name || 'Pro'}` : ''}`);
  }
  if ((p.scheduledTasks || 0) > (base.scheduledTasks || 0)) {
    lines.push(`Up to ${plural(p.scheduledTasks, 'scheduled task', 'scheduled tasks')}`);
  }
  if ((p.fairUseAiCommands || 0) > (base.fairUseAiCommands || 0) || (p.fairUseDictationMin || 0) > (base.fairUseDictationMin || 0)) {
    lines.push('Highest daily ceilings — built for all-day use');
  }
  return lines;
}
