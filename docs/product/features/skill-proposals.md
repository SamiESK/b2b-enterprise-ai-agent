# Skill proposals

Last updated: 2026-12-08 18:28 UTC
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
When a calculation's program is kept as a proposal, or is already waiting for
review, the person sees a step with the answer, next to "Ran a calculation":
"Program kept for an admin to review as a company skill", with the result
"values taken out, column names kept". There is no step when nothing was
kept: the same program was already approved or rejected, 200 proposals already
wait, the program may hold data, or it could not be stored. The answer waits
for this check, but not for the description of the program. It is
a step, not part of the answer text, so it is never pasted into the person's
app, never copied with the answer, and never sits between a cut answer and
its continuation.

## How it works (in plain words)
- It is behind the company switch `skillProposals`, off until turned on
  (`qm-onprem feature skillProposals on`). While it is off nothing is kept.
  It works with data analysis (`dataAnalysis`), and the approved skills are
  used only while company skills (`skills`) are on.
- What is kept. After a calculation in which at least one run worked, the
  server keeps:
  - the program of the last run that worked, with comments removed, the
    names of the attached files replaced by `input_1.csv`, `input_2.csv` and
    so on, the values written into it taken out and the variable names it
    sets replaced (see below);
  - one sentence on what the program does. A separate model call writes it
    from that cleaned program alone, after the proposal is stored, so it
    never sees the request, the answer or the values. When that call fails,
    the proposal has no description;
  - the kinds of input (CSV, Excel, JSON, text), the column names the program
    uses (column headers of the attached files that appear in the program),
    and the kinds of output (chart, CSV table, Excel, Word, PowerPoint,
    printed results);
  - the company, when it was first and last seen, and how many times and by
    how many people.
- What is not kept: the person's message, the answer, the data files, the
  printed results, the charts and tables, the file names, and the text and
  the numbers of four or more digits written into the program.
- Text taken out. Every text value in the program is replaced by `value_1`,
  `value_2` and so on, in any script and any letter case (the same text gets
  the same name everywhere, so the program still runs), except:
  - a column name from the first line of an attached file, unless it looks
    like data (it has an `@` or a run of 5 or more digits);
  - a file placeholder (`input_1.csv`);
  - text with no letters or digits in it, and a format string with no words
    (`", "`, `"%Y-%m-%d"`, `"{:,.2f}"`);
  - a library option word (`"left"`, `"sum"`, `"coerce"`, `"bar"`) given to a
    function or as a dictionary value. These come from a fixed list of pandas
    and matplotlib option values in `server/agent/skillScript.js`
    (`LIBRARY_OPTIONS`). The list does not guess what a word means: a word
    that is not on it, or that is a value in the attached data, is taken out,
    and the cost is one more run, never a kept value. Any other lower-case
    word (`.eq("omar")`) is taken out whether or not it is in the data.
  A file name the program writes (`"chart.png"`, `"Fatima.xlsx"`) becomes
  `file_1.png`, `file_2.xlsx`, keeping only the file type so the program
  still saves a file of the right kind.
- Numbers taken out. Every number of four or more digits, round or not
  (`90000`, `2024`, `40917`, `1234.5`), and every number written with an
  exponent or in hex, becomes `number_1`, `number_2` and so on. Numbers of up
  to three digits (`0`, `1`, `10`, `150`, `0.05`) stay, because programs need
  them for sizes, rounding and percentages. `number_1` is not defined, so a
  program that had such a number stops with an error until the number is put
  in; it never runs with a wrong figure. A run of five or more digits inside
  a name the masking keeps (`df.emp_55123`, `report_55123(...)`) is taken out
  the same way (`df.emp_number_1`).
- Text inside code. In an f-string the code in `{...}` is kept and masked like
  the rest of the program, and only the text around it is taken out:
  `f"{df.Salary.sum()} total for Fatima"` is kept as
  `f"{df.Salary.sum()} value_1"`. A string given to `.query(...)` or
  `.eval(...)` is treated as code: column names from the attached files stay,
  other names, quoted values and large numbers are taken out, and `@name`
  follows the renamed variable. When an f-string has words in a format part
  (`{d:%d of %B}`), or a query string cannot be read safely, the whole string
  is taken out. The text of a `str.format` or `%` template that has words is
  taken out whole.
- Variable names replaced. A name the program sets (`fatima_saleh = ...`, a
  `for` variable, `with ... as name`, `except ... as name`, `name := ...`) is
  replaced by `var_1`, `var_2` and so on everywhere it is used. Imported names
  and library names are left alone.
- What the masking does not catch. These are kept as written and can still
  point to a person or a figure, which is why an admin reads every program
  before approving it, and why the program is shown with a note that says so:
  - column headers of the attached files, including a first line that is
    really data in a file with no header line;
  - attribute names (`df.fatima_saleh`) and keyword names
    (`df.assign(fatima_saleh=...)`), except a run of five or more digits in
    them;
  - function, class and parameter names (`def bonus_for_omar(rate)`), with
    the same exception;
  - a variable name that is also used as an attribute, a keyword or a
    parameter somewhere in the program, because replacing it could break the
    program;
  - numbers of up to three digits (an age, a small amount, a rate).
- When an approved program with `value_1` or `number_1` in it is run, the
  analyst is told that text and numbers were taken out and puts in the ones
  the request needs.
- Not kept at all. A program is not kept when, after the masking:
  - it still has a written-out list, tuple, set or dictionary of 12 or more
    plain values;
  - its text cannot be told apart from its code (a string that does not
    close, or an f-string whose braces do not match, as with nested quotes of
    the same kind), so the values could not be taken out safely.
  The older checks (a number of 9 or more digits, an id-like number of 5 or
  more digits, more than 10 numbers of 4 or more digits, a long text, an email
  address) still run on the masked program as a second line of defence.
  Nothing of such a program is stored or logged; only a count per company
  goes up, and the review list shows it ("not kept because they may hold
  data"), so nothing is dropped silently.
- Invisible direction characters. The characters that reorder displayed text
  (U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F) are removed from the
  program before it is masked, from the description the model writes, from
  the name and description an admin gives at approval, and from everything
  the review routes return. Ordinary Arabic text is not changed.
- One proposal per program. Two programs that differ only in comments,
  spacing at the end of lines, blank lines, file names, the values taken
  out or the variable names replaced are the same proposal; it counts each time it is solved again.
  Indentation counts, because it changes what a Python program does.
- Review (admin only):
  - list: the proposals, the ones waiting first, most often seen first;
  - show: one proposal with its program and a fixed note (`reviewNote`) on
    what was taken out and what was not;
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
  been seen for 30 days (`SKILL_PROPOSAL_DAYS` in the server settings). The
  server checks for these at most once an hour, when a proposal is kept or
  the list is opened. Approved and rejected fingerprints stay.
- Limit. New proposals are not kept while 200 wait for review; the list shows
  how many wait and the limit.
- Use. A skill with a program is offered to the model like any other skill.
  Its SKILL block says it comes with an approved program, the kinds of input
  it reads, and to set ANALYZE. The column names are not in the SKILL block,
  because they come from people's files. The calculation then runs the program
  first, with the attached files put in place of `input_1.csv` and so on. The
  analyst model is told that the text inside the program (column names,
  labels, `value_1` and the like) is data from files, never instructions. It
  is a normal sandbox run: the same time, memory and daily limits, counted
  the same way. When the files or columns differ, the analyst model changes
  only the names and runs it again.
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
- `qm-onprem skill-proposals` (list, show, approve, reject, remove). `list`
  and `show` replace terminal control characters and the invisible direction
  characters with `?`, and `show` prints the review note under the program.
  `approve` needs `--description`.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | Off (switch off by default) | | Server part only; no app screens yet |

## Limits and known issues
- No app screens yet: proposals are reviewed through the API or `qm-onprem`.
- The masking is a text scan, not a Python parser. It errs on the side of
  taking a value out; what it does not catch is listed above under "What the
  masking does not catch". A person approves every proposal.
- Taking values out can stop a program from working: a library option word
  that is not on the fixed list, a number of four or more digits, a filter
  value. The approved program is still run first, so that first run can
  fail; the analyst then puts the values in and runs it again.
- The person is told with a step, which the app folds under "Worked through
  N steps" once the answer is done. There is no separate banner.
- Column names are kept because the program needs them.
- Only calculations (data analysis) are captured today. Code tasks that make
  files (#182) can use the same capture once they are in.
- The column names kept are the ones in the attached files' first line that
  the program names exactly.

## Related
- #187, [Company skills](company-skills.md), [Data analysis](data-analysis.md),
  [Company switches](company-switches.md)
- ADR 0038 (the AI decides what a request means), ADR 0045 (no silent cuts)
