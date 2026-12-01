import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// Stale-context suppression — the companion to fact reconciliation.
//
// Reconciliation deletes a superseded FACT, but the same claim survives verbatim
// in the memory_chunk that produced it and in narrative rows, so hybrid retrieval
// could keep serving it ("flight at 3pm" outliving the corrected fact). On
// supersede we now soft-mark (superseded_at) the semantically-near, OLDER
// chunks/narratives and retrieval skips them.
//
// memory.js needs a live DB/Redis/embedding client at call time, so these are
// static assertions on source/SQL SHAPE — each pins a property the design relies
// on. The one behavioral piece we CAN exercise is the config default.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const memorySrc     = readFileSync(path.join(__dirname, '..', 'memory.js'), 'utf8');
const migrationsSrc = readFileSync(path.join(__dirname, '..', 'migrations.js'), 'utf8');

// Extract the body of a top-level `async function name(...)` from a source file.
function fnBody(src, name) {
  const start = src.indexOf(`async function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const next = src.slice(start + 1).search(/\n(?:async function |function |\/\/ ──)/);
  return next === -1 ? src.slice(start) : src.slice(start, start + 1 + next);
}

describe('config — stale-suppression tuning', () => {
  it('exposes a kill switch (default on) and a TIGHT radius, tighter than reconcile', async () => {
    const { MEMORY } = await import('../config.js');
    expect(MEMORY.staleSuppressEnabled).toBe(true);
    expect(MEMORY.staleSuppressMaxDistance).toBeGreaterThan(0);
    // The whole safety argument: suppression radius must be well inside the
    // reconcile radius, so only near-restatements — not merely-related rows — get hidden.
    expect(MEMORY.staleSuppressMaxDistance).toBeLessThan(MEMORY.factReconcileMaxDistance);
    // And tighter than the general retrieval-relevance floor, too.
    expect(MEMORY.staleSuppressMaxDistance).toBeLessThanOrEqual(MEMORY.retrievalMaxDistance);
  });

  it('honors MEMORY_STALE_SUPPRESS_ENABLED=false as an explicit opt-out', () => {
    // Source-level: the flag is `!== 'false'` so only the literal string disables it.
    expect(readFileSync(path.join(__dirname, '..', 'config.js'), 'utf8'))
      .toMatch(/staleSuppressEnabled:\s*process\.env\.MEMORY_STALE_SUPPRESS_ENABLED\s*!==\s*'false'/);
  });
});

describe('migrations — soft-supersession columns', () => {
  it('adds superseded_at to BOTH memory_chunks and user_memory, idempotently', () => {
    expect(migrationsSrc).toMatch(/ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ/);
    expect(migrationsSrc).toMatch(/ALTER TABLE user_memory\s+ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ/);
  });
});

describe('_suppressStaleContext — the suppression pass', () => {
  const body = fnBody(memorySrc, '_suppressStaleContext');

  it('is gated on the kill switch and does nothing without superseded facts', () => {
    expect(body).toMatch(/if \(!MEM\.staleSuppressEnabled \|\| !supersededFacts\.length\) return/);
  });

  it('soft-marks (superseded_at = NOW()) rather than deleting — content is preserved', () => {
    expect(body).toContain('UPDATE memory_chunks SET superseded_at = NOW()');
    expect(body).toContain('UPDATE user_memory SET superseded_at = NOW()');
    expect(body).not.toMatch(/DELETE FROM memory_chunks/);
  });

  it('only ever touches narrative rows in user_memory (never facts/preferences)', () => {
    expect(body).toMatch(/UPDATE user_memory SET superseded_at = NOW\(\)\s*\n\s*WHERE user_id = \$1 AND memory_type = 'narrative'/);
  });

  it('bounds suppression by the dead fact\'s OWN timestamp so the fresh corrective row survives', () => {
    // created_at <= $2 (the superseded fact's created_at) — the just-arrived
    // corrective chunk/narrative is newer, so it is never hidden.
    const timeBounds = body.match(/created_at <= \$2/g) || [];
    expect(timeBounds.length).toBe(2); // one per table
  });

  it('uses the TIGHT radius param and skips rows without an embedding', () => {
    const radiusChecks = body.match(/\(embedding <=> \$3::vector\) < \$4/g) || [];
    expect(radiusChecks.length).toBe(2);
    expect(body).toMatch(/const radius = MEM\.staleSuppressMaxDistance/);
    expect(body).toMatch(/embedding IS NOT NULL/);
  });

  it('never re-marks an already-suppressed row (superseded_at IS NULL guard)', () => {
    const guards = body.match(/superseded_at IS NULL/g) || [];
    expect(guards.length).toBe(2);
  });

  it('drops the always-injected narrative cache when a narrative is hidden', () => {
    expect(body).toMatch(/if \(narratives > 0\) _cacheInvalidate\(userId\)/);
  });
});

describe('_reconcileNewFacts — wiring into supersession', () => {
  const body = fnBody(memorySrc, '_reconcileNewFacts');

  it('carries created_at + embedding for candidates so suppression has what it needs', () => {
    expect(body).toMatch(/SELECT v\.idx, um\.id, um\.content, um\.created_at, um\.embedding/);
    expect(body).toContain('idMeta.set(row.id, { created_at: row.created_at, embedding: row.embedding })');
  });

  it('runs suppression on the confirmed superseded facts BEFORE deleting them', () => {
    const suppressAt = body.indexOf('_suppressStaleContext(userId, supersededFacts)');
    const deleteAt   = body.indexOf('DELETE FROM user_memory');
    expect(suppressAt).toBeGreaterThan(-1);
    expect(deleteAt).toBeGreaterThan(-1);
    expect(suppressAt).toBeLessThan(deleteAt);
  });

  it('treats suppression as best-effort — it must not block the fact deletion', () => {
    expect(body).toMatch(/_suppressStaleContext\([^)]*\)\s*\n\s*\.catch\(/);
  });
});

describe('retrieval — suppressed rows are invisible', () => {
  const body = fnBody(memorySrc, 'retrieveRelevantMemories');

  it('the vector ranking excludes suppressed rows', () => {
    expect(body).toMatch(/AND embedding IS NOT NULL\s*\n\s*AND superseded_at IS NULL/);
  });

  it('BOTH keyword rankings (user_memory + memory_chunks) exclude suppressed rows', () => {
    expect(body).toMatch(/FROM user_memory\s*\n\s*WHERE user_id = \$1 AND memory_type != 'preference' AND superseded_at IS NULL/);
    expect(body).toMatch(/FROM memory_chunks\s*\n\s*WHERE user_id = \$1 AND superseded_at IS NULL/);
  });
});

describe('recent-activity injection — suppressed narratives excluded', () => {
  const body = fnBody(memorySrc, 'getRecentNarratives');

  it('both the windowed query and the away-from-app fallback filter suppressed rows', () => {
    const filters = body.match(/superseded_at IS NULL/g) || [];
    expect(filters.length).toBe(2);
  });
});
