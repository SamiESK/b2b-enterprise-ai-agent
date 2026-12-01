'use strict';

/**
 * companyAudit.js — what a company's admins changed, for its admins (ADR 0037,
 * addendum 2026-11-06, phase 3: the activity console's "Admin changes").
 *
 * One row per change an admin makes through routes/enterprise.js: who, when,
 * an action id, and what changed in a sentence of our own ("Added the
 * Anthropic key …7f2c", "Locked screen context off for everyone"). Never a
 * key, a token or anything secret: only what the admins' pages already show.
 * Recording is best effort and never stops the change it describes.
 */

const { pool } = require('./db');
const logger = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 50;

const short = (s, n) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Record one change. `sub` is the admin's auth subject (req.user.sub). Never throws. */
async function record({ companyId, sub, action, summary, meta = {} } = {}, { db = pool } = {}) {
  try {
    if (!UUID_RE.test(String(companyId || '')) || !action || !summary) return false;
    await db.query(
      `INSERT INTO company_audit (company_id, actor_id, action, summary, meta)
       VALUES ($1, (SELECT id FROM users WHERE supabase_id = $2), $3, $4, $5::jsonb)`,
      [String(companyId).toLowerCase(), sub || null, short(action, 60), short(summary, 400), JSON.stringify(meta && typeof meta === 'object' ? meta : {})]
    );
    return true;
  } catch (e) {
    logger.warn('audit', `company ${companyId}: "${action}" not recorded: ${e.message}`);
    return false;
  }
}

/** The changes, newest first, 50 at a time; `before` is the last one's cursor, `from` where the range starts. */
async function list(companyId, { before, from, limit = PAGE, db = pool } = {}) {
  const id = String(companyId || '').toLowerCase();
  if (!UUID_RE.test(id)) throw Object.assign(new Error('No such organization.'), { status: 404, code: 'not_found' });
  const args = [id];
  let cursor = '';
  const start = from instanceof Date && Number.isFinite(from.getTime()) ? from : null;
  if (start) { args.push(start); cursor += ` AND a.created_at >= $${args.length}`; }
  const cur = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([0-9a-f-]{36})$/i.exec(String(before || ''));
  if (cur) { args.push(cur[1], cur[2].toLowerCase()); cursor += ` AND (a.created_at, a.id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`; }
  const n = Math.max(1, Math.min(Number(limit) || PAGE, 500));
  args.push(n + 1);
  const { rows } = await db.query(
    `SELECT a.id, a.created_at, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
            a.action, a.summary, u.name, u.email
       FROM company_audit a LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.company_id = $1 ${cursor}
      ORDER BY a.created_at DESC, a.id DESC LIMIT $${args.length}`, args);
  const page = rows.slice(0, n);
  const last = page[page.length - 1];
  return {
    changes: page.map((r) => ({
      id: r.id, at: new Date(r.created_at).toISOString(), action: r.action, summary: r.summary,
      by: r.email ? { name: r.name || null, email: r.email } : null,
    })),
    next: rows.length > n && last ? `${last.cursor_ts}|${last.id}` : null,
  };
}

module.exports = { record, list, PAGE };
