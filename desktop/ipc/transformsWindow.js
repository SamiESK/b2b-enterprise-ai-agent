const { createAnchoredPopover } = require('./popoverWindow');

const popover = createAnchoredPopover({
  stateKey: 'transformsWindow',
  width: 320,
  defaultHeight: 176,
  minHeight: 60,
  maxHeight: 520,
  gap: 6,
  htmlFile: 'transforms-window.html',
  preloadFile: 'preload-transforms-window.js',
  glassRoot: '#xformRoot',
  glassRadius: 14,
  channels: {
    render: 'xform:open', close: 'xform:close', action: 'xform:action', closed: 'xform:closed',
    wRender: 'xformw:render', wAction: 'xformw:action', wSetHeight: 'xformw:set-height', wDismiss: 'xformw:dismiss',
  },
});

module.exports = { register: popover.register, close: popover.close };
