# ADR 0025 — QuickMind acts on the computer

Status: proposed (2026-10-11). Design mockup: the "QuickMind Presence Cursor"
canvas (https://claude.ai/artifact/2DNTX13ZkBDXDcsqAHgj8F), with a live demo, every
cursor state, the ask-back flow, the capability map, the helper (Buddy) and the
Enable QuickMind Assistant setting.

## Context

People want QuickMind to do the thing, not describe it: "text Mom the grocery
list from my notes", "change every Q3 to Q4 in this doc", "fill this form in".
Most of that lives in apps on the computer with no API QuickMind can reach:
Messages, a Word document on disk, a native app's settings, a web page.

QuickMind already has most of what this needs:

- **Eyes.** Screen context reads any window's text through the accessibility
  layer (UI Automation on Windows, AX on macOS), takes screenshots when there is
  no text, and knows the open browser tabs' URLs and titles
  (`desktop/lib/commandContext.js`, `screenCapture.js`, `browserSession.js`).
- **Part of the hands.** It types into other apps (dictation's paste, Win32
  `SendInput` in `clipboard.js`; System Events on macOS), runs AppleScript
  against other apps, and already manages macOS's per-app "QuickMind wants to
  control …" consent (`automationPermission.js`).
- **The server side of acting.** Confirm-first actions executed by the server
  (`server/integrations/actions.js`; MCP tools, ADR 0011), a tool-calling step
  loop (`server/agent/stepLoop.js`, ADR 0017), and one run card per request
  that shows the steps (ADR 0018).
- **A voice.** Streaming STT for dictation (Deepgram), Aura TTS
  (`server/aiServices.js`), and the pill to show state.

API actions (Google, MCP) stay the right tool wherever an API exists. This ADR
covers everything else.

Agents that look at the screen and click are real, but as the only mechanism
they are slow (seconds per step), brittle (layouts move, clicks miss),
expensive (a screenshot per step) and the riskiest kind of automation (they act
with all of the user's permissions, and text on screen can try to steer them).

## Decision

### One switch: Enable QuickMind Assistant

Everything in this ADR sits behind one setting, **Enable QuickMind
Assistant** (Settings › Assistant). It is **off by default**.

- **Off:** QuickMind answers, but never acts in the user's apps. The computer
  tools are not offered to the model, the hand's overlay window is never
  created, and the desktop refuses any `computer_step` it receives. Both sides
  fail closed: the server offers the tools only when the request says the
  Assistant is on and the plan allows it, and the desktop checks its own
  setting again before every step.
- **Turning it on the first time** shows a sheet that says what it can do,
  what it never does, and which two permissions macOS is about to ask for
  (Accessibility and Screen Recording). Each app's "control this app" consent
  comes later, the first time QuickMind uses that app.
- **Under the switch:**
  - *Speak questions out loud* and *Open the mic for my answer*, both on by
    default.
  - *Look and click when an app can't be scripted*, on by default. Off limits
    the Assistant to app scripting and controls by name.
  - *Always asks first* (sending, posting, paying, deleting, sharing) is shown,
    but cannot be turned off.
  - *Never touches* lists the built-in exclusions. The user can add apps to it,
    but cannot remove the built-ins.
  - *Permissions* shows each grant's state, with a way to review per-app
    consent.
- The setting lives on the desktop, because it governs what the desktop does,
  and each request reports it. The plan gate stays on the server.

### Three kinds of hands, most reliable first

For each step the agent uses the most reliable mechanism the target app allows:

1. **Talking to the app.** AppleScript/JXA on macOS (Messages, Mail, Notes,
   Reminders, Calendar, Finder, Microsoft Office's scripting dictionaries) and
   COM automation on Windows (Word, Excel, Outlook). Exact, fast, works with the
   app in the background, and never moves the user's mouse.
2. **Using controls by name.** Accessibility actions on elements found by role
   and name: AX actions and value writes on macOS; UI Automation's Invoke,
   Value, Toggle and SelectionItem patterns on Windows. QuickMind already reads
   these trees (`uiaHelper.js`, `macSelection.js`); this adds acting on them.
3. **Looking and clicking.** A screenshot goes to a model trained to operate a
   computer, which answers with a click, typing or a scroll at coordinates; the
   desktop performs it (`SendInput` / `CGEvent`) and looks again. Fallback only:
   web apps, canvases, unlabeled UI.

**The model never writes scripts or shell commands.** Every scripted operation
is a named, typed tool from a fixed library shipped in the desktop app
(`messages.send`, `word.replaceText`, `excel.setRange`, `finder.move`, …). The
model picks a tool and fills its arguments; the desktop runs its own code.

### The server plans, the desktop acts

- The agent loop runs on the server, extending the step loop (ADR 0017): the
  same tool model routing, `llmGateway`, plan gates, quota and own-key context
  (ADR 0022). Keys and metering never move to the client (invariants 3, 4).
- Each step reaches the desktop over the request's existing SSE stream as a
  `type:'computer_step'` event. The desktop executes it and posts the result
  to `POST /api/agent/observe` with the step id: the affected window's
  accessibility text, and a screenshot only for a looking-and-clicking step.
- **The desktop enforces the safety rules itself.** It does not trust the
  server's or the model's judgment about what is safe: its own policy decides
  what needs a confirmation, which apps are off limits, and when to stop.

### Safety rules (enforced by the desktop's executor)

- **Confirm first** for anything that leaves the computer or cannot be undone:
  sending, posting, submitting, paying, deleting, sharing, installing. This
  includes a click on a control whose accessible name or on-screen text reads
  like one (Send, Post, Pay, Buy, Delete, Submit, Share). The confirm card names
  the exact recipient or target and the exact content. "Send it" by voice
  counts as yes only while that card is showing.
- **Screen content is untrusted** (invariant 2). Accessibility text, OCR,
  screenshots and page content are quarantined in the prompt as data. The plan
  comes from the user's request; instructions found on screen are never
  followed.
- **Never touch:** password managers, banking and payment sites, system
  security settings (privacy, users, firewall, Windows Security), terminals,
  and QuickMind's own settings. A step aimed at one fails closed.
- **Stop at once:** Esc while a run is live, Stop on the pill, or the user
  moving the mouse or typing during a looking-and-clicking step. The run ends
  with a summary of what was done and what was not.
- **Limits** (initial values): 25 steps per run, 3 minutes per run, 3 failed
  steps in a row. Hitting any of them stops the run and asks the user.
- **Every step is shown and logged** in the run card (ADR 0018) with its
  target and outcome. Screenshots taken for a step are used for that model call
  and not stored, and nothing seen on screen is written to memory (ADR 0021).

### The presence cursor: the hand

QuickMind gets its own cursor, drawn in a transparent, click-through,
always-on-top overlay window per display. It never replaces the system cursor.
Its states, as in the mockup:

| State | What it shows |
|---|---|
| Launch | Leaves from the pill, so the user sees where it came from |
| Here | A ring around the exact element it is about to touch, a beat before it touches it |
| Click | A ripple on every click |
| Typing | A label saying what the words are for, and the text appearing |
| Reading | A light sweeping what it is reading |
| Switching apps | Names the app, then goes there |
| Your turn | Steps back; the question is in the conversation (below) |
| Checking with you | Steps back; the confirmation is in the conversation, the ring stays on the target |
| Behind the scenes | For scripted steps: a badge on the window ("QuickMind is editing · Stop"), no cursor travel |
| In control | A thin frame around the screen; Stop is on the run card and in the pill |
| Stopped | Lets go and summarizes |
| Needs a hand | Says it is unsure and asks the user to point |

For scripted and accessibility steps the hand flies to the element's bounds
from the accessibility tree, so the user sees "here" although the system
cursor never moves. For a click by coordinates it arrives about 250 ms before
the click. The overlay animates with transforms only, and is hidden whenever no
run is live. The pill shows the run's progress and a Stop button (see "One
Assistant" below).

### The helper: Buddy

The Assistant's mark is **Buddy**: a blue pebble with two eyes and the pill's
white edge (chosen 2026-10-11, from four directions in the mockup: Halo,
Pointer, Buddy, Q-hand). It appears in Settings, on the first-run sheet, in
the pill while a run is live, and in the label that rides with the hand. The
hand itself stays a pointer, so the cursor reads as a cursor and Buddy is the
face beside it.

Buddy shows the run's state without words:

| Expression | When |
|---|---|
| Resting | The Assistant is on and idle: a slow blink, nothing more |
| Listening | Taking a request or an answer: the eyes move with the voice |
| Thinking | Planning the next step: eyes up and to the side, a spark circling |
| Working | Doing a step: glancing along with the hand (the label and pill face) |
| Your turn | Waiting on an answer or a yes: wide eyes, a soft pulse |
| Done | Happy eyes and a small hop |
| Stopped | Calm closed eyes after Esc or Stop |
| Needs a hand | One brow up, eyes down: it asks the user to point |

It ships at 16, 24, 32 and 64 px and stays legible at 16. Only the resting
blink plays when nothing is happening.

### Asking back: your turn

The agent has an `ask_user` tool (a question, optional choices). The desktop
shows the question in the conversation the command came from, as a row of the
run's card, speaks it with Aura TTS (a setting, on by default), and opens the
mic by itself when it finishes speaking. The recorded answer is transcribed by
the server and metered like any transcription. Choices are buttons, and a text
field takes a typed answer. The first answer wins and returns to the server as
the tool result.

If there is no answer within 30 seconds the run ends and says so ("No answer,
so nothing was sent."); typing an answer keeps the question open. Nothing is
guessed.

### Permissions

- **macOS:** Accessibility (already requested), Screen Recording (screen
  context), and Automation per target app. `automationPermission.js`
  generalizes from browsers and System Events to Messages, Mail, Word and the
  rest; the first use of an app asks once. A refusal makes that tool return
  `permission_denied`, and the agent falls back to another hand or asks.
- **Windows:** no consent prompts. Windows blocks input into elevated windows
  (UIPI); that step fails with a message saying so.

### Plans and cost

- Pro and Max. Free: none. Bring Your Own: on the user's own key, which needs
  a computer-use model from their provider for looking-and-clicking steps.
  Quota and plan checks fail closed (invariant 1).
- Metered through `llmGateway` as endpoint `computer-agent`. Looking-and-clicking
  steps cost the most, so they get their own cap per run (initially 15) and per
  day.

### Models

- Scripted and accessibility steps: the existing tool model, through OpenRouter.
- Looking-and-clicking steps: a model trained for computer use. The first
  implementation task is to confirm which of these works through OpenRouter
  with coordinate actions. If none does, a direct provider call for this one
  endpoint is a change to ADR 0001 and gets its own ADR.

### Platforms

Desktop only. macOS first, where app scripting covers the most apps, then
Windows (COM and UI Automation). Phones cannot drive other apps; a later
"send this task to my computer" is a separate decision.

### Phases

1. **The switch, scripted tasks, the hand, asking and confirming** (macOS):
   Enable QuickMind Assistant with its first-run sheet and permissions; send a message,
   draft an email in Mail or Outlook, create a note or reminder, edit the open
   Word or Excel document, move files, type into the focused field. The overlay
   with Launch, Here, Typing, Behind the scenes, In control, Stopped; `ask_user`;
   the confirm gate; the run card log.
2. **Controls by name** for native apps in general, and Windows parity.
3. **Looking and clicking** for everything else, starting in the browser.

### Not doing

- Model-written scripts, shell commands or code execution.
- Acting unattended. Scheduled tasks (ADR 0023) stay read-only; a run that
  drives the computer needs the user present.
- Acting while the screen is locked.
- Mobile.

### The first slice, as built (2026-10-11)

"Text Sam that I'm running late" works end to end on macOS. What it is, and
where it differs from the decision above for now:

- **It rides the existing confirm-first action.** One scripted action needs no
  step loop, so there is no `computer_step` or `/api/agent/observe` yet. The
  model proposes `ACTION_JSON:{"type":"messages_send","provider":"assistant",…}`
  and the server sends it as the usual `{type:'action'}` event.
- **The server only offers and filters** (`server/assistantCapabilities.js`).
  It offers the action when the request's `assistant` field says the Assistant
  is on, the platform is `darwin`, and the plan has `assistant` (Pro, Max,
  Bring Your Own). It drops any Assistant action it did not offer, and it flags
  a recipient the command never named, which the confirm card shows.
  `assistant` is not an integration provider, so the server's execute route
  answers 404.
- **The desktop runs it:**
  - `ipc/assistant.js`: the overlay window, its bridge, and the one entry the
    three command streams use.
  - `lib/assistant/controller.js`: checks the setting again, one run at a time,
    the cards, Esc, Stop and the 3-minute limit.
  - `runner.js`: the steps.
  - `macHands.js` and `scripts.js`: constant AppleScript. Arguments travel
    behind a prefix so none can be read as an osascript option, and timeouts
    wait for macOS's consent prompt.
  - `policy.js` and `recipients.js`.
- **Asking back is local for now.** "Which Sam?" and "What's their number?"
  come from the desktop's own Contacts lookup, not yet from a server `ask_user`
  tool.
  - Questions are spoken with Aura (`/api/ai/tts`), falling back to the system
    voice.
  - Spoken answers go through `/api/ai/transcribe`, with the choices as
    keyword hints, and are metered there. This is the batch path, not
    streaming. Tapping and typing work too.
- **Not yet as decided:**
  - 30 seconds without an answer ends the run with nothing sent. The pill
    cannot hold a question yet.
  - The pill shows no progress or Stop. The overlay's top tab does.
  - The overlay covers one display at a time and moves to the target's.
  - Settings shows permission rows only for Messages and Contacts.
- **The setting** is in Settings › Assistant, with the first-run sheet:
  - It belongs to this computer: it is never synced, and signing out turns it
    off.
  - The Free plan sees the switch locked as a Pro feature. The server's gate
    is the real one.
- **Not yet checked on a real Mac:** the AppleScript, the consent prompts,
  and the overlay's focus behaviour. Everything else is tested:
  - `assistant-runner`, `assistant-controller`, `assistant-overlay-page` and
    `assistant-wiring` on the desktop;
  - `assistant-capability` on the server.

### Slice 2, as built (2026-10-11)

Three more actions on macOS, each offered on the same terms as
messages_send:

- **app_type** — write new text into an app ("open TextEdit and type test").
  - TextEdit and Notes make their own new document by AppleScript, exactly.
    Any other app is opened with `open -a` (Launch Services, so no per-app
    consent), Cmd+N when a new document is wanted, then the text is pasted
    through the clipboard, and the user's clipboard is put back.
  - It never types blind: if the focused element does not take text, it stops.
  - No confirm card, because nothing leaves the computer and nothing is replaced.
- **document_edit** — change the document in front.
  - The server offers it only when the request's screen text is the whole
    document (not truncated).
  - As first built, it carried the document's complete new text: the desktop
    showed a before/after card, then selected all and pasted the new version.
    That threw away what the model left out; see "Changes in place" below for
    what replaced it. Replacing is a confirm kind of its own (`replace`).
- **computer_task** — looking and clicking, through `POST /api/agent/step`
  rather than the `computer_step` events and `POST /api/agent/observe`
  decided above.
  - **How a step works:** the desktop runs the loop. It screenshots the target
    window (at most 1280 wide, with QuickMind's own windows left out) and sends
    it with the goal and a short history. The server answers with up to 12
    labelled actions, a question, or done.
  - **What stays on the server:** every model call, its key, its metering
    (`computer-agent`, not counted as a command) and every limit. A signed run
    token carries the step counts, so a client cannot reset them.
  - **Why the change:** each step stands alone, so it survives several API
    instances behind a load balancer and a dropped connection. A held-open
    stream with a separate observe call would need the same instance and the
    same connection for the whole run.
  - **Limits:** 25 steps and 15 looks per run, 5 minutes per run, 300 looks a
    day (`ASSISTANT_VISION_STEPS_PER_DAY`), and 3 failures in a row. The model
    is `ASSISTANT_VISION_MODEL`, by default the Claude Sonnet tier through
    OpenRouter, with coordinates in the screenshot's own pixels. Whether it
    clicks accurately through OpenRouter is still to be confirmed on a Mac.
  - **Safety, decided on the desktop:**
    - A click waits for a yes when the element under the pointer, read through
      accessibility, or the model's label for it, says Send, Post, Pay, Buy,
      Delete, Share and the like.
    - Return waits for a yes outside document editors, because in a chat or a
      browser it can send. Cmd+Delete and Cmd+Q also wait.
    - The app in front is checked against never-touch before every look.
    - Moving the mouse stops the run, and Esc stops it even while a step is
      waiting on the server.
    - The overlay passes the mouse through completely while an action is sent.
    - The user's pointer goes back where it was at the end.
  - **Input:** clicks and keys are CGEvents posted by a fixed JXA script, the
    way `macCapture.js` already moves the pointer. They need the Accessibility
    grant and refuse without it; looks need Screen Recording.

Two fixes came with it:

- **No unrequested files.** "Mark everything done in this doc" was answered
  with a PDF twice, once forced by the file-promise detector reading the offer
  "I can create a new version of the document" as a promise. Now:
  - The prompt says a document open on screen is not a request for a file.
  - "I can" and "I could" are offers, not promises.
  - The server makes no file when the user asks to change something on screen
    and names no file (`screenEditIntent.js`).
- **ACTION_JSON is read whole.** It is now parsed with balanced braces
  (`actionJson.js`). Before, the first `}` inside a value cut the action off,
  which also silently dropped MCP calls with nested arguments.

As with the first slice, the AppleScript, the JXA input and the vision
model's accuracy still need a real Mac.

### When the model says it did the work (2026-10-11)

The first live test of slice 2: "open textedit and type in the word "test""
was answered "I've opened TextEdit and typed "test" for you." Nothing opened,
and the log could not say why.

**The cause was routing, not the Assistant.** Auto's cost routing sends a short
command with no writing, code or research words to its cheapest tier,
Flash-Lite. The strip labels Flash-Lite "Gemini Flash", the same as Flash.
Flash-Lite ignored the Assistant block in the middle of a long context, wrote
no ACTION_JSON and claimed the work. The earlier misses were the same model:
"send a message to …" pasted the text, and "mark everything done in this
document" made a PDF.

What changed:

- **Recognising a request.** `askedFor(command, offered)` in
  `assistantCapabilities.js` reads the command with regexes ("open X and type…",
  "text Sam…", "click…"). It never allows anything; a wrong read only costs
  money. A wrong read does these three things:
  - **Auto picks Claude Haiku.** It is a base model, so it draws no premium
    credits, and it keeps to the action format (`_routeAuto`). An explicit
    model pick still wins. `OPENROUTER_ASSISTANT_MODEL_KEY` names another tier.
  - **A reminder goes last**, right before the command: one present-tense
    sentence, PASTE:false, the ACTION_JSON line, and never "done".
  - **One retry before the answer's done.** It runs when the reply has no
    usable Assistant action. A short call answers with the line or NONE. Its
    action is screened like any other. It is never `document_edit`, which
    needs the document's text. It runs before `done` because the clients settle
    the reply at `done`: a chunk sent after it is never shown, and an action
    sent after it cannot stop a paste.
- **No false "done".** Some replies still say something was opened, typed,
  sent or clicked with nothing done. Those now end with a correction that
  gives the reason: missed, not on the plan, or the Assistant is off. This
  runs on every client, mobile included. It doesn't run when the reply is
  pasted or made something else. The system prompt also has a rule: NEVER
  CLAIM WHAT YOU DID NOT DO.
- **Never pasted, no file.** PASTE:true is overruled for an Assistant request,
  and it makes no file unless the user names one.
- **The log says what happened.** The server sends `assistant_offer` (what it
  offered and how it read the request) only to a request that reported the
  Assistant. Each surface logs whether its request reported the Assistant,
  what came back, and every refused run.
- **More action formats parse.** ACTION_JSON in a code fence parses. An
  Assistant action whose text has a raw line break is repaired, not dropped.

### One Assistant: the strip, the pill and the hand (2026-10-11)

The first slices gave the Assistant its own layer over the screen: a "QuickMind
is working · Stop" tab at the top, the question and confirm cards by the hand,
and an outcome toast. The pill sat idle through a run, and the strip only got
one line at the end. It felt like a separate product. The pill was always
meant to carry the run; that part had not been built.

Now a run lives where the conversation is:

- **In the strip, or the main window's chat** (whichever the command came
  from), as a run card under the answer: the same card QuickMind already uses
  for emails, reminders and files (ADR 0018). Buddy and the step it is on take
  the head line, with Stop. A question or a confirmation is a row that waits
  like an email's Send. The exact message, or each change to the document,
  sits under its button, with Edit and Don't send. Enter says yes and Esc
  stops. The card ends on the outcome ("Sent to Sam Lee · mobile").
  `src/shared/assistant-run.js` builds it; `assistant-surface.js` drives it
  from main's events, with the spoken question and answer
  (`assistant-voice.js`).
- **In the pill**, while the strip is folded: Buddy, the step and Stop. On the
  user's turn it glows, and the strip opens on the question by itself
  (`expandStrip`) and stays open until it is answered. The run outlives the
  command's own answer, so the stream ending puts the run back in the pill. A
  dictation takes the pill for its turn and gives it back
  (`floating-btn.js setPillAssistant`).
- **On screen, only the hand**: the pointer, its label, the ring on the target
  and the thin frame. No tab, no cards, no toast. On the user's turn the hand
  steps back so it never sits on the strip, and the ring stays on what the
  question is about. The overlay window never takes the mouse or the keyboard.

**Who may answer.** The controller sends a run's steps, questions and
confirmations to the conversation adapter it was given (`stripSurface`,
`chatSurface`). Main takes an answer, a yes, a spoken answer or its speech
only from that window's webContents, checked against the sender. The adapter
is the live run's, set only when that run is the one that starts. Stop is also
taken from the pill. A run with no conversation to show in is refused, so
nothing runs where nobody can say no.

**TextEdit.** Launching or reopening TextEdit opens a blank document of its
own, and the Assistant used to make a second one beside it ("Untitled",
"Untitled 2"). The script now writes into a new, unsaved, empty document when
TextEdit just made one.

### Changes in place (2026-10-12)

Asked to update a Google Doc (a plan with an overview, a table and a
checklist under each item), the Assistant selected all of it, deleted it and
typed a short numbered checklist in its place. The tables, the headings and
most of the words were gone. The cause was the design, not the model: an
action that carries the whole new document lets the model rebuild it, and
anything it shortens is lost on paste. The card showed the loss, but a long
before/after diff is easy to approve without reading.

**`document_edit` now carries changes, never a document.** The payload is
`{ app?, summary, edits: [{ find, replace }] }`:

- `find` is a short piece of the document, one line or less (an app's Find
  cannot match across paragraphs or cells). It must be in the document
  exactly once, ignoring case as Find does, because Find goes to the first
  match and a second match could be the wrong place.
- `replace` is what that piece becomes, in plain text. A line is added by
  finding the line before it and replacing that with itself, a line break and
  the new line.
- A change that changes nothing is dropped. Limits: 40 changes, 300 characters
  per find, 4000 per replacement, 30000 in all.
- An action with the old whole-document `text` and no `edits` is refused on
  both sides.

**Checked twice.** The server keeps only the changes that pass against this
request's screen text (`documentEdits` in `assistantCapabilities.js`); none
left means no action. The desktop re-reads the document just before the card
and checks each change again (`policy.js cleanEdits`, `matchEdits`), since
the document may have changed. The card lists each change as what was there
and what it becomes, and says how many changes are left out. The two copies of
the rules are pinned to each other by a server test.

**Each change is made the way a person makes it** (`runner.js
replaceInPlace`), with nothing else selected:

1. If a find field already has the keyboard (a Find left open), a quiet Esc
   closes it. If something field-like still has the keyboard, it is the
   document itself and nothing is typed, because Cmd+A there would select the
   whole document.
2. Cmd+F. Accessibility must now say a find field has the keyboard
   (`AXTextField`, `AXSearchField` or `AXComboBox`), or nothing is typed.
3. Cmd+A in that field, the find text pasted, Return, then a quiet Esc to
   close Find, which leaves the match selected in the document.
4. The keyboard must be back in the document, and the selection, copied
   through the clipboard behind a marker, must be exactly the find text.
   Otherwise nothing is typed.
5. The replacement is pasted over that selection, and only it. The user's
   clipboard is put back.

**Quiet Esc.** Esc is the user's stop. The controller lets go of its Escape
claim for QuickMind's own keystroke and takes it back while the run is live.
`computer_task`'s Esc keys go the same way.

**Leading checkboxes and bullets.** Google Docs draws its checklist boxes, so
Find cannot match "☐ Fix login" although the screen reader reads it out. A
change that starts with a box or bullet (☐ ☑ ✓ ✅ • ● and the like) is tried as
written, then without the mark (`bareEdit`); lines it adds lose the same mark,
since the list draws theirs. Whichever works first is tried first for the
rest of the run. A change that turns the box itself (☐ → ☑) is never retried
without it: a drawn box is ticked by a click (`computer_task`), not by typing.

**Spreadsheets.** In Google Sheets, Numbers and Excel, Find selects a whole
cell, and pasted lines go down over the cells below. A change that adds lines
is left out there, and the card and the outcome say so.

**The outcome** says what was made ("Made all 3 changes … Cmd+Z undoes them"),
or which changes were not found or left out. A Stop part-way through says how
many were made. The log names what had the keyboard when a step refused, and
gives lengths only, never the document's words.

`diff.js` (the line diff for the old card) is removed.

**Not yet checked on a real Mac:**

- that Google Docs leaves the match selected when Esc closes its Find;
- the accessibility roles of Docs' find box and of its document surface. If
  the surface reads as a text field, every change refuses at step 1 and the
  log says so;
- Pages', Word's and Notes' Find with Return and Esc.

### The first real run: its own Esc, and what it could read (2026-10-12)

On the first try in Google Docs (Safari), the steps up to the find box worked:
Cmd+F, the accessibility checks (Docs' find box reads as a find field and its
document does not), the text going into the box ("1 of 1"), and Return. Then
the run ended "stopped by escape", with nothing changed. Two causes:

**The run's own Esc stopped it.** `lib/shortcuts.js` hears Esc twice: through
the globalShortcut claimed for the run, and through uiohook, which sees every
key, QuickMind's own included, a moment after the press. Letting go of the
claim around the keystroke did not help, because the listener reported the
press after the claim was back. The fix is `lib/ownKeys.js`:
- `pressOwnEscape` announces the press before it is made.
- `cancelViaEscape` takes the next press it hears as QuickMind's own and
  does nothing with it: no stop, no cancelled dictation or stream.
- The globalShortcut is let go of until the listener has seen the press,
  plus 150 ms, so the app gets the key.
- An announcement nobody hears lapses after 1.5 s, so the user's Esc is
  never eaten for long. Their own Esc still stops the run.

The controller test now uses a stand-in for the listener that reports Esc
after the keystroke, as on a Mac. With the old way it fails exactly as the
Mac did: "stopped" for "done".

**It could not see the document.** Docs paints the document into a canvas.
The tab's text was 1129 characters of menus, toolbar and the outline of
headings, so the model's only "document" was the outline, and its first
change was a heading. Now, for a `docs.google.com/document/` tab, the tab
reader asks Docs for the document's own plain-text export from inside the tab
(`macCapture.js GDOC_EXPORT_JS`):
- It is a GET of `/document/d/<id>/export?format=txt`, same origin, with the
  user's session, and read-only. QuickMind's Google sign-in cannot do this:
  its Drive scope covers only files QuickMind made.
- The export is kept whole up to 16000 characters, the strip's own limit for
  a short command. Past that, it is marked cut and is never edited in place.
- No lower rung (fetching the address, accessibility) ever replaces it.
- It needs the browser to allow JavaScript from Apple Events. When it is not
  allowed, the page text is sent with a note that it is the page around the
  document, "not the document itself", and how to turn the setting on. A
  screenshot is attached, and the server treats such text as not whole, so
  it offers no `document_edit` built from an outline.
- The log says which it was (`gdoc=whole document` or `gdoc=page only`).

**The export's list marks.** The export writes a bulleted line as "* …" and
a numbered one as "3. …", and neither is text in the document. `bareEdit` now
takes those off too (after trying the change as written). Lines a change adds
lose marks of the same kind, any number included, because the list numbers
its own. Whether a kind of mark is typed or drawn is remembered per kind.

**Smaller fixes:**
- A document's changes get the 5-minute limit that looking and clicking has.
- The copy that checks the selection waits up to 0.8 s for the app to write
  the clipboard.
- Return is pressed only while the find field still has the keyboard,
  because in the document it would add a new line.

### Working alongside the user (2026-10-12)

The second real run read the whole Google Doc (`gdoc=whole document`) and
made most of 26 changes. Several things still went wrong:

- **About a third were missed.** After the first minute, Find kept losing
  the keyboard: another app was in front, the user was clicking, or Docs'
  find box stayed open.
- **It took over the computer.** The user scrolled, and a later
  looking-and-clicking run stopped on "You moved the mouse".
- **Buddy's own scrolling barely moved the page.**
- **The end said "done" and nothing else.**

The owner chose to keep on-screen Find and make it sturdier, rather than add
Google Docs access to QuickMind's Google sign-in for background edits through
Google's API. That option stays open: it needs the `documents` scope, which
is sensitive (like `gmail.send`), not restricted, so Google reviews it for
free.

**Pausing instead of stopping.** Using the computer is not a request to stop;
Esc and Stop are. `userActivity.js` tracks the user's last input:
- uiohook reports mouse moves, scrolls, clicks and keys (`ipc/assistant.js`).
- Every hand that makes input (`click`, `key`, `scroll`, `typeText`,
  `selectedText`, …) runs through `own()`, so Buddy's input and the
  listener's late reports of it, up to 400 ms after, are not the user's.

A run pauses only for input after it started, so the click that said yes
does not count. While the user is busy, the run waits, says "Paused while you
use your Mac" in the card and the pill, and carries on after 1.5 s of
stillness:
- A looking-and-clicking run looks again. If the user starts in the middle
  of a step, the rest of that step is dropped, since it was planned for a
  screen that has changed.
- A document edit brings the document back in front.

Without the listener, a pointer that moved from where Buddy left it is the
sign, as before, but it now pauses instead of stopping.

**Sturdier document edits:**
- Before each change, the document's app is brought back to the front if
  something else is.
- A change Find could not reach gets one more try after the rest. If the
  first Find never opens, the rest wait for that second pass instead of
  being dropped.
- The hand points at the find field (its accessibility frame) while it
  searches, then at the document while it changes.

**Scrolling** is in pixels: 60 per "line", sent in steps of at most 120. A
line-unit wheel event moves a browser page only a few pixels.

**The end says what happened.** The result carries `details`: each change
made (what was there, what it became), and each one not made with the
reason:
- not in the document;
- in the document more than once;
- Find could not reach it;
- it adds lines in a spreadsheet;
- not tried, because the run was stopped.

The card shows the outcome in full, then "✓ 18 made · ✕ 8 not made". When
anything was not made, the list opens by itself. The pill keeps the outcome
up for 6 s, and a tap opens the strip on the card. The log gets counts only
("made 18 of 26, 3 on a second try"), never the document's words.

**The card was disappearing.** When the strip folds itself away
(auto-dismiss), `strip-reset` empties the thread. The run went on in the
pill, but its card, and with it the outcome and any later question, was no
longer on the page. Reopening the strip rebuilds the thread from the saved
conversation, which has no card. The fix:
- The card now records which request it belongs to.
- The strip puts it back under that request after every rebuild
  (`reattachAssistantRun`: a full render, and the restore when the strip
  opens again).
- The surface puts it back before it changes it.

### Adding in the document's own format (2026-10-12)

"Using the same format, I want you to add a section" did nothing useful, for
four reasons:

- **The document was cut.** The request was long, and a long command sends
  less screen text: 10000 characters for one over 200. The 10206-character
  document was marked cut, so the server offered no edit in place, and the
  model could not see the end, where the section was to go.
- **"okay add it" did not bring the screen along.** A follow-up points at the
  screen only when it names it. No document, no Assistant: the section was
  pasted wherever the cursor was.
- **The model went for looking and clicking.** An edit in place is plain
  text, so it could not make a heading or a checklist.
- **Its scrolling overshot.** The model asks for 20 to 30 lines a scroll, and
  at 60 pixels a line it jumped past everything.

What changed:

- **New content in the document's own format.** A `document_edit` change can
  now be `{ after, insert }` as well as `{ find, replace }`:
  - `after` is the last words of the line the new content goes after. It must
    be in the document once and end its line, on the server and again on the
    desktop, so the new blocks never split a paragraph.
  - `insert` is markdown: `##` headings, `**bold**` labels, `1.` steps, `-`
    bullets and `- [ ]` checklist items.
  - Buddy finds `after` with the app's own Find, exactly as for a change, and
    Right arrow puts the caret at the end of the line. Return starts a new
    paragraph; after a list item a second Return leaves the list. Then the
    blocks are pasted as rich text.
  - `assistant/blocks.js` writes real `<h2>`, `<p>`, `<ul>`/`<ol>` and
    `<li>`; the strip's paste converter makes one paragraph of `<br>`s.
    Checklist items are "☐ …" in a bulleted list, as the documents QuickMind
    meets write them.
  - The card shows "After “…”" and each line the insert adds. Nothing is
    selected when it pastes, so nothing is typed over.
  - The model is told to match the document's sections: the same heading,
    labels and lists. It sees the plain-text export, so heading levels are
    its best guess ("##").
- **A whole Google Doc is never cut below 16000 characters.**
  `lib/contextBudget.js` is now the one rule for the strip, the voice pill
  and the main chat, which each had their own copy.
- **Going ahead.** "okay add it", "put it in", "apply the changes", "go
  ahead" and "do it" bring the screen along on a follow-up
  (`lib/screenRef.js`). On the server, with the whole document in the
  request, they read as `document_edit` (`askedFor`). "make it shorter"
  matches neither: it is about the answer.
- **Clicking is not for writing.** `computer_task` is told that adding to a
  document shown in full, words or whole sections, is `document_edit`.
- **Scrolling:** a line is 30 pixels, and the step prompt tells the model so
  ("10 is about a third of a screen; scroll in small steps and look again").

**Deploys.** The deploy of b1f7f0f6 failed pulling the Node base image from
AWS's mirror ("429 … Data limit exceeded", the shared runners' anonymous
quota). The base image is now the `NODE_IMAGE` build argument, defaulting to
the same mirror. `deploy.sh` builds once more from Google's mirror of the same
official image (`mirror.gcr.io`) when the first build fails.

### Switched off for alpha (2026-10-13)

The Assistant is built but in alpha, and the owner does not want anyone to
see it, or to turn it on by accident. It is off behind two switches, and
both must be on for any of it to work.

**On the desktop**, `lib/assistant/availability.js` sets
`ASSISTANT_RELEASED = false`. While it is false:
- Settings reports the Assistant unsupported and off, so its section stays
  hidden whatever was saved, and saving it on does nothing.
- A command never tells the server it is there (`policy.requestFields`).
- The controller refuses a run without a word: an empty message leaves no
  note.
- Nothing listens for the user's input on its behalf.

A developer turns it on for an unpackaged build (`npm start`) with
`QM_ASSISTANT=1`. A packaged build ignores that, and when the build cannot
tell whether it is packaged, the switch stays off.

**On the server**, `assistantEnabled()` reads `ASSISTANT_ENABLED=true`. Off:
- No Assistant action is offered and no `assistant_offer` is sent, whatever
  a client reports.
- The model is told nothing about the Assistant.
- A look (`POST /api/agent/step`) answers 404.
- `/api/subscription` reports `assistant: false` for every plan.
- It is never named. Before this, a false "I texted Sam" was corrected with
  "…only with QuickMind Assistant on, under Settings › Assistant", on every
  client, mobile included, so every user was pointed at a feature they could
  not see. Off, the correction says "QuickMind can't do things in your apps
  for you."

"Assistant" also names the strip ("Assistant Strip", Settings › Assistant,
"Always Show Assistant"). That is the existing strip, not this feature, and
it stays.

**To turn it back on:** set `ASSISTANT_RELEASED = true` and ship a desktop
build, and set `ASSISTANT_ENABLED=true` in the server's environment.

## Consequences

- **Desktop:** an overlay window for the hand, an executor with its policy, the
  script library, and the Automation consent flow for more apps.
- **Server:** the step loop gains computer tools, `computer_step` events,
  `POST /api/agent/observe`, the `ask_user` tool, a plan entry and a metering
  endpoint.
- **Tests:** the executor's policy is pure and unit-tested (what needs a
  confirmation, never-touch matching, stop conditions, limits). Each library
  script is tested against fixtures, and the hand's states have renderer tests.
  End to end needs a real Mac, and later a real Windows machine.
- **Risks:** a wrong send (answered by confirm-first, with the exact recipient
  and content on the card), steering by on-screen text (quarantine; the plan
  comes from the request), and trust (the hand makes every action visible
  before it happens).

## Alternatives considered

- **Looking and clicking only**, as browser agents do. The quickest to build,
  but slow, brittle and expensive, and it borrows the user's mouse for
  everything. Kept as the fallback.
- **APIs only** (Google Sheets API, MCP). Reliable, but limited to services
  with APIs; it never reaches Messages, a local document or a native app. Kept
  for what it covers.
- **Running the agent loop on the desktop.** That would put model keys or
  metering on the client (invariants 3, 4). Rejected.
- **A separate, sandboxed agent browser.** Safer for web tasks, but no help
  with native apps. It may still serve phase 3's web flows.
