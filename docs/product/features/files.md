# Files

Last updated: 2026-12-05 14:03 UTC
Maintained by: EWP
Status: draft

## What it does
Users can attach files to a question, and the agent can read them. The agent
can also make files for the user: PDF, Word, Excel, CSV, Markdown and
PowerPoint decks with charts that can be edited in PowerPoint.

## Who uses it and when
Users who need a summary of a document, answers from a spreadsheet, or a
ready-made report or deck.

## How it works (in plain words)
- Attaching: the user picks or drops a file, or pastes an image. The app
  reads it on the PC and turns it into text or images before sending.
  Supported: PDF, Word (.docx), Excel (.xlsx), CSV, plain text, Markdown,
  JSON, HTML and images. Old Excel (.xls) must be saved as .xlsx first.
- The server keeps attachments for a while (in Redis) so later questions in
  the same chat can use them.
- Making files: when the user asks for a document, the AI writes its content
  and the server builds the file (PDF, Word, Excel, CSV, Markdown or
  PowerPoint). The user can download it, show it in its folder, or save it to
  Google Drive or OneDrive if connected.
- Outside services: the AI provider used for chat. No outside service builds
  the files.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | Large-file fixes 2026-12-03 (#4); PowerPoint since 2026-12-03 (#25). |
| MODHS | On hold | | |

## Limits and known issues
- Up to 100 MB per file; up to 5 attachments at a time in the main window.
- Only the first 200,000 characters of a file's text are sent; the rest is
  cut and the AI is told so. Excel: up to 5,000 rows per sheet.
- PowerPoint files can be made but not read as attachments.
- Calculations and charts from attached data need [data analysis](data-analysis.md),
  a company switch (on for GOFSCO).
- No unrelated web photos are shown under an answer that made a file or chart
  (PR #158, v1.2.0-rc.2).
- Tables in made Word files come out as pipe-separated text (#154).

## Related
- #4, #25, #154, PR #8, PR #17, PR #28, PR #158
- [Data analysis](data-analysis.md), [Integrations](integrations.md)
