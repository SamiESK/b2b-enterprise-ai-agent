# Prompt library

Last updated: 2026-12-04 19:56 UTC
Maintained by: EWP
Status: draft

## What it does
A company publishes ready-made starter prompts ("Board report for last
month", "Reply to a supplier") so its people can start a task with one click
instead of writing the request from scratch.

## Who uses it and when
Company admins (or the provider, on the company's behalf) add, change, order
and remove prompts. Members pick one when they start a task. Admins see how
often each prompt was used.

## How it works (in plain words)
- It is behind the company switch `promptLibrary`, off until turned on
  (`qm-onprem feature promptLibrary on`).
- A prompt has a title (up to 80 characters), the prompt text (up to 4,000),
  an optional attachment hint ("Attach last month's sales export", up to 200),
  an audience (everyone in the company, or a list of people) and an on or off
  state. Up to 100 prompts per company. The server keeps them in its database.
- Members get the prompts meant for them from `GET /api/enterprise/prompts`
  (an empty list while the switch is off). Admins manage them with
  `/api/enterprise/prompts/manage`, `POST /prompts`, `PATCH /prompts/:id`,
  `DELETE /prompts/:id` and `PUT /prompts/order`; each change is in the
  admin activity log. The provider can do the same with the staff API or
  `qm-onprem prompt`.
- When a person sends a request that started from a prompt, the app sends the
  prompt's id with it (`promptId`). The server checks that the prompt is the
  person's company's, is on and is meant for them, then writes one row to the
  usage ledger. The use counts admins see (last 30 days and in all) come from
  the ledger, so they survive its monthly roll-up.
- The list of prompts never goes to the AI model. A prompt's text goes to the
  AI provider only when the person sends it, like any typed request.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | Off (switch off by default) | | Server part only; the app screens come in a later desktop build |

## Limits and known issues
- No app screens yet: the Home card, the list and "/" picker in the strip, the
  attachment hint and an admin editor are for a later desktop build. Until
  then prompts are managed through the API or `qm-onprem prompt`.
- No teams: the audience is everyone or a list of people.
- Company prompts only; people cannot save their own prompts here.
- A prompt can name a company skill (`skillId`); the member list shows it
  only while the skill is published.

## Related
- #122, [Company switches](company-switches.md), [Admin console](admin-console.md)
- ADR 0050 (usage ledger)
