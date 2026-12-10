# Files

Last updated: 2026-12-10 05:53 UTC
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
- Diagrams: a slide or a Word section can hold a diagram of one of six kinds:
  flow (steps with arrows, left to right or top to bottom, with decision
  diamonds and labelled branches), org (a tree), timeline (dated points on a
  line), cycle (steps in a circle), layers (stacked bands) and matrix (2x2
  with axis names). The AI only gives the boxes and the lines; the server
  places them and sizes the text to fit each box.
  - PowerPoint: every box is a real shape with its text (rectangle, rounded
    rectangle, ellipse or diamond) and every arrow is a line with an arrow
    head, in the deck theme colours. People can click, move and edit them.
  - Word: each kind is built as a Word table (boxes are shaded cells, arrows
    are arrow characters). Word shapes are not used: the library that writes
    Word files can only make plain rectangles, with no arrows.
  - PDF and Markdown: the diagram is a bullet list of its labels, and the
    answer says so.
  - Limits: flow 2 to 8 steps (at most 4 side by side, 6 in a line when it
    runs down, 12 lines, 4 groups), org 2 to 15 boxes (4 levels, 6 side by
    side), timeline 2 to 8 points, cycle 3 to 8 steps, layers 2 to 6, matrix
    exactly 4. Labels up to 40 characters, decisions up to 24, line labels up
    to 30. A diagram over a limit, or with a line to a box that does not
    exist, becomes a bullet list of its labels, and one sentence in the
    answer says why. Nothing is cut without a word.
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
- Arabic (with the `arabicText` company switch on): text that is mainly
  Arabic (more than half of its letters) is set right-to-left. Word: the
  paragraph is right-to-left, Arabic runs use Arial for Arabic letters, and a
  mainly Arabic table is mirrored. PowerPoint: right-to-left and right-aligned
  paragraphs and table cells; Arabic words use Arial and English words keep
  the deck's theme font, even in the same line. Excel: a mainly Arabic sheet is shown
  right-to-left and Arabic cells read right-to-left. PDF: Arabic is drawn with
  the Noto Naskh Arabic font (shipped with the server, SIL Open Font Licence),
  letters joined, lines in right-to-left order, numbers and English kept
  left-to-right, and the text can be copied or read back from the PDF.
  English text is unchanged. With the switch off, files are made as before.
  The same applies to the newer layout parts (subtitle, lists, callouts,
  quotes, key figures, header and footer, slide layouts) and to company
  Word and Excel [templates](company-skills.md). With a brand kit, Arabic
  letters still use Arial (Word, PowerPoint) or Noto Naskh Arabic (PDF),
  because the brand fonts may have no Arabic letters.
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
- Diagrams are laid out by fixed rules per kind. Lines can cross a box in a
  flow with branches that skip a step. Groups are drawn only in flow
  diagrams. In Word a diagram is a table, not shapes.
- Arabic: the app's own copy of the file maker (used to re-create a file from
  chat history) has no Arabic PDF font until a new app build ships it; such a
  PDF is re-created as before. Word, PowerPoint and Excel are right-to-left
  there too once the app is rebuilt. Slide layouts are not mirrored. The PDF
  orders mixed Arabic and English lines with a simple rule (Arabic words
  right-to-left, English words and numbers left-to-right), not the full
  Unicode bidirectional algorithm. A word wider than its line or table cell,
  such as a long link, is split by letters onto the next line. A brand
  footer line on slides is right-aligned in Arial with the Arabic language,
  but its paragraph is not marked right-to-left, so mixed Arabic, English
  and numbers in it can show in another order.
- Calculations and charts from attached data need [data analysis](data-analysis.md),
  which is off for now.

## Related
- #4, #25, #170, #172, #173, #179, #180, #154, PR #8, PR #17, PR #28
- [Data analysis](data-analysis.md), [Integrations](integrations.md)
