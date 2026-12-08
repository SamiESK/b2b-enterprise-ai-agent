# Skill proposals

Last updated: 2026-12-08 06:32 UTC
Maintained by: EWP
Status: draft

## What it does
When the agent solves a request by writing a program and running it in the
sandbox, the program that worked is kept as a proposal. A company admin
looks at it and either approves it as a company skill or rejects it. Nothing
becomes a skill without that approval.

## Who uses it and when
Company admins (or the provider, on the company's behalf) review the list
from time to time. Members do nothing different: their requests are answered
as before, and an approved skill is used the way other company skills are.
When a calculation's program can be kept, the answer ends with a fixed
sentence telling the person that the program is kept, with names and other
values taken out, for an admin to review, and that the request, the files and
their values are not kept with it.

## How it works (in plain words)
- It is behind the company switch `skillProposals`, off until turned on
  (`qm-onprem feature skillProposals on`). While it is off nothing is kept.
  It works with data analysis (`dataAnalysis`), and the approved skills are
  used only while company skills (`skills`) are on.
- What is kept. After a calculation whose run succeeded and whose results went
  into the answer, the server keeps:
  - the program of the last run that worked, with comments removed, the
    names of the attached files replaced by `input_1.csv`, `input_2.csv` and
    so on, and the values written into it taken out (see below);
  - one sentence on what the program does. A separate model call writes it
    from that cleaned program alone, so it never sees the request, the answer
    or the values;
  - the kinds of input (CSV, Excel, JSON, text), the column names the program
    uses (column headers of the attached files that appear in the program),
    and the kinds of output (chart, CSV table, Excel, Word, PowerPoint,
    printed results);
  - the company, when it was first and last seen, and how many times and by
    how many people.
- What is not kept: the person's message, the answer, the data files, the
  printed results, the charts and tables, the file names, and the names,
  emails, phone numbers, ids and other values written into the program.
- Values taken out. Every text value in the program is replaced by
  `value_1`, `value_2` and so on (the same text gets the same name
  everywhere, so the program still runs), except:
  - a column name from the first line of an attached file, unless it looks
    like data (it has an `@` or a run of 5 or more digits);
  - a file placeholder (`input_1.csv`);
  - a format string with no words in it (`"%Y-%m-%d"`, `"{x:,.2f}"`);
  - a short lower-case code word (`"left"`, `"sum"`, `"coerce"`,
    `"chart.png"`) given to a function or as a dictionary value, when every
    use of it is like that and it is not a value in the attached data.
  When an approved program with `value_1` and so on is run, the analyst is
  told those values were taken out and puts in the ones the request needs.
- Not kept at all. Numbers cannot be taken out without changing what the
  program does, so a program is not kept when, after the text values are
  taken out, it still has any of these:
  - a number of 5 or more digits that is not a round figure (an id or account
    number: `40917`, but not `25000` or `2024`);
  - a number of 9 or more digits;
  - a written-out list, tuple, set or dictionary of 12 or more plain values;
  - more than 10 numbers of 4 or more digits.
  Nothing of such a program is stored or logged; only a count per company
  goes up, and the review list shows it ("not kept because they may hold
  data"), so nothing is dropped silently.
- One proposal per program. Two programs that differ only in comments,
  spacing at the end of lines, blank lines, file names or the values taken
  out are the same proposal; it counts each time it is solved again.
  Indentation counts, because it changes what a Python program does.
- Review (admin only):
  - list: the proposals, the ones waiting first, most often seen first;
  - show: one proposal with its program;
  - approve: makes a new skill (give a name) or a new version of an existing
    skill (give its id). The admin always writes or confirms the description
    ("when to use it"); the model-written one is only a suggestion and is
    never used on its own. The program becomes the skill's program, the
    instructions say to run the program, and the version is published at
    once.
    A new version of an existing skill is built from its published version:
    its instructions and data sources are kept and nothing else. Approval is
    refused (409) while the skill has a draft that is not published, so an
    unfinished draft of another admin is never published by it, and refused
    for an archived skill (publish it again first, or approve as a new
    skill). The new version is made and published by the approving admin and
    is recorded in the activity log as a skill change (created or changed,
    draft saved, published) as well as the approval.
  - reject: the program and description are deleted; only a fingerprint of
    the program is kept, so the same program is not proposed again;
  - remove: deletes the proposal or the fingerprint (the program may then be
    proposed again).
  Each change is in the company's activity log.
- Expiry. A proposal nobody approved or rejected is deleted when it has not
  been seen for 30 days (`SKILL_PROPOSAL_DAYS` in the server settings).
  Approved and rejected fingerprints stay.
- Limit. New proposals are not kept while 200 wait for review; the list shows
  how many wait and the limit.
- Use. A skill with a program is offered to the model like any other skill.
  Its SKILL block says it comes with an approved program and to set ANALYZE.
  The calculation then runs the program first, with the attached files put in
  place of `input_1.csv` and so on. It is a normal sandbox run: the same time,
  memory and daily limits, counted the same way. When the files or columns
  differ, the analyst model changes only the names and runs it again.
- The program of a published version cannot be changed, even straight in the
  database, the same as a published version's templates.
- Privacy and deletion:
  - deleting a person, and "Wipe All Data", delete the proposals only that
    person produced, and remove them from the counts of the others. A
    proposal is the only copy of a program outside the approved skills; it
    holds no values from the request or the data, and log lines give only
    ids and sizes;
  - deleting the company deletes all its proposals, its skills and their
    programs;
  - the review list never shows who produced a proposal, only how many people.

## Admin routes
- Company admins: `/api/enterprise/skill-proposals` (`GET /`, `GET /:id`,
  `POST /:id/approve` with `name`, `slug`, `description` or `skillId`,
  `POST /:id/reject`, `DELETE /:id`), only while the switch is on.
- The provider: the same under `/api/admin/companies/:id/skill-proposals`.
- `qm-onprem skill-proposals` (list, show, approve, reject, remove). `show`
  replaces terminal control characters in the program and description with
  `?`. `approve` needs `--description`.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | Off (switch off by default) | | Server part only; no app screens yet |

## Limits and known issues
- No app screens yet: proposals are reviewed through the API or `qm-onprem`.
- Taking values out can stop a program from working where a text value is a
  library option used outside a function call; the analyst then fixes it on
  the next run. A lower-case word given to a function is kept when it is not
  in the attached data (Excel files are not read for this), so the admin
  still reads the program before approving.
- Column names are kept because the program needs them.
- Only calculations (data analysis) are captured today. Code tasks that make
  files (#182) can use the same capture once they are in.
- The column names kept are the ones in the attached files' first line that
  the program names exactly.

## Related
- #187, [Company skills](company-skills.md), [Data analysis](data-analysis.md),
  [Company switches](company-switches.md)
- ADR 0038 (the AI decides what a request means), ADR 0045 (no silent cuts)
