# OAuth security verification — closing the account-attachment HIGH

The app-bound OAuth flow (server + desktop + mobile) is in code. To close the
finding **in production**, two things have to happen outside the codebase:

1. Register the app-bound redirect URIs in Google Cloud Console.
2. Verify one real connect + the attack-rejection invariant.

This doc is the checklist. The security invariant (an attacker cannot save a
victim's tokens under their own account) is provable **without a full Google
handshake** — see `scripts/verify-oauth.sh`.

---

## Background: why the client type matters

The server holds a `GOOGLE_CLIENT_SECRET`, so its Google OAuth client is a
**Web application** client. Google restricts redirect URIs by client type:

| Redirect the app sends | Accepted by a **Web** client? | Used by |
|---|---|---|
| `https://api.tryquickmind.com/api/integrations/callback/google` | retired (2026-10-05): the server no longer exchanges a code that lands here, because nothing ties it to a signed-in user. Safe to remove from the Console | — |
| `http://127.0.0.1:43110/oauth-callback` | ✅ yes (loopback is allowed) | **desktop** |
| `http://localhost:43110/oauth-callback` | ✅ yes | desktop (fallback) |
| `https://api.tryquickmind.com/oauth/callback` (App Link) | ✅ yes (https redirect on the Web client) | **mobile** |
| `quickmind://oauth-callback` (custom scheme) | ❌ **no** — Web clients reject custom schemes | fallback deep link only |

**Consequence:** desktop closes cleanly on the existing Web client. Mobile now
uses the **https App Link** redirect (Part 3), which a Web client accepts; the OS
routes it into the app. The custom scheme survives only as the server fallback
page's best-effort deep link.

---

## Part 1 — Google Cloud Console (desktop, do this first)

1. Go to **console.cloud.google.com → APIs & Services → Credentials**.
2. Open the **OAuth 2.0 Client ID** whose id/secret are your `GOOGLE_CLIENT_ID` /
   `GOOGLE_CLIENT_SECRET` (client type will read **Web application**).
3. Under **Authorized redirect URIs**, add (keep the existing production one):
   - `http://127.0.0.1:43110/oauth-callback`
   - `http://localhost:43110/oauth-callback`
4. **Save.** Changes can take a few minutes to propagate.
5. On the **OAuth consent screen**, confirm the requested scopes are listed:
   `calendar.readonly`, `calendar.events`, `gmail.send`, `drive.file`, plus
   `openid profile email`. The restricted `gmail.readonly` and `drive.readonly`
   are switched off (`server/integrations/googleScopes.js`,
   `docs/google-verification.md` Part 0) and must NOT be listed. The rest are
   sensitive — if the app is in "Testing", add yourself as a **Test user**;
   going to production needs Google verification.

That's all desktop needs. Mobile is Part 3.

---

## Part 2 — Verify (desktop)

### 2a. Automated security-invariant check (no Google handshake needed)

The whole point of the fix is: **the token exchange only happens for the user
who initiated the flow.** That gate runs *before* any code exchange, so it's
testable with a dummy code and two accounts.

```bash
# Two Supabase access tokens for TWO different QuickMind accounts.
# (DevTools → Network on a signed-in client → copy the `Authorization: Bearer …`)
API_BASE_URL=https://api.tryquickmind.com \
TOKEN_A=<account A bearer> \
TOKEN_B=<account B bearer> \
bash scripts/verify-oauth.sh
```

It asserts:
- `/auth-url` with a bad `redirect_uri` → **400** (allowlist works)
- `/auth-url` with the loopback redirect → **200 + state**
- `/complete` with A's state but authenticated as **B** → **403** (the fix — attacker rejected)
- `/complete` with A's state authenticated as **A** + dummy code → **502** (owner passes the gate, then the fake code fails exchange — proves the gate lets the real owner through)

If the 403 line passes, **the account-attachment vulnerability is closed** at
the protocol level.

### 2b. Full happy-path (real Google, manual)

1. **Restart the desktop app** — the OAuth change is main-process; a renderer
   reload won't pick it up.
2. Settings → Integrations → **Connect Google** → complete consent in the
   browser → the tab should show **"Connected ✓"** and the app card flips to
   **Disconnect** with a "Connected" toast.
3. Confirm the token saved under **your** user: ask QuickMind "what's on my
   calendar tomorrow?" — it should answer from real calendar data.
4. **Loopback-taken fallback:** occupy port 43110 (e.g. `nc -l 43110`), retry
   Connect → it should fall back to `quickmind://oauth-callback` and still
   complete (macOS `open-url`, Windows second-instance argv). *(This leg needs
   the custom scheme registered — see Part 3; if you only registered the
   loopback, the fallback path will fail until then. Loopback is the primary.)*

---

## Part 3 — Mobile: HTTPS App Links / Universal Links (Option B, chosen)

Mobile sends `quickmind://oauth-callback`, which a **Web** client rejects. We
keep the confidential Web-client exchange and instead route an **https** redirect
into the app. The redirect is:

```
https://<API_BASE_URL host>/oauth/callback
```

i.e. the server's **own** host (`api.tryquickmind.com` in production) — the same
Express server hosts the association files, so no separate domain is needed. The
mobile client derives the identical URL from its `EXPO_PUBLIC_API_BASE_URL`, so
the auth request and the token exchange byte-match.

The code is done. What remains is Console + env + a rebuild:

### 3a. Google Cloud Console — add the https redirect

On the **same Web** OAuth 2.0 Client ID (the one holding `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET`), under **Authorized redirect URIs**, add:

- `https://api.tryquickmind.com/oauth/callback`

(Keep the two loopback entries. The old web callback is retired and can go.) **Save** — changes
take a few minutes to propagate. No new client, no PKCE, no secret change.

### 3b. Server env — fill the association files

The server auto-serves the association files (see 3c); these env vars populate
them. Set on the server — they are non-secret, so they go in `plain_env` in
`infra/terraform/environments/production.tfvars` and land in the ECS task
environment on the next apply + deploy:

- `ANDROID_PACKAGE` — Android applicationId (default `com.quickmind.app`).
- `ANDROID_CERT_SHA256` — the app-signing cert **SHA-256** fingerprint(s),
  comma-separated. Get it from `eas credentials` (Android → keystore) or the
  **Play Console → App signing** page. Required for Android App Links to
  auto-verify; unset ⇒ the file is still valid JSON but won't verify (the server
  logs a warning).
- `IOS_TEAM_ID` — your **Apple Developer Team ID** (e.g. `ABCDE12345`). Required
  for iOS Universal Links; unset ⇒ minimal valid doc + warning.
- `IOS_BUNDLE_ID` — iOS bundle identifier (default `com.quickmind.ios`).

### 3c. Server auto-serves the association files (verify with curl)

The server exposes these **public, unauthenticated** routes — no manual hosting:

```bash
# Android App Links — must return the package_name and your fingerprint(s),
# Content-Type application/json:
curl -sS -i https://api.tryquickmind.com/.well-known/assetlinks.json
#   → 200, content-type: application/json
#   → [{"relation":["delegate_permission/common.handle_all_urls"],
#       "target":{"namespace":"android_app","package_name":"com.quickmind.app",
#                 "sha256_cert_fingerprints":["<YOUR:SHA:256>"]}}]

# iOS Universal Links — must return your appID (TEAM.BUNDLE), Content-Type
# application/json, and NO file extension on the path:
curl -sS -i https://api.tryquickmind.com/.well-known/apple-app-site-association
#   → 200, content-type: application/json
#   → {"applinks":{"apps":[],"details":[
#        {"appIDs":["ABCDE12345.com.quickmind.ios"],
#         "components":[{"/":"/oauth/callback*"}]}]}}

# Fallback page (browser / app-not-installed) — HTML, best-effort deep link only:
curl -sS -i "https://api.tryquickmind.com/oauth/callback?code=x&state=y"
#   → 200, content-type: text/html; "Return to QuickMind to finish connecting"
```

Check the JSON shape and content-types match above. If `sha256_cert_fingerprints`
is `[]` or `appIDs` is `[]`, the corresponding env var is unset — set it (3b).

### 3d. Rebuild the mobile app (App Links need a real build)

App Links / Universal Links do **not** route in **Expo Go** — they require a
dev-client or standalone build, and the config lives in `app.json`
(`ios.associatedDomains` + `android.intentFilters`, both pointed at
`api.tryquickmind.com`), so a **rebuild is required** after this change:

```bash
cd mobile
eas build --profile development --platform ios      # or android / production
```

Then test a real connect: Settings → Connected apps → **Connect Google** →
complete consent → the OS should route `https://api.tryquickmind.com/oauth/callback`
straight into QuickMind, which finalizes over its authenticated session and shows
a **Connected** toast. In Expo Go the flow falls back to the legacy shared web
callback automatically. If verification hasn't propagated yet, the server
fallback page's `quickmind://oauth-callback` deep link still completes the connect
on a build where the custom scheme is registered.

### 3e. Re-run the security-invariant check for a mobile token

The `scripts/verify-oauth.sh` **403** check (2a) still applies — run it with a
**mobile** account's bearer token to prove the ownership binding holds on the
app-link path:

```bash
API_BASE_URL=https://api.tryquickmind.com \
TOKEN_A=<mobile account A bearer> \
TOKEN_B=<account B bearer> \
bash scripts/verify-oauth.sh
```

The 403 line passing ⇒ the account-attachment vulnerability is closed for mobile.

---

## Status after this checklist

- Desktop + server: **closed** once Part 1 + the 403 check (2a) pass.
- Mobile: **closed** once Part 3 (3a Console redirect + 3b env + 3d rebuild) is
  done and the 403 check (3e) passes for a mobile token.
