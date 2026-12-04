# Company library

Last updated: 2026-12-04 21:50 UTC
Maintained by: EWP
Status: draft

## What it does
The company's own documents (policies, procedures, manuals) are kept on the
company's server, read once and indexed there. The agent will search them and
answer with the document and page it used.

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
- Searching and answering from the library comes in a second step (see
  Limits).

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off (being built) | | Switch `library`, off until turned on. |
| MODHS | On hold | | |

## Limits and known issues
- Being built in two pull requests: first storage, reading and indexing (#114,
  #121), then the search tools and citations in answers (#121).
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
- No admin screen in the app yet, and no sync from SharePoint or OneDrive.

## Related
- #121, #114, #111
- ADR 0051
- [Company switches](company-switches.md), [Memory](memory.md)
