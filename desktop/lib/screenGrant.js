'use strict';


const { execFile } = require('child_process');

const SCRIPT = `
ObjC.import('CoreGraphics');
function run() {
  try { ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); } catch (e) {}
  try { return $.CGPreflightScreenCaptureAccess() ? 'granted' : 'denied'; } catch (e) { return 'unknown'; }
}
`;

function parseProbe(out) {
  const s = String(out || '').trim();
  if (s === 'granted') return true;
  if (s === 'denied') return false;
  return null;
}

function screenGrantedFresh() {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  return new Promise((resolve) => {
    try {
      execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT], { timeout: 4000 }, (err, stdout) => {
        resolve(err ? null : parseProbe(stdout));
      });
    } catch { resolve(null); }
  });
}

function screenGrantedHere() {
  if (process.platform !== 'darwin') return true;
  try { return require('electron').systemPreferences.getMediaAccessStatus('screen') === 'granted'; }
  catch { return false; }
}

async function reopenNeeded({ platform = process.platform, here = screenGrantedHere, fresh = screenGrantedFresh } = {}) {
  if (platform !== 'darwin' || here()) return false;
  return (await fresh()) === true;
}

module.exports = { screenGrantedFresh, screenGrantedHere, reopenNeeded, parseProbe };
