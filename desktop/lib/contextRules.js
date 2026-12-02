'use strict';


function pickCurrentScreen({ bareCapture = true, fresh = null, last = null, nowSig = null } = {}) {
  if (bareCapture === false) return null;
  const isCap = (c) => !!c && typeof c === 'object';
  if (isCap(fresh)) return fresh;
  if (isCap(last) && nowSig && last.fgSig && last.fgSig === nowSig) return last;
  return null;
}

function mergeUrlContext({ sc = null, urlText = '', keepScreen = false } = {}) {
  const base = (typeof sc === 'string' && sc.trim()) ? sc : '';
  if (keepScreen) {
    return { sc: base ? `${base}\n\n---\n\n${urlText}` : urlText, dropBareImage: false };
  }
  return { sc: urlText, dropBareImage: true };
}

function withoutUrls(command) {
  return String(command || '').replace(/https?:\/\/[^\s>)"'\]]+/gi, ' ').replace(/\bwww\.[^\s>)"'\]]+/gi, ' ');
}

function screenImagesToSend({ hasAttachment = false, selected = [], bare = null } = {}) {
  const sel = (Array.isArray(selected) ? selected : []).filter(Boolean);
  if (hasAttachment) return sel;
  return bare ? [...sel, bare] : sel;
}

const SCREEN_CONTEXT_OFF_MARKER =
  '[SCREEN CONTEXT OFF: the user turned Screen Context off for this message, so their screen was not captured. '
  + 'If answering needs the screen, tell them to turn Screen Context on; do NOT guess or describe what might be on it.]';
function isContextMarker(sc) {
  return typeof sc === 'string'
    && /^\[(SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF):|^\[QuickMind can't read the screen because macOS |^\[QuickMind can't read tabs in the background in /.test(sc.trim());
}

const _MARKER_LINE_RE = /^\[(?:SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF):[^\n]*\]\s*$|^\[QuickMind can't read (?:the screen because macOS|tabs in the background in) [^\n]*\]\s*$/gm;
function withoutContextMarkers(sc) {
  if (typeof sc !== 'string') return sc;
  return sc.replace(_MARKER_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

function alreadyIncludes(haystack, text) {
  if (typeof haystack !== 'string' || typeof text !== 'string') return false;
  const norm = (v) => v.replace(/\s+/g, ' ').trim();
  const h = norm(haystack), t = norm(text);
  const probe = t.length > 700 ? t.slice(300, 600) : t.slice(Math.floor(t.length / 3), Math.floor(t.length / 3) + 300);
  return !!h && probe.length >= 80 && h.includes(probe);
}

module.exports = { alreadyIncludes, pickCurrentScreen, mergeUrlContext, withoutUrls, screenImagesToSend, isContextMarker, withoutContextMarkers, SCREEN_CONTEXT_OFF_MARKER };
