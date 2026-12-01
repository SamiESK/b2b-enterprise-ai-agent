'use strict';

/**
 * The real-database tests (*-db.test.js) each drop and rebuild the public
 * schema of the one database QM_TEST_DATABASE_URL names. vitest runs test files
 * in parallel, so run together one dropped the tables another was using
 * ("relation "usage" does not exist"). Each now holds this lock for its whole
 * file, on a connection of its own, and they take turns.
 */

const { Client } = require('pg');

const KEY = 40040040;   // any number the -db tests agree on
const WAIT_MS = 180000; // a file may wait this long for the others to finish

/** Wait for the database, then hold it; the function returned lets go. */
async function takeTurn(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query('SELECT pg_advisory_lock($1)', [KEY]);
  return async () => {
    try { await client.end(); } catch { /* the lock ends with the session anyway */ }
  };
}

module.exports = { takeTurn, WAIT_MS };
