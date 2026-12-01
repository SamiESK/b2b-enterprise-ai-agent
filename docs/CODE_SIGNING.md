# Windows Code Signing — Azure Trusted Signing

QuickMind's Windows installer and app are signed with **Azure Trusted Signing**
(Microsoft's cloud code-signing service). This:

- **Kills the SmartScreen "Windows protected your PC / unknown publisher"**
  warning testers hit on install (Microsoft-rooted certs build trust fast).
- **Unlocks the signed native UIA helper** (Option B) so the EDR PowerShell
  alerts stop — a signed helper exe is trusted by endpoint security.

It's cloud-based (~$10/month), works in GitHub Actions CI (no USB token), and
gives strong SmartScreen reputation.

---

## 1. One-time Azure setup (you do this)

> The identity-validation step (1.3) is the long pole — Microsoft can take a
> few business days. **Start it first.**

### 1.1 Subscription
Sign in to the [Azure portal](https://portal.azure.com). If you don't have a
subscription, create a Pay-As-You-Go one (Trusted Signing is ~$9.99/mo).

### 1.2 Create a Trusted Signing account
Portal → search **"Trusted Signing"** → **Create**.
- Resource group: e.g. `quickmind-rg`
- Account name: e.g. `quickmind-signing`  ← this is `TRUSTED_SIGNING_ACCOUNT`
- Region: pick one (e.g. East US). The region sets your **endpoint**:
  `https://<region>.codesigning.azure.net/`
  (East US → `https://eus.codesigning.azure.net/`) ← `TRUSTED_SIGNING_ENDPOINT`

### 1.3 Identity validation  ← THE LONG POLE, do this now
In the Trusted Signing account → **Identity validations** → **New** → choose
**Individual** (QuickMind is a personal solo project — NOT a company product).
- Microsoft verifies your identity (government ID, etc.). Usually faster than
  org validation.
- The cert subject — and the SmartScreen "publisher" name testers see — will be
  your **legal name**: **Sami Eskirjeh**. This must match `win.publisherName`
  in `desktop/package.json` exactly (already set to `Sami Eskirjeh`). If your
  legal name differs, update that field to match.

> Use a **personal** Microsoft account / Azure subscription / billing — not an
> employer's tenant or card — so the cert and the project stay clearly yours.

### 1.4 Certificate profile
After identity validation succeeds: account → **Certificate profiles** → **Create**.
- Type: **Public Trust** (this is what gives SmartScreen trust).
- Name: e.g. `quickmind-profile`  ← this is `TRUSTED_SIGNING_PROFILE`

### 1.5 App registration (so CI can authenticate)
Entra ID → **App registrations** → **New registration** (e.g. `quickmind-ci-signer`).
- Note the **Application (client) ID** ← `AZURE_CLIENT_ID`
- Note the **Directory (tenant) ID** ← `AZURE_TENANT_ID`
- **Certificates & secrets** → **New client secret** → copy the value
  ← `AZURE_CLIENT_SECRET` (you can only see it once)

### 1.6 Grant the app permission to sign
Trusted Signing account → **Access control (IAM)** → **Add role assignment** →
role **"Trusted Signing Certificate Profile Signer"** → assign to the
`quickmind-ci-signer` app registration from 1.5.

---

## 2. Add the GitHub secrets (you do this once approved)

Repo → **Settings → Secrets and variables → Actions → New repository secret**,
add all six:

| Secret | From |
|---|---|
| `AZURE_TENANT_ID` | App registration → Directory (tenant) ID (1.5) |
| `AZURE_CLIENT_ID` | App registration → Application (client) ID (1.5) |
| `AZURE_CLIENT_SECRET` | App registration → client secret value (1.5) |
| `TRUSTED_SIGNING_ENDPOINT` | `https://<region>.codesigning.azure.net/` (1.2) |
| `TRUSTED_SIGNING_ACCOUNT` | Trusted Signing account name (1.2) |
| `TRUSTED_SIGNING_PROFILE` | Certificate profile name (1.4) |

That's it — the next tagged release (or `Run workflow` on **Release**) will
produce a **signed** installer. Until the secrets exist, builds run **unsigned**
exactly as before (nothing breaks).

---

## 3. How the build uses it (already wired)

- `desktop/scripts/sign-windows.js` — custom electron-builder sign hook. Signs
  the app exe, native dlls, and the NSIS installer via `signtool` + the Azure
  Trusted Signing dlib. **No-ops when the env vars are absent** (unsigned).
- `desktop/package.json` → `build.win`: `"sign": "scripts/sign-windows.js"`,
  `"publisherName": "Sami Eskirjeh"`, `"signDlls": true`.
- `.github/workflows/release.yml` (build-win job): maps the six secrets to env,
  installs the Trusted Signing dlib (only when configured), and runs the build.

### Local signed build (optional)
Set the six env vars in your shell, install the dlib, point
`TRUSTED_SIGNING_DLIB` at `Azure.CodeSigning.Dlib.dll`, then `npm run build:win`.

---

## 4. Verify a signed build
Right-click the produced `.exe` → **Properties → Digital Signatures** — you
should see **Sami Eskirjeh**, timestamped. Or:
`signtool verify /pa /v QuickMind-Setup.exe`

SmartScreen reputation builds over the first downloads; with a Public Trust
profile the "unknown publisher" warning should be gone immediately or clear
quickly.

---

## 5. Next: the signed UIA helper (Option B)
Once signing is live, the native UIA helper exe gets signed through the same
pipeline, which is what stops the EDR PowerShell alerts. That's a follow-up
build task — ping me when the cert is approved.

---

## 6. Troubleshooting: `Status: 403 (Forbidden)` with an empty body

Symptom, from the Windows build log:

```
[sign] Azure Trusted Signing → QuickMindUIA.exe
Submitting digest for signing...
Azure.RequestFailedException: Service request failed.
Status: 403 (Forbidden)
Server: Kestrel
Content-Length: 0
```

signtool then reports `SignerSign() failed` and `0x80004005`. **Ignore both** —
they are generic, and every Trusted Signing failure surfaces that way. The
status line above the stack trace is the only part that identifies the cause,
so scroll up to it before doing anything else.

**Authentication is not the problem** when you see this. Reaching Kestrel at all
means the client credentials worked and Entra issued a token; a bad or expired
`AZURE_CLIENT_SECRET` fails earlier with `AADSTS7000215` and never gets here. A
403 is *authorization*, and an empty body means the request was refused by a
policy gate before any handler ran.

Check in this order:

1. **Unaccepted terms of use** — Trusted Signing account → the banner at the top
   of **Identity validation**: *"The Microsoft terms of use for artifact signing
   have been updated."* Until someone accepts them, every sign request 403s.
   Microsoft updates these periodically, so a pipeline that has worked for months
   stops with no change on our side. **This is what happened on 2026-08-25** and
   it cost four days of Windows testers getting no updates.
2. **Identity validation** must be `Completed` (§1.3).
3. **Certificate profile** must be `Active` (§1.4).
4. **RBAC** — the app registration needs *Trusted Signing Certificate Profile
   Signer* **on the Trusted Signing account or the certificate profile** (§1.6).
   Assigned at subscription or resource-group scope it does not apply. In the
   role-assignment picker choose *User, group, or service principal*; the app
   will not appear under *Managed identity*.

### The certificate list is the fastest diagnostic

Certificate profile → the profile → **Versions**. Trusted Signing rotates a
short-lived certificate (ours are 3-day) **once a day, automatically** — 75
certificates across the 78 days from 2026-06-12, one per day at a slowly
drifting time, driven by a Microsoft service principal you can see in the
activity log as `certificateProfiles/write`. It is NOT one per signing request.

So the list is a log of **account health**, not of signing traffic: a gap means
the platform stopped renewing, and renewal resuming means the account came back.
Do not read "no certificate today" as "signing failed today" — the day's
rotation may simply not have run yet. That misreading cost an hour on
2026-08-29.

### Blast radius

`auto-update.yml` builds Windows **and** publishes to Cloudflare R2 in the same
job, under `set -e`. A signing failure therefore means `latest.yml` and the
installer never reach the bucket, and every Windows client keeps seeing the last
successful publish. "Cloudflare has gone quiet" and "signing is broken" are the
same incident — do not chase them separately.

## 7. Troubleshooting: `Status: 200 (OK)` with `"status":"Failed"`

A different failure from §6, and the status line distinguishes them:

```
Submitting digest for signing...
OperationId 67d27783-…: InProgress
Azure.RequestFailedException: Service request failed.
Status: 200 (OK)
Content:
{"operationId":"67d27783-…","status":"Failed","signature":null,
 "signingCertificate":null,"counterSignature":null}
```

signtool again reports `SignerSign() failed` / `0x80004005`; again ignore it.

**This is not an authorization problem.** A 403 (§6) is refused by a policy gate
before any handler runs. Here the request authenticated, was accepted, got an
OperationId, and the *signing operation itself* failed — a later stage, and one
that returns no reason. Do not re-check terms of use and RBAC first; they are
provably fine or the request would never have been assigned an operation.

### Check the gates from the CLI, not the portal

The portal took four days to yield the §6 answer. These take seconds:

```sh
az account show --query '{name:name,state:state}' -o tsv
az trustedsigning show --name quickmind-signing -g quickmind-rg
az trustedsigning certificate-profile list \
  --account-name quickmind-signing -g quickmind-rg
```

Healthy looks like: subscription `Enabled`, account `provisioningState:
Succeeded`, profile `status: Active` / `profileType: PublicTrust`, and at least
one certificate with `status: Active`. `az trustedsigning` is a preview
extension and installs on first use. There is **no** `identity-validation`
subcommand — that gate is portal-only (Trusted Signing account → Identity
validation), which makes it the one thing worth opening a browser for, and only
after the CLI checks come back clean.

### The certificate list dates the outage precisely

Because a certificate is minted per signing request, the list is a log of when
signing worked. On 2026-08-29 it read: unbroken daily certificates 6/12 → 8/24,
**nothing on 8/25–8/27** (the §6 outage), then one on 8/28 23:21 valid to 8/31.
The failing build on 8/29 minted nothing at all — it failed before reaching the
mint step, while a valid unexpired certificate was sitting right there. So "no
usable certificate" was not the cause, and neither was expiry.

### What to do

1. **Re-run the build once.** With every configuration gate verified green, an
   operation-level failure is most likely transient on Microsoft's side. This is
   cheap and rules out the common case before any deeper hunt. On 2026-08-29 it
   did **not** help: two runs 81 minutes apart failed identically (operations
   `67d27783…` at 16:18 and `732b0f15…` at 17:39 GMT). See the cause below.
2. If it fails identically, check **Identity validation** in the portal — the
   only gate the CLI cannot see — and the terms-of-use banner from §6.
3. Note the `OperationId` from the log before retrying. It is the only handle
   Microsoft support can trace, and it is not recoverable afterwards.

### Dead ends — do not spend time here again

The ARM surface has nothing more to give once the profile reads `Active`:

* `identityValidations` is **not an ARM sub-resource**. Every api-version
  returns `ResourceTypeRegistrationNotFound`; it lives on the data plane
  (`https://eus.codesigning.azure.net/`). Portal only, in practice.
* The certificate profile carries **no error or reason field**, even at the
  newest api-version. A failing account and a healthy one return byte-identical
  bodies: `status: Active`, `provisioningState: Succeeded`, and the
  `identityValidationId`. Absence of an error there means nothing.

So when the CLI checks come back clean and a retry fails the same way, the
next step is the portal's Identity validation page and then a support ticket
with both OperationIds — not more API archaeology.


## 8. The 2026-08-29 cause: a service-side hold after billing reactivation

**This one is not ours to fix, and the checks in §6 and §7 will all pass while
it is happening.** Recorded so the next occurrence is recognised in minutes.

### Reproduce it without burning a CI run

The signing dlib hides the response body. Call the data plane directly:

```sh
TOKEN=$(az account get-access-token --scope "https://codesigning.azure.net/.default" \
  --query accessToken -o tsv)
DIGEST=$(python3 -c "import base64,os;print(base64.b64encode(os.urandom(32)).decode())")
curl -s -X POST \
  "https://eus.codesigning.azure.net/codesigningaccounts/quickmind-signing/certificateprofiles/quickmind-profile:sign?api-version=2023-06-15-preview" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"signatureAlgorithm\":\"RS256\",\"digest\":\"$DIGEST\"}"
# then GET the Operation-Location header until status leaves InProgress
```

`api-version=2023-06-15-preview` (2022-06-15-preview returns 400). A ~30 second
check that also proves whether the GitHub app registration is involved: run it
as yourself and if it fails identically, the CI credentials are exonerated.

### What it looks like

202 Accepted, then the operation resolves to `status: Failed`, `signature:
null`, **and `errorResponse: null`** — the service declines to say why. Every
gate reads healthy: subscription Enabled, account Succeeded, profile Active,
daily certificate rotation running normally.

### The cause

A **service-side hold applied when the Azure subscription is disabled for
billing and then reactivated.** Paying the balance restores the control plane —
certificate rotation resumes the same evening — but the data-plane signing
service stays blocked. That split is the signature of this bug: renewals work,
signing does not.

It is a known defect affecting multiple customers, not a misconfiguration:

* [Sign returns Failed (null signature) after subscription disabled/reactivated](https://learn.microsoft.com/en-in/answers/questions/5915363/artifact-signing-sign-operation-returns-failed-(nu)
  — same symptoms exactly; three reporters; support closed one ticket as *out of
  scope for the Basic plan*.
* [Blocked renewal fixed server-side](https://learn.microsoft.com/en-us/answers/questions/5859082/)
  — Microsoft confirmed a one-time manual fix, **8 days** from report to
  resolution.

### How ours cleared: the next daily rotation

**It resolved itself, ~27 hours after payment, with no ticket and no contact
with Microsoft.** The sequence on our account:

| When (UTC) | What |
|---|---|
| 08-25 → 08-27 | Subscription past due. No rotation, signing dead. |
| 08-28 23:31 | Balance paid. Rotation resumes — **control plane back**. |
| 08-29 16:18, 17:39 | Two builds fail. Sign API fails as owner too. |
| 08-29 ~21–23 | Next daily rotation issues a certificate (76th, valid to 09-01). |
| 08-30 02:06 | Sign API returns `Succeeded`, 512-char signature. **Fixed.** |

So the entitlement came back attached to a **freshly rotated certificate**, not
to the payment. Signing stayed dead for the whole life of the certificate that
was current when the account was reactivated, and started working with the next
one. If that generalises, the wait is bounded by the rotation cycle — under 24
hours — not by a support queue.

**So: pay, then wait for one rotation before escalating.** Check with the sign
API above rather than by burning CI runs. Only if signing still fails after a
new certificate has appeared is this the unrecoverable variant the reports
describe, where only the Artifact Signing team can clear it.

### Do not bother with

`identityValidations` is not an ARM sub-resource (404 at every api-version) and
the data plane exposes nothing but the sign endpoint — `identityvalidations`,
`certificateprofiles`, and `certificatechain` all 404 there too. The certificate
profile body carries no error field at any api-version. There is no API that
will tell you the account is on hold.

### While it is blocked

`auto-update.yml` runs signing and the R2 publish in one job under `set -e`, so
nothing ships to testers until this clears (§6, Blast radius). That is correct
behaviour — an unsigned installer would trip SmartScreen and the updater's own
signature check. The right move is to raise it with Microsoft and wait, not to
weaken the pipeline.
