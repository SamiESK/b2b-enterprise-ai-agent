# Sign in with Apple

Why it is built this way: ADR 0027. What is here: turning it on, checking it,
and the one thing that can be replaced (the key).

## Apple's side (once, in the developer account)

developer.apple.com → Account → **Certificates, IDs & Profiles**:

1. **Identifiers → +  → App IDs → App.** Description `QuickMind`, Bundle ID
   (explicit) `com.tryquickmind.app`, capability **Sign in with Apple**.
   (`com.quickmind.app` is taken in Apple's global namespace.)
2. **Identifiers → + → Services IDs.** Description `QuickMind Sign in`,
   identifier `com.tryquickmind.signin`. Open it, tick **Sign in with Apple** →
   **Configure**: primary App ID `com.tryquickmind.app`, domain
   `api.tryquickmind.com`, return URL
   `https://api.tryquickmind.com/auth/v1/callback`. Save.
3. **Keys → +.** Name `QuickMind Sign in with Apple`, tick **Sign in with
   Apple** → Configure → primary App ID `com.tryquickmind.app`. Register, then
   **Download** (only possible once): `AuthKey_<KEYID>.p8`.

## Our side

```sh
bash scripts/upload-apple-signin-key.sh     # takes ~/Downloads/AuthKey_*.p8, then deletes it
```

That stores `/quickmind/production/apple/SIGNIN_KEY` (SecureString) and
`SIGNIN_KEY_ID`. The next deploy mints the client secret and turns Apple on;
the deploy log says

    Sign in with Apple: client secret minted (key ABC123DEFG)

## Is it on?

```sh
curl -s https://api.tryquickmind.com/auth/v1/settings | jq .external.apple    # true
```

Then the Apple button on the desktop sign-in screen should reach Apple's page.

## When it is not

| Seen | Cause |
|---|---|
| The Apple button opens `{"msg":"Unsupported provider: provider is not enabled"}` | GoTrue has no Apple secret. Read the deploy log's "Deploy to the host" step for a `Sign in with Apple` line; the rows below say what each means. No line at all: `apple-secret.sh` never ran (on 2026-10-22 the host ran the `deploy.sh` it had, not the one it had just synced; fixed since) |
| `.external.apple` is `false`, deploy log "no Sign in with Apple key in SSM" | the key is not uploaded (or not in this region/environment) |
| deploy log `!! Sign in with Apple: minting the client secret failed` | the reason follows it. `Cannot find module`: the image lacks what `apple-secret.sh` runs (it ran `server/scripts/`, which `.dockerignore` leaves out, until 2026-10-22). Otherwise the stored key is not a `.p8`, or `SIGNIN_KEY_ID` does not match it; upload again |
| Apple's page says `invalid_client` | the Services ID or the key's App ID does not match ADR 0027's identifiers |
| Apple's page says the redirect URI is invalid | the Services ID's return URL is not exactly `https://api.tryquickmind.com/auth/v1/callback` |

## Renewal

Nothing to do. The client secret lives 150 days and is minted again at every
deploy and on the 1st of each month (`qm-apple-secret.timer`). The key does
not expire; if it is revoked, create a new one (step 3) and upload it again.
