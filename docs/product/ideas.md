# Feature ideas

Last updated: 2026-12-05 15:10 UTC
Maintained by: EWP
Status: agreed

One list of suggested features: what each is, who asked, its value, and how
far it has got. How a feature is built and released is worked out in its
issue and pull requests.

Every idea also has a GitHub issue with the label `idea`. An idea that is not
scheduled is normally closed (the open issues list holds scheduled work) and
is reopened when it is scheduled. Some older entries (#26, #112) are open
issues already. All idea issues:
https://github.com/SamiESK/b2b-enterprise-ai-agent/issues?q=label%3Aidea

## Status

| Status | Meaning |
|---|---|
| idea | Suggested, not looked at yet |
| reviewed | An impact review was written (what changes, size, risks, open questions) |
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
| Long tasks: background jobs with notifications | #123 | EWP | Medium to high; needed for long data source jobs | L | scheduled | PR #126 open, not released |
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
| Data analysis on data source results, longer runs, charts in the chat | #167 | EWP | High | L | idea | |
| Designed PDFs and one-pagers rendered in the sandbox | #168 | EWP | High | M | idea | |
| Company brand kit for generated files | #169 | EWP | High | M | idea | |
| Richer Word and PowerPoint layouts that stay editable | #170 | EWP | Medium | M | idea | |
| Look and fix: the agent checks its own files before sending | #171 | EWP | Medium | M | idea | |
| Diagrams from content: flowcharts, org charts, architecture, timelines, mind maps | #172 | EWP | High | M | idea | |
| Editable diagrams: PowerPoint shapes and draw.io files | #173 | EWP | Medium | M | idea | |
| Image generation and editing | #174 | EWP | Medium | M | idea | |
| Pictures and charts shown inline in the chat | #175 | EWP | High | S | idea | |
| Better web and news sources | #176 | EWP | Low | S | idea | |

## How to add an idea

1. Open an issue with the label `idea`: what it is, who asked, why it matters.
2. Add a row here in the same pull request or the next one.
3. When it is scheduled, the issue is reopened and the row moves to
   "scheduled".
