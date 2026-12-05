'use strict';


const { pool }  = require('./db');
const logger    = require('./logger');
const { MEMORY: MEM, BILLING } = require('./config');
const { DAY_MS } = require('./billingState');
const { client: redisClient } = require('./redis');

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

const GRACE_SWEEP_MS = 60 * 60 * 1000;

async function endExpiredGrace(now = Date.now()) {
  try {
    if (!(await _acquireJobLock('billing-grace', Math.floor(GRACE_SWEEP_MS / 1000) - 300))) return;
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

const BUDGET_SWEEP_MS = 60 * 60 * 1000;

async function sweepCompanyBudgets() {
  try {
    if (!(await _acquireJobLock('company-budget', Math.floor(BUDGET_SWEEP_MS / 1000) - 300))) return;
    await require('./companyBudget').sweep();
  } catch (err) {
    logger.error('jobs', `Company budget sweep failed: ${err.message}`);
  }
}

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

const LEDGER_ROLLUP_MS = 24 * 60 * 60 * 1000;

async function rollUpUsageLedger() {
  try {
    if (!(await _acquireJobLock('usage-ledger-rollup', Math.floor(LEDGER_ROLLUP_MS / 1000) - 300))) return;
    const L = require('./usageLedger');
    const n = await L.rollUp();
    if (n.calls || n.tools) logger.info('jobs', `Usage ledger: ${n.calls} call and ${n.tools} tool row(s) older than ${L.KEEP_MONTHS} months moved into monthly totals`);
  } catch (err) {
    logger.error('jobs', `Usage ledger roll-up failed: ${err.message}`);
  }
}

const EMBED_BACKFILL_MS = 60 * 60 * 1000;

async function backfillEmbeddings() {
  try {
    if (!(await _acquireJobLock('embedding-backfill', Math.floor(EMBED_BACKFILL_MS / 1000) - 300))) return;
    await require('./embeddingBackfill').runBackfill();
  } catch (err) {
    logger.error('jobs', `Embedding backfill failed: ${err.message}`);
  }
}

const LIBRARY_INDEX_MS = 60 * 1000;

async function indexLibrary() {
  try {
    if (!(await _acquireJobLock('library-index', 50))) return;
    await require('./library/indexer').tick();
  } catch (err) {
    logger.error('jobs', `Library indexing failed: ${err.message}`);
  }
}

function startBackgroundJobs() {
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
    rollUpUsageLedger();
    setInterval(rollUpUsageLedger, LEDGER_ROLLUP_MS).unref();
    indexLibrary();
    setInterval(indexLibrary, LIBRARY_INDEX_MS).unref();
  }, 30_000);
  initialDelay.unref();

  logger.info('jobs', `Background jobs scheduled — chunk pruning every ${MEM.pruneIntervalMs / 3_600_000}h, max age ${MEM.chunkMaxAgeDays} days`);
}

module.exports = { startBackgroundJobs, endExpiredGrace, sweepCompanyBudgets, pruneCompanyActivity, pruneMadeFiles, backfillEmbeddings, rollUpUsageLedger, indexLibrary };
