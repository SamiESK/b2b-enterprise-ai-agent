'use strict';


const KINDS = [
  { kind: 'doc',    path: 'document',     title: /[-–—]\s*Google Docs\s*$/i },
  { kind: 'sheet',  path: 'spreadsheets', title: /[-–—]\s*Google Sheets\s*$/i },
  { kind: 'slides', path: 'presentation', title: /[-–—]\s*Google Slides\s*$/i },
];

function canvasEditorKind(url, title) {
  const u = String(url || '');
  for (const k of KINDS) {
    if (u.toLowerCase().startsWith(`https://docs.google.com/${k.path}/`)) return k.kind;
  }
  const t = String(title || '');
  for (const k of KINDS) if (k.title.test(t)) return k.kind;
  return null;
}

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
