const fs = require('fs');
const path = require('path');

// When packaged, __dirname is inside the read-only .asar archive.
// Use Electron's userData path instead, which is always writable.
let LOG_DIR;
try {
  const { app } = require('electron');
  LOG_DIR = app.isPackaged
    ? path.join(app.getPath('userData'), 'logs')
    : path.join(__dirname, '..', 'logs');
} catch {
  LOG_DIR = path.join(__dirname, '..', 'logs');
}
// Containers/PaaS override (ECS task env). File logs are SECONDARY there —
// stdout is the real log stream (CloudWatch) — so an unwritable dir must
// degrade, never block boot: the repo dir is root-owned while the process
// runs as `node` (EACCES took down the first ECS task).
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

// Rotation state — check at most once per configured interval to avoid stat on every write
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

// Write queue — prevents concurrent appends on high-throughput streaming
let writeQueue = Promise.resolve();

function formatEntry(level, category, message) {
  return `[${new Date().toISOString()}] [${level.padEnd(5)}] [${category}] ${message}\n`;
}

function write(level, category, message) {
  const entry = formatEntry(level, category, message);

  // Always write to stdout/stderr so CloudWatch (and any log aggregator) captures all levels.
  // Files are ephemeral on Fargate — stdout is the source of truth in production.
  if (level === 'ERROR' || level === 'WARN') {
    process.stderr.write(entry);
  } else {
    process.stdout.write(entry);
  }

  // Also persist to local file (useful in development and packaged desktop app)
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
