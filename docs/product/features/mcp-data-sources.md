# MCP data sources

Last updated: 2026-12-08 20:10 UTC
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
- When there are many tools, the AI is not shown all of them at once. It gets
  a short catalogue instead: each tool's name and one line about it, grouped
  by where it reads (calendar, mail, files, notes, meetings, memory, web
  pages, library, and each data source by its name). The AI loads the groups
  or tools it needs with `findTools`, and only those are sent from then on.
  Tools an admin switched off are not in the catalogue. A small set (for
  example Microsoft 365, calendar and the library, with no data source) is
  sent in full, as before (#188).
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
- One answer from a data source is used up to 200,000 characters. A bigger
  one is cut while it is read; the step shows "found, only the first part
  read", and the agent says only part was read and can ask for a narrower
  search or the next page. One question reads up to 400,000 characters from
  data sources in all.
- A data source call that does not answer within 45 seconds is given up; the
  step shows "didn't answer in time" and the agent says so instead of
  "nothing matched".
- At most 4 calls at once to one data source, 6 for one company and 16 on the
  whole server; others wait briefly. One company's busy source does not hold
  up another company.
- The server's IT can change these numbers in the server settings
  (see the on-prem guide, "Data source limits"). These limits are in
  v1.2.0-rc.1 (#111, PR #125).
- A company question can go to web search when a connected data source holds
  the answer (#151).
- A chart request skips the data sources when data analysis is off (#152).
- Figures from data source results can carry into new chats through memory
  (#153).
- Calculations and charts on data source results work when the company
  has both `dataAnalysis` and `toolChaining` on: the lookup passes the
  result to the sandbox as a file and the chart comes with the answer (see
  [data analysis](data-analysis.md), #184). With either switch off, data
  source results are read but not calculated on.
- The file passed to a calculation holds the part of the answer that was
  read (up to the 200,000 characters above), not more.
- The catalogue is used when the tools' descriptions together are over
  12,000 characters (about 3,000 tokens). With two data sources of 9 and 30
  tools, the first step sends about 4,900 characters instead of 27,600.
  IT can change the number with `STEP_TOOLS_CATALOGUE_CHARS` in the server
  settings. Loading tools counts as one of the 8 steps of a question but not
  as one of its 5 rounds.
- Keeping a large result as a file for calculations is not done yet.
- Calculations on MCP data are planned for part 2 of
  [data analysis](data-analysis.md) (#23).

## Related
- [Long tasks](long-tasks.md): how a data source says an answer will take minutes (the job convention)
- [Admin console](admin-console.md), [Integrations](integrations.md)
- #23, #111, PR #125, #151, #152, #153, #167, #184
