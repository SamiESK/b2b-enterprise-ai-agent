# 0005 — Distribution & code signing (Windows, macOS, iOS)

Status: Accepted (Windows/macOS current; iOS forward-looking)

## Context

New apps trip OS trust gates. We need a stance per platform that balances user
friction against cost, for a solo founder with low download volume.

## Decision

**Windows.** Sign with **Azure Trusted Signing** (~$120/yr, already in
`desktop/scripts/sign-windows.js`) on a single, never-rotated identity so SmartScreen
reputation compounds. The "unrecognized app" warning is a REPUTATION signal (distinct
from Defender malware scanning, which we already pass) and fades as real installs
accrue — expect low-thousands of installs over 1–2 months, hardest for the first
version; later versions inherit the identity's reputation.
- **Rejected:** faking reputation via VM/TOR farms — it's fraud against an anti-abuse
  system, doesn't work (datacenter/TOR IPs are low-trust), and risks the cert.
- **Deferred:** an EV certificate (~€379/yr, e.g. Certum "EV Code Signing in the
  Cloud" — cloud signing required for CI). EV's old instant-reputation guarantee is
  largely gone, so it's optional, not a magic fix. Requires a registered business.
- **Rejected for this app:** Microsoft Store (MSIX) — the desktop's global input hook,
  cross-app UI reading, and screen capture are the highest-scrutiny Store category and
  likely fail review.
- **Free mitigation:** a "More info → Run anyway" note on the download page.

**macOS.** Requires the **Apple Developer Program ($99/yr)** for a Developer ID cert +
notarization — there is NO reputation grind and no free path: notarized = clean,
unnotarized = hard Gatekeeper block (worse on Sequoia). The pipeline is already wired
(`afterSign: notarize.js`, hardened runtime, entitlements) and gated — it's a no-op
until the `APPLE_ID`/`APPLE_APP_PASSWORD`/`APPLE_TEAM_ID` (+ signing cert) secrets are
set. Highest-priority spend if we have Mac users.

**iOS.** Same Apple Developer membership; distribution is TestFlight/App Store only.
No sideloading, no reputation system. See `docs/IOS-PLAN.md`.

## Consequences

- Windows works today (signed, warning fades with volume); macOS is $99 away from a
  clean install; iOS inherits the Apple account.
- Test builds use the artifact-only workflow (unsigned `.dmg`, right-click-open) —
  fine for demos, never published to the auto-update feed.
