# 0009 — Meeting diarization: self-calibrated speaker count, not a threshold

Date: 2026-09-03
Status: accepted — shipped in `desktop/native/whisper-transcriber/`

## Context

On-device meeting transcription labels the far end by speaker. The pipeline
(`diarize-audio.js`, a sherpa-onnx sidecar) is: pyannote segmentation-3.0 cuts
the audio into single-speaker regions, NeMo TitaNet-small embeds each region,
and the embeddings are clustered into speakers. The transcript is then aligned
to the labelled regions by overlap (`desktop/lib/diarize.js`).

The clustering was sherpa's own: agglomerative, cut at a **fixed
cosine-distance threshold** (`clustering: { numClusters: -1, threshold }`),
shipped at 0.7 with `QM_DIARIZE_THRESHOLD` as the tuning knob. That produced
the bugs this ADR closes: a two-person podcast climbing to "Speaker 12" in the
live view, one person on several labels in the summary, and a test recording
that came back as ~2× its real speaker count.

The reason is not the value. **No fixed cut fits every meeting**, because the
spread of one speaker's embeddings depends on the recording — microphone,
room, echo, music under the voice, TTS vs human — and on how many voices
compete for the space. Measured with the shipped sidecar (`minOn 0.5`):

Synthetic meetings (macOS `say` voices; N ≥ 12 has near-duplicate voices):

| true N | cut 0.5 | cut 0.7 (shipped) | cut 0.85 |
|---|---|---|---|
| 1 | 1 | 1 | 1 |
| 2 | 3 | 2 | 2 |
| 3 | 3 | 3 | 3 |
| 4 | 4 | 4 | 4 |
| 7 | 11 | 7 | 7 |
| 12 | 14 | 10 | 9 |
| 16 | 17 | 14 | 11 |
| 20 | 23 | 19 | 12 |

Real-audio meetings, composed from per-speaker regions of the user's own
captures (speakers A–G; F and G are echoey/noisy sources):

| mix | true N | cut 0.5 | cut 0.7 (shipped) | cut 0.85 |
|---|---|---|---|---|
| r1a | 1 | 2 | 2 | 2 |
| r1d | 1 | 1 | 1 | 1 |
| r1e | 1 | 2 | 1 | 1 |
| r1f (noisy) | 1 | 9 | 5 | 4 |
| r2ae | 2 | 7 | 4 | 3 |
| r2bc | 2 | 4 | 3 | 2 |
| r2de | 2 | 3 | 2 | 2 |
| r2fg (noisy) | 2 | 14 | 7 | 3 |
| r3adf | 3 | 14 | 9 | 6 |
| r3egb | 3 | 10 | 5 | 3 |
| r4 | 4 | 23 | 9 | 6 |
| r5 | 5 | 22 | 13 | 6 |
| r6 | 6 | 27 | 15 | 10 |
| r7 | 7 | 34 | 19 | 13 |

Every column is wrong somewhere, and the cut that fixes a large meeting
(lower) is the cut that shatters a noisy single speaker. A per-user knob is
not a fix either: the same user joins a clean 3-person call and a 15-person
all-hands with the same setting.

NME-SC (eigengap on a p-neighbour affinity graph, the usual "auto count"
answer) was evaluated first and dropped: it is degenerate at small n (2–6
speakers with 10–40 regions is exactly a meeting), and its own `p` search is a
threshold in disguise.

## Decision

The speaker count is **calibrated from the recording itself**. sherpa is kept
for what it is good at — region boundaries (run at a deliberately low cut so
no speaker change is merged away) — and the count is decided by
`speaker-cluster.js`, a pure module with no similarity threshold:

1. **Units.** Each region is embedded three times with the standalone TitaNet
   extractor: whole, first half, second half. Regions ≥ 1.5 s with both halves
   are *founders*; shorter ones are *followers*.
2. **Candidate partition.** Average-linkage agglomerative clustering over the
   founders; the cut is the one with the best duration-weighted silhouette
   (k ≥ 2, singletons score 0).
3. **Self-calibrated validation.** A cluster's *noise* is the cosine distance
   between the centroid of its members' first halves and the centroid of their
   second halves — how far *the same speaker* lands from itself in this audio.
   Two clusters are different people only if the distance between their
   centroids is at least **LAMBDA = 1.5 ×** the larger of their noises. A pair
   with ratio < 1 (a cluster further from itself than from its neighbour) is
   not a speaker: the noisier side is demoted to followers and the founders
   are re-partitioned. A coherent-but-close pair (1 ≤ ratio < LAMBDA) is one
   speaker and is merged. If nothing survives, the answer is one speaker —
   reached by evidence, not by a cut.
4. **Refinement.** Each surviving cluster is re-clustered on its own evidence;
   a sub-split is kept only if it passes the same validation and its
   silhouette is ≥ 0.5. This recovers small speakers that a global,
   duration-weighted criterion glosses over in large meetings.
5. **Followers** (and demoted regions) join the nearest centroid.

The three remaining constants are dimensionless *evidence* rules:
`MIN_FOUNDER_SEC = 1.5` (below this an embedding is not stable enough to found
a speaker), `LAMBDA = 1.5`, `SUB_MIN_SILHOUETTE = 0.5`, `MIN_SUB_MEMBERS = 4`.
None is a voice-similarity value; the similarity scale that varies between
meetings is measured every time.

**Why split halves work.** A pooled embedding of a whole region is roughly the
mean of its two halves, so each half is a noisier estimate of the voice than
the whole. For a *random* partition of one speaker, the gap between two
cluster centroids has variance σ²/m while the split-half gap has 2σ²/m — the
same-speaker noise is √2 larger than an arbitrary split's separation, and
agglomerative selection bias does not close that gap. Measured on the eval
set: same-speaker pairs score 0.5–1.2 (up to 1.4 on the noisy F/G sources),
different speakers ≥ 1.9 (1.0–1.4 only for F vs G, which are barely
self-consistent). LAMBDA = 1.5 sits in that margin.

## Consequences

**Results** (`speaker-cluster.js` on the same recordings; purity = share of
labelled speech attributed to the majority true speaker of its label):

| set | true N → k | purity |
|---|---|---|
| synthetic 1 / 2 / 3 / 4 / 7 | 1 / 2 / 3 / 4 / 7 | ≥ 0.998 |
| synthetic 12 / 16 | 12 / 16 | 1.0 |
| synthetic 20 | 18 | 0.938 |
| r1a / r1d / r1e / r1f | 1 / 1 / 1 / 1 | — |
| r2ae / r2bc / r2de | 2 / 2 / 2 | 1.0 |
| r2fg (noisy) | 2 | 0.83 |
| r3adf / r3egb | 3 / 3 | 0.99 / 1.0 |
| r4 | 3 | 0.75 |
| r5 | 5 | 0.96 |
| r6 | 5 | 0.87 |
| r7 | 7 | 0.92 |

19 of 22 counts exact, Σ|Δk| = 4 across the set, against 8 of 22 (Σ|Δk| = 60) for
the shipped 0.7 cut and 10 of 22 (Σ|Δk| = 38) for the best fixed cut, 0.85.
The three misses are the known limits: two near-duplicate TTS voices at
N = 20, and the F/G sources, whose regions disagree with themselves
(half-noise ≈ 0.6) as much as they differ from anyone else — no clustering can
separate a source that is not self-consistent, and the fixed cut got those
wrong too (r6 at 0.7: 15). A 2-person podcast with only ~30 s of far-end
speech returns 1: with three founders there is not enough evidence for a second
person, and the answer grows to 2 as speech accumulates. That is the intended
behaviour for the **live view** — labels appear as evidence for them appears,
they do not climb — and the authoritative pass at stop has all of it.

**Cost.** The clustering runs in 1–40 ms per meeting. The extra work is the
embedding pass (≈2× the speech duration through TitaNet-small: 8.5 s for a
7-minute meeting), on top of sherpa's boundary pass (≈0.15× real time).
Unchanged for the live tick's adaptive cadence.

**Contract.** The sidecar's stdout is unchanged (`{type:'regions',
regions:[{start,end,speaker}], speakers}`, 0-based ids), so
`localMeetingStream.js`, `resegmentBySpeaker` and the live relabel path are
untouched by the count change. (The live path was then taught to split a
spanning line the same way the stop pass does — a display change, not a
diarization one; the sidecar contract is the same.) The fixed cut survives
only as an escape hatch:
`QM_DIARIZE_MODE=threshold` (+ `QM_DIARIZE_THRESHOLD`), and as the fallback if
the embedding extractor cannot be built.

**Packaging.** `diarize-audio.js` and `speaker-cluster.js` are now in
`scripts/stage-whisper-helper.js`'s `HELPER_FILES` — the sidecar was never
staged before, so packaged builds resolved no diarizer at all.

**Tests.** `speaker-cluster.test.js` builds embeddings with known truth (whole
= mean of halves, isotropic seeded noise) and checks the decisions: one voice
arbitrarily partitioned stays one speaker, 2 and 3 voices are recovered with
consistent labels, a dominant voice plus five small ones gives 6 via
refinement, a self-inconsistent source cannot found a speaker, short regions
follow. A 1,200-run Monte Carlo over seeds and spreads (0.08–0.35) at N = 1, 2,
3, 5, 8 was exact every time. Real audio is the ADR's evidence above; the eval
set lives outside the repo (see the memory note) because it is built from the
user's own captures.

**Not done.** Overlapped speech (two people at once) is a single region to
pyannote's local model and is attributed to one of them. (Word-level splitting
of a whisper segment that spans two speakers, originally stop-only, now runs in
the live view too: the tick's `resegmentBySpeaker` pieces reach the renderer as
`splits`, and the line becomes one stacked row per speaker.)

## Addendum (2026-09-04): the mic hears the speakers

Recording a podcast through speakers, every "Me" line was the podcast: the mic
whisper channel transcribed the far end, the live view showed it as the user and
the saved transcript (which maps every label to `Speaker N`) called it Speaker 1.
The stop-time text dedup caught 4 of 7; the other 3 had no far-end twin because
the far-end channel had dropped its own copy (low confidence, overlap filter).
Text matching cannot be made reliable when one side routinely drops windows, so
the decision moved to the audio, and it follows the same principle as the
speaker count: **measure the scale from the recording, decide by significance,
never by a fixed similarity.**

`desktop/lib/echoGate.js` (fed in `LocalMeetingStream._feed`, both channels):

- **Envelope.** Log-energy per 20 ms frame, on each channel's own byte-count
  clock (the clock whisper stamps segments with), minus its own trailing
  0.25 s mean. The high-pass keeps only the 3–8 Hz syllable modulation: the
  phrase-level on/off is what two unrelated voices line up on by chance, and
  on a level-free curve a faint unrelated far-end bed looked like a full
  speaker (r 0.88 without it).
- **Lag lock.** The offset between the two capture clocks is scanned over
  ±5 s across the last 120 s, re-run every 2 s of mic audio, and measured only
  on frames where the far end is speaking (above the midpoint of its own
  10th/90th log-energy percentiles) so the user's turns do not dilute it. The
  peak counts only when it stands ≥ 6 robust SDs (median/MAD of all lags —
  this recording's own chance spread) above the rest, and no lag counts
  before it covers 8 s of far-end speech. Measured on synthetic speech (16
  seeds, scanning every second of the first 40 s): bleed locks at 16–24 s
  with z ≥ 6, ≥ 8 by 60 s, at −7 to −26 dB, rooms to RT60 1 s, the user on
  up to half the turns; two unrelated voices never pass 4.5. A window-wide
  r floor was tried and rejected: the lag was right every time, but with the
  user on 30 % of the conversation the window-wide r fell under any echo
  threshold and the gate went inert — a fixed similarity again.
- **Verdict.** A mic final is bleed when its envelope's Pearson r against the
  far end's at the locked lag (±2 frames) is ≥ 0.65: bleed ≥ 0.80 over 6 s in
  every room and level tried; double talk peaks at 0.48 (equal loudness) and
  0.60 (the user 10 dB under). Every verdict logs r.
- **Fail-open.** Short (< 0.5 s), no lock, or the far-end audio for that span
  not here yet → kept. The last case is *held* in order for up to 2 s
  (`ECHO_HOLD_MS`) and settled on the next far-end chunk, the timer, or stop
  (before the snapshot the dedup and diarizer see). Headphones never lock, so
  nothing changes there; mac-native self-captures, so the gate is inert there.
- **Retraction.** The lines that landed before the first lock are re-scored,
  dropped from `_segments`, and taken off the live view by key: the existing
  `onRelabel` payload gained `removes: [String(seg.start)]`, and
  `applyLiveRelabel` removes only `.lm-tx-line.is-me[data-start=…]` — labels
  and splits never touch the Me side, removes never touch the far end.

Receipts in the log: `echo gate: the mic hears the far end (lag=+0.68s r=0.91
z=7.2)`, `echo gate dropped Me @mm:ss (r=… lag=…s): "…"`, `echo gate took back
Me @mm:ss`, and kept lines suffixed `(echo r=…)` so the real distribution is
visible. Same commit: `<|endoftext|>` — which whisper predicts as ordinary BPE
pieces, not a leaked special token — is stripped from segment text and the word
list in `transcribe.js`; and "Shaaban" appearing on a bleed line was the
dictionary `--prompt` biasing the mic copy, resolved by the copy being dropped
(the prompt stays on both channels: the far end may well say the user's words).

## Addendum (2026-09-04, later): what the diarizer never got to see

A podcast log answered the "it caught the third sentence, never the first two"
report. The shape dump showed whisper returning `"from":0,"to":30000` on a 6 s
window: the end of its 30 s mel frame, not of the audio. `transcribe.js` kept
that as `lastEnd` and silently dropped every segment that ended before it —
26 s of continuous speech across five windows logged as `N raw, 0 emitted`
with no reason. The segment at 01:38 plus 30 s is 02:08; the next line to
survive ended at 02:08. The diarizer cannot label turns that were never
emitted, so this was also a speaker-attribution bug.

- **Timestamps are clamped** to the real, un-padded chunk (`clampMs`), for
  the segment, for every word, and therefore for what the aligner sees.
- **Overlap dedup is by coverage, not by a model end time.** The only audio a
  window can already have covered is the 1 s tail re-fed after a hard cut
  (`tailSec`; 0 after a silence cut). With word times, the leading words whose
  midpoint sits in the tail are trimmed (whisper likes to re-say the tail from
  context: "It's gonna be just fine, baby." was on screen twice); without them
  a segment is dropped only when it mostly sits there. A bad end can now cost
  at most one word, never the next window.
- **The hallucination gate runs on voice, not on confidence.** The fixed
  floors (0.55; 0.8 for 1–2 words) dropped real, voiced speech in the same
  log: "Stupid person." at 0.80, "Right." 0.71, "Bye bye." 0.30, "Okay go
  ahead, yup." 0.51. Silero now returns its per-frame flags (`speechFrames`),
  and a segment is kept when at least the window minimum (350 ms) of speech —
  or half its own span, for shorter ones — lies under it. Inventions on room
  tone ("You", "Thank you." on a listener's mic) have no voice under them and
  still go. The floors remain as env-only escape hatches, default 0.
- **Words are not interjections.** "Okay, go ahead. Yeah.", "Thank you.",
  "Right." were on the drop list; in a two-person call they are usually the
  other person's turn, exactly the evidence the clustering needs. The list is
  non-lexical exclamations only.
- **Receipts.** Every drop path in the emit loop logs its reason (a test walks
  the loop and fails on a silent `continue`), and the clustering trace now
  carries the numbers behind each merge/demote (`merge m7+m2 r1.22 (d0.312
  noise 0.089/0.256 dur 41.0/6.2s)`) so the next count decision can be judged
  from the log instead of guessed at.

Not changed: the count decision itself. The same log merged a 2-region cluster
into a 7-region one at r 1.22 — the split-half noise of a two-region centroid is
an honest "not enough evidence yet", and loosening it blind risks a phantom
second speaker in every single-presenter meeting. The trace numbers exist so
that call can be made on data.

## Addendum (2026-09-04, third): words, not tokens; edges, not midpoints

The second run (same podcast, mic silent) fixed the blackouts and surfaced the
next layer, all of it in how whisper's word times reach the diarizer:

- **Tokens are not words.** The far-end channel handed the diarizer whisper's
  BPE pieces: `" Isn"` + `"'t"`, `" jealous"` + `"?"`. Each piece has its own
  time, so each could land in its own region — one person's "Isn't it like a
  trademark to do that?" became three lines across two speakers. `mergeTokens`
  (segment-filters.js) joins any piece that does not start with whitespace onto
  the word before it.
- **whisper.cpp pins the edge tokens to the window.** A segment's first token
  starts at the window start and its last ends at the window end. On a hard-cut
  window the first word therefore "starts" inside the previous speaker's re-fed
  tail and the last "ends" inside the next speaker's turn — "I do." came back as
  "I" (them) + "do." (someone else). `resegmentBySpeaker` now places the first
  and last word of a segment by their INNER edge (the boundary they share with
  their neighbour, which is the model's own estimate and is not stretched);
  interior words keep their midpoint. No constant involved.
- **The seam word.** After the time-based trim, the word the previous window
  ended with ("…about this guy." | "guy, but I disagree") survived because
  whisper timed its midpoint a hair past the 1 s tail. When the seam is in play
  (something was cut, or the first survivor starts inside the tail) and the
  first survivor is the previous emission's last word, it is cut too.
- **Numbering starts at Speaker 1.** The mic side is "Me" everywhere the user
  sees it live; the far end starting at 2 read as a missing person. The server
  compacts the saved transcript by appearance among all labels, so nothing
  downstream cared about the start value.

Count estimator still untouched: this run's trace showed the second speaker
emerging on its own once the turns reached the diarizer (`1 speaker(s)` at
33 s → `2 speaker(s) … demote m1 r0.99` at 55 s).

## Addendum (2026-09-04, fourth): the words were lost before the diarizer ran

Run 4 (build cf9dda33) came back with the same complaint as every run before
it — "people are saying things that quickmind is not picking up" — and the
transcript showed it: a 6 s window of two clear voices transcribed as `The`,
another as `I'm a`, and the hosts stuck as one speaker for the whole recording.
Three causes, three fixes, none of them a threshold.

- **The glossary prompt was the missing-words bug.** The parent hands whisper
  an `initial_prompt` built from the user's custom dictionary (`Glossary of
  terms that may appear: Shaaban.`) — the local equivalent of Deepgram's
  keyterm biasing. Replaying the run's own 75 s of far-end PCM through the
  sidecar with identical settings (`--file`, base.en, greedy, temperature 0):

  | prompt | words | segments |
  |---|---|---|
  | none | **207** | 17 |
  | `Glossary of terms that may appear: Shaaban.` (what shipped) | 150 | 12 |
  | `Shaaban.` | 147 | 12 |
  | `Shaaban` | 165 | — |
  | `Shaaban, QuickMind, Deepgram.` | 149 | — |

  Every prompt cost base.en 20–28 % of the words: the `The` window reproduced
  verbatim, and a 615-character repetition loop that the loop filter then
  dropped whole. The prompt is now **off unless `QM_WHISPER_PROMPT=1`**, and
  the warmup line says which (`prompt=off` / `prompt=N chars`). Bias terms
  belong to the cloud path; base.en is too small to take a prompt without
  losing the speech around it.
- **Coverage is bounded by reach.** The 1 s hard-cut tail is re-fed to the
  next window and its words dropped as duplicates — assuming the previous
  window transcribed it. When whisper stopped early (`I'm a`), the next
  window's leading `When I did the show you were` was cut against words nobody
  had emitted. `coveredReach` now bounds the covered span by where the
  previous window's **last emitted word began** (the inner edge — whisper pins
  the last token's end to the window edge, so `to` proves nothing); a window
  that emitted nothing covers none of its tail. Receipt: `tail 1s covered only
  to 0.42s (previous window stopped short)`.
- **The silhouette floor on refinement is gone.** Per-cluster refinement
  required `sub.s >= 0.5` on top of the split-half noise test. On the truth
  corpus (14 recordings) that floor never rejected a wrong split and twice
  rejected a right one: the six-voice meeting kept five at s0.48, and run 4's
  two hosts stayed one speaker at `keep m5 k2 s0.32`. Without it the corpus
  goes from 2/14 count errors to 1/14 (the six-voice recording is now correct,
  purity 0.87 → 0.94), the other 13 are identical, and all four single-speaker
  recordings still return k=1. The noise test is the whole gate; the log
  writes `split m… -> …` where it used to write `keep m… k2`.

Still open on the corpus: r4 (truth 4, k=3), lost to noise-test merges at
r1.36 / r1.45 — inside LAMBDA, and not something to fix by moving LAMBDA.

Offline replay is the tool that found all three: the far-end dump survives at
`os.tmpdir()/qm-meeting-<pid>-<ts>.pcm`, and `node transcribe.js --file <pcm>`
from the sidecar directory reruns exactly what the meeting ran.

## Addendum (2026-09-04, fifth): the mic must found its speaker too

Run 5 (build b9b763c5): a three-host podcast, far end diarized to **3 speakers
correctly** — and the saved transcript listed **four**. The fourth was the mic:
one 0.3 s line, `I.` at 0:02, nothing else on the mic for 159 s
(`53→76 far-end segments`, `merged 77 fragments` — the 77th was "Me"). The
server compacts labels by appearance, so "Me" became Speaker 1 and the three
hosts moved to 2–4.

The asymmetry: every far-end voice has to *earn* a speaker — `MIN_FOUNDER_SEC`
(1.5 s) of self-consistent audio, or it follows an existing speaker and never
becomes a person. The mic got "Me" for free on its first fragment. The echo gate
cannot catch this one (a 0.3 s span is below what a correlation can score, and
the gate is fail-open by design).

Now the mic is held to the same bar, with the same number: the diarizer reports
`founderSec` with its regions (the clusterer's own constant, never retyped in
the parent), the whisper sidecar reports the VAD's `voicedMs` under each line,
and at stop `unfoundedMic` (lib/diarize.js, pure) sums the mic's surviving
voiced ms — after the echo gate and the text dedup. Under the bar, the mic was
not a participant and its fragments go; a user who says four short things that
together clear 1.5 s keeps all of them. Fail-open without evidence: no
`founderSec` (fixed-cut fallback, no diarizer run) or a line without a VAD count
(mac-native) keeps everything. Receipts: `mic founded no speaker: 0.32s of voice
is under the 1.5s a voice needs — 1 mic line(s) dropped: "I."` or
`mic founded its speaker (12.4s of voice)`.

Found on the way: `segment-filters.js` (required by `transcribe.js` since the
second addendum) was never in the staged helper list, so a **packaged** build's
whisper sidecar died on load — the installed app had no Local engine for two
releases. Staged now; the test walks the sidecars' `require('./…')` graph
instead of hand-listing files.

## Addendum (2026-09-04, sixth): the turn the boundary pass merged

Run 6 (recorded on b9b763c5, before the fifth addendum shipped): a two-host
show plus a third voice from a clip they played and an ad narrator. The
diarizer found three speakers — host A, the narrator, the clip — and **host B
was not one of them**. Every one of his questions ("Why do you think he came on
this particular show?") sat inside a Speaker 1 region.

He was never lost by the clusterer; he was lost before it. sherpa's boundary
pass is run at a low cut (`BOUNDARY_THRESHOLD` 0.3) so every speaker change
survives as a region edge — but the pass has its own clustering, and when two
voices are close it folds them into one label, and then A→B→A with no 0.3 s
pause is ONE region. Nothing downstream can undo that: the region's embedding
is a blend, its two halves disagree, and the noise test reads the disagreement
as "not a speaker" (demote) or "close to itself, so close to everyone" (merge).
The region lands wholesale on the louder voice. On the run-6 audio the merged
regions had split-half noise 0.23–0.38 against a 0.05 same-speaker floor: the
evidence of a second voice was there, in a form the clusterer cannot use.

**Turn recovery** (`region-split.js`) runs between the boundary pass and the
units. Slide two adjacent windows of W seconds along every region; the cosine
distance between the left and the right window is small while one voice talks
and jumps at a turn. What "small" is comes from the recording: the median
left/right distance over every region is the same-voice scale at that window
length (turns are rare next to non-turns, so the median is same-voice), and a
jump is a turn when it clears that scale by LAMBDA — the same margin the
clusterer uses to tell two speakers apart. One evidence rule at two scales;
no number belongs to a recording. W is `MIN_FOUNDER_SEC`: cuts are never
closer than W, so every piece can found a speaker of its own. Over-cutting is
cheap (pieces of one voice re-cluster together); a missed cut is a lost
speaker.

Measured (lab corpus, purity = share of each cluster's time that is its
majority speaker): tight two-to-five-voice mixes rose on 5 of 6 files
(.894→.973, .765→.890, .855→.944, .756→.900, .776→.940 with k 3→5 correct);
one file of near-identical voices fell (.785→.706) and one gained a phantom
fifth speaker from a 6.8 s fragment — accepted. Run-6-shaped mixes (a long
host, short interjections from a second voice) get k right in every case with
the split on and had k wrong without it. Window and hop: W 1.5 s / hop 0.25 s;
hop 0.5 s halves the cost and loses the interjecting voice on one file; W 1.0 s
is noisier and worse. Cost ≈ 14 ms per window embedding, about 0.045× realtime
on top of the pass. Known limit: two close voices where one only ever speaks
for a second or two recover partially (4 of 7 turns on the hardest file; the
contrast sits just under the bar), and an interjection shorter than W inside
a piece is not cut.

Found on the way: the exported TitaNet-small has a **fixed 12288-frame encoder
mask**, so any embedding input of 123 s or more is an uncatchable C++ exception
that takes the whole sidecar with it ("Attempting to broadcast an axis by a
dimension other than 1. 12288 by 12298"; 122 s runs). A two-minute monologue
with no 0.3 s pause is one region, so it happened on the lab corpus (a 158 s
region) and would have happened on a real recording. `MAX_EMBED_SEC` (60): a
longer region is embedded from its middle minute, which is already a stable
voiceprint. Receipt in the sidecar log:
`split 11342ms … — cut 6 region(s) at 9 turn(s) the boundary pass merged
(…; same-voice floor 0.481 over 512 steps)` or `no merged turns (same-voice
floor …)`.

## Addendum (2026-09-25): bounds on the count — evidence and the roster

A two-person call was saved as **twelve attendees**, and the log that could
have said why was gone (the rolling `quickmind.log`; now every meeting keeps
its own bundle, `docs/runbooks/meeting-diagnostics.md`). The count above is
calibrated from the audio and then trusted; nothing asked whether it was
*possible*. Two bounds now sit between the clusterer and the words
(`desktop/lib/speakerBounds.js`, pure; applied in ONE step by the live tick
and the stop pass, and to Deepgram's labels on the cloud path):

1. **The evidence floor.** A voice is a person with ≥ 6 s of speech over ≥ 2
   turns, or ≥ 10 s in one go. Anything under that is a phantom and joins a
   *real* voice — never another phantom (a chain of nine fragments otherwise
   grows into a tenth person; the first run of the module did exactly that).
2. **The roster cap.** The screen poller's participant list (ADR 0012), minus
   the user, is the most voices the far end can hold. Voices past it merge,
   weakest first. The list can be incomplete, so a **strong** voice (≥ 30 s)
   is never merged by the cap; when strong voices alone exceed the roster
   they stay and the receipt says the list may be incomplete.

"Nearest" is by voiceprint when the sidecar supplies one — it now emits a
duration-weighted centroid per speaker beside its regions — else by time.
Receipt: `speaker bounds: 12 → 2 voice(s) (roster 1): #7 (1.2s/1 turn) → #1
floor d0.08, …`, in the log and in the meeting's `meta.json`
(`stats.diarization.bounds`). The clusterer itself is unchanged; the bounds
are what the *screen* contributes to the *count*, which it never did before.

## Addendum (2026-10-19): the count has to finish

"The clustering runs in 1–40 ms per meeting" held for the meetings it was
measured on, which were short. It does not hold for long ones. The search
partitions the founders again after every founder it demotes, and every
partition scores every possible count (silhouette for k = 2…n, each O(n²)).
In practice that is close to O(n⁴): on the test suite's own voices, 0.3 s at
300 regions, 6.7 s at 1,000, 37 s at 1,500, and with noisier 192-dimension
voices 12.5 s at 800 and past eight minutes at 1,200. The parent kills the
sidecar at about 0.6× the audio's length, and a killed pass emits no regions,
so every far-end line stays `others`.

A 38-minute, five-person Google Meet came back looking exactly like that:
names on the lines the screen could name by itself (the transcript audit's
reassignment), `Others` with a `?` on the rest, and no voice label on any
far-end line. The user also reported the Mac lagging and freezing while it
processed. A pass that runs until it is killed holds a core and, at 38
minutes, about 1 GB (measured: 957 MB peak) for that whole time.

Three changes:

1. **The scoring is the same number, faster.** `silhouette` sums each cluster
   over its members in index order, the order the single pass over j used,
   so the value is identical to the last bit (a test compares it with the
   old function). It no longer allocates two k-long arrays per point per k.
2. **At most `MAX_FOUNDERS` = 300 founders are searched.** Under the cap
   nothing changes. Over it, `chooseFounders` cuts the meeting into 20
   stretches and takes the longest founders from each in turn. The rest are
   labelled at the end with the followers, by nearest centroid. 300 founders
   is twenty-odd minutes of steady speech. 1,500 regions now cluster in about
   0.6 s; the noisy 192-dimension case takes 1–5 s.
3. **The count is settled inside the parent's time.** The parent sends its
   timeout as `budgetMs`. The sidecar gives the clusterer a deadline at 85% of
   it. Past the deadline nothing is partitioned again: a demote drops its
   cluster, the partition in hand is validated to the end, unvalidated splits
   are not taken, and the answer is the count validated so far
   (`timedOut`, and `out of time` in the receipt). A slow pass now returns
   speakers instead of nothing.

Receipt: `… self-calibrated from 300 of 1180 founders …`, with
`searched 300 of 1180 founders (the longest from every part of the meeting)`
first in the trace. Pinned by `long-meeting-diarization.test.js`.

## Addendum (2026-10-19, later): a failed final pass keeps the live pass's voices

**A correction to the addendum above.** That meeting's own log came back
afterwards, and the clustering was not what killed its pass. Eight live passes
ran during the call, each over the whole recording so far. The one 25 minutes
in took 5.3 minutes: 233 s finding boundaries, 54 s splitting regions, 28 s
embedding, and 0.3 s clustering. The final pass started 2 s after End, ran its
full 1,420 s on 37.8 minutes of audio, and was killed. The same audio, replayed
later on the same Mac (an M1 with 16 GB) with nothing else running, took 415 s
(CPU 508 s, peak memory 3,363 MB). It named 212 of 217 far-end lines and
changed no name the saved transcript had. So on the afternoon it failed, the
pass ran at a third of its own pace or less. A 3.3 GB process on a 16 GB Mac
that is also running Meet is the likely reason, and it also explains the
freeze. The clustering deadline above stands on its own measurements; it was
just not this meeting's cause.

What the failure cost was the second problem. The 25-minute live pass had
already told those voices apart, and its answer was thrown away the moment the
final pass came back empty. Three rules now (`never-lose-speakers.test.js`):

1. **The last live answer stands in for an empty final pass.** `_liveDiarTick`
   keeps its newest answer: the raw regions, the centroids their ids index,
   and how much audio it read (the file's size when the pass was spawned, a
   lower bound). When the final pass returns nothing (killed, crashed, no
   models, file gone), `_diarizeFromDump` puts that answer through the same
   steps a final pass goes through (screen repair, bounds, `resegmentBySpeaker`,
   voiceprints), but only for the far-end lines that ENDED inside the audio it
   read (0.5 s slack). `resegmentBySpeaker` gives a line no region overlaps the
   nearest region's voice, so without that limit the last voice the live pass
   heard would take every line after it. Those lines stay `others` for the
   screen to name. Receipt: `diarization → … — the final pass returned
   nothing, so from the last live pass, which read the first N min; M far-end
   line(s) after that stay "others"`; `stats.diarization` gains `source:
   'live'`, `coveredSec` and `uncovered`.

   Checked on real speech (the four-voice replay bundle): with a live answer
   over its first 150, 240 and 290 s and a crashed final pass, every line
   inside the live audio got the label a WORKING final pass gives on the same
   audio cut at the same point. Line for line, that includes the same three
   short lines differing, in both, from the pass over the whole five minutes
   (the bundle's "truth" is that pass's own output, not a human's: ADR 0026).
   The fallback is exactly as good as a full pass over the audio it covers.
   What it lacks is the audio after it.
2. **A 1:1 call names its `others` lines** (ADR 0012, addendum of today).
3. **Every step after End is guarded** (`_step`): echo dedupe, the mic
   founder rule, the screen naming, voice profiles, the audit, the merge, the
   clock receipt, and the screen repair and bounds inside `_boundRegions`. A
   step that throws hands on what the step before it had, logs `<step> failed
   — kept what the step before it had: …` once per distinct failure, and is
   listed in `stats.stepFailures`. Before this, a throw in any of them made
   `stop()` throw, and `ipc/meeting.js` had no transcript to save at all.

What this does not change: the wait. The final pass still runs to its limit
before the fallback applies, and lines after the live answer depend on the
screen alone. Processing during the meeting (one pass per new stretch of
audio, so End has only the last stretch left) removes both. The 3.3 GB peak is
being measured separately.

## Addendum (2026-10-19, third): the pass frees what it measures

The replay of that meeting peaked at 3,363 MB on an M1 with 16 GB. Measured on
Linux (how the M1's peak splits up is not known yet), four things hold a pass's
memory:

1. **Voice samples.** Every sample the pass takes (each window of the split,
   each region whole and in halves) is a sherpa stream holding its audio's
   features in native memory: about 12 kB plus 34 kB per second of audio. It
   kept them until the pass ended. Node runs an addon's finalizers only after a
   garbage collection, and then on a later turn of the event loop. Both loops
   ran synchronously for minutes, and V8 cannot see those bytes, so nothing was
   collected. The addon has no explicit free. 2,000 two-second samples held
   +165 MB. A forced collection alone freed nothing, a yield alone freed
   nothing, and the two together kept memory flat.
2. **The boundary pass's models** (pyannote and a second TitaNet, with their
   onnxruntime arenas) stayed loaded through every later step, though
   self-calibration never uses them again: about 240–320 MB.
3. **The longest input.** onnxruntime keeps memory sized to the longest input
   it has embedded, about 14 MB per second, and never gives it back. With
   `MAX_EMBED_SEC` = 60, that is up to about 0.9 GB.
4. **The whole meeting at once.** The boundary pass reads all of it: about
   1 GB at 38 minutes.

`diarize-audio.js` now handles 1 and 2. `settle()` collects and then lets the
event loop turn, after every `RELEASE_SEC` = 120 s of audio embedded. The
collector comes from the runtime itself (`v8.setFlagsFromString('--expose-gc')`
and a fresh context), so the parent passes no flag; where that fails, settle
only yields. `splitRegions` is synchronous, but it asks for its windows on a
fixed grid whatever the answers are, so a dry run lists them, they are embedded
ahead with releases, and the real run reads them back
(`sidecar-memory.test.js` pins that the grid does not depend on the answers).
The boundary pass's object is dropped once its regions are in hand.

Results: a 20-minute meeting of long turns went from 1,588 to 912 MB. Five
minutes under Electron's own runtime went from 958 to 599 MB. The output
(regions, count, centroids) is byte-identical, and there is no measurable time
cost.

Item 3 would change the output, so it waits for an eval. Measuring long turns
in 20-second pieces would save about 0.5 GB more. Item 4 is solved by
processing during the meeting.

Every pass now reports its peak after each step (`stats.peakMB`: audio,
boundaries, split, embed, cluster). It appears in diag.log's pass line and in
the replay's output, so a replay on the machine that froze shows which step
set its peak.
