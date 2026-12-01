# ADR 0029 — Changing plan: the server picks the way

Status: accepted (2026-10-22)

## Context

"Downgrade" on a Pro or Max plan, to Free or to Bring Your Own, opened a Stripe
billing page with nothing on it: no plan, no payment method, no invoices, no
cancel button. Two causes, one under the other:

- **Most Pro accounts have no subscription.** The measurement phase put every
  account on Pro with nothing billed (migrations.js, `_plan_backfill_v1`), and
  those rows stayed Pro when billing went live. For them the portal opened on a
  customer Stripe had just created, with nothing to cancel or switch. Some rows
  also point at a test-mode subscription from before the live switch.
- **For subscribers, the portal was opened on its home page,** on the
  dashboard's default configuration. What that offers is a dashboard toggle,
  and Stripe's switch page refuses any price the configuration does not list.

The client decided Checkout or portal from `billing.hasSubscription`, the
users row's copy of the subscription id, which is wrong in both cases above.

## Decision

**Every plan card calls `POST /api/billing/change { plan, now? }`.** The server
asks Stripe for the customer's live subscription (active, trialing, past_due
or unpaid; a customer Stripe no longer knows has none) and picks the way
(`server/planChange.js`, a pure function the tests walk through):

| Behind the plan | To Free | To another paid plan |
|---|---|---|
| A live subscription | Stripe's cancel page: ends at the period's end | Stripe's switch page for that price |
| …already cancelled | "Ends on …", nothing opened | The portal, to renew first |
| …not paid up, or several items | Stripe's cancel page | The portal |
| Nothing billed | Free **at once**, once the user agrees (`now: true`; 409 `confirm_now` asks) | A new Checkout |

- **Nothing here gives a plan away.** The one change made without Stripe is
  down to Free, for a plan nothing is billed for. Every paid plan still arrives
  through the webhook, after payment.
- **Fails closed.** If Stripe cannot be read, nothing changes (502). Moving to
  Free while a subscription keeps billing is the one outcome worse than an
  error. The Free update is also conditioned on the plan just read
  (`WHERE plan = $2`), so a Checkout finishing in between is not overwritten.
- **Never a second subscription.** Checkout is only for an account with no live
  subscription. A subscriber switches on the one they have.
- **A paid plan with no Stripe price cannot be bought** (400
  `plan_unavailable`). `/api/subscription` lists what can be
  (`billing.purchasable`), and the card reads "Not available yet".

**The portal configuration is code** (`server/billingPortal.js`). It is found by
its metadata mark (`quickmind: plans`) and brought up to date once per process,
or created the first time. It offers:

- cancel at the end of the period, with a reason asked;
- switch between Bring Your Own, Pro and Max, invoiced at once with proration
  (`always_invoice`). An upgrade is paid before it applies, and Stripe's page
  handles a declined card and 3D Secure. A downgrade applies at once and leaves
  a credit on the next bill;
- **no `schedule_at_period_end`.** A subscription with a scheduled change can
  be neither switched nor cancelled in the portal again;
- card, invoices and billing details. `/portal` ("Manage billing") uses the
  same configuration, falling back to Stripe's default if ours can't be had.

**The end date is mirrored.** `users.subscription_cancel_at` is set by the
webhook from `cancel_at_period_end` (classic billing) or `cancel_at` (flexible
billing), and cleared on renewal and on deletion. Subscription then reads
"Ends Nov 22 · then Free", offers "Keep Pro" (the portal's Renew), and the Free
card reads "From Nov 22".

## Consequences

- Desktop builds from before this still call `/checkout` and `/portal`
  themselves. Subscribers on them now get a portal that can cancel and switch.
  Accounts with nothing billed still get the empty one until they update.
- The phone has no billing screen, so there is nothing to change there. A future
  one calls `/change` and must ask before sending `now: true`.
- An account pinned by `PLAN_OVERRIDES` is pinned again at the next boot, as
  with any other plan change.
- Bring Your Own needs `STRIPE_PRICE_BYO` (an SSM parameter on the host) before
  anyone can switch to it.
- Fixed in passing: the webhook's update by customer id (a subscription with no
  `userId` in its metadata) passed a parameter its query did not name, and
  Postgres refused every one.

## Addendum (2026-10-29): a declined renewal, and what the Billing page says

Asked "will this behave properly for a real customer?", three things did not.

**A declined card cost the plan at once.** The webhook gave the paid plan only
to `active` and `trialing`, so the first failed renewal moved the account to
Free while Stripe went on retrying the card (Smart Retries, up to two weeks):
declined on the 1st, Free on the 1st, charged on the 3rd for a month already
lost. Now `past_due` keeps the paid plan for `BILLING.pastDueGraceDays` (14,
env `PAST_DUE_GRACE_DAYS`) from the FIRST failure, then Free
(`server/billingState.js`). The window's start is `users.payment_failed_at`,
written by the webhook and kept while the subscription stays past due, so a
later retry's event does not restart it; any other status clears it. Stripe
usually ends the window first, by cancelling (deleted, Free) or marking the
subscription unpaid (Free); if the dashboard leaves it past due, an hourly
sweep (`jobs.js` `endExpiredGrace`, under a Redis lock) moves it to Free. Paying,
in the window or after it, brings the plan back with the next webhook.
`/api/subscription` says `paymentFailed` and `graceEndsAt`.

**The Billing page knew one state.** It said "Auto-renews monthly" of a plan
nothing is billed for, showed Stripe's raw `past_due`, took the price from the
plan table (a coupon makes the charge differ) and the email from the account
(the portal can change where receipts go). It is now drawn by
`desktop/src/overlay/billing-view.js` for each state (not billed, active,
trial, cancelled, declined in the window, Free after it), first from
`/api/subscription`, then from `GET /api/billing/details`: Stripe's own price,
next charge (the preview invoice, or the declined invoice's retry), card and
receipt email, asked only when there is a subscription.

**One step after a declined card.** "Update card", on the Billing page, the
Subscription banner and the account menu, opens the portal on its card form
(`POST /portal {flow:'card'}`, the `payment_method_update` flow). Whether
Stripe charges the open invoice the moment the card changes is Stripe's
behaviour and was not checked here (its docs were out of reach), so the page
promises only that the plan carries on once the payment goes through.
