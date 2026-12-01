# ADR 0030 — Asking for permissions: three in setup, the rest when needed

Status: accepted (2026-10-23)

## Context

Setup asked for everything on one screen, before the user had tried anything:
six cards (Microphone, Screen Context, Meeting Audio, Accessibility, App
Control, Full Disk Access), with three trips to System Settings among them.
Pressing "Open QuickMind" then fired another round: an Automation prompt for
every browser that happened to be running (`enableBrowserDomAccessMac`).

Two of the cards were not what they said:

- **Meeting Audio was Screen Context again, plus Speech Recognition.** Its
  one-frame `getDisplayMedia` goes through `setDisplayMediaRequestHandler`
  (`audio: 'loopback'`, ScreenCaptureKit), which macOS files under the same
  Screen & System Audio Recording switch. Speech Recognition is already asked
  at the first Record, in the background (`_primeSpeechAuth`); without it a
  meeting runs on the bundled whisper engine.
- **Full Disk Access serves one feature,** questions about your texts.

And Screen & System Audio Recording has a property the old screen ignored:
**macOS reads it once, when the process starts.** A grant made while QuickMind
runs stays invisible to it until it restarts, and System Settings offers "Quit
& Reopen" in the middle of setup.

## Decision

**Setup asks for three things, one per screen.** Each step moves on by itself
once macOS says yes (checked every 800 ms, then 900 ms showing "on"). Every
step has Skip; Back returns to the step before; a step already on is passed.

| Step | What macOS shows | Covers |
|---|---|---|
| 1. Let QuickMind hear you | the microphone pop-up | dictation, commands, your side of meetings |
| 2. Use QuickMind in any app | the System Events pop-up (only while it has no answer), then Accessibility in System Settings | the hotkey everywhere, pasting answers, typing into apps |
| 3. See your screen, hear your meetings | Screen & System Audio Recording in System Settings | screen context, the other side of meetings |

On Windows it is one step, only when Windows' own microphone switch is off,
and the button opens that switch.

**App Control stays, inside step 2.** About twenty files send keystrokes and
read the UI through System Events, so it cannot go. macOS asks for it with a
pop-up, so it rides in front of Accessibility instead of being a card.

**Screen & audio is checked fresh, and reopens once, at the end.**
`lib/screenGrant.js` asks a short-lived `osascript` (JXA,
`CGPreflightScreenCaptureAccess`). macOS judges a child process as QuickMind,
the app responsible for it, and a new process reads the grant as it is now. So
step 3 sees the switch the moment it is turned on and says "On. It switches on
when QuickMind reopens". Its note tells the user to choose Later in macOS's
Quit & Reopen. "Open QuickMind" on the last screen then reopens the app once
(`reopenNeeded`: this process says off and a new one says on; never on a
guess). It first waits up to 2.5 s for the onboarding mark and the settings
sync, then calls `relaunchApp()` instead of opening windows.

**Everything else is asked when a feature first needs it:**

- Speech Recognition, at the first Record, as before.
- Screen & audio, if skipped: the first Record runs mic-only and opens the
  pane with the drag helper (`coach('screen')`), as before.
- Full Disk Access, the first time a question about your texts is refused the
  Messages history (EPERM or EACCES on `chat.db`). The explainer names it,
  opens its pane, and the drag helper follows (`permissionGuard` `fullDisk`).
  Never when there is no `chat.db`.
- Browsers (Automation per browser, "Allow JavaScript from Apple Events"),
  the first time QuickMind reads a tab. `browserDomAccessSetup` is still set
  at the end of setup, so main's one-time catch-up does not fire them either.

**Finish setup, in the sidebar.** On a Mac, while one of the three is off, a
row above the account reads "Finish setup · N left" with a ring. It opens a
small list: Turn on (asked as setup asks), Reopen QuickMind (on, not yet
live), On. Below it are "All permissions" (Settings) and "Hide this", which
hides the row on this Mac. The row never pops anything up by itself, and it
goes away once nothing is left (`src/overlay/setup-checklist.js`).

**Back to QuickMind the moment it lands** (added 2026-10-23). When a step
turns on, setup (and the Finish setup list, for a row it asked for) calls
`permissions:done`: the drag helper goes, System Settings closes if QuickMind
launched it, and the window that asked comes to the front with its next step.
`lib/settingsPane.js` notes, on each open, whether Settings was already
running; only a Settings process that started after QuickMind asked is
closed, and never one older than 15 minutes of asking. It is closed with a
plain SIGTERM: `quit app "System Settings"` is an Apple event, and macOS would
ask the user to allow it, a new consent prompt in the middle of the one being
finished. A privacy toggle applies the moment it flips, so there is nothing
unsaved to lose, and on the Screen & audio pane closing it dismisses macOS's
Quit & Reopen sheet the way Later does.

**The drag helper stays, and points.** While it is up over System Settings, a
click-through window (`lib/permissionHighlight.js`,
`permission-highlight.html`) draws a dashed box where the list is, labelled
"Drop QuickMind in this list", and an arrow up to it from the helper. It is
built with the helper's own window options and never catches a click or a
drop (`setIgnoreMouseEvents(true)`). It goes with the bar, on the grant, and
on a new flow. `QM_COACH_HIGHLIGHT=0` turns it off.

## Consequences

- **The box is placed from the window's frame, not from System Settings'
  layout.** QuickMind cannot read that layout without the Accessibility grant
  it is asking for. The list is taken to sit right of a sidebar 31% of the
  window wide, 104 px from the top (`LIST`). It has been checked against a
  drawn stand-in only. It needs a look on macOS 15 and 26, and a future System
  Settings can move the list. When there is no room for it (the helper over
  the list, or a window too narrow for a box 120 px wide), nothing is drawn.
- A user who skips everything is asked again only when they use the feature,
  and sees one sidebar row they can hide.
- Accounts that finished setup before this see the Finish setup row if one of
  the three is off, until they turn it on or hide it.
- A returning account on a new Mac (`permissionsPending`) gets the same three
  steps, and the same one reopen at the end.
- No server or API change. The phone is untouched.
