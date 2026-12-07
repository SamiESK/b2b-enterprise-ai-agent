# Testing

Last updated: 2026-12-07 18:18 UTC
Maintained by: EWP
Status: agreed

How the desktop agent is tested on a client's computer, and what each test run found. The tests are run by Claude Cowork on a test PC, following the workflow below. This folder holds the method and a public summary of each run.

## Where test data is kept

Until Sami and GOFSCO agree where client test data may be stored, results, screenshots and app logs stay on the test PC and the client's server. They are not sent to any outside service. The run summary in this repo has the counts, each test's result and the issue links only. It has no screenshots, no logs and no user text.

## Files

| File | What it is |
|---|---|
| [desktop-test-workflow.md](desktop-test-workflow.md) | The reusable workflow: who prepares, runs, analyses and records a test round |
| [desktop-test-suite.md](desktop-test-suite.md) | The standard test list (ids A to G), run after every app or server change |
| [desktop-map-conformance-suite.md](desktop-map-conformance-suite.md) | Tests that check the app does what the desktop agent map (drawn from the source code) says (ids M1 to M5) |
| [capability-test-set.md](capability-test-set.md) | 42 everyday requests run against a server on each release and scored by a script (#190) |
| [runs/](runs/) | One summary per test run, named after its run id |

## Run ids

`DT-YYYYMMDD-N`: desktop test, the date, and the run number that day. A test id (for example B2 or M3.7) never changes meaning, so runs can be compared.

## What a run summary holds

Date, server version, app version, switches, counts, each test's result, and the GitHub issue opened or closed for it. It never holds screenshots, account names, email addresses, server addresses, keys or text typed during the test.

## Run history

| Run | Date | Server | App | Tests | PASS | PARTIAL | FAIL | Issues |
|---|---|---|---|---|---|---|---|---|
| [DT-20261204-1](runs/DT-20261204-1.md) | 2026-12-04 | 0106db7 | 1.1.0 | 18 | 12 | 3 | 3 | #40, fixed by #42 |
| [DT-20261204-2](runs/DT-20261204-2.md) | 2026-12-04 | 0a7cfaa | 1.1.0 | 48 | 37 | 10 | 1 | #56, #57, #59 to #63 |
| [DT-20261204-3](runs/DT-20261204-3.md) | 2026-12-04 | 73f8a0a | 1.1.0 | 11 | 10 | 0 | 1 | #59 to #62 closed, #64 opened |
