'use strict';


const { pool } = require('./db');

const CHOICES = ['on-locked', 'on', 'off', 'off-locked'];
const DEFAULTS = Object.freeze({ screenContext: 'off', magicDot: 'off', runningApps: 'on' });
const COLUMNS = Object.freeze({ screenContext: 'screen_context', magicDot: 'magic_dot', runningApps: 'running_apps' });
const KEYS = Object.keys(DEFAULTS);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES = {
  not_found: 'No such organization.',
  bad_choice: 'Pick on, on and locked, off, or off and locked.',
  nothing_to_change: 'Pick a setting to change.',
};

function httpError(status, code) {
  return Object.assign(new Error(MESSAGES[code]), { status, code });
}

function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  return id.toLowerCase();
}

const _iso = (t) => (t == null ? null : new Date(t).toISOString());

function choiceOut(choice, since) {
  const c = CHOICES.includes(choice) ? choice : null;
  return {
    choice: c,
    on: c === 'on' || c === 'on-locked',
    locked: c === 'on-locked' || c === 'off-locked',
    since: _iso(since),
  };
}

function view(row, { now = new Date() } = {}) {
  const out = {};
  for (const k of KEYS) {
    const col = COLUMNS[k];
    out[k] = row ? choiceOut(row[col], row[`${col}_at`]) : choiceOut(DEFAULTS[k], null);
  }
  out.updatedAt = row ? _iso(row.updated_at) : null;
  out.now = _iso(now);
  return out;
}

function cleanPatch(body) {
  const b = body && typeof body === 'object' ? body : {};
  const patch = {};
  for (const k of KEYS) {
    if (b[k] === undefined) continue;
    if (!CHOICES.includes(b[k])) throw httpError(400, 'bad_choice');
    patch[k] = b[k];
  }
  if (!Object.keys(patch).length) throw httpError(400, 'nothing_to_change');
  return patch;
}

const SELECT = `SELECT p.*, u.name AS updated_by_name, u.email AS updated_by_email
                  FROM company_policies p
                  LEFT JOIN users u ON u.id = p.updated_by
                 WHERE p.company_id = $1`;

async function forCompany(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query(SELECT, [id]);
  return view(rows[0] || null);
}

async function forAdmin(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query(SELECT, [id]);
  const r = rows[0] || null;
  return {
    ...view(r),
    updatedBy: r && r.updated_by_email ? { name: r.updated_by_name || null, email: r.updated_by_email } : null,
  };
}

async function set(companyId, body, { by = null, db = pool } = {}) {
  const id = _id(companyId);
  const patch = cleanPatch(body);
  const v = KEYS.map((k) => (patch[k] === undefined ? null : patch[k]));
  const d = KEYS.map((k) => DEFAULTS[k]);
  await db.query(
    `INSERT INTO company_policies AS p
            (company_id, screen_context, magic_dot, running_apps,
             screen_context_at, magic_dot_at, running_apps_at, updated_by, updated_at)
     VALUES ($1,
             COALESCE($2::text, $5::text), COALESCE($3::text, $6::text), COALESCE($4::text, $7::text),
             CASE WHEN COALESCE($2::text, $5::text) <> $5::text THEN NOW() END,
             CASE WHEN COALESCE($3::text, $6::text) <> $6::text THEN NOW() END,
             CASE WHEN COALESCE($4::text, $7::text) <> $7::text THEN NOW() END,
             $8, NOW())
     ON CONFLICT (company_id) DO UPDATE SET
       screen_context    = COALESCE($2::text, p.screen_context),
       magic_dot         = COALESCE($3::text, p.magic_dot),
       running_apps      = COALESCE($4::text, p.running_apps),
       screen_context_at = CASE WHEN $2::text IS NOT NULL AND $2::text <> p.screen_context THEN NOW() ELSE p.screen_context_at END,
       magic_dot_at      = CASE WHEN $3::text IS NOT NULL AND $3::text <> p.magic_dot THEN NOW() ELSE p.magic_dot_at END,
       running_apps_at   = CASE WHEN $4::text IS NOT NULL AND $4::text <> p.running_apps THEN NOW() ELSE p.running_apps_at END,
       updated_by        = $8,
       updated_at        = NOW()`,
    [id, ...v, ...d, by || null]
  );
  return forAdmin(id, { db });
}

module.exports = { CHOICES, DEFAULTS, COLUMNS, KEYS, MESSAGES, view, choiceOut, cleanPatch, forCompany, forAdmin, set };
