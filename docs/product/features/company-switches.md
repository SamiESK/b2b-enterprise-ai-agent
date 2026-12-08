# Company switches

Last updated: 2026-12-08 19:46 UTC
Maintained by: EWP
Status: draft

## What it does
Company switches turn whole features on or off for one company. They let us
deliver one app to many clients and match each client's needs and policies.

## Who uses it and when
The server operator sets them on the company's server with `qm-onprem feature`
when a client asks or a feature is not ready. Company admins can see them, read only, in the admin
console (Policies).

## How it works (in plain words)
- On an on-prem server the provider runs `qm-onprem feature` to turn a
  switch on or off. The server keeps it in its database, with the date it
  changed.
- The app reads the switches when it starts and hides what is off. The server
  also refuses requests for a feature that is off.
- Some features are always off in company apps, whatever the switches say.

| Switch or feature | Kind | GOFSCO | Since |
|---|---|---|---|
| Voice | Switch | Off | 2026-12-03 |
| Daily brief | Switch | Off | 2026-12-03 |
| Data analysis | Switch (off unless set) | Off | Default |
| Prompt library | Switch (off unless set) | Off | Default |
| Company library | Switch (off unless set) | Off | Default |
| Long tasks | Switch (off unless set) | Off | Default |
| Canvas | Switch (off unless set) | Off | Default |
| Web files | Switch (off unless set) | Off | Default |
| Tool chaining (calculations and charts on looked-up data; needs data analysis) | Switch (off unless set) | Off | Default |
| Company skills | Switch (off unless set) | Off | Default |
| Skill proposals | Switch (off unless set) | Off | Default |
| Arabic text (`arabicText`) | Switch (off unless set) | Off | Default |
| Meetings | Always off in company apps | Off | |
| QuickDot | Always off in company apps | Off | |
| Assistant actions | Not released | Off | |
| Personal AI model tab, AI Apps | Hidden in company apps | Hidden | |

- Separate from these, admins set two policies themselves: screen context and
  open apps and tabs (see [Admin console](admin-console.md)).

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-03 | Server switches installed with server 4d06772. |
| MODHS | On hold | | |

## Limits and known issues
- No switch yet for memory; a company memory switch is planned (memory review).
- Admins cannot change these switches themselves.

## Related
- #12, PR #15, PR #18
- [Voice](voice.md), [Daily brief](daily-brief.md), [Data analysis](data-analysis.md), [Company library](company-library.md), [Long tasks](long-tasks.md), [Canvas](canvas.md), [Skill proposals](skill-proposals.md), [Files](files.md) and [Memory](memory.md) (Arabic text),
  [Meetings](meetings.md), [QuickDot](quickdot.md), [Assistant actions](assistant-actions.md)
