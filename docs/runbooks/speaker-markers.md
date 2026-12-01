# Runbook — discovering the speaker-attribution UI markers (Zoom, Teams, Slack huddles, Google Meet)

QuickMind names the far-end voices in a meeting by watching what the meeting
app itself shows (ADR 0012): the participant list and the active-speaker
highlight, sampled about once a second and voted against the diarized audio.
The pieces that identify those elements in each app's UI cannot be known from
the repository — they are hashed class names and roles that change with the
app's version — so they live in **configuration**, and this runbook is how
you find them from a live call.

Nothing here is required for recording. Until markers are set, the poller
runs in heuristic mode and, when it cannot read the speaking indicator,
records `speaking: null` ("indicator unavailable") and the transcript keeps
`Speaker N` labels — exactly today's behaviour.

## 0. Where things are

| What | Where |
|---|---|
| Per-meeting observation log (always written) | `<userData>/speaker-observations/<start>.ndjson` |
| Discovery dump (only with `QM_SPEAKER_DUMP=1`) | `<userData>/speaker-observations/dump-<ts>.json` |
| The same snapshot, taken by itself once a meeting window has named nobody for 15 readings | `<userData>/meeting-diagnostics/<start>/ui-dump.json` |
| Marker overrides (you create this) | `<userData>/speaker-markers.json` |
| Defaults + schema | `desktop/lib/speakerMarkers.js` (`DEFAULT_MARKERS`) |
| Which window/process each app is read from | `desktop/lib/speakerDrivers/targets.js` (`TARGETS`) |
| Receipts in the app log | `[speakerPoller] …`, `[localMeeting] speaker names …` |

### The targets

Zoom, Teams (new Teams is WebView2, classic is Electron), Slack and a browser
showing Meet all render the call in **embedded Chromium**, so one UIA walk
(Windows, with IAccessible2 `class` attributes) and one Accessibility-API walk
(macOS, with `AXDOMClassList`) read all of them. What differs per app is only
how the window/process is found and which markers apply:

| App (`detectMeetingApp`) | Windows target | macOS target | `source` | markers key |
|---|---|---|---|---|
| Zoom | `zoom.exe` window with an in-call title ("Zoom Meeting"/"Zoom Webinar") | process `zoom.us` | `zoom_win` / `zoom_mac` | `zoom` |
| Microsoft Teams | `ms-teams.exe` (new) or `Teams.exe` (classic) window with an in-call title (meeting/call) | process `MSTeams` (new) or `Microsoft Teams` (classic) | `teams_win` / `teams_mac` | `teams` |
| Slack Huddle | `slack.exe` window with "huddle" in the title | process `Slack` | `slack_win` / `slack_mac` | `slack` |
| Google Meet | Chromium-family **browser window** (`chrome`, `msedge`, `brave`, `vivaldi`, `opera`, `chromium`) whose title carries the 3-4-3 meeting code (`Meet - abc-defg-hij`) — Firefox excluded (Gecko tree) | the **page** of a browser window (`Google Chrome`, `Microsoft Edge`, `Safari`, `Brave Browser`, `Arc`, `Chromium`, `Vivaldi`, `Opera` — every one running is looked at) whose title carries the code or whose page is at `meet.google.com/abc-defg-hij`; read through Accessibility like an app, no AppleScript | `meet_win` / `meet_mac` | `meet` |

The in-call title test is `meetingCapture.isInCallTitle` — the same predicate
that starts and auto-stops a recording — imported, not copied. For Meet on
Windows the meeting code in the title also guarantees the Meet tab is the
window's *active* tab, which is the only tab Chromium exposes in its tree.
`windowTitleRegex` (both platforms) and `processNames` (macOS) in
`speaker-markers.json` override these rules for a localised title or a
renamed executable; leave them unset otherwise.

`<userData>` is Electron's per-user app-data directory: on Windows
`%APPDATA%\QuickMind`, on macOS `~/Library/Application Support/QuickMind`
(the dev build may use a `-dev` suffixed name — check the app log's first
lines for the path).

## 1. Windows — rebuild the UIA helper first

The new commands live in `desktop/native/uia/QuickMindUIA.cs`; the `.exe` is
not checked in. On a Windows machine:

```
cd desktop
npm run build:uia        # or just `npm start`, which rebuilds when the source changed
```

An old helper answers the new commands with nothing, and the driver treats
that as "unavailable" — so if the log says `indicator unavailable` on the very
first tick, check the helper was rebuilt.

## 2. Capture a discovery dump during a real call

1. Start the app with the dump switch set, then join the call and press
   Record as usual:
   - Windows (PowerShell): `$env:QM_SPEAKER_DUMP=1; npm start` (from `desktop/`)
   - macOS: `QM_SPEAKER_DUMP=1 npm start`
2. Get two or three people to talk for a minute. About ten seconds into the
   recording the poller writes `dump-<ts>.json`; stop the recording normally
   and the `.ndjson` is written next to it.
3. Turn the switch off again — the dump is a bounded snapshot of the meeting
   window's accessibility tree (participant names, chat text on screen), so
   it is opt-in on purpose.

When the drivers find **nobody** at all (`speaker observations: N sample(s), 0
participant(s)`), there is often no need for the switch: after 15 readings
with nobody in them the poller takes one snapshot by itself and the meeting's
diagnostics keep it as `ui-dump.json` (`AUTO_DUMP_AFTER` in
`speakerPoller.js`). It stays on the machine with the rest of that bundle.
That is how the Meet-on-Windows rule gets checked against a real call: Meet's
tiles are not list items, so `meet.win` reads each tile's
`More options for <name>` button (`participantNameRegex`), with the People
panel's rows counted beside it.

You can also run the helper by hand while a call is up, which is faster when
iterating. The target is `pid:<pid>` — the helper reads that process's main
window; find the pid with `Get-Process` (PowerShell):

```
# Windows — pick the app's pid
Get-Process zoom     | Select-Object Id      # Zoom
Get-Process ms-teams | Select-Object Id      # new Teams   (classic: Get-Process Teams)
Get-Process slack    | Select-Object Id      # Slack — several; try each, or use the title form below
Get-Process chrome   | Select-Object Id      # Meet — several; use the TITLE form below instead

# dump the UIA tree, then the IA2 tree with classes (two JSON lines)
native\uia\QuickMindUIA.exe ax-dump "pid:<pid>" 1500 12   > dump.json
# one speaker sample with trial markers
native\uia\QuickMindUIA.exe speakers "pid:<pid>" "<speakingRegex>" "<mutedRegex>" "<class1,class2>"
```

For a multi-process app the main window may belong to a pid you did not pick;
the helper also accepts a **title regex** as the target and takes the largest
matching top-level window — the right tool for Meet on Windows, where the
target is the browser window with the meeting code in its title, and handy
for Slack:

```
native\uia\QuickMindUIA.exe ax-dump "Meet - [a-z]{3}-[a-z]{4}-[a-z]{3}" 2500 20 > dump.json
native\uia\QuickMindUIA.exe ax-dump "huddle" 1500 12 > dump.json
```

(Use the deeper bounds for a browser window: a page tree is much larger than
an app's meeting window, and the tiles sit well below the document node. The
`meet.win` markers default to `maxNodes 2500, maxDepth 20, budgetMs 700` for
the same reason.) The Meet tab must be the window's active tab — Chromium
exposes only that one — and the helper wakes Chromium's lazily built tree
before it walks, so the first `ax-dump` of a browser window takes a moment
longer.

macOS has no by-hand command; use the in-app dump. The AX driver finds the
process with `pgrep -x <name>` over the names in the target table (Teams
tries `MSTeams`, then `Microsoft Teams`; a browser target asks one `pgrep -l -x`
for all its browsers). The walk runs on QuickMind's own reader thread
(`axHost.js`), never on the app's main thread. For Meet the dump starts at the
call's page (the `AXWebArea`), not the browser window; the call's tab must be
the one its window shows — a browser exposes only that page — and the meeting
page's live line says so when it is not (`behind another tab`).

## 3. Read the dump

Open `dump.json`. Each node is
`{ name, className, automationId, controlType, depth, ia2Class? }` on Windows,
`{ role, title, description, value, domClasses, depth }` on macOS, or
`{ tag, classes, ariaLabel, dataAttrs, text }` for Meet on macOS.

Find, in this order:

1. **The participant names.** Search for a name you know is in the call. Note
   the node's role/controlType and any parent pattern (a participants/people
   panel is usually a list of items whose accessible name starts with the
   person's name and continues with state text such as mute status; the
   video tiles carry the name too). The heuristic default —
   `participantControlTypes: ['ListItem']` on Windows, `participantRoles:
   ['AXRow', 'AXCell']` on macOS — is a starting point for every app; the
   dump tells you what the app really uses.
2. **The active-speaker marker.** Have one person talk and take a second dump
   (`speakers` by hand, or two `ax-dump`s). The node that differs between
   "speaking" and "not speaking" is the marker. It is one of:
   - a **class** that appears only on the speaking tile (`ia2Class` on
     Windows, `domClasses` on macOS, `classes` for Meet) — this is what the
     competitor pins (`markerClasses`); or
   - **state text in the accessible name** ("… is speaking", "… talking",
     "Active speaker") — a regex on the name; or
   - for Meet, an `aria-label` on the tile.
3. **Self.** How the app marks you: Zoom appends "(Me)"/"(Host, me)" to your
   entry; Teams and Slack are expected to append "(You)"/"(you)"; Meet labels
   the self tile "You". The shared default list (`me`, `you`, `myself`,
   case-insensitive) handles all of those; confirm the spelling in the dump
   and put anything different (a localised "(moi)") in that app's
   `selfMarkers`. Role suffixes such as Teams' "(Guest)"/"(Organizer)" or
   Zoom's "(Host)" are stripped without marking self.

## 4. Write `speaker-markers.json`

Only the keys you set are overridden; everything else keeps the default. One
top-level key per app (`zoom`, `teams`, `slack`, `meet`), `win`/`mac` under
each; an app you have not discovered yet needs no entry.

```json
{
  "zoom": {
    "win": {
      "speakingClasses": ["kssMZb"],
      "speakingNameRegex": "\\b(is speaking|talking)\\b",
      "mutedNameRegex": "\\bmuted\\b"
    },
    "mac": {
      "speakingClasses": ["kssMZb"]
    }
  },
  "teams": {
    "win": {
      "speakingClasses": ["<class from the dump>"],
      "windowTitleRegex": "besprechung|anruf"
    },
    "mac": {
      "processNames": ["MSTeams"]
    }
  },
  "slack": {
    "win": { "speakingNameRegex": "^(.+?) is speaking$" }
  },
  "meet": {
    "win": {
      "speakingClasses": ["<class from the dump>"],
      "maxDepth": 24
    },
    "mac": {
      "speakingClasses": ["<class from the dump>"]
    }
  }
}
```

`windowTitleRegex` and `processNames` are only for a localised title or a
renamed executable — unset, the target table's rules apply. Regexes are JSON
strings (double the backslashes). A malformed file is logged once at meeting
start and ignored — it can never break a recording.

## 5. Verify

Record a short call again (no dump switch needed). In the app log:

- `[speakerPoller] zoom_win: 4 participant(s): …` — the roster was read (the
  source tag names the target: `teams_win`, `slack_mac`, `meet_win`, …).
- `[speakerPoller] speaking indicator readable` — the marker matched.
- At stop: `[localMeeting] speaker names from the meeting UI: Speaker 1→"Drew
  Bates" (41.2s/43.0s), Speaker 2→"Edgar Forero" (…)` — names were voted in.
  A label that stays anonymous prints why (`unnamed (1.1s under 2.0s)`).

The saved meeting shows the names; the live transcript flips from
`Speaker N` to names as evidence accumulates.

## 6. Diagnosing a wrong name

Open the meeting's `.ndjson` next to the transcript. Each `obs` row says who
the app showed speaking at that moment; each transcript segment carries its
times. A wrong attribution is one of three things, and the two files tell
you which:

- the **marker** was wrong (the `obs` rows show the wrong person speaking
  while you can hear the right one) → back to step 3;
- the **audio clustering** merged two people (one `Speaker N` label whose
  segments alternate between two names in the `obs` rows) → that is ADR
  0009's territory, the vote will refuse to name it (ratio < 0.6), and the
  receipt says so;
- the **clock** drifted (every attribution is shifted one turn late/early) →
  the stop receipt prints the anchor used (`anchor=far-pcm` / `helper-epoch`
  / `none`); `none` means the recorder had no capture anchor and fell back to
  wall time — report it with the log.

## 7. What is still not covered

- **Zoom on the web.** A browser tab titled "Zoom Meeting" is detected as
  Zoom, but the Zoom target reads a `zoom.exe` window only, so it stays inert.
  (Adding a browser target for it would follow the Meet-on-Windows pattern.)
- **Teams / Slack in a browser.** Same: the targets are the desktop apps'
  processes. A Teams meeting in Chrome is not read.
- **Meet in Firefox** on Windows — excluded on purpose; Gecko's tree is not
  Chromium's.
- **Per-app markers.** Everything app-specific for Teams, Slack and Meet on
  Windows is `TODO discover` — the drivers run in heuristic mode (roster from
  list items, `speaking: null`) until a dump from a real call fills the
  markers in. The Teams and Slack window/roster shapes have not been
  dump-verified yet; the process names and title rules are the table's best
  knowledge and are overridable.

## 8. Discovery is automatic now (2026-09-25)

The speaking class no longer has to be found by hand. During a recording the
drivers report each participant's tile classes, and the recorder correlates
them with the audio (`desktop/lib/speakerDiscovery.js`). When it finds the
indicator it applies it for the rest of the meeting, relabels the ticks before
it, and writes it into `speaker-markers.json` (`speakingClasses`, plus a
`discovered` block with the score) — the same file this runbook describes.
Receipts: `[speakerPoller] speaking indicator discovered: class "…"`, and,
when it cannot find one, `[localMeeting] the meeting window shows nobody
speaking while the far end has Ns of voice …`. The manual dump remains the
tool when that line appears: it shows what the tree actually exposes.
