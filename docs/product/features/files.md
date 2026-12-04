# Files

Last updated: 2026-12-04 20:09 UTC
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
- Arabic: the app's own copy of the file maker (used to re-create a file from
  chat history) has no Arabic PDF font until a new app build ships it; such a
  PDF is re-created as before. Word, PowerPoint and Excel are right-to-left
  there too once the app is rebuilt. Slide layouts are not mirrored. The PDF
  orders mixed Arabic and English lines with a simple rule (Arabic words
  right-to-left, English words and numbers left-to-right), not the full
  Unicode bidirectional algorithm.
- Calculations and charts from attached data need [data analysis](data-analysis.md),
  which is off for now.

## Related
- #4, #25, PR #8, PR #17, PR #28
- [Data analysis](data-analysis.md), [Integrations](integrations.md)
