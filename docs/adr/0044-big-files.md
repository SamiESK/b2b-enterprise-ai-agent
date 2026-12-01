# ADR 0044: Big files — attaching, saving, sending, and making long ones

Date: 2026-11-08 · Status: accepted

## Context

After the character caps on requests went (2026-11-08), the owner asked "so
what if someone wants to send a file that is greater than 25mb?", and chose
three changes from the answer: "do 1, 2 and 3":

1. **Attaching.** The desktop refused a file over 20 MB, and Word or Excel over
   5 MB. Below that, only the first 60,000 characters of a file's text went, cut
   without a word, and the server's search for the parts relevant to a question
   looked at its first 120 chunks, about 62,000 characters.
2. **Saving and sending a file QuickMind made.** Each service had a limit of
   QuickMind's own: 15 MB to Drive, 20 MB to Gmail (26.7 MB once encoded, over
   Gmail's own 25 MB), 3 MB to Outlook, 25 MB to OneDrive. And every save or
   send REBUILT the file from its spec, which has no pictures: the photos the
   person attached, the very thing that makes a file big, were missing from
   what was saved or sent.
3. **Making a long file.** The AI writes a file inside one answer of at most
   8,192 tokens, about 30,000 characters. A long report or a big spreadsheet
   stopped there; the JSON repair closed what was open and the file came out
   short, with no word about it.

## Decision

1. **Attach up to 100 MB, send its text up to 200,000 characters, search all
   of it.** `desktop/lib/attachLimits.js`: 100 MB for any file (Word and Excel
   too); the text budget is the screen's (ADR 0032, "whole text first"), cut
   with a note saying how much was left. The file itself never travels: the
   reader sends its text (a scanned PDF, its pages as pictures), so a big file
   is no bigger a request. Excel past 5 MB is read as a stream and every reader
   stops once it has what it sends. `server/rag.js` searches up to 460 chunks
   (200,000 characters at the worst), embedded 100 a request (Voyage takes 128).

2. **Each service's own limit, and the file as it was made.**
   - `server/generatedFiles.js`: a made file is kept on the server for 24
     hours (`generated_files`, found by its spec's hash, read only by its
     owner, up to 150 MB), and Save to Drive, an email with the file and Save
     to OneDrive use it, photos included; without it (older than a day, too
     big, or made before this), the spec is rebuilt as before. It is pruned
     hourly, deleted with the person's chats, and gone with their account. A
     data-retention change: this is the one copy of a made file the server
     keeps, for one day, for the person who made it.
   - Drive: 5,120 GB, Google's resumable upload past 5 MB (its guidance).
   - Gmail: a 25 MB message, attachment encoded, through Gmail's upload
     endpoint past 5 MB; over that, a sentence saying to save it to Drive.
   - Outlook: under 3 MB in the send itself; 3 to 150 MB as a draft, the file
     in pieces under 4 MB to an upload session, then the draft sent (a draft
     left by a failure is deleted). The organization's own message limit (35 MB
     unless its admins changed it) is said in words when it refuses.
   - OneDrive: 250 MB in one request, up to 250 GB through an upload session.
   - The desktop's Save to Drive sends a file too big for one request (25 MB) as
     its spec; the server saves the copy it kept.

3. **A cut file is finished in rounds** (`server/fileInPieces.js`). A [FILE]
   block that ends before its JSON does keeps what was written whole; a short
   half-written item (a section, a row, a paragraph) is written again and a
   long one is continued from where it stopped. The model is asked, round by
   round, for the next sections, rows or Markdown as a small JSON object, with
   the request, the material and the end of the file so far, until it says the
   file is done, at most 12 rounds (about 400,000 characters more). The saved
   reply carries the whole file, so a card opened from history rebuilds all of
   it. The forced retry's own answer, cut, is finished the same way.

## Consequences

- A file made with photos is saved and sent with them.
- The server holds made files for a day; nothing else about them changes.
- A long file takes longer to make: each round is one more answer, shown as
  "Writing the rest of your file (part N)…".
- Not measured against the live services from a cloud session (they are not
  reachable from it): Drive's resumable upload, Gmail's upload endpoint,
  Outlook's upload session and OneDrive's are built from the providers' docs and
  run against stand-ins. The first big save or send in production is the check;
  `[integrations] Outlook: sent email … in pieces` and the Drive and Gmail log
  lines say which path ran.
- A follow-up edit of a long made file ("add a section to that report") still
  starts from the conversation's copy of the file, which is the cut one. Not
  addressed here.
