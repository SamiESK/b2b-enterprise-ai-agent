# Adding an organization's data source (an MCP server)

How a company's admin connects one of the organization's own systems, so that
everyone's assistant can look things up in it (ADR 0040). Written for Compass,
the first one (MODHS); any MCP server that signs in with OAuth works the same.

## Before

- The API is deployed with ADR 0040 (`/health` shows the commit), and the
  company's app is a build from after it: Settings › Organization shows
  **Data sources**, and Settings › Connect is there.
- `INTEGRATION_ENCRYPTION_KEY` is set on the server (it is for Google already).
  Without it, adding a source says "This server cannot store sign-ins right now".
- The server's own sign-in must accept a loopback redirect:
  `http://127.0.0.1:43110/oauth-callback` (and `http://localhost:43110/oauth-callback`).
  Compass does ("localhost/127.0.0.1").

## Check the server first (optional, five minutes)

From any Mac or PC that can reach it, in a clone of the repo with
`npm install` run at the root:

```
node server/scripts/mcp-live-check.js https://compass.ewpdc.com/api/mcp --refresh
```

It runs the same code the API runs. The browser opens Compass's own sign-in:
sign in there with a Compass account. The password goes to Compass's page,
never to the script, and is never written anywhere (not in this repo, a note
or a ticket). It then lists the tools, calls `describe` and renews the token
once. Every line should say PASS. `--call 'count {"status":"open"}'` runs any
tool; `--port` if 43110 is taken (a sign-in open in the app).

## Add it (an admin, in the company's app)

1. Settings › **Organization** › **Data sources** › **+ Add a data source**.
2. **Name**: Compass. **Server address**: `https://compass.ewpdc.com/api/mcp`.
   **What it holds**: one line the assistant reads to know when to look there,
   for example "MODHS facilities: names, cities, status and contacts".
3. **Who signs in**:
   - **Everyone uses my sign-in** (the default): you sign in once, and
     everyone in the organization can ask about it right away. Their lookups
     use your access, and only an admin can renew it. With the one Compass
     test account, this is the one to use.
   - **Each person signs in with their own account**: lookups run as each
     person, and Compass applies its own permissions to them. Each person
     connects it once (step 5).
4. **Add and sign in**. The browser opens Compass's sign-in; sign in. The page
   says Connected in the company's name, and the row shows **Connected** and
   **4 of 4 tools on** (`describe`, `find`, `get`, `count` are read-only, so
   they are on from the start). **Tools** shows each one with its switch.
   Compass's `describe` answer (its data map) is read now, once, and every
   lookup gets it: Compass asks for describe first, and this way no lookup
   has to spend a call on it. **Check for new tools** reads it again.
5. With **Everyone uses my sign-in**, nobody else does anything: Settings ›
   Connect › From MODHS shows Compass as **Ready**. With **Each person signs
   in**: Settings › **Connect** › **From MODHS** › Compass › **Connect**, and
   sign in with their own Compass account.

## Use it

Ask the assistant anything Compass knows: "How many facilities are open in
Compass?", "Who is the contact for <a facility>?". The strip shows
**Looking in Compass** while it asks, and the answer says what it found. Asked
about a source that is not connected for them, it says so instead of guessing.

## When something is wrong

| What you see | What it means |
| --- | --- |
| "Sign-in not finished" | The browser sign-in was closed or timed out (5 minutes). **Finish signing in**. |
| "Needs attention" with "Sign in again: the server no longer accepts this sign-in" | The shared sign-in's renewal was refused (password changed, access removed). **Sign in again**. |
| A person sees **Connect** again | Their own sign-in was refused at renewal. They connect again. |
| "Could not read that server's tools" | Signed in, but listing tools failed. **Check for new tools**, then look at the server. |
| Adding fails at once | The address is not public https, or the server refused the registration (its redirect rules). Run the live check above. |

Server log lines: `[company-mcp] server <id> signed in (member|shared) by <user>`,
`[company-mcp] listing tools of <id> failed: …`, and `[steps] compass__count failed: …`
for one lookup that did not answer.

## Removing it

**Remove** forgets the source and every sign-in to it, for everyone. A person
can **Disconnect** their own account in Connect at any time.
