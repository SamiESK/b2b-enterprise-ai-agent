# ADR 0015 — Hosted Claude connector (QuickMind as a remote MCP server + OAuth 2.1 server)

**Status:** accepted · 2026-09-23

## Context

ADR 0014 put QuickMind's tools into Claude Desktop and Cursor through a local
MCP server the desktop app writes into their config. That reaches only the
desktop apps, only while QuickMind runs, and Claude lists it as "Local dev"
with no logo.

Users want QuickMind in **Claude on the web and on their phone**. The only way
into those is a *custom connector*: a public HTTPS MCP server that Claude's
cloud calls, with the user signing in through OAuth. A connector added on
claude.ai is automatically available in the Claude iOS/Android and desktop
apps. Claude's requirements (claude.com/docs/connectors/building):
Streamable HTTP; OAuth 2.1 with RFC 9728 resource metadata, RFC 8414 server
metadata and a `WWW-Authenticate` pointer on 401; dynamic client registration
(RFC 7591) or CIMD; PKCE S256 mandatory; rotating refresh tokens for public
clients; redirect `https://claude.ai/api/mcp/auth_callback` (Claude Code uses
loopback).

## Decision

**The API is also an MCP server at `https://api.tryquickmind.com/mcp`, and its
own OAuth 2.1 authorization server under `/connector/*`.**

- **Same tools, same words.** `mcpProtocol.js` is the file the desktop ships as
  `mcp/server-core.js` (a test holds them identical); the tools run
  `aiAppsService.runTool`, which the desktop's `/api/ai-apps` routes also use,
  and the server now produces the final text (`formatToolResult`) for both.
- **Stateless Streamable HTTP.** One POST, one JSON answer; notifications get
  202; no SSE, no session. Every tool is a single read.
- **Sign-in** is a page the API serves: email + password, or Google through
  GoTrue with PKCE; an account with two-step verification must pass it
  (`mfaRequired`, fail closed). Then consent with the four categories, which
  are stored on the grant and enforced on every call.
- **Our own tokens, not GoTrue's.** GoTrue has an OAuth-server mode, but its
  tokens are ordinary QuickMind sessions valid on every route, including the
  ones that send email. A token held by another company's servers must not be.
  Ours are opaque (`qmca_…` / `qmcr_…`), stored only as SHA-256, and accepted by
  exactly one handler; a QuickMind session is not accepted at `/mcp`.
- **Pro and Max only**, fail closed, checked when the code is issued, when it
  is exchanged, on every refresh, and on every tool call — a lapsed plan stops
  the tools at once, not when a token expires.

### Security

- Registration accepts only known AI apps' callbacks — Claude's exact URIs,
  HTTPS on ChatGPT's and Gemini's own hosts, and loopback
  (`CONNECTOR_EXTRA_REDIRECTS` adds exact HTTPS URIs). An open list would let
  any site present "Sign in to QuickMind" and collect a code.
- Until the client and redirect are validated, authorize errors render a page
  and are never redirected. After that, errors go back to the client per spec.
- The authorize parameters travel through the page's steps as one HMAC-signed
  blob (key derived from `INTEGRATION_ENCRYPTION_KEY`; absent → sign-in off),
  so nothing can be swapped between "sign in" and "approve".
- Codes: single use (atomic claim), 5 minutes, PKCE-bound, client- and
  redirect-bound. Refresh tokens rotate; presenting a spent one revokes the
  whole grant (one of the two holders is not the client).
- In-flight sign-in state (the Google PKCE verifier, an aal1 session awaiting
  its code) is encrypted at rest in `connector_pending`, minutes-long.
- The page: strict CSP with a per-request nonce, `frame-ancestors 'none'`,
  data as escaped JSON written with `textContent`.
- These routes mount before the app's CORS middleware (the page posts to its
  own origin; `/mcp` is server-to-server) and never emit CORS headers. `/mcp`
  refuses any browser `Origin` other than Claude's.
- Users see and revoke connections in QuickMind → Settings → Connect
  (`/api/connector/grants`).

## Consequences

- **One infrastructure change:** GoTrue must allow the Google return URL
  (`/connector/authorize/google/return**` in `gotrue_uri_allow_list`) — a
  `terraform apply`. Until then Google sign-in on the connector page fails;
  email + password works.
- **One button per app, all to this connector** (amended 2026-09-23). Having
  both the local connector (ADR 0014) and this one showed Claude users two
  QuickMinds, one labelled "Local dev". Settings → Connect now follows the
  shape Wispr Flow's MCP page made familiar: a card per app — Claude (web,
  desktop and phone from one connection), ChatGPT, Gemini — each with one
  "Add to …" button, and "All other apps": copy the URL, add it as a custom
  connector, approve in the browser. Cursor is deliberately not offered. Links
  are built in main (`lib/aiAppsLinks.js`). Claude uses its documented install
  link (`claude.ai/customize/connectors?modal=add-custom-connector&connectorName=…&connectorUrl=…`),
  which opens the add dialog pre-filled — one click to confirm. ChatGPT and
  Gemini publish no such link and their settings cannot be deep-linked, so the
  button copies the address, opens the app, and the card lists that app's
  exact clicks. (An earlier community link form, `settings/connectors` with
  `mcpName`/`mcpServerUrl`, now lands on a "Connectors have moved" page.) What an app may read is chosen on the consent screen; connected
  apps show Connected + Disconnect. At launch QuickMind removes any local
  entry an earlier build wrote (only entries carrying `QM_BRIDGE_FILE`). The
  local server's code (`desktop/mcp`, `lib/aiAppsBridge.js`) stays in the
  bundle, unused, should an offline mode be wanted.
- Registration also accepts ChatGPT's and Gemini's callbacks: any
  HTTPS path on their exact hosts (`TRUSTED_HOSTS`), since their paths are
  per-connection or undocumented; desktop tools use loopback.
- `server/scripts/connector-e2e.js` runs the whole flow against a scratch
  Postgres (it is not in CI, which has none); the official MCP SDK's OAuth
  client completes discovery → DCR → sign-in → tools against it.
- **Listed (2026-09-25).** The submission (`docs/claude-directory-submission.md`)
  was approved as a *community* connector by Anthropic's automated review; the
  listing is `claude.ai/directory/connectors/quickmind` and is published from
  the submission portal. "Add to Claude" now opens that page (logo, description,
  one Connect button, no "external link" warning) instead of the
  custom-connector install link. A *verified* connector is a separate,
  Anthropic-side step (claude.com/docs/connectors/verification).
- Open: CIMD as an alternative to DCR; write tools behind confirm-first (ADR
  0011's rule).
