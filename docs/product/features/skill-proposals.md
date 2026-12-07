# Skill proposals

Last updated: 2026-12-07 20:19 UTC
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

## How it works (in plain words)
- It is behind the company switch `skillProposals`, off until turned on
  (`qm-onprem feature skillProposals on`). While it is off nothing is kept.
  It works with data analysis (`dataAnalysis`), and the approved skills are
  used only while company skills (`skills`) are on.
- What is kept. After a calculation whose run succeeded and whose results went
  into the answer, the server keeps:
  - the program of the last run that worked, with comments removed and the
    names of the attached files replaced by `input_1.csv`, `input_2.csv` and
    so on;
  - one sentence on what the program does. A separate model call writes it
    from the program alone, so it never sees the request or the answer;
  - the kinds of input (CSV, Excel, JSON, text), the column names the program
    uses (column headers of the attached files that appear in the program),
    and the kinds of output (chart, CSV table, Excel, Word, PowerPoint,
    printed results);
  - the company, when it was first and last seen, and how many times and by
    how many people.
- What is not kept: the person's message, the answer, the data files, the
  printed results, the charts and tables, and the file names.
- "May hold data". A program can still have values from the data written into
  it. The server marks a proposal "may hold data", with the reason, when the
  program has any of these:
  - a text value longer than 80 characters;
  - a written-out list, tuple, set or dictionary of 12 or more plain values;
  - more than 10 numbers of 4 or more digits;
  - a number of 9 or more digits (an account, phone or id number);
  - an email address.
  The admin sees the mark and the reasons, and decides. The program is not
  changed by the check.
- One proposal per program. Two programs that differ only in comments,
  spacing or file names are the same proposal; it counts each time it is
  solved again. A program that is solved often is a better skill.
- Review (admin only):
  - list: the proposals, the ones waiting first, most often seen first;
  - show: one proposal with its program;
  - approve: makes a new skill (give a name; the description can be changed)
    or a new version of an existing skill (give its id). The program becomes
    the skill's program, the description becomes "when to use it", the
    instructions say to run the program, and the version is published at
    once. A new version of an existing skill keeps that skill's instructions
    and data sources.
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
    person produced, and remove them from the counts of the others;
  - deleting the company deletes all its proposals, its skills and their
    programs;
  - the review list never shows who produced a proposal, only how many people.

## Admin routes
- Company admins: `/api/enterprise/skill-proposals` (`GET /`, `GET /:id`,
  `POST /:id/approve` with `name`, `slug`, `description` or `skillId`,
  `POST /:id/reject`, `DELETE /:id`), only while the switch is on.
- The provider: the same under `/api/admin/companies/:id/skill-proposals`.
- `qm-onprem skill-proposals` (list, show, approve, reject, remove).

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | Off (switch off by default) | | Server part only; no app screens yet |

## Limits and known issues
- No app screens yet: proposals are reviewed through the API or `qm-onprem`.
- The "may hold data" check is a set of simple rules on the program text. It
  does not find every value from the data (a short name written into the
  program is not found), so the admin reads the program before approving.
- Only calculations (data analysis) are captured today. Code tasks that make
  files (#182) can use the same capture once they are in.
- The column names kept are the ones in the attached files' first line that
  the program names exactly.

## Related
- #187, [Company skills](company-skills.md), [Data analysis](data-analysis.md),
  [Company switches](company-switches.md)
- ADR 0038 (the AI decides what a request means), ADR 0045 (no silent cuts)
