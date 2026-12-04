'use strict';

const { pool } = require('./db');
const logger = require('./logger');
const companyFeatures = require('./companyFeatures');

const TITLE_MAX = 80;
const PROMPT_MAX = 4000;
const HINT_MAX = 200;
const PER_COMPANY = 100;
const AUDIENCE_MAX = 500;
const LEDGER_SOURCE = 'prompt-library';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES = {
  not_found: 'That prompt is gone.',
  no_title: `Give the prompt a title (up to ${TITLE_MAX} characters).`,
  no_prompt: `Write the prompt (up to ${PROMPT_MAX} characters).`,
  title_long: `The title can be up to ${TITLE_MAX} characters.`,
  prompt_long: `The prompt can be up to ${PROMPT_MAX} characters.`,
  hint_long: `The attachment hint can be up to ${HINT_MAX} characters.`,
  bad_audience: 'Send audience as {"all": true} or {"users": [ids of people in this organization]}.',
  not_members: 'Some of those people are not in this organization.',
  bad_enabled: 'Send enabled as true or false.',
  bad_order: 'Send ids as the list of this organization\'s prompt ids, in the new order.',
  too_many: `An organization can have up to ${PER_COMPANY} prompts. Remove one first.`,
  bad_skill: 'Send skillId as the id of one of this organization\'s skills, or null.',
  nothing_to_change: 'Nothing to change.',
};

function httpError(status, code) {
  return Object.assign(new Error(MESSAGES[code]), { status, code });
}

function _uuid(v) {
  const s = String(v == null ? '' : v).trim();
  return UUID_RE.test(s) ? s.toLowerCase() : null;
}

function _company(companyId) {
  const id = _uuid(companyId);
  if (!id) throw httpError(404, 'not_found');
  return id;
}

function _line(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function _text(v) {
  return String(v == null ? '' : v)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanAudience(a) {
  if (a === undefined || a === null) return { all: true };
  if (typeof a !== 'object' || Array.isArray(a)) throw httpError(400, 'bad_audience');
  if (a.all === true && a.users === undefined) return { all: true };
  if (a.all !== undefined && a.all !== false) throw httpError(400, 'bad_audience');
  if (!Array.isArray(a.users) || !a.users.length || a.users.length > AUDIENCE_MAX) throw httpError(400, 'bad_audience');
  const users = [];
  for (const u of a.users) {
    const id = _uuid(u);
    if (!id) throw httpError(400, 'bad_audience');
    if (!users.includes(id)) users.push(id);
  }
  return { users };
}

function clean(body, { partial = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const out = {};
  if (!partial || b.title !== undefined) {
    const t = _line(b.title);
    if (!t) throw httpError(400, 'no_title');
    if (t.length > TITLE_MAX) throw httpError(400, 'title_long');
    out.title = t;
  }
  if (!partial || b.prompt !== undefined) {
    const p = _text(b.prompt);
    if (!p) throw httpError(400, 'no_prompt');
    if (p.length > PROMPT_MAX) throw httpError(400, 'prompt_long');
    out.prompt = p;
  }
  if (!partial || b.attachmentHint !== undefined) {
    const h = _line(b.attachmentHint);
    if (h.length > HINT_MAX) throw httpError(400, 'hint_long');
    out.attachmentHint = h || null;
  }
  if (!partial || b.audience !== undefined) out.audience = cleanAudience(b.audience);
  if (!partial || b.enabled !== undefined) {
    if (b.enabled === undefined) out.enabled = true;
    else if (typeof b.enabled !== 'boolean') throw httpError(400, 'bad_enabled');
    else out.enabled = b.enabled;
  }
  if (!partial || b.skillId !== undefined) {
    if (b.skillId === undefined || b.skillId === null || b.skillId === '') out.skillId = null;
    else if (!_uuid(b.skillId)) throw httpError(400, 'bad_skill');
    else out.skillId = _uuid(b.skillId);
  }
  if (partial && !Object.keys(out).length) throw httpError(400, 'nothing_to_change');
  return out;
}

async function _checkSkill(companyId, skillId, db) {
  if (!skillId) return;
  if (!(await require('./companySkills').sameCompany(companyId, skillId, { db }))) throw httpError(400, 'bad_skill');
}

async function _checkMembers(companyId, audience, db) {
  if (!audience || !audience.users) return;
  const { rows } = await db.query(
    'SELECT user_id FROM company_members WHERE company_id = $1 AND user_id = ANY($2::uuid[])',
    [companyId, audience.users]
  );
  if (rows.length !== audience.users.length) throw httpError(400, 'not_members');
}

function _audience(v) {
  if (v && Array.isArray(v.users)) return { users: v.users.map(String) };
  return { all: true };
}

function _iso(t) {
  return t == null ? null : new Date(t).toISOString();
}

function view(r) {
  return {
    id: r.id,
    title: r.title,
    prompt: r.prompt,
    attachmentHint: r.attachment_hint || null,
    audience: _audience(r.audience),
    enabled: r.enabled !== false,
    skillId: r.skill_id || null,
    position: Number(r.position) || 0,
    createdAt: _iso(r.created_at),
    updatedAt: _iso(r.updated_at),
  };
}

function memberView(r) {
  return { id: r.id, title: r.title, prompt: r.prompt, attachmentHint: r.attachment_hint || null, skillId: r.live_skill_id || null, skillName: r.live_skill_id ? r.skill_name : null };
}

const COLS = 'id, title, prompt, attachment_hint, audience, enabled, skill_id, position, created_at, updated_at';
const SKILL_COLS = `(SELECT s.id FROM company_skills s WHERE s.id = company_prompts.skill_id AND s.status = 'published') AS live_skill_id,
       (SELECT s.name FROM company_skills s WHERE s.id = company_prompts.skill_id) AS skill_name`;

async function listForUser(companyId, userId, { db = pool } = {}) {
  const id = _company(companyId);
  const uid = _uuid(userId);
  const { rows } = await db.query(
    `SELECT ${COLS}, ${SKILL_COLS} FROM company_prompts
      WHERE company_id = $1 AND enabled
        AND (NOT (audience ? 'users') OR audience->'users' ? $2)
      ORDER BY position, created_at, id`,
    [id, uid || '']
  );
  return rows.map(memberView);
}

async function useCounts(companyId, { db = pool } = {}) {
  const id = _company(companyId);
  const { rows } = await db.query(
    `SELECT tool, SUM(d30)::bigint AS d30, SUM(total)::bigint AS total FROM (
       SELECT tool, SUM(count) FILTER (WHERE created_at >= NOW() - interval '30 days') AS d30, SUM(count) AS total
         FROM usage_tool_calls
        WHERE company_id = $1 AND tool_kind = 'tool' AND source = $2
        GROUP BY tool
       UNION ALL
       SELECT tool, 0, SUM(rows)
         FROM usage_monthly
        WHERE company_id = $1::text AND kind = 'tool' AND label = 'tool' AND provider = $2
        GROUP BY tool
     ) u GROUP BY tool`,
    [id, LEDGER_SOURCE]
  );
  const out = new Map();
  for (const r of rows) out.set(String(r.tool), { uses30d: Number(r.d30) || 0, usesTotal: Number(r.total) || 0 });
  return out;
}

async function listAll(companyId, { db = pool } = {}) {
  const id = _company(companyId);
  const { rows } = await db.query(
    `SELECT ${COLS} FROM company_prompts WHERE company_id = $1 ORDER BY position, created_at, id`,
    [id]
  );
  let counts = new Map();
  try { counts = await useCounts(id, { db }); } catch (e) { logger.warn('prompts', `use counts unreadable: ${e && e.message}`); }
  return rows.map((r) => ({ ...view(r), ...(counts.get(String(r.id)) || { uses30d: 0, usesTotal: 0 }) }));
}

async function get(companyId, promptId, { db = pool } = {}) {
  const id = _company(companyId);
  const pid = _uuid(promptId);
  if (!pid) throw httpError(404, 'not_found');
  const { rows } = await db.query(`SELECT ${COLS} FROM company_prompts WHERE company_id = $1 AND id = $2`, [id, pid]);
  if (!rows[0]) throw httpError(404, 'not_found');
  return view(rows[0]);
}

async function add(companyId, userId, body, { db = pool } = {}) {
  const id = _company(companyId);
  const c = clean(body);
  await _checkMembers(id, c.audience, db);
  await _checkSkill(id, c.skillId, db);
  const { rows } = await db.query(
    `INSERT INTO company_prompts (company_id, title, prompt, attachment_hint, audience, enabled, skill_id, position, created_by, updated_by)
     SELECT $1, $2, $3, $4, $5::jsonb, $6, $9::uuid, COALESCE(MAX(position) + 1, 0), $7, $7
       FROM company_prompts WHERE company_id = $1
     HAVING COUNT(*) < $8
     RETURNING ${COLS}`,
    [id, c.title, c.prompt, c.attachmentHint, JSON.stringify(c.audience), c.enabled, _uuid(userId), PER_COMPANY, c.skillId]
  );
  if (!rows[0]) throw httpError(409, 'too_many');
  return view(rows[0]);
}

async function update(companyId, promptId, userId, body, { db = pool } = {}) {
  const id = _company(companyId);
  const pid = _uuid(promptId);
  if (!pid) throw httpError(404, 'not_found');
  const c = clean(body, { partial: true });
  if (c.audience) await _checkMembers(id, c.audience, db);
  if (c.skillId) await _checkSkill(id, c.skillId, db);
  const sets = [];
  const args = [id, pid, _uuid(userId)];
  const put = (col, v, cast = '') => { args.push(v); sets.push(`${col} = $${args.length}${cast}`); };
  if (c.title !== undefined) put('title', c.title);
  if (c.prompt !== undefined) put('prompt', c.prompt);
  if (c.attachmentHint !== undefined) put('attachment_hint', c.attachmentHint);
  if (c.audience !== undefined) put('audience', JSON.stringify(c.audience), '::jsonb');
  if (c.enabled !== undefined) put('enabled', c.enabled);
  if (c.skillId !== undefined) put('skill_id', c.skillId, '::uuid');
  const { rows } = await db.query(
    `UPDATE company_prompts SET ${sets.join(', ')}, updated_by = $3, updated_at = NOW()
      WHERE company_id = $1 AND id = $2 RETURNING ${COLS}`,
    args
  );
  if (!rows[0]) throw httpError(404, 'not_found');
  return view(rows[0]);
}

async function remove(companyId, promptId, { db = pool } = {}) {
  const id = _company(companyId);
  const pid = _uuid(promptId);
  if (!pid) throw httpError(404, 'not_found');
  const { rows } = await db.query('DELETE FROM company_prompts WHERE company_id = $1 AND id = $2 RETURNING title', [id, pid]);
  if (!rows[0]) throw httpError(404, 'not_found');
  return { title: rows[0].title };
}

async function reorder(companyId, ids, { db = pool } = {}) {
  const id = _company(companyId);
  if (!Array.isArray(ids) || !ids.length || ids.length > PER_COMPANY) throw httpError(400, 'bad_order');
  const list = ids.map(_uuid);
  if (list.some((x) => !x) || new Set(list).size !== list.length) throw httpError(400, 'bad_order');
  const { rows } = await db.query('SELECT id FROM company_prompts WHERE company_id = $1', [id]);
  const have = new Set(rows.map((r) => String(r.id)));
  if (have.size !== list.length || list.some((x) => !have.has(x))) throw httpError(400, 'bad_order');
  await db.query(
    `UPDATE company_prompts p SET position = o.n - 1
       FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, n)
      WHERE p.company_id = $1 AND p.id = o.id`,
    [id, list]
  );
  return listAll(id, { db });
}

async function recordUse(companyId, userId, promptId, { db = pool, ledger = null } = {}) {
  try {
    const id = _uuid(companyId);
    const pid = _uuid(promptId);
    const uid = _uuid(userId);
    if (!id || !pid || !uid) return false;
    if (!(await companyFeatures.isOn(id, 'promptLibrary', { db }))) return false;
    const { rows } = await db.query(
      `SELECT id FROM company_prompts
        WHERE company_id = $1 AND id = $2 AND enabled
          AND (NOT (audience ? 'users') OR audience->'users' ? $3)`,
      [id, pid, uid]
    );
    if (!rows[0]) return false;
    (ledger || require('./usageLedger')).recordTool({ kind: 'tool', source: LEDGER_SOURCE, tool: pid, companyId: id, userId: uid, ok: true });
    return true;
  } catch (e) {
    logger.warn('prompts', `use not recorded: ${e && e.message}`);
    return false;
  }
}

module.exports = {
  TITLE_MAX, PROMPT_MAX, HINT_MAX, PER_COMPANY, LEDGER_SOURCE, MESSAGES,
  clean, cleanAudience, listForUser, listAll, useCounts, get, add, update, remove, reorder, recordUse,
};
