# Feature ideas

Last updated: 2026-12-10 05:55 UTC
Maintained by: EWP
Status: the list is agreed; "How an idea moves" is a proposal, not agreed yet

One list of suggested features: what each is, who asked, its value, and how
far it has got. How a feature is built and released is worked out in its
issue and pull requests.

Every idea also has a GitHub issue with the label `idea`. An idea that is not
scheduled is normally closed (the open issues list holds scheduled work) and
is reopened when it is scheduled. An idea with an open pull request has an
open issue. Some older entries (#26, #112) are open issues already. All idea
issues:
https://github.com/SamiESK/b2b-enterprise-ai-agent/issues?q=label%3Aidea

## How an idea moves (proposal)

Proposed steps, not agreed yet. Until they are agreed, "How to add an idea"
at the end of this page is the process in use.

1. Add a row here (status idea) and an issue labelled `idea`, closed while it
   is not scheduled.
2. Write an impact review in `docs/product/reviews/` (one file per idea,
   named by date and title: what changes, size, risks, open questions) in a
   pull request, and link it from the row and the issue. Status: reviewed.
3. Agree on the issue. Status: approved.
4. Reopen the issue when work starts. Status: scheduled.
5. The pull requests are reviewed and merged into `dev`. New features sit
   behind a company switch, off by default. Status: built.
6. The feature is in a release tag. Status: released. Switching it on for a
   client is agreed separately and recorded in `daily-work/actions-log.md`.
7. Or: not planned, with the reason on the issue.

Reviews in the repo are public: no client-internal details, server
addresses, names or user data.

## Status

| Status | Meaning |
|---|---|
| idea | Suggested, not looked at yet |
| reviewed | An impact review is in `docs/product/reviews/` (what changes, size, risks, open questions) |
| approved | Agreed to build; waiting to be scheduled |
| scheduled | Has an open issue and is being built or will be next |
| built | Merged into `dev` (new features sit behind a company switch until switched on) |
| released | In a release tag; the version is in the notes |
| not planned | Decided against for now |

## Ideas

| Idea | Issue | Asked by | Value | Size | Status | Notes |
|---|---|---|---|---|---|---|
| Company document library: search company documents with page citations | #121 | EWP | High: answers from policies, procedures, contracts | L (phase 0: M) | released | Phase 0 (#128, #130) in v1.2.0-rc.1. Later phases in #137 |
| Company skills: reusable task packages with templates | #122 | EWP | High: repeatable outputs in company format | L | scheduled | PR #129 open, not released. Prompt library in #124 |
| Prompt library: admin-published starter prompts | #122 (with skills) | EWP | Medium | S | released | Server part (#124) in v1.2.0-rc.1. App cards need a desktop build |
| Long tasks: background jobs with notifications | #123 | EWP | Medium to high; needed for long data source jobs | L | released | PR #126 (data source jobs) and PR #210 (long calculations) in v1.2.0-rc.3, behind the switch `longTasks` (on for GOFSCO since 2026-12-09) |
| Arabic: answers in the user's language, Arabic search, right-to-left files | #120 | EWP | High in the Gulf | M | scheduled | PR #127 open, not released |
| Search Windows file server contents from the desktop app | #131 | EWP | High | L | reviewed | Windows first; needs facts about the file servers before scheduling |
| Research mode: deep research reports | #132 | EWP | High | L | reviewed | Uses the AI provider's own search. Needs long tasks |
| Projects: team workspaces with shared instructions and documents | #133 | EWP | High | L | reviewed | Needs the library |
| Edit an attached Office file and keep its formatting | #134 | EWP | High | L | reviewed | Needs a desktop build for attachments |
| Compare two documents with citations | #135 | EWP | Medium to high | M | reviewed | Related bug: #115 |
| Translate a document and keep its layout | #136 | EWP | High in the Gulf | M | reviewed | Needs the Arabic work and file editing |
| Company document library, later phases (sync, OCR, app chips) | #137 | EWP | High | L | reviewed | After phase 0 |
| Sensitive data source flag (keeps results out of memory and notes) | #112 | EWP | Needed before sensitive company data | M | approved | Required before sensitive data reaches the agent from a data source |
| Actions on the user's Windows PC | #26 | EWP | Medium | L | reviewed | Mostly desktop work |
| Sign in with Microsoft for company staff | #49 | EWP | Medium | - | built | Already exists ("Continue with Microsoft"); no switch |
| Send sign-in codes through the client's own mail server | #50 | EWP | Medium | - | idea | |
| Remove leavers when they leave the client's directory | #51 | EWP | Medium | - | idea | |
| Web search run from our own server | #52 | EWP | Medium | - | not planned | The AI provider's own search is used instead |
| Data analysis on data source results, longer runs, charts in the chat | #167 | EWP | High | L | released | PR #210 (long calculations) in v1.2.0-rc.3, needs the switches `dataAnalysis` and `longTasks` (both on for GOFSCO) |
| Designed PDFs and one-pagers rendered in the sandbox | #168 | EWP | High | M | scheduled | PR #202 open, not released. Covered in the [general sandbox review](reviews/2026-12-07-general-sandbox.md): HTML rendered to PDF and PNG |
| Company brand kit for generated files | #169 | EWP | High | M | released | PR #199 in v1.2.0-rc.3; no switch, nothing changes until a company sets a kit (none set for GOFSCO) |
| Richer Word and PowerPoint layouts that stay editable | #170 | EWP | Medium | M | released | PR #195 in v1.2.0-rc.3; no switch |
| Look and fix: the agent checks its own files before sending | #171 | EWP | Medium | M | scheduled | PR #204 open, not released |
| Diagrams from content: flowcharts, org charts, architecture, timelines, mind maps | #172 | EWP | High | M | scheduled | PR #202 open, not released |
| Editable diagrams: PowerPoint shapes and draw.io files | #173 | EWP | Medium | M | released | PR #206 in v1.2.0-rc.3; no switch |
| Image generation and editing | #174 | EWP | Medium | M | reviewed | [Review](reviews/2026-12-07-image-generation.md). No pull request; waits for a choice of image provider |
| Pictures and charts shown inline in the chat | #175 | EWP | High | S | released | PR #196 in v1.2.0-rc.3; no switch |
| Better web and news sources | #176 | EWP | Low | S | released | PR #205 in v1.2.0-rc.3; no switch |
| General sandbox: the agent writes and runs code when no tool fits (maps, drawings, file conversion) | #182 | EWP | High: covers many requests with one tool | L | scheduled | [Review](reviews/2026-12-07-general-sandbox.md). PR #197 open (with #198 merged into it) and PR #202 open, not released. Builds on the data analysis sandbox |
| Web fetch: open a page or download a file or image and use it | #183 | EWP | High | M | released | [Review](reviews/2026-12-07-web-fetch.md). PR #192 in v1.2.0-rc.3, behind the switch `webFiles` (on for GOFSCO since 2026-12-09) |
| Tool chaining: several tools in one answer | #184 | EWP | High | L | released | [Review](reviews/2026-12-07-tool-chaining.md). PR #203 (lane 1) in v1.2.0-rc.3, behind the switch `toolChaining` (on for GOFSCO since 2026-12-09). Change in the core request flow |
| Canvas: edit a document side by side with the agent | #185 | EWP | Medium | L | released | PR #211 (step 1) in v1.2.0-rc.3, behind the switch `canvas` (on for GOFSCO since 2026-12-09; the app part needs the 1.2.0-rc.3 app) |
| Log of requests the agent could not do | #186 | EWP | High: shows missing tools from real use | S | released | PR #193 in v1.2.0-rc.3; no switch. Counts only, no user text |
| Approved skills from solved requests | #187 | EWP | Medium | M | scheduled | PR #209 open, not released. Needs company skills (#122) and #182; a person approves each one |
| Tool catalogue: load only the tools a task needs | #188 | EWP | Medium | M | released | PR #207 in v1.2.0-rc.3; no switch |
| Sub-agents: split big work into parallel parts | #189 | EWP | Low | L | scheduled | PR #208 open (step 1), not released |
| Capability test set scored on every release | #190 | EWP | High: a measured gap against leading AI assistants | S | released | PR #194 in v1.2.0-rc.3; no switch |

## How to add an idea

1. Open an issue with the label `idea`: what it is, who asked, why it matters.
2. Add a row here in the same pull request or the next one.
3. When it is scheduled, the issue is reopened and the row moves to
   "scheduled".
