'use strict';


const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { upsertUser } = require('../conversationSync');
const { getUserPlan } = require('../planGate');
const { getPlan }  = require('../config');
const logger       = require('../logger');
const F            = require('../aiAppsFormat');

const router = express.Router();
router.use(authenticate);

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
    logger.warn('ai-apps', `gate failed — denying: ${e.message}`);
    res.status(503).json({ error: 'Could not verify your plan — try again shortly.', code: 'gate_unavailable' });
  }
}
router.use(requireAiApps);

router.get('/status', (req, res) => {
  res.json({ allowed: true, plan: req.qmPlan });
});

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
