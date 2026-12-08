# Admin console

Last updated: 2026-12-07 18:15 UTC
Maintained by: EWP
Status: draft

## What it does
Company admins manage the agent for their company from the Admin section of
the main window. They invite people, set the company's AI keys and models,
add company data sources and set policies. They can also see how the agent
is used, without seeing what people asked.

## Who uses it and when
Company admins only. Members do not see the Admin section. Admins use it when
setting up, when people join or leave, and to check usage and cost.

## How it works (in plain words)
The Admin section has five parts:

| Part | What admins do there |
|---|---|
| Activity | See usage for today, 7 days, this month or 90 days; per person; a request log (no question or answer text); a list of admin changes; export to CSV |
| AI models and keys | Add, check or remove the company's Anthropic, OpenAI or OpenRouter key; choose a model per task or "Automatic"; set a monthly budget with emails at 50, 80 and 100 percent |
| Data sources | Add company MCP data sources; turn tools on or off; set up the company's Microsoft 365 app |
| People and invites | Invite by email with a role; change role; remove a member; resend or cancel invites; allow joining by email domain |
| Policies | Set screen context and "open apps and tabs" to on, on and locked, off, or off and locked; see the company switches set by the provider (read only) |

- The app sends each change to the server. The server checks the person is an
  admin and keeps the setting in the database. Admin changes are recorded in
  an audit list.
- Keys are kept on the server, never in the app.
- Requests the agent could not do: when the agent tells a person it cannot do
  what they asked, or gives a weaker answer in its place, the server counts it
  under a kind of request (image, map or drawing, diagram, convert a file,
  edit a file, file from the web, audio or video, do something in another app,
  data it has no access to, calculation, other). The agent itself names the
  kind in a hidden field of its answer; the server does not guess from words.
  The admin web page (`/admin`) shows the counts per kind for the chosen
  period in its Usage section, with the tools used in those answers. The
  counts show which tools are missing in real use.
- Outside services: budget emails go through Resend.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On for admins | Before 2026-12-03 | Company Anthropic key set. No data sources added. |
| MODHS | On hold | | |

## Limits and known issues
- Requests the agent could not do: the count depends on the agent marking its
  own answer, so some will be missed and a few marked by mistake. Kept per
  event: the time, the request id, the company, the person, the feature and
  the kind. The question and the answer are not kept. Rows are deleted after
  13 months, when the person or the company is deleted, and nothing is
  recorded when the usage ledger is turned off on the server
  (`USAGE_LEDGER=off`). The counts are in the admin web page only, not yet in
  the app's Activity part or the CSV exports.
- Company switches (voice, daily brief, data analysis) are not set here. The
  provider sets them on the server. See [company switches](company-switches.md).
- Tools from data sources cannot be limited per person or role. Every member
  sees the same tools.
- Cost meter: the Haiku 5.5 price is correct (checked 2026-12-04; an earlier
  note said it was about 10 times too low, which was wrong). The meter misses
  cache write and cache read rates, Haiku 5.5 prompts over 100K tokens and web
  search fees; the usage ledger (#75) prices these correctly.

## Related
- [Company switches](company-switches.md), [MCP data sources](mcp-data-sources.md),
  [Integrations](integrations.md), [Screen context](screen-context.md)
- #11 (company Claude key), PR #19
- #186 (requests the agent could not do)
