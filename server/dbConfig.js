'use strict';


function hasDbParts() {
  return Boolean(process.env.DB_PASSWORD && process.env.DB_HOST && process.env.DB_USER);
}

function stripSslMode(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch { return url; }
}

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
      user:     decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.slice(1)),
      source:   'url',
    };
  } catch { return null; }
}

module.exports = { dbConnection, hasDbParts, stripSslMode };
