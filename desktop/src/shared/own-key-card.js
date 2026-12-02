
import { escHtml, cardButton } from './action-cards.js';

export function isOwnKeyCode(code) {
  return typeof code === 'string' && /^byok_[a-z_]+$/.test(code);
}

const WAIT_ONLY = new Set(['byok_rate_limited']);

export function isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}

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
      b.disabled = true;
      try { onRetry(); } catch { b.disabled = false; }
    });
    foot.appendChild(b);
  }
  if (foot.children.length) card.appendChild(foot);
  return card;
}
