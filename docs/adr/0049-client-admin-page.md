# ADR 0049: A view-only admin web page for the client's admins

Date: 2026-12-04 · Status: Proposed (not yet reviewed by Sami)

Last updated: 2026-12-04 16:21 UTC

## Context

A client's admins wanted to see their company's state without opening the
desktop app: people and seats, usage and cost, data sources and policies,
and the server's health (issue #72). On an on-prem server this information is
on the client's own network, so a simple page served by the same API is
enough. The admin console in the desktop app stays the place where admins
change things.

The page came in PR #73.

## Decision

**One page, served by the API, at `/admin`.** `server/routes/adminPage.js`
serves the page files from `server/adminPage/` with a strict content security
policy (only the page's own script and style, no frames, no forms posted
elsewhere). Its data comes from read routes under
`/api/enterprise/admin-page/` (`sections`, `people`, `usage`, `sources`,
`server`), built in `server/companyAdminPage.js`.

**View only.** The page has no route that writes. Keys, tokens and data
source addresses are never shown; the server section says only whether an AI
key is present.

**Four sections, each off until the operator turns it on.** The sections
(`people`, `usage`, `sources`, `server`) are company feature rows
(`adminPagePeople`, `adminPageUsage`, `adminPageSources`, `adminPageServer`).
The operator sets them with `qm-onprem admin-page <section> on|off`, which
calls the server's admin API (`PUT /api/admin/companies/:id/admin-page`).
Each read route checks its section and refuses when it is off. While no
section is on, the page says it is not turned on.

**Admins only.** Every read route runs the sign-in check, the licence and
membership gate, and an admin role check.

## Consequences

- Admins can look at their company from a browser on the company network
  without the app.
- The page is part of the API, so it is updated with the server and needs no
  separate service.
- On an on-prem server the browser cannot check the server's self-signed
  certificate, which the desktop app pins. IT must make browsers trust it, or
  use a certificate from the company's own CA, before admins use the page.

## Open points

These are open and must be settled before this ADR is accepted:

- **#91:** as merged in PR #73, the organization list could be read without
  sign-in, and the page signed in through the app's normal sign-in, which
  gives a full admin session. So "view only" was enforced only by the page,
  not by the server. A non-admin who tried the page was added to the company,
  and "Sign out" did not end the session on the server.
- **PR #96** (open) changes this: no organization list (the company is shown
  only when the server has one), and a page-only sign-in. That sign-in gives
  a page token that only the page's read routes accept, never creates a user
  or takes a seat, and is ended on the server at sign out. It also documents
  the certificate step.
- **#91, point 4:** on-prem, `qm-onprem admin-page` uses the server's own
  admin token, which the client's IT holds. So the sections are not
  controlled by the provider on an on-prem server. Whether that is intended,
  or the sections should move into the signed licence, is to be decided.
