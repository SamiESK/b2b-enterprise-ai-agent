'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

// ── Clustering — fork workers to utilise all CPU cores ────────────────────────
// Set WORKERS=auto to fork one worker per CPU, or WORKERS=N for a fixed count.
// Default (unset or '0'): single-process mode for local dev / small deployments.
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
  // Primary doesn't run Express — only workers handle requests
} else {
  // Single-process mode OR worker process — run the server
  _startServer();
}

function _startServer() {

// ── Sentry — must initialise before any other require ─────────────────────────
const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN) {
  // No request bodies, cookies or credential headers ever leave in a report:
  // a body can hold a user's own AI key (sentryScrub.js, ADR 0022).
  const { scrubSentryEvent } = require('./sentryScrub');
  Sentry.init({
    dsn:              process.env.SENTRY_DSN,
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE) || 0.1,
    environment:      process.env.NODE_ENV || 'production',
    beforeSend:       scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent,
  });
}

// Express 4 drops a rejected async handler on the floor — a validation throw
// at the top of a route (V.str on an oversized note body) crashed the process
// or hung the request instead of answering 400. Patched before any router.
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

// Returns a Redis-backed store when Redis is available, undefined otherwise (falls back to in-memory).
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
const deepgramRouter      = require('./routes/deepgram');
const adminRouter         = require('./routes/admin');
const subscriptionRouter  = require('./routes/subscription');
const billingRouter       = require('./routes/billing');
const dailyBriefRouter    = require('./routes/dailyBrief');
const mfaRouter           = require('./routes/mfa');
const aiKeysRouter        = require('./routes/aiKeys');
// A company's own app and people (ADR 0037): sign-in by code, invitations, brand.
const enterpriseRouter    = require('./routes/enterprise');
const licenseRouter       = require('./routes/license');
// QuickMind Assistant's looking and clicking (ADR 0025): one look per call.
const agentRouter         = require('./routes/agent');

// ── Environment validation ────────────────────────────────────────────────────
// Fail fast with a clear message if critical env vars are missing.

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

  // The embedding settings, checked now: a provider QuickMind does not know or
  // a size pgvector cannot index stops the boot with its sentence (ADR 0046).
  let embeddings;
  try { embeddings = require('./embeddings').embeddingSettings(); }
  catch (e) { console.error(`[STARTUP] FATAL: ${e.message}`); process.exit(1); }
  if (embeddings.provider === 'tei') {
    logger.info('startup', `memory embeddings: ${embeddings.model} on TEI at ${embeddings.url} (${embeddings.dims} numbers a text)`);
  }

  // Warn about optional but important vars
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

// ── Express app ───────────────────────────────────────────────────────────────

const app  = express();
const PORT = SERVER.port;

// ── Proxy trust — required when running behind a load balancer ────────────────
// Without this, req.ip is always the load-balancer IP and IP-based rate limiting
// becomes a single shared bucket for ALL users, making it trivially bypassable.
// '1' means trust exactly one proxy hop (the ALB in front of the ECS tasks).
app.set('trust proxy', 1);

// ── Security headers ──────────────────────────────────────────────────────────
app.use(helmet());

// ── Request ID — threads through logs for traceability ───────────────────────
app.use((req, _res, next) => {
  req.id = crypto.randomUUID();
  next();
});

// ── Ops counters — one summary log line per minute of traffic ────────────────
const { metricsMiddleware, startMetricsSummary, metricsSnapshot } = require('./metrics');
app.use(metricsMiddleware);
startMetricsSummary();

// ── Hosted Claude connector (ADR 0015) ────────────────────────────────────────
// BEFORE CORS on purpose: the sign-in page posts to its own origin, and /mcp is
// called server-to-server by Claude; both parse their own bodies and validate
// Origin themselves. Neither ever sets a CORS header.
const connectorAuth = require('./routes/connectorAuth');
app.use(connectorAuth.router);
app.use(require('./routes/connectorMcp').router);

// ── CORS ──────────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
if (ALLOWED_ORIGINS.length === 0 && process.env.NODE_ENV === 'production') {
  logger.warn('server', 'ALLOWED_ORIGINS is empty in production — CORS will reject all web origins. Set ALLOWED_ORIGINS env var.');
}
// A disallowed origin is the caller's problem, not ours. A bare Error reaches
// the handler below with no status and defaults to 500, which counts internet
// background noise (WordPress scanners hit / and /wp-json all day) as server
// errors and buries real 5xx in the metrics.
const corsError = (msg) => Object.assign(new Error(msg), { status: 403 });

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || origin.startsWith('file://') || origin.startsWith('app://')) return cb(null, true);
    if (ALLOWED_ORIGINS.length === 0) {
      // No whitelist configured: allow in dev, block in production
      if (process.env.NODE_ENV === 'production') return cb(corsError('CORS: no origins configured'));
      return cb(null, true);
    }
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(corsError(`CORS: origin ${origin} not allowed`));
  },
}));

// ── Stripe webhook — MUST be before express.json (needs the raw body to verify
//    the signature). Mounted directly on the app with a raw parser for this path.
const { handleStripeWebhook } = require('./routes/stripeWebhook');
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

// ── Body parsing ──────────────────────────────────────────────────────────────
app.use(express.json({ limit: SERVER.bodyLimitJson }));
// A body of exactly `null` means "no body". Installed desktop builds sent one
// (apiClient stringified a null argument), and the strict parser above
// answers it with a 400 — so Disconnect failed with "Unexpected token 'n',
// "null" is not valid JSON". Treat it as empty and carry on; every other
// malformed body still fails as before.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed' && String(err.body || '').trim() === 'null') {
    req.body = {};
    return next();
  }
  return next(err);
});

// ── Rate limiting ─────────────────────────────────────────────────────────────

// passOnStoreError on every limiter: the rate limiter is the ONE gate that
// fails OPEN (CLAUDE.md invariant — it's a backstop, not a quota). Without
// it, a Redis that dies AFTER boot (or an unreachable REDIS_URL that gives
// up its bounded retries) makes the RedisStore throw on every request and
// the whole API 500s — including /health, which recycles healthy tasks.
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

// ── Routes ────────────────────────────────────────────────────────────────────

// Desktop OAuth landing page. Social sign-in used to redirect the browser
// STRAIGHT to quickmind://callback — the OS hands that to the app (sign-in
// works) but the tab is left loading a protocol it can't render, spinning
// forever. Supabase now redirects HERE instead: this static page forwards the
// query string to the app's protocol handler and tells the human they're done.
// Static HTML + client-side forwarding only — nothing from the query is ever
// server-rendered, so there's no reflection surface.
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

// Desktop loopback landing pages. The sign-in listener on 127.0.0.1:43110 used
// to render the confirmation itself, which put the app's own plumbing in the
// address bar at its most trust-sensitive moment. It redirects here instead.
//
// PUBLIC and input-free by construction: no query, param or header is read, so
// unlike /auth/desktop-callback above there is not even a forwarding surface.
// Registered here, before the /api routers, so no auth middleware sees them.
app.get('/auth/signed-in', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(authPages.SIGNED_IN);
});
app.get('/auth/connected', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(authPages.CONNECTED);
});

// ── Mobile HTTPS App Links / Universal Links (OAuth Option B) ─────────────────
// A confidential Web OAuth client rejects custom-scheme redirects (quickmind://)
// but accepts an https redirect. We point the mobile OAuth redirect at
// https://<this host>/oauth/callback and host the platform association files so
// the OS routes that URL straight into the app, which then finalizes through the
// AUTHENTICATED POST /api/integrations/complete. These three routes MUST be
// PUBLIC (no auth) and are registered here — before the /api routers and outside
// any auth middleware — so the OS/verifier can fetch them anonymously. All values
// are env-driven; nothing secret is hard-coded.

// GoTrue's password-reset email body.
//
// PUBLIC AND ANONYMOUS BY NECESSITY: GoTrue fetches this over HTTP at send time
// (internal/mailer/templatemailer) and has no credentials for us. It is a static
// Go template with no user data in it, so there is nothing here to protect.
//
// WHY IT EXISTS AT ALL. GoTrue's built-in recovery mail sends
// `{{ .ConfirmationURL }}` — a magic link. Our clients do not consume a link;
// they ask the user to type a code (desktop/onboarding.js OTP_LEN = 8) and post
// it to /auth/v1/verify. The one-time code is exposed to the template as
// `{{ .Token }}`, so overriding the body is the whole fix. Its LENGTH is
// GOTRUE_MAILER_OTP_LENGTH, which must stay equal to OTP_LEN or the app renders
// the wrong number of boxes for the code it is sent.
//
// Deliberately mirrors the signup code email in server/otp.js: same wording,
// same 48px letter-spaced numerals. Those two mails are the only ones a user
// ever gets from us, and they arrive minutes apart during a password reset.
//
// A failure here is not fatal — GoTrue caches the last good body and falls back
// to its own default (the link) if this endpoint is unreachable.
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

// Signup confirmation — same reasoning as /email-templates/recovery above, and
// it should have been built alongside it. It wasn't, and the gap was invisible
// for a stretch because the desktop client's EMAIL_VERIFICATION switch was off
// (desktop/onboarding.js): with confirmation mail never actually sent to a real
// signup, nobody hit GoTrue's UNCUSTOMIZED default template — a bare
// {{ .ConfirmationURL }} link with no visible code anywhere in the email, and
// the link 404s besides (it points at this API's bare hostname + /verify,
// which is the GoTrue mount path *without* the /auth/v1 prefix the load
// balancer needs to route it to GoTrue rather than here). Once
// EMAIL_VERIFICATION was turned back on, a real signup hit exactly that: an
// email with nothing to type in and a dead link. Wired the same way as
// recovery — GOTRUE_MAILER_TEMPLATES_CONFIRMATION in infra/terraform/gotrue.tf.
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

// RFC 9116 security.txt — where a researcher who finds something sends it.
// security@ is a Cloudflare Email Routing address (2026-09-09); the Expires
// field is REQUIRED by the RFC and scanners flag a missing or past one, so it
// rolls forward a year from whenever the process started — never stale
// while the API is deployed at least yearly, which it is.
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

// Android App Links verification file.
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

// iOS Universal Links association file. Apple REQUIRES Content-Type
// application/json and NO file extension on the path — hence the extension-less
// route below served as JSON.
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

// Fallback page for /oauth/callback when the OS did NOT intercept the App Link
// (desktop browser, app not installed, or verification not yet propagated). It
// is UNAUTHENTICATED and MUST NOT complete OAuth itself — it only best-effort
// deep-links into the app via the custom scheme with the query string preserved,
// so the app can finalize through the authenticated /complete endpoint. Static
// HTML + client-side forwarding only; the query is never server-rendered.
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
app.use('/api/deepgram',     apiLimiter,  deepgramRouter);
app.use('/api/admin',        apiLimiter,  adminRouter);
app.use('/api/subscription', apiLimiter,  subscriptionRouter);
app.use('/api/billing',      apiLimiter,  billingRouter);
app.use('/api/daily-brief',  apiLimiter,  dailyBriefRouter);
app.use('/api/mfa',          apiLimiter,  mfaRouter);
app.use('/api/ai-keys',      apiLimiter,  aiKeysRouter);
app.use('/api/enterprise',   apiLimiter,  enterpriseRouter);
app.use('/api/license',      authLimiter, licenseRouter);

// ── Health check — verifies DB connectivity, not just process liveness ────────
const healthLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' },
  keyGenerator: (req) => req.ip,
  store: makeRateLimitStore('rl:health:'),
  passOnStoreError: true,   // /health must NEVER 500 because Redis died
});
// Which build is actually serving. GIT_COMMIT is baked into the image by the
// Dockerfile (see infra/scripts/deploy.sh), so one probe answers "did my deploy
// land" — which nothing could answer before: the only way to tell a shipped fix
// from an unshipped one was to go and feel for the behaviour. The deploy
// workflow asserts /health reports the commit it just pushed.
const BUILD_COMMIT = (process.env.GIT_COMMIT || 'unknown').slice(0, 7);
const BUILD_VERSION = (() => {
  try { return require('../package.json').version || 'unknown'; } catch { return 'unknown'; }
})();
logger.info('server', `build ${BUILD_VERSION} (${BUILD_COMMIT})`);

// The icons for whatever shows api.tryquickmind.com by its favicon — Claude
// does, in Customize → Connectors — and the directory listing's custom icon
// URL (the 512). All three, like the `initialize` icons in
// routes/connectorMcp.js, are the white brain alone on transparent
// (brand/quickmind-mark-white-512.png): Claude draws its own tile behind
// them. This host serves nothing else, so the tile the app and the website
// use (scripts/brand-tile.js) is not wanted here.
for (const [route, file, type] of [
  ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
  ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
  ['/quickmind-icon-512.png', 'quickmind-icon-512.png', 'image/png'],   // the directory listing's icon URL (brand/quickmind-mark-white-512.png)
]) {
  app.get(route, (_req, res) => {
    // helmet() sends Cross-Origin-Resource-Policy: same-origin on everything,
    // which stops claude.ai (and any site) from showing these as <img> — the
    // directory preview fell back to a letter. Public brand images only.
    res.set({ 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' }).type(type)
      .sendFile(require('path').join(__dirname, 'assets', file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });
}

app.get('/health', healthLimiter, async (_req, res) => {
  const build = { commit: BUILD_COMMIT, version: BUILD_VERSION };
  // Whether the shared-state path is live. Running more than one task is only
  // correct when this reads 'shared' (server/redis.js) — and because the
  // in-memory fallback is deliberately silent, the logs cannot tell you.
  const redis = redisStatus();
  try {
    await pool.query('SELECT 1');
    const license = require('./onpremLicense').status();
    res.json({ status: 'ok', app: 'QuickMind', ...build, ts: new Date().toISOString(), db: 'ok', redis, metrics: metricsSnapshot(), ...(license ? { license } : {}) });
  } catch (err) {
    logger.error('health', `DB check failed: ${err.message}`);
    // Still reports the build: a degraded server you cannot identify is worse
    // than a degraded server you can.
    res.status(503).json({ status: 'degraded', app: 'QuickMind', ...build, ts: new Date().toISOString(), db: 'error', redis, metrics: metricsSnapshot() });
  }
});

// ── Sentry error handler (must be before custom error handler) ────────────────
if (process.env.SENTRY_DSN) {
  app.use(Sentry.expressErrorHandler());
}

// ── Global error handler ──────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  // A problem with the user's own AI key (ADR 0022) is theirs to fix: its code
  // and its own sentence, not a generic 500.
  if (err && err.byok) {
    logger.warn('server', `[${req.id}] ${req.method} ${req.path} → 409: ${err.code}`);
    return res.status(409).json({ error: err.message, code: err.code });
  }
  const status = err.status || err.statusCode || 500;
  // 4xx is the caller being wrong; reserve ERROR for our own failures so the
  // level stays a usable filter.
  const line = `[${req.id}] ${req.method} ${req.path} → ${status}: ${err.message}`;
  if (status >= 500) logger.error('server', line);
  else logger.warn('server', line);
  const message = status < 500 ? (err.message || 'Bad request') : 'Internal server error';
  res.status(status).json({ error: message });
});

// ── Graceful shutdown ─────────────────────────────────────────────────────────
// On SIGTERM (ECS draining the task during a deploy) or SIGINT (Ctrl+C): stop
// accepting new connections, wait for in-flight requests to finish, then close
// the DB pool.

let httpServer;

async function shutdown(signal) {
  logger.info('server', `${signal} received — shutting down gracefully`);
  // No new task runs (ADR 0023). One already running gets 8s to be recorded,
  // and what is still running then is handed back, still due, for the next
  // process: before the pool closes, because handing back is a write.
  let tasksDrained = Promise.resolve();
  try { tasksDrained = require('./scheduledTaskRunner').stopScheduledTaskRunner(); } catch {}
  httpServer.close(async () => {
    try {
      await Promise.race([tasksDrained, new Promise((r) => setTimeout(r, 12_000).unref())]);
      await pool.end();
      logger.info('server', 'DB pool closed — process exiting');
    } catch (err) {
      logger.error('server', `Error closing DB pool: ${err.message}`);
    }
    process.exit(0);
  });

  // Force exit if shutdown hangs longer than 15s
  setTimeout(() => {
    logger.error('server', 'Graceful shutdown timed out — forcing exit');
    process.exit(1);
  }, 15_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

// ── Startup ───────────────────────────────────────────────────────────────────
async function start() {
  validateEnv();

  // Run DB migrations before accepting traffic — safe to run on every startup
  // (all statements are idempotent: IF NOT EXISTS / DO NOTHING).
  //
  // But only against a database this process is supposed to own. A laptop
  // pointed at production through an SSM tunnel looks exactly like localhost in
  // the URL, so `npm start` would silently apply whatever migrations happen to
  // be in the working tree to the live database. Deployed tasks (NODE_ENV=
  // told to, via RUN_MIGRATIONS=true.
  //
  // The test is NOT NODE_ENV: the local .env sets NODE_ENV=production to mirror
  // production behaviour, so it says nothing about where the process is. The
  // ECS agent injects ECS_CONTAINER_METADATA_URI_V4 into the container and
  // nothing else can, which makes it the one honest "I am the deployed task"
  // signal available. Any other deploy target sets RUN_MIGRATIONS=true.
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

  // A self-hosted server confirms its license before it serves (ADR 0047).
  // Off on QuickMind's own servers.
  try { await require('./onpremLicense').start(); } catch (e) { logger.error('license', `license start failed: ${e.message}`); }

  httpServer = app.listen(PORT, '0.0.0.0', () => {
    logger.info('server', `QuickMind API listening on port ${PORT}`);
    startBackgroundJobs();
    // Standing tasks (ADR 0023): claims due ones once a minute, row-locked, so
    // any number of processes can run it without running a task twice.
    require('./scheduledTaskRunner').startScheduledTaskRunner();
    // Keep a warm TLS connection to OpenRouter so first tokens arrive faster.
    try { require('./openrouterClient').prewarmConnection(); } catch {}
  });
  // ── Keep-alive must OUTLAST the load balancer's idle timeout ──────────────
  // The ALB keeps an idle connection to this task open for 180s
  // (infra/terraform/alb.tf idle_timeout); Node closed its side after 5s (its
  // default). In between, the ALB could send a request down a socket the app
  // had already closed and answer it with its own bare 502 — random "API
  // error 502"s on any request (a Save to Drive click surfaced it). The
  // server's timeout has to be the LONGER one, so the ALB always hangs up
  // first; headersTimeout must exceed keepAliveTimeout. Node 22's close()
  // drops idle sockets at once, so the graceful shutdown is not held up.
  const ALB_IDLE_S = parseInt(process.env.ALB_IDLE_TIMEOUT_S, 10) || 180;
  httpServer.keepAliveTimeout = (ALB_IDLE_S + 5) * 1000;
  httpServer.headersTimeout = (ALB_IDLE_S + 6) * 1000;
}

start();

} // end _startServer
