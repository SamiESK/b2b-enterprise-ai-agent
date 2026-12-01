'use strict';

/*
 * wipe-db.js — DESTRUCTIVE: wipes ALL data from the QuickMind database.
 *
 * Empties every table in the `public` schema (all rows, ALL users) via
 * TRUNCATE … RESTART IDENTITY CASCADE. The schema/tables are left intact —
 * the server re-asserts them on boot (CREATE TABLE IF NOT EXISTS), so the app
 * works as a brand-new install afterward. THIS CANNOT BE UNDONE.
 *
 * The production database is private to the VPC, so to hit it you run this from
 * a one-off ECS task on the API image (same trick as infra/scripts/db-sql.sh),
 * which gets the production DATABASE_URL from Secrets Manager:
 *
 *   # 1) Dry run — lists the tables + row counts, deletes NOTHING:
 *   node server/scripts/wipe-db.js
 *
 *   # 2) Actually wipe (requires the explicit flag):
 *   node server/scripts/wipe-db.js --confirm-wipe-all
 *
 * It always prints which database host it's about to hit — verify it's the
 * right one before passing the flag.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const { pool } = require('../db');

const CONFIRM_FLAG = '--confirm-wipe-all';

function dbHost() {
  try { const u = new URL(process.env.DATABASE_URL); return `${u.host}${u.pathname}`; }
  catch { return process.env.DB_HOST ? `${process.env.DB_HOST}/${process.env.DB_NAME || ''}` : '(no DATABASE_URL set)'; }
}

async function main() {
  const confirmed = process.argv.includes(CONFIRM_FLAG);

  // Discover every base table in the public schema.
  const { rows } = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  const tables = rows.map(r => r.tablename);

  console.log(`\nDatabase: ${dbHost()}`);

  if (!tables.length) {
    console.log('No tables in the public schema — nothing to wipe.');
    await pool.end();
    return;
  }

  // Show current row counts so you can see exactly what would be deleted.
  console.log(`Tables (${tables.length}):`);
  for (const t of tables) {
    let n = '?';
    try { const r = await pool.query(`SELECT COUNT(*)::int AS c FROM "${t}"`); n = r.rows[0].c; } catch {}
    console.log(`  ${String(n).padStart(8)}  ${t}`);
  }

  if (!confirmed) {
    console.log(`\nDRY RUN — nothing was deleted.`);
    console.log(`To wipe ALL data from these tables (irreversible), re-run with:\n`);
    console.log(`   node server/scripts/wipe-db.js ${CONFIRM_FLAG}\n`);
    await pool.end();
    return;
  }

  const list = tables.map(t => `"${t}"`).join(', ');
  console.log(`\nWiping ${tables.length} tables (TRUNCATE … RESTART IDENTITY CASCADE)…`);
  await pool.query(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  console.log(`✓ Done. Every table is now empty; schema is intact. Fresh start.\n`);
  await pool.end();
}

main().catch(err => { console.error('\nWipe failed:', err.message); pool.end().catch(() => {}); process.exit(1); });
