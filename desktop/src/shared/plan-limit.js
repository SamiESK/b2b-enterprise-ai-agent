
import { escHtml, cardButton } from './action-cards.js';

export function isPlanLimitCode(code) {
  return typeof code === 'string' && /^(plan_limit|fair_use)_(ai|dictation|meeting)$/.test(code);
}

export function isUpgradeable(code) {
  return typeof code === 'string' && code.startsWith('plan_limit_');
}

export function nextUtcMidnight(now = new Date()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0));
}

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

export function limitFromMessage(message) {
  const m = String(message || '').match(/\b(?:all|your)\s+(\d+)\s+free\b/i)
         || String(message || '').match(/\blimited to\s+(\d+)\b/i);
  return m ? Number(m[1]) : null;
}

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
