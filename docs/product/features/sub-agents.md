# Sub-agents

Last updated: 2026-12-10 06:00 UTC
Maintained by: EWP
Status: draft

## What it does
A lookup that covers several separate things is split into parts that are
looked up at the same time. For example: "compare last quarter's work orders,
the open purchase orders and what my emails say about the two suppliers".
Without this, one lookup has 5 rounds and 8 steps in about 20 seconds, and a
request like this runs out of steps or time.

## Who uses it and when
Anyone in a company that has the switch on, when the AI decides a request
needs several separate lookups. Nothing changes for the person: they see the
steps of each part and one answer.

## How it works (in plain words)
- In the first round of a lookup the AI is offered one more tool,
  `splitLookup`. It gives 2 to 4 parts, each a short lookup that makes sense on
  its own. The AI decides this; there are no word lists.
- The server runs one lookup per part at the same time. All parts share the
  answer's one deadline (`STEPS_DEADLINE_MS`, 20 seconds by default) and the
  answer's one budget of AI calls and tool calls (see Limits and cost).
- Parts use the same tools and the same rules as a normal lookup: only links
  the person gave, tools that are switched off are not offered, results are
  fenced as data. A part cannot split again.
- The results come back labelled by part ("Part 2 of 3 ..."), and the answer
  combines them. The parts also get every other option of the lookup (for
  example the shared web page counter and its files and images). A data
  source job that a part starts in the background (long tasks) is handed back
  with the lookup, so its answer is still added to the chat. All parts share
  one list of these jobs, so two parts do not start the same job twice.
- With the tool catalogue (PR #207) the first offer is `findTools` and
  `splitLookup`. Each part has its own catalogue: it loads the tools it needs
  with `findTools` and then calls them.
- Each result of a part has its own id (`p1s2` is step 2 of part 1). After the
  split the main lookup is told these ids. If the lookup has a tool that works
  on earlier results (the calculation tool `runCalculation`, PR #203), the
  main lookup goes on with only that tool, so it can calculate or chart what
  the parts found. Without such a tool the lookup stops after the split.
- Parts only look up. They keep their results for the calculation but are not
  offered the calculation tool: the main lookup runs it once, after the split,
  on the results of all parts.
- A part ends with the main lookup. Its deadline is never later than the main
  lookup's, whatever the part asks for; the longer time for a calculation
  (`TOOL_CHAIN_DEADLINE_MS`) starts only when the main lookup asks for one.
- In the app, each part shows a row ("Part 1 of 3: ...") and its own steps.
  The steps carry a `part` number, which the app can use later to group them.

## Limits and cost
- One budget for the whole answer: the split and all parts together make at
  most 5 AI calls and 8 tool calls, the same as one lookup without a split.
  `SUBAGENTS_MODEL_CALLS` (at most 16) and `SUBAGENTS_TOOL_CALLS` (at most 32)
  can raise it. Each part has its first AI call kept for it; later calls are
  taken from what is left. Each part may use an equal share of the tool calls,
  and at most 3 rounds and 4 tool calls.
- Loading tools with `findTools` is counted the same way as in a lookup
  without a split: it uses one of the tool calls and none of the AI calls
  that run tools (a step, not a round). So with the catalogue on, the split
  and all parts together run tools in at most 5 AI calls, and loads plus tool
  calls are at most 8. AI calls of any kind can never be more than 5 + 8, the
  same ceiling as one lookup without a split.
- With the catalogue on a part is given at least 2 tool calls (one to load,
  one to use), so there are fewer parts when few tool calls are left; the
  parts left out are said in the answer.
- When the main lookup has the calculation tool, one AI call and one tool
  call are kept for it, so the parts cannot use up the calculation's turn.
- At most 4 parts, and no more parts than there are AI calls left (one call is
  kept for the main lookup when it has a tool that works on results). If the
  AI asks for more, only the first ones are looked up and the answer is told
  to say the rest was not. With fewer than 2 calls left the split is refused
  and the lookup goes on without it.
- Data source calls from parts: at most 2 at once per company
  (`SUBAGENTS_SOURCE_PARALLEL`). The normal limits of every data source call
  still apply too (`MCP_MAX_PARALLEL_COMPANY`, `MCP_MAX_PARALLEL_SOURCE`, and
  the most one answer reads from data sources). A call that cannot start
  before the deadline fails and is reported.
- At most 8 AI calls from parts run at once for one company
  (`SUBAGENTS_MAX_PARALLEL`, at most 64), and at most 32 on the whole server
  (`SUBAGENTS_MAX_PARALLEL_TOTAL`, at most 256). A call takes its company slot
  first, then a server slot. A call that cannot start before the deadline
  gives up. A call that waited for a slot gets only the time left after the
  wait; with half a second or less left it is not made and the part stops.
- A part that fails or runs out of time is reported in the answer; the other
  parts still count. A part is reported as out of time only when it stopped
  because of the deadline, not when it ended on its own just before it.
- Parts share the web page and image limits of the answer. A page and an
  image are counted before they are fetched, so parts reading at the same
  time stay within them.
- The results of all parts together stay within the normal size limit; each
  part gets an equal share, and any cut is said.
- Every AI call is recorded in the usage ledger. Calls made by parts have the
  label `steps-part` (a normal lookup uses `steps`).

## Not in this step
- Work that takes minutes. That belongs with long tasks (#126). Step 2 would
  let a long task run its parts in the background, each with a bigger budget,
  report progress per part, and combine the results when all are done.

## Switch
- `subAgents`, off unless set. Off: the lookup sends exactly what it sent
  before.

## Related
- #189, PR #208, review #226
- ADR 0053 (tool chaining), [Data analysis](data-analysis.md), [Long tasks](long-tasks.md)
- [Company switches](company-switches.md), [Web pages](web-pages.md),
  [Company library](company-library.md)
