'use strict';

const PLAN_LIMIT_RE = /^(plan_limit|fair_use)_(ai|dictation|meeting)$/;

function isPlanLimitCode(code) {
  return typeof code === 'string' && PLAN_LIMIT_RE.test(code);
}

function resetTime(now = new Date(), { timeZone, locale } = {}) {
  const d = new Date(now);
  const reset = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  return new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(reset);
}

const LEADS = {
  plan_limit_ai: ['Free AI ', 'limit reached'],
  plan_limit_dictation: ['Free dictation ', 'used up'],
  plan_limit_meeting: ['Free meeting ', 'limit reached'],
};

function planLimitNotice(code, { now, timeZone, locale } = {}) {
  if (!isPlanLimitCode(code)) return null;
  const upgrade = code.startsWith('plan_limit_');
  const [lead, em] = upgrade ? LEADS[code] : ['Fair-use ', 'limit reached'];
  const at = resetTime(now || new Date(), { timeZone, locale });
  return {
    tier: 'failure',
    key: 'plan-limit',
    title: `${lead}${em} \u00b7 resets ${at}`,
    em,
    upgrade,
  };
}

module.exports = { isPlanLimitCode, planLimitNotice, resetTime, PLAN_LIMIT_RE };
