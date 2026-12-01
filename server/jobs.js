'use strict';

/**
 * jobs.js — Background maintenance jobs.
 *
 * Runs inside the server process via setInterval.
 * All timers use .unref() so they never prevent clean process shutdown.
 */

const { pool }  = require('./db');
const logger    = require('./logger');
const { MEMORY: MEM, BILLING } = require('./config');
const { DAY_MS } = require('./billingState');
const { client: redisClient } = require('./redis');

// ── Replica guard ─────────────────────────────────────────────────────────────
// With multiple server instances (ECS tasks), every task schedules
// these timers — only the one that grabs the Redis lock actually runs a given
// pass. TTL is sized just under the job interval so the cluster runs one pass
// per interval. Fails OPEN (runs anyway) when Redis is missing or errors:
// these jobs are idempotent, so a duplicate pass is harmless while a silently
// skipped one is not.
async function _acquireJobLock(name, ttlSeconds) {
  if (!redisClient) return true;
  try {
    const res = await redisClient.set(`job:lock:${name}`, String(process.pid), 'EX', ttlSeconds, 'NX');
    return res === 'OK';
  } catch (e) {
    logger.warn('jobs', `Job lock '${name}' check failed (running anyway): ${e.message}`);
    return true;
  }
}

// ── Memory chunk pruning ──────────────────────────────────────────────────────
//
// Raw memory_chunks from chat messages grow with every command. After
// MEM.chunkMaxAgeDays (default 90) they are less likely to be relevant and are
// cleaned up to keep retrieval performant. NOT the sources the user chose to
// keep (MEM.chunkKeptSources: Kept meetings, attached/imported documents) —
// those leave with their meeting or conversation (ADR 0021).
// Extracted facts in user_memory are kept indefinitely — they're compact and timeless.

async function pruneOldChunks() {
  try {
    const lockTtl = Math.max(60, Math.floor(MEM.pruneIntervalMs / 1000) - 300);
    if (!(await _acquireJobLock('prune-chunks', lockTtl))) {
      logger.info('jobs', 'Chunk pruning skipped — another replica holds the lock');
      return;
    }
    const cutoff = new Date(Date.now() - MEM.chunkMaxAgeDays * 24 * 60 * 60 * 1000);
    const { rowCount } = await pool.query(
      'DELETE FROM memory_chunks WHERE created_at < $1 AND NOT (source_type = ANY($2::text[]))',
      [cutoff, MEM.chunkKeptSources]
    );
    if (rowCount > 0) {
      logger.info('jobs', `Pruned ${rowCount} memory chunks older than ${MEM.chunkMaxAgeDays} days`);
    } else {
      logger.info('jobs', `Chunk pruning ran — nothing to prune`);
    }
  } catch (err) {
    logger.error('jobs', `Chunk pruning failed: ${err.message}`);
  }
}

// ── The end of a failed payment's grace ───────────────────────────────────────
//
// A past-due subscription keeps its paid plan for BILLING.pastDueGraceDays from
// the first declined charge (billingState.js). Stripe usually ends it first: it
// cancels the subscription (→ Free by the webhook) or marks it unpaid (→ Free).
// A dashboard set to leave it past due would leave the plan on for good, with
// nothing billed; this closes the window. Paying later brings the plan back with
// the next webhook. Idempotent, so a second replica's pass is harmless.
const GRACE_SWEEP_MS = 60 * 60 * 1000;

async function endExpiredGrace(now = Date.now()) {
  try {
    if (!(await _acquireJobLock('billing-grace', Math.floor(GRACE_SWEEP_MS / 1000) - 300))) return;
    // The window's start, on the clock the webhook judges it by (billingState.js).
    const failedBefore = new Date(now - BILLING.pastDueGraceDays * DAY_MS);
    const { rows } = await pool.query(
      `UPDATE users SET plan = 'free'
        WHERE subscription_status = 'past_due' AND payment_failed_at IS NOT NULL
          AND payment_failed_at <= $1 AND plan <> 'free'
        RETURNING id`,
      [failedBefore]
    );
    for (const r of rows) { try { require('./planGate').bustPlan(r.id); } catch {} }
    if (rows.length) logger.info('jobs', `Payment grace ended for ${rows.length} past-due subscription(s): moved to Free`);
  } catch (err) {
    logger.error('jobs', `Payment grace sweep failed: ${err.message}`);
  }
}

// ── A company's monthly AI budget ─────────────────────────────────────────────
//
// Hourly, email a company's admins at their warning line and at the limit
// (companyBudget.js, ADR 0037 addendum 2026-11-06). It only warns. An email is
// not idempotent, so a second replica stands down while the first holds the
// lock (a lost lock costs at most an hour's delay, never a second email).
const BUDGET_SWEEP_MS = 60 * 60 * 1000;

async function sweepCompanyBudgets() {
  try {
    if (!(await _acquireJobLock('company-budget', Math.floor(BUDGET_SWEEP_MS / 1000) - 300))) return;
    await require('./companyBudget').sweep();
  } catch (err) {
    logger.error('jobs', `Company budget sweep failed: ${err.message}`);
  }
}

// ── The activity console's request log keeps 120 days ─────────────────────────
// (companyActivity.js, ADR 0037 addendum 2026-11-06, phase 3). Daily; a second
// replica's pass deletes nothing more.
const ACTIVITY_PRUNE_MS = 24 * 60 * 60 * 1000;

async function pruneCompanyActivity() {
  try {
    if (!(await _acquireJobLock('company-activity-prune', Math.floor(ACTIVITY_PRUNE_MS / 1000) - 300))) return;
    const n = await require('./companyActivity').prune();
    if (n) logger.info('jobs', `Pruned ${n} company request rows older than ${require('./companyActivity').KEEP_DAYS} days`);
  } catch (err) {
    logger.error('jobs', `Company activity prune failed: ${err.message}`);
  }
}

// ── Made files are kept a day (generatedFiles.js) ────────────────────────────
const MADE_FILES_PRUNE_MS = 60 * 60 * 1000;

async function pruneMadeFiles() {
  try {
    if (!(await _acquireJobLock('made-files-prune', Math.floor(MADE_FILES_PRUNE_MS / 1000) - 300))) return;
    const n = await require('./generatedFiles').prune();
    if (n) logger.info('jobs', `Deleted ${n} made file(s) older than ${require('./generatedFiles').KEEP_HOURS} hours`);
  } catch (err) {
    logger.error('jobs', `Made-file prune failed: ${err.message}`);
  }
}

// ── Memory saved without an embedding gets one (embeddingBackfill.js) ────────
// Hourly; the first pass ~30s after boot, so a server that just gained a working
// embedding model (a new on-prem image with TEI) fills in its old memory at once.
// A second replica's pass finds nothing left to do (writes land only on rows
// still without one).
const EMBED_BACKFILL_MS = 60 * 60 * 1000;

async function backfillEmbeddings() {
  try {
    if (!(await _acquireJobLock('embedding-backfill', Math.floor(EMBED_BACKFILL_MS / 1000) - 300))) return;
    await require('./embeddingBackfill').runBackfill();
  } catch (err) {
    logger.error('jobs', `Embedding backfill failed: ${err.message}`);
  }
}

// ── Startup ───────────────────────────────────────────────────────────────────

function startBackgroundJobs() {
  // Delay first run by 30s so the server is fully up before doing any DB work
  const initialDelay = setTimeout(() => {
    pruneOldChunks();
    const interval = setInterval(pruneOldChunks, MEM.pruneIntervalMs);
    interval.unref();
    endExpiredGrace();
    setInterval(endExpiredGrace, GRACE_SWEEP_MS).unref();
    sweepCompanyBudgets();
    setInterval(sweepCompanyBudgets, BUDGET_SWEEP_MS).unref();
    pruneCompanyActivity();
    setInterval(pruneCompanyActivity, ACTIVITY_PRUNE_MS).unref();
    pruneMadeFiles();
    setInterval(pruneMadeFiles, MADE_FILES_PRUNE_MS).unref();
    backfillEmbeddings();
    setInterval(backfillEmbeddings, EMBED_BACKFILL_MS).unref();
  }, 30_000);
  initialDelay.unref();

  logger.info('jobs', `Background jobs scheduled — chunk pruning every ${MEM.pruneIntervalMs / 3_600_000}h, max age ${MEM.chunkMaxAgeDays} days`);
}

module.exports = { startBackgroundJobs, endExpiredGrace, sweepCompanyBudgets, pruneCompanyActivity, pruneMadeFiles, backfillEmbeddings };
