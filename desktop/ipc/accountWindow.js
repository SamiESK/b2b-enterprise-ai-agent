const { createAnchoredPopover } = require('./popoverWindow');

const popover = createAnchoredPopover({
  stateKey: 'accountWindow',
  width: 340,
  defaultHeight: 400,
  minHeight: 120,
  maxHeight: 640,
  gap: 8,
  htmlFile: 'account-window.html',
  preloadFile: 'preload-account-window.js',
  glassRoot: '#acctRoot.acct-pop',
  glassRadius: 16,
  channels: {
    render: 'acct:render', close: 'acct:close', action: 'acct:action', closed: 'acct:closed',
    wRender: 'acctw:render', wAction: 'acctw:action', wSetHeight: 'acctw:set-height', wDismiss: 'acctw:dismiss',
  },
});

module.exports = { register: popover.register, close: popover.close };
