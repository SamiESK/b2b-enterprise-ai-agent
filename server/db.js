'use strict';

const { drizzle } = require('drizzle-orm/node-postgres');
const { Pool }    = require('pg');
const { DB }      = require('./config');

const sslConfig = process.env.DB_SSL === 'false'
  ? false
  : process.env.DB_SSL_VERIFY === 'true'
    ? { rejectUnauthorized: true }
    : { rejectUnauthorized: false };

function _stripSslMode(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch { return url; }
}

const { dbConnection } = require('./dbConfig');
const _conn = dbConnection();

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
  try {
    require('./logger').info('db', `connecting to ${_conn.host}/${_conn.database} as ${_conn.user} (from ${_conn.source}${_pw.live ? ', password live from Secrets Manager' : ''})`);
  } catch {}
}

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

pool.on('error', (err) => {
  require('./logger').error('db', `Pool error: ${err.message}`);
});

const db = drizzle(pool);

module.exports = { db, pool };
