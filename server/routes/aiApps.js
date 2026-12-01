'use strict';

/**
 * /api/ai-apps — QuickMind's data, read by OTHER AI apps (ADR 0014).
 *
 * The desktop app runs a small MCP server that Claude Desktop, Cursor and the
 * like launch; its tools land here, through the desktop's own signed-in
 * session. Four things are reachable — memory, meeting notes, notes, and past
 * commands — and nothing here writes. Dictation is deliberately absent.
 *
 * ── PRO AND MAX ONLY, ENFORCED HERE ─────────────────────────────────────────
 * The desktop hides the feature on Free, but a client check is a suggestion
 * (CLAUDE.md invariant 4). Every route passes `requireAiApps`, which reads the
 * plan and DENIES when it cannot: `getUserPlan` answers 'free' on a read
 * failure, and anything thrown is a 503 — never a pass (invariant 1).
 *
 * ── WHAT LEAVES ─────────────────────────────────────────────────────────────
 * The user's own content, and only after aiAppsFormat has removed ours:
 * control blocks, internal markers. The caller is another company's model, so
 * nothing here carries instructions — it is data the user chose to share.
 */

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { upsertUser } = require('../conversationSync');
const { getUserPlan } = require('../planGate');
const { getPlan }  = require('../config');
const logger       = require('../logger');
const F            = require('../aiAppsFormat');

const router = express.Router();
router.use(authenticate);

/** Per-user request budget. Claude may call several tools per answer; this is
 *  an abuse backstop, not a cost gate (the limiter fails open by design). */
const RATE = { max: 120, windowSeconds: 60 };

async function requireAiApps(req, res, next) {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const planName = await getUserPlan(userId);
    if (!getPlan(planName).aiApps) {
      return res.status(403).json({
        error: 'Using QuickMind in Claude and other AI apps is included with Pro and Max.',
        code: 'plan_required',
      });
    }
    const { hit } = require('../rateLimit');
    const rl = await hit('aiapps', userId, RATE);
    if (!rl.ok) return res.status(429).json({ error: 'Too many requests from your AI app — try again in a minute.', code: 'rate_limited' });
    req.qmUserId = userId;
    req.qmPlan = planName;
    next();
  } catch (e) {
    // Fail CLOSED: an unverifiable plan is not Pro.
    logger.warn('ai-apps', `gate failed — denying: ${e.message}`);
    res.status(503).json({ error: 'Could not verify your plan — try again shortly.', code: 'gate_unavailable' });
  }
}
router.use(requireAiApps);

// GET /api/ai-apps/status — what the desktop shows before offering the tools.
router.get('/status', (req, res) => {
  res.json({ allowed: true, plan: req.qmPlan });
});

// ── The reads ───────────────────────────────────────────────────────────────
// The queries live in aiAppsService.js, shared with the hosted connector
// (routes/connectorMcp.js). Each answer carries `text` — the exact words the
// model gets — so the desktop bridge relays rather than re-formats.
const S = require('../aiAppsService');
const { formatToolResult } = F;

function _send(res, tool, data, notFound) {
  if (data === null) return res.status(404).json({ error: notFound });
  res.json({ ...data, text: formatToolResult(tool, data) });
}

function _fail(res, what, e) {
  if (e && e.statusCode === 400) return res.status(400).json({ error: e.message });
  logger.warn('ai-apps', `${what} failed: ${e && e.message}`);
  res.status(500).json({ error: `Could not load ${what}` });
}

router.get('/memory/search', async (req, res) => {
  try { _send(res, 'search_memory', await S.searchMemory(req.qmUserId, { query: req.query.query, limit: req.query.limit })); }
  catch (e) { _fail(res, 'memory', e); }
});

router.get('/meetings', async (req, res) => {
  try { _send(res, 'list_meetings', await S.listMeetings(req.qmUserId, { query: req.query.query, since: req.query.since, limit: req.query.limit })); }
  catch (e) { _fail(res, 'meetings', e); }
});

router.get('/meetings/:id', async (req, res) => {
  try { _send(res, 'get_meeting', await S.getMeeting(req.qmUserId, req.params.id, { transcript: String(req.query.transcript || '') === '1' }), 'Meeting not found'); }
  catch (e) { _fail(res, 'the meeting', e); }
});

router.get('/notes', async (req, res) => {
  try { _send(res, 'list_notes', await S.listNotes(req.qmUserId, { query: req.query.query, limit: req.query.limit })); }
  catch (e) { _fail(res, 'notes', e); }
});

router.get('/notes/:id', async (req, res) => {
  try { _send(res, 'get_note', await S.getNote(req.qmUserId, req.params.id), 'Note not found'); }
  catch (e) { _fail(res, 'the note', e); }
});

router.get('/commands', async (req, res) => {
  try { _send(res, 'list_commands', await S.listCommands(req.qmUserId, { query: req.query.query, limit: req.query.limit })); }
  catch (e) { _fail(res, 'commands', e); }
});

router.get('/commands/:id', async (req, res) => {
  try { _send(res, 'get_command', await S.getCommand(req.qmUserId, req.params.id), 'Conversation not found'); }
  catch (e) { _fail(res, 'the conversation', e); }
});

module.exports = router;
module.exports.requireAiApps = requireAiApps;
