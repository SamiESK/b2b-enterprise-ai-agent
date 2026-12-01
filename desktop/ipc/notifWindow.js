// Native acrylic notification window — the bell's popup.
// An instance of ipc/popoverWindow.js anchored below the overlay's notification
// bell. The overlay (src/overlay/notifications.js) owns all notification
// state/logic and pushes rendered HTML here; clicks are relayed back.
const { createAnchoredPopover } = require('./popoverWindow');

const popover = createAnchoredPopover({
  stateKey: 'notifWindow',
  // One size, open or empty (2026-10-23: "it needs to be larger"): room for
  // the empty state's drawing and the header's menus; the list scrolls.
  width: 420,
  defaultHeight: 520,
  minHeight: 520,
  maxHeight: 520,
  gap: 10,              // clearance below the bell
  htmlFile: 'notif-window.html',
  preloadFile: 'preload-notif-window.js',
  // On Liquid Glass: the page's root and its corner (notif-window.html).
  glassRoot: '#notifRoot.notif-pop',
  glassRadius: 16,
  channels: {
    // overlay ↔ main
    render: 'notif:render', progress: 'notif:progress', close: 'notif:close',
    action: 'notif:action', closed: 'notif:closed',
    // window ↔ main
    wRender: 'notifw:render', wProgress: 'notifw:progress', wAction: 'notifw:action',
    wSetHeight: 'notifw:set-height', wDismiss: 'notifw:dismiss',
  },
});

module.exports = { register: popover.register, close: popover.close };
