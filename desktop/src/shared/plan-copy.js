
const fmt = (n) => Number(n).toLocaleString('en-US');
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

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

  if (p.scheduledTasks > 0) lines.push(`Up to ${plural(p.scheduledTasks, 'scheduled task', 'scheduled tasks')}`);

  if (p.connectedApps == null) lines.push('Unlimited connected apps');
  else lines.push(plural(p.connectedApps, 'connected app', 'connected apps'));

  return lines;
}

export function planFeaturesOwnKey(p, base) {
  if (!p || !p.ownKeyRequired) return planFeatures(p);
  const lines = [];
  if (base) lines.push(`Everything in ${base.name || 'Pro'}`);
  lines.push('AI runs on your own OpenRouter, Anthropic or OpenAI key');
  lines.push('No credit limits on AI: you pay your provider');
  lines.push('Dictation and meetings included');
  return lines;
}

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
