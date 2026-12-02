'use strict';


const { app } = require('electron');

function relaunchApp() {
  try { require('./authRemember').keepForRestart(); } catch { }
  if (app.isPackaged) app.relaunch();
  else app.relaunch({ args: [app.getAppPath(), ...process.argv.slice(2)] });
  try { require('./crashLog').markCleanShutdown(); } catch { }
  app.exit(0);
}

module.exports = { relaunchApp };
