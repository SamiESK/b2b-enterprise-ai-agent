# Web search

Last updated: 2026-12-08 20:10 UTC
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
- The AI is told to cite the original publisher rather than an aggregator or
  a re-post of the same item, and for news to use more than one outlet when
  several cover the story.
- Before the links are shown, the server tidies them: the same story from the
  same publisher is shown once, each link is marked with the site it came
  from, and links are ordered so that preferred sites come first, then other
  sites, then news aggregators. Within that, the first link from each site
  comes before a second link from the same site, so several outlets show at
  the top.
- The news aggregators are a short fixed list in `server/webSources.js`
  (`AGGREGATOR_DOMAINS`). They are only moved down the list, never hidden.
- Outside services: the AI provider's search (Anthropic for GOFSCO), on the
  company's own key. Pictures in answers use an image search service only if
  one is set up on the server.

## Settings per company
Set on the server with `qm-onprem web-search` (see the on-prem README) or the
server admin API (`GET` and `PUT /api/admin/companies/<id>/web-search`).

| Setting | What it does | Limit |
|---|---|---|
| Blocked sites | Never searched or shown. With Anthropic they go to the search tool's blocked list, so results from them never come back. The server also leaves out any link from them before showing the links, and the AI is told not to use them. | 100 |
| Preferred sites | The AI is told to search these first and cite them when they cover the question, and their links are shown first. This is not an allow list: other sites are still searched and shown. | 20 |
| Location | A country (two-letter code) and an optional city. With Anthropic it goes to the search tool as the user's approximate location, for local results. | |

- Sites are plain names like `example.com`: no `https://`, path, port or
  wildcard. A site includes its subdomains. A site cannot be both blocked and
  preferred.
- With no settings (the default) the request to the AI provider and the
  instructions are exactly as before.
- The lists go in the part of the request that changes per question, not in
  the cached instructions.
- The server picks up a change within 30 seconds.

What each provider's search tool takes:

| Provider | Blocked sites | Location | Preferred sites |
|---|---|---|---|
| Anthropic (`web_search_20250305` and `web_search_20260209`, SDK 1.16.0) | `blocked_domains` | `user_location` (country, city) | instructions and link order only |
| OpenAI (`web_search` tool) | not sent; instructions and link filtering only | not sent | instructions and link order only |
| OpenRouter (`web` plugin) | not sent; instructions and link filtering only | not sent | instructions and link order only |

Anthropic's tool also has `allowed_domains`, which is not used: it would hide
every other site. It cannot be sent together with `blocked_domains`.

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
- Scheduled tasks that search the web do not use the company settings yet.
- When two links are the same story from the same publisher, only the first is
  kept; a citation number in the answer that pointed at the second points at
  the first.

## Related
- [Web pages](web-pages.md), [Chat and history](chat-and-history.md)
- #21, PR #22, PR #42, PR #158, PR #160, #151, #176
