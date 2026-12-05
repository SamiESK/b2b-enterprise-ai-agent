# Web search

Last updated: 2026-12-05 14:03 UTC
Maintained by: EWP
Status: draft

## What it does
The agent can search the internet when a question needs fresh or outside
information, and shows the links it used.

## Who uses it and when
Any user asking about news, prices, public facts or anything the AI may not
know.

## How it works (in plain words)
- The user asks a question. The AI decides whether to search.
- The server asks the AI provider to search as part of the answer. With
  Anthropic this is Anthropic's own web search tool, run by Anthropic, up to
  3 searches per answer. With OpenAI it is OpenAI's search tool.
- The answer comes back with source links, which the app shows.
- Nothing is stored apart from the chat itself.
- Outside services: the AI provider's search (Anthropic for GOFSCO), on the
  company's own key. Pictures in answers use an image search service only if
  one is set up on the server.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-04 (company key) | Searching with the company's own Claude key fixed in PR #42. Source links returned since 2026-12-04. |
| MODHS | On hold | | |

## Limits and known issues
- Searches leave the company network; the search words go to the AI provider.
- Only public pages. Company intranet pages are not searched.
- A request that carries its own table of numbers is not sent to web search;
  it gets data analysis, like an attached file (PR #160, v1.2.0-rc.2).
- An answer that ran a calculation, made a chart or made a file shows no web
  photos under it (PR #158, v1.2.0-rc.2).
- A company question can still go to web search when a connected data source
  holds the answer (#151).

## Related
- [Web pages](web-pages.md), [Chat and history](chat-and-history.md)
- #21, PR #22, PR #42, PR #158, PR #160, #151
