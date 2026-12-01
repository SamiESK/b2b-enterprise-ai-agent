'use strict';

/**
 * unreadNote.js — what the model is told about apps and tabs the user selected
 * whose content could not be read: each one, and why (ADR 0032 rule 5: say what
 * could not be read, so the model neither guesses nor invents a reason).
 *
 * 2026-10-28: WhatsApp selected while its window was on another desktop. The
 * note said "Their content could not be read directly, but use their names and
 * titles to answer as best you can". With no reason given, the model answered
 * from an old memory, then said QuickMind was not allowed to read private
 * chats. Nothing blocks it: no window of it was on the current desktop.
 *
 * Descriptive, never orders: it rides in quarantined capture text.
 */

/**
 * @param {Array<{ label: string, tab?: boolean, window?: 'none'|'open'|'unknown', note?: string|null }>} items
 *   `window` is what the window list said: none of the app's windows on the
 *   current desktop, one there, or not known. `note` (a store's own reason, e.g.
 *   WhatsApp without Full Disk Access) wins over it.
 * @returns {string}
 */
function unreadNote(items) {
  const lines = (items || []).map((it) => {
    const name = `"${it.label}"`;
    if (it.note) return `• ${name}: ${it.note}`;
    if (it.tab) return `• Browser tab ${name}: its page could not be read.`;
    if (it.window === 'none') {
      return `• ${name}: running, but none of its windows is on the current desktop (closed, minimised, hidden, or on another desktop), so none of its content could be read. It can be read once a window of it is on this desktop.`;
    }
    if (it.window === 'open') return `• ${name}: its window is on this desktop, but neither its text nor a picture of it could be taken.`;
    return `• ${name}: its content could not be read.`;
  });
  return `[Selected by the user, but NOT read: nothing here is their content.]\n${lines.join('\n')}`;
}

module.exports = { unreadNote };
