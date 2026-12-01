# Claude Connectors Directory — QuickMind submission

What gets QuickMind the Wispr Flow experience in Claude: a listing page at
`claude.ai/directory/connectors/<slug>` with the logo and a **Connect** button,
and no "suggested by an external link" warning. A custom-connector install
link (what "Add to Claude" opens today, ADR 0015) always shows that warning;
only a directory listing removes it.

Portal: claude.ai → Directory → **Submissions** (or
`https://claude.ai/admin-settings/directory/submissions/new`). It needs a
Team or Enterprise organisation and Owner (or directory) permission.

## Listing

| Field | Value |
|---|---|
| Name | QuickMind |
| Slug (permanent) | `quickmind` |
| Tagline (≤55) | Your meeting notes, notes and memory in Claude |
| Categories | Productivity; Meetings / Notes |
| Server URL | `https://api.tryquickmind.com/mcp` |
| Auth | OAuth 2.1, dynamic client registration (RFC 7591), PKCE S256 |
| Documentation URL | `https://www.tryquickmind.com/claude` *(publish before review)* |
| Privacy policy | `https://www.tryquickmind.com/privacy` |
| Support | support@tryquickmind.com |
| Security contact | security@tryquickmind.com |
| Icon | `https://api.tryquickmind.com/quickmind-icon-512.png` — the white brain alone on transparent (`brand/quickmind-mark-white-512.png`); Claude draws its own tile behind it. The `initialize` icons (`server/assets/connector-icon-{64,128}.png`) are the same mark. The favicon and app icon keep the graphite tile. |

**Description (≤2000):**

> QuickMind is a desktop AI assistant that records your meetings and keeps
> your notes and a memory of what matters to you. Connect it to Claude to ask
> about any of it, on the web, desktop or phone: "What did we decide in
> Tuesday's planning call?", "What are my action items from this week?",
> "Find my note about the Q3 budget."
>
> The connector is read-only. Claude can search and read your meeting notes
> (summaries, decisions, action items, transcripts), your QuickMind notes, your
> memory and your past QuickMind commands. It cannot change or delete
> anything, and it never sees your dictations. When you connect, you choose
> which of the four it may read, and you can disconnect at any time from
> QuickMind → Settings → Connect.
>
> Requires a QuickMind Pro or Max plan.

## Use cases (for the form)

1. Recall a meeting: "What did Sarah say about the launch date?" →
   `list_meetings` (query) → `get_meeting`.
2. Weekly action items: "List my action items from meetings since Monday" →
   `list_meetings` (since) → `get_meeting` for each.
3. Find a note: "Pull up my note on the hiring plan" → `list_notes` →
   `get_note`.
4. Personal context: "What's my manager's name and our team's current
   project?" → `search_memory`.

## Tools (all read-only: `readOnlyHint: true`, `destructiveHint: false`)

`search_memory`, `list_meetings`, `get_meeting`, `list_notes`, `get_note`,
`list_commands`, `get_command` — definitions in `server/mcpProtocol.js`.
Every tool has a title and annotations, names are well under 64 characters,
and descriptions say what the tool returns without telling Claude how to
behave.

## Data handling

- Only the categories the user ticks on the consent screen are served; they
  are enforced on every call (`connector_grants.categories`).
- Tokens are opaque, stored only as SHA-256, and valid only at `/mcp`. Access
  lasts 1 hour; refresh tokens rotate, and reuse revokes the grant.
- The plan is re-checked on every call, and access stops at once if it lapses.
- No data from Claude is stored; the connector only reads.
- More detail: `docs/DATA-HANDLING.md`, ADR 0015.

## Reviewer test account

A Pro account with real content in every category: at least five meetings
with notes and a transcript, several notes, memory facts and past commands.
Put the credentials only in the submission form, never in this repo.

## Status

Submitted and **approved as a community connector** on 2026-09-25 (automated
review of the listing). Publishing is self-serve from
`https://claude.ai/admin-settings/directory/submissions/quickmind`; once
published the listing is `https://claude.ai/directory/connectors/quickmind`.
The "Add to Claude" button (`desktop/lib/aiAppsLinks.js`,
`CLAUDE_DIRECTORY_URL`) and the site's `/claude` page point there.

The listing can be edited after publishing. If it still shows the icon Claude
cached from the first custom-connector install (the pre-2026-09-23 tile), upload
`brand/quickmind-icon-512.png` in the listing editor — the API already serves
the current mark in `initialize` (`serverInfo.icons`).

*Verified* (as opposed to community) is a separate Anthropic-side step:
`https://claude.com/docs/connectors/verification`.
