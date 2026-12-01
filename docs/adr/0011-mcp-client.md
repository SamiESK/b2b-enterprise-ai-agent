# ADR 0011 — QuickMind as an MCP client (user-added Model Context Protocol servers)

**Status:** accepted · 2026-09-16

## Context

Users asked whether QuickMind could use "their Claude account and its
extensions." It can't — claude.ai (Connectors, Projects) and the Claude
Developer API (what `server/openrouterClient.js` calls via OpenRouter,
ADR 0001) are separate credential systems; there is no mechanism for a
third-party app to act as a user's claude.ai session.

The buildable version of the idea is real, though: MCP (Model Context
Protocol) is the open standard claude.ai's Connectors are built on, and it
isn't Anthropic-account-tied. Any app can be an MCP *client*. QuickMind
already has one integration shape for third-party write actions — Google's
confirm-first `send_email`/calendar actions
(`server/integrations/actions.js`, `ai.js`'s `ACTION_JSON` → SSE
`type:'action'` → confirm card → `POST /api/integrations/actions/:provider/:action`)
— and MCP tools fit that same shape: arbitrary named operations with a
schema, on a token QuickMind holds server-side.

## Decision

**QuickMind's backend is the MCP client — not the desktop or mobile app,
and not a pass-through to Anthropic's own server-side MCP connector.**
Anthropic's Messages API `mcp_servers` connector only functions when calling
`api.anthropic.com` directly; QuickMind routes every model call through
OpenRouter (ADR 0001) precisely so model choice isn't hardcoded to
Anthropic, so that mechanism doesn't apply here. Instead, `server/integrations/mcpClient.js`
plays the same role toward a user's MCP server that `actionEngine`-adjacent
code already plays toward Google: connect, list tools, call a tool,
return the result — independent of which model OpenRouter ultimately
routes the turn to.

**Auth is full OAuth 2.1 with dynamic client registration (RFC 7591), not a
static API key.** Real remote MCP servers overwhelmingly require this —
they issue OAuth bearer tokens, not a service's native API key (a Notion
`ntn_...` integration token, for example, does not work as an MCP bearer
token; these are different credential systems even for the same provider).
A static-key-only client would fail to connect to most real servers.
Servers are discovered per the MCP Authorization spec
(`.well-known/oauth-protected-resource`, falling back to RFC 8414), then a
client is dynamically registered against that server's own
`registration_endpoint` — there is no fixed `client_id` per server the way
`server/integrations/config.js`'s `PROVIDERS` map has for Google/Slack/etc.,
because the server is user-supplied, not one QuickMind pre-registered with.

**Every MCP tool call is confirm-first — no auto-execute loop.** Google's
two paths exist because Google's actions are individually hand-written and
reviewed (`integrations/actions.js`) or scoped strictly to reads
(`integrations/googleTools.js`'s `runGoogleReadTools`, auto-executed).
An MCP server's tools are arbitrary third-party code with no such review;
QuickMind has no basis to trust an unannotated (or even
`readOnlyHint`-annotated) tool enough to run it without the user seeing the
call first. The existing action-confirm plumbing
(`ai.js:1213-1239`, the desktop confirm card in
`desktop/src/overlay/ipc-handlers.js`) already draws this exact line for
Google writes; MCP tool calls reuse it rather than getting a second,
looser path.

**Desktop only for v1; the server API is shaped so mobile can add UI later
without a contract change.** This does not relax CLAUDE.md's "a backend
change ships to both clients" invariant — that invariant is about a
consistent API contract, not simultaneous UI. `GET/POST/DELETE
/api/mcp/servers` return the same shape either client would consume.

**A new table, not an overload of `user_integrations`.** `user_integrations`
is `UNIQUE(user_id, provider)` — one row per fixed provider key. MCP
servers are arbitrary user-supplied URLs, and a user may add several, so
`user_mcp_servers` is its own table (`UNIQUE(user_id, server_url)`),
carrying the per-server discovery metadata (`authorization_endpoint`,
`token_endpoint`, `registration_endpoint`, dynamically-registered
`oauth_client_id`/`oauth_client_secret`) alongside the encrypted tokens.
Secrets go through the existing `server/integrations/crypto.js` AES-256-GCM
helper — no second encryption scheme.

## Consequences

- New outbound trust boundary: QuickMind's server now makes authenticated
  calls to servers it does not operate and did not choose — anything a user
  points it at. The confirm-first requirement and the untrusted-content
  quarantine (CLAUDE.md invariant 2 — MCP tool *results* are sanitized the
  same way `integrations/toolLoop.js` sanitizes Gmail/Calendar rows before
  they re-enter the prompt) are the mitigations; there is no allowlist of
  approved MCP servers.
- Dynamic client registration means a client_id/secret is minted per
  (user, server) pair rather than reused across users the way the fixed
  `PROVIDERS` OAuth apps are — more rows, no shared-app rate-limit
  exposure.
- Mobile has no MCP UI yet; a user can only manage MCP servers from
  desktop until that follow-up ships.
- Adds a new server dependency, the official `@modelcontextprotocol/sdk`,
  for the Streamable HTTP transport and JSON-RPC framing rather than
  hand-rolling the protocol.
