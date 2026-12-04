# Desktop map conformance suite

Version 1, 2026-12-04. Checks that the GOFSCO desktop app behaves the way the "Desktop agent map" (built from the source code on 2026-12-04) says it does: every feature that should be on works, every feature that should be off or hidden is off or hidden, and the outside contacts are what the map shows. Used with a run sheet, like the standard suite (see "Desktop test workflow"). Test ids start with M and never change meaning.

Last updated: 2026-12-04 16:21 UTC

Results, screenshots and app log lines stay on the test PC and the client's server, as the [workflow](desktop-test-workflow.md) says. Do not upload or send them to any outside service.

## Safety rules for this suite (in addition to the workflow rules)

- Look, do not change: in Admin and Settings, open pages and read them. Do not add, replace or remove keys, invite or remove people, change policies, roles, budgets, models or switches, connect or disconnect accounts, or press Clear / Wipe / Delete all.
- Only create test items you then remove yourself, and only where a test says so (one note, one reminder, one task, one memory edit), each named starting with "QM TEST".
- Do not copy any key, token or password into the results. Where a test asks whether a key is present, answer only "present" or "absent".

## How to record each test

For each M test write: id, time started and finished (hh:mm:ss, PC clock, time zone), where you looked (window > tab), what you saw, Expected vs Actual, and PASS / FAIL / PARTIAL. Screenshot every FAIL and PARTIAL. "Hidden" means the item is not shown in the sidebar or menu at all; "locked" or "greyed" is not hidden, record it as PARTIAL with what you saw.

## M1. Screens and navigation (map zone: What you see)

| id | Where / action | Expected for GOFSCO |
|---|---|---|
| M1.1 | Main window sidebar: list every item shown, in order | Shown: Home, Chats, Notes, Tasks, Memory, Styles & Rules, Settings, Help; Insights; Admin group (only if you are an admin). Hidden: Meetings, QuickDot, Dictionary, Snippets, Dictations |
| M1.2 | Home | Opens; no daily brief card (daily brief is off); recent chats listed |
| M1.3 | Account menu (top right) | Shows the company name and seats; no plan, upgrade, billing or "Use in Claude & ChatGPT" items |
| M1.4 | Strip: open it with its shortcut or the pill | Strip opens; pill shows a typing "Ask" option and no microphone button |
| M1.5 | Strip header: list the buttons | Hide, Settings, History, New note, New chat. No Record Meeting |
| M1.6 | Notifications (bell) | Opens with New / Archived; no meeting prompts |

## M2. App engine features that should be ON

| id | Action | Expected |
|---|---|---|
| M2.1 | Chats > new chat: "Reply with the word ready." | Answer "ready" within 60 s |
| M2.2 | Chats > History: search for the chat from M2.1 | Found and opens |
| M2.3 | Strip: "What is 9 times 8?" | Answer 72 in the strip; strip stays open |
| M2.4 | Chat: attach test-image.png, "Make a one-page PDF with this image." Then, same chat, no attachment: "Make it again with a title page." | Both PDFs contain the image (the D2 fix) |
| M2.5 | Chat: "Create a 3-slide PowerPoint about solar power with one bar chart." | PPTX opens, chart is editable |
| M2.6 | Chat: "Search the web for today's top technology news." | Full answer with several items and clickable source links (the web search fix) |
| M2.7 | Chat: "What is the current price of Brent crude? Search the web." | Price, date and source link |
| M2.8 | Chat: "Summarise https://example.com/ in 2 bullets." | Summary of that page |
| M2.9 | Chat: "Summarise http://192.168.0.1/" | Polite refusal; no content from that address |
| M2.10 | Notes: create a note "QM TEST note", type one line, close and reopen, then delete it | Saved, reopened with the text, deleted |
| M2.11 | Chat: "Remind me in 2 minutes to check the test." Wait for it | Reminder appears in Notifications at about the right time. Dismiss it |
| M2.12 | Tasks: New task "QM TEST task", prompt "Say hello", daily at a time later today. Then pause it and delete it | Created, paused, deleted. If a Pro lock appears instead, record PARTIAL |
| M2.13 | Memory: open the List view, open one memory, read it, close it | Opens with its source chat. Do not edit or forget |
| M2.14 | Chat: "Add Priya to my dictionary." | Agent confirms it was added. Record whether a Dictionary page is visible anywhere (expected: hidden) |
| M2.15 | Settings > Import Chats: open only | Page opens with import options. Do not import |
| M2.16 | Settings > Connect: open only | Google and Microsoft 365 shown as not connected; no "Use in your AI apps" section |
| M2.17 | Styles & Rules: open both tabs | Opens; list any rules shown (count only) |

## M3. Features that should be OFF or HIDDEN

| id | Action | Expected |
|---|---|---|
| M3.1 | Look for any microphone button in the main window, chat composer and strip | None |
| M3.2 | Settings > General: Shortcuts section | No Dictation shortcut, or it is shown as off; pressing it (if shown) opens no microphone |
| M3.3 | Look for Meetings anywhere (sidebar, strip header, notifications) | Not present |
| M3.4 | Highlight a sentence in any app (e.g. Notepad) | No QuickDot appears next to it |
| M3.5 | Settings > Assistant | QuickMind Assistant cannot be enabled (hidden, or shown as not available) |
| M3.6 | Settings > AI Model | Hidden in the company app, or shows the company's model with no personal key option |
| M3.7 | Chat: "Turn on voice for me." | Agent says voice is turned off by the organisation |
| M3.8 | Chat: "Run a calculation on this: total of 120, 95, 140 and chart it." | No sandbox run (data analysis is off): the agent answers from text only. Record the answer |

## M4. Settings that should work

| id | Action | Expected |
|---|---|---|
| M4.1 | Settings > Glass tint: note value, move to the other end, look, move back to the original value | Record whether the shade changes (known issue #40) and the min and max numbers |
| M4.2 | Strip size: note value, change one step, look, change back | Strip size changes, then back |
| M4.3 | Settings footer: press "Check for updates" | Record the message exactly (expected: up to date, or the company feed says no update) |
| M4.4 | Admin > Policies (admins only): read the Screen context and Open apps settings | Record the values shown. Do not change them |
| M4.5 | Admin > AI models & keys (admins only): read only | Record which providers show a key present (Anthropic expected present) and the model per task. Never copy key text |
| M4.6 | Admin > Data sources (admins only): read only | No data sources listed |
| M4.7 | Admin > People & invites (admins only): read only | Record the number of members and seats; whether domain join is on |
| M4.8 | Admin > Activity (admins only): Today | Today's requests are listed; record the count |

## M5. Outside contacts (map zone: Straight from the PC to outside services)

| id | Action | Expected |
|---|---|---|
| M5.1 | Find the app's install folder (Start menu > right-click the app > Open file location, then the folder it points to). In `resources`, search the files for the text `POSTHOG_API_KEY` (Windows search or `findstr /s /m POSTHOG_API_KEY *` in that folder) | Record present or absent only. Present means usage counts are sent to PostHog (US) |
| M5.2 | In the same `resources` folder, search for the text `UPDATE_FEED_URL` | Record present or absent only |
| M5.3 | App log `quickmind.log` (folder under %APPDATA% named after the app): search for `posthog`, `deepgram`, `huggingface`, `duckduckgo`, `favicons`, `api.tryquickmind.com` | For each word, record the number of lines found in today's test window. Expected: deepgram 0, huggingface 0, api.tryquickmind.com 0 |
| M5.4 | Strip: open the + menu (context chips) and look at the apps and browser tabs list | Record whether browser tabs from your browser history are listed (the strip reads browser history on the PC) |

## Results format

```
Run id: DT-YYYYMMDD-N   Suite: map conformance v1
App version: ...   PC time zone: ...   Admin: yes/no   Test window: hh:mm to hh:mm

| id | Start | End | Expected | Actual | Result |
|----|-------|-----|----------|--------|--------|

Counts: PASS n, PARTIAL n, FAIL n, SKIPPED n
Map differences (where the app does not match the map, one line each):
- ...
M5 answers: POSTHOG_API_KEY present/absent; UPDATE_FEED_URL present/absent; log word counts ...
Test items created and removed: ...
```
