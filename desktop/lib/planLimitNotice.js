'use strict';
/**
 * The pill notification for a plan-cap refusal (server/planGate.js).
 *
 * The in-panel card is src/shared/plan-limit.js; this is its main-process twin
 * for the pill, which is a single line plus a sub-line and cannot hold the card.
 * Main is CommonJS and the renderer is ESM with no shared build, so the code
 * list lives in both — test/plan-limit-notice.test.js pins them together.
 *
 * Pure: `now` and `timeZone` are injectable, the pill wiring is in ipc/pill.js.
 */

const PLAN_LIMIT_RE = /^(plan_limit|fair_use)_(ai|dictation|meeting)$/;

function isPlanLimitCode(code) {
  return typeof code === 'string' && PLAN_LIMIT_RE.test(code);
}

/** "8:00 PM" — the next 00:00 UTC in the user's clock. */
function resetTime(now = new Date(), { timeZone, locale } = {}) {
  const d = new Date(now);
  const reset = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  return new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(reset);
}

// ONE LINE, per the toast's own design rule (lib/pillNotify.js "WHAT A TOAST
// LOOKS LIKE"): a tier dot and a sentence with the one phrase it is about in
// bold — not a title stacked over a subtitle. The reset time rides on the same
// line; the Upgrade button is the only other thing on the capsule.
const LEADS = {
  plan_limit_ai: ['Free AI ', 'limit reached'],
  plan_limit_dictation: ['Free dictation ', 'used up'],
  plan_limit_meeting: ['Free meeting ', 'limit reached'],
};

/**
 * @returns {null | { tier, key, title, em, upgrade }}  null when `code` is not
 *          a plan cap — the caller shows its ordinary error instead.
 */
function planLimitNotice(code, { now, timeZone, locale } = {}) {
  if (!isPlanLimitCode(code)) return null;
  const upgrade = code.startsWith('plan_limit_');
  const [lead, em] = upgrade ? LEADS[code] : ['Fair-use ', 'limit reached'];
  const at = resetTime(now || new Date(), { timeZone, locale });
  return {
    tier: 'failure',
    // One key for all of them: a second refusal replaces the first rather than
    // queueing behind it (lib/pillNotify.js `key`).
    key: 'plan-limit',
    title: `${lead}${em} \u00b7 resets ${at}`,
    em,
    upgrade,
  };
}

module.exports = { isPlanLimitCode, planLimitNotice, resetTime, PLAN_LIMIT_RE };
