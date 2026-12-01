'use strict';

/**
 * POST /mcp — QuickMind's hosted MCP server for Claude's custom connectors
 * (ADR 0015): claude.ai on the web, and through it the Claude phone and
 * desktop apps.
 *
 * Streamable HTTP, stateless: each POST carries one JSON-RPC message and gets
 * one JSON answer (a notification gets 202). No SSE stream, no session — every
 * tool is a single read, so there is nothing to keep open.
 *
 * The protocol is mcpProtocol.js, the same file the desktop ships for Claude
 * Desktop and Cursor (a test holds them identical), and the tools run
 * aiAppsService.runTool — so a tool reads the same wherever it is used.
 *
 * ── WHO GETS IN ─────────────────────────────────────────────────────────────
 * Only a connector access token (connectorAuth.js): hashed lookup, unexpired,
 * grant not revoked. Anything else is a 401 carrying the RFC 9728 pointer,
 * which is how Claude discovers where to sign in. A normal QuickMind session
 * is NOT accepted here, and a connector token is not accepted anywhere else
 * (it is not a GoTrue JWT, so `authenticate` refuses it).
 * The plan is re-checked on every tool call: a lapsed Pro plan stops the tools
 * at once, not when the token expires (fail closed).
 */

const express = require('express');
const { pool } = require('../db');
const logger = require('../logger');
const O = require('../connectorOAuth');
const P = require('../mcpProtocol');
const S = require('../aiAppsService');
const { BASE } = require('../integrations/config');

const router = express.Router();
const jsonBody = express.json({ limit: '64kb' });

/** Browsers must not reach this; Claude calls it server-to-server. If an
 *  Origin is present it must be Claude's own (MCP spec: validate Origin). */
const ALLOWED_ORIGINS = new Set(['https://claude.ai', 'https://claude.com']);

let _icons = null;
function _iconList() {
  if (_icons) return _icons;
  const fs = require('fs');
  const path = require('path');
  _icons = [64, 128].map((px) => {
    try {
      const b64 = fs.readFileSync(path.join(__dirname, '..', 'assets', `connector-icon-${px}.png`)).toString('base64');
      return { src: `data:image/png;base64,${b64}`, mimeType: 'image/png', sizes: [`${px}x${px}`] };
    } catch { return null; }
  }).filter(Boolean);
  return _icons;
}

function _unauthorized(res, error) {
  res.set('WWW-Authenticate', O.wwwAuthenticate(BASE, error));
  res.status(401).json({ error: error || 'unauthorized', error_description: 'Connect QuickMind to use these tools.' });
}

/** The grant behind an access token, or null. Exported for tests. */
async function grantForToken(token) {
  if (typeof token !== 'string' || !token.startsWith('qmca_') || token.length > 200) return null;
  const { rows } = await pool.query(
    `SELECT g.id, g.user_id, g.categories
     FROM connector_tokens t JOIN connector_grants g ON g.id = t.grant_id
     WHERE t.token_hash = $1 AND t.kind = 'access' AND t.expires_at > NOW() AND g.revoked_at IS NULL`,
    [O.hashSecret(token)]
  );
  return rows[0] || null;
}

async function _allowedPlan(userId) {
  try {
    const { getUserPlan } = require('../planGate');
    const { getPlan } = require('../config');
    return !!getPlan(await getUserPlan(userId)).aiApps;
  } catch { return false; }   // fail closed
}

router.get('/mcp', (_req, res) => { res.set('Allow', 'POST'); res.status(405).json({ error: 'Use POST' }); });
router.delete('/mcp', (_req, res) => { res.set('Allow', 'POST'); res.status(405).json({ error: 'No sessions' }); });

router.post('/mcp', jsonBody, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).json({ error: 'Origin not allowed' });

  const m = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''));
  if (!m) return _unauthorized(res);
  let grant;
  try { grant = await grantForToken(m[1]); }
  catch (e) { logger.warn('connector', `token lookup failed: ${e.message}`); return res.status(503).json({ error: 'Try again shortly' }); }
  if (!grant) return _unauthorized(res, 'invalid_token');

  try {
    const { hit } = require('../rateLimit');
    const rl = await hit('connmcp', grant.user_id, { max: 120, windowSeconds: 60 });
    if (!rl.ok) return res.status(429).json({ error: 'Too many requests — try again in a minute.' });
  } catch { /* the limiter fails open */ }

  const msg = req.body;
  if (Array.isArray(msg)) {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } });
  }

  pool.query(
    `UPDATE connector_grants SET last_used_at = NOW() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL '5 minutes')`,
    [grant.id]
  ).catch(() => {});

  const categories = O.normalizeCategories(grant.categories);
  const answer = await P.handleMessage(msg, {
    enabledCategories: () => categories,
    icons: _iconList(),
    callTool: async (name, args) => {
      if (!(await _allowedPlan(grant.user_id))) {
        return { text: 'Using QuickMind in Claude needs QuickMind Pro or Max. Upgrade in the QuickMind app under Settings → Subscription.', isError: true };
      }
      const t0 = Date.now();
      try {
        const r = await S.runTool(grant.user_id, name, args, { categories });
        logger.info('connector', `${name} → ${r.isError ? 'error' : 'ok'} (${Date.now() - t0}ms)`);
        return r;
      } catch (e) {
        logger.warn('connector', `${name} failed: ${e.message}`);
        return { text: e && e.statusCode === 400 ? e.message : 'QuickMind couldn’t complete that. Try again.', isError: true };
      }
    },
  });
  if (!answer) return res.status(202).end();   // a notification
  res.json(answer);
});

module.exports = { router, grantForToken };
