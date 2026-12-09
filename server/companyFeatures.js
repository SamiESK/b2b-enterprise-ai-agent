'use strict';

const { pool } = require('./db');
const logger = require('./logger');

const FEATURES = Object.freeze({
  voice: Object.freeze({ title: 'Voice', detail: 'Dictation, spoken commands, read aloud and AI Voice' }),
  dailyBrief: Object.freeze({ title: 'Daily brief', detail: 'The Home card and the morning notification' }),
  dataAnalysis: Object.freeze({ title: 'Data analysis', detail: 'Calculations and charts from attached data, run in the server\'s sandbox', offUnlessSet: true }),
  promptLibrary: Object.freeze({ title: 'Prompt library', detail: 'Starter prompts the company publishes for its people', offUnlessSet: true }),
  library: Object.freeze({ title: 'Company library', detail: 'Company documents added on the server, searched and cited in answers', offUnlessSet: true }),
  longTasks: Object.freeze({ title: 'Long tasks', detail: 'Data source jobs that take minutes run on the server in the background; the answer is added to the chat when done', offUnlessSet: true }),
  canvas: Object.freeze({ title: 'Canvas', detail: 'A document beside the chat that the person and the agent change in place', offUnlessSet: true }),
  webFiles: Object.freeze({ title: 'Web files', detail: 'Reading PDF and Office files, and using images, from links people give', offUnlessSet: true }),
  toolChaining: Object.freeze({ title: 'Tool chaining', detail: 'Calculations and charts on looked-up data (data sources, notes, mail) within one answer; needs data analysis', offUnlessSet: true }),
});
const KEYS = Object.freeze(Object.keys(FEATURES));

const TTL_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES = {
  not_found: 'No such organization.',
  bad_feature: `Pick a feature: ${KEYS.join(', ')}.`,
  bad_value: 'Send true (on) or false (off) for each feature.',
  nothing_to_change: 'Name a feature to change.',
};

const OFF_MESSAGES = {
  voice: 'Voice is turned off for your organization.',
  dailyBrief: 'The daily brief is turned off for your organization.',
  dataAnalysis: 'Data analysis is turned off for your organization.',
  promptLibrary: 'The prompt library is turned off for your organization.',
  library: 'The company library is turned off for your organization.',
  longTasks: 'Long tasks are turned off for your organization.',
  canvas: 'The canvas is turned off for your organization.',
  webFiles: 'Reading files and images from web links is turned off for your organization.',
  toolChaining: 'Tool chaining is turned off for your organization.',
};

const OFF_NAMES = Object.freeze({
  voice: 'Voice (dictation, spoken commands, read aloud and AI Voice)',
  dailyBrief: 'the daily brief',
  dataAnalysis: 'data analysis (calculations and charts run on attached data)',
});

const NOT_IN_APP_NAMES = Object.freeze({
  meetings: 'meeting recording and meeting notes',
  quickDot: 'QuickDot',
  assistant: 'assistant actions (doing things in the user\'s other apps on their computer)',
});

const ANALYSIS_OFF_NOTE = 'Data analysis being off never stops reading the user\'s data: when they ask for a chart or a calculation over figures held in their data (a data source, notes or mail), look the figures up first, exactly as for the same question without the chart, and give the figures the source returned as a table, or in a chart inside a PowerPoint or Excel file when they ask for a file. Add up or group figures only when it is a few numbers you can do exactly; otherwise give the figures and say the calculation needs data analysis. Never invent or estimate a figure. When they asked for a chart, say in one short line that charts in the chat are turned off by their organization. Never answer that there is no data without looking.';

const OFF_IN_COMPANY_APPS = Object.freeze(['meetings', 'quickDot']);

function offNote(features, { assistant = false } = {}) {
  const off = KEYS.filter((k) => OFF_NAMES[k] && features && features[k] && features[k].on === false);
  const absent = [...OFF_IN_COMPANY_APPS];
  if (!assistant) absent.push('assistant');
  const parts = [];
  if (off.length) {
    parts.push(`TURNED OFF BY THE ORGANIZATION: ${off.map((k) => OFF_NAMES[k]).join('; ')}. When the user asks for one of these, or how to use or turn it on, say plainly that it is turned off by their organization and that an admin can ask for it to be turned on.`);
  }
  parts.push(`NOT IN THIS APP: ${absent.map((k) => NOT_IN_APP_NAMES[k]).join('; ')}. This app does not include them and nobody can turn them on: when the user asks for one, say plainly that this app does not have it.`);
  return `\n\n${parts.join(' ')} Never suggest using any of these, never offer to start one, and never mention them in passing${off.includes('voice') ? ' (for example, a dictionary word is simply added: do not say it helps when they dictate)' : ''}.`
    + (off.includes('dataAnalysis') ? ` ${ANALYSIS_OFF_NOTE}` : '');
}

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
  for (const k of KEYS) {
    const r = byKey.get(k);
    out[k] = { on: r ? r.enabled !== false : !FEATURES[k].offUnlessSet, since: r ? _iso(r.updated_at) : null };
  }
  return out;
}

function cleanPatch(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const patch = {};
  for (const [k, v] of Object.entries(b)) {
    if (!KEYS.includes(k)) throw httpError(400, 'bad_feature');
    if (typeof v !== 'boolean') throw httpError(400, 'bad_value');
    patch[k] = v;
  }
  if (!Object.keys(patch).length) throw httpError(400, 'nothing_to_change');
  return patch;
}

const _cache = new Map();

function bust(companyId) {
  if (companyId) _cache.delete(String(companyId).toLowerCase()); else _cache.clear();
}

async function _read(id, db) {
  const { rows } = await db.query(
    'SELECT feature, enabled, updated_at FROM company_features WHERE company_id = $1',
    [id]
  );
  return view(rows);
}

async function forCompany(companyId, { db = pool } = {}) {
  return _read(_id(companyId), db);
}

async function current(companyId, { db = pool, now = Date.now() } = {}) {
  const id = _id(companyId);
  const c = _cache.get(id);
  if (c && now - c.at < TTL_MS) return c.v;
  try {
    const v = await _read(id, db);
    if (_cache.size > 10_000) _cache.clear();
    _cache.set(id, { at: now, v });
    return v;
  } catch (e) {
    if (c) {
      logger.warn('features', `company ${id}: read failed, using the last known switches: ${e && e.message}`);
      return c.v;
    }
    throw Object.assign(new Error('Could not check your organization\'s settings right now. Try again.'), { status: 503, code: 'feature_unverified' });
  }
}

async function isOn(companyId, feature, opts) {
  if (!KEYS.includes(feature)) throw new Error(`unknown feature: ${feature}`);
  const v = await current(companyId, opts);
  return v[feature].on;
}

async function set(companyId, body, { db = pool } = {}) {
  const id = _id(companyId);
  const patch = cleanPatch(body);
  const before = await _read(id, db);
  for (const [k, on] of Object.entries(patch)) {
    await db.query(
      `INSERT INTO company_features AS f (company_id, feature, enabled, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (company_id, feature) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         updated_at = CASE WHEN f.enabled = EXCLUDED.enabled THEN f.updated_at ELSE NOW() END`,
      [id, k, on]
    );
  }
  bust(id);
  const after = await _read(id, db);
  const changed = KEYS.filter((k) => before[k].on !== after[k].on);
  if (changed.includes('longTasks') && !after.longTasks.on) {
    await require('./longTasks').cancelAllFor({ companyId: id, why: 'Stopped: long tasks were turned off for the organization' })
      .catch((e) => logger.warn('features', `company ${id}: stopping its long tasks failed: ${e && e.message}`));
  } else if (changed.includes('dataAnalysis') && !after.dataAnalysis.on) {
    await require('./longTasks').cancelAllFor({ companyId: id, kind: 'calculation', why: 'Stopped: data analysis was turned off for the organization' })
      .catch((e) => logger.warn('features', `company ${id}: stopping its background calculations failed: ${e && e.message}`));
  }
  return { features: after, changed };
}

function offBody(feature) {
  return { error: OFF_MESSAGES[feature] || 'This feature is turned off for your organization.', code: 'feature_off', feature };
}

function requireFeature(feature, { whenOff } = {}) {
  if (!KEYS.includes(feature)) throw new Error(`unknown feature: ${feature}`);
  return async function featureGate(req, res, next) {
    const companyId = req.company && req.company.id;
    if (!companyId) return next();
    let on;
    try {
      on = await isOn(companyId, feature);
    } catch (e) {
      const status = (e && e.status) || 503;
      return res.status(status).json({ error: e.message, code: (e && e.code) || 'feature_unverified' });
    }
    if (on) return next();
    if (typeof whenOff === 'function') return whenOff(req, res);
    return res.status(403).json(offBody(feature));
  };
}

module.exports = {
  FEATURES, KEYS, TTL_MS, MESSAGES, OFF_MESSAGES, OFF_IN_COMPANY_APPS,
  offNote, view, cleanPatch, forCompany, current, isOn, set, bust, offBody, requireFeature,
};
