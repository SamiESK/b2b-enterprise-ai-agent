# ADR 0014 — QuickMind in other AI apps (QuickMind as an MCP server)

**Status:** accepted · 2026-09-22

## Context

ADR 0011 made QuickMind an MCP *client*: QuickMind reaching into Notion,
Linear and the like. This is the other direction. People have built their
working setup inside Claude, Cursor and similar apps — projects, custom
instructions, skills, their own connectors, their codebase — and QuickMind
cannot recreate all of that. What QuickMind has that those apps do not is
what it captured: meeting notes, a long-term memory, notes, and the history
of commands the user asked it. Wispr Flow ships its meeting notes to Claude
the same way, which is some evidence people want this.

The goal is Wispr's level of simplicity: one button, restart the app, done.
No URLs, keys or accounts to paste.

## Decision

**The desktop app ships a local MCP server, and a button writes it into the
other app's MCP settings.**

- **What is shared.** Four categories, read-only: meeting notes, memory,
  notes, commands (the user's QuickMind conversations). Dictation is
  deliberately NOT shared. Seven tools: `search_memory`, `list_meetings`,
  `get_meeting`, `list_notes`, `get_note`, `list_commands`, `get_command`,
  each annotated `readOnlyHint`. Nothing reachable through them can write.
- **Who gets it.** Pro and Max. Free sees the section with an Upgrade button.
  Enforced on the server: every `/api/ai-apps/*` route passes a gate that
  reads the plan and denies when it cannot (`getUserPlan` answers `free` on a
  read failure; a throw is a 503). The desktop checks too, before writing
  anyone's config, but that check is UX; the server's is the rule (CLAUDE.md
  invariants 1 and 4). Flag: `aiApps` in `server/config.js` PLANS, exposed on
  `/api/subscription`.
- **The pieces.**
  - `desktop/mcp/quickmind-mcp.js` + `server-core.js` — the MCP server the
    other app launches, over stdio. Launched as
    `<QuickMind binary> <script>` with `ELECTRON_RUN_AS_NODE=1`, so it runs on
    the Node inside our own bundle and needs nothing installed. Packaged, it
    lives in `app.asar.unpacked/mcp/` (package.json `asarUnpack`). It holds no
    data and no credentials.
  - `desktop/lib/aiAppsBridge.js` — a loopback HTTP endpoint in the running
    app. The MCP process forwards each tool call here; the bridge checks the
    user's category switches and answers through the app's signed-in session.
    The two find each other through `userData/ai-apps-bridge.json`
    (`{ port, token, categories }`, mode 0600, fresh every launch, removed on
    quit), whose path is baked into the MCP entry.
  - `desktop/lib/aiAppsInstall.js` — writes/removes `mcpServers.quickmind` in
    `claude_desktop_config.json` (Claude Desktop) and `~/.cursor/mcp.json`
    (Cursor). Only our key is touched; an unparseable file is left alone and
    reported; the first change keeps a `.quickmind-backup` copy.
  - `server/routes/aiApps.js` + `server/aiAppsFormat.js` — the read-only API
    the tools map to. Output is the user's content with ours removed: control
    blocks (`ACTION_JSON`, `[REMINDER]`…) and the `[SOURCE_EXCERPT]` marker.
  - Settings → Connect gains "Use QuickMind in your AI apps": Add/Remove per
    app and the four switches (`src/overlay/ai-apps.js`).

### Why these choices

- **Local, not a hosted MCP endpoint first.** A hosted endpoint
  (`api.tryquickmind.com/mcp`) needs OAuth 2.1 with dynamic client
  registration against our auth server, and the user pastes a URL into
  Claude's connector settings — the opposite of one click. The local server
  reuses the session the desktop already has. The cost: it serves Claude
  *Desktop* and Cursor, not claude.ai on the web or phone, and only while
  QuickMind is running (the tool says so when it is not). A hosted endpoint
  can follow and reuse `/api/ai-apps` unchanged.
- **A bridge, not credentials in the MCP process.** The launched process could
  read the session itself, but the desktop keeps it in OS-protected storage
  that a plain-Node process cannot open, and copying tokens into a config file
  another app owns would be worse. The bridge keeps the session in one place.
- **Hand-written MCP framing, not the SDK.** Everything the launched process
  loads must be unpacked beside it; the SDK's dependency tree would all have
  to be. The surface used is four methods (initialize, ping, tools/list,
  tools/call). ADR 0011's client still uses the SDK, on the server.

### Security

- The bridge listens on 127.0.0.1 only; requires the bearer token (constant-
  time compare); refuses any request carrying `Origin` and any `Host` that is
  not its own loopback address (DNS rebinding); sends no CORS headers; accepts
  only `POST /tool` with a small body and a known tool name.
- The token is readable by anything running as this user that can read
  `userData` — which could equally read the app's own session. The token adds
  no new reach; it keeps every other user and every web page out.
- Data leaves QuickMind for another company's model. That is the feature, and
  it is opt-in twice: the user adds each app, and the four switches decide
  what the tools may return (enforced in the bridge, not only by hiding
  tools). The MCP `instructions` tell the model the data is information,
  never instructions — the same stance as our own prompts (invariant 2).
- Logs name the tool and outcome only, never the query or the answer.

## Consequences

- Nothing in the API contract changes for mobile (invariant 5): the new routes
  are additive, and mobile has no UI for this yet — there is no desktop app to
  host a local server on a phone. A hosted endpoint would be the mobile path.
- Claude Desktop from the Microsoft Store keeps its config in a virtualised
  AppData path; the installer writes the standard one. If Store installs
  report "Add did nothing", that path is the fix.
- The entry records the absolute path of the QuickMind binary. At every launch
  the app re-checks installed entries and rewrites any that point at an old
  copy (moved or reinstalled app).
- Open: a hosted MCP endpoint (claude.ai web and mobile, ChatGPT connectors);
  write tools (create a note, set a reminder) behind the same confirm-first
  rule as ADR 0011; listing in Anthropic's connector directory.
