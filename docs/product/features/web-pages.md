# Web pages

Last updated: 2026-12-10 05:45 UTC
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
- With the "Web files" switch on, a link to a PDF, Word, Excel or PowerPoint
  file is read the same way, and a link to an image (PNG, JPEG, GIF, WebP) is
  fetched so a file the agent makes in that answer can include it. The agent
  does not see what the image shows. What a link holds is decided from its
  content, not from its name.
- Outside services: the web site being read. The page text then goes to the
  AI provider with the question.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-03 | Installed with server 4d06772 (#24). No intranet sites allowed. Web files (`webFiles`: PDF and Office files and images from links) on since 2026-12-09 with v1.2.0-rc.3. |
| MODHS | On hold | | |

## Limits and known issues
- Up to 3 pages per answer; 10 seconds and 5 MB per page; up to 20,000
  characters of text per page.
- Only HTML and plain text pages. Pages that need a browser to show content,
  or that need a sign-in, cannot be read.
- Web files (switch, off unless set): files up to 15 MB and 300 pages, the
  first 60,000 characters of text; images up to 8 MB, 3 per answer. Office
  files with macros and all other file types are refused. A fetched image is
  kept for that answer only. The agent is told each linked image's place in
  the file's image list (after charts and attached images), so the right
  image goes in the file.
- A file read, download and parse together, ends within the time left for the
  lookup (at most 20 seconds). The server parses one linked file at a time
  (`WEB_FILE_READS_MAX`, default 1); a read that cannot start in time is
  stopped, and the agent tells the user the file could not be read yet.
- Images found by image search cannot be placed in a file yet; only an image
  the user linked.

## Related
- #24, PR #27, #183, #224
- [Web search](web-search.md), [Screen context](screen-context.md)
