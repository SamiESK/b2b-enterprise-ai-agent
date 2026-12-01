'use strict';
const { exec } = require('child_process');
const path = require('path');

const filePath = path.resolve(__dirname, '..', 'tests', 'renderer-harness.html');

const cmd = process.platform === 'win32'
  ? `start "" "${filePath}"`
  : process.platform === 'darwin'
  ? `open "${filePath}"`
  : `xdg-open "${filePath}"`;

exec(cmd, (err) => {
  if (err) console.error('Could not open harness:', err.message);
  else console.log('Opened:', filePath);
});
