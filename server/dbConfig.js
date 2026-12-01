'use strict';

// dbConfig.js — ONE answer to "how do I connect to Postgres", for both the
// pool (db.js) and the migration client (migrations.js).
//
// ── WHY THE DISCRETE PARTS WIN OVER DATABASE_URL ────────────────────────────
// RDS manages the master password and ROTATES IT EVERY 7 DAYS
// (infra/terraform/rds.tf, `manage_master_user_password = true`). The app's
// `quickmind/<env>/DATABASE_URL` secret holds a COPY of that password, taken
// by hand at cutover. The copy does not follow the rotation.
//
// That is a landmine on a 7-day timer, and it went off: the password rotated
// at 2026-09-02 21:16 EDT, and the next deploy's tasks each died with
//
//     Migration failed: password authentication failed for user "qm_admin"
//
// while the tasks already running kept serving happily on connections opened
// before the rotation — so nothing looked wrong until a deploy needed a NEW
// task. ECS's circuit breaker rolled the deploy back, `ecs wait
// services-stable` returned 0, and only /health's commit check caught it.
//
// The cure is to stop keeping a copy. ECS injects DB_PASSWORD straight from
// the RDS-managed secret at task start (ecs.tf), so it is current by
// construction, and this module composes the connection around it. When the
// parts are present they WIN over DATABASE_URL — otherwise the stale URL
// would keep shadowing the fresh password, which is the bug.
//
// DATABASE_URL remains the path for everything without a managed instance:
// local development, CI, staging before its cutover.
//
// ── AND IT SIDESTEPS THE PERCENT-ENCODING TRAP ──────────────────────────────
// A URL carries userinfo percent-encoded, so a password with special
// characters has to be decoded before it reaches pg or it authenticates as
// its literal encoded form. That bit us once already at the first RDS boot,
// and RDS-generated passwords contain exactly those characters. Discrete
// parts never go through a URL, so there is nothing to encode or decode.

/** Are the discrete DB_* parts complete enough to connect with? */
function hasDbParts() {
  return Boolean(process.env.DB_PASSWORD && process.env.DB_HOST && process.env.DB_USER);
}

/**
 * pg's connection-string layer (>= 8.15) treats a URL's sslmode as
 * authoritative — sslmode=require becomes verify-full and OVERRIDES an
 * explicit `ssl` option, which broke the first RDS boot ("self-signed
 * certificate in certificate chain"). The `ssl` option is our single source of
 * truth, so strip sslmode from the URL; it keeps its standard form everywhere
 * else (runbooks, psql, pg_dump all honor it).
 */
function stripSslMode(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch { return url; }
}

/**
 * Connection settings as discrete fields, whichever source they came from.
 * Callers merge in their own pool sizing and ssl.
 *
 * @returns {{host,port,user,password,database,source}|null}
 *          null when nothing is configured at all.
 */
function dbConnection() {
  if (hasDbParts()) {
    return {
      host:     process.env.DB_HOST,
      port:     Number(process.env.DB_PORT) || 5432,
      user:     process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      source:   'parts',
    };
  }
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  try {
    const u = new URL(url);
    return {
      host:     u.hostname,
      port:     Number(u.port) || 5432,
      // Decode: WHATWG URL hands userinfo back still percent-encoded.
      user:     decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.slice(1)),
      source:   'url',
    };
  } catch { return null; }
}

module.exports = { dbConnection, hasDbParts, stripSslMode };
