'use strict';

/**
 * relaunch.js — app.relaunch that also works in a dev run.
 *
 * Packaged, plain app.relaunch() is correct: execPath IS the app. Unpackaged
 * (`npm start` → `electron .`), the respawned instance is the bare Electron
 * binary and the relative '.' app argument does not reliably survive the
 * relaunch — the user gets Electron's welcome window ("To run a local app,
 * execute the following…") instead of QuickMind. Field-hit by the onboarding
 * "Quit & Reopen" after an Accessibility grant.
 *
 * Fix: in dev, pass the app path ABSOLUTELY (app.getAppPath()) so the new
 * instance loads QuickMind from any cwd, and keep any extra dev flags.
 */

const { app } = require('electron');

function relaunchApp() {
  // Our restart, not the user quitting: a this-run-only sign-in comes back
  // with the app ("Remember me" off, lib/authRemember.js).
  try { require('./authRemember').keepForRestart(); } catch { /* best effort */ }
  if (app.isPackaged) app.relaunch();
  else app.relaunch({ args: [app.getAppPath(), ...process.argv.slice(2)] });
  // A restart WE asked for is a clean exit. app.exit() skips the 'quit' event,
  // which is where the session is stamped clean (main.js), so without this
  // every relaunch counted as a crash toward the backdrop's crash breaker (two
  // in a row turn the glass off). The Windows tray's glass toggle restarts
  // through here.
  try { require('./crashLog').markCleanShutdown(); } catch { /* best effort */ }
  app.exit(0);
}

module.exports = { relaunchApp };
