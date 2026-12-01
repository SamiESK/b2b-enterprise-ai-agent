# ADR 0036: One key, two ways: hold to talk, double-tap for hands-free

Status: accepted (2026-10-30)

## Context

"I was looking at Wispr Flow, and I noticed that the way they do things with
push to talk and hold is different and I like their way better. You can double
tap the hotkey to make it hands free and it shows the x, waveform and
checkmark. But if you hold it, it's push to talk."

QuickMind had a setting for it instead (Settings → General → Voice input mode:
Hands-free or Push to talk), read by main, the pill and the strip, and every
voice hotkey behaved one way until someone changed it. Two later requests the
same day: "the fn is not an option to select in the hotkeys" (Wispr runs
Dictation on the 🌐 key and keeps it from the emoji picker while it runs), and
"you should just remove them and update the onboarding": no setting at all.

One rule from the user stands over all of it: the pill keeps its liquid glass,
its × and its green ✓, its design and its colours. Only how a key starts and
ends a take changes.

## Decision

**Every voice hotkey (Command and Dictation) is read by how it is pressed**,
by one pure classifier, `desktop/lib/voiceGesture.js`:

| gesture | what happens |
|---|---|
| down … up after more than 300 ms (`TAP_MAX_MS`) | push to talk: the take that began at the key-down ends at the release |
| down, up within 300 ms, down again within 350 ms (`DOUBLE_GAP_MS`) | hands-free: the SAME take goes on, the ✓ joins the ×, and the next press finishes it (a press within 150 ms of the lock, `LOCK_SETTLE_MS`, is the double-tap bouncing) |
| down, up within 300 ms, nothing within 350 ms | nothing: the take is thrown away without a sound, and the first three times (`VOICE_TAP_HINTS`) the pill says "Hold to talk · double-tap for hands-free" |

**The take starts at the first key-down**, whatever the press turns out to be
(ADR 0035: every word from the key). A double-tap keeps that take, so neither
gesture loses its first words to the wait for a verdict. The cost is a lone
tap: a microphone opened and closed in under 0.7 s.

**There is no setting.** The switch, the `voiceMode` it saved (defaults,
get/save, the cloud sync whitelist, the wipe keep-list) and every read of it
are gone. A click on the pill is never held, so it starts a hands-free take,
as before.

**Every hotkey shape reports a press and a release** (`lib/shortcuts.js`
`addVoiceHotkey`): a key combination through globalShortcut, its release from
uiohook (macOS) or the key-state poll (Windows); a modifier chord engaging and
letting go; a single right-side modifier (`lib/soloKey.js` 'press' mode); a
mouse button; and Fn. Where a release cannot be seen (a key combination on a
Mac without Accessibility, which uiohook needs), a take locks hands-free the
moment it starts: press to start, press to stop, never a hold nothing can end.

**A take has an id**, carried to the pill and echoed back when it ends
(`floating-pill-idle`, `floating-pill-start-refused`), so a late "idle" from
the last take cannot end the next one.

**A solo key that turns out to be part of a shortcut drops its take.**
Dictation on Right Option, Command on ⌥Z pressed with the right Option key:
held alone 150 ms, the solo key had started a dictation before Z arrived, and
Command's press then counted as "stop the other take". Now a take younger than
800 ms (`COMBO_WINDOW_MS`) whose solo key is still held is dropped without a
word when the other hotkey fires, in either order the OS delivers the two. An
older one is someone talking, and Command stops it as before.

**Fn (🌐) is a hotkey on a Mac** (`lib/fnKey.js`, `lib/fnKeyWorker.js`).
uiohook never sees it (libuiohook maps keycode 63 to VC_UNDEFINED), so a
Core Graphics event tap on modifier changes only, on a thread of its own,
reports it. The HID level is tried first, then the session (`QM_FN_TAP=session`
for the session only, `QM_FN=0` off). It runs only while Fn is one of the
hotkeys or a shortcut is being recorded. Nobody wants the key: the thread
turns its tap off and invalidates its port before it ends (an active tap
nobody answers holds every modifier change until macOS gives up on it, about a
second), and is terminated only if it has not ended a second later. "Fn" is
recorded alone, by both Settings recorders; with another key (Fn+Delete) it
is the keyboard's own.

**The emoji picker.** A 🌐 key tapped on its own sends, besides its modifier
change, a key down and a key up of its own, key code 179, the moment it comes
up; a hold sends none. That key is what opens the emoji picker (or does
whatever "Press 🌐 key to" says). Measured on the user's Mac (macOS 26,
2026-10-30), in two builds:

| what the tap kept | emoji picker |
|---|---|
| the Fn modifier change only | opened |
| everything around the press that is not an ordinary key (a trace build) | stayed shut |

The trace showed what the second build kept: on every tap,
`keyDown kc=179` and `keyUp kc=179` at the instant of the release, and
nothing else. So while QuickMind wants Fn the tap keeps 179, and only 179:
the modifier change goes on to every app (Fn still works as Fn elsewhere),
and so does every other key, Fn+Delete and the 🌐 shortcuts (🌐E, 🌐F)
included. Nothing in System Settings changes, and Fn is the system's again
the moment it is not one of QuickMind's keys. Wispr Flow does the same, as far
as could be seen from outside: with it running, "Press 🌐 key to" was at its
default (`AppleFnUsageType` absent) and no key was remapped (`hidutil`
`UserKeyMapping` null, globally and on both keyboards). The tap now takes key
down and key up as well as modifier changes, to see 179; every key passes
through its callback and straight on. `QM_FN_TRACE=1` logs what the next 10
presses send, for a keyboard or a macOS that does something else.

**Setup practises the same gestures.** The tour's Command and Dictation
screens ("Hold your AI hotkey", "Hold your Dictation hotkey") run the same
classifier in the page (`window.QMVoiceGesture`, as `lib/soloKey.js` is
loaded). The real hotkeys are off during setup and the key hook is not running
yet, so main forwards a key combination's press and the page sees the rest: a
solo key's press, and every release (one of the hotkey's keys coming up, or
the window losing focus). The intro screen's press opens the practice screen
and is its first press, so a key held there is already talking.

## Consequences

- One habit for every voice key and every app, and nothing to configure. The
  old Hands-free users get the same take from a double-tap; the old Push to
  talk users from a hold.
- A lone tap is no longer "start". Anyone who tapped once to start gets
  nothing, and the hint three times.
- The pill is unchanged in look: the × shows during a hold as it did in
  Push to talk, and the ✓ appears when a double-tap locks the take.
- Setup's listener had to learn to drop a start still waiting on the
  microphone: a key let go before `getUserMedia` answered left the mic on.
  `desktop/scripts/onboarding-practice-probe.js` drives the real setup page in
  Chromium with a fake mic (21 checks), and goes red on that case with the fix
  taken out.

## Not yet measured

On a real Mac and PC: the gestures on every hotkey shape (a 🌐 tap, a
double-tap and a hold were seen on the user's Mac). Keeping 179 alone, with
the modifier change let through, is the build after the measured one: the log
line `[fn-key] kept the 🌐 key's own press (key 179) from macOS` says it ran.
The other log lines are `[voice] …: its key was part of a shortcut, so the
take is dropped`, `[voice] dictation: one tap, thrown away` and
`[fn-key] watching Fn (hid tap) …` / `[fn-key] stopped …`.

## Addendum (2026-11-02): one key each by default, and setup teaches both ways

"implement this and make them default and show that in the onboarding."

**The defaults are one key each** (`lib/shortcuts.js` `defaultHotkeys`), for
new installs only (electron-store writes its defaults on first launch):

| | Dictation | Command |
|---|---|---|
| macOS | Fn (🌐) | Right ⌘ |
| Windows | Right Alt | Right Ctrl |
| Windows, a layout with AltGr | Right Ctrl | Ctrl+Win |

Fn is what Wispr Flow and macOS's own dictation taught people to hold; its tap
stops opening the emoji picker while QuickMind uses it (`lib/fnKey.js`). Right
⌘ alone does nothing in macOS. Windows keeps Fn in the keyboard's hardware, so
it gets Right Alt and Right Ctrl, which do nothing alone (the menu bar a Right
Alt release would open is masked). On a layout with AltGr (German, French, UK,
US-International, …) Right Alt types @ and €, and Windows sends a Left Ctrl
with every press of it, so it is never alone there: `lib/keyboardLayout.js`
asks every installed layout (VkKeyScanExW) whether a character needs Ctrl+Alt,
and such a computer dictates on Right Ctrl, with Command on Ctrl+Win. Before:
⌥Z / ⌥Space (Mac), Ctrl+1 / Ctrl+Win (Windows).

**What follows from one key each:**
- On a Mac these keys are watched, not registered, so they need
  Accessibility, which setup asks for before the tour. Without it they cannot
  fire; the log says `[shortcuts] Command (…) and Dictation (Fn) wait for
  Accessibility`, and Finish setup lists it. Turned on from that list
  (`permissions:done`), the key hook starts and the hotkeys register at once,
  not at the next launch (`_startInputHook` runs once).
- Hotkeys follow an account to every computer. A Mac's Fn synced to Windows
  is a key nothing there can see, so `usableHotkey` puts the platform's
  default in its place for registration, display and validation, and leaves
  the stored choice for the Mac it came from.
- A keyboard without the key (an external keyboard on a Mac often has no Fn
  macOS sees; some Windows laptops have a Copilot key where Right Ctrl was):
  setup's "No … key?" takes the first of `hotkeyAlternatives` the other
  hotkey is not using (Mac: Right Option, then ⌥Space for Dictation; Right
  Control, then ⌥Z for Command. Windows: Ctrl+Win, then Ctrl+1).

**Setup** (`onboarding.js`): "we need to emphasize more about the hold key to
speak and let go or double tap and hit the hotkey again to finish." Both
command screens and both dictation screens show the two ways side by side,
each with the key's timeline (`gestureGuide`): Hold to talk, let go to finish;
Double-tap for hands-free, press it once more to finish. A take lights the way
it is going, and a double-tap relights in place. Every practice screen can
change its key right there ("Change key", `keyControls`), recorded like
Settings records one (`recordHotkey`: main stops the hotkeys and watches Fn,
`shortcuts:validate` checks the key before it is saved); never mid-take. The
Hotkeys screen uses the same recorder, so it records Fn too. Fn is practised
through main: no page sees it, so main forwards its press and its release
(`onboarding:hotkey`, `onboarding:hotkey-up`) and keeps its tap from the
emoji picker for the length of setup (`fnKey.want('onboarding')`).

The command line to say is "Write a thank-you note to my team", answered by a
note signed with the person's name. It was "What is on my screen?", answered
with a stranger's Figma file while the screen showed setup.

`desktop/scripts/onboarding-practice-probe.js` drives it all on the real page
(37 checks); `hotkey-defaults.test.js` runs the registration with a Mac's Fn
on a computer that cannot watch it, and goes red without `usableHotkey`. NOT
yet run on a real Mac or PC: the log lines are `[keyboard] N layout(s), AltGr
…` (Windows, at launch), `[onboarding] … globalShortcut.register` and
`[fn-key] watching Fn` during setup.
