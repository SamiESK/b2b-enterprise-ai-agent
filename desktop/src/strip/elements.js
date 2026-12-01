/* ══ STRIP ELEMENTS ══ */
export const strip             = document.getElementById('strip');
// The collapsed pill's root container (ported from floating-btn.html) — the
// other top-level view, sibling to #strip. See state-machine.js setViewMode().
export const collapsedView     = document.getElementById('collapsedView');
export const stateLabel        = document.getElementById('stateLabel');
export const timerBar          = document.getElementById('fadeTimer');
export const transcriptSection = document.getElementById('transcriptSection');
export const voiceWave         = document.getElementById('voiceWave');

// Receive height from main and apply via CSS (animated by the transition on .strip)
try {
  window.stripAPI.onApplyHeight((h) => {
    strip.style.height = h + 'px';
  });
} catch {}

export const listenHint        = document.getElementById('listenHint');
export const transcriptInput   = document.getElementById('transcriptInput');
export const commandSection    = document.getElementById('commandSection');
export const cmdInput          = document.getElementById('cmdInput');
export const micBtn            = document.getElementById('micBtn');
export const sendBtn           = document.getElementById('sendBtn');
export const resultSection     = document.getElementById('resultSection');
export const thinkingIndicator = document.getElementById('thinkingIndicator');
export const thinkingLabel     = document.getElementById('thinkingLabel');
export const resultBody        = document.getElementById('resultBody');
export const resultMeta        = document.getElementById('resultMeta');
export const resultPlaceholder = document.getElementById('resultPlaceholder');
export const intentChip        = document.getElementById('intentChip');
export const resultTime        = document.getElementById('resultTime');
export const convThread        = document.getElementById('convThread');
export const actionBar         = document.getElementById('actionBar');

export let _streamingBubbleEl  = null;
export let _streamingThinkRowEl = null;
export let _thinkingTimer      = null;
export let _firstChunkReceived = false;

export function setStreamingBubbleEl(v) { _streamingBubbleEl = v; }
export function setStreamingThinkRowEl(v) { _streamingThinkRowEl = v; }
export function setFirstChunkReceived(v) { _firstChunkReceived = v; }

// Programmatic scroll. The thread scrolls natively: the wheel, the trackpad
// and the scroll bar all move this one position, so there is nothing else to
// keep in step with it.
export function setConvScrollTop(value) {
  convThread.scrollTop = Math.max(0, value);
}

export function _showThinking(label = 'Generating\u2026') {
  thinkingLabel.textContent = 'Thinking\u2026';
  thinkingIndicator.removeAttribute('style');
  thinkingIndicator.classList.add('show');
  clearTimeout(_thinkingTimer);
  _thinkingTimer = setTimeout(() => {
    if (thinkingIndicator.classList.contains('show')) {
      thinkingLabel.textContent = label;
    }
  }, 1800);
}

export function _hideThinking() {
  clearTimeout(_thinkingTimer);
  _thinkingTimer = null;
  thinkingIndicator.classList.remove('show');
  thinkingIndicator.setAttribute('style', 'display:none !important');
  thinkingLabel.textContent = 'Thinking\u2026';
}

// Scrollbar gutter hover — the thread's scrollbar auto-hides and only shows
// while scrolling (.scrolling). Parking the cursor over the right-edge gutter
// should reveal it too (.sb-hover, styled in 05-result.css). 16px ≈ the 10px
// scrollbar plus a little grace so it's easy to hit.
const SB_EDGE_PX = 16;
convThread.addEventListener('mousemove', (e) => {
  const r = convThread.getBoundingClientRect();
  const inGutter = e.clientX >= r.right - SB_EDGE_PX;
  convThread.classList.toggle('sb-hover', inGutter);
});
convThread.addEventListener('mouseleave', () => convThread.classList.remove('sb-hover'));

// Force plain-text copy — prevents background colors from being included
convThread.addEventListener('copy', (e) => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', sel.toString());
});

// NO WHEEL HANDLER OF OUR OWN (2026-11-04). The thread used to cancel every
// wheel event and chase a target of its own (the wheel's delta × 0.75,
// eased 18% a frame). That target was moved only by the wheel, so after the
// scroll bar, the keyboard or a selection drag moved the view, the next wheel
// tick — a trackpad touch as the hand came off the bar — flew back to wherever
// the wheel had last left it: "it won't stop where I let go … it snaps me into
// a section". Measured on the real page: one 4 px tick jumped 593 px in a
// frame. On a Mac it also stacked its easing on macOS's own momentum, which is
// the "fidgety" feel. Native scrolling is what every other app does: macOS
// brings its trackpad momentum, Chromium animates a Windows wheel notch.
// scripts/strip-scroll-probe.js holds both.