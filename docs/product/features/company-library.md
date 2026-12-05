# Company library

Last updated: 2026-12-05 14:03 UTC
Maintained by: EWP
Status: draft

## What it does
The company's own documents (policies, procedures, manuals) are kept on the
company's server, read once and indexed there. The agent searches them and
answers with the document and page it used.

## Who uses it and when
The server operator adds documents with `qm-onprem library`. Users ask
questions in the app as they do today; nothing changes in the app.

## How it works (in plain words)
- The operator adds a file with `sudo qm-onprem library add <file>`. PDF,
  Word (.docx), PowerPoint (.pptx), Excel (.xlsx), Markdown and text files are
  read. The original is kept in the server's database, so it is in the normal
  backups.
- In the background the server reads the text in a separate worker with time
  and memory limits: PDFs page by page, Word by heading, PowerPoint by slide,
  Excel by sheet. It cuts the text into passages and keeps where each one came
  from (page, section, slide or sheet).
- Each passage is turned into numbers by the server's own embedding service
  (TEI), the same one memory uses, and indexed for search by meaning and by
  words. Arabic and English words are indexed so that common spelling
  variants match (أ, إ, آ and ا; ة and ه; ى and ي; with or without the
  article). Nothing is sent outside the server for this.
- When a question needs what the company's documents say, the AI chooses to
  look in the library (the same LOOKUP step it uses for notes and meetings).
  The server searches by meaning and by words, only in this company's
  library, and gives the AI at most 8 passages (about 14,000 characters), each
  labelled with its document and page. The AI may also read one page or
  section (at most 12,000 characters).
- The answer cites what it used, shown in today's apps as text such as
  "(Travel Policy, p. 12)". The documents cited are also saved with the
  answer for a later app version to show as chips.
- What leaves the server: the question, the AI's search words with short
  previews of what was found, and the passages chosen for the answer. The
  files, the rest of their text and the embeddings stay on the server.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-05 | Switch `library`. No documents added yet. Server on v1.2.0-rc.2. |
| MODHS | On hold | |

Released in v1.2.0-rc.1 (parts 1 and 2: PR #128, PR #130). Off for other
companies until the switch is turned on. |

## Limits and known issues
- A live scorecard run with library questions is pending.
- Each search has 3 seconds; after that the AI is told it found nothing.
- Scheduled tasks do not search the library yet.
- A scanned PDF has no text to read; it is marked "no text found". Text
  recognition (OCR) is a later phase.
- Old Office formats (.doc, .xls, .ppt) are not read.
- Arabic PDFs: the text order of real company PDFs still needs checking with
  sample files.
- Limits per document: 50 MB, 2,000 pages, 3,000,000 characters, 5,000
  passages. Per company: 20 GB of files, 1,000,000 passages.
- A document that cannot be embedded (for example while TEI restarts) is
  tried three times, then marked failed; `qm-onprem library retry`, or adding
  the same file again, queues it again.
- Files are kept in the database, so backups hold them: plan disk for about
  9 times the library's size (see `infra/onprem/README.md`, ADR 0051).
- No admin screen in the app yet, no citation chips in the app yet (a later
  desktop build), and no sync from SharePoint or OneDrive.

## Related
- #121, #114, #141, #142, #137 (later phases), PR #128, PR #130
- ADR 0051
- [Company switches](company-switches.md), [Memory](memory.md)
