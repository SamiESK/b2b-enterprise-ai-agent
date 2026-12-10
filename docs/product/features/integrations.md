# Integrations (Google and Microsoft 365)

Last updated: 2026-12-05 14:03 UTC
Maintained by: EWP
Status: draft

## What it does
Users can connect their Google or Microsoft 365 account. The agent can then
search and read their mail, calendar and files, and, after the user
confirms, send an email, create a calendar event or save a file.

## Who uses it and when
Users who want answers from their own mail, calendar and documents, or want
the agent to draft and send for them.

## How it works (in plain words)
- The user opens Settings, Connect, and picks Google or Microsoft 365. The
  provider's sign-in page opens in the browser and the user agrees to the
  access asked for.
- The server keeps the access token, encrypted, in its database. The app
  never holds it.
- When a question needs it, the server calls the provider for the user:

| | Google | Microsoft 365 |
|---|---|---|
| Read | Gmail search, Calendar events, Drive search and read | Outlook mail search and read, Calendar events, people lookup, OneDrive and SharePoint search and read |
| Act (after the user confirms) | Send email, create event, save file to Drive | Send or reply to email, create event (with Teams link), save file to OneDrive |

- With many tools in use (for example two company data sources besides
  Microsoft 365), the AI first sees a short catalogue and loads only the
  tools it needs; see [MCP data sources](mcp-data-sources.md) (#188).
- Every action that sends or changes something shows a card first. Nothing
  happens until the user confirms.
- Microsoft 365 uses the company's own Microsoft app, which an admin enters in
  the admin console (Data sources). Google uses a Google app set in the
  server's settings.
- Outside services: Google or Microsoft, called from the company's server.
  What is read is then sent to the AI provider with the question.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On in code; none connected | Before 2026-12-03 | No Google or Microsoft 365 account connected yet. Microsoft 365 app not set up. |
| MODHS | On hold | | |

## Limits and known issues
- Each user connects their own account; there is no company-wide mailbox.
- Calculations on Drive, OneDrive or SharePoint data are planned for part 2
  of [data analysis](data-analysis.md) (#23).
- Other providers shown as "Coming soon" are not available.
- A drafted email can offer "Send via Gmail" when Gmail is not connected
  (#155).

## Related
- [MCP data sources](mcp-data-sources.md), [Admin console](admin-console.md),
  [Files](files.md), [Sign-in and accounts](sign-in-and-accounts.md)
