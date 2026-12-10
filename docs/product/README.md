# Product

Last updated: 2026-12-05 15:20 UTC

Everything about the product as a business: what it does, who it is for, why
we build each part, and how we sell and explain it. Code, infrastructure and
engineering decisions stay where they are (`server/`, `desktop/`, `infra/`,
and the rest of `docs/`: `adr/`, `runbooks/`, `security/`).

## Folders

| Folder | What goes in it | One file per |
|---|---|---|
| `features/` | What the product can do today: one page per feature, in plain words, with its status per client | Feature |
| `briefs/` | Short one- or two-page briefs: a problem, an idea or a client request, before it becomes a PRD | Brief |
| `prd/` | Product requirements: what we will build, for whom, how we know it works | Product or large feature |
| `brd/` | Business requirements: the business need, scope, value and constraints, usually per client or market | Business case |
| `marketing/` | Positioning, pitch decks, one-pagers, website copy, comparisons with other products | Piece of material |
| `user-guides/` | Guides for the people who use the app and for company admins | Guide |

## Suggested features (ideas)

New feature suggestions are tracked as GitHub issues with the label `idea`.
The open issues list holds only scheduled work, so an idea that is not
scheduled is closed and stays findable under its label; it is reopened when
it is scheduled. A scheduled idea gets a brief in `briefs/` and then follows
the usual labels (`in progress`, `in dev`, `testing on GOFSCO`,
`ready for release`, `released`). All ideas:
https://github.com/SamiESK/b2b-enterprise-ai-agent/issues?q=label%3Aidea

The ranked list of ideas, with status and size, is [ideas.md](ideas.md). How an
idea moves is at its top; impact reviews are in [reviews/](reviews/README.md).

## Rules

- File names: lower case with hyphens, starting with the date for dated
  documents, for example `briefs/2026-12-04-data-analysis.md`. Feature pages
  and guides are named after the feature, for example `features/memory.md`.
- Each file starts with its title, a `Last updated:` line in UTC, a
  `Maintained by:` line and a status (draft, agreed, retired).
- Write for a business reader: plain words, short sentences, tables where they
  help. Link to the GitHub issue, pull request or ADR behind a decision
  instead of copying engineering detail.
- Client names may appear here (the repo is public): never put client data,
  server addresses, company ids, keys or personal details in these files.
- When a feature changes, update its page in `features/` in the same pull
  request, or open an issue for it.

## Earlier material elsewhere in `docs/`

These were written for QuickMind before the fork on 2026-12-01. They are
background, not yet reviewed for this product, and stay where they are until
each is reviewed and moved into this folder:

- `docs/BRD.md`: QuickMind business requirements
- `docs/SRS.md`: QuickMind software requirements
- `docs/QUICKMIND-PITCH.md`: QuickMind pitch
- `docs/MARKETPLACE.md`: marketplace listing material
- `docs/COSTS-AND-PLANS.md`: costs and plans
- `docs/IMPORT_CHATS.md`: importing chats from other apps
