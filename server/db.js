'use strict';

const { drizzle } = require('drizzle-orm/node-postgres');
const { Pool }    = require('pg');
const { DB }      = require('./config');

// SCALING NOTE — before raising the ECS service's task count: each task opens
// its own pool of DB.maxConnections, so N tasks need N×max connections
// available. Point DATABASE_URL at a POOLED endpoint (RDS Proxy / pgbouncer)
// rather than the direct one, or lower DB_MAX_CONNECTIONS so tasks×max stays
// under the instance's limit.
//
// Supabase and most managed PostgreSQL providers use self-signed certs.
// Default to not verifying. Set DB_SSL_VERIFY=true if your provider supplies a trusted CA cert.
//
// DB_SSL=false turns TLS off entirely. That is for a Postgres on the SAME host
// reached over Docker's private network (the single-server deploy, ADR 0019):
// it speaks no TLS, and pg treats an `ssl` object as "TLS required", so every
// connection would fail with "The server does not support SSL connections".
// Never set it for a database reached over a real network.
const sslConfig = process.env.DB_SSL === 'false'
  ? false
  : process.env.DB_SSL_VERIFY === 'true'
    ? { rejectUnauthorized: true }
    : { rejectUnauthorized: false };

// pg's connection-string layer (>= 8.15) treats a URL sslmode as
// authoritative: sslmode=require becomes verify-full and OVERRIDES the
// explicit `ssl` option below — which broke the first RDS boot
// ("self-signed certificate in certificate chain": the RDS CA isn't in
// Node's trust store). The `ssl` option is our single source of truth, so
// strip sslmode from the URL; the URL keeps its standard form everywhere
// else (runbooks, psql, pg_dump all honor it). Verifying against the RDS
// global CA bundle (DB_SSL_VERIFY=true + ca) is the production hardening
// step — ADR 0007.
function _stripSslMode(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch { return url; }
}

// The discrete DB_* parts WIN over DATABASE_URL when both are set — the URL
// carries a hand-copied password that goes stale on every RDS rotation, while
// the parts are injected from the RDS-managed secret at task start. See
// dbConfig.js for the incident that made this the rule.
const { dbConnection } = require('./dbConfig');
const _conn = dbConnection();

// The password is LIVE when DB_SECRET_ARN is set: pg calls the function for
// every new connection, and dbPassword.js answers from the RDS-managed secret
// (cached, dropped on an auth failure). A boot-time copy outlives the 7-day
// rotation and strands the task — see dbPassword.js for the incident.
const { defaultResolver, isAuthFailure } = require('./dbPassword');
const _pw = defaultResolver();
const pool = new Pool({
  ...(_conn || {}),
  ...(_pw.live ? { password: () => _pw.get() } : {}),
  max:                     DB.maxConnections,
  min:                     DB.minConnections,
  idleTimeoutMillis:       DB.idleTimeoutMs,
  connectionTimeoutMillis: DB.connectionTimeoutMs,
  ssl: sslConfig,
});
if (_conn) {
  // Which SOURCE answered, on every boot. When the two disagree the symptom is
  // an auth failure with no clue which credential was used, and that cost a
  // rolled-back deploy to work out.
  try {
    require('./logger').info('db', `connecting to ${_conn.host}/${_conn.database} as ${_conn.user} (from ${_conn.source}${_pw.live ? ', password live from Secrets Manager' : ''})`);
  } catch {}
}

// A refused connection (28P01) means the cached password is stale: drop it
// and retry ONCE with a fresh read. pool.query goes through pool.connect, so
// wrapping the instance method covers every caller, callback or promise.
if (_pw.live) {
  const _connect = pool.connect.bind(pool);
  pool.connect = function (cb) {
    const attempt = () => new Promise((resolve, reject) => _connect((err, client, release) => err ? reject(err) : resolve({ client, release })));
    const run = attempt().catch((err) => {
      if (!isAuthFailure(err)) throw err;
      try { require('./logger').warn('db', 'connection refused on password — re-reading the RDS secret and retrying once'); } catch {}
      _pw.invalidate();
      return attempt();
    });
    if (typeof cb === 'function') { run.then(({ client, release }) => cb(null, client, release), (err) => cb(err)); return undefined; }
    return run.then(({ client }) => client);
  };
}

// Prevent uncaught pool errors from crashing the process
pool.on('error', (err) => {
  require('./logger').error('db', `Pool error: ${err.message}`);
});

const db = drizzle(pool);

module.exports = { db, pool };
