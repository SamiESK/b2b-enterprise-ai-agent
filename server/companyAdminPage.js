'use strict';

const { pool } = require('./db');

const SECTIONS = Object.freeze({
  people: Object.freeze({ key: 'adminPagePeople', title: 'People and seats' }),
  usage: Object.freeze({ key: 'adminPageUsage', title: 'Usage and activity' }),
  sources: Object.freeze({ key: 'adminPageSources', title: 'Data sources and policies' }),
  server: Object.freeze({ key: 'adminPageServer', title: 'Server health and features' }),
});
const NAMES = Object.freeze(Object.keys(SECTIONS));
const KEYS = Object.freeze(NAMES.map((n) => SECTIONS[n].key));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE_RANGES = Object.freeze(['7d', 'month', '90d']);
const POLICY_NAMES = Object.freeze({ screenContext: 'Screen context', runningApps: 'Open apps list', magicDot: 'QuickDot' });
const CHOICE_WORDS = Object.freeze({ on: 'On, people can turn it off', 'on-locked': 'On for everyone', off: 'Off, people can turn it on', 'off-locked': 'Off for everyone' });

const MESSAGES = {
  not_found: 'No such organization.',
  bad_section: `Pick a section: ${NAMES.join(', ')}.`,
  bad_value: 'Send true (on) or false (off) for each section.',
  nothing_to_change: 'Name a section to change.',
  section_off: 'This part of the admin page is not turned on for your organization. Ask your provider.',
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

function view(rows) {
  const byKey = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.feature, r]));
  const out = {};
  for (const n of NAMES) {
    const r = byKey.get(SECTIONS[n].key);
    out[n] = { on: !!(r && r.enabled === true), since: r ? _iso(r.updated_at) : null };
  }
  return out;
}

async function read(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query(
    'SELECT feature, enabled, updated_at FROM company_features WHERE company_id = $1 AND feature = ANY($2::text[])',
    [id, KEYS]
  );
  return view(rows);
}

function cleanPatch(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const patch = {};
  for (const [k, v] of Object.entries(b)) {
    if (!NAMES.includes(k)) throw httpError(400, 'bad_section');
    if (typeof v !== 'boolean') throw httpError(400, 'bad_value');
    patch[k] = v;
  }
  if (!Object.keys(patch).length) throw httpError(400, 'nothing_to_change');
  return patch;
}

async function set(companyId, body, { db = pool } = {}) {
  const id = _id(companyId);
  const patch = cleanPatch(body);
  const before = await read(id, { db });
  for (const [n, on] of Object.entries(patch)) {
    await db.query(
      `INSERT INTO company_features AS f (company_id, feature, enabled, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (company_id, feature) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         updated_at = CASE WHEN f.enabled = EXCLUDED.enabled THEN f.updated_at ELSE NOW() END`,
      [id, SECTIONS[n].key, on]
    );
  }
  const after = await read(id, { db });
  return { sections: after, changed: NAMES.filter((n) => before[n].on !== after[n].on) };
}

async function pageCompany({ db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT DISTINCT c.id, c.name
       FROM companies c JOIN company_features f ON f.company_id = c.id
      WHERE f.enabled = true AND f.feature = ANY($1::text[])
      ORDER BY c.id
      LIMIT 2`,
    [KEYS]
  );
  if (rows.length === 1) return { companies: [{ id: rows[0].id, name: rows[0].name }] };
  return rows.length ? { companies: [], askEmail: true } : { companies: [] };
}

async function adminForEmail(email, { db = pool } = {}) {
  if (!email) return null;
  const { rows } = await db.query(
    `SELECT cm.company_id, c.name, u.id AS user_id, u.supabase_id
       FROM users u
       JOIN company_members cm ON cm.user_id = u.id
       JOIN companies c ON c.id = cm.company_id
      WHERE lower(u.email) = $1 AND cm.role = 'admin'
        AND EXISTS (SELECT 1 FROM company_features f WHERE f.company_id = cm.company_id AND f.enabled = true AND f.feature = ANY($2::text[]))
      LIMIT 1`,
    [String(email).toLowerCase(), KEYS]
  );
  const r = rows[0];
  if (!r || !r.supabase_id) return null;
  return { companyId: r.company_id, name: r.name, userId: r.user_id, sub: r.supabase_id };
}

function requireSection(name) {
  if (!NAMES.includes(name)) throw new Error(`unknown section: ${name}`);
  return async function sectionGate(req, res, next) {
    try {
      const s = await read(req.company.id);
      if (s[name].on) return next();
      return res.status(403).json({ error: MESSAGES.section_off, code: 'section_off', section: name });
    } catch (e) {
      return res.status((e && e.status) || 503).json({ error: (e && e.status && e.message) || 'Could not check this page right now. Try again.', code: (e && e.code) || 'section_unverified' });
    }
  };
}

function usageRange(raw) {
  const r = String(raw || 'month');
  return USAGE_RANGES.includes(r) ? r : 'month';
}

async function peopleView(companyId, { tz = null } = {}) {
  const companies = require('./companies');
  const activity = require('./companyActivity');
  const id = _id(companyId);
  const [company, people, act] = await Promise.all([
    companies.getCompany(id),
    companies.getPeople(id),
    activity.people(id, { range: '90d', tz: activity.cleanTz(tz) }).catch(() => null),
  ]);
  if (!company) throw httpError(404, 'not_found');
  const seen = new Map(((act && act.people) || []).map((p) => [p.userId, p.lastSeenAt || null]));
  return {
    seats: { total: company.seats, members: people.members.length, invited: people.invites.length },
    domainJoin: !!company.domainJoin,
    emailDomains: company.emailDomains || [],
    licenseEndsAt: company.endsAt || null,
    members: people.members.map((m) => ({ name: m.name || null, email: m.email, role: m.role, joinedAt: _iso(m.joinedAt), lastActiveAt: seen.get(m.userId) || null })),
    invites: people.invites.map((i) => ({ email: i.email, role: i.role, invitedAt: _iso(i.createdAt), sentAt: _iso(i.sentAt) })),
  };
}

async function unmetView(companyId, { from, to, db = pool } = {}) {
  const id = _id(companyId);
  const ledger = require('./usageLedger');
  await ledger.flush().catch(() => {});
  const counts = await db.query(
    `SELECT kind, COUNT(*)::int AS count FROM usage_unmet
      WHERE company_id = $1 AND created_at >= $2 AND created_at < $3
      GROUP BY 1 ORDER BY 2 DESC, 1`,
    [id, from, to]
  );
  const tools = await db.query(
    `SELECT u.kind, t.tool_kind, COUNT(DISTINCT u.id)::int AS count
       FROM usage_unmet u JOIN usage_tool_calls t ON t.request_id = u.request_id
      WHERE u.company_id = $1 AND u.created_at >= $2 AND u.created_at < $3
      GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2`,
    [id, from, to]
  ).catch(() => ({ rows: [] }));
  return counts.rows.map((c) => ({
    kind: c.kind,
    count: Number(c.count) || 0,
    tools: tools.rows.filter((t) => t.kind === c.kind).map((t) => ({ tool: t.tool_kind, count: Number(t.count) || 0 })),
  }));
}

async function usageView(companyId, { range, tz = null, db = pool } = {}) {
  const activity = require('./companyActivity');
  const id = _id(companyId);
  const r = usageRange(range);
  const o = await activity.overview(id, { range: r, tz: activity.cleanTz(tz), db });
  const sources = await db.query(
    `SELECT s->>'name' AS name, COUNT(*)::int AS calls,
            COUNT(*) FILTER (WHERE COALESCE((s->>'ok')::boolean, true) = false)::int AS failures
       FROM company_requests r CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.sources, '[]'::jsonb)) AS s
      WHERE r.company_id = $1 AND r.created_at >= $2 AND r.created_at < $3
      GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
    [id, o.from, o.to]
  ).catch(() => ({ rows: [] }));
  const unmetRequests = await unmetView(id, { from: o.from, to: o.to, db }).catch(() => []);
  return {
    range: o.range, tz: o.tz, from: o.from, to: o.to,
    requests: o.requests, people: o.people, errors: o.errors, latency: o.latency,
    spend: { companyUsd: o.spend.companyUsd, budgetUsd: o.spend.budgetUsd == null ? null : o.spend.budgetUsd },
    perDay: o.perDay,
    byFeature: o.byFeature,
    byModel: o.byModel.map((m) => ({ label: m.label, requests: m.requests, companyUsd: m.companyUsd })),
    topPeople: o.topPeople.map((p) => ({ name: p.name, email: p.email, requests: p.requests, companyUsd: p.companyUsd })),
    dataSourceCalls: sources.rows.map((s) => ({ name: s.name, calls: Number(s.calls) || 0, failures: Number(s.failures) || 0 })),
    unmetRequests,
  };
}

async function sourcesView(companyId) {
  const mcp = require('./companyMcp');
  const policies = require('./companyPolicies');
  const id = _id(companyId);
  const [servers, pol] = await Promise.all([mcp.list(id, null, { admin: false }), policies.forCompany(id)]);
  return {
    dataSources: servers.map((s) => ({
      name: s.name, description: s.description || '', signIn: s.signIn, status: s.status,
      tools: { total: s.tools.length, on: s.tools.filter((t) => t.on).length },
    })),
    policies: Object.keys(POLICY_NAMES).filter((k) => pol && pol[k]).map((k) => ({
      name: POLICY_NAMES[k], setting: CHOICE_WORDS[pol[k].choice] || 'Not set', since: pol[k].since || null,
    })),
  };
}

async function serverView(companyId, { build = {} } = {}) {
  const companies = require('./companies');
  const features = require('./companyFeatures');
  const keys = require('./companyAiKey');
  const id = _id(companyId);
  let db = 'ok';
  try { await pool.query('SELECT 1'); } catch { db = 'error'; }
  const lic = require('./onpremLicense').status();
  const company = await companies.getCompany(id);
  if (!company) throw httpError(404, 'not_found');
  const [feat, k] = await Promise.all([
    features.forCompany(id).catch(() => null),
    keys.getKeys(id).catch(() => []),
  ]);
  return {
    server: { commit: build.commit || null, version: build.version || null, database: db, checkedAt: new Date().toISOString() },
    license: lic
      ? { kind: 'server', ok: !!lic.ok, status: lic.status || null, seats: lic.seats == null ? null : lic.seats, validUntil: lic.validUntil || null }
      : { kind: 'organization', ok: company.state === 'ok', status: company.status, seats: company.seats, validUntil: _iso(company.endsAt) },
    sandbox: { configured: require('./sandboxClient').configured() },
    features: feat ? Object.fromEntries(Object.entries(feat).map(([n, v]) => [n, { title: features.FEATURES[n] ? features.FEATURES[n].title : n, on: !!v.on }])) : null,
    aiKeys: k.map((x) => ({ provider: x.provider, label: x.label || x.provider, present: true, status: x.status || null })),
  };
}

module.exports = {
  SECTIONS, NAMES, KEYS, MESSAGES, USAGE_RANGES,
  view, read, cleanPatch, set, pageCompany, adminForEmail, requireSection, usageRange,
  peopleView, usageView, unmetView, sourcesView, serverView,
};
