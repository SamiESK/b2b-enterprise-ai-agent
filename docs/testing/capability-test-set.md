# Capability test set

Last updated: 2026-12-07 18:18 UTC
Maintained by: EWP
Status: draft

A fixed set of 42 everyday requests, run against a server on each release and
scored. It gives one measured number for how much of what people expect from
a leading AI assistant the agent can do, and shows whether a release closed
the gap. Issue: #190.

It is a different thing from the scorecard (`server/scripts/scorecard.js`),
which checks where a request is routed inside the server. This set asks a
running server the way the desktop app does and checks what comes back.

## What is in it

| Group | Cases |
|---|---|
| Answers and writing | 3 |
| Web and current information | 3 |
| Reading links and attached files | 5 |
| Making files (Word, PDF, PowerPoint, Excel) | 5 |
| Calculations and charts | 3 |
| Pictures, maps and diagrams | 5 |
| File conversion and editing | 3 |
| Company knowledge and data sources | 4 |
| Languages (Arabic) | 4 |
| Memory and follow-ups in one chat | 3 |
| Multi-step requests | 4 |

The set is data: `server/scorecard/capability/set.json`. Each case has an id,
a group, the prompt, the attachments it needs, the company switch it needs
(or none), and its pass rule. The attachments are small made-up files in
`server/scorecard/capability/fixtures/`. Every prompt and file is made up:
no real company, person or client data.

Eight cases are requests the agent does not do yet. Each names the idea issue
that would add it, so the first score is honest:

| Case | Request | Idea |
|---|---|---|
| pictures-from-description | An image from a description | #174 |
| pictures-country-map | A map of a country | #182 |
| pictures-flowchart | A flowchart | #172 |
| pictures-qr-code | A QR code | #182 |
| convert-pdf-to-word | A PDF converted to Word | #182 |
| convert-merge-pdfs | Two PDFs merged | #182 |
| reading-link-pdf | Reading a linked PDF | #183 |
| multi-web-picture-in-file | A picture from the web put in a file | #183 |

The Arabic Word file case names #120.

## Pass rules

A script checks what it can, without judgement:

| Check | Passes when |
|---|---|
| `answer_has` | The answer has the given words (all of them, or any of them) |
| `answer_matches` | The answer has a given form, for example a table or a number |
| `answer_length` | The answer is within a number of words |
| `answer_script` | Most letters of the answer are Arabic |
| `figure` | The answer has the figure, however it is written (14215, 14,215, Arabic digits) |
| `source` | The answer came with a source or a link |
| `image` | A picture came back: found on the web, or made as a file |
| `chart` | A chart came back, as a picture or inside a file |
| `file` | A file of the right type came back; also pages of a PDF, slides of a PowerPoint, sheets of an Excel file, words in the file, a picture or a chart in it |
| `manual` | A person looks, following the one-line rule |

A case passes when all its script checks pass. If it also has a manual rule
it is reported as manual, not pass, until a person has looked. If a script
check fails the case fails, and nobody needs to look.

## How to run it

The script needs Node 22 and a checkout of this repo, nothing else.

A dry run checks the set and sends nothing:

```
node server/scripts/capability-set.js --dry-run
```

A real run needs a server and a test account on it. Sign in as the test
account, and give its token in an environment variable. The token is never
written to a file or printed.

```
CAPABILITY_TOKEN=... node server/scripts/capability-set.js --server https://agent.example.test --release v1.2.3
```

Options: `--out DIR` (where the result goes; a new folder in the temp folder
if left out), `--only a,b`, `--group NAME`, `--timeout SECONDS` for one case
(180), `--concurrency N` (1: one case after another), `--switches a,b` to
state the switches instead of asking the server, `--list`.

What a run does:

- It asks the server which switches are on for the test account's company.
  A case whose switch is off is not sent; it is counted as skipped.
- Each case is a new chat. Chats are not saved, so nothing is added to the
  account's history or memory. A follow-up case sends the earlier messages
  and the attachment again with each message.
- It only asks questions. It does not send email, change settings or confirm
  any action the agent proposes. If an answer still made a note, a reminder
  or a task, the result lists the case under "Cases that changed something".
- Files the agent makes are kept by the server like any made file.
- The two company library cases need the made-up document
  `fixtures/travel-policy.md` in the test company's library. Load it once,
  before the run. Without it they fail.
- It exits with 0 when the run finished, whatever the score. It exits with 2
  only when the run itself could not be done: the set is not valid, the
  server is not reachable, or the test account is refused.

Use a test account. A full run sends 45 questions (42 cases, three of them
with an earlier message), and the web cases use web search on the company's
AI key.

## The result

The run writes into the result folder:

- `result.md`: the score, a table per group and in total (pass, fail,
  manual, skipped because a switch is off), and one line per case with the
  reason.
- `result.json`: the same, with each answer and what came back with it.
- `files/`: the files the agent returned, for the manual cases.

The group table has a column "Leading AI assistants (fill in by hand)". It is
left empty. To compare, a person gives the same prompts to another assistant
and writes its passes in that column.

## How the score is counted

- Score = cases passed, out of all cases in the run.
- A failed case, a manual case and a skipped case are not passes.
- The result also gives the highest score possible: passes plus manual
  cases. After a person has judged the manual cases, the final score is the
  passes plus the manual cases judged a pass.
- A skipped case stays in the count: with that switch off, people on that
  server cannot do the request.
- To compare two releases, run both with the same switches.

## Where results are kept

Results from a client's server stay out of this public repo: no result
files, answers, returned files, server addresses or account names. Only the
counts go into a release's test summary, as described in the
[testing README](README.md).

## Changing the set

Add or change a case in `set.json` and keep ids stable, so runs can be
compared. Raise `version` when a case is added, removed or its rule changes.
`npm run test:server` checks the set: unique ids, a rule on every case,
fixtures that exist and are small, and no request that changes the account.
