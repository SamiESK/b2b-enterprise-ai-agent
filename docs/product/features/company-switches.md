# Company switches

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft

## What it does
Company switches turn whole features on or off for one company. They let us
deliver one app to many clients and match each client's needs and policies.

## Who uses it and when
The server operator sets them on the company's server with `qm-onprem feature`
when a client asks or a feature is not ready. Company admins see voice and
the daily brief, read only, in the admin console (Policies); the server
section of the admin web page lists every switch.

## How it works (in plain words)
- On an on-prem server the operator runs `qm-onprem feature` to list the
  switches or turn one on or off. The server keeps it in its database, with
  the date it changed.
- The app reads the switches when it starts and hides what is off. The server
  also refuses requests for a feature that is off. A change applies on the
  server within 30 seconds; apps follow within about 10 minutes.
- Nothing stored is deleted when a switch is turned off.
- Some features are always off in company apps, whatever the switches say.

Switches in the release (`server/companyFeatures.js`, v1.2.0-rc.3):

| Switch key | Feature | Default | GOFSCO | Since |
|---|---|---|---|---|
| `voice` | [Voice](voice.md) (also hides Dictionary and Snippets) | On | Off | 2026-12-03 |
| `dailyBrief` | [Daily brief](daily-brief.md) | On | Off | 2026-12-03 |
| `dataAnalysis` | [Data analysis](data-analysis.md) | Off unless set | On | 2026-12-05 |
| `promptLibrary` | [Prompt library](prompt-library.md) | Off unless set | On | 2026-12-05 |
| `library` | [Company library](company-library.md) | Off unless set | On (no documents yet) | 2026-12-05 |
| `longTasks` | [Long tasks](long-tasks.md) | Off unless set | On (new in v1.2.0-rc.3) | 2026-12-09 |
| `canvas` | [Canvas](canvas.md) (needs an app update) | Off unless set | On (new in v1.2.0-rc.3) | 2026-12-09 |
| `webFiles` | Web files: reading PDF and Office files, and using images, from links (see [Web pages](web-pages.md)) | Off unless set | On (new in v1.2.0-rc.3) | 2026-12-09 |
| `toolChaining` | Tool chaining: calculations and charts on looked-up data (see [Data analysis](data-analysis.md)); needs data analysis | Off unless set | On (new in v1.2.0-rc.3) | 2026-12-09 |

The last four switches were added in v1.2.0-rc.3. Switches in open pull
requests are not listed here until they are released.

The admin web page has its own four sections, set with
`qm-onprem admin-page <section> on|off`, each off until turned on (see
[Admin console](admin-console.md)):

| Section | Shows | Default | GOFSCO |
|---|---|---|---|
| `people` | People and seats | Off | On |
| `usage` | Usage and activity | Off | On |
| `sources` | Data sources and policies | Off | On |
| `server` | Server health and features | Off | On |

Not switches:

| Feature | Kind |
|---|---|
| Meetings | Always off in company apps |
| QuickDot | Always off in company apps |
| Assistant actions | Not released |
| Personal AI model tab, AI Apps | Hidden in company apps |

- Separate from these, admins set two policies themselves: screen context and
  open apps and tabs (see [Admin console](admin-console.md)).

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-03 | Server on v1.2.0-rc.3 since 2026-12-09. |
| MODHS | On hold | | |

## Limits and known issues
- No switch yet for memory; a company memory switch is planned (memory review).
- Admins cannot change these switches themselves.

## Related
- #12, #72, PR #15, PR #18, PR #73, PR #124, PR #128
- [Voice](voice.md), [Daily brief](daily-brief.md), [Data analysis](data-analysis.md),
  [Prompt library](prompt-library.md), [Company library](company-library.md),
  [Long tasks](long-tasks.md), [Canvas](canvas.md),
  [Meetings](meetings.md), [QuickDot](quickdot.md), [Assistant actions](assistant-actions.md)
