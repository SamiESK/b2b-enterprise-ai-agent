# Memory, notes, reminders and tasks

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft
For: users
Applies to: app 1.1.0 / server 2026-12-04 and later

## What you will do

- See, edit and forget what the agent remembers about you.
- Keep notes.
- Set reminders.
- Make scheduled tasks.
- Import old chats from ChatGPT, Claude or Gemini.
- Learn why Snippets are not there.

## Steps

### 1. Memory: what it is

After your chats, the agent saves short facts it learns: who people are, what
you work on, how you like things written. It uses them in later answers. This
happens in the background, a little after the chat.

You can also tell it directly: "Remember that my manager is Priya."

Your memory is yours. Other people in your company cannot see it in the app.

### 2. Open your memory

1. In the sidebar, under **Personalize**, open **Memory**.
2. Choose **Map** (topics drawn as a map) or **List** (cards).
3. Type in **Search memories** to find one.
4. Click a memory to read it, see where it came from, and see related memories.

### 3. Edit a memory

1. Open the memory.
2. Press **Edit** (the pencil).
3. Change the text. Press **Enter** to save, or **Esc** to cancel.
4. A memory cannot be empty. To remove it, use **Forget**.

### 4. Forget a memory

1. Open the memory.
2. Press **Forget** (the bin), or **Forget this memory**.
3. Confirm with **Forget**.

What **Forget** also deletes:

- The memory itself.
- The saved passages from the same chat that the agent uses to look things up.
  After this, the agent will not recall other details from that chat through
  memory.

What it does not delete:

- The chat itself. It stays in **Chats** until you delete it there.
- Files you attached in that chat.
- Other memories made from the same chat. Forget them one by one.

Forget cannot be undone.

Your rules from **Styles & Rules** also show in Memory. Forgetting one of them
deletes that rule.

To delete everything at once, use **Settings**, **General**, **Data &
Privacy**, **Wipe All Data**. It deletes more than its label says: all your
chats, imported chats, memories, notes and reminders, on your PC and on the
server. Your tasks and your rules stay. This cannot be undone.

### 5. Notes

1. Under **Workspace**, open **Notes**.
2. Press **New note** and write. Notes save by themselves.
3. Use the toolbar for headings, bold, lists and more.
4. Press **Auto title** to let the agent name a note.
5. Press **Transforms** to rewrite a note: **Polish**, **More professional**,
   **More concise**, or your own transform.
6. Use **Search notes** to find a note. To delete one, open it and delete it.

You can also work on notes from a chat:

- "Put this in my notes"
- "Add the new prices to my supplier note"
- "What is in my launch notes?"

Each change shows as a card in the chat. Edits and deletes have **Undo**.

In the strip, **New note** opens a quick note.

### 6. Reminders

1. In a chat, ask: "Remind me to call Sam at 4 pm" or "Remind me on Monday at 9
   to send the report".
2. A reminder card appears in the chat. Press **Dismiss** on it to cancel it.
3. At that time you get a notification. Reminders also show under the bell
   (top right).
4. In the bell: **Mark all as read**, **Archive all**.

Times are your PC's local time.

### 7. Scheduled tasks

A task runs a fresh web search on a schedule and tells you what is new. It
runs on the server, so it works even when your PC is off.

1. Under **Workspace**, open **Tasks**.
2. Press **New task**, or pick one from **Start from an idea**.
3. Say what to look for, in a sentence or two. Put every detail in (place,
   dates, budget). Fill in any part in [brackets].
4. Choose when: **Every day**, **Weekdays** or **Every week** (and the day),
   and a time.
5. Press **Create task**. The first update arrives in about a minute.

You can also ask in a chat: "Every weekday at 8, find news about our sector."

Using tasks:

- Each task has its own chat. New items are marked NEW. You can ask follow-up
  questions there.
- You get a notification for each update.
- **Pause** and **Resume** stop and restart it. **Change time** moves it.
- **Run now** gets a fresh update (3 times a day per task).
- **Stop task** ends it for good. Its updates stay in its chat.
- Tabs: **All**, **Running**, **Paused**.

Limits: up to 25 running tasks per person. Updates are kept for 90 days. A
task that fails 3 times in a row pauses itself.

Tasks search the public web with your words. Do not put private or company
secrets in a task.

### 8. Import chats

You can bring old chats from other AI apps, so the agent learns about you.

1. First export your chats from the other app:
   - ChatGPT: **Settings**, **Data controls**, **Export**.
   - Claude: **Settings**, **Privacy**, **Export data**.
   - Gemini: Google Takeout.
2. In the agent, open **Settings**, then **Import Chats**.
3. Choose **ChatGPT**, **Claude**, **Gemini** or **Custom file**, and pick the
   export file (.json or .txt).
4. The chats appear under **Imported conversations**. Click one to carry on
   with it.
5. In the background, the agent reads them and saves memories.
6. To remove one, delete it in the list. **Clear all** removes them all. This
   does not remove memories already made from them; forget those in Memory.

Think before you import: chats from a private account may hold personal
things you do not want in a work tool.

### 9. Snippets (off)

Snippets type a long text when you say a short phrase. They work only with
voice dictation. Voice is off for your company, so the **Snippets** page (and
**Dictionary**) is hidden. Your admin can ask for voice to be turned on.

## If something goes wrong

| Problem | What to do |
|---|---|
| A new fact does not show in Memory | Wait a few minutes and reopen Memory. If it still does not show, tell it directly: "Remember that ...". If nothing new appears for a day, tell your admin. |
| A wrong memory keeps coming back | Forget it, then tell the agent the right fact. |
| "The change could not be saved right now" when editing a memory | Try again in a minute. |
| A task gives nothing useful | Open the task and make the request more exact, or stop it and make a new one. |
| A task paused by itself | It failed 3 times. Open it, check the request, and press **Resume**. |
| Import says "No conversations found in this file" | Check you picked the right export file. Try **Custom file**. |
| A page says "Pro feature" or "Upgrade" | This should not happen in your company's app. Tell your admin. |

## Related features

- [Getting started](user-getting-started.md)
- [Chat, files and the web](user-chat-files-and-web.md)
