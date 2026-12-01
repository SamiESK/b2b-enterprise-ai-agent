'use strict';

/**
 * contextRules.js — the pure decisions inside the screen-context resolver
 * (commandContext.js) and the strip payload builder (ipc/strip.js). Those files
 * need a live Electron main process and cannot be unit-tested; these rules are
 * where the wrong-content bugs actually lived, so they are kept here, pure, and
 * tested (src/overlay/__tests__/screen-context-fixes.test.js).
 */

/**
 * The capture that may be presented to the model as "the user's current
 * screen" when apps are pinned.
 *
 * It used to be whatever sat in state.lastScreenCapture — a global the overlay
 * never clears — with no check of the Screen Context switch. Turn Screen Context
 * off, pin Slack, ask: the Chrome page captured two turns earlier went out
 * labelled "[The user's current screen]". Rules:
 *   · Screen Context off → nothing, ever.
 *   · A capture taken THIS turn → it.
 *   · Otherwise an earlier capture only if it was taken with the same app/tab
 *     in front as now (its signature matches) — it still IS the current screen.
 *   · Anything else is stale → nothing.
 *
 * @param {{ bareCapture?: boolean, fresh?: object|null, last?: object|null, nowSig?: string|null }} o
 * @returns {object|null} a capture object ({ text?, imageBuffer?, mimeType? }) or null
 */
function pickCurrentScreen({ bareCapture = true, fresh = null, last = null, nowSig = null } = {}) {
  if (bareCapture === false) return null;
  const isCap = (c) => !!c && typeof c === 'object';
  if (isCap(fresh)) return fresh;
  if (isCap(last) && nowSig && last.fgSig && last.fgSig === nowSig) return last;
  return null;
}

/**
 * Fold fetched URL pages into the context instead of letting them replace it.
 *
 * `sc = urlContext` used to throw away everything already resolved: "compare
 * this doc with https://…" lost the pinned doc's text (and the current screen's)
 * while its SCREENSHOT still went out, so the model saw a picture of the doc and
 * none of its words. Now:
 *   · keepScreen (apps were pinned, or the command points at the screen on its
 *     own, URL aside) → existing context first, then the pages;
 *   · otherwise the pages ARE the subject → pages only, and the bare-hotkey
 *     screenshot is dropped too (dropBareImage) so no wallpaper rides along.
 *
 * @param {{ sc: string|null, urlText: string, keepScreen: boolean }} o
 * @returns {{ sc: string, dropBareImage: boolean }}
 */
function mergeUrlContext({ sc = null, urlText = '', keepScreen = false } = {}) {
  const base = (typeof sc === 'string' && sc.trim()) ? sc : '';
  if (keepScreen) {
    return { sc: base ? `${base}\n\n---\n\n${urlText}` : urlText, dropBareImage: false };
  }
  return { sc: urlText, dropBareImage: true };
}

/** The command with its URLs removed — for asking "does it point at the screen
 *  apart from the link?" without the link itself counting as a reference. */
function withoutUrls(command) {
  return String(command || '').replace(/https?:\/\/[^\s>)"'\]]+/gi, ' ').replace(/\bwww\.[^\s>)"'\]]+/gi, ' ');
}

/**
 * Which screen images go out alongside images the user attached.
 *
 * The typed path dropped EVERY screenshot the moment an image was pasted, so a
 * pinned visual-only app (Figma) or a pinned display silently vanished — while
 * the voice path had already been fixed to treat an attached image as ADDITIVE.
 * Rules (same as voice):
 *   · no attachment → everything as before;
 *   · attachment → keep what the user explicitly selected (pinned-app
 *     screenshots, the current screen they get WITH pins, pinned displays), drop
 *     only the implicit bare-hotkey screenshot, which next to an attached image
 *     reads as a second subject.
 *
 * @param {{ hasAttachment: boolean, selected: Array, bare: object|null }} o
 *   selected — images from explicit selections; bare — the bare-hotkey image
 * @returns {Array} images to send
 */
function screenImagesToSend({ hasAttachment = false, selected = [], bare = null } = {}) {
  const sel = (Array.isArray(selected) ? selected : []).filter(Boolean);
  if (hasAttachment) return sel;
  return bare ? [...sel, bare] : sel;
}

/**
 * Is this context string only one of our own notices to the model — "could not
 * be captured", "Screen Context is off" — rather than screen content? Those must
 * not be kept as content (next to a URL page), echoed back to the renderer
 * (which replays it as next turn's context: after turning Screen Context back
 * on, the model was still told it was off), or counted as "screen attached"
 * for the history chips.
 */
const SCREEN_CONTEXT_OFF_MARKER =
  '[SCREEN CONTEXT OFF: the user turned Screen Context off for this message, so their screen was not captured. '
  + 'If answering needs the screen, tell them to turn Screen Context on; do NOT guess or describe what might be on it.]';
function isContextMarker(sc) {
  return typeof sc === 'string'
    && /^\[(SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF):|^\[QuickMind can't read the screen because macOS |^\[QuickMind can't read tabs in the background in /.test(sc.trim());
}

/**
 * The context with our notices REMOVED wherever they sit. Pinned meeting notes
 * are prepended to the context, so a notice is not always at the start — and
 * one left inside was echoed back, replayed next turn (the model kept being
 * told Screen Context was off after it was back on) and saved as memory.
 * Each notice is a single bracketed line.
 */
const _MARKER_LINE_RE = /^\[(?:SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF):[^\n]*\]\s*$|^\[QuickMind can't read (?:the screen because macOS|tabs in the background in) [^\n]*\]\s*$/gm;
function withoutContextMarkers(sc) {
  if (typeof sc !== 'string') return sc;
  return sc.replace(_MARKER_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Is `text` already inside `haystack`? Used before prepending "[The user's
 * current screen]" next to pinned apps: when the app in front IS one of the
 * pinned ones, its text was sent twice (doubling tokens and tripping the
 * big-context routing). The two capture paths format differently (headers,
 * whitespace), so compare a normalised probe from the MIDDLE of the text — a
 * prefix check failed in the field. Shared by the typed and voice paths.
 */
function alreadyIncludes(haystack, text) {
  if (typeof haystack !== 'string' || typeof text !== 'string') return false;
  const norm = (v) => v.replace(/\s+/g, ' ').trim();
  const h = norm(haystack), t = norm(text);
  const probe = t.length > 700 ? t.slice(300, 600) : t.slice(Math.floor(t.length / 3), Math.floor(t.length / 3) + 300);
  return !!h && probe.length >= 80 && h.includes(probe);
}

module.exports = { alreadyIncludes, pickCurrentScreen, mergeUrlContext, withoutUrls, screenImagesToSend, isContextMarker, withoutContextMarkers, SCREEN_CONTEXT_OFF_MARKER };
