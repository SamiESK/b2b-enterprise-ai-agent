# ADR 0013 — Remove the Zoom OAuth integration

**Status:** accepted · 2026-09-18

## Context

ADR 0012 replaced the Zoom join-order guess with names observed from the
meeting app's own screen and **demoted** the Zoom OAuth integration rather
than removing it: the integration's only meeting-side job was gone, but
pulling a shipped Marketplace integration on the strength of an unproven
poller would have left `Speaker N` with no fallback, so removal was deferred
"until the poller has held up".

The product owner has now made the call the other way. The remaining scopes
(`meeting:read:list_meetings`, `meeting:read:list_past_participants`,
`meeting:read:past_meeting`, `user:read:user`) were never wanted — nothing
either client offered depended on them — and carrying a Zoom App Marketplace
review (deauthorization webhook, install hand-off, listing, forms, reviewer
account; `docs/MARKETPLACE.md` Part A) for an integration with no job is not
worth the upkeep. The owner is deleting the Zoom Marketplace app, which
invalidates every token it ever issued.

## Decision

**The Zoom OAuth integration is removed, whole.** Server side that is: the
`zoom` provider entry and its Marketplace-only keys (`marketplaceInstall`,
`meUrl`, `revokeUrl`) in `server/integrations/config.js`; the deauthorization
/ event webhook (`server/routes/zoomWebhook.js`, the raw-body mount in
`server/index.js`); the Marketplace install flow (the no-state callback
branch, `POST /complete { install: true }`, `authPages.installPage`, and the
`providerIdentity` / `revokeAtProvider` helpers that existed only for it);
the participant and upcoming-meetings fetchers in `dataFetchers.js`; the
`POST /api/meetings/:id/auto-map-speakers` route; and the three secrets
(`ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_SECRET_TOKEN`) from
`secret_env_names` and `.env.example`. The desktop's `handleMarketplaceInstall`
leg and the mobile provider tile go in the same change.

**Stored rows are cleaned by a migration**, `DELETE FROM user_integrations
WHERE provider = 'zoom'`, idempotent like every other statement in
`migrations.js`. It has to be a migration because `DELETE
/api/integrations/:provider` rejects a provider that is not in `PROVIDERS`,
so once the entry is gone a user could never remove their own encrypted Zoom
tokens. **No revocation calls are made**: the Marketplace app's deletion by
the owner already invalidated the tokens, so revoking would be a request to
an app that no longer exists.

**The general OAuth machinery is untouched.** `exchangeCode`, `consumeState`,
the state→userId ownership binding in `POST /complete`, and
`isAllowedRedirectUri` are exactly as `docs/oauth-verification.md` describes
them; only the Zoom-specific branches around them are gone.

## Consequences

- Speaker names for Zoom meetings now depend **solely** on ADR 0012's
  poller (participant list + active-speaker highlight read from Zoom's
  accessibility tree). There is no fallback for Zoom names: when the poller
  fails open — no helper, no permission, a Zoom update that renames the
  marker class — the labels stay `Speaker N`, exactly as they would have
  with the auto-map that nothing ever called.
- Infrastructure: `terraform apply` is required, and it does two things —
  drops the three env vars from the task definition and **schedules** the
  three Secrets Manager containers for deletion (`recovery_window_in_days`
  is 30 in production, `secrets.tf`). After the window they are gone on
  their own; deleting them earlier is a manual
  `aws secretsmanager delete-secret --force-delete-without-recovery` on each
  of `quickmind/production/ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`,
  `ZOOM_SECRET_TOKEN`. Deploy order does not matter: the new code never
  reads the `ZOOM_*` vars, and the old code read them lazily (only when a
  Zoom connect or webhook arrived), so neither ordering stops a task.
- `docs/MARKETPLACE.md` is Google-only; the Zoom Marketplace track and its
  progress rows are gone rather than marked abandoned.
- `server/__tests__/zoom-integration-removed.test.js` pins the removal as a
  source-shape test, so no piece of it creeps back in unnoticed.

## What stays

- **Zoom meeting detection**: `app_context === 'Zoom'`, the `'zoom'` keyword
  in `server/memory.js`'s meeting-detection list, and the capability text in
  `actionEngine.js` about recording meetings from Zoom/Teams/Meet/Slack.
  Detecting that a Zoom meeting is on screen never used OAuth.
- **ADR 0012's Zoom drivers and markers** (`desktop/lib/speakerPoller.js`,
  the UIA / Accessibility drivers, `docs/runbooks/speaker-markers.md`). They
  read Zoom's window, not Zoom's API.
- `server/meetingSpeakers.js` is unchanged in code; its comments now name
  "an external mapping" (the observed names) where they named the auto-map.
