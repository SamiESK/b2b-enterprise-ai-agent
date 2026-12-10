# Company settings for admins

Last updated: 2026-12-10 05:45 UTC
Maintained by: EWP
Status: draft
For: admins
Applies to: app 1.2.0-rc.2 / server v1.2.0-rc.3 and later

This guide is for company admins who manage the agent inside the app. Server
work (updates, switching features on and off, logs) is for the server operator:
see [Running the on-prem server](operator-server.md).

## What you will do

- Invite people and manage roles.
- Manage the company's AI keys, models and budget.
- Add company data sources (MCP) and choose who signs in.
- Set company policies.
- Read the activity reports.
- Use the admin web page in a browser.

## Steps

The admin pages are in the main window sidebar under **Admin**. Only admins
see them. You can also reach **Manage people** from your picture (top right).

### 1. People and invites

1. Open **Admin**, **People & invites**.
2. Under **Invite people**, type one or more work emails, separated by commas.
3. Choose the role: **Member** or **Admin**.
4. Press **Send invitations**. Each person gets an email, then signs in with
   that address and a 6-digit code.
5. Under **People**, for each person or invitation you can:
   - change the role (Member or Admin),
   - **Remove** a person (confirm with **Remove this person?**),
   - **Send again** an invitation,
   - **Cancel invitation**.
6. If shown, the email-domain switch lets anyone with your company's email
   domain join without an invitation. Leave it off unless you want that.

Admins can see every admin page. Members cannot. Give the Admin role to as few
people as you can.

When someone leaves, remove them here. Their own chats and memories stay on
the server until they are deleted; ask EWP if you need them deleted.

### 2. AI models and keys

1. Open **Admin**, **AI models & keys**.
2. Keys: your company's own Anthropic key is set. For each provider
   (Anthropic, OpenAI, OpenRouter) you can add, **Check and replace**, or
   **Remove** a key. A key is checked with the provider before it is saved, and
   it is never shown again.
3. Models: choose **Automatic** (the agent picks a model for each request from
   your keys), or choose a model for each kind of request:

   | Kind | What it covers |
   |---|---|
   | Commands and chat | Answers, drafts, actions |
   | Note transforms | Polish, More concise and your own |
   | Long documents | Summaries of long files and pages |
   | Web answers | Questions that need the web |

4. Press **Save changes**. Everyone's next request uses it.
5. **Monthly budget**: set a **Monthly limit** and **Email admins at** (50%,
   80%, or **Only at the limit**). Reaching the limit emails admins. It does not
   stop anyone's AI.

Today for your company: chat uses Claude Sonnet 5.5 (Opus 5.5 for long work);
background work (memory notes, summaries, titles) uses Claude Haiku 5.5; web
search uses Anthropic's web search.

Be careful:

- If you remove your last key, requests fall back to "the AI included with
  your license". Your company has decided to remove that fallback. Do not
  remove your Anthropic key.
- The spend shown is an estimate at list prices. Your provider's invoice is
  the real figure. Background work on Claude Haiku 5.5 is shown too low at the
  moment (a fix is planned).

### 3. Data sources (MCP)

A data source is a company system the agent can look things up in, through an
MCP server. None are connected yet.

Before you add one, the server operator must allow the system's address on the
server (internal hosts only work if they are on the server's list).

1. Open **Admin**, **Data sources**.
2. Press **+ Add a data source**.
3. Fill in:
   - **Name** (for example, the system's name),
   - **Server address (MCP)**: its https address,
   - **What it holds**: one line, for example "Our facilities: names, cities,
     status". The agent uses this to decide when to ask it.
4. Choose **Who signs in**:

   | Choice | What it means | Use it when |
   |---|---|---|
   | **Each person signs in with their own account** | Each person connects it once in **Settings**, **Connect**. Lookups run as that person, and the system sees who asked. | The system has its own access rights per person. This is the safer choice. |
   | **Everyone uses my sign-in** (shared) | You sign in once, and everyone can ask about it at once. Every lookup uses your access. | Only for data that everyone in the company may see. |

5. Press **Add and sign in**, and finish the sign-in in your browser.
6. Tools: the source lists its tools. Each has a switch **Let the assistant
   use ...**. Turn on only tools that read. Tools the server marks read-only
   start on.
7. Later you can **Check for new tools**, **Sign in again**, **Disconnect**,
   or **Remove** the source.

Know this:

- Every member sees the same tools. You cannot yet show a tool to some people
  or roles only. With "each person" sign-in, the system's own access rights
  still limit what each person gets back.
- If a source shows **Needs attention** or **Sign-in not finished**, sign in
  again.

**Microsoft 365** (Outlook, calendar, OneDrive and Microsoft sign-in) is on the
same page. It is not set up for your company. To set it up, your IT registers
an app in Microsoft Entra; press **Copy steps for IT**, then paste the
**Application (client) ID**, **Directory (tenant) ID** and **Client secret
value**, and press **Check and save**. After that, each person connects their
own account in **Settings**, **Connect**.

### 4. Policies

1. Open **Admin**, **Policies**.
2. For **Screen context** (the agent reads the window in front when asked) and
   **Open apps and tabs in the + menu**, pick one:
   - **On for everyone** (locked on),
   - **On, can turn off** (each person decides),
   - **Off, can turn on** (each person decides),
   - **Off for everyone** (locked off).
3. A change reaches everyone's app within a few minutes.
4. **Features** shows **Voice** and **Daily brief**. They are read-only here
   ("Set by your provider"). Both are off for your company. To change one, ask
   EWP; the server operator switches it.

Other company switches are set on the server and are not shown here: data
analysis, the prompt library and the company library. All three are on for
your company. Four newer switches (long tasks, canvas, web files and tool
chaining) are on for your company since 2026-12-09. Voice and the daily brief
are off. The **Server health and features** section of the admin web
page (step 6) lists every switch.

Always off in the company app: Meetings, QuickDot and actions in other apps.

### 5. Activity

1. Open **Admin**, **Activity**.
2. Pick a range: **Today**, **7 days**, **This month** or **90 days**.
3. Tabs:
   - **Overview**: active people, requests, errors, response time and spend.
     Charts can show as a table.
   - **By person**: search and filter people; open one for detail.
   - **Request log**: each request with time, person, feature, model and
     result. It never shows what people asked or what the agent answered.
     **Copy** the request ID if EWP needs to look into one.
   - **Admin changes**: who changed which setting, and when.
4. Press **Export CSV** to download the current view.

### 6. Admin web page

The server also has a view-only admin page you open in a browser on the
company network, without the app.

1. Open `https://<server>/admin` (your IT gives you the address). Your
   browser must trust the server's certificate first; if it shows a
   certificate warning, stop and tell IT. Do not click through it.
2. Type your work email if asked, then the 6-digit code from the email.
3. Pick a section: **People and seats**, **Usage and activity**, **Data
   sources and policies** or **Server health and features**. Each section is
   turned on by the server operator; all four are on for your company.
4. The page only shows; it never changes anything. Keys, tokens and data
   source addresses are never shown. Press **Sign out** when you are done.

## If something goes wrong

| Problem | What to do |
|---|---|
| An invited person gets no email | Press **Send again**. Ask them to check spam. Check the address. |
| A key fails **Check** | Check the key in the provider's console; it may be expired or out of credit. |
| A data source cannot be added | Check the https address. Ask the server operator if the host is on the server's allowed list. |
| A data source shows **Needs attention** | Press **Sign in again**. |
| People report "Pro feature" or "Upgrade" pages | This should not happen in the company app. Tell EWP. |
| Something else | Note the time and the request ID from **Request log**, and raise it with EWP. App logs stay on each PC, so EWP may ask the person for them. |

## Related features

- [Getting started](user-getting-started.md)
- [Running the on-prem server](operator-server.md)
