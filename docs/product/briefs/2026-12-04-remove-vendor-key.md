# Remove the vendor key from company servers

Last updated: 2026-12-04 09:30 UTC
Owner: EWP
Status: agreed (not done yet)

## The problem or request

The GOFSCO server still holds the vendor's OpenRouter key. The server uses it
without warning whenever a company member's company has no AI key of its
own. If GOFSCO's Anthropic key were ever removed, chat and memory text would
go to OpenRouter and on to another model provider, under the vendor's
account. Nobody would be told.

This breaks two principles: company data goes only to the company's own
provider, and the product fails closed.

## Who asked, and who it helps

- Decided by the owner on 2026-12-04, from the session memory review.
- Helps GOFSCO: no path for its data to a vendor account.
- Helps us: no vendor costs from a client's use.

## Proposed answer

| Step | What |
|---|---|
| 1. Check | Confirm nothing on an on-prem server still needs the vendor key. Every company call already uses the company key. Today the server refuses to start without this key (start-up check in `server/index.js`), so that check must change first: required only where a server serves people with no company |
| 2. Fail closed | Company members never use the vendor key. With no company key, a request gets a clear message ("Your company has not set an AI key. Ask your admin.") |
| 3. Remove | Take the key out of the GOFSCO server's settings |
| 4. Test | A test company with no key: every AI call is refused with the message; the server log shows no call to OpenRouter |

## What it would take (rough size, who)

- Server change and tests (start-up check, fail closed): small, EWP, reviewed by Sami.
- Settings change on the GOFSCO server: small, EWP.
- No desktop build.

## Decision needed

- None on the direction: agreed on 2026-12-04.
- Order: do it before or with the local memory model.
