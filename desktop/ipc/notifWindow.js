const { createAnchoredPopover } = require('./popoverWindow');

const popover = createAnchoredPopover({
  stateKey: 'notifWindow',
  width: 420,
  defaultHeight: 520,
  minHeight: 520,
  maxHeight: 520,
  gap: 10,
  htmlFile: 'notif-window.html',
  preloadFile: 'preload-notif-window.js',
  glassRoot: '#notifRoot.notif-pop',
  glassRadius: 16,
  channels: {
    render: 'notif:render', progress: 'notif:progress', close: 'notif:close',
    action: 'notif:action', closed: 'notif:closed',
    wRender: 'notifw:render', wProgress: 'notifw:progress', wAction: 'notifw:action',
    wSetHeight: 'notifw:set-height', wDismiss: 'notifw:dismiss',
  },
});

module.exports = { register: popover.register, close: popover.close };
