'use strict';


const { pool } = require('./db');
const { OPENROUTER } = require('./config');
const { ownModel } = require('./llmModels');
const { DEFAULTS } = require('./modelTable');

const M = OPENROUTER.models;
const PROVIDERS = Object.freeze(['anthropic', 'openai', 'openrouter']);
const TASKS = Object.freeze(['commands', 'quick', 'long', 'web']);
const COLUMNS = Object.freeze({ commands: 'model_commands', quick: 'model_quick', long: 'model_long', web: 'model_web' });

const CHOICES = Object.freeze([
  { id: 'claude-opus', model: DEFAULTS.companyTop, family: 'anthropic', cost: 3 },
  { id: 'claude-sonnet', model: DEFAULTS.companySmart, family: 'anthropic', cost: 2 },
  { id: 'claude-haiku', model: DEFAULTS.companyFast, family: 'anthropic', cost: 1 },
  { id: 'gpt', model: M.gpt, family: 'openai', cost: 2 },
  { id: 'gpt-mini', model: M['gpt-mini'], family: 'openai', cost: 1 },
  { id: 'gemini', model: M.gemini, family: 'google', cost: 1 },
]);
const BY_ID = new Map(CHOICES.map((c) => [c.id, c]));

const MESSAGES = {
  not_found: 'No such organization.',
  bad_mode: 'Choose Automatic or a model for each task.',
  bad_model: "That model isn't one you can choose.",
  needs_key: 'Add a key first: without one, your organization uses the AI included with your license.',
  unreachable: (label, need) => `${label} needs ${need}.`,
};

function httpError(status, code, message) {
  const m = message || MESSAGES[code];
  return Object.assign(new Error(typeof m === 'function' ? m() : m), { status, code });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  return id.toLowerCase();
}

function labelFor(slug) {
  const bare = String(slug || '').replace(/^[^/]+\//, '');
  const parts = bare.split('-');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 'gpt') { out.push(`GPT-${parts[i + 1] || ''}`); i++; continue; }
    if (/^\d+$/.test(p) && out.length && /\d$/.test(out[out.length - 1]) && /^\d+(\.\d+)?$/.test(out[out.length - 1].split(' ').pop())) {
      out[out.length - 1] += `.${p}`; continue;
    }
    out.push(/^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1));
  }
  return out.join(' ');
}

function familyOf(modelId) {
  if (ownModel('anthropic', modelId)) return 'anthropic';
  if (ownModel('openai', modelId)) return 'openai';
  return 'other';
}

function pickProvider(modelId, present) {
  const has = (p) => present.has(p);
  const fam = familyOf(modelId);
  if (fam !== 'other' && has(fam)) return fam;
  if (has('openrouter')) return 'openrouter';
  for (const p of ['anthropic', 'openai']) if (has(p)) return p;
  return null;
}

function reachable(choice, present) {
  const p = pickProvider(choice.model, present);
  return p === 'openrouter' || (p !== null && p === choice.family);
}

function needs(choice) {
  if (choice.family === 'anthropic') return 'an Anthropic or OpenRouter key';
  if (choice.family === 'openai') return 'an OpenAI or OpenRouter key';
  return 'an OpenRouter key';
}

function choicesFor(present) {
  return CHOICES.map((c) => {
    const ok = reachable(c, present);
    return { id: c.id, label: labelFor(c.model), cost: c.cost, family: c.family, reachable: ok, runsOn: ok ? pickProvider(c.model, present) : null, needs: ok ? null : needs(c) };
  });
}

function autoUses(present) {
  return choicesFor(present).filter((c) => c.reachable).map((c) => c.label);
}

function cleanModels(input, present) {
  const b = input && typeof input === 'object' ? input : {};
  const mode = b.mode === 'per_task' ? 'per_task' : b.mode === 'auto' ? 'auto' : null;
  if (!mode) throw httpError(400, 'bad_mode');
  const out = { mode };
  for (const t of TASKS) out[t] = null;
  if (mode === 'auto') return out;
  if (!present.size) throw httpError(400, 'needs_key');
  for (const t of TASKS) {
    const c = BY_ID.get(b[t]);
    if (!c) throw httpError(400, 'bad_model');
    if (!reachable(c, present)) throw httpError(400, 'unreachable', MESSAGES.unreachable(labelFor(c.model), needs(c)));
    out[t] = c.id;
  }
  return out;
}

function settingsOut(row) {
  const out = { mode: row && row.models_mode === 'per_task' ? 'per_task' : 'auto' };
  for (const t of TASKS) out[t] = row ? (row[COLUMNS[t]] || null) : null;
  return out;
}

function modelForTask(models, task) {
  if (!models || models.mode !== 'per_task' || !TASKS.includes(task)) return null;
  const c = BY_ID.get(models[task]);
  return c ? c.model : null;
}

function tasksOnProvider(models, provider, present) {
  if (!models || models.mode !== 'per_task') return [];
  const without = new Set([...present].filter((p) => p !== provider));
  return TASKS.filter((t) => {
    const c = BY_ID.get(models[t]);
    return c && pickProvider(c.model, present) === provider && !reachable(c, without);
  });
}

const TASK_LABELS = Object.freeze({ commands: 'commands and chat', quick: 'quick actions', long: 'long documents and meetings', web: 'web answers' });

function _list(items) {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function inUseMessage(tasks, label) {
  if (tasks.length >= TASKS.length) return `Every model you chose runs on this ${label} key. Choose Automatic, or models another key reaches, first.`;
  return `This ${label} key runs the model you chose for ${_list(tasks.map((t) => TASK_LABELS[t]))}. Choose another model for ${tasks.length > 1 ? 'them' : 'it'} first.`;
}


async function getSettings(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query('SELECT * FROM company_ai_settings WHERE company_id = $1', [id]);
  return settingsOut(rows[0] || null);
}

async function setModels(companyId, input, { present, by = null, db = pool } = {}) {
  const id = _id(companyId);
  const s = cleanModels(input, present || new Set());
  await db.query(
    `INSERT INTO company_ai_settings (company_id, models_mode, model_commands, model_quick, model_long, model_web, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (company_id) DO UPDATE SET
       models_mode = EXCLUDED.models_mode, model_commands = EXCLUDED.model_commands, model_quick = EXCLUDED.model_quick,
       model_long = EXCLUDED.model_long, model_web = EXCLUDED.model_web, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [id, s.mode, s.commands, s.quick, s.long, s.web, by]
  );
  return s;
}

module.exports = {
  PROVIDERS, TASKS, TASK_LABELS, CHOICES, MESSAGES, labelFor, familyOf, pickProvider, reachable, needs,
  choicesFor, autoUses, cleanModels, settingsOut, modelForTask, tasksOnProvider, inUseMessage, getSettings, setModels,
};
