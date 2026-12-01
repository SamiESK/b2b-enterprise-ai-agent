# ADR 0026 — Chunked diarization: the meeting is read once, as it arrives

Status: on by default (2026-10-20; built 2026-10-19). `QM_DIARIZE_CHUNKED=0`
turns it off, and the meeting is then read whole after End, as before
(ADR 0009). The last addendum says why it went on.

## Context

On-device meetings found their speakers with one pass over the whole far-end
recording after End (ADR 0009), and the live view re-ran that pass on the whole
recording so far, again and again, each run longer than the last. A 38-minute,
five-person meeting showed what that costs:

- eight live passes during the call, about 10 minutes of work, the last one
  5.3 minutes on 25 minutes of audio;
- after End, one more pass over all 38 minutes. On a Mac short of memory, it
  ran at a third of its pace and was killed at its 23-minute limit, while the
  Mac froze;
- a replay of the same audio on that Mac, idle: 415 s and a 3.3 GB peak.

Phase 2 (ADR 0009 addenda) keeps the voices of the last live pass when the final
one fails, and the speaker pass frees what it measures. Neither changes the
shape: all the work is still after End, and it still grows with the meeting.

## Decision

Read each stretch of the far-end audio once, while the meeting runs, in a
short-lived process per stretch. Keep a few kB per region, and leave End only
the last stretch and the grouping.

**A chunk** owns 90 s of the far-end file (`CHUNK_SEC`) and reads 10 s either
side (`CHUNK_OVERLAP_SEC`), so the boundary model, which works in 10 s windows,
has context at both edges of what the chunk keeps. It runs the same sidecar as
the whole-file pass (`diarize-audio.js`, mode `chunk`), with the same rules:

1. The boundary pass on its window. Its regions are clipped to the stretch it
   owns. A region still running at the end of the stretch is **pending**: the
   next chunk joins it to its own first region when that one starts at the edge,
   so a monologue across chunks stays one region (`chunk-diarize.js`: `clipToOwn`,
   `stitch`).
2. Each committed region's voiceprints (whole and halves) and its turn-recovery
   curve go into the meeting's **store**, a JSON-lines file beside the far-end
   audio. Voiceprints are Float32 in base64. They are measured the same way as in
   the whole-file pass, on the same file samples (`embedSpan`, `unitFor`,
   `contrastCurve`).
3. The meeting so far, over the whole store: the turn cuts against every curve
   in it (`cutsFromCurves`, region-split.js; the same-voice scale is a median,
   so it needs them all), the cut pieces embedded once (the store keeps them),
   then the count and the labels (`labelRegions`). That answer relabels the live
   view and is the newest live answer (the fallback of ADR 0009, Phase 2).

**The recorder** (`localMeetingStream.js`) looks every 5 s for a whole new
stretch of audio and runs one chunk at a time. That uses the live tick's busy
flag, timer and child, so End cancels a running chunk the way it cancelled a
live pass. At End, the final chunk reads from the frontier to the end of the
file and answers for the whole meeting. If the final chunk fails, the last
chunk's answer stands in for it (Phase 2), and it now covers all but the last
90 s. Three failures in a row on one stretch stop the chunks, and End reads the
meeting whole, as before. A fresh far-end file (the whisper fallback re-arms
the tee) starts the chunks over on it. The store is deleted with the audio,
bundle or not, because it holds voiceprints.

## What was measured

On this repo's 4-core Linux machine, with the app's own models:

| meeting | whole-file pass after End | chunked: End | chunked: each chunk, during the meeting |
|---|---|---|---|
| 5 min, four voices | 46.6 s, 326 MB | 5.4 s, 259 MB | ≤ 16 s, 278 MB |
| 20 min, the same voices tiled | ≈185 s, 590 MB | 4.9 s, 215 MB | ≤ 17 s, 283 MB |
| 20 min of 30–60 s monologues | ≈370 s, 912 MB | 17.5 s, 845 MB | ≤ 40 s, 860 MB |

**What End costs no longer grows with the meeting.** A chunk's memory lasts
only as long as the chunk. On long monologues it is still the speech model's
memory for the longest input it measures (ADR 0009, third 2026-10-19 addendum),
up to 60 s of audio.

**The labels are not identical.** The boundary model groups its 10 s windows
before it reports boundaries, and a chunk groups its own 110 s where the
whole-file pass grouped the meeting. Some boundaries move (8% on the five-minute
meeting, 2% on the tiled 20 minutes), and that moves the voice centroids a
little. A short region (under ~1.5 s) is a follower: it
takes the nearest centroid, and one that sits nearly halfway between two voices
flips. On the five-minute meeting, the two paths gave 74 of 80 lines the same
speaker. All six that differed are 0.7–1.2 s long. On the 20-minute tiled clip,
96.6% of speech time agrees; on the monologues, 100%.

**Which side is right is not known yet.** The replay bundle's "truth" turned out
to be the whole-file pass's own output (it was built from it in Phase 0), so
agreeing with it is not accuracy. As a scale for what "different" means: the
whole-file pass run on the same audio cut 10 s short flips 3 short lines of its
own (97.4% of speech time agrees); cut 5 s short, none. Hand-labelled meetings
(AMI) cannot be fetched from this environment. The check that decides is the
user's own meetings, replayed both ways, with every differing line listened to.

## Consequences

- End takes seconds instead of minutes, at any length. The live view updates
  once per stretch instead of at a rate that slows as the meeting grows.
- During the meeting, a chunk costs about 0.2 s per second of audio (0.45 s on
  long monologues), much like the old live passes on average. It never runs
  past the stretch it owns.
- Short, borderline lines can get a different speaker than the whole-file pass
  gives them. A follow-up worth making in both paths: mark a short line whose
  voice is nearly as close to a second speaker as to its own as unsure ("?"),
  instead of guessing.
- `scripts/eval-speakers.js replay --chunked` runs a saved meeting through the
  chunked path, and `--compare` runs both paths and lists every line whose speaker
  differs. Tests: `chunked-diarization.test.js` (the stitching, the store, cut
  decisions from saved curves identical to the whole-file split, the recorder's
  chunks with a fake sidecar).

## Addendum (2026-10-19): out of the user's way (Phase 4)

**Where a chunk runs.** On macOS a chunk during the meeting runs at background
QoS (`taskpolicy -b`): the efficiency cores only, with its disk reads
throttled. On an M1 those cores are about a third as fast, which is still
enough to keep up with the audio, and the chunk can no longer take a fast core
from the meeting app or from what the user is doing. When the chunks fall
behind (more than two stretches of audio waiting), the next one runs at full
speed until they have caught up. The final chunk, which the user waits on,
runs at full priority. Windows, Linux and the whole-file pass keep the below-normal
priority every pass has always had. A dev build's bare `node` is resolved on
PATH before it is handed to taskpolicy. Each pass's line in diag.log says
where it ran (`(efficiency cores)`, `(full speed)`).

**Long turns in pieces.** A chunk measures a span longer than 10 s as equal
pieces of at most 10 s and averages their unit voiceprints
(`CHUNK_PIECE_SEC`; the whole-file pass keeps one input per span).
onnxruntime keeps memory sized to the longest input it has measured, so this
bounds a chunk's memory whatever the meeting's longest turn. Measured with the
app's models on this repo's Linux machine:

| chunk peak | no pieces | 20 s pieces | 10 s pieces |
|---|---|---|---|
| 5 min of 30–60 s monologues | 890 MB | 658 MB | **357 MB** |
| 5 min of conversation | 279 MB | — | 279 MB |

Every label was the same with and without pieces, on both. The 10 s figure was
measured after removing a holder object (`{ obj, provider }`) that kept the
boundary model alive past `sd = null`. It had cost about 100 MB per chunk, and
a test now keeps the model to one reference.

**Apple's ML hardware, on trial.** `QM_DIARIZE_PROVIDER=coreml` runs the
boundary model and the voiceprints through CoreML. A provider that will not
load falls back to the CPU, and the stats say which one ran. It is off: it
cannot be measured here, and it can change results (CoreML computes in lower
precision). `scripts/eval-speakers.js replay <bundle> --chunked
--compare-provider coreml` runs the CPU and CoreML side by side on a saved
meeting, with each one's time and every line they disagree on. It is adopted
only if that shows the same names.

Against the targets of Phase 5 (machine above, chunked path): End takes
5–17 s; a chunk peaks at 279–357 MB, under 450 MB; during the meeting a chunk
still costs about 0.2 s of work per second of audio (0.45 s on monologues),
over the 15% target. That work is now on the efficiency cores. CoreML is the
remaining lever for it.

## Addendum (2026-10-19): the targets, checked (Phase 5)

**One command.** The targets named with Phase 4 put numbers on "out of the
user's way": a chunk peaks at 450 MB or less, End takes 20 s or less, the chunks
cost 15% of one core or less over the meeting, every chunk finishes inside its
90 s, and the count is the whole-file pass's. `scripts/eval-speakers.js accept`
checks all five on a synthetic meeting of each length, run the way a meeting
runs it: a chunk per 90 s, each built by the recorder's own function
(`chunkConfig.chunkRequest`), on the efficiency cores on a Mac, then End. It
also says where the chunks' time went. `--strict` exits 1 on a missed target.

**End at its worst.** End cancels a chunk that is still running, and the final
chunk reads again from where that chunk started: its 90 s, the 10 s after, the
5 s the recorder waits between looks, and whatever came in while it ran.
`accept` measures that case for every length (the final chunk again, from the
last chunk's start, on the meeting's own store, which it prunes the way a retry
does), and the End target is held to the worse of the two. That is also why the
final chunk now gets more threads: half the cores, two to four, for the
boundary model and the voiceprints, while every chunk during the meeting keeps
one of each. On a final chunk reading 210 s, four threads took End from 32.7 to
22.1 s on conversation and from 69.5 to 45.3 s on monologues, at about twice
the CPU for those seconds, with the same labels.

Measured on this repo's 4-core Linux machine with the app's models (four
voices, the default clip, tiled; the final chunk on two threads, half of four
cores):

| meeting | chunks | longest chunk | chunk peak | End: as it ended / at worst | core | voices (whole-file) | same voice as whole-file |
|---|---|---|---|---|---|---|---|
| 5 min | 3 | 17 s | 284 MB | 5 s / 16.4 s | **19%** | 3 (3) | 95.5% of speech time |
| 60 min | 39 | 18 s | 284 MB | 11.7 s / 16.6 s | **19%** | 3 | — |
| 180 min | 119 | 17.8 s | 286 MB | 10.2 s / 15.1 s | **18%** | 3 | — |
| 5 min of 30–60 s monologues | 3 | 38 s | 357 MB | 13.4 s / **42.1 s** | **42%** | 3 (3) | 100% |
| 20 min of 30–60 s monologues | 13 | 44 s | 371 MB | 12 s / **43.2 s** | **42%** | 3 (3) | 100% |

For scale, the whole-file pass after End on the same audio (it is run for
comparison up to 20 minutes; past that, it is what takes too long): 46.3 s and
327 MB on the five minutes of conversation, 359.7 s and 1,009 MB on the 20
minutes of monologues.

**Nothing a meeting costs grows with its length**, up to three hours: a chunk's
time and memory, End, and the share of a core are the same at 180 minutes as at
5. The one part that works over the whole meeting, the grouping over the store,
is 2% of the time at 60 and at 180 minutes.

**Meetings of long monologues miss End as well as the CPU target.** On 30–60 s
turns the chunks cost 42% of a core, and End at its worst is 42–43 s (12–13 s
as those meetings ended), at 5 minutes and at 20 alike. A long turn costs
about twice what conversation does per second of audio. The boundary pass is
slower on it, and the turn-recovery curve measures a long turn in 1.5 s
windows every 0.25 s, about six times over (the whole-file pass does the
same). End's worst case is one cancelled stretch of that, read again: 141–143 s
of audio here. On a Mac's
efficiency cores such a chunk would not finish inside its 90 s, so the
recorder would catch up at full speed (Phase 4). Ways to shorten it, none built
yet, each needing its own measurement: keep what a cancelled chunk's boundary
pass found (most of its work), so End redoes only its voiceprints; more
threads at End on a 4-core machine; CoreML.

**Where the CPU goes.** On conversation, 83% of the chunks' time is the
boundary pass and 15–17% the voiceprints. On the monologues, 57% is the
boundary pass, 33% the voiceprints and 10% the turn pieces: a long turn is
measured whole, in halves and along its turn-recovery curve. The
boundary pass runs on one thread inside sherpa: a 10 s window every second,
with every speaker in every window measured, over 110 s of audio for the 90 s a
chunk owns. On its own it is about 15% of a core here. Three changes were
measured:

| change | effect | labels | kept |
|---|---|---|---|
| voiceprints on one thread instead of two, in a chunk that keeps up | −7% CPU on conversation, −17% on monologues; a chunk takes up to 1 s longer (up to 5 s on monologues) | the same (voiceprints within 1e-7) | **yes**; a chunk catching up keeps two |
| the final chunk (End) on four threads for the boundary model and the voiceprints, instead of one and two | End −32% on conversation, −35% on monologues, at about twice the CPU for those seconds | the same | **yes**: half the cores, two to four (two on this 4-core machine, four on an 8-core M1) |
| the boundary model's window every 2 s instead of every 1 s (`QM_DIARIZE_SHIFT=0.2`) | −37% CPU on conversation, −25% on monologues | a fourth, phantom voice in the three-voice monologues; on conversation, agreement with the whole-file pass about as before (95.3–96.2% of speech time, against 95.5–96.6%) | no; an experiment knob, unset |

Not tried, and why. A shorter overlap: the 10 s either side is what lets every
second a chunk owns be read by the same ten windows as in the whole-file pass.
Longer chunks: less overlap per second of audio, but End would read up to twice
as much at worst.

**So the CPU target is not met on this machine's CPU.** What is left is the
boundary model's own work, and both remaining levers change what it computes:
CoreML (Phase 4, on trial) and a cheaper boundary pass. Either one is judged by
`replay --compare` before it is kept. On a Mac that work runs at background
QoS on the efficiency cores, which is what the target protects: the meeting
app and the user's own work.

**Fixed on the way.** On Windows and Linux, a chunk that keeps up runs below
normal priority (there is no taskpolicy), but it was recorded as `background`
and logged `(efficiency cores)`. It is now recorded as `low` and logged
`(below normal priority)`.

**Before it goes on by default:** on the Mac it would run on, `accept` (the
targets on the efficiency cores, which are slower than this machine's cores)
and `replay --compare` on real meetings (the names), starting with the
38-minute meeting that started this work.

## Addendum (2026-10-19): the first real meeting, replayed both ways

The 38-minute, five-person meeting, replayed with `replay --compare` on the
user's M1:

- **Names.** The two paths give 211 of the 217 far-end lines the same speaker.
  Five of the six that differ are under 3 s; the sixth is 5.6 s. Against the
  saved transcript neither path changed or lost a name, and the chunked path
  left 1 line unnamed where the whole-file pass left 5.
- **Chunks.** The first 16 took 13–20 s each at full speed (about 18 s of
  work per 90 s of audio) and peaked at about 400 MB, where the whole-file pass
  peaked at 3,357 MB. Grouping over the store never took more than 0.14 s, and
  no region was carried more than 14.4 s from one chunk to the next.
- **What went wrong.** The 17th chunk finished its work in 19 s (its own log
  line says so), and its answer never reached the recorder: the recorder took
  a pass's answer only after the process exited, and this one did not exit
  until its time limit killed it, 615 s later. The replay stopped its chunks
  at that first failure (a meeting tries a stretch again), so End read the last
  14 minutes: 383 s, 294 s of it in the turn pieces, with 342 s of CPU on four
  threads, so the process was mostly waiting.

The run took 21 minutes, unattended, and both stalls look like the Mac pausing
rather than the code being slow; `pmset -g log` says when a Mac slept. Two
things were wrong whatever the cause, and are fixed: the recorder now takes a
pass's answer when it arrives, stops its clock, and gives the process 3 s to
exit (it logs `answered but had not exited` when it has to stop one); and a
replay tries a failed stretch again, as a meeting does, instead of handing End
the rest. Long replays and `accept` now run under `caffeinate -i` (the
runbook), so a sleeping Mac cannot stretch their times.

**The same replay with the Mac kept awake** (`caffeinate -i`, on the code
before that fix) settled it: the stalls were the Mac sleeping. All 25 chunks
ran, the longest in 69.9 s (the last ones, on the efficiency cores), peaking at
426 MB. End took **2.8 s and 343 MB**, where the whole-file pass took 403.6 s
and 3,424 MB. The two paths gave 212 of the 217 lines the same speaker. Of the
five that differ, three short ones (1.7–2.0 s) are lines the whole-file pass
left to an unnamed voice and the chunked path named, and two (5.6 s and 2.2 s)
the paths give to different people. Against the saved transcript neither path
changed or lost a name, and the chunked path left 2 lines unnamed where the
whole-file pass left 5.

## Addendum (2026-10-20): on by default

The replay above was the check the switch waited for: on the meeting that
started this work, End takes seconds instead of minutes, at a tenth of the
memory, and the names are the same but for five short or borderline lines.
So on-device meetings now read the far end in chunks unless
`QM_DIARIZE_CHUNKED=0`.

What it costs, and what is still open, all measured above:

- During the meeting, about a fifth of one core on conversation (about two
  fifths on long monologues), on the Mac's efficiency cores while the chunks
  keep up.
- End at its worst (a chunk cancelled at End and read again) stays under 20 s
  on conversation, and is about 40 s on meetings of long monologues, against
  minutes before.
- `accept` on the user's Mac was not finished when this went on; its numbers
  belong in this ADR when they are in.

Nothing falls through. Three failures in a row on one stretch stop the chunks,
and End reads the meeting whole, as before. A final chunk that fails leaves
the last chunk's answer standing in (Phase 2). The store of voiceprints is
deleted with the audio.
