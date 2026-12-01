# ADR 0035: The microphone is ready before the key

Status: accepted (2026-10-29); amended 2026-10-30: the always-open mic is
opt-in, and the cause it worked around is fixed (see the addendum)

## Context

"Sometimes when I hit my hotkey to speak, command or dictation, it doesn't pick
up the first few words. It won't catch the first 1-3 words." Any mic, Mac and
Windows, push-to-talk and hands-free alike: the recording must hold everything
from the moment the key goes down to the moment it comes up.

Since August (commit 66e174aa) the pill opened the mic only when a take
started, and let go of it 3 s after the take. That fixed a real bug: a
pre-warm at launch held the mic for the whole session by accident, because its
release was armed only after a take. The cost was that every take after a pause
started with a closed mic, and the start sound played at once, before the mic
could hear anything.

A loop on the real pill page measured it (`desktop/scripts/voice-edge-probe.js`):
headless Chromium, `mini-strip.html` with a stand-in for main, and a fake mic
whose tone rises 1000 Hz per second, so the pitch of anything captured says when
it was said. The bytes sent towards Deepgram are decoded and read back. Lost
after the key, before this change:

| | lost |
|---|---|
| mic closed, opens in 150 ms, talk at the key | 168–176 ms |
| a single-key push-to-talk (fires 150 ms after the key goes down) | 283–318 ms |
| main busy, the start reaching the pill 400 ms late | 576–577 ms |
| a soft first word (−51 dBFS for 250 ms, the noise gate) | 233–236 ms |
| a Bluetooth headset that takes 1.2 s to open, talk 0.3 s after the key | 928 ms |
| the mic already open (a take within 3 s of the last) | 0 |

Chromium's own processing (echo cancellation, noise suppression, auto gain)
lost nothing at the start through its real capture path (fake capture device
playing a WAV). The end lost nothing either: the 300 ms tail flush covers it.

## Decision

**The mic is kept open between takes, and each take reaches back to its key**
(`desktop/lib/readyMic.js`, used by `floating-btn.js`).

1. **Ready.** The pill opens the mic 1.5 s after launch and keeps it open. A
   press finds it live.
2. **From the key.** The recorder hears the mic through a Web Audio delay line
   in a context that renders to no output device (`sinkId: { type: 'none' }`,
   so it never wakes headphones and a Bluetooth profile change cannot stall
   it). At a press the line is set to how late the press reached the recorder
   (main's key time, plus 30 ms), never further back than the mic has been
   open, at most 600 ms. It is given 40 ms to settle before the recorder starts.
   A recorder started in the same instant caught 10–20 ms of live sound before
   the jump reached its track. The stops wait the 300 ms tail flush plus that
   reach, so the tail after the release is the same 300 ms of speech.
3. **The key's own time.** A solo key held for push-to-talk fires 150 ms after
   it goes down. It now tells main when it went down (`soloKey.js`
   `onFire({ downAt })`), and both hotkeys stamp that time (`shortcuts.js`
   `_pressedAt()`).
4. **No gate.** The RMS noise gate between the mic and the recorder is gone. It
   muted soft first words, and Deepgram does not need it.
5. **The mic you picked.** Settings' choice (`qm_mic_device`) while it is
   plugged in, else the system default. The hotkey used to ignore it and always
   open the default. A different pick (`storage` event), a device change and
   the slow look every 60 s reopen it.
6. **The start sound says "speak" only when something can hear.** With a ready
   mic it plays at once, as before. With one that has to open first, it plays
   once that mic is live.
7. **A take taken back while the mic opened records nothing.** Before, startRec
   went on after the await and recorded behind an idle pill.

**When it is not kept open:** Settings → Microphone → *Keep the microphone
ready* is off (it is on unless turned off; machine-level, never synced), setup
is not finished, the system has not granted the mic (macOS asks TCC, Windows
reads Privacy), or the mic is a **Bluetooth headset**. A headset's open mic
holds it in the call profile, so everything it plays would be call quality.
Its label says what it is without opening it: macOS names the transport
("AirPods Pro (Bluetooth)"), and on Windows a headset's mic is its hands-free
profile ("… Hands-Free AG Audio", "… LE Audio"). Windows 11 often names only
the product ("Headset (WH-1000XM4)"), so wireless-only product lines count
too (AirPods, Galaxy Buds, WH/WF-1000XM, QuietComfort, Jabra Elite…). A wrong
guess costs only the old behaviour; a miss would cost someone's audio. Those
open on the press and close 3 s after the take, as before. Main's music resume releases only a mic
that is not kept ready.

**The end:** after CloseStream, `deepgramStream.finish()` now waits up to 3 s
for Deepgram to close (its last results come first), not 800 ms. The close
normally comes well before, so a normal take is no slower, and it logs how long
it took.

After, on the same loop (two to three runs each):

| | lost after the key |
|---|---|
| ready mic, talk at the key | 0–18 ms (the analysis' own floor at a stream's first frames) |
| speech starting 30, 60 or 100 ms after the key | 0 (9 of 9) |
| speech that began 200 ms before the key | cut at the key (33–58 ms before it kept) |
| single-key push-to-talk, 150 ms | 0–16 ms |
| main 400 ms late | 0 |
| soft first word | 0 |
| release the instant speech ends (both modes) | 0 at the end |
| Bluetooth headset (not kept open), 1.2 s to open | ~920 ms, the start sound now at 1.2 s, when the mic is live |

## Consequences

- **The mic indicator stays on while QuickMind runs** (macOS's orange dot and
  Control Center, Windows' taskbar mic). Nothing is recorded or sent until the
  key: the delay line holds 600 ms, in memory. This reverses the August choice
  on purpose, and the switch is there for anyone who prefers the old way.
- A Bluetooth headset is not exact from the key: physics, not code. Its first
  second is spent switching to the call profile. The start sound now says when
  it is ready instead of saying "speak" into nothing. A user who needs it exact
  can pick a wired or built-in mic.
- A ready mic keeps Chromium's capture and voice processing running: a small
  steady CPU and battery cost.
- Every take's recorder stops later by exactly its reach back: the tail flush
  plus the reach (`_cutAfterMs`), typically 40–90 ms more, about 200 ms for a
  single-key push-to-talk, never more than 600 ms.

## Not yet measured on a real machine

The loop runs Chromium on Linux with a fake mic. The log lines that measure it
on a Mac or a PC:
- `[mic] ready (launch)` / `[mic] open: "<device>"` / `[mic] released … (a Bluetooth headset …)`
- `[dictation] live from the key (reached back Nms, "<device>" ready)`, or
  `deaf window Nms — "<device>" was not open at the key`
- `[deepgram-stream] last words in Nms after CloseStream`

## Addendum (2026-10-30): open on the press, with main out of the way

Shipped with the mic kept open, the macOS menu bar showed the orange mic dot
all day. "this actually cheap win. Wispr flow doesnt have this, and they do it
perfectly. it is not always on. only when i enable it." So the default is
Wispr Flow's again: the mic opens on the press and closes 3 s after the take.
*Keep the microphone ready* stays, off unless turned on (`readyPolicy` keeps
only on `enabled === true`). (Later the same day the switch itself was removed
from Settings, "not needed": main reports it off whatever was saved, so the
keep-open path is in the code but nothing turns it on.)

That raised the question this ADR had skipped: why did the open lose 1–3
words on the user's Mac, when a mic opens in tens of ms? **A renderer's
getUserMedia waits on Electron's main thread**, to be granted and again to
start. Measured in a real Electron 43 under Xvfb with Chromium's fake capture
device:

| main blocked after the start went out | mic open after the press |
|---|---|
| 0 ms | 4–5 ms |
| 300 ms | 304–306 ms |
| 800 ms | 804–807 ms |
| 800 ms, but only after main granted the mic | 804–805 ms |

The same with or without QuickMind's permission handler. And main was blocked
right then on every press: `triggerFloatingPill` read the text before the
caret on `setImmediate` (`lib/macSelection.js` `textBeforeCaret`, synchronous
Accessibility on main with no timeout, and Chrome builds a page's whole tree the
first time it is asked) and paused the music. A command also started the screen
read, the selection read and the strip, and a click on the pill did the field
read and the pause before it even sent the start. Whatever those took, the mic
opened that much later, after the start sound. That is why it came and went with
the app in front.

**`lib/micFirst.js`** holds that work until the pill says its mic is open
(`pill-mic-live`, sent the moment getUserMedia resolves), or 2.5 s if it never
says. A take that did not happen drops it: a refused start, a mic that failed,
or a take ended before its mic opened (`floating-pill-idle`), so nothing pauses
the music for a recording that is not there. Held: the field read and the media
pause (every hotkey and click), and for a command the strip's expansion, the
screen capture, the selection read and Windows' editability probe. The pill asks
for the mic before anything else it sends main, opens it without listing devices
first (that waits on main too), and asks for the Deepgram socket only once the
mic is open (`deepgram:start` runs on main).

`desktop/scripts/mic-open-probe.js` runs both orders in Electron with the real
`lib/micFirst.js`, main blocked 600 ms after each press: the old order opened the
mic 604–605 ms after the press, the new one 4–5 ms after. On a Mac,
`npx electron scripts/mic-open-probe.js` measures the real microphone.

The voice loop, default settings (the mic opens on the press, main free):

| | lost after the key |
|---|---|
| a mic that opens in 20 ms, speech 150 ms after the key | 0 |
| the same, speech exactly on the key | 35–36 ms |
| a mic that opens in 150 ms, speech 300 ms after the key | 0 |
| soft first word, slow socket | 0 |
| release the instant speech ends (both modes) | 0 at the end |
| Bluetooth headset, 1.2 s to open | ~920 ms, the start sound at 1.2 s |

The start sound plays the moment the mic is live (33–37 ms after the key with
that 20 ms mic), so it never says "speak" into nothing. Kept from the original
decision: no gate, the mic picked in Settings, the key-down time for a solo key,
the 3 s wait for Deepgram's last words, and the delay line. That still reaches a
take back to the key whenever the mic is already open: within 3 s of the last
take, or with the setting on.

Not fixed here: QuickDot's selection reads (`ipc/magicDot.js`) are synchronous
Accessibility calls on main too, at the moment text is selected. Selecting text
and pressing a hotkey within the read's time still delays that press's mic. The
lasting fix is running those reads on a worker thread, as the meeting reader
does (`lib/axHost.js`).

The log line on a real machine: `[dictation] live Nms after the key (… opened on
the press)`, or `deaf window Nms` when the mic took over 150 ms; and
`[mic-first] running N job(s), Nms after the press: the mic is open`.

## Addendum 2 (2026-10-30): the music stops at the press

On the user's Mac, with the addendum above: "it seems to be an issue when it
tried to pause music. It won't pick up audio asap. But if there is no audio to
pause, it's perfect." The pause had gone behind `lib/micFirst.js` with the rest
of the press work, after the field read: the mic opened, the Accessibility read
of the field ran, and only then did the pause launch its `osascript` to
Spotify, a few hundred ms more. Spotify played into the first words for half a
second to a second. With no music, none of that is in the way.

The pause never needed to wait. On main it is one CoreAudio read of who is
playing (`lib/macMic.js` `getActiveOutputApps`, a millisecond or two) and a
helper launched; the Apple Event to Spotify runs in that helper. So it starts at
the press, beside the mic, on every way a take starts (the hotkeys in
`lib/shortcuts.js`, the pill's clicks in `ipc/pill.js`; a command started from
the pill pauses before its selection read). The field read and a command's
reads still wait for the mic. A take that never starts goes idle, and the idle
resumes the music; a start the pill refused can only come while another take
is busy, whose idle resumes it.

A second way music made it worse: the end of every take with music let go of
the mic at once (`pill-release-mic`), so AirPods could return to full quality
before the music resumed. That ran for speakers too, so a quick second take
found the mic closed, where without music it stays open 3 s and the take
reaches back to the key. Now the mic lets go early only for headphones in their
headset profile (`lib/mediaPause.js` `inHeadsetMode`), or when the output cannot
be read.

Not yet measured on a real Mac: `[media] music paused N ms after the press` is
the line. If that stays over about 300 ms, the next step is a resident helper
that keeps Spotify's scripting connection open instead of launching
`osascript` for each pause.

## Addendum 3 (2026-10-30): the built-in mic by default

Measured on the user's Mac with addendum 2 in: `music paused 510 ms` and
`285 ms after the press`. Still "a second and a half until it hears me". The
same log said why: the mic was "Default - AirPods (Bluetooth)", open 567 and
294 ms after the key, and after each take "AirPods Pro back to full quality
(24 kHz → 48 kHz) after 2955 ms". Opening a headset's mic moves it to its call
profile: the music in it drops to phone quality, the mic answers late and
silent, and the headset takes about 3 s to switch back. With no music, none of
that is audible, which is why only music made it slow. With the built-in mic
the same Mac opened it 292–368 ms after the key (a tap fires on its release),
paused the music in 259–337 ms and resumed it at once; with the AirPods mic
picked, one take waited 1,573 ms while they switched back from the last.

So, as Wispr Flow does it ("Built-in mic (recommended)" first, "Auto-detect"
from the computer's settings, a warning on AirPods), Settings → Microphone
(`qm_mic_device`) means:

| value | choice | dictation and commands use |
|---|---|---|
| `''` (never picked) | Built-in mic (recommended) | the computer's own mic, whatever the system default is |
| `'auto'` | Auto-detect (…) | the computer's own setting, a headset too |
| a device id | that mic | it while plugged in, else the built-in, else the default |

The computer's own mic is `(Built-in)` on macOS or a `Microphone Array` on a
Windows laptop, never an alias, a headset or a virtual device (which would
record silence); with none (a desktop Mac, a closed lid) every choice falls to
the system default. The rule lives in `lib/readyMic.js` `targetMic` for the
pill's hotkey take, which opens the mic by id without listing devices (the
background look at launch, on device changes and every 60 s finds it), and in
`src/shared/mic.js` `acquireMic` for the strip's mic, the chat's and meetings;
`src/shared/mic-watch.js` keeps the same rules, held equal by
`mic-watch.test.js`. A meeting follows the computer's setting unless a mic is
picked: the call app already holds the headset's mic, so opening another would
only add the room. The picker lists "Built-in mic (recommended)", "Auto-detect
(<the system default>)" and every other mic, marks a Bluetooth headset with ⚠,
and says why under the label; the menu bar's Microphone menu offers the same
choices; the new-mic watcher neither offers nor "follows" a headset while the
computer has its own mic, except on Auto-detect.

Not yet run on a real Mac: `[mic] open: "MacBook Pro Microphone (Built-in)"
(built-in, recommended; "AirPods …" stays in music quality)` and `[dictation]
live Nms after the key` are the lines.
