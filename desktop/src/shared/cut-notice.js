
import { escHtml, cardButton } from './action-cards.js';

export function cutNoticeCopy({ continuable = true, pastePending = false, stopped = false } = {}) {
  if (stopped) {
    return {
      title: 'Stopped before the end',
      detail: 'QuickMind stopped responding partway through this answer. Try again.',
    };
  }
  if (!continuable) {
    return {
      title: 'Stopped at the length limit',
      detail: 'It stopped while it was still making something. Try asking for less at once.',
    };
  }
  return {
    title: 'Stopped at the length limit for one answer',
    detail: pastePending
      ? 'Continue writes the rest here, then pastes the whole answer.'
      : 'Continue writes the rest here.',
  };
}

const _MORE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h12M12 6l6 6-6 6"/></svg>';

export function buildCutNotice({ continuable = true, pastePending = false, stopped = false, onContinue } = {}) {
  const c = cutNoticeCopy({ continuable, pastePending, stopped });
  if (stopped) continuable = false;
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col qmac-limit qm-cut-notice';
  card.setAttribute('role', 'status');
  card.innerHTML =
    `<div class="qmac-crow">` +
      `<span class="qmac-tile qmac-limit-tile">${_MORE_SVG}</span>` +
      `<div class="qmac-cbody">` +
        `<span class="qmac-ctitle">${escHtml(c.title)}</span>` +
        `<span class="qmac-csub">${escHtml(c.detail)}</span>` +
      `</div>` +
    `</div>`;
  const sub = card.querySelector('.qmac-csub');
  let btn = null;
  if (continuable && typeof onContinue === 'function') {
    const foot = document.createElement('div');
    foot.className = 'qmac-limit-foot';
    btn = cardButton({ label: 'Continue', variant: 'pri' });
    btn.classList.add('qmac-limit-cta', 'qm-cut-continue');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      card.qmCutBusy(true);
      try { onContinue(); } catch { card.qmCutFailed("That didn't start. Try again."); }
    });
    foot.appendChild(btn);
    card.appendChild(foot);
  }
  card.qmCutBusy = (on) => {
    if (!btn) return;
    btn.disabled = !!on;
    btn.textContent = on ? 'Continuing…' : 'Continue';
  };
  card.qmCutFailed = (message) => {
    if (sub) sub.textContent = String(message || "That didn't finish. Try again.");
    card.qmCutBusy(false);
  };
  return card;
}

export function placeCutNotice(answerEl, card, root) {
  if (!answerEl || !card) return null;
  const scope = root || answerEl.ownerDocument;
  try { scope.querySelectorAll('.qm-cut-notice .qm-cut-continue').forEach((b) => b.remove()); } catch { }
  const old = answerEl.querySelector(':scope > .qm-cut-notice');
  if (old) old.remove();
  answerEl.appendChild(card);
  return card;
}

export function retireCutNotices(root) {
  try { (root || document).querySelectorAll('.qm-cut-notice .qm-cut-continue').forEach((b) => b.remove()); } catch { }
}
