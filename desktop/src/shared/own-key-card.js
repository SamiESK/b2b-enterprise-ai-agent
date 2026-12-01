/* ══ YOUR OWN AI KEY COULDN'T BE USED ══
 *
 * When a request runs on the user's own AI key (ADR 0022) and the key cannot
 * be used, the server stops it with a `byok_*` code and a sentence naming the
 * key: "Your Anthropic key was rejected. Update it in Settings → AI Model."
 * QuickMind never switches to its own AI instead, so this card is the whole
 * answer: what happened, where to fix it, and Retry, which re-sends the
 * command once it is fixed.
 *
 * In a company's app (ADR 0037) the key is the COMPANY's (set by QuickMind's
 * staff, addendum 2026-11-02), with the same codes and a sentence that names
 * no provider ("Your company's AI key was refused. Let your admin know…").
 * Its people cannot fix it and the app has no AI Model page, so the card
 * offers Retry only.
 *
 * One builder for the strip and the main window, like plan-limit.js.
 */

import { escHtml, cardButton } from './action-cards.js';

/** Every code the server stops a request on the user's own key with. */
export function isOwnKeyCode(code) {
  return typeof code === 'string' && /^byok_[a-z_]+$/.test(code);
}

// A rate limit is fixed by waiting; everything else is fixed in Settings.
const WAIT_ONLY = new Set(['byok_rate_limited']);

/** A company's own app (brand-preload.js sets window.qmBrand there only). */
export function isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}

/**
 * Title and detail from the server's sentence: the first sentence is the
 * title ("Your Anthropic key was rejected"), the rest the detail. Pure, but
 * for asking whether this is a company's app when `company` is not given.
 */
export function ownKeyCopy(code, message, { company = isCompanyApp() } = {}) {
  const text = String(message || '').trim() || (company ? "Your company's AI key couldn't be used." : 'Your AI key could not be used.');
  const m = /^(.+?[.!?])\s+([\s\S]+)$/.exec(text);
  const title = (m ? m[1] : text).replace(/[.!?]$/, '');
  const fixIt = company ? 'Let your admin know, then retry.' : 'Fix it in Settings → AI Model, then retry.';
  const detail = m ? m[2] : (WAIT_ONLY.has(code) ? 'Try again in a moment.' : fixIt);
  return { title, detail, settings: !company && !WAIT_ONLY.has(code) };
}

const _KEY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3M17 6l3 3M14 9l2 2"/></svg>';
const _RETRY_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/></svg>';

/**
 * @param {object}   o
 * @param {string}   o.code         byok_* code from the server
 * @param {string}   [o.message]    the server's sentence
 * @param {function} [o.onSettings] opens Settings → AI Model
 * @param {function} [o.onRetry]    re-sends the command that failed
 */
export function buildOwnKeyCard({ code, message, onSettings, onRetry } = {}) {
  const c = ownKeyCopy(code, message);
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col qmac-limit qmac-own-key';
  card.setAttribute('role', 'status');
  card.dataset.code = String(code || '');
  card.innerHTML =
    `<div class="qmac-crow">` +
      `<span class="qmac-tile qmac-limit-tile">${_KEY_SVG}</span>` +
      `<div class="qmac-cbody">` +
        `<span class="qmac-ctitle">${escHtml(c.title)}</span>` +
        `<span class="qmac-csub">${escHtml(c.detail)}</span>` +
      `</div>` +
    `</div>`;
  const foot = document.createElement('div');
  foot.className = 'qmac-limit-foot qmac-own-key-foot';
  if (c.settings && typeof onSettings === 'function') {
    const b = cardButton({ label: 'Fix in Settings', variant: 'pri' });
    b.classList.add('qmac-limit-cta');
    b.addEventListener('click', (e) => { e.stopPropagation(); try { onSettings(); } catch {} });
    foot.appendChild(b);
  }
  if (typeof onRetry === 'function') {
    const b = cardButton({ label: 'Retry', icon: _RETRY_SVG });
    b.classList.add('qmac-limit-cta', 'qmac-own-key-retry');
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (b.disabled) return;
      b.disabled = true;            // one retry per click: the card goes with the old turn
      try { onRetry(); } catch { b.disabled = false; }
    });
    foot.appendChild(b);
  }
  if (foot.children.length) card.appendChild(foot);
  return card;
}
