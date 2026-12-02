const fs = require('fs');
const path = require('path');

let LOG_DIR;
try {
  const { app } = require('electron');
  LOG_DIR = app.isPackaged
    ? path.join(app.getPath('userData'), 'logs')
    : path.join(__dirname, '..', 'logs');
} catch {
  LOG_DIR = path.join(__dirname, '..', 'logs');
}
if (process.env.LOG_DIR) LOG_DIR = process.env.LOG_DIR;
try {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
} catch {
  LOG_DIR = path.join(require('os').tmpdir(), 'quickmind-logs');
  fs.mkdirSync(LOG_DIR, { recursive: true });
}
const LOG_FILE = path.join(LOG_DIR, 'app.log');
const { LOGGING } = require('./config');
const MAX_LOG_SIZE = LOGGING.maxFileSizeBytes;

let lastRotationCheck = 0;
const ROTATION_INTERVAL_MS = LOGGING.rotationIntervalMs;

function rotateIfNeeded(cb) {
  const now = Date.now();
  if (now - lastRotationCheck < ROTATION_INTERVAL_MS) return cb();
  lastRotationCheck = now;

  fs.stat(LOG_FILE, (err, stats) => {
    if (err || !stats || stats.size <= MAX_LOG_SIZE) return cb();
    const rotatedPath = LOG_FILE + '.old';
    fs.unlink(rotatedPath, () => {
      fs.rename(LOG_FILE, rotatedPath, () => cb());
    });
  });
}

let writeQueue = Promise.resolve();

function formatEntry(level, category, message) {
  return `[${new Date().toISOString()}] [${level.padEnd(5)}] [${category}] ${message}\n`;
}

function write(level, category, message) {
  const entry = formatEntry(level, category, message);

  if (level === 'ERROR' || level === 'WARN') {
    process.stderr.write(entry);
  } else {
    process.stdout.write(entry);
  }

  writeQueue = writeQueue.then(() => new Promise((resolve) => {
    rotateIfNeeded(() => {
      fs.appendFile(LOG_FILE, entry, () => resolve());
    });
  }));
}

const logger = {
  info:  (category, message) => write('INFO',  category, message),
  warn:  (category, message) => write('WARN',  category, message),
  error: (category, message) => write('ERROR', category, message),
  debug: (category, message) => write('DEBUG', category, message),
};

module.exports = logger;
