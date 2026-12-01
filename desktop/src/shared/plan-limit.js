/* ══ PLAN LIMIT ══
 *
 * What the user sees when the server refuses a request because a plan cap was
 * hit (server/planGate.js — codes plan_limit_ai / plan_limit_dictation /
 * plan_limit_meeting for the Free plan's visible caps, fair_use_* for the
 * hidden ceiling on paid plans).
 *
 * ── WHY THIS IS A CARD AND NOT A LINE OF RED TEXT ───────────────────────────
 * The server sends the refusal as a normal SSE `error` event with a `code`.
 * Both surfaces dropped the code and printed the sentence in red where the
 * answer would have gone — under a thinking row that never stopped shimmering
 * and beside a Stop button still armed, so it read as "broken, still trying"
 * rather than "you have hit your daily limit". It also said "midnight UTC",
 * which asks a person to do timezone arithmetic to learn when they can carry on.
 *
 * A limit is not a failure of the app; it is a state of the account with a
 * clear next step. So it gets a designed card: what happened, when it resets
 * in THEIR clock, and one button that takes them to the upgrade.
 *
 * The copy/time logic is pure and tested directly; buildPlanLimitCard is the
 * one DOM builder both the strip and the main window call, so the two
 * surfaces cannot drift apart the way the error handling did.
 */

import { escHtml, cardButton } from './action-cards.js';

/** Every code planGate can refuse with. */
export function isPlanLimitCode(code) {
  return typeof code === 'string' && /^(plan_limit|fair_use)_(ai|dictation|meeting)$/.test(code);
}

/** Free-plan caps invite an upgrade; the paid fair-use ceiling does not. */
export function isUpgradeable(code) {
  return typeof code === 'string' && code.startsWith('plan_limit_');
}

/** The next 00:00 UTC after `now` — when every daily cap resets. */
export function nextUtcMidnight(now = new Date()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0));
}

/**
 * When the cap resets, in the user's own words: "today at 8:00 PM",
 * "tomorrow at 2:00 AM". Midnight UTC lands on a different local day depending
 * on where the user is, so the day word is computed, not assumed.
 *
 * @param {Date}   [now]
 * @param {object} [opts]  { timeZone, locale } — injectable for tests
 */
export function resetLabel(now = new Date(), { timeZone, locale } = {}) {
  const reset = nextUtcMidnight(now);
  const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(reset);
  const today = dayKey(now);
  const tomorrow = dayKey(new Date(now.getTime() + 86400000));
  const resetDay = dayKey(reset);
  const word = resetDay === today ? 'today' : resetDay === tomorrow ? 'tomorrow' : null;
  return word ? `${word} at ${time}` : time;
}

/** The allowance, read back out of the server's sentence ("all 15 free AI commands"). */
export function limitFromMessage(message) {
  const m = String(message || '').match(/\b(?:all|your)\s+(\d+)\s+free\b/i)
         || String(message || '').match(/\blimited to\s+(\d+)\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * Title / detail / button text for a refusal. Falls back to the server's own
 * sentence for anything it does not recognise, so a new code never renders
 * as an empty card.
 */
export function planLimitCopy(code, message, { now = new Date(), timeZone, locale } = {}) {
  const limit = limitFromMessage(message);
  const when = resetLabel(now, { timeZone, locale });
  const upgrade = isUpgradeable(code);
  let title, detail;
  switch (code) {
    case 'plan_limit_ai':
      title = 'You’ve reached today’s free limit';
      detail = limit ? `All ${limit} free AI commands are used for today.` : 'You’ve used all of today’s free AI commands.';
      break;
    case 'plan_limit_dictation':
      title = 'Free dictation used up for today';
      detail = limit ? `All ${limit} free dictation minutes are used for today.` : 'You’ve used today’s free dictation minutes.';
      break;
    case 'plan_limit_meeting':
      title = 'Free meeting limit reached';
      detail = limit ? `The Free plan includes ${limit} meeting a day.` : 'You’ve used today’s free meeting.';
      break;
    default:
      if (String(code || '').startsWith('fair_use_')) {
        title = 'Daily fair-use limit reached';
        detail = 'This is a safety ceiling well above normal use. Reach out if you genuinely need more.';
      } else {
        title = 'Limit reached';
        detail = String(message || 'You’ve hit a usage limit.');
      }
  }
  return {
    title,
    detail,
    resets: `Resets ${when}`,
    cta: upgrade ? 'Upgrade to Pro' : null,
    upgrade,
  };
}

const _GAUGE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>';

/**
 * The card. Both surfaces call this; neither builds its own.
 *
 * @param {object}   o
 * @param {string}   o.code
 * @param {string}   o.message    the server's sentence (used for the number and as a fallback)
 * @param {function} [o.onUpgrade]  opens the Subscription screen; omitted → no button
 * @param {Date}     [o.now]
 */
export function buildPlanLimitCard({ code, message, onUpgrade, now } = {}) {
  const c = planLimitCopy(code, message, { now: now || new Date() });
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col qmac-limit';
  card.setAttribute('role', 'alert');
  card.dataset.code = String(code || '');
  card.innerHTML =
    `<div class="qmac-crow">` +
      `<span class="qmac-tile qmac-limit-tile">${_GAUGE_SVG}</span>` +
      `<div class="qmac-cbody">` +
        `<span class="qmac-ctitle">${escHtml(c.title)}</span>` +
        `<span class="qmac-csub">${escHtml(c.detail)}</span>` +
      `</div>` +
    `</div>` +
    // Full, and visibly so — the meter is the fastest way to read "used up".
    `<div class="qmac-limit-meter" aria-hidden="true"><i></i></div>` +
    `<div class="qmac-limit-foot">` +
      `<span class="qmac-limit-reset">${escHtml(c.resets)}</span>` +
    `</div>`;
  if (c.cta && typeof onUpgrade === 'function') {
    const btn = cardButton({ label: c.cta, variant: 'pri' });
    btn.classList.add('qmac-limit-cta');
    btn.addEventListener('click', (e) => { e.stopPropagation(); try { onUpgrade(); } catch {} });
    card.querySelector('.qmac-limit-foot').appendChild(btn);
  }
  return card;
}
