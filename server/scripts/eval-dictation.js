#!/usr/bin/env node
'use strict';

/**
 * eval-dictation.js — Dictation accuracy report over the dictation_pairs table.
 *
 * Run wherever DATABASE_URL is available — your machine with the repo .env, or a
 * one-off task inside the VPC (the production RDS instance is private):
 *
 *   node server/scripts/eval-dictation.js                  # last 30 days
 *   node server/scripts/eval-dictation.js --days 90        # wider window
 *   node server/scripts/eval-dictation.js --limit 10000    # row cap (default 5000)
 *   node server/scripts/eval-dictation.js --json           # machine-readable output
 *
 * Read-only — runs a single SELECT, never writes.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const { analyzePairs, formatReport } = require('./evalDictationLib');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

async function main() {
  if (!process.env.DATABASE_URL && !process.env.DB_HOST) {
    console.error('DATABASE_URL is not set. Run this where the server .env is available,');
    console.error('e.g. from the repo root on your machine, or from a one-off task inside the VPC for the production RDS.');
    process.exit(1);
  }

  const days  = parseInt(arg('days', '30'), 10) || 30;
  const limit = Math.min(parseInt(arg('limit', '5000'), 10) || 5000, 50_000);
  const asJson = arg('json', false) === true;

  const { pool } = require('../db');

  const { rows } = await pool.query(
    `SELECT raw_text, cleaned_text, confidence, cleanup_path, app_context,
            word_count, skipped_llm, model_used, created_at
       FROM dictation_pairs
      WHERE created_at > NOW() - ($1 || ' days')::interval
      ORDER BY created_at DESC
      LIMIT $2`,
    [String(days), limit]
  );

  if (rows.length === 0) {
    console.log(`No dictation_pairs rows in the last ${days} days. Dictate a bit and re-run.`);
    await pool.end();
    return;
  }

  const analysis = analyzePairs(rows);

  if (asJson) {
    console.log(JSON.stringify(analysis, null, 2));
  } else {
    console.log(`(window: last ${days} days, ${rows.length} rows${rows.length === limit ? ' — hit limit, use --limit for more' : ''})\n`);
    console.log(formatReport(analysis));
  }

  await pool.end();
}

main().catch(err => {
  console.error('Eval failed:', err.message);
  process.exit(1);
});
