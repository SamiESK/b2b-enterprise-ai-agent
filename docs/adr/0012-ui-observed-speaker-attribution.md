# ADR 0012 — Speaker names from the meeting app's own screen, not from join order

**Status:** accepted · 2026-09-17
Superseded in part by ADR 0013 — the Zoom OAuth integration this ADR demoted has since been removed.

## Context

On-device diarization (ADR 0009) tells the far-end voices apart and labels
them `Speaker N`. Putting a *name* on a label had one path: Zoom only, after
the meeting, `POST /api/meetings/:id/auto-map-speakers` fetched the
participant list through the Zoom OAuth integration, **sorted it by join
time, and assumed the first joiner was Speaker 0**. A guess, wrong in most
meetings, wrong with confidence — and, it turned out, unreachable: nothing in
either client ever called the endpoint.

A competitor's note-taker names every speaker correctly in a twelve-person
Zoom call with no Zoom OAuth at all. Its on-disk artifacts show how:
`speakers.observations.ndjson` is a once-a-second log of what **Zoom's own
window shows** — the participant list (real names, `self` marked) and which
tile carries the active-speaker highlight — read from the client's
accessibility tree via a version-pinned UI marker (`markerClasses:
["kssMZb"]`, a hashed CSS class: Zoom's meeting UI is embedded Chromium, and
Chromium exposes an element's `class` through IAccessible2 attributes on
Windows and `AXDOMClassList` on macOS). Its transcript file carries only
anonymous numeric clusters; the names are joined on at display time by
timestamp overlap. Two independent witnesses — the audio clustering and the
screen — agreeing on who spoke when.

## Decision

**A second signal, observed while recording, replaces the join-order guess.**
`desktop/lib/speakerPoller.js` runs for the length of a recording whenever
the detected app is Zoom or Google Meet, polls a platform driver about once a
second, and collects samples `{ tMs, participants:[{name,self}], speaking:[…]|null,
muted:[…] }` on the recording clock. `desktop/lib/speakerObservations.js`
(pure, no I/O, unit-tested) turns samples into per-name speaking intervals
and, for every `Speaker N` label, votes by overlap with the diarized segments.
A label is named only on evidence: ≥ 2 s of overlap, ≥ 60 % of that label's
observed time, 1.5× the runner-up; otherwise it stays anonymous. `Me` and
`others` are never renamed (`server/meetingSpeakers.js` rules are unchanged;
a real name arriving from the client is kept as-is). Many-to-one is allowed —
two labels resolving to one person is the diarizer over-splitting a voice,
and the screen is the better witness.

**Names land in both places the user reads.** Live: the same
`resegmentBySpeaker` pieces the relabel payload is built from are named and
substituted into `labels`/`splits` in the main process — the renderer draws
whatever string it is given, so it did not change. At stop: names are applied
after the authoritative diarization pass and the mic-founder rule, before
fragments merge into turns, and the saved transcript carries them.

**The UI markers are configuration, not code.** `desktop/lib/speakerMarkers.js`
ships heuristic defaults and merges a per-machine
`speaker-markers.json`; the drivers read accessible names/roles and, when a
marker class is configured, match it exactly the way the competitor does.
Every driver and the poller **fail open** — no helper, no permission, an
unreadable tree, a Zoom update that renames the class — and the recording
proceeds with anonymous labels exactly as before. Discovery is a one-command
job on the user's machine (`docs/runbooks/speaker-markers.md`), because
neither the markers nor the tree structure can be known from the repository.

**Platforms.** Zoom is a native app: Windows reads it through the existing
signed UI Automation helper (`native/uia/QuickMindUIA.cs`, new `ax-dump` /
`speakers` / `speakers-watch` commands, IAccessible2 for the class
attribute); macOS through the Accessibility API already used by
`lib/macSelection.js` (`AXDOMClassList` for the class). Google Meet is a web
page: on macOS it is read by the AppleScript JavaScript injection
`lib/macCapture.js` already uses for tab text. **Meet on Windows is not
built** — there is no JS-injection primitive there; reading Chromium's
accessibility tree through UIA or shipping a browser extension are the
options, and neither is decided here.

**The Zoom OAuth integration is demoted, not removed.** With this signal the
integration's only meeting-side job is gone; `list_meetings` and
`list_past_participants` were never wanted. It stays until the poller has
held up across real meetings — removing a shipped, reviewed Marketplace
integration on the strength of an unproven accessibility poller would leave
`Speaker N` forever with no fallback. Removal is its own change.

## Consequences

- A new, per-meeting local artifact: `speaker-observations/<start>.ndjson`
  under the app's user-data directory — the same shape as the competitor's,
  so a bad attribution can be diagnosed from the two files instead of
  guessed at. It holds the roster of the user's own meetings; it never leaves
  the machine and is not sent to the server.
- The `ax-dump` and Meet discovery outputs are bounded UI-tree snapshots;
  they can contain participant names and chat text visible on screen. They
  are written only when `QM_SPEAKER_DUMP=1` is set, on purpose.
- Windows: the UIA helper must be rebuilt (`node scripts/build-uia-helper.js`,
  part of `build:win`) before the new commands exist; an old helper answers
  the new commands with nothing, which the driver treats as "unavailable".
- macOS: rides on the Accessibility grant QuickMind already holds; Meet
  additionally needs the browser's "Allow JavaScript from Apple Events".
- `hasRealName` now recognises a label that *is* a name (`"Dana Cruz" →
  "Dana Cruz"`) as real, so no later mapping can overwrite an observed name
  with a guess.
- Not done: Meet on Windows; Teams and Slack huddles (the poller returns
  null for them and nothing changes); using `muted` as more than a
  same-tick tiebreak; feeding names into the live notes buffer (it still
  sees `others`, as before). *(Meet on Windows, Teams and Slack: see the
  addendum below.)*

## Addendum (2026-09-18): Teams, Slack huddles, Meet on Windows

**Coverage extends to every app `detectMeetingApp()` can return, on both
desktop platforms**, without a new reader. The observation that made it
cheap: Zoom's meeting UI, Teams (new Teams is WebView2, classic Teams is
Electron), Slack (Electron) and a Chromium browser showing Meet all render
the call in **embedded Chromium**, and Chromium exposes one accessibility
tree everywhere — UI Automation with IAccessible2 `class` attributes on
Windows, the AX API with `AXDOMClassList` on macOS. So the Zoom drivers were
generalised rather than copied:

- `desktop/lib/speakerDrivers/nativeWin.js` and `nativeMac.js` are the two
  readers (the former `zoomWin.js` / `zoomMac.js`, now thin wrappers over
  them for the Zoom-named entry points). Each is parameterised by a
  **target** — the only thing that differs per app.
- `desktop/lib/speakerDrivers/targets.js` is the table of targets, one per
  (app, platform): `zoom_win`, `zoom_mac`, `teams_win`, `teams_mac`,
  `slack_win`, `slack_mac`, `meet_win`, `meet_mac`. A Windows target is a
  process-image rule (`zoom.exe`; `ms-teams.exe`/`Teams.exe`; `slack.exe`;
  the Chromium-family browsers for Meet) plus an in-call title rule; a macOS
  target is a list of `pgrep -x` process names (`zoom.us`; `MSTeams`,
  `Microsoft Teams`; `Slack`). The title rule **imports**
  `meetingCapture.isInCallTitle` — the predicate that already decides a
  recording starts and is still going — rather than carrying a third copy;
  the markers' `windowTitleRegex` and `processNames` remain as overrides for
  a localised title or a renamed executable. `index.js` selects from this
  table; `speakerMarkers.js` gained `teams`, `slack` and `meet.win` entries,
  all heuristic-only (`TODO discover`) like Zoom's.
- **Meet on Windows** — the open question above — is answered by the same
  UIA walk: the target is the browser **window** whose title carries the
  3-4-3 meeting code. That title is the active tab's, and the active tab is
  the only one Chromium exposes, so the code both identifies the call and
  guarantees the right tab is in the tree. Firefox is excluded (Gecko's tree
  is not Chromium's). Meet on macOS keeps the page-script driver
  (`meetMac.js`), unchanged. No browser extension is needed.
- **Chromium builds its accessibility tree lazily** — nothing below the window
  exists until a UIA client asks, and the first property read on the root is
  what switches the provider on. The helper's `speakers`, `speakers-watch`
  and `ax-dump` paths now touch the root and settle before their first walk
  (`WakeA11y` in `QuickMindUIA.cs`, the pattern its `tabs` command had
  always used), so a cold first tick is not misread as an empty roster. A
  browser tree is also far larger than an app window's, so the Meet target
  walks with tighter bounds passed from the JS side (`meet.win` markers
  default to 2500 nodes / depth 20 / 700 ms; `nativeWin.js` applies the same
  floor when the markers omit them) — breadth-first, so a cut-off keeps the
  shallow levels whole.

Everything remains fail-open and configuration-driven: a target with no
matching window or process yields `null` and the recording proceeds with
anonymous labels; the Teams/Slack/Meet-on-Windows markers ship empty and are
filled from a live call by the runbook, which now lists per-app dump
commands. Not covered: Zoom, Teams or Slack running *in a browser* (the
targets are the desktop apps' processes), and Meet in Firefox.

## Addendum (2026-09-25): the indicator finds itself; the screen repairs the clusters

Every `speakingClasses` marker above was still `TODO discover` — the class
that lights the active speaker's tile had never been captured from a real
call — so the poller could list participants but never say who was talking,
and every voice stayed `Speaker N`. Two changes:

**1. Self-discovery (`desktop/lib/speakerDiscovery.js`).** The indicator is
identified by its behaviour, not its name. Every driver's sample now carries
*tiles*: per participant, the class tokens on and around the node that names
them (`parse.tileClasses`: the node, six ancestors, the immediate parent's
children — never the grid's other children, so one tile's highlight cannot
leak into another's; Meet's page script and the Windows IA2 dump hand tiles
over as JSON). The recorder, which knows when each channel had voice, scores
every token every 20 s: presence on any far-end tile against far-end voice
(phi), presence on the user's tile against the microphone, how many far-end
tiles carry it at once (exclusivity), and whether it comes and goes at all.
A token with phi ≥ 0.5, exclusivity ≥ 0.6 and ≥ 4 flips over ≥ 45 ticks is
the indicator. On a verdict: the driver switches to it (`setSpeakingClasses`,
`[]` now meaning silence), every earlier tick's `speaking` is rewritten from
the recorded tiles so the whole meeting is nameable, and the class is saved to
`speaker-markers.json` with provenance for the next meeting. When 90 s have
passed with ≥ 20 s of far-end voice, ≥ 30 samples and no lit tile, the
recorder says so once. Windows discovery runs an `ax-dump` every 2.5 s for at
most 8 minutes while no class is configured; Windows was otherwise blind,
because the compact watch line carries no classes.

**2. Fusion before the count (`desktop/lib/speakerFusion.js`).** The screen
used to be consulted only to *name* what the audio had grouped. Now it repairs
the grouping: a cluster whose regions were lit under two names (each ≥ 8 s and
≥ 25 % of its named time) is split; two clusters lit ≥ 80 % under one name are
merged. Applied in the on-device engine's one bounding step, before
`speakerBounds`, live and at stop, on the PCM clock. Unnamed regions stay where
the audio put them.

The manual runbook stays valid as a fallback and as verification; the
discovered class is what it would have written.

## Addendum (2026-10-03): Meet on macOS read nothing; a 1:1 call names itself

Reported: in a Google Meet call on macOS the transcript said "Speaker 1" for
the whole meeting.

**The poll budget dropped every Meet reading.** The driver wrapper and the
poller abandoned any poll slower than 1.5 s, but a Meet reading is an
AppleScript round trip: osascript starts, walks every tab of every browser
window to find the Meet tab, and runs a script in a busy tab. With many tabs
open that passes 1.5 s, and an abandoned poll's result is discarded, so the
observation log stayed empty and nothing could be named. A driver may now
declare `pollTimeoutMs`. `meetMac` declares its AppleScript timeout plus 1 s,
and both the wrapper and the poller honour it. A slow tab now means fewer
samples, never none.

**A refused Apple event is said out loud.** macOS's Automation permission
(error -1743) used to fail with no log and no notice. It now raises its own
notice (System Settings ▸ Privacy & Security ▸ Automation), separate from the
browser's "Allow JavaScript from Apple Events" switch. Other failures, and how
long the first successful reading took, are logged once per meeting.

**The browser switch is one click away.** Safari keeps "Allow JavaScript from
Apple Events" two panes deep: Settings ▸ Developer, which only exists once
Settings ▸ Advanced ▸ "Show features for web developers" is on. A path in a
notice was not enough. The notice now has **Set up**, and Settings ▸
Permissions has the same switch as a row. `lib/safariSetup.js` opens Safari's
Settings, ticks the developer features if needed, opens Developer, and parks
the pointer on the box. A card beside the window points at it
(`lib/pointCoach.js`). QuickMind never ticks that box itself: it is a security
setting, so the click is the user's, as Chrome already insists for its own.
Success is confirmed by Safari actually running a script, not by the
checkbox, and Settings then closes. Anything that fails on the way (Safari in
another language, a changed layout) falls back to the same card with the path
written out, still watching. On Chrome the button runs the existing
View ▸ Developer menu walk. On the Automation notice, it opens that pane.

**One other person, one voice.** The vote needs the "is speaking" marker,
which on Meet must be discovered on the machine first. Until it is, the roster
alone settles the most common case. When the whole meeting's participant list
names exactly one person besides the user, the transcript has exactly one
anonymous voice, and the vote named nothing, that voice gets that name
(`speakerNaming.withSoleRemoteName`). This applies live and at stop. The
user's lines are "Me" and are never candidates. A second listed person or a
second voice disables the rule.

## Addendum (2026-10-19): a 1:1 call names its "others" lines too

When the speaker step returns nothing, the far end is `others`, not one
anonymous voice, so the rule above never fired. Every line stayed "Others",
even in a call whose participant list named exactly one other person. And
when the step's fallback covers only part of a meeting (ADR 0009, addendum of
today), the lines after it are `others` beside a voice the rule did name.

`speakerNaming.othersFromSoleRemote` gives the `others` lines the one other
person's name when the meeting's whole participant list names exactly one
person besides the user AND every far-end line that is not `others` already
carries that name (or there is none). A voice nobody named, or any other
name, on the far end disables it. `nameFromObservations` applies it at stop
for both recorders, and the receipt adds `"others" (N lines)→"Name" (the only
other participant listed)`. `names` stays label → name; only the segments
change.

The rule's one blind spot, as before: the roster is its only witness when no
voice was found at all. Two people speaking from one laptop would both get
that one name. With any voice analysis, a second voice disables it.

## Addendum (2026-10-29): Meet on macOS is read through Accessibility; the call is watched all through

Reported: a tester on a Mac, in Google Meet in Chrome, with "Allow JavaScript
from Apple Events" already on, got a perfect summary and no names, and
nothing on the screen said why.

**One reader for every call, no browser scripting.** Meet on macOS was read by
a script run inside the tab through the browser's AppleScript (`meetMac.js`):
Automation for the browser, plus a developer switch almost nobody turns on,
and a reading slow enough to need its own budget. It is retired. The page is
in the Accessibility tree like any app's window — Chromium's once asked
(`AXManualAccessibility`), WebKit's always — with the same names and the same
HTML classes (`AXDOMClassList`) the Windows reader sees. `meet_mac` is now a
`nativeMac` browser target: every running browser among Chrome, Edge,
Safari, Brave, Arc, Chromium, Vivaldi and Opera is looked at (one
`pgrep -l -x`), the one that showed the call last first. The call is the
window whose title carries the meeting code, or whose page (`AXWebArea`'s
`AXURL`) is at `meet.google.com/abc-defg-hij` — a Safari window titled after
its profile — and the walk starts at that page, never at the browser's front
window. People are named by the rule Windows uses (`More options for <name>`),
the speaking class is discovered the same way. QuickMind asks for no
permission it did not already hold: Accessibility is part of setup.

**The walk runs on its own thread.** Every attribute read is a round trip to
the app's main thread, and a browser page is thousands of elements. On the
main process's thread, which runs every window and the input hook, that froze
QuickMind once a second for a whole meeting. `axCore.js` (the walk, its FFI
and its crash fuse, moved from `nativeMac.js`) runs on a `worker_threads`
thread (`axWorker.js`, hosted by `axHost.js`) — a thread, not a process, so
QuickMind's own Accessibility grant is the one in use. Each element is read in
ONE request (`AXUIElementCopyMultipleAttributeValues`: role, title,
description, value, classes, children) instead of six, every request is
bounded (`AXUIElementSetMessagingTimeout`, 0.5 s), and the thread hands back
the sample, not the tree. A thread that stops answering is replaced; one that
cannot start means walking on the main thread, the old way.

**Run, not only read.** None of the macOS C API exists in CI, so the walk was
pinned by source shape alone. `speaker-ax-core.test.js` now RUNS it: a C
stand-in (`__tests__/fixtures/fakeax/fakeax.c`) implements the same CF/AX
functions with real reference counting and aborts on a use after release, an
over-release, a pointer that is not an object or a C array koffi built wrong;
the walk runs against a browser tree on the main thread and on the real
worker thread, and must leave no object behind.

**Found late is still watched.** The poller started only when the meeting app
was known at Record. Now, with none, `ipc/meeting.js` keeps looking every 3 s
for the rest of the recording (`meetingEyes.lookForMeeting`, the "record it?"
prompt's own detector) and starts the poller the moment it finds the call. The
detector's last witness on the Mac, "which call is the browser holding the mic
in" (`browserCallTabs.js`), no longer asks the browser for its tabs in
AppleScript either: it reads window titles, page addresses and the tab strip
through Accessibility. A call in a tab behind another one still names itself
in the tab strip.

**The meeting page says what QuickMind can see.** A line under the live
meeting header (`meeting:eyes`, `lib/meetingEyes.js`): "Watching Google Meet
in Chrome · 4 people · Dana Ruiz is talking", or why not, with what to do —
Accessibility off (a button to the pane), the call's tab behind another one
("click it"), the browser's window on another desktop. Both drivers keep a
`status()`; the poller sends a change only when the line would change, and
leaves "watching" only after three readings in a row without the call.

**What it cannot do.** A browser exposes only the page it shows, so a call in
a tab behind another one is detected but not read until it is brought to the
front; a window on another Space is invisible to Accessibility. Both are said
on the line. NOT yet measured on a real Mac: the log lines
`[mac-ax] thread started`, `[mac-ax-speakers] AXManualAccessibility for pid …`,
`[speakerPoller] meet_mac: N participant(s): …` and `[meeting] eyes: …` are
the measurement, and the 15-reading snapshot (`ui-dump.json`) is the tree the
rules get fixed from.
