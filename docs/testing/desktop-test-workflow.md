# Standard desktop app test workflow (Claude Cowork)

Version 1, 2026-12-04. Maintained by: EWP. Used for every GOFSCO desktop agent test round.

Last updated: 2026-12-04 21:42 UTC

## Where test data is kept

Until Sami and GOFSCO agree where client test data may be stored, results,
screenshots and app logs stay on the test PC and the client's server. They
are not sent to any outside service. The run summary in this repo
(`runs/<run id>.md`) has the counts, each test's result and the issue links
only. It has no screenshots, no logs and no user text.

## When to run

- After a new desktop app build is installed on a test PC.
- After a server install on the GOFSCO server (new version, new tool, a switch turned on).
- Before promoting a version to "live" (Sami's Promote PR): a full round must pass first.

## Who does what

| Step | Who | What |
|---|---|---|
| 1. Prepare | Claude Code (server session) | Confirms server version and health, picks the run id, adds change-specific tests (section X) for what changed, and writes the run sheet on the client's server |
| 2. Run | Claude Cowork on the test PC | Runs the standard suite plus section X in the desktop app, saves results, screenshots and the app log excerpt in the run folder on the test PC |
| 3. Analyse | Claude Code | Reads the results copied to the client's server, matches every failure to the server log for the same minutes, sorts each problem into server / desktop / model, fixes server problems, opens GitHub issues for Sami for desktop problems |
| 4. Record | Claude Code | Adds the run summary to `runs/` and one line to the run history in `README.md`, and a short report to the team |

## Names (always the same, so runs can be compared)

- Run id: `DT-YYYYMMDD-N` (N = the run number that day, starting at 1).
- Run folder: `<run id>`, on the test PC and, once copied, on the client's server.
- Run sheet: `<run id> run sheet.md`.
- Results: `<run id> results.md`.
- Screenshots: `<run id> <test id> screenshot.png`, for example `DT-20261204-1 B1 screenshot.png`.
- Produced files of failed tests: `<run id> <test id> file`.

## Standard suite

The suite is [desktop-test-suite.md](desktop-test-suite.md) in this folder. Test ids never change meaning. A retired test keeps its id and is marked retired; a new test gets the next free id in its section.

Sections:
- A Chat
- B Web search
- C Links
- D Files
- E Data and spreadsheets
- F Settings and app behaviour
- G Integrations (only when an account is connected)
- L App log
- X Change-specific tests for this run (written in the run sheet)

## Pass rules

- PASS: did what the test says, within 60 seconds (120 for files and web search).
- PARTIAL: worked, but slower than that, or something was missing (for example no source links).
- FAIL: wrong, empty, error, or nothing after the time limit, even if a resend then worked (record both).
- A round passes when every A–F test is PASS or PARTIAL and every X test is PASS.

## Step 1: prepare (Claude Code)

1. Check the server: `/health` version, status, licence; switches (`qm-onprem feature`).
2. Choose the run id. Write the run sheet with: run id, date, server version, expected app version, what changed since the last run, section X tests, and any sections to skip (with the reason).
3. Save the run sheet on the client's server as `<run id> run sheet.md`.
4. Give the tester the run sheet and the Cowork prompt below with the run id filled in. The tester puts the run sheet in the run folder on the test PC.

## Step 2: the Cowork prompt (template)

Replace `<RUN ID>` and paste into Claude Cowork on the test PC:

```
You are the tester for desktop test run <RUN ID>. Read the standard suite (desktop-test-suite.md) and the run sheet "<RUN ID> run sheet.md" in the run folder <RUN ID> on this PC. Run the standard suite plus the run sheet's section X on this PC, using the GOFSCO desktop agent app, skipping only what the run sheet says to skip.

Rules:
- Sections in order. Start a new conversation in the app for each section.
- For every test record: test id, exact prompt or action, time sent and time finished (hh:mm:ss, PC clock, with time zone), what appeared, and PASS, PARTIAL or FAIL by the suite's pass rules. Take a screenshot after every test.
- If nothing appears within the time limit, record the time, screenshot, send the same prompt once more, and record what happened.
- Open every file the app produces and describe what is inside.
- Change no app settings except where a test says so. Do not sign out, delete conversations, connect or disconnect accounts, or change the AI model.
- Never type passwords or personal data. In the app log excerpt, remove anything that looks like a token, key or password.

When finished, keep everything on this PC. Do not upload or send it anywhere:
1. Write the results in the suite's results format to "<RUN ID> results.md" in the run folder.
2. Save each screenshot of a FAIL or PARTIAL test, and each produced file of a failed test, in the run folder, named "<RUN ID> <test id> screenshot.png" or "<RUN ID> <test id> file".
3. Reply with 5 lines: run id, counts of PASS / PARTIAL / FAIL, the worst problem, and the path of the run folder.
```

The tester copies the run folder from the test PC to the client's server for step 3.

## Step 3: analyse (Claude Code)

1. Read `<run id> results.md` and the screenshots in the run folder on the client's server.
2. For each FAIL and PARTIAL, read the server log for the sent-to-finished minutes (convert the PC time zone to UTC).
3. Sort the cause:
   - server: fix in the repo, test, PR, install;
   - desktop: GitHub issue for Sami with steps, times and screenshots described in words (no user text, server address or company id);
   - model: note it; change prompt or settings if it repeats.
4. Retest only the failed ids in a short follow-up run (`DT-YYYYMMDD-N+1`, run sheet lists just those ids).

## Step 4: record (Claude Code)

Write the run summary `runs/<run id>.md` (counts, each test's result and issue links; no screenshots, logs or user text) and add one line to the run history table in [README.md](README.md):

`| run id | date | server version | app version | tests | PASS | PARTIAL | FAIL | issues |`

Report to the team in plain words: what passed, what failed, what is being fixed by whom.
