# Getting started with the agent

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft
For: users
Applies to: app 1.2.0-rc.2 / server v1.2.0-rc.2 and later

The agent is your company's AI assistant on your PC. It carries your
company's name and logo. In this guide it is called "the agent".

## What you will do

- Install the app on Windows.
- Sign in with your work email.
- Learn the main window and the strip.
- Ask your first question.
- Learn what the agent can and cannot do today.

## Steps

### 1. Install the app (Windows)

Today the app is a Windows test build, version 1.2.0-rc.2 (version 1.2.0-rc.3
is built and comes next). Your admin sends you the
download link. Use only that link.

1. If an older version of the app is on your PC, remove it first: open Windows
   **Settings**, then **Apps**, then **Installed apps**. Find the app (it has
   your company's name), choose **Uninstall**, and wait until it finishes.
2. Open the link from your admin and download the installer.
3. Run the installer. If Windows warns that it protected your PC, check that
   the file came from your admin's link before you go on.
4. When the install ends, the app opens the sign-in screen.
5. To check the version later: open **Settings** in the main window (bottom
   left). The version number is at the bottom of the Settings page. It should
   say 1.2.0-rc.2 or later.

### 2. Sign in

You can only sign in if your admin has invited you.

1. On **Sign in to** (your company), type the email address your invitation
   went to, and press **Continue**.
2. Check your email. You get a 6-digit code. It works for 10 minutes.
3. Type the code and press **Continue**.
4. If the code does not arrive, wait a few minutes, then press **Send a new
   code**. To fix a wrong address, press **Use another email**.
5. A short tour follows. You can skip it. If you are an admin, it also offers
   **Invite your team**; you can press **Skip for now**.

You stay signed in. To sign out, click your picture (top right) and choose
**Sign out**.

Note: "Continue with Microsoft" exists in the app, but it is not set up for
your company yet. Use the emailed code.

### 3. The main window

The main window has a sidebar on the left:

| Part of the sidebar | What it is |
|---|---|
| Home | Greeting, recent chats and a **New chat** button |
| Insights | Your own usage over time |
| Admin (admins only) | Activity, AI models & keys, Data sources, People & invites, Policies |
| Workspace | **Chats**, **Notes**, **Tasks** |
| Personalize | **Styles & Rules**, **Memory** |
| Settings | General, Assistant, Connect, Import Chats, and the app version |
| Help | Short guides, keyboard shortcuts and a form to send a problem |

At the top right are the notification bell (reminders and task updates) and
your picture (your account menu).

### 4. The pill and the strip

The pill is a small button that floats over your screen. It says **Ask**
followed by your company's name.

1. Click the pill. The strip opens: a small chat panel that sits over your
   other apps.
2. Type your question and press **Enter**. **Shift+Enter** starts a new line.
   **Esc** stops an answer.
3. Buttons at the top of the strip: **Hide**, **Settings**, **Chat history**,
   **New note** and **New chat**.
4. To open the strip with a key, set one in **Settings**, **General**,
   **Shortcuts**, **Assistant Strip**. There is none by default.
5. To hide or show the pill, use **Settings**, **Assistant**, **Floating
   pill**.

Voice is off for your company. If you press the old voice key (Right Ctrl), a
note says "Voice is off" and asks you to type in the strip instead.

### 5. Ask your first question

1. In the main window, open **Chats**, or press **New chat** on Home.
2. Type in the box **Ask anything...** and press **Send**.
3. The answer appears as it is written. Under each answer you can copy it, ask
   for a new answer, or continue an answer that was cut off.
4. To ask about something on your screen, use the **+** button (**Add
   context**). Your company decides if screen context is allowed; see
   **Settings**, **Assistant**, **Screen context**.

Good first questions:

- "Summarise this page in three bullets" (with screen context on)
- "Make a one-page Word document about our leave policy from the text below"
- "Search the web for the latest news about ..."

## What the agent can do today

| You can | Guide |
|---|---|
| Chat, and find past chats in **Chats** | [Chat, files and the web](user-chat-files-and-web.md) |
| Attach files and images, and get PDF, Word, Excel, CSV, Markdown and PowerPoint files back | [Chat, files and the web](user-chat-files-and-web.md) |
| Search the web, and read links you paste | [Chat, files and the web](user-chat-files-and-web.md) |
| Work out numbers and draw charts from your data | [Chat, files and the web](user-chat-files-and-web.md) |
| Ask about your company's documents, with the document and page cited (once documents are added) | [Chat, files and the web](user-chat-files-and-web.md) |
| Let it remember facts about you, and edit or forget them | [Memory, notes and tasks](user-memory-notes-tasks.md) |
| Keep notes, set reminders, and run scheduled tasks | [Memory, notes and tasks](user-memory-notes-tasks.md) |
| Import chats from ChatGPT, Claude or Gemini | [Memory, notes and tasks](user-memory-notes-tasks.md) |
| Set your writing style and rules in **Styles & Rules** | In-app Help, "Rules" |

## What it cannot do today

These are off for your company. Your admin can ask for any of them.

| Off | What it means |
|---|---|
| Voice | No dictation, no speaking to it, no read aloud. Dictations, Dictionary and Snippets pages are hidden. |
| Meetings | It does not record or write up meetings. |
| Daily brief | No morning summary. |
| QuickDot | No dot beside selected text. |
| Actions in your apps | It does not click or type in other apps for you. |

Also:

- No company data sources (MCP), Google or Microsoft 365 accounts are
  connected yet. Until they are, it cannot read your mail, calendar, drives or
  company systems.
- It reads public web pages only, unless your company has allowed some internal
  sites.
- Some Help pages still mention plans, prices or features that your company
  does not use. You can ignore those parts.

## If something goes wrong

| Problem | What to do |
|---|---|
| No sign-in code | Check spam. Wait a few minutes, then **Send a new code**. Check you used the invited address. |
| "Invalid code" | Codes last 10 minutes. Ask for a new one. |
| The app cannot connect | You must be on the company network (or VPN). Tell your admin. |
| The pill is gone | **Settings**, **Assistant**, turn on **Floating pill**. |
| Wrong version after install | Uninstall all copies of the app, then install again from the admin's link. |

For anything else, tell your admin. The app keeps its logs on your PC, so your
admin may ask you for them.

## Related features

- [Chat, files and the web](user-chat-files-and-web.md)
- [Memory, notes and tasks](user-memory-notes-tasks.md)
- For admins: [Company settings](admin-company-settings.md)
