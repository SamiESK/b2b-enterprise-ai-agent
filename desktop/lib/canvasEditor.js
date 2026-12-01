'use strict';

/**
 * canvasEditor.js — is this browser page one of Google's editors, which draw
 * their content on a <canvas>?
 *
 * Google Docs paints the document, Sheets the cells and Slides the slides into
 * canvases. Every way QuickMind reads a page — the page's innerText, Safari's
 * `text of tab`, the macOS Accessibility tree, Windows UIAutomation — then
 * returns the menus, toolbar, outline and sheet tab names AROUND the content,
 * and none of the content, at a length that looks like a real read. 2026-10-27:
 * "read the emails listed in the clips engine tabs" got the tab names and no
 * cells, and no picture either, since the menus were long enough to count as
 * text.
 *
 * So a read of one of these is the page around the content unless the editor's
 * own export answered (macCapture: GDOC_EXPORT_JS, GSHEET_EXPORT_JS), and the
 * caller sends a picture of the window with the note below. Fetching the page's
 * address never helps: the editor's page is built by script, and a private one
 * answers with Google's sign-in page.
 *
 * Pure: known by the page's address, or by its tab/window title when there is
 * no address. Shared by macCapture, screenCapture and commandContext so the
 * platforms cannot disagree about what an editor is.
 */

const KINDS = [
  { kind: 'doc',    path: 'document',     title: /[-–—]\s*Google Docs\s*$/i },
  { kind: 'sheet',  path: 'spreadsheets', title: /[-–—]\s*Google Sheets\s*$/i },
  { kind: 'slides', path: 'presentation', title: /[-–—]\s*Google Slides\s*$/i },
];

/**
 * @param {string|null} url    the page's address, when known
 * @param {string|null} title  its tab title (or window title, browser name removed)
 * @returns {'doc'|'sheet'|'slides'|null}
 */
function canvasEditorKind(url, title) {
  const u = String(url || '');
  for (const k of KINDS) {
    if (u.toLowerCase().startsWith(`https://docs.google.com/${k.path}/`)) return k.kind;
  }
  const t = String(title || '');
  for (const k of KINDS) if (k.title.test(t)) return k.kind;
  return null;
}

// What the text read of an editor is, said to the model when the content itself
// was not read. Descriptive, not imperative: it rides in quarantined capture
// text. "not the document itself" is the phrase the server reads as "not the
// whole document" (server/assistantCapabilities.js screenTextComplete), so an
// edit is never offered from it.
const PAGE_ONLY_NOTES = {
  doc: '(Google Docs paints the document into a canvas, so the text above is the page around it '
    + '(menus, toolbar, outline), not the document itself. Any screenshot attached is the view of the part on screen.)',
  sheet: '(Google Sheets draws the cells on a canvas, so the text above is the page around them '
    + '(menus, toolbar, sheet tab names), not the document itself: no cell was read. '
    + 'Any screenshot attached is the view of the cells on screen.)',
  slides: '(Google Slides draws the slides on a canvas, so the text above is the page around them '
    + '(menus, toolbar, slide list), not the document itself. Any screenshot attached is the view of the slide on screen.)',
};

function pageOnlyNote(kind) {
  return PAGE_ONLY_NOTES[kind] || null;
}

module.exports = { canvasEditorKind, pageOnlyNote };
