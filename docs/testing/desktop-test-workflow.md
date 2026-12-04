# Standard desktop app test workflow (Claude Cowork)

Version 1, 2026-12-04. Owner: EWP. Used for every GOFSCO desktop agent test round.

## When to run

- After a new desktop app build is installed on a test PC.
- After a server install on the GOFSCO server (new version, new tool, a switch turned on).
- Before promoting a version to "live" (Sami's Promote PR): a full round must pass first.

## Who does what

| Step | Who | What |
|---|---|---|
| 1. Prepare | Claude Code (server session) | Confirms server version and health, picks the run id, adds change-specific tests (section X) for what changed, and stores the run sheet in AIOS |
| 2. Run | Claude Cowork on the test PC | Runs the standard suite plus section X in the desktop app, saves results, screenshots and the app log excerpt to AIOS |
| 3. Analyse | Claude Code | Reads the results from AIOS, matches every failure to the server log for the same minutes, sorts each problem into server / desktop / model, fixes server problems, opens GitHub issues for Sami for desktop problems |
| 4. Record | Claude Code | Adds one line per run to the run history in AIOS knowledge, and a short report to the owner |

## Names (always the same, so runs can be compared)

- Run id: `DT-YYYYMMDD-N` (N = the run number that day, starting at 1).
- Run sheet artifact: `Desktop test run sheet <run id>`.
- Results artifact: `Desktop test results <run id>`.
- Screenshot artifacts: `<run id> <test id> screenshot`, for example `DT-20261204-1 B1 screenshot`.
- Produced files of failed tests: `<run id> <test id> file`.
- All artifacts go to the AIOS project "Gofsco AI Server on Prem".

## Standard suite

The suite lives in the AIOS artifact "Desktop test suite (standard)". Test ids never change meaning. A retired test keeps its id and is marked retired; a new test gets the next free id in its section.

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
3. Store the run sheet in AIOS as `Desktop test run sheet <run id>`.
4. Give the owner the Cowork prompt below with the run id filled in.

## Step 2: the Cowork prompt (template)

Replace `<RUN ID>` and paste into Claude Cowork on the test PC:

```
AIOS resume Gofsco AI Server on Prem.

You are the tester for desktop test run <RUN ID>. Read these AIOS artifacts: "Desktop test suite (standard)" and "Desktop test run sheet <RUN ID>". Run the standard suite plus the run sheet's section X on this PC, using the GOFSCO desktop agent app, skipping only what the run sheet says to skip.

Rules:
- Sections in order. Start a new conversation in the app for each section.
- For every test record: test id, exact prompt or action, time sent and time finished (hh:mm:ss, PC clock, with time zone), what appeared, and PASS, PARTIAL or FAIL by the suite's pass rules. Take a screenshot after every test.
- If nothing appears within the time limit, record the time, screenshot, send the same prompt once more, and record what happened.
- Open every file the app produces and describe what is inside.
- Change no app settings except where a test says so. Do not sign out, delete conversations, connect or disconnect accounts, or change the AI model.
- Never type passwords or personal data. In the app log excerpt, remove anything that looks like a token, key or password.

When finished, save everything to the AIOS hub server, not only on this PC:
1. Write the results in the suite's results format.
2. AIOS save to Gofsco AI Server on Prem: register "Desktop test results <RUN ID>" with the FULL TEXT in the content field.
3. Register each screenshot of a FAIL or PARTIAL test, and each produced file of a failed test, as its own artifact named "<RUN ID> <test id> screenshot" or "<RUN ID> <test id> file", with its real sha256 and size. Over 100 KB: use the one-time upload link and upload the real file from this PC; check the reply says stored: true.
4. Call get_upload_link for the project with no artifact and confirm nothing is left waiting; upload anything that is.
5. Reply with 5 lines: run id, counts of PASS / PARTIAL / FAIL, the worst problem, and confirmation that results and screenshots are stored on the AIOS hub.
```

## Step 3: analyse (Claude Code)

1. Read `Desktop test results <run id>` and the screenshots from AIOS.
2. For each FAIL and PARTIAL, read the server log for the sent-to-finished minutes (convert the PC time zone to UTC).
3. Sort the cause:
   - server: fix in the repo, test, PR, install;
   - desktop: GitHub issue for Sami with steps, times and screenshots described in words (no user text, server address or company id);
   - model: note it; change prompt or settings if it repeats.
4. Retest only the failed ids in a short follow-up run (`DT-YYYYMMDD-N+1`, run sheet lists just those ids).

## Step 4: record (Claude Code)

Add one line to the "Desktop test runs" table in AIOS knowledge:

`| run id | date | server version | app version | PASS/PARTIAL/FAIL counts | issues opened | round passed yes/no |`

Report to the owner in plain words: what passed, what failed, what is being fixed by whom.
