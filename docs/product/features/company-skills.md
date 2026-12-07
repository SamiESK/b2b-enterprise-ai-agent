# Company skills

Last updated: 2026-12-07 20:19 UTC
Maintained by: EWP
Status: draft

## What it does
A company saves its own ways of doing certain tasks ("write the monthly
operations report", "reply to a customer complaint") as skills: when to use
it, step-by-step instructions, reference text and, if wanted, its own Word,
Excel or PowerPoint template. When a request fits a skill, the agent follows
it and fills the company's template.

## Who uses it and when
Company admins (or the provider, on the company's behalf) write and publish
skills. Members do not need to do anything: the agent picks a skill when it
fits, or uses the one a library prompt names.

## How it works (in plain words)
- It is behind the company switch `skills`, off until turned on
  (`qm-onprem feature skills on`). While it is off the agent's prompt is
  exactly as before.
- A skill has a name, a short name (for example `monthly-ops-report`) and
  versions. A version holds "when to use it" (up to 300 characters),
  instructions (up to 8,000), reference text (up to 12,000), a part
  "required by the organization" (up to 2,000), the data sources, web search
  or calculations it needs, the output it makes, and up to 5 template files of
  up to 5 MB each. Everything is kept in the server's database.
- Draft, publish, archive. A published version is never changed: editing makes
  the next draft version (with the same files), and publishing an older
  version again rolls back. The database itself refuses changes to a
  published version or its files. One thing may change: when the account of
  the admin who wrote a version is deleted, the version stays and only its
  author is cleared. Two admins saving at the same moment work on the same
  new draft.
- Who may use a skill: everyone in the company. Every member is offered every
  published skill.
- With each request the agent sees a short SKILLS list (name and when to use
  it, the first 30 in the admin's order; a skill past the first 30 is still
  used when a request or a library prompt names it). When one fits, it asks for it with a `SKILL:` field in its
  first line, the same way it asks for a lookup or a calculation. The server
  checks the name against the list it offered, loads the published version,
  shows the step "Using the ... skill", and runs the answer once more with the
  skill's instructions. A request that names a skill (`skillId`, for example
  from a library prompt) gets the skill straight away, with no extra round.
- The skill's instructions are trusted more than screen or file content, but
  the usual rules still apply: no send, delete or change without the user's
  confirmation, and a skill never adds recipients, tools or actions. Its
  reference text is passed as data, never as instructions. The part marked
  "required by the organization" wins over a person's own rules and styles
  where they conflict (the agent's USER RULES text says so while such a skill
  is loaded); the rest of the skill is a default their rules may change.
- Templates: a Word template's `{{placeholders}}` (in the body, header and
  footer) are filled with text, lists, tables or images, and it keeps its
  letterhead, logo and styles. An Excel template's named cells get values or
  rows; formulas and styles stay, and Excel recalculates when the file is
  opened. A PowerPoint template gives its colours, fonts, slide size and logo
  to the deck the agent builds; its own slides are not filled.
- Upload checks: only .docx, .xlsx and .pptx; refused when the file has
  macros, links to something outside itself (other than a web link), embedded
  objects, unpacks to far more than its size, or (Excel) has charts, pivot
  tables or slicers that filling would lose. The admin sees the placeholders
  and the text the server found in the file. The model sees only the
  placeholder names, never the template's text.
- Each use is one row in the usage ledger (`skill`, `slug@vN`), and a file
  made from a template is a `file` row from `template`.
- A file made from a template records the skill and version it came from.
  When it is sent or saved after the kept copy is gone (24 hours), the server
  builds it again from the same template, for a member of the skill's
  organization only. Images and charts are not put back in.
- Admins manage skills with `/api/enterprise/skills/manage` (list, get,
  create, change, save draft, add or remove a template, publish, archive);
  members list theirs with `GET /api/enterprise/skills`. The provider uses
  the staff API or `qm-onprem skill`. Each change is in the activity log.
- Outside services: the SKILLS list goes to the configured AI provider with
  each request while skills are on; a loaded skill's instructions and
  reference text go with the turn that uses it. Template files never leave
  the server.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | Off (switch off by default) | | Server part only; admin screens come in a later desktop build |

## Limits and known issues
- No app screens yet: skills are written through the API or `qm-onprem`.
- A file sent or saved after 24 hours is built again from the template
  without its images and charts. If the skill was deleted in between, it
  comes back without the template (the fields become plain sections).
- A follow-up such as "change the report" uses the template only if the skill
  is chosen again in that turn.
- Scheduled tasks cannot use a skill yet.
- Word templates cannot repeat a table row per item; a whole table goes into
  one placeholder.
- No teams or per-person skills: every member sees every published skill.

## Related
- #122, [Skill proposals](skill-proposals.md) (a skill can also carry an
  approved program), [Prompt library](prompt-library.md), [Files](files.md),
  [Company switches](company-switches.md)
- ADR 0038 (the AI decides what a request means), ADR 0050 (usage ledger)
