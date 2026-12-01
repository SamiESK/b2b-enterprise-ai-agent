// Native acrylic Transforms menu — the Notes editor's popover, as an instance
// of ipc/popoverWindow.js anchored below the Transforms button.
//
// It used to be a position:fixed div inside the overlay. Two ancestors there
// (.app's backdrop-filter, .view.active's retained transform) made it not
// viewport-relative AND clipped it at the Notes view's edge, and its CSS glass
// could only imitate the acrylic. As its own window it has neither problem and
// wears the same material as the strip.
//
// The overlay draws the menu (src/overlay/notes.js transformsMenuHtml): the
// three built-ins, the user's own transforms (their QuickDot prompts, one list
// with QuickDot's), and "New transform". It sends the anchor and that HTML,
// and receives the chosen row. The window is wider than the three-row menu it
// was (240) to fit a name and its instruction, and taller, scrolling past the
// cap (transforms-window.html).
const { createAnchoredPopover } = require('./popoverWindow');

const popover = createAnchoredPopover({
  stateKey: 'transformsWindow',
  width: 320,
  defaultHeight: 176,   // three rows; the window sizes itself to content on load
  minHeight: 60,
  maxHeight: 520,
  gap: 6,
  htmlFile: 'transforms-window.html',
  preloadFile: 'preload-transforms-window.js',
  // On Liquid Glass: the page's root and its corner (transforms-window.html).
  glassRoot: '#xformRoot',
  glassRadius: 14,
  channels: {
    // overlay ↔ main
    render: 'xform:open', close: 'xform:close', action: 'xform:action', closed: 'xform:closed',
    // window ↔ main
    wRender: 'xformw:render', wAction: 'xformw:action', wSetHeight: 'xformw:set-height', wDismiss: 'xformw:dismiss',
  },
});

module.exports = { register: popover.register, close: popover.close };
