'use strict';

/**
 * contextNotices.js — the desktop's own notices to the model, as they arrive
 * in the `screenContext` field:
 *   "[SCREEN CAPTURE UNAVAILABLE: …]"  — every capture rung came up empty
 *   "[SCREEN CONTEXT OFF: …]"           — the user switched Screen Context off
 *   "[QuickMind can't read the screen because macOS … permission …]"
 *   "[QuickMind can't read tabs in the background in <browser> because …]"
 *                                       — a picked tab, refused by the browser's
 *                                         "Allow JavaScript from Apple Events"
 * (desktop/lib/contextRules.js isContextMarker / withoutContextMarkers.)
 *
 * They are instructions FOR THE MODEL — kept in the prompt — but they are not
 * screen content. Everything that treats screenContext as "what the user is
 * looking at" must use the text WITHOUT them: memory retrieval queries,
 * the lean-mode "is there screen text?" check, the regenerate-a-document
 * source, memory extraction and memory chunks, and the web-search path. A
 * notice counted as screen text switched "reply to this" into lean mode
 * (skipping memory and integrations) and was saved as if the user wrote it.
 * Each notice is one bracketed line, and pinned meeting notes can come first.
 */

const NOTICE_LINE_RE = /^\[(?:SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF):[^\n]*\]\s*$|^\[QuickMind can't read (?:the screen because macOS|tabs in the background in) [^\n]*\]\s*$/gm;

/** screenContext with the desktop's notices removed (strings only; others pass through). */
function withoutNotices(sc) {
  if (typeof sc !== 'string') return sc;
  return sc.replace(NOTICE_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { withoutNotices, NOTICE_LINE_RE };
