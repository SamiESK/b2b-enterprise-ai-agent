# Microsoft 365: each company's own app

Why it is built this way: ADR 0043 and its addendum of 2026-11-08 ("one app
per company"). There is no shared Microsoft app and nothing to set on our
side: no Entra registration of ours, no AWS parameter. Each company's IT
registers an app in its own Microsoft Entra, and one of the company's admins
pastes its three values into the company's app. Microsoft's sign-in and
permission pages then show the company's own app (its name, its logo, its
organization as publisher), and nobody there is asked to approve anything.

What is here: the steps for the company's IT (the app gives the same steps
with the company's name: Admin › Data sources › Microsoft 365 → **Copy steps
for IT**), what the admin does in the app, how to check it end to end, what
each refusal means, and the two things that change later (the secret, a
permission).

## The company's IT (once, about 15 minutes)

It needs an Application Administrator, Cloud Application Administrator or
Global Administrator of the company's Microsoft 365.

1. **Register the app.** [entra.microsoft.com](https://entra.microsoft.com) →
   Identity → Applications → App registrations → **New registration**.
   - **Name:** what people see when they sign in, e.g. "MODHS AI Assistant".
   - **Supported account types:** *Accounts in this organizational directory
     only (Single tenant)*.
   - **Redirect URI:** platform **Web**, `http://localhost:43110/oauth-callback`
     (Microsoft takes plain `http` only for `localhost`; the app listens there
     while someone connects or signs in).
   - **Register.** The Overview page shows the **Application (client) ID** and
     the **Directory (tenant) ID**.
2. **A client secret.** Certificates & secrets → Client secrets → **New
   client secret**, an expiry of up to 24 months, **Add**. Copy the **Value**
   at once (shown once; not the Secret ID).
3. **The permissions, granted for everyone.** API permissions → Add a
   permission → Microsoft Graph → **Delegated permissions**: `openid`,
   `profile`, `email`, `offline_access`, `User.Read` (usually there),
   `Mail.Read`, `Mail.Send`, `Calendars.ReadWrite`, `Files.ReadWrite`,
   `Files.Read.All`, `People.Read`. Then **Grant admin consent for
   <organization>**, so nobody is asked to approve anything. No application
   permissions: each person reaches only their own mail, calendar and files.
   This list is `companyMicrosoftApp.PERMISSIONS`
   (`MICROSOFT_GRAPH_PERMISSIONS` in `server/integrations/config.js` and the
   four OpenID ones): change them together.
4. **Optional.**
   - **Branding & properties:** the logo people see on Microsoft's sign-in page.
   - **Token configuration → Add optional claim → ID → `email` and
     `xms_edov`:** only matters for "Continue with Microsoft" when people's
     sign-in names differ from the addresses they were invited at (below).
   - **Only some people:** Enterprise applications → the app → Properties →
     Assignment required = Yes, then Users and groups.
5. **Give the app its three values:** an admin of the company's app pastes
   them (below). The secret never needs to be emailed.

## The company's admin (in the company's app)

**Admin › Data sources › Microsoft 365.** Until it is set up the card says
*Not set up*, shows the redirect URI and the permissions to copy, and offers
**Copy steps for IT** and **Set up**. Set up takes the Application (client) ID,
the Directory (tenant) ID and the secret's Value; **Check and save** asks
Microsoft first (a client-credentials token for that app in that directory,
which asks nobody anything) and saves only what Microsoft accepted, the secret
encrypted (AES-256-GCM, like an organization's AI key). The card then says
*Ready*, who set it up and when, how many people connected, and the secret's
last four characters.

From then on:

- Everyone connects their own Outlook, calendar and OneDrive in **Settings ›
  Connect → Microsoft 365** (before it is set up, that row says *Not set up*
  and who sets it up).
- The sign-in screen offers **Continue with Microsoft**.
- Every connect, token renewal and Microsoft sign-in for that company runs on
  its app, against its own tenant only: an account of another organization is
  refused even if Microsoft signed its token.

The card's other buttons: **Replace secret** (the secret alone; nobody
connects again), **Check again** (the saved values, after IT fixed
something), **Change app** (a different app or directory: everyone connected
to the old one is signed out of it and connects again, and the form says how
many), **Copy steps for IT**, **Remove** (everyone's Microsoft 365 connection
goes, and so does Continue with Microsoft). Each save, check and removal is a
line in Admin › Activity › Admin changes, without any of the values.

## Is it on?

1. **The card says *Ready*.** If Microsoft refused the values, the form says
   why in words (secret refused or expired, app or directory not found).
2. **The live check**, from a Mac or PC with the company's app closed (it
   listens on the app's port, 43110), with the three values in the
   environment, never on the command line:

   ```sh
   export MICROSOFT_CLIENT_ID=<Application (client) ID>
   export MICROSOFT_TENANT_ID=<Directory (tenant) ID>
   read -rs -p 'Client secret value: ' MICROSOFT_CLIENT_SECRET; echo; export MICROSOFT_CLIENT_SECRET
   node server/scripts/microsoft-live-check.js --check-app        # the three values, as Save checks them
   node server/scripts/microsoft-live-check.js                    # sign in, every read, a renewal
   node server/scripts/microsoft-live-check.js --writes           # also every write, on yourself
   node server/scripts/microsoft-live-check.js --sign-in --show   # the addresses Continue with Microsoft will match
   ```

   Each step prints ✓ or ✗ with its time. It prints no token and no secret,
   no subjects or names unless given `--show`, and nothing it writes names the
   vendor (`Live check …`), so it can run in a customer's tenant with their IT
   and its output can be shared. Without a customer, rehearse with a
   Microsoft 365 Business Basic trial registered by the steps above. The
   first `npm ci` in the repo root is needed once.
3. **A person.** In the company's app, **Settings › Connect → Microsoft 365 →
   Connect**; the row then shows their address. Ask "what's on my calendar
   tomorrow?", "find Dana's latest email", "what does the Q3 budget
   spreadsheet say?", then "reply that Thursday works" (a card; nothing is sent
   until Send).

## Continue with Microsoft

The same app signs people in; IT registers nothing else. It lets someone in
when their Microsoft account is an address that may sign in to the company:
an invitation, a member already, or the company's email domain where its
admins allow it, the same rule as the emailed code (ADR 0043 addendum).

Which address Microsoft vouches for:

- the account's **sign-in name** (its UPN, e.g. `jordan@modhs.org`), always;
- its **email**, only with the `xms_edov` claim (step 4). Without it, a person
  whose sign-in name is not the invited address (invited as `jordan.rivera@…`,
  signs in as `jrivera@…`) is told so and uses the code, or their admin
  invites the sign-in name.

`--sign-in --show` on the live check prints the addresses a person's account
will match.

## When it is not

| Seen | Cause |
|---|---|
| Save: "Microsoft didn't accept that secret for this app" | The Value of another app's secret, or a deleted one: copy the Value (not the Secret ID) of a secret made for this app. |
| Save: "That secret has expired" | Make a new one (step 2) and paste it. |
| Save: "Microsoft has no app with that Application (client) ID in that directory" | One of the two IDs is wrong, or the app was deleted: both are on the app's Overview page. |
| Save: "Microsoft doesn't know that Directory (tenant) ID" | Copy it again from the Overview page (a GUID, not a domain). |
| Card: *Needs attention* | Microsoft refused the saved secret or app since it was set up (an expired secret is the usual one): Replace secret, or Check again after IT fixed it. Nobody can connect or sign in with Microsoft meanwhile. |
| Connect: "your IT needs to grant the app's permissions for everyone" (`AADSTS65001`, `AADSTS90094`) | Step 3's Grant admin consent was not done, or a permission was added after it: grant again. |
| Connect: "your IT needs to add http://localhost:43110/oauth-callback" (`AADSTS50011`) | Step 1's redirect URI is missing, or was added under another platform than Web. |
| Connect: "Your organization's Microsoft 365 app wasn't found" (`AADSTS700016`) | The app was deleted in Entra: IT registers it again, and the admin uses Change app. |
| "Sign in with your work account" (`AADSTS50020`) | A personal account, or another organization's: only the company's own accounts. |
| `AADSTS50105` | Assignment required is on and the person is not assigned (step 4). |
| `AADSTS53003` | The company's Conditional Access blocked it: their IT. |
| Connected, with **Update needed** on the row | A permission was not granted, or the company changed its app: reconnect (after IT grants it, if that was it). |
| "Another app is using the port this needs (43110)" | Another copy of the app, or the live check, is listening there: quit it. |

## Replacing the secret

Before it expires: IT makes a new secret (step 2), and an admin selects
**Replace secret** and pastes its Value. The app checks it with Microsoft and
keeps every connection: they belong to the app, not the secret. Then IT
deletes the old secret. If it lapsed first, the card says *Needs attention*
and the same steps bring everything back (a person whose refresh token went
unused for 90 days connects again).

## Adding a permission later

Add it to `MICROSOFT_GRAPH_PERMISSIONS` in `server/integrations/config.js`
and to the IT steps (`companyMicrosoftApp.itGuide`, this page), and tell each
company's IT to add it and grant admin consent again. Until a person
reconnects, their row shows **Update needed**.
