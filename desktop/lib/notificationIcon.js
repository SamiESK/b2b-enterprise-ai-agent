'use strict';

// notificationIcon.js — the `icon` for a native Notification, per platform.
//
// TWO LOGOS IN ONE NOTIFICATION. The daily brief showed the QuickMind mark on
// the LEFT (correct) and again, large and washed out, on the RIGHT.
//
// macOS does not let an app choose its notification icon: the left badge is
// always the icon of the bundle that posted it, taken from the app bundle. What
// Electron's `icon` option maps to there is the notification's CONTENT IMAGE —
// the attachment slot — which Notification Center renders on the RIGHT. So
// passing the app icon asks for the app's own logo to be shown a second time as
// if it were an attached picture. Nothing is wrong with the image; it is in the
// wrong slot, and the slot cannot be moved.
//
// On Windows `icon` IS the notification's icon and is genuinely needed — without
// it the toast falls back to whatever the shell resolves for the AppUserModelID,
// which in an unpackaged or freshly installed app is often nothing at all.
//
// Hence: undefined on darwin, the real image everywhere else.

const path = require('path');

const APP_ICON_PATH = path.join(__dirname, '..', 'assets', 'icons', '1-icon.png');

/** The image to pass as `new Notification({ icon })`, or undefined on macOS. */
function notificationIcon() {
  if (process.platform === 'darwin') return undefined;
  try {
    const { nativeImage } = require('electron');
    // A company's app shows ITS icon on a toast (lib/brand.js appImage), and
    // none at all rather than QuickMind's when it has neither icon nor logo.
    const file = require('./brand').appImage(APP_ICON_PATH);
    if (!file) return undefined;
    const raw = nativeImage.createFromPath(file);
    return raw.isEmpty() ? undefined : raw.resize({ width: 48, height: 48 });
  } catch {
    return undefined;   // a missing asset must never cost the user the notification
  }
}

module.exports = { notificationIcon, APP_ICON_PATH };
