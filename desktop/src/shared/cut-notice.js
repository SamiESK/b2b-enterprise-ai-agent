/* ══ AN ANSWER THAT REACHED ITS LENGTH LIMIT ══
 *
 * One answer was at most 8,192 tokens, about 25,000 to 30,000 characters; since
 * the same day it has its model's own room (server/answerRoom.js, 16K to 128K
 * tokens), so this card is rare. One that got there used to stop mid-sentence
 * with nothing to say why. Asked to
 * "say when one was cut, with a way to continue it" (2026-11-09), the server
 * now marks such an answer's done event `cut: true` (server/answerContinue.js),
 * and the strip and the main window put this card under it.
 *
 *   continuable: Continue asks the server for the rest, which streams into
 *     the same answer, so it reads (and renders) as one.
 *   pastePending: the answer was meant to be pasted. A cut one is not (half an
 *     email in someone's draft is worse than none): the card says the whole
 *     answer pastes once it is finished.
 *   not continuable: it stopped inside something it was making (a note, a
 *     reminder): going on would write that out without making it, so the card
 *     says what happened and offers no Continue.
 *   stopped: not the length limit. QuickMind went quiet partway (nothing for
 *     45 s, not even its keep-alive), and the strip gave up on the rest
 *     (src/strip/ipc-handlers.js, 2026-11-09). What was written stays, and the
 *     card says the answer is not whole. No Continue: the answer never reached
 *     the thread the server would go on from.
 *
 * One builder for both surfaces, like credits-out.js, so they cannot drift.
 */

import { escHtml, cardButton } from './action-cards.js';

/** Title and detail for the card. Pure, tested directly. */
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

/**
 * @param {object}   o
 * @param {boolean}  [o.continuable=true]
 * @param {boolean}  [o.pastePending=false]
 * @param {boolean}  [o.stopped=false]  went quiet partway, not cut (no Continue)
 * @param {function} [o.onContinue]  asks for the rest; the card shows it working
 * @returns {HTMLElement} the card, with .qmCutBusy(on) and .qmCutFailed(message)
 */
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
  /** While the rest is being written: the button waits. */
  card.qmCutBusy = (on) => {
    if (!btn) return;
    btn.disabled = !!on;
    btn.textContent = on ? 'Continuing…' : 'Continue';
  };
  /** The continuation failed: say why, and offer it again. */
  card.qmCutFailed = (message) => {
    if (sub) sub.textContent = String(message || "That didn't finish. Try again.");
    card.qmCutBusy(false);
  };
  return card;
}

/** Put a card under an answer (once), and take away the Continue of any other
 *  answer: only the latest one can be continued. */
export function placeCutNotice(answerEl, card, root) {
  if (!answerEl || !card) return null;
  const scope = root || answerEl.ownerDocument;
  try { scope.querySelectorAll('.qm-cut-notice .qm-cut-continue').forEach((b) => b.remove()); } catch { /* no thread to search */ }
  const old = answerEl.querySelector(':scope > .qm-cut-notice');
  if (old) old.remove();
  answerEl.appendChild(card);
  return card;
}

/** Remove every Continue button: a new question was asked, so the answer
 *  above it is no longer the one being continued. */
export function retireCutNotices(root) {
  try { (root || document).querySelectorAll('.qm-cut-notice .qm-cut-continue').forEach((b) => b.remove()); } catch { /* no thread to search */ }
}
