'use strict';


const path = require('path');

const APP_ICON_PATH = path.join(__dirname, '..', 'assets', 'icons', '1-icon.png');

function notificationIcon() {
  if (process.platform === 'darwin') return undefined;
  try {
    const { nativeImage } = require('electron');
    const file = require('./brand').appImage(APP_ICON_PATH);
    if (!file) return undefined;
    const raw = nativeImage.createFromPath(file);
    return raw.isEmpty() ? undefined : raw.resize({ width: 48, height: 48 });
  } catch {
    return undefined;
  }
}

module.exports = { notificationIcon, APP_ICON_PATH };
