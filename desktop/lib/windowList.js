'use strict';

function keepOutOfWindowList(win) {
  if (process.platform !== 'darwin' || !win) return win;
  try { win.excludedFromShownWindowsMenu = true; } catch { }
  return win;
}

module.exports = { keepOutOfWindowList };
