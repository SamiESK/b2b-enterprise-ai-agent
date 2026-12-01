# Runbook — measuring who-said-what

Reliability is a number that is tracked, not a feeling. Two measurements:

1. **In CI, on every change:** `desktop/src/overlay/__tests__/speaker-pipeline-eval.test.js`
   generates meetings with known truth, corrupts the clusterer's answer the
   ways real meetings do (phantom fragments, one person split across labels,
   two people merged), runs the screen repair and the bounds, and asserts
   floors on the metrics. The audio models cannot run in CI; this measures
   everything after them. The test prints the numbers — when a change raises
   them, raise the floors.
2. **On real recordings, on a Mac or Windows machine:** `desktop/scripts/eval-speakers.js`
   runs the real diarizer on real far-end audio and scores it against a
   hand-checked truth. This is the measurement that matters, and it needs a
   corpus.

The metrics (`desktop/lib/speakerMetrics.js`):

| metric | meaning |
|---|---|
| count error | \|labels used − people in the truth\| |
| purity | share of labelled speech attributed to each label's majority true speaker (over-splitting does not hurt it) |
| attribution error | share of truth speech whose label does not map to its speaker under the best one-to-one mapping (over-splitting does hurt it) |
| name accuracy | share of truth speech whose output name is the true name |

## Building the corpus from Report bundles

Every meeting leaves a diagnostic bundle (`docs/runbooks/meeting-diagnostics.md`)
holding `far-end.pcm` (7 days), `observations.ndjson`, `segments.json` and
`meta.json`. A corpus is a folder of such bundles, each with a `truth.json`:

```
~/qm-speaker-corpus/
  2026-09-25T14-13-33-032Z/      ← a bundle, copied whole
    far-end.pcm
    observations.ndjson
    segments.json
    meta.json
    truth.json                   ← you write this (see init)
  2026-09-26T09-01-10-441Z/
    …
```

```sh
cd desktop
# 1. copy the bundle (Meeting → Report a problem gives you the zip; unzip it)
cp -R ~/Library/Application\ Support/QuickMind/meeting-diagnostics/2026-09-25T14-13-33-032Z ~/qm-speaker-corpus/

# 2. a truth.json skeleton from the saved transcript — every line, with its
#    speaker as the app decided it, on the far-end clock
node scripts/eval-speakers.js init ~/qm-speaker-corpus/2026-09-25T14-13-33-032Z

# 3. open truth.json and CORRECT the names: listen to far-end.pcm
#    (ffplay -f s16le -ar 16000 -ac 1 far-end.pcm) and fix who said what.
#    Delete lines that are not speech. The user's own lines ("Me") are not
#    in the far-end audio and are dropped by init.
```

`truth.json`:

```json
{ "roster": ["John Smith", "Martin Lee"],
  "turns": [ { "start": 12.4, "end": 19.8, "speaker": "John Smith" }, … ] }
```

Keep the corpus out of the repo: it is other people's voices.

## Running

```sh
cd desktop
node scripts/eval-speakers.js run ~/qm-speaker-corpus            # all bundles
node scripts/eval-speakers.js run ~/qm-speaker-corpus/<one>      # one
node scripts/eval-speakers.js run ~/qm-speaker-corpus --baseline eval-baseline.json
```

(`replay` and `bench`, below, need no truth.json.)

Per recording it prints the raw clusterer's metrics, then the pipeline's
(screen repair from `observations.ndjson` when present, then the bounds with
the roster), then names from the observations (the same vote the app runs).
It writes `eval-results.json` next to the corpus. With `--baseline`, it exits
1 when the overall numbers regress (count never worse; rates within 0.02) —
copy a good `eval-results.json` to `eval-baseline.json` to set the bar.

The models are the app's own (`~/Library/Application Support/QuickMind/whisper-models`
or `%APPDATA%\QuickMind\whisper-models`; `--models <dir>` to point elsewhere); the
sidecar is `native/whisper-transcriber/diarize-audio.js` (`--sidecar <file>` to
try another), run with the system Node like the app does in development
(`npm install` in that directory first).

## Replaying a meeting — no truth needed

`replay` puts a bundle through the app's **own stop pipeline**
(`LocalMeetingStream.replay`: the diarizer, the screen's naming from
`observations.ndjson`, the audit) and compares every far-end line of the saved
transcript with what that pipeline says now. It is the check that a change to
the speaker pipeline does not cost names, on real meetings, before anyone has
written a truth.json:

```sh
cd desktop
node scripts/eval-speakers.js replay ~/qm-speaker-corpus/2026-10-18T16-16-51-706Z
```

```
2026-10-18T16-16-51-706Z  clock: rebuilt, audio offset ≈ 0.7s (match 0.993)
  diarization: 3 speaker(s) from 80 regions in 46.3s (cpu 51.8s, peak 416 MB)
  far-end lines: 80 — same 9, newly named 71, unnamed 0, CHANGED 0, LOST 0
```

(That is real output: five minutes of four-voice audio saved the way a failed
diarization leaves a meeting — "Others" everywhere but the nine lines the
screen named on its own — with the audio file starting 0.7 s into the segment
clock and no clock.json. A changed line prints as
`CHANGED 0:52 "actually Lee" — Dana Ruiz → Lee Park`.)

A sidecar from 2026-10-19 on adds one line under `diarization:`, the pass's
peak memory after each step:
`memory, peak after each step: audio 168 MB, boundaries 591 MB, split 591 MB, embed 591 MB, cluster 591 MB`.
The step where it jumps set the peak (ADR 0009, third 2026-10-19 addendum).

- **same / newly named / unnamed** — the saved name kept, a saved "Others" or
  "Speaker N" that now has a name, and no name either way.
- **CHANGED / LOST** — a line that had a name and now has another one, or none.
  Every one is printed. The saved transcript is not truth, so each is a line
  to *listen to* (`ffplay -f s16le -ar 16000 -ac 1 far-end.pcm -ss <time>`),
  not automatically a regression. A change that makes many of them is wrong
  until proven otherwise.

**The chunked path** (ADR 0026, what the app runs since 2026-10-20;
`QM_DIARIZE_CHUNKED=0` in the app turns it off). `replay` alone still runs the
whole-file pass, so a meeting recorded with that path replays on it.
`--chunked` replays a meeting through the chunked path instead (the chunks the
meeting would have run, one after another, then End), with a line for what
the chunks cost during the meeting. `--compare` runs both paths and lists every saved line the
two give a different speaker:

```
  chunked vs whole-file: 80 far-end lines — the same speaker on 74, a different one on 6
    DIFFER 0:36 (1.2s) "…" — whole-file Ayoub Elesawy, chunked Ibrahim Al-Esawy
```

Each DIFFER line is one to listen to. It is the check that decides whether the
chunked path goes on by default. The `during the meeting:` line ends `N stopped
at their time limit` when chunks were killed, and a pass that answered but did
not exit is in the receipts as `answered but had not exited` (its answer is
kept).

**On a laptop, run long replays and `accept` under `caffeinate -i`**
(`caffeinate -i node scripts/eval-speakers.js replay …`). A Mac that sleeps in
the middle pauses the passes, and their times then include the sleep: the
first real replay lost a chunk and a 383 s End to a 21-minute unattended run.

**Apple's ML hardware, on trial** (ADR 0026, Phase 4): `--provider coreml` runs
the models on CoreML, and `--compare-provider coreml` runs the CPU and CoreML
side by side on the same path (add `--chunked` for the chunked one), with
each one's time and every line they disagree on. `models ran on: cpu` under
a CoreML run means CoreML would not load on this machine.

The replay uses a **copy** of `far-end.pcm` (the pipeline deletes what it
diarizes) and no voice profiles (the app may have named a voice by its
profile, the replay cannot). `replay-results.json` beside the corpus has every
line, the receipts the pipeline logged, the final pass's cost and the timeline.

**The clock.** Bundles from builds with `clock.json` replay on the clock they
ran on. Older mac-native bundles do not record where the far-end audio starts
on the segment clock; the replay estimates it by lining the audio's loud frames
up with the far-end lines (`audio offset ≈ 0.6s (match 0.93)`; a match well
under 0.8 means the estimate is doubtful).

## What it costs — the bench

`bench` runs the sidecar on synthetic far-end audio of each length — a clip,
tiled — and records what each pass costs on this machine:

```sh
node scripts/eval-speakers.js bench --minutes 5,20,40                 # downloads the default clip once
node scripts/eval-speakers.js bench --minutes 5,20,40 --clip voices.wav  # 16 kHz mono 16-bit
node scripts/eval-speakers.js bench --baseline bench-baseline.json    # exit 1 on a regression
```

The default clip is four voices, 57 s, from the sherpa-onnx release the models
come from. It measures cost, not accuracy (the same 57 s over and over is easy
to cluster); accuracy is `run` and `replay`. A baseline is only comparable on
the same machine: the results carry the machine (`cpu`, cores, memory), and a
regression is a different speaker count or a cost 25% over the baseline.

Baseline (2026-10-19, Linux x86-64 container — Intel Xeon @ 2.80 GHz × 4,
15.7 GB, Node 22 — the default clip; the Phase 0 numbers the long-meeting work
is measured against):

| minutes | wall | CPU | peak memory | regions | founders searched | speakers |
|---|---|---|---|---|---|---|
| 5 | 45.3 s | 50.8 s | 416 MB | 80 | 58 | 3 |
| 20 | 185.3 s | 205.6 s | 589 MB | 297 | 233 | 3 |
| 40 | 379.8 s | 420.5 s | 997 MB | 627 | 300 of 425 | 3 |

About 0.16 s of work per second of meeting on one core (sherpa's boundary pass
is 85% of it), and peak memory growing about 15 MB per minute of meeting:
that growth is what Phase 3 (processing during the meeting, in chunks) is for.

## The chunked path's targets — accept

`accept` runs the chunked path (ADR 0026) on a synthetic meeting of each
length the way a meeting runs it: a chunk per 90 s, built by the recorder's own
function (on the efficiency cores on a Mac), then End. It holds each length to
what "out of the user's way" was agreed to mean:

```sh
cd desktop
node scripts/eval-speakers.js accept                                 # 5, 60 and 180 minutes, the default clip
node scripts/eval-speakers.js accept --minutes 5,20 --clip voices.wav
node scripts/eval-speakers.js accept --strict                        # exit 1 when a target is missed
```

```
minutes  chunks  longest  peak MB     End   core  speakers  agree
5             3     17s✓     284✓  16.4s✓   19%✗      3/3✓   95.5%
         End: 5s as this meeting ended; 16.4s at worst (End as a chunk was finishing: it is cancelled, 122s read again)
         time in: boundaries 83%, voiceprints 17%, turn pieces 0%, grouping 0%
```

| column | target |
|---|---|
| longest | every chunk finishes inside its 90 s; past that, the chunks fall behind the meeting |
| peak MB | a chunk's peak memory, ≤ 450 MB |
| End | the wait after End, at its worst, ≤ 20 s. The worst is End just as a chunk was finishing: the recorder cancels it, and the final chunk reads its stretch again, with the audio that came in while it ran. The `End:` line under the row gives both, this meeting's End and the worst |
| core | the chunks and End together, over the meeting's length, ≤ 15% of one core |
| speakers | the whole-file pass's count, for lengths up to `--whole-max` minutes (20 by default: past that, the whole-file pass is what takes too long) |

`agree` is the share of speech time on which the two paths give the same voice
(each chunked label mapped to the whole-file label it overlaps most). `time
in:` says where the chunks' time went: the boundary pass, the voiceprints of
what each chunk committed, the turn pieces, and the grouping over the meeting
so far. The same clip tiled is easy to cluster, so this measures cost. Whether
the chunked path names the same people is `replay --compare`, on real
meetings. `accept-results.json` has every number and the machine; `--baseline`
compares with an earlier run on the same machine (a count never different,
every cost within 25%).

## Reading a bad number

- **count error > 0 after the pipeline** — `meta.json` → `labels`, and the
  receipts in `diag.log` (`speaker bounds:`, `screen repair:`) say which rule
  let the extra voice through or merged a real one.
- **purity < 0.95** — a label mixes two people: the clusterer merged them and
  the screen did not have the evidence to split (no lit tiles for one of them).
- **name accuracy low with count right** — the screen vote or the profiles
  named wrongly; `voice profiles:` and `speaker names from the meeting UI`
  receipts show the evidence each used.
