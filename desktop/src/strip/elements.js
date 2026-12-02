export const strip             = document.getElementById('strip');
export const collapsedView     = document.getElementById('collapsedView');
export const stateLabel        = document.getElementById('stateLabel');
export const timerBar          = document.getElementById('fadeTimer');
export const transcriptSection = document.getElementById('transcriptSection');
export const voiceWave         = document.getElementById('voiceWave');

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

const SB_EDGE_PX = 16;
convThread.addEventListener('mousemove', (e) => {
  const r = convThread.getBoundingClientRect();
  const inGutter = e.clientX >= r.right - SB_EDGE_PX;
  convThread.classList.toggle('sb-hover', inGutter);
});
convThread.addEventListener('mouseleave', () => convThread.classList.remove('sb-hover'));

convThread.addEventListener('copy', (e) => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', sel.toString());
});

