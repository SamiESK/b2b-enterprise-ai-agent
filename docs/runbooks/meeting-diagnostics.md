# Meeting diagnostics — explaining a bad transcript after the fact

Every recorded meeting leaves a folder on the machine that recorded it:

```
<userData>/meeting-diagnostics/<startedAt>/
```

(`<userData>` is `~/Library/Application Support/QuickMind` on macOS,
`%APPDATA%\QuickMind` on Windows.) Kept 30 days; the audio 7. Nothing in it
leaves the machine unless the user sends it. `lib/meetingDiagnostics.js`.

Why: `quickmind.log` is wiped at 500 KB, so a two-person call saved as twelve
attendees could not be explained a day later. Every diarization bug in ADR 0009
was found from the speaker pass's own trace or by replaying the far-end audio.

## What is in it

| file | what | read it for |
|---|---|---|
| `meta.json` | engine, app, versions, permissions, the recorder's stats, `labels` (lines and seconds per label of the saved transcript), `meetingId` | **start here.** Twelve labels with nine under three seconds is a diagnosis in itself |
| `diag.log` | every meeting / diarizer / poller line the main process logged during the recording | the clustering trace (`merge m7+m2 r1.22 (d0.312 noise 0.089/0.256 …)`), the echo gate, `clocks at stop`, the naming receipt |
| `observations.ndjson` | the screen poller's samples (ADR 0012): participants, who was shown speaking, once a second | whether the screen witness saw anything at all |
| `far-end.pcm` | the far-end audio, 16 kHz mono s16le — always kept, pruned after 7 days (not a setting, by decision) | replay: `node transcribe.js --file far-end.pcm` from `native/whisper-transcriber/`, or the diarizer sidecar, with the exact bytes the meeting ran on |
| `resources.json` | what the meeting cost the machine, from Record to the saved notes: every 15 s while recording, every 3 s after End — memory headroom (`memAvailablePct` and swap on macOS, `availMB` on Linux, `freeMB` everywhere), QuickMind's own processes, and each helper (`transcriber`, `diarizer:live`, `diarizer:final`; not on Windows) | **a slow or frozen processing** — see below |
| `clock.json` | how the meeting's clocks were joined: engine, the helper's epoch, where the far-end audio starts on the segment clock, the whisper engine's wall→audio anchors | `scripts/eval-speakers.js replay` reads it to put the bundle back on the clock it ran on |

## Getting one from a user

Meeting → **Report a problem**. It zips the bundle next to the folder and opens
it in Finder / Explorer; the user sends the zip. It works for meetings recorded
in the last 30 days, on that machine, with a build that has this feature.

## Reading an over-counted meeting

1. `meta.json` → `labels`. How many labels carry real speech (say ≥ 8 s and
   more than one line)? Everything else is a phantom: a cough, a chime, a
   region the boundary pass cut too fine.
2. `diag.log` → `diarization → N far-end speaker(s) from R regions`. R ≫ N
   means the boundary pass over-cut (expected); N ≫ people means the count
   estimator accepted phantoms — the merge/demote lines say why each survived.
3. `observations.ndjson` → `participants`. If the roster is there, the count
   has an upper bound the code did not use (Phase 2).
4. `far-end.pcm` present → replay it with a candidate fix before shipping the
   fix.

## Reading a slow or frozen processing

"It took forever after I pressed End" and "the Mac froze while it processed"
start at one line in `diag.log`, logged when the notes are saved:

```
[meeting] processing took 368.2s: speaker poller 0.2s, transcriber drain 3.1s,
  diarization 352.0s (final pass: 38 min of audio, cpu 396.0s, peak 957 MB;
  7 live passes, longest 120.0s, peak 900 MB), naming 0.1s, audit 0.1s,
  notes 12.4s · after End: memory available 31% at lowest, swap 2.1 GB,
  QuickMind 850 MB, diarizer (final) 957 MB, transcriber 120 MB
```

The same numbers are in `meta.json`: `processing` (the whole wait and each
step, with the recorder's own `stats.timeline`), `stats.diarizationRuns` (every
diarizer pass, live and final, with its CPU time and peak memory, and whether it
was killed by its time limit or by End), and `resources` (the lowest memory
headroom and the peaks, before and after End). `resources.json` has the samples
over time. Each diarizer pass also logs its own line:
`[localMeeting] diarizer final pass: 38 min of audio in 352.0s, cpu 396.0s,
peak 957 MB (by step: audio 270, boundaries 957, split 957, embed 957, cluster 957), 574 regions`.
The peak after each step only rises; the step where it jumps is the one that
set it. With chunked diarization (ADR 0026: on by default since 2026-10-20,
`QM_DIARIZE_CHUNKED=0` turns it off), the
meeting's passes are `diarizer chunk pass: 1.8 min of audio …` lines, one per
90 s of the meeting, and the final pass reads only the last stretch. A chunk
line ends `(efficiency cores)` on macOS while the chunks keep up with the
meeting (`(below normal priority)` on Windows and Linux) and `(full speed)`
while they catch up; the final one is always full speed. During the meeting a
chunk runs the boundary model and the voiceprints on one thread each (two
voiceprint threads while catching up); the final chunk, which the user waits
on, uses half the cores, two to four (ADR 0026, Phase 5). The chunks' store of
voiceprints is deleted with the audio and is never in the bundle.

1. **Which step took the time?** `diarization` is the usual answer on a long
   meeting; `transcriber drain` is the speech engine catching up with audio it
   had fallen behind on (`force-stopped` means it never caught up).
2. **Was the machine short of memory?** On macOS, memory available near 10% or
   below, or swap in the GB, is memory pressure: everything slows down, not
   just QuickMind. Compare with `diarizer (final)` and `QuickMind` to see how
   much was ours.
3. **Was a pass killed?** `killed (timeout)` on the final pass means the speaker
   step returned nothing. The last live pass then stands in for the lines inside
   the audio it read: `diarization → … — the final pass returned nothing, so from
   the last live pass, which read the first N min; M far-end line(s) after that
   stay "others"`, and `meta.json` has `stats.diarization.source: "live"`. With
   no live pass (a short meeting), every far-end line stays "Others" unless the
   screen names it. `count out of time` means the clusterer hit its own deadline
   and answered with what it had (ADR 0009, 2026-10-19 addenda).
4. **Did a step fail?** `meta.json` → `stats.stepFailures` lists every step
   after End that threw and was skipped (`{ step, error, count }`), and
   `diag.log` has `[localMeeting] <step> failed — kept what the step before it
   had: <error>`. The transcript went on without that step (ADR 0009,
   2026-10-19 addenda); a meeting is no longer lost to one.
5. **Replay it.** With `far-end.pcm` still there (7 days):
   `node scripts/eval-speakers.js replay <bundle>` runs it through today's code
   and prints the cost and every line whose speaker changed
   (`docs/runbooks/speaker-eval.md`).

## Fixing a meeting's speakers after the fact

`node scripts/reidentify-speakers.js` (from `desktop`) runs today's speaker
pass again on the newest meeting whose audio is still kept, or on a bundle you
name. It then writes the names it finds into the saved transcript, through the
same server route as the meeting view's speaker fix. It names only lines that
are "Others" or "Speaker N"; a name already there stays (a hand fix always;
`--replace-named` changes the others). It asks before writing. `--dry-run`
only says what would change, and `--resummarize` rewrites the notes with the
new names. It signs in with the QuickMind email and password (asked in the
terminal, never shown or stored), or takes `QM_TOKEN`. It keeps the Mac awake
while it runs.
