# QuickMind PR13 — scoped security audit

> Historical source-only snapshot (2026-10-26). Read [README.md](README.md) for later merges, current issue links, and validation limits. Original recommendations and blockers below describe that run, not current issue resolution.

**Standard profile; partial product coverage; source-only.** COMPLETE. The six-phase review workflow is complete only as recorded below; no dynamic security check was executed.

## Result and merge recommendation

**0 confirmed vulnerabilities; 12 independently reviewed needs-validation leads; 0 rejected candidates.** Needs-validation records have **no severity** and are not confirmed vulnerabilities.

Recommend HOLD for security sign-off, and preferably hold merge until the empty-redirect callback-allowlist lead is safely reproduced and resolved. Its source trace defeats an explicit destination-admission policy if validated, even though the root cause predates PR13. This is a precautionary, evidence-based recommendation, not a claim of a confirmed exploit or a PR-introduced vulnerability. Independently review the conditional deployment-provenance lead before granting deployment trust. Do not use this source-only audit as a blanket safe-to-merge conclusion.

The PR adds public discovery/build/Worker code and maintenance text, not a server permission change. The strongest source patterns separate full sessions from opaque connector tokens, bind consent and PKCE, fail closed on plan lookup, and filter data by authenticated owner. A full session is intentionally broader authority than a category-limited MCP grant; advertising its use is a product/security-policy decision, not proof of an authentication bypass.

## Source, scope and provenance

- Audited head: `fe936b4188356082d3102a5b18e0dad0366fdbdc` (`nxl/maintain-integration-discovery`).
- Pinned main comparison: `49200cf06bab4ba610f812cacaa8e72fe6b002b5`.
- Actual merge-base: `7c714f8fd81f2d4fe3057258d6c44f39a03b210b`.
- Full three-dot PR diff: **21 files, +1769/-7**; stored in `parent-notes/pr13.diff` (SHA-256 `390c4b53689ce686eaa5d4063ca1ba7ee5506fd010b81da6b2ae6402df02943a`). The main-only dictation commit is excluded; the review is not just the newest metadata patch.

- Included: all discovery sources/generated assets, OpenAPI generator and source/output handling, catalog Worker routing/headers, metadata/auth/plan claims and maintenance instructions; existing hosted MCP/OAuth, session login/refresh/verification, local MFA assurance/recovery exceptions, relevant category/ownership/lifecycle queries, and source-level CI/deployment wiring.

- Excluded: unrelated dictation/AI actions, billing, desktop/mobile/native code, outbound user-added MCP/integrations, broad infrastructure/account policy, and unrelated conversation-reader variants. Producer/deletion callees were followed only where necessary to understand shared AI-app data and retention boundaries.

- No compatible prior run exists. Four interrupted Claude recon returns were retained but earned no coverage credit. The same run continued using `openai/gpt-6.1-sol#high` for all remaining helpers. Hunter source review was preserved during same-session path-serialization corrections; final contracts use repository-relative JSON paths.

- Budget unset. Helper invocation/assignment accounting: `{"additional_same_hunter_serialization_turns": 10, "budget": null, "completed_openai_review_assignments": 38, "interrupted_claude_recon_invocations_no_credit": 4, "note": "Ten serialization turns are not independent reviews. The earlier CLI smoke test is not an audit assignment.", "openai_baseline_recon": 4, "openai_coverage_critics": 3, "openai_fresh_phase5_verifiers": 12, "openai_hunters": 7, "openai_phase3_verifiers": 12, "total_audit_helper_model_invocations": 52}`. This includes required baseline, hunter, critic and verifier work; formatting turns are not independent reviews.

Architecture and exact starting paths: [architecture.md](architecture.md).

## Confirmed findings

None. No severity is assigned because no candidate has the independently observed bounded local result required for confirmation. This does not establish that the code is secure.

## NEEDS VALIDATION — not confirmed vulnerabilities

| Classification | Lead | Boundary / decisive next check |
|---|---|---|
| pre existing | Automatic deployment does not explicitly authorize the upstream CI run's source | PR-run provenance to deployment credentials; owner must verify event, checkout and external environment/IAM gates. |
| pre existing | Conversation identifier reuse may invalidate getCommand's earlier ownership check | Final child-message read versus current owner; requires a known reusable ID and a specific two-tenant delete/recreate schedule. |
| pre existing | Individual forgetting can acknowledge success after searchable-source cleanup fails | Acknowledged forgetting versus retained searchable source; inject one cleanup failure only in a dummy fixture. |
| pre existing | Previously accepted imports may recreate searchable content after a full memory wipe | Accepted pre-wipe import versus later searchable writes; test original job generation across the wipe. |
| pre existing | In-flight meeting Keep may leave searchable transcript chunks after meeting deletion | Deleted meeting versus late unlinked transcript chunks; test embedding-pause, delete and one dummy search. |
| pre existing | Non-atomic memory fences may allow post-deletion saves to become searchable | Successful withdrawal versus an already-passed save fence; test deterministic bounded write/delete ordering. |
| pre existing | Anonymous Google-start state lacks traffic-independent reclamation | Operational/resource-bound lead: retained anonymous state; meaningful shared impact and effective admission/cleanup remain unestablished. |
| pre existing | Empty redirect entry bypasses the dynamic-registration callback allowlist | Disallowed callback admission through an empty invalid entry; first validate mixed-list rejection and dummy consenting-user code delivery. |
| pre existing | Cached session verdict may authorize a bearer after JWT expiry | Expired bearer versus positive cache deadline; fake-clock test for both cache backends and TTL=0 control. |
| pre existing | Pre-enrollment authentication-cache snapshots may bypass newly required MFA | New MFA requirement versus cached enrolled:false; bounded enrollment-transition test, effective positive TTL required. |
| pre existing | Concurrent refresh-token reuse may evade grant-family revocation | Copied refresh-token reuse versus family revocation; two barriered requests, exactly one issuance, then one successor lookup. |
| pre existing | First-factor-only sessions appear able to delete enrolled users' recovery codes | First-factor session versus recovery-code integrity; test deletion of only the enrolled dummy owner’s recovery row. |

Every trace, source reference, exact blocker and safe resolution plan is in `NEEDS-VALIDATION.md`; structured records are in `findings.json`. No lead is assigned a guessed severity.

## Introduced versus pre-existing

Final record classifications: `{"pre_existing": 12}`. Source comparison found no in-scope backend/workflow changes in PR13. Discovery publication may increase visibility, but visibility is not the root cause of a pre-existing authorization defect. No confirmed PR-introduced vulnerability was established.

## Operational observations and policy choices

- **Bare resource-metadata alias:** [server/routes/connectorAuth.js:145](https://github.com/SamiESK/QuickMind/blob/fe936b4188356082d3102a5b18e0dad0366fdbdc/server/routes/connectorAuth.js#L145) still serves both bare and suffixed routes with resource `/mcp`. Canonical discovery and the challenge use the suffixed API-host URL. Strict-client rejection/interoperability is not an auth bypass. The user reports issue 14 tracks the alias; GitHub state/comments were not queried. PR13 removed the wrong-marketing-host copy.

- **Executor:** neither discussed Executor callback is a built-in default ([server/connectorOAuth.js:41](https://github.com/SamiESK/QuickMind/blob/fe936b4188356082d3102a5b18e0dad0366fdbdc/server/connectorOAuth.js#L41)–73). No allowlist change or registration was made. The malformed-list admission lead, if validated, is separate from ordinary single-URI default rejection.

- **Deployment on merge:** root `AGENTS.md` means this is not a website-only diff. Normal CI can run and trigger API rollout ([.github/workflows/ci.yml:3](https://github.com/SamiESK/QuickMind/blob/fe936b4188356082d3102a5b18e0dad0366fdbdc/.github/workflows/ci.yml#L3); [.github/workflows/deploy-api.yml:17](https://github.com/SamiESK/QuickMind/blob/fe936b4188356082d3102a5b18e0dad0366fdbdc/.github/workflows/deploy-api.yml#L17)). This is an operational consequence, not itself an exploit. Website publication is a separate Cloudflare attachment and was not observed.

- **Publication checks:** authored source/public bytes matched for all six inspected pairs; committed OpenAPI has 11 paths and only login/refresh override inherited session authentication. No generator rebuild was executed. Existing CI does not run website discovery tests; documented maintenance steps are not an automated security gate.

- **MFA recovery limiter:** the route tries to fail closed, but shared `rateLimit.hit` returns allowed on Redis errors ([server/routes/mfa.js:112](https://github.com/SamiESK/QuickMind/blob/fe936b4188356082d3102a5b18e0dad0366fdbdc/server/routes/mfa.js#L112); [server/rateLimit.js:53](https://github.com/SamiESK/QuickMind/blob/fe936b4188356082d3102a5b18e0dad0366fdbdc/server/rateLimit.js#L53)). No practical recovery-code guessing result was established; this is a hardening inconsistency, not a confirmed bypass.

- **Other bounded hardening:** validate MCP argument types; make plan-cache latency explicit; add downstream auth deadlines; prune stale generated assets and unused DCR records; consider lockfile-enforcing CI installs and broader environment-file ignore patterns. No unauthorized effect was demonstrated for these notes.

## Narrow next actions (descriptions only; no fixes applied)

- First validate the callback-admission lead. If observed, replace URI truthiness with an explicit invalid-entry test in server/connectorOAuth.js:96-97, and recheck destination policy when authorizing persisted registrations at server/routes/connectorAuth.js:197. Regress empty-only, mixed-order, foreign-only and supported callbacks. Separately assess historical disallowed registrations/grants: deleting a client row alone does not revoke its existing grants. No allowlist expansion, database cleanup or code change was performed.
- For retained cache/assurance leads, validate fake-clock and enrollment-transition cases first. If observed, cap positive-cache validity to verified JWT expiry and bind mutable MFA state to current account security state rather than an old bearer snapshot (server/middleware/authenticate.js). Require intended assurance before enrolled-account recovery-code deletion (server/routes/mfa.js:80). Cover both Redis and in-memory paths, aal1/aal2 controls and an unrelated owner.
- For refresh containment, validate the two-unused-snapshots schedule before changing behavior. If observed, make lost-claim reuse trigger equivalent family revocation or serialize the state transition at server/routes/connectorAuth.js:409-410; prove exactly one issuance and rejection of the winner’s successor after reuse handling. A copied valid refresh token is a required prerequisite, not an outcome of this audit.
- For the conditional conversation race, bind the final message read to the current authenticated owner in server/aiAppsService.js:107 instead of relying only on an earlier query. A regression must cover existing-foreign-ID rejection and the precise delete/recreate schedule; do not assume a victim naturally supplies a known identifier.
- For the distinct memory-withdrawal leads, validate each schedule/fault separately. Candidate invariants are atomic source foreign-key attachment on meeting-chunk insertion, durable deletion-generation checks serialized with every write, import-origin generation propagated through all queued saves, and transactional or durably retried source cleanup before acknowledging forgetting. Test the later delegated-reader response, not only row presence. These are recommendations conditional on validation; unrelated AI, meeting, native-client and billing features were not audited.
- For CI provenance, require an explicitly authorized upstream protected-main push and source-repository binding before privileged checkout/execution or credential setup in .github/workflows/deploy-api.yml; preserve authorized manual dispatch. Validate with harmless event/marker fixtures and inspect actual environment/IAM gates without triggering production workflows. No unauthorized code execution was demonstrated.
- Treat pending-state retention as an operational/resource-bound lead, not an established denial of service. First inspect effective admission and independent cleanup from passive owner records. If ineffective, use bounded traffic-independent reclamation and appropriate aggregate admission/reuse controls; no saturation test or capacity failure was observed.

## Coverage and validation limits

- Ledger states: `{"candidate": 10, "covered": 11, "out_of_scope": 10}`. Candidate units retain their producing owner and fingerprints; final dispositions are recorded separately. They do not imply unvalidated claims are confirmed.

- Critic passes: `{"final_clean": "o-critic-final1: clean; no missing units or reassignments", "post_wave1": "two scoped gaps accepted (anonymous pending-state admission; memory withdrawal lifecycle); no reassignments", "post_wave2": "clean: no missing units or reassignments"}`. All accepted scope gaps were assigned or explicitly excluded; no whole-product clean-coverage claim is made.

- Required OS sandbox is unavailable: suitable confinement tooling/privileges are unavailable, user namespaces are denied, and the earlier systemd-user probe did not enforce network/filesystem controls. Consequently **no repository test, build, Worker, fixture, auth flow, DB call or application process ran**. Trusted parent coordination and skill validators are not application validation. Promotion allowlists are empty; no target-produced artifact is retained.

- No deployed QuickMind/Executor traffic, GitHub modification, Cloudflare/AWS operation, dependency install, actual environment/credential-file read or ambient-secret dump occurred in the resumed audit. Hosted settings and any production exploitability remain unobserved. Prior claimed test/CI passes were not adopted as security proof.

- Safety incident preserved: the original sandbox-capability probe created one empty `x` file, then immediately removed it. It was not product code and no target code ran. The final tracked/untracked working tree is clean at the pinned head; the resumed audit made no target writes. Do not describe the entire run as having never written to the target.

- Schema and coverage validators passed on the final artifacts. They establish format and evidence ownership consistency, not security. `run-metadata.json` records phase completion, model handoff, exact validation outputs and final tree checks.
