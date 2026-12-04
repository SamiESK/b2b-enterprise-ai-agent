# Web pages

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
When the user gives a link, the agent opens the page and reads it, so it can
summarise or answer questions about it.

## Who uses it and when
Users who want a summary of an article, a policy page or any page they have a
link to.

## How it works (in plain words)
- The user pastes a link in a question, or the link is in an attached file or
  on their screen.
- The company's server fetches the page itself, takes out the text and gives
  it to the AI with the question.
- Only links the user supplied are opened. The AI cannot open links it found
  by itself.
- The server refuses private and internal network addresses unless IT has
  listed them as allowed intranet sites.
- Nothing is stored apart from the chat.
- Outside services: the web site being read. The page text then goes to the
  AI provider with the question.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-03 | Installed with server 4d06772 (#24). No intranet sites allowed. |
| MODHS | On hold | | |

## Limits and known issues
- Up to 3 pages per answer; 10 seconds and 5 MB per page; up to 20,000
  characters of text per page.
- Only HTML and plain text pages. Pages that need a browser to show content,
  or that need a sign-in, cannot be read.

## Related
- #24, PR #27
- [Web search](web-search.md), [Screen context](screen-context.md)
