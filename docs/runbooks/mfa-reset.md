# Runbook — two-step verification reset (lost phone AND lost recovery codes)

Two-step verification (ADR 0010) has exactly one exit that is not
self-service, and it is not self-service on purpose: if a password alone
could turn it off, it would be worth nothing. A user who has lost their
authenticator app **and** their recovery codes cannot get back in until a
person vouches for them. This is what that person does.

Both apps print the address on the second-step screen:
**support@tryquickmind.com**, "from the address on your account".

## 1. Verify identity — before anything else

Do this every time, the same way. Write down what you checked in the ticket.

- The request came **from the email address on the account**. Not a reply
  from another address, not "this is my new email". Check the `From` and
  the headers, not just the display name.
- They can answer at least one thing only the owner knows:
  - the approximate date they signed up (`users.created_at`), or
  - the last four digits of the card on file, once Stripe is live, or
  - the name of a recent conversation or note title from their history.
- If anything about it is off — urgency, a new address, a story — say no
  and ask them to reply from the account address. An attacker who already
  holds the victim's inbox could reset the password anyway, so
  email-of-record is the honest floor; below it there is nothing.

## 2. Reset

One call. `ADMIN_API_TOKEN` is in SSM Parameter Store, where the single server
reads it (ADR 0019); the old Secrets Manager copy is scheduled for deletion.
To copy it to the clipboard without printing it:
`aws ssm get-parameter --region us-east-1 --name /quickmind/production/api/ADMIN_API_TOKEN --with-decryption --query Parameter.Value --output text | tr -d '\n' | pbcopy`.

```sh
curl -sS -X POST https://api.tryquickmind.com/api/admin/user/mfa-reset \
  -H "x-admin-token: $ADMIN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"person@example.com"}'
```

Expected:

```json
{"user":{"id":"…","email":"person@example.com"},"factorsFound":1,"unenrolled":1,"failed":[],"recoveryCodesDeleted":8}
```

- `unenrolled` equal to `factorsFound` and `failed` empty → done.
- HTTP 207 with entries in `failed` → GoTrue refused one; re-run, and if it
  persists look at the GoTrue task logs (`/ecs/qm-production-gotrue`).
- 404 → no such user in `users` (typo, or they never completed sign-up).
- 503 → `AUTH_SERVICE_KEY` is not set on the API — the same key account
  deletion uses; the reset is not possible until it is.

Every reset writes one line to the API log at WARN:
`MFA RESET by support: <email> — …`. That is the audit trail; do not
delete it.

## 3. Tell them

Reply from support@: two-step is off for their account, they can sign in
with their password, and they should turn it on again from Profile →
Security straight away (and save the new recovery codes somewhere that
survives losing a phone — a password manager).

## What this does not do

It does not reset the password, change the email, or touch any data. If the
person cannot sign in with their password either, that is the ordinary
"Forgot password" flow (an emailed code), which works independently of
two-step.
