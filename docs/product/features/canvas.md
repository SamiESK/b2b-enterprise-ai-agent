# Canvas

Last updated: 2026-12-10 05:45 UTC
Maintained by: EWP
Status: draft

## What it does
A document stays open beside the chat. The person and the agent both change
that one document, and each change is a new version, instead of the agent
making a new file for every change. The document can be exported to Word or
PDF at any time.

## Who uses it and when
People writing a longer document with the agent: a letter, a policy, a
report. They open the canvas in the Chats view (or from a file card in the
strip, which opens it in the main window), then ask for changes in the chat
or type in the document themselves.

## How it works (in plain words)
- One working document per chat. It is kept on the server, in the database,
  with the chat. Each change saves a new version: an edit by the person, a
  change by the agent, a file opened in the canvas, or going back to an
  earlier version.
- The panel shows the document as formatted text: headings, lists, bold and
  tables. The person can type in it and press Save (or Ctrl+S / Cmd+S).
  Unsaved edits are also saved before a chat message is sent, so the agent
  sees them.
- Back and Next show earlier versions. "Use this version" makes an earlier
  version the current one again; it is saved as a new version, so nothing is
  lost.
- While the canvas is open, each chat request tells the server so. The server
  adds the current document to that request (not to the system prompt) and
  asks the model to change it in place. The model answers with a short reply
  and a change: either replacements for whole sections (found by their
  heading), new sections, removed sections, or a whole new document when the
  change touches all of it. The server applies the change, saves it as a new
  version by the agent, and the answer ends with one line saying what
  changed, for example "Canvas, version 4: shorter second section."
- A change the server cannot apply (a heading that is not in the document,
  a change cut off before its end, a document over the size limit, or the
  document changed while the answer was written) is refused: the document
  stays as it was and the answer says why.
- While the canvas is open, the agent makes no file on its own guess. A file
  can still be asked for by name, and Word or PDF are one click away.
- Export: Word or PDF of the version shown, built by the same file builders
  as other files. The top heading becomes the title and the next headings the
  sections.
- A file card the agent made earlier can be opened in the canvas while the
  server still keeps that file (24 hours). After that the app says the file
  is no longer kept and asks to make it again.
- When no canvas is open, nothing changes.

## Limits
| Setting (server env) | Default | What happens at the limit |
|---|---|---|
| `CANVAS_MAX_CHARS` | 100000 characters per document | A save or change that is longer is refused with the numbers; nothing is cut |
| `CANVAS_MAX_VERSIONS` | 50 versions per chat | The oldest versions are removed and the panel and the answer say how many |

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All companies | Off | | Switch `canvas`, off until set. Step 1 of #185. |
| GOFSCO | On (server) | 2026-12-09 | Turned on for the v1.2.0-rc.3 retest. The app part waits for the 1.2.0-rc.3 test app, which is not installed yet. |

## Older and newer apps and servers
- A newer app with an older server: the app asks the server whether the
  canvas is on; an older server has no such route, so the app treats it as
  off and shows no canvas.
- An older app with a newer server: an older app never says a canvas is
  open, so its requests and answers are the same as before.

## Deleted with
The chat, the person's account and the company: the versions go with each
of them.

## Limits and known issues
- Step 1. Text in headings, paragraphs and list items can be edited, with
  bold and italic. Tables and code blocks are shown formatted but are view
  only. A heading cannot yet be turned into a paragraph or a list (and back)
  from the panel; ask the agent for that.
- Saving an edited document writes it back as Markdown: line breaks inside a
  paragraph become spaces.
- The strip has no canvas of its own; its file cards open the canvas in the
  main window.
- The main window ties the canvas to the chat its next message goes to. A
  chat reopened from History can carry on under the id of the chat that was
  open before it (how the app works today), and then shares that chat's
  canvas.
- Only Word and PDF export from the canvas.

## Related
- #185
- [Files](files.md), [Chat and history](chat-and-history.md),
  [Company switches](company-switches.md)
