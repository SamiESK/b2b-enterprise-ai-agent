# File check

Last updated: 2026-12-08 19:15 UTC
Maintained by: EWP
Status: draft

## What it does
After the agent makes a Word, PDF or PowerPoint file, it looks at the file
before sending it. When something is wrong (text running out of a slide box,
a table too wide for the page, an empty section), it fixes the file once. If
something is still not right, the answer says so in one plain sentence.

## Who uses it and when
Everyone in a company where the switch is on, every time the agent makes one
of these files. People do nothing different.

## How it works (in plain words)
- It is behind the company switch `fileCheck`, off until turned on
  (`qm-onprem feature fileCheck on`). When it is off, files are made and sent
  exactly as before.
- The server builds the file as usual, then opens it and measures it. It does
  not turn the file into pictures; that is a later step.
- What it checks:

| File | Check | Example of what the answer can say |
|---|---|---|
| PowerPoint | Text that needs more room than its box, estimated from font size, box size and the number of characters | slide 3, title box: the text needs about 140% of the box height |
| PowerPoint | A table whose rows run past the slide or into the text under it, or whose words are wider than their column | slide 4, table: 9 columns; words in columns 3, 5 are wider than the column and break |
| PowerPoint | A slide with only a title | slide "Risks": only a title, nothing under it |
| PowerPoint | More or fewer slides than the `pages` count, when the user asked for a number of slides. With no count asked, slides are not counted: a long table and pictures get slides of their own | deck: it has 7 slides, 5 were asked for |
| Word, PDF | A table too wide for the page, measured from the longest word in each column | table under "Teams": 9 columns, wider than the page |
| Word, PDF | A section with a heading and nothing under it | section "Risks": the section is empty |
| Word | Heading levels that skip (level 1, then level 3) | heading "Detail": level 3 comes right after level 1 |
| PDF | Pages different from the `pages` asked for (the existing page-count sentence) | |
| All three | A picture asked for that is not in the file | section 2 ("Site"): a picture was asked for here and none was placed |

- Text width uses an average character width per font (for example Calibri
  0.5 of the font size, Arial 0.55, Verdana 0.6, others 0.56), a little wider
  than real text so that close cases are not missed. A box is flagged when
  the text needs more than 115% of its height. No word lists are used on what
  the user wrote.
- When there are problems the model can fix, the server sends the model the
  file's spec and the list of problems with a short prompt of its own (not
  the main system prompt) and asks for a corrected spec. It builds the file
  again and checks it again. This happens at most once per file.
- Limits of the fix round: 45 seconds in all for the model call and the
  rebuild; no fix round for a spec over 24,000 characters; the model's
  answer is capped like other background calls. A model call still running
  at 45 seconds is stopped at the provider, so it does not keep running. The
  call is recorded in the usage ledger like other model calls, with the
  label `file-check-fix`. A call that was stopped is recorded too, with the
  status `stopped` and the prompt that was sent as its input.
- The server sends the better of the two files (fewer and lighter problems).
  If the model's answer is not a valid spec, changes the file type, is empty,
  is too slow or fails, the first file is sent.
- When the fixed file is sent, the saved answer holds the fixed file's spec
  in place of the first one, so a download from history, Save to Drive and
  email give the fixed file, and the kept 24-hour copy is found.
- The desktop app keeps its own copy of each answer for its history. The
  server marks the file it sends as fixed (`fixed` on the `file_ready`
  event) and the app then puts the fixed spec in its copy as well, in the
  chat window, in the strip and for a spoken question. So the file card in
  the app's history, a download from history (which the server rebuilds
  from the spec) and the next question in the same chat all use the fixed
  file. When the file was not fixed, the app's copy is left exactly as the
  answer came.
- If problems are left, the answer ends with one sentence naming up to three
  of them, for example: "I checked the file before sending it and some
  things are still not right: slide 3, text box: the text needs about 140%
  of the box height."
- A missing picture is not sent to the model (it cannot add one); it is only
  named in that sentence.
- A file is never held back because of a check.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | Off (switch off by default) | | Step 1, without pictures of the pages |

## Limits and known issues
- No pictures of the pages yet, so overlaps between shapes, cut images and
  how Word lays out its pages are not seen. That needs a renderer in the
  sandbox image (step 2).
- Text height is an estimate. Very narrow or very wide fonts, and scripts
  other than Latin, can be over or under the real height.
- PowerPoint shrinks text that overflows only when the box is edited, so a
  flagged box may look fine in another viewer.
- Word page counts cannot be checked on the server.
- Excel, CSV and Markdown files are not checked.
- The app's history gets the fixed file only with an app that has this
  change. An older app with the new server still shows and downloads the
  fixed file in the answer itself, but its history keeps the first one.
- The server makes one file per answer, from the first `[FILE]` block. If an
  answer holds more than one block, the first is the one replaced, on the
  server and in the app; the others stay as written.
- When a fix call is stopped at 45 seconds, the provider still bills the
  words the model had written by then and does not report how many. The
  usage ledger counts the prompt for that call (an estimate) and no output,
  so the cost of a stopped call is a little under what the provider charges.

## Related
- #171, #213, [Files](files.md), [Company switches](company-switches.md)
- ADR 0038 (no word lists over the user's text), ADR 0045 (no silent problems)
