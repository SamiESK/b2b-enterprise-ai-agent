# ADR 0051: The company library: documents read and indexed on the company's server

Date: 2026-12-04 · Status: Proposed

## Context

GOFSCO needs answers drawn from its own documents (policies, procedures,
manuals), with the document and page named, without sending the documents to
an outside service. The server could not read a PDF (#114), and attachments are
not indexed: a long file is sent whole on TEI servers (`server/rag.js`).

## Decision

1. **Storage.** New tables in the existing Postgres: `kb_collections` (one
   company-wide collection for now), `kb_documents`, `kb_files` (the
   original) and `kb_chunks` (passage, locator, word index, pgvector
   embedding of the same size as memory). All behind the company switch
   `library`, off by default.
2. **Reading.** In the API, in a worker thread per file: pdf.js for PDF, page by
   page, with eval and XFA off; `officeText.js` for Word, PowerPoint and Excel.
   The worker has `resourceLimits` (`LIBRARY_EXTRACT_MEMORY_MB`) and a time
   limit (`LIBRARY_EXTRACT_TIMEOUT_MS`).
3. **Indexing.** One document at a time, embedded with the stack's TEI in small
   batches with pauses. A document that fails three times is marked failed;
   `qm-onprem library retry`, or adding the same file again, queues it again.
   When the embedder's size differs from the column's, documents are indexed
   for word search only until a restart can resize the empty column.
4. **Word index.** Arabic and English normalised the same way for passages and
   questions, stored as a `tsvector` built without Postgres's text parser, so
   it does not depend on the database locale.
5. **Who adds documents.** Only the server operator, through the staff API and
   `qm-onprem library`.

## Consequences

- **Memory limits are partial.** `resourceLimits` caps the worker's
  JavaScript heap only. pdf.js and ExcelJS keep decompressed streams and
  buffers outside that heap, so a crafted file can use more memory than
  `LIBRARY_EXTRACT_MEMORY_MB` until the time limit stops the worker. This is
  accepted because only the server operator can add files. Before members can
  upload, reading moves into the gVisor sandbox (ADR 0048), which caps the
  whole process.
- **Disk.** The originals are in the database, so every dump holds them.
  `backup-db.sh` keeps 8 dumps, so a library needs about 9 times its size on
  disk (20 GB of files, about 180 GB). Space from removed documents is reused
  by Postgres and given back to the disk only by `VACUUM FULL`.
  `infra/onprem/README.md` gives the sizing.
- **Word search on a shared server.** The `tsv` GIN index covers every
  company's passages; the company filter is applied to its matches. On a
  single-company server (on-prem) this costs nothing. On a server with many
  companies, a composite index (`btree_gin` on `company_id, tsv`) would keep
  word search from reading other companies' matches first.

## Addendum (2026-12-04): what an answer gets from the library

The library tools hand the answer at most 8 passages and 14,000 characters
from searches, plus 12,000 characters from reads, per answer
(`LIBRARY_PASSAGE_CHARS`, `LIBRARY_READ_CHARS`). This is an exception to ADR
0040's addendum, which removed per-item caps on lookups. Those caps bounded
prompt size; this one bounds what leaves the server. GOFSCO requires that only
the question, the search previews and the chosen passages leave the server.
The library is the one lookup whose source is an entire document store, so it
gets a fixed limit, not one sized to the model's window like `fitHistory`. A
passage found again by a second search is listed as "shown above" and does not
use the limit again, so later searches lose only new passages, and the model
is told when that happens.

Citations: the server rewrites `[Dn]` as "(Title, p. 12)" outside action
blocks only. Inside `[NOTE_CREATE]`, `[FILE]` and the other blocks
(`controlMarkers.js` `TAGS`) the marker is left as it is, so the server never
changes the JSON inside a block. Titles lose quotes, brackets and backslashes
before they are written. On Continue, the server reads the cited documents
from the saved answer, so the continued text gets the same citations.
