# MCP data sources

Last updated: 2026-12-04 19:46 UTC
Maintained by: EWP
Status: draft

## What it does
A company can connect its own systems to the agent through MCP, a standard
way for an AI to call tools on another system. Once added, the agent can
look things up in those systems when a user asks.

## Who uses it and when
Admins add and manage data sources. All members then benefit when they ask
questions about company data.

## How it works (in plain words)
- An admin adds a data source in the admin console (Data sources): name,
  address, a short description, and how people sign in to it:
  - shared: an admin signs in once and it works for everyone;
  - each: every person signs in with their own account in Settings, Connect.
- The server lists the tools the source offers. Only read-only tools are on
  at first; the admin can turn others on or off and refresh the list.
- When a user asks something, the server gives the AI the tools that are on.
  The AI calls them through the server, and the results go into the answer.
  Calls that change something ask the user to confirm first.
- Sign-in tokens are kept, encrypted, in the server's database.
- Outside services: the company's own MCP server. Its results go to the AI
  provider with the question.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On in code; none connected | Before 2026-12-03 | |
| MODHS | On hold | | |

## Limits and known issues
- Up to 20 data sources per company.
- Tools cannot be limited per person or role: every member sees the same
  tools. Per-user access must be done by the data source itself (for
  example with "each" sign-in).
- The address must be public HTTPS, unless IT lists internal addresses in the
  server settings.
- Calculations on MCP data are planned for part 2 of
  [data analysis](data-analysis.md) (#23).

## Related
- [Long tasks](long-tasks.md): how a data source says an answer will take minutes (the job convention)
- [Admin console](admin-console.md), [Integrations](integrations.md)
- #23
