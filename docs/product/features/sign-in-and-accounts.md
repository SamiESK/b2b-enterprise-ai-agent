# Sign-in and accounts

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
People sign in to the company app with their work email. The server emails
them a six-digit code, they type it in, and they are in. Each person belongs
to one company and has a role (member or admin).

## Who uses it and when
Every user, the first time they open the app and whenever their session ends.
Admins also invite people and decide who may join.

## How it works (in plain words)
- The user types their work email. The app sends it to the company's server.
- The server checks that the company's licence is active and that the person
  may join (invited, or their email domain is allowed). It then emails a
  code that is valid for 10 minutes.
- The user types the code. The server checks it and starts a session through
  the sign-in service on the server (GoTrue). The first sign-in adds the
  person to the company with the role from their invite.
- Accounts, roles and invites are kept in the server's database.
- Outside services: the sign-in code email is sent through Resend, an email
  service. Microsoft sign-in, when set up, uses the company's own Microsoft
  365 app.
- Sign-in by Microsoft account is in the code. It needs the company's
  Microsoft 365 app details, entered by an admin in the admin console.
- Plan, billing and subscription screens from the original product are
  hidden in company apps.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On (email code) | Before 2026-12-03 | Microsoft sign-in not set up. One user today (the owner). |
| MODHS | On hold | | Cloud delivery on hold. |

## Limits and known issues
- Sign-in codes depend on Resend being reachable from the server. If the
  email does not go out, the user sees "We couldn't send the code".
- Limits on tries: 5 code requests per email and 30 per network address in
  15 minutes.
- If the licence is paused, ended or cannot be confirmed for 7 days, users
  are told to ask their admin or IT team.
- Two-step verification and password screens exist from the original product;
  they are not part of the company sign-in.

## Related
- [Admin console](admin-console.md) (people, invites, Microsoft 365 app)
- [Settings](settings.md)
- #7 (questions for Sami about the workflow)
