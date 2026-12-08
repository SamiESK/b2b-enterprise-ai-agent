# Files

Last updated: 2026-12-07 19:34 UTC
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
- Layout: the AI fills a description of the file and the server builds it.
  All layout parts are optional; a file that uses none looks as it did before.
  - Word and PDF: heading levels 1 to 3, bullet and numbered lists, a callout
    box, a quote, a row of key figures, tables with column widths and a header
    colour, a subtitle, a title page of its own, a page header and footer, and
    page numbers.
  - Word only: a table of contents and landscape sections.
  - PowerPoint: slide layouts (title, section divider, bullets, two columns,
    picture with caption, big number, table, chart, closing), speaker notes,
    and one theme of colours and fonts for the whole deck. Text is sized to
    fit its box.
  - Everything is real text, tables, charts and styles, so it can be edited
    in Word and PowerPoint. Nothing is a picture of text.
- Company look: when the company has a [brand kit](brand-kit.md), Word, PDF,
  PowerPoint and Excel files get its logo, colours, fonts and footer line
  without the user asking.
- Tables: a table the AI wrote as lines of text with "|" between the cells is
  built as a real table with a header row in Word, PDF and PowerPoint. When
  the same table is also given as a table, it appears once.
- Numbers: key figures and a big-number slide follow the same rule as
  charts. Their numbers come only from the user, the screen or the
  conversation, a lookup, a file or a cited web source. With none of these
  the AI asks for the numbers or leaves them out and says why; it never
  makes up example figures.
- Page count (PDF): when the user asks for a number of pages, the server
  tries smaller text to reach it. If the file still has a different number
  of pages, a sentence with the real count is added to the answer. For Word
  the answer says the count could not be checked, because Word lays out the
  pages when it opens the file.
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
- A table of contents in Word lists the headings when the file opens, with
  no page numbers and no question about updating fields. Right-click it and
  choose Update Field to add the page numbers.
- Landscape sections and the table of contents are not made in PDF.
- A section has a fixed order: heading, text, bullets, numbered list,
  callout, quote, key figures, table, image. Another order needs more
  sections.
- Text lines with a "|" and the same number of cells are read as a table
  when there is a dashes line under the first, when there are three or more
  of them, or when each starts and ends with "|". Two plain lines such as
  "Option A | Option B" stay text.
- Calculations and charts from attached data need [data analysis](data-analysis.md),
  which is off for now.

## Related
- #4, #25, #170, #179, #180, #154, PR #8, PR #17, PR #28
- [Data analysis](data-analysis.md), [Integrations](integrations.md)
