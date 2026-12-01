/* ══ OUT OF PREMIUM CREDITS, ON A MODEL THE USER PICKED ══
 *
 * A paid user who chose Claude Opus (or GPT, Gemini Pro) with the month's pool
 * and any bought credits spent still gets an answer: the server runs it on a
 * base model. It used to arrive with no word of why it came from a different
 * model, so it read as "Opus got worse". The server now sends
 * `premium_exhausted` { model, resetsAt, canBuy } before the answer
 * (server/routes/ai.js), and both the strip and the main window put this card
 * under the answer: what happened, when it resets, and "Add credits" when packs
 * are on sale. The answer is never withheld; the card only explains it.
 *
 * One builder for both surfaces, like plan-limit.js, so they cannot drift.
 */

import { escHtml, cardButton } from './action-cards.js';
import { resetDayLabel } from './credits-state.js';

/** Title and detail for the card. Pure, tested directly. */
export function creditsOutCopy({ model, resetsAt } = {}, { locale, timeZone } = {}) {
  const day = resetDayLabel(resetsAt, { locale, timeZone });
  const picked = model ? String(model) : 'your chosen model';
  return {
    title: day ? `Out of premium credits until ${day}` : 'Out of premium credits',
    detail: `Auto answered this one. Add credits to keep using ${picked}.`,
  };
}

const _SPARK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/></svg>';

/**
 * @param {object}   o
 * @param {string}   [o.model]      display name of the model the user picked
 * @param {string}   [o.resetsAt]   ISO end of the credit period
 * @param {boolean}  [o.canBuy]     packs are on sale → show "Add credits"
 * @param {function} [o.onAddCredits]  opens Subscription
 */
export function buildCreditsOutCard({ model, resetsAt, canBuy, onAddCredits } = {}) {
  const c = creditsOutCopy({ model, resetsAt });
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col qmac-limit qmac-credits-out';
  card.setAttribute('role', 'status');
  card.innerHTML =
    `<div class="qmac-crow">` +
      `<span class="qmac-tile qmac-limit-tile">${_SPARK_SVG}</span>` +
      `<div class="qmac-cbody">` +
        `<span class="qmac-ctitle">${escHtml(c.title)}</span>` +
        `<span class="qmac-csub">${escHtml(c.detail)}</span>` +
      `</div>` +
    `</div>`;
  if (canBuy && typeof onAddCredits === 'function') {
    const foot = document.createElement('div');
    foot.className = 'qmac-limit-foot';
    const btn = cardButton({ label: 'Add credits', variant: 'pri' });
    btn.classList.add('qmac-limit-cta');
    btn.addEventListener('click', (e) => { e.stopPropagation(); try { onAddCredits(); } catch {} });
    foot.appendChild(btn);
    card.appendChild(foot);
  }
  return card;
}
