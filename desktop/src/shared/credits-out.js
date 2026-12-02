
import { escHtml, cardButton } from './action-cards.js';
import { resetDayLabel } from './credits-state.js';

export function creditsOutCopy({ model, resetsAt } = {}, { locale, timeZone } = {}) {
  const day = resetDayLabel(resetsAt, { locale, timeZone });
  const picked = model ? String(model) : 'your chosen model';
  return {
    title: day ? `Out of premium credits until ${day}` : 'Out of premium credits',
    detail: `Auto answered this one. Add credits to keep using ${picked}.`,
  };
}

const _SPARK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/></svg>';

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
