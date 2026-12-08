# Impact review: tool chaining

Last updated: 2026-12-08 11:00 UTC

Idea: #184, row in [ideas.md](../ideas.md). Status: scheduled.

## Where this stands

Option C below is being built, one lane at a time. #203 is lane 1:
calculations and charts as a tool in the step loop, behind the company
switch `toolChaining`, off by default, with the design in ADR 0053. #203 is
open and waits for review; nothing is merged or released yet. The other
lanes (web search, images, file building) have no pull request.

The sections below are the review as written before the work started.

## What is wanted and why

Let the agent decide step by step which tool to use next and combine them in
one answer: search, then calculate, then draw, then build a file. Requests
such as "find last year's figures, chart them and put the chart in a slide"
need three tools in a row.

## What exists today

- The model's first line names what it wants: `LOOKUP`, `ANALYZE`, `SEARCH`
  and `IMAGES`, each handled once per answer in `server/routes/ai.js`, which
  then restarts the answer with the results.
- Lookups already run as a real tool loop (`server/agent/stepLoop.js`, up to
  5 rounds and 8 steps): notes, meetings, mail, files, calendar, web pages
  and company data sources.
- Data analysis is a second, separate loop. Web search is the AI provider's
  own tool. Images and file building happen after the answer.
- So the tools exist, but they sit in separate lanes. Results of one lane
  reach another only in fixed ways (for example lookup results into the
  analysis).

## Options

| Option | What it is | For | Against |
|---|---|---|---|
| A. More fixed links | Keep the lanes; add the missing hand-overs one by one (data source to analysis, web file to file builder) | Small steps, low risk, easy to test | Every new combination is new code; never complete |
| B. One loop for all tools | Move analysis, web search, images and file building into the step loop as tools; the first line only says "tools needed" | Any combination works; new tools are one schema each | Larger change in the core path; answers take longer; needs new limits and tests for the whole flow |
| C. B behind a switch, lane by lane | Add the tools to the step loop one at a time, each lane kept until its tool version passes the scorecard | Same end state as B with a way back at each step | Two paths to keep for a while |

Option C is the one #203 starts to build. It is a design decision for the
core request flow, so it is settled only when #203 and ADR 0053 are
reviewed and merged.

## What changes (options B and C)

### Server
- Analysis, file building, image search and (where the provider allows it)
  web search become tools in the step loop, with the schemas and limits they
  have today.
- One budget for the whole answer: rounds, steps, time and cost, with the
  per-tool caps kept inside it.
- Results pass between tools by reference (a file or a table name), not by
  copying text through the model.
- The first-line fields stay for the fast path: an answer that needs no tool
  must not get slower.
- Progress steps shown to the user come from the one loop.
- Each tool keeps its own company switch; a switched-off tool is not offered
  and is named as off when asked for.

### Desktop
- None expected: step progress and file cards exist.

### Docs and tests
- An ADR for the request flow. Feature pages updated.
- Scorecard cases for chains of two and three tools, and for the fast path
  staying fast.

## Size and cost

- Work: large, in the most used code path.
- Time: each extra tool round adds a model call; chained answers will take
  tens of seconds. Long chains belong with long tasks (#123).
- AI cost: higher per chained answer; unchanged for answers with no tools.

## Risks and how they are contained

| Risk | Containment |
|---|---|
| Regressions in everyday answers | Fast path untouched; lane-by-lane move behind a switch; scorecard before each lane is removed |
| Loops that run long or cost much | One budget per answer; per-user daily caps kept |
| Web or file content steering later tool calls | Tool results stay fenced as data; tools that change something (send, save, schedule) still need the user's confirmation |
| Harder to see why an answer went wrong | Each step logged with tool, time and outcome under one request id |

## Open questions

- Option A, B or C? #203 builds lane 1 of option C; to be confirmed in its
  review.
- Can the provider's own web search run inside the loop, or does chaining
  need a search the server calls itself (#52, currently not planned)?
- What is the right budget for an interactive answer before it becomes a
  long task?
- Does this change the skills design (PR #129), which also describes steps?
