# ADR 0053: Tool chaining: lanes move into the step loop one at a time

Date: 2026-12-07 · Status: Proposed

## Context

An answer starts with a header line where the model names what it needs.
Each field is a lane, handled once per answer in `server/routes/ai.js`,
which then restarts the answer with the results:

| Lane | What runs | Where |
|---|---|---|
| `LOOKUP` | A tool loop over notes, meetings, memory, mail, files, calendar, linked web pages, the company library and company data sources (up to 5 rounds, 8 steps, 20 seconds) | `server/agent/stepLoop.js` |
| `ANALYZE` | A second loop that writes Python and runs it in the sandbox, on attached files and files made earlier in the chat (up to 4 runs, 150 seconds) | `server/agent/analysisLoop.js` |
| `SEARCH` | The AI provider's own web search | `server/actionEngine.js` |
| `IMAGES` | Image search after the answer | `server/routes/ai.js` |
| File building | A `[FILE]` block in the answer, built after it | `server/fileGenerator.js` |

The lanes do not pass results to each other, except in fixed ways. A
request such as "get the work orders per month from the data source and
chart them" needs a lookup and then a calculation. The lookup result never
reaches the calculation, so the chart cannot be made (#152, #167). The
impact review for #184 compared three options: more fixed links (A), one
loop for all tools (B), and B behind a switch, lane by lane (C).

## Decision

Option C. Tools move into the one step loop one lane at a time. Each move is
behind a company switch, and the old lane stays until the tool version has
been proven on the capability test set.

### Lane 1: calculations in the step loop

1. A new tool `runCalculation` in the step loop (`server/agent/calcTool.js`).
   Its input is a short task and the result ids of earlier steps (`s1`,
   `s2`). Each tool answer in the loop starts with its result id.
2. Results pass by reference. The server keeps each step's data and turns
   the named ones into job files: a data source answer as CSV, JSON or
   text, a note or meeting as its text, other results as JSON
   (`analysisData.js` limits apply). The model never copies data into the
   call.
3. The tool runs the existing analysis loop (`runAnalysis`) and returns the
   printed output, table previews and chart names to the step loop's model,
   fenced as data. The answer gets the full output in the lookup results.
   Charts go to the answer the same way as `ANALYZE` charts.
4. The tool is offered only when `dataAnalysis` and the new switch
   `toolChaining` (off unless set) are both on. With `toolChaining` on, the
   `LOOKUP` rules get one static sentence: a lookup can calculate and chart
   what it finds. `ANALYZE` stays as it is for attached files.
5. With `toolChaining` off, nothing changes: no new tool, no new prompt
   text, the same lookup budget.

### One budget per answer

- The lookup with calculations has one deadline (`TOOL_CHAIN_DEADLINE_MS`,
  2 minutes by default) and the loop's limits of 5 rounds and 8 steps.
- The calculation's own caps stay inside it: 4 runs and 150 seconds at most,
  and never past the lookup's deadline (less 3 seconds for the loop to
  finish).
- A calculation started with less than 20 seconds left is refused. The step
  loop's model is told why, and the answer is told the calculation did not
  run. At most 2 calculations in one lookup.
- The per-user daily run cap (`ANALYSIS_RUNS_PER_DAY`) is checked and
  reserved exactly as for `ANALYZE`.

### Logging

Each step is shown and logged as the loop does now (tool, outcome, and
`usageLedger` time and result). Each calculation also logs its time, the
results it used, runs, charts and any failure under the request.

### How a lane is retired

1. The tool version runs behind its switch for the clients who ask for it.
2. The capability test set gets cases for chains of two and three tools, and
   for the answer with no tools staying as fast as before.
3. When the tool version passes those cases, its switch can become on by
   default; after a release with it on, the old lane's header field and
   handler are removed in their own pull request with its own ADR note.

### What stays out of this lane

Web search, file building, image search and code tasks move later, each as
its own lane with its own switch. Web search depends on whether the
provider's search can run inside the loop (#52).

## Consequences

- Two paths for calculations exist for a while: `ANALYZE` for attached files
  and `runCalculation` for looked-up data.
- An answer that looks up and calculates takes longer (up to the budget),
  and costs more model calls. Answers with no tools are unchanged.
- If an answer runs a calculation in the lookup and then also sets
  `ANALYZE`, the charts from `ANALYZE` replace those from the lookup. The
  `LOOKUP` sentence steers looked-up data to the lookup, so this should be
  rare.

## Open choices for review

- The default budget (2 minutes) and the 20 second minimum for a
  calculation.
- Whether results from a calculation should also be usable by a later
  calculation in the same lookup (not done in this lane).
- When `ANALYZE` can be retired, and whether attached files should become a
  step loop result instead.
