'use strict';

/**
 * routes/mcp.js — user-added MCP (Model Context Protocol) servers (ADR 0011).
 *
 * POST   /api/mcp/servers            — add a server, start its OAuth flow
 * POST   /api/mcp/servers/:id/complete — authenticated finalize (app-bound state)
 * GET    /api/mcp/servers            — list the user's servers + cached tools
 * DELETE /api/mcp/servers/:id        — remove a server
 * POST   /api/mcp/servers/:id/tools/refresh — re-run tools/list
 * POST   /api/mcp/servers/:id/tools/call    — confirm-first tool execution
 *
 * Desktop-only for v1 (ADR 0011) — always uses the app-bound loopback/deep-link
 * redirect, the same APP_REDIRECT_URIS the fixed-provider OAuth flow uses
 * (integrations/config.js), never a hosted web callback page.
 */

const express = require('express');
const { pool } = require('../db');
const authenticate = require('../middleware/authenticate');
const logger = require('../logger');
const { APP_REDIRECT_URIS } = require('../integrations/config');
const { startMcpOAuth, completeMcpOAuth, refreshMcpTools, callMcpTool } = require('../integrations/mcpClient');
const { consumeMcpState } = require('../integrations/mcpAuth');
const { invalidateCache } = require('../integrations/dataFetchers');
const { checkUrl } = require('../safeFetch');

const router = express.Router();

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// https only, and not an address on this machine or its network (SSRF, see
// safeFetch.js). It used to allow http on localhost "for local dev MCP
// servers", but this check runs on the API server: localhost there is the
// API itself and GoTrue, not the user's machine.
function isValidServerUrl(u) {
  if (typeof u !== 'string' || u.length > 2048) return false;
  try { checkUrl(u); return true; } catch { return false; }
}

function publicRow(r) {
  const tools = Array.isArray(r.tools_cache) ? r.tools_cache : [];
  return {
    id: r.id,
    name: r.name,
    serverUrl: r.server_url,
    status: r.status,
    toolCount: tools.length,
    tools: tools.map(t => ({ name: t.name, description: t.description })),
    lastError: r.status === 'error' ? r.last_error : null,
    connectedAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ── POST /api/mcp/servers — add a server, start its OAuth flow ───────────────

router.post('/servers', authenticate, async (req, res, next) => {
  try {
    const { name, server_url, redirect_uri } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    if (!isValidServerUrl(server_url)) {
      return res.status(400).json({ error: 'Enter the server\'s public https address.' });
    }
    // Same allowlist as the fixed-provider flow — never redirect an
    // authorization request to a URI we didn't choose.
    const redirectUri = (redirect_uri && APP_REDIRECT_URIS.includes(redirect_uri))
      ? redirect_uri
      : APP_REDIRECT_URIS[0];

    const userId = await resolveUserId(req);
    const { rows } = await pool.query(
      `INSERT INTO user_mcp_servers (user_id, name, server_url)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, server_url)
       DO UPDATE SET name = EXCLUDED.name, status = 'pending', last_error = NULL, updated_at = NOW()
       RETURNING id, server_url`,
      [userId, name.trim(), server_url]
    );
    const serverId = rows[0].id;

    try {
      const { authorizeUrl, state, alreadyAuthorized } = await startMcpOAuth({
        serverId, userId, serverUrl: server_url, redirectUri,
      });
      if (alreadyAuthorized) {
        refreshMcpTools({ id: serverId, user_id: userId, server_url }).catch(() => {});
        return res.json({ id: serverId, authorizeUrl: null });
      }
      return res.json({ id: serverId, authorizeUrl, state });
    } catch (e) {
      logger.warn('mcp', `startMcpOAuth failed for ${server_url}: ${e.message}`);
      await pool.query(
        `UPDATE user_mcp_servers SET status = 'error', last_error = $2, updated_at = NOW() WHERE id = $1`,
        [serverId, String(e.message || e).slice(0, 500)]
      );
      return res.status(502).json({ error: 'Could not start authorization with that MCP server.', id: serverId });
    }
  } catch (err) {
    next(err);
  }
});

// ── POST /api/mcp/servers/:id/complete — authenticated finalize ─────────────
// The desktop loopback caught {code, state} after the browser redirect and
// posts them here WITH its bearer token — same shape and same security
// property as POST /api/integrations/complete/:provider: the code can only
// ever be turned into stored tokens by the user who started this flow.

router.post('/servers/:id/complete', authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { state, code } = req.body || {};
    if (!state || !code) return res.status(400).json({ ok: false, error: 'Missing state or code' });

    const stateEntry = await consumeMcpState(state);
    // An organization's server finishes at /api/enterprise/mcp-servers (ADR 0040).
    if (!stateEntry || stateEntry.serverId !== id || stateEntry.kind) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired state' });
    }

    const userId = await resolveUserId(req);
    if (userId !== stateEntry.userId) {
      logger.warn('mcp', `servers/${id}/complete ownership mismatch: caller ${userId} != state ${stateEntry.userId}`);
      return res.status(403).json({ ok: false, error: 'State does not belong to the authenticated user' });
    }

    const { rows } = await pool.query(
      `SELECT id, server_url FROM user_mcp_servers WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: 'Server not found' });

    try {
      await completeMcpOAuth({
        serverId: id, userId, serverUrl: rows[0].server_url,
        code, codeVerifier: stateEntry.codeVerifier, redirectUri: stateEntry.redirectUri,
      });
    } catch (e) {
      logger.error('mcp', `completeMcpOAuth failed for ${id}: ${e.message}`);
      await pool.query(
        `UPDATE user_mcp_servers SET status = 'error', last_error = $2, updated_at = NOW() WHERE id = $1`,
        [id, String(e.message || e).slice(0, 500)]
      );
      return res.status(502).json({ ok: false, error: 'Failed to complete authorization.' });
    }

    const toolRow = (await pool.query(`SELECT * FROM user_mcp_servers WHERE id = $1`, [id])).rows[0];
    refreshMcpTools(toolRow).catch(() => {});
    invalidateCache(userId);
    logger.info('mcp', `MCP server ${id} connected for user ${userId}`);
    res.json({ ok: true, id });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/mcp/servers — list the user's servers ───────────────────────────

router.get('/servers', authenticate, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const { rows } = await pool.query(
      `SELECT * FROM user_mcp_servers WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    res.json({ servers: rows.map(publicRow) });
  } catch (err) {
    next(err);
  }
});

// ── DELETE /api/mcp/servers/:id ───────────────────────────────────────────────

router.delete('/servers/:id', authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = await resolveUserId(req);
    const { rowCount } = await pool.query(
      `DELETE FROM user_mcp_servers WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (!rowCount) return res.status(404).json({ error: 'Server not found' });
    invalidateCache(userId);
    logger.info('mcp', `MCP server ${id} removed for user ${userId}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ── POST /api/mcp/servers/:id/tools/refresh ───────────────────────────────────

router.post('/servers/:id/tools/refresh', authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = await resolveUserId(req);
    const { rows } = await pool.query(`SELECT * FROM user_mcp_servers WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (!rows.length) return res.status(404).json({ error: 'Server not found' });
    const tools = await refreshMcpTools(rows[0]);
    res.json({ ok: true, toolCount: tools.length });
  } catch (err) {
    next(err);
  }
});

// ── POST /api/mcp/servers/:id/tools/call — confirm-first execution ──────────
// Only ever called from the desktop confirm card's "Send" action, mirroring
// POST /api/integrations/actions/:provider/:action. Never auto-invoked from
// the AI pipeline — see integrations/dataFetchers.js's prompt injection,
// which only lists tools as PROPOSABLE actions, never executes them.

router.post('/servers/:id/tools/call', authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { toolName, arguments: toolArgs } = req.body || {};
    if (!toolName || typeof toolName !== 'string') {
      return res.status(400).json({ ok: false, error: 'toolName is required' });
    }
    const userId = await resolveUserId(req);
    const { rows } = await pool.query(`SELECT * FROM user_mcp_servers WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (!rows.length) return res.status(404).json({ ok: false, error: 'Server not found' });
    if (rows[0].status !== 'connected') {
      return res.status(409).json({ ok: false, error: `Server is not connected (${rows[0].status})` });
    }

    const result = await callMcpTool(rows[0], toolName, toolArgs && typeof toolArgs === 'object' ? toolArgs : {});
    if (result.ok) invalidateCache(userId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
