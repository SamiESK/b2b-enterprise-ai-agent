'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const cluster = require('cluster');
const os      = require('os');

const workerSetting = (process.env.WORKERS || '0').toLowerCase();
const numWorkers = workerSetting === 'auto'
  ? os.cpus().length
  : parseInt(workerSetting, 10) || 0;

if (numWorkers > 1 && cluster.isPrimary) {
  const logger = require('./logger');
  logger.info('server', `Primary process ${process.pid} forking ${numWorkers} workers`);
  for (let i = 0; i < numWorkers; i++) cluster.fork();
  cluster.on('exit', (worker, code) => {
    logger.warn('server', `Worker ${worker.process.pid} exited (code ${code}) — restarting`);
    cluster.fork();
  });
} else {
  _startServer();
}

function _startServer() {

const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN) {
  const { scrubSentryEvent } = require('./sentryScrub');
  Sentry.init({
    dsn:              process.env.SENTRY_DSN,
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE) || 0.1,
    environment:      process.env.NODE_ENV || 'production',
    beforeSend:       scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent,
  });
}

require('./asyncErrors');

const crypto   = require('crypto');
const express  = require('express');
const helmet   = require('helmet');
const cors     = require('cors');
const rateLimit = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const logger   = require('./logger');
const { pool } = require('./db');
const { SERVER } = require('./config');
const { client: redisClient, redisStatus } = require('./redis');

function makeRateLimitStore(prefix) {
  if (!redisClient) return undefined;
  return new RedisStore({ sendCommand: (...args) => redisClient.call(...args), prefix });
}
const { startBackgroundJobs } = require('./jobs');
const authPages = require('./authPages');

const authRoutes          = require('./routes/authRoutes');
const conversationsRouter = require('./routes/conversations');
const settingsRouter      = require('./routes/settings');
const aiRouter            = require('./routes/ai');
const ticketsRouter       = require('./routes/tickets');
const filesRouter         = require('./routes/files');
const memoryRouter        = require('./routes/memory');
const snippetsRouter      = require('./routes/snippets');
const dictionaryRouter    = require('./routes/dictionary');
const notesRouter         = require('./routes/notes');
const quickdotRouter      = require('./routes/quickdot');
const integrationsRouter  = require('./routes/integrations');
const mcpRouter           = require('./routes/mcp');
const aiAppsRouter        = require('./routes/aiApps');
const meetingsRouter      = require('./routes/meetings');
const remindersRouter     = require('./routes/reminders');
const scheduledTasksRouter = require('./routes/scheduledTasks');
const longTasksRouter = require('./routes/longTasks');
const deepgramRouter      = require('./routes/deepgram');
const adminRouter         = require('./routes/admin');
const subscriptionRouter  = require('./routes/subscription');
const billingRouter       = require('./routes/billing');
const dailyBriefRouter    = require('./routes/dailyBrief');
const canvasRouter        = require('./routes/canvas');
const mfaRouter           = require('./routes/mfa');
const aiKeysRouter        = require('./routes/aiKeys');
const enterpriseRouter    = require('./routes/enterprise');
const adminPage           = require('./routes/adminPage');
const licenseRouter       = require('./routes/license');
const agentRouter         = require('./routes/agent');


function validateEnv() {
  const required = {
    OPENROUTER_API_KEY: 'AI responses will not work — all LLM traffic routes through OpenRouter',
  };
  const dbConfigured = process.env.DATABASE_URL || process.env.DB_HOST;
  if (!dbConfigured) {
    required.DATABASE_URL = 'No database connection configured';
  }

  const missing = Object.entries(required).filter(([k]) => !process.env[k]);
  if (missing.length > 0) {
    for (const [key, reason] of missing) {
      console.error(`[STARTUP] FATAL: ${key} is not set — ${reason}`);
    }
    process.exit(1);
  }

  let embeddings;
  try { embeddings = require('./embeddings').embeddingSettings(); }
  catch (e) { console.error(`[STARTUP] FATAL: ${e.message}`); process.exit(1); }
  if (embeddings.provider === 'tei') {
    logger.info('startup', `memory embeddings: ${embeddings.model} on TEI at ${embeddings.url} (${embeddings.dims} numbers a text)`);
  }

  const optional = {
    ...(embeddings.provider === 'voyage'
      ? { VOYAGE_API_KEY: 'memory embeddings disabled — retrieval will fall back to keyword search' }
      : {}),
    SENTRY_DSN:      'error tracking disabled',
  };
  for (const [key, note] of Object.entries(optional)) {
    if (!process.env[key]) logger.warn('startup', `${key} not set — ${note}`);
  }
}


const app  = express();
const PORT = SERVER.port;

app.set('trust proxy', 1);

app.use(helmet());

app.use((req, _res, next) => {
  req.id = crypto.randomUUID();
  next();
});

const { metricsMiddleware, startMetricsSummary, metricsSnapshot } = require('./metrics');
app.use(metricsMiddleware);
startMetricsSummary();

const connectorAuth = require('./routes/connectorAuth');
app.use(connectorAuth.router);
app.use(require('./routes/connectorMcp').router);

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
if (ALLOWED_ORIGINS.length === 0 && process.env.NODE_ENV === 'production') {
  logger.warn('server', 'ALLOWED_ORIGINS is empty in production — CORS will reject all web origins. Set ALLOWED_ORIGINS env var.');
}
const corsError = (msg) => Object.assign(new Error(msg), { status: 403 });

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || origin.startsWith('file://') || origin.startsWith('app://')) return cb(null, true);
    if (ALLOWED_ORIGINS.length === 0) {
      if (process.env.NODE_ENV === 'production') return cb(corsError('CORS: no origins configured'));
      return cb(null, true);
    }
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(corsError(`CORS: origin ${origin} not allowed`));
  },
}));

const { handleStripeWebhook } = require('./routes/stripeWebhook');
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(express.json({ limit: SERVER.bodyLimitJson }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed' && String(err.body || '').trim() === 'null') {
    req.body = {};
    return next();
  }
  return next(err);
});


const authLimiter = rateLimit({
  windowMs:         SERVER.authRateLimitWindowMs,
  max:              SERVER.authRateLimitMax,
  standardHeaders:  true,
  legacyHeaders:    false,
  message:          { error: 'Too many authentication requests, please try again later.' },
  keyGenerator:     (req) => req.ip,
  store:            makeRateLimitStore('rl:auth:'),
  passOnStoreError: true,
});

const apiLimiter = rateLimit({
  windowMs:         SERVER.apiRateLimitWindowMs,
  max:              SERVER.apiRateLimitMax,
  standardHeaders:  true,
  legacyHeaders:    false,
  message:          { error: 'Too many requests, please try again later.' },
  keyGenerator:     (req) => req.headers['authorization'] || req.ip,
  store:            makeRateLimitStore('rl:api:'),
  passOnStoreError: true,
});


app.get('/auth/desktop-callback', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>QuickMind — Signed in</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0d0d0d;color:rgba(255,255,255,0.92);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;}
  .card{text-align:center;max-width:420px;padding:40px;}
  h1{font-size:22px;margin:0 0 10px;}
  p{color:rgba(255,255,255,0.6);margin:0 0 24px;}
  a.btn{display:inline-block;background:#2563EB;color:#fff;text-decoration:none;
        padding:11px 26px;border-radius:999px;font-weight:600;}
</style></head><body>
<div class="card">
  <h1>You're signed in ✓</h1>
  <p>Returning you to QuickMind… You can close this tab.</p>
  <a class="btn" id="open" href="#">Open QuickMind</a>
</div>
<script>
  // Forward the OAuth result (code / error params) to the desktop app.
  var target = 'quickmind://callback' + window.location.search;
  document.getElementById('open').href = target;
  location.href = target; // auto-attempt; the button covers browsers that block it
</script>
</body></html>`);
});

app.get('/auth/signed-in', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(authPages.SIGNED_IN);
});
app.get('/auth/connected', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(authPages.CONNECTED);
});


app.get('/email-templates/recovery', (_req, res) => {
  res.type('html').set('Cache-Control', 'public, max-age=300').send(
    `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
      <h2 style="margin-bottom:8px">Reset your password</h2>
      <p style="color:#6b7280;margin-top:0">Enter the code below in the QuickMind app to choose a new password.</p>
      <div style="font-size:48px;font-weight:700;letter-spacing:12px;text-align:center;margin:32px 0">{{ .Token }}</div>
      <p style="color:#9ca3af;font-size:12px">If you didn't request this, you can safely ignore this email.</p>
    </div>`
  );
});

app.get('/email-templates/confirmation', (_req, res) => {
  res.type('html').set('Cache-Control', 'public, max-age=300').send(
    `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
      <h2 style="margin-bottom:8px">Confirm your email</h2>
      <p style="color:#6b7280;margin-top:0">Enter the code below in the QuickMind app to finish creating your account.</p>
      <div style="font-size:48px;font-weight:700;letter-spacing:12px;text-align:center;margin:32px 0">{{ .Token }}</div>
      <p style="color:#9ca3af;font-size:12px">If you didn't create a QuickMind account, you can safely ignore this email.</p>
    </div>`
  );
});

app.get('/.well-known/security.txt', (_req, res) => {
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  res.set('Cache-Control', 'public, max-age=86400').type('text/plain; charset=utf-8').send([
    'Contact: mailto:security@tryquickmind.com',
    `Expires: ${expires}`,
    'Preferred-Languages: en',
    'Canonical: https://api.tryquickmind.com/.well-known/security.txt',
    '',
  ].join('\n'));
});

app.get('/.well-known/assetlinks.json', (_req, res) => {
  const pkg = process.env.ANDROID_PACKAGE || 'com.quickmind.app';
  const fingerprints = (process.env.ANDROID_CERT_SHA256 || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (fingerprints.length === 0) {
    logger.warn('applinks', 'ANDROID_CERT_SHA256 not set — Android App Links will NOT verify until it is set (add the Play/EAS signing cert SHA-256).');
  }
  res.set('Cache-Control', 'no-store').type('application/json').json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fingerprints },
    },
  ]);
});

app.get('/.well-known/apple-app-site-association', (_req, res) => {
  const teamId   = (process.env.IOS_TEAM_ID || '').trim();
  const bundleId = (process.env.IOS_BUNDLE_ID || 'com.quickmind.ios').trim();
  if (!teamId) {
    logger.warn('applinks', 'IOS_TEAM_ID not set — iOS Universal Links will NOT verify until it is set (Apple Developer Team ID).');
  }
  const appIDs = teamId ? [`${teamId}.${bundleId}`] : [];
  res.set('Cache-Control', 'no-store').type('application/json').json({
    applinks: {
      apps: [],
      details: [
        { appIDs, components: [{ '/': '/oauth/callback*', comment: 'QuickMind OAuth app-link redirect' }] },
      ],
    },
  });
});

app.get('/oauth/callback', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>QuickMind — Finishing up</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0d0d0d;color:rgba(255,255,255,0.92);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;}
  .card{text-align:center;max-width:420px;padding:40px;}
  h1{font-size:22px;margin:0 0 10px;}
  p{color:rgba(255,255,255,0.6);margin:0 0 24px;}
  a.btn{display:inline-block;background:#2563EB;color:#fff;text-decoration:none;
        padding:11px 26px;border-radius:999px;font-weight:600;}
</style></head><body>
<div class="card">
  <h1>Return to QuickMind to finish connecting</h1>
  <p>If QuickMind didn't open automatically, tap the button. You can close this tab afterward.</p>
  <a class="btn" id="open" href="#">Open QuickMind</a>
</div>
<script>
  // Best-effort: hand the OAuth result to the app via its custom scheme. The app
  // matches the state and finalizes over its authenticated session — this page
  // never sees or stores any token.
  var target = 'quickmind://oauth-callback' + window.location.search;
  document.getElementById('open').href = target;
  location.href = target;
</script>
</body></html>`);
});

app.use('/api/auth',          authLimiter, authRoutes);
app.use('/api/conversations', apiLimiter,  conversationsRouter);
app.use('/api/settings',      apiLimiter,  settingsRouter);
app.use('/api/ai',            apiLimiter,  aiRouter);
app.use('/api/tickets',       apiLimiter,  ticketsRouter);
app.use('/api/files',         apiLimiter,  filesRouter);
app.use('/api/memory',        apiLimiter,  memoryRouter);
app.use('/api/snippets',      apiLimiter,  snippetsRouter);
app.use('/api/dictionary',    apiLimiter,  dictionaryRouter);
app.use('/api/notes',         apiLimiter,  notesRouter);
app.use('/api/quickdot',      apiLimiter,  quickdotRouter);
app.use('/api/integrations',  apiLimiter,  integrationsRouter);
app.use('/api/mcp',           apiLimiter,  mcpRouter);
app.use('/api/agent',         apiLimiter,  agentRouter);
app.use('/api/ai-apps',       apiLimiter,  aiAppsRouter);
app.use('/api/connector',     apiLimiter,  connectorAuth.api);
app.use('/api/meetings',     apiLimiter,  meetingsRouter);
app.use('/api/reminders',    apiLimiter,  remindersRouter);
app.use('/api/tasks',        apiLimiter,  scheduledTasksRouter);
app.use('/api/long-tasks',   apiLimiter,  longTasksRouter);
app.use('/api/deepgram',     apiLimiter,  deepgramRouter);
app.use('/api/admin',        apiLimiter,  adminRouter);
app.use('/api/subscription', apiLimiter,  subscriptionRouter);
app.use('/api/billing',      apiLimiter,  billingRouter);
app.use('/api/daily-brief',  apiLimiter,  dailyBriefRouter);
app.use('/api/canvas',       apiLimiter,  canvasRouter);
app.use('/api/mfa',          apiLimiter,  mfaRouter);
app.use('/api/ai-keys',      apiLimiter,  aiKeysRouter);
app.use('/api/enterprise/admin-page', apiLimiter, adminPage.api);
app.use('/api/enterprise',   apiLimiter,  enterpriseRouter);
app.use(adminPage.site);
app.use('/api/license',      authLimiter, licenseRouter);

const healthLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' },
  keyGenerator: (req) => req.ip,
  store: makeRateLimitStore('rl:health:'),
  passOnStoreError: true,
});
const BUILD_COMMIT = (process.env.GIT_COMMIT || 'unknown').slice(0, 7);
const BUILD_VERSION = (() => {
  try { return require('../package.json').version || 'unknown'; } catch { return 'unknown'; }
})();
logger.info('server', `build ${BUILD_VERSION} (${BUILD_COMMIT})`);
adminPage.setBuild({ commit: BUILD_COMMIT, version: BUILD_VERSION });

for (const [route, file, type] of [
  ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
  ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
  ['/quickmind-icon-512.png', 'quickmind-icon-512.png', 'image/png'],
]) {
  app.get(route, (_req, res) => {
    res.set({ 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' }).type(type)
      .sendFile(require('path').join(__dirname, 'assets', file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });
}

app.get('/health', healthLimiter, async (_req, res) => {
  const build = { commit: BUILD_COMMIT, version: BUILD_VERSION };
  const redis = redisStatus();
  try {
    await pool.query('SELECT 1');
    const license = require('./onpremLicense').status();
    res.json({ status: 'ok', app: 'QuickMind', ...build, ts: new Date().toISOString(), db: 'ok', redis, metrics: metricsSnapshot(), ...(license ? { license } : {}) });
  } catch (err) {
    logger.error('health', `DB check failed: ${err.message}`);
    res.status(503).json({ status: 'degraded', app: 'QuickMind', ...build, ts: new Date().toISOString(), db: 'error', redis, metrics: metricsSnapshot() });
  }
});

if (process.env.SENTRY_DSN) {
  app.use(Sentry.expressErrorHandler());
}

app.use((err, req, res, _next) => {
  if (err && err.byok) {
    logger.warn('server', `[${req.id}] ${req.method} ${req.path} → 409: ${err.code}`);
    return res.status(409).json({ error: err.message, code: err.code });
  }
  const status = err.status || err.statusCode || 500;
  const line = `[${req.id}] ${req.method} ${req.path} → ${status}: ${err.message}`;
  if (status >= 500) logger.error('server', line);
  else logger.warn('server', line);
  const message = status < 500 ? (err.message || 'Bad request') : 'Internal server error';
  res.status(status).json({ error: message });
});


let httpServer;

async function shutdown(signal) {
  logger.info('server', `${signal} received — shutting down gracefully`);
  let tasksDrained = Promise.resolve();
  try { tasksDrained = require('./scheduledTaskRunner').stopScheduledTaskRunner(); } catch {}
  let longDrained = Promise.resolve();
  try { longDrained = require('./longTaskRunner').stopLongTaskRunner(); } catch {}
  httpServer.close(async () => {
    try {
      await Promise.race([tasksDrained.then(() => longDrained), new Promise((r) => setTimeout(r, 12_000).unref())]);
      await require('./usageLedger').drain(2_000);
      await pool.end();
      logger.info('server', 'DB pool closed — process exiting');
    } catch (err) {
      logger.error('server', `Error closing DB pool: ${err.message}`);
    }
    process.exit(0);
  });

  setTimeout(() => {
    logger.error('server', 'Graceful shutdown timed out — forcing exit');
    process.exit(1);
  }, 15_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

async function start() {
  validateEnv();

  const isDeployed = Boolean(process.env.ECS_CONTAINER_METADATA_URI_V4);
  const mayMigrate = isDeployed || process.env.RUN_MIGRATIONS === 'true';
  try {
    if (mayMigrate) {
      const { runMigrations } = require('./migrations');
      await runMigrations();
    } else {
      logger.warn('server',
        'Skipping migrations — not running as the deployed ECS task. Set RUN_MIGRATIONS=true ' +
        'to run them against whatever DATABASE_URL points at (through the bastion tunnel, ' +
        'that is production).');
    }
  } catch (err) {
    logger.error('server', `Migration failed: ${err.message}`);
    process.exit(1);
  }

  try { await require('./onpremLicense').start(); } catch (e) { logger.error('license', `license start failed: ${e.message}`); }

  httpServer = app.listen(PORT, '0.0.0.0', () => {
    logger.info('server', `QuickMind API listening on port ${PORT}`);
    startBackgroundJobs();
    if (mayMigrate) require('./textNormalize').buildSearchIndexesInBackground();
    require('./scheduledTaskRunner').startScheduledTaskRunner();
    require('./longTaskRunner').startLongTaskRunner();
    try { require('./openrouterClient').prewarmConnection(); } catch {}
  });
  const ALB_IDLE_S = parseInt(process.env.ALB_IDLE_TIMEOUT_S, 10) || 180;
  httpServer.keepAliveTimeout = (ALB_IDLE_S + 5) * 1000;
  httpServer.headersTimeout = (ALB_IDLE_S + 6) * 1000;
}

start();

}
