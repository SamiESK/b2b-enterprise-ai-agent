// The account menu: what the photo beside the bell opens, in a window of its
// own on the app's glass, as the bell's popup is. An instance of
// ipc/popoverWindow.js anchored below the photo. The overlay
// (src/overlay/account-menu.js) renders the menu and decides what a click
// means; this window shows it and relays the click back.
const { createAnchoredPopover } = require('./popoverWindow');

const popover = createAnchoredPopover({
  stateKey: 'accountWindow',
  width: 340,
  defaultHeight: 400,   // until the page reports its content height
  // Low enough for the shortest menu (a company's, ADR 0037): a floor above
  // the content left an empty band under Sign out.
  minHeight: 120,
  maxHeight: 640,
  gap: 8,               // clearance below the photo
  htmlFile: 'account-window.html',
  preloadFile: 'preload-account-window.js',
  // On Liquid Glass: the page's root and its corner (account-window.html).
  glassRoot: '#acctRoot.acct-pop',
  glassRadius: 16,
  channels: {
    // overlay ↔ main
    render: 'acct:render', close: 'acct:close', action: 'acct:action', closed: 'acct:closed',
    // window ↔ main
    wRender: 'acctw:render', wAction: 'acctw:action', wSetHeight: 'acctw:set-height', wDismiss: 'acctw:dismiss',
  },
});

module.exports = { register: popover.register, close: popover.close };
