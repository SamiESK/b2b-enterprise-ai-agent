'use strict';

/**
 * companyModels.js — which model answers each kind of request in a company's
 * app, and which of its keys runs it (ADR 0037, addendum 2026-11-06, phase 2).
 *
 * A company may hold one key per provider: Anthropic, OpenAI, OpenRouter
 * (companyAiKey.js). Every AI call picks ONE of them by the model it runs
 * (pickProvider, the only rule; llmAuth.routeFor and the admins' page both
 * use it):
 *
 *   a Claude model, and an Anthropic key  → that key, the model as itself
 *   a GPT model, and an OpenAI key        → that key, the model as itself
 *   anything else, and an OpenRouter key  → OpenRouter, the model as itself
 *   no OpenRouter key                     → the first direct key, the model
 *                                           mapped to its tier there
 *                                           (llmModels.directModel)
 *
 * A key's status plays no part: a call routed to a key that stopped working
 * fails with that key's code, never moves to another key or model (ADR 0022).
 *
 * The admins choose 'auto' (QuickMind's own routing, on the keys present) or
 * 'per_task': a model for each TASK below. A per-task choice must run AS
 * ITSELF on the keys present (reachable), checked when it is saved; a key a
 * choice depends on cannot be removed until the choice changes. With no key
 * of its own a company runs on the AI included with its license, on 'auto'.
 *
 * Members never see a model's or a provider's name: nothing here is sent to
 * them. Every sentence here reaches a company's admin, so none names QuickMind.
 */

const { pool } = require('./db');
const { OPENROUTER } = require('./config');
const { ownModel } = require('./llmModels');

const M = OPENROUTER.models;
const PROVIDERS = Object.freeze(['anthropic', 'openai', 'openrouter']);
const TASKS = Object.freeze(['commands', 'quick', 'long', 'web']);
const COLUMNS = Object.freeze({ commands: 'model_commands', quick: 'model_quick', long: 'model_long', web: 'model_web' });

// The models an admin can choose. An id names a choice, never a version (the
// next model is a new slug in config.js), as MODEL_PICKS does. cost: 1 $, 2 $$, 3 $$$.
const CHOICES = Object.freeze([
  { id: 'claude-opus', model: M['claude-opus'], family: 'anthropic', cost: 3 },
  { id: 'claude-sonnet', model: M['claude-sonnet'], family: 'anthropic', cost: 2 },
  { id: 'claude-haiku', model: M.quickdot, family: 'anthropic', cost: 1 },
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

/** "Claude Opus 5.5", "Claude Sonnet 4.6", "GPT-6.1 Terra", "Gemini 3.8 Flash", from a slug. */
function labelFor(slug) {
  const bare = String(slug || '').replace(/^[^/]+\//, '');
  const parts = bare.split('-');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 'gpt') { out.push(`GPT-${parts[i + 1] || ''}`); i++; continue; }
    // claude-sonnet-4-6: a run of bare digits is one version, 4.6
    if (/^\d+$/.test(p) && out.length && /\d$/.test(out[out.length - 1]) && /^\d+(\.\d+)?$/.test(out[out.length - 1].split(' ').pop())) {
      out[out.length - 1] += `.${p}`; continue;
    }
    out.push(/^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1));
  }
  return out.join(' ');
}

/** 'anthropic' | 'openai' | 'other', for any OpenRouter model id. */
function familyOf(modelId) {
  if (ownModel('anthropic', modelId)) return 'anthropic';
  if (ownModel('openai', modelId)) return 'openai';
  return 'other';
}

/**
 * THE rule: which of the company's keys (a Set of providers) runs `modelId`.
 * Null with no key at all (QuickMind's included AI).
 */
function pickProvider(modelId, present) {
  const has = (p) => present.has(p);
  const fam = familyOf(modelId);
  if (fam !== 'other' && has(fam)) return fam;
  if (has('openrouter')) return 'openrouter';
  for (const p of ['anthropic', 'openai']) if (has(p)) return p;
  return null;
}

/** Does a chosen model run AS ITSELF on these keys (never mapped to another)? */
function reachable(choice, present) {
  const p = pickProvider(choice.model, present);
  return p === 'openrouter' || (p !== null && p === choice.family);
}

/** The key a model needs, in words, for a choice no key reaches. */
function needs(choice) {
  if (choice.family === 'anthropic') return 'an Anthropic or OpenRouter key';
  if (choice.family === 'openai') return 'an OpenAI or OpenRouter key';
  return 'an OpenRouter key';
}

/** Every choice as the admins' page draws it, for the keys present. */
function choicesFor(present) {
  return CHOICES.map((c) => {
    const ok = reachable(c, present);
    return { id: c.id, label: labelFor(c.model), cost: c.cost, family: c.family, reachable: ok, runsOn: ok ? pickProvider(c.model, present) : null, needs: ok ? null : needs(c) };
  });
}

/**
 * What 'auto' would pick per task on these keys, for the page's "Automatic
 * uses" line: the models QuickMind's routing reaches as themselves.
 */
function autoUses(present) {
  return choicesFor(present).filter((c) => c.reachable).map((c) => c.label);
}

/**
 * Check an admin's choice against the keys present. Throws { status, code,
 * message } naming the first problem; returns the clean settings.
 */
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

/** The settings as the request path reads them ({ mode, commands, quick, long, web }), from a row. */
function settingsOut(row) {
  const out = { mode: row && row.models_mode === 'per_task' ? 'per_task' : 'auto' };
  for (const t of TASKS) out[t] = row ? (row[COLUMNS[t]] || null) : null;
  return out;
}

/**
 * The model a request's TASK runs on in a company's context: the admins'
 * choice in 'per_task', or null (QuickMind's routing). `models` is the
 * context's settings (llmAuth). A choice that is no longer one is null too:
 * the request falls back to the routing, which only ever picks a key the
 * company has.
 */
function modelForTask(models, task) {
  if (!models || models.mode !== 'per_task' || !TASKS.includes(task)) return null;
  const c = BY_ID.get(models[task]);
  return c ? c.model : null;
}

/** Which tasks a provider's key is the one that runs (for "can't remove: in use"). */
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

/** Why a key cannot be removed yet: the tasks whose chosen model runs only on it. */
function inUseMessage(tasks, label) {
  if (tasks.length >= TASKS.length) return `Every model you chose runs on this ${label} key. Choose Automatic, or models another key reaches, first.`;
  return `This ${label} key runs the model you chose for ${_list(tasks.map((t) => TASK_LABELS[t]))}. Choose another model for ${tasks.length > 1 ? 'them' : 'it'} first.`;
}

// ── Stored settings ─────────────────────────────────────────────────────────

async function getSettings(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query('SELECT * FROM company_ai_settings WHERE company_id = $1', [id]);
  return settingsOut(rows[0] || null);
}

/** An admin's choice, checked against the company's keys (`present`). */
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
