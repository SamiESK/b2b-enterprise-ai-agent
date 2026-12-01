# ADR 0016 — Voice profiles: a name that survives the meeting it was learned in

**Status:** accepted · 2026-09-25

## Context

Naming the far-end voices in a meeting has two witnesses: the audio clusterer
(ADR 0009) tells voices apart, and the screen watcher (ADR 0012) says whose
tile was lit while each voice spoke. Both forget everything at Stop. The next
meeting with the same people starts from `Speaker 1`, and a voice the screen
never lit — the indicator undiscovered on that app version, a participant
whose tile was off-screen, a dial-in — has no name at all.

Yet the clusterer already produces the one thing that does carry across
meetings: a TitaNet centroid per speaker (emitted since ADR 0009's bounds
addendum). A person's centroid is stable enough that ADR 0009's own
measurements put same-speaker distances at 0.05–0.4 and different speakers at
≥ 0.5 in the same recording.

## Decision

**A local, encrypted store of voiceprints, one per named person, taught by the
screen and read when the screen is silent.**

- `desktop/lib/voiceMatch.js` (pure): a profile is the duration-weighted
  running mean of a person's centroids (normalised), plus its *spread*. A
  match is cosine nearest-neighbour with two evidence rules: the winner must
  be under an absolute bar (0.35; 0.45 when the observed roster leaves at most
  three candidates — "which of these two" is an easier question than "who, of
  everyone") and clearly nearer than the runner-up (≤ 0.75×). Teaching needs
  ≥ 20 s of speech behind a centroid.
- `desktop/lib/voiceProfiles.js`: `<userData>/voice-profiles.bin`, written
  ONLY through Electron `safeStorage` (Keychain / DPAPI). With no OS
  encryption the store works for the running meeting and forgets at quit —
  it never falls back to plaintext. Per-person delete; `removeAll` on
  "Wipe all data". Names the app reserves (`Speaker N`, `Me`, `others`) are
  never people.
- **In the recorder** (`localMeetingStream.js`): the diarizer's cluster id
  rides on every region as `src` through the screen repair and the bounds
  (both renumber), so a final `Speaker N` gets the duration-weighted mean of
  the centroids of the clusters under it (`_voiceprintsFor`). At stop, after
  the screen vote: a label the screen named **teaches** its profile; a label
  the screen left anonymous is **named by voice** (roster-narrowed). Live, the
  same match fills in what the screen has not yet. When the screen and the
  profile disagree the label keeps the screen's name and the meeting teaches
  nothing for it — the receipt says so.
- **Precedence.** The screen is the better witness for the meeting it
  observed (it saw *this* tile light *now*); the profile is the memory
  between meetings. Screen > profile > anonymous.

## Consequences

- People who were named once — by the screen, or by a rename — are named in
  every later meeting by their voice alone. The Zoom class hash can change,
  the tile can be off-screen; the name holds.
- **Biometric data.** A voiceprint identifies a person. It is stored only on
  the user's machine, encrypted by the OS, listed and deletable per person in
  Settings → Data & Privacy, and never sent anywhere. The privacy policy
  says so. In some jurisdictions (Illinois BIPA, GDPR Art. 9) storing another
  person's voiceprint has notice or consent requirements; that is the user's
  call for their own meetings, and the product's job is to make deletion one
  click and the existence of the store visible. A per-user switch to disable
  learning is a small follow-up if a customer needs it.
- The cloud engine (Deepgram) has no centroids and takes no part.
- **Not done:** the user's own profile from the microphone (the far-end dump
  is the only audio the sidecar sees; the mac-native helper dumps no mic), and
  learning from a manual rename (there is no rename UI on desktop today;
  `voiceProfiles.rename()` is ready for it). `stats.voiceProfiles` in the
  diagnostic bundle records matches, teachings and conflicts, never vectors.

## Addendum (2026-09-25): the post-processing check, and the correction that teaches

Every step above decides a speaker per line and moves on.
`desktop/lib/transcriptAudit.js` now runs last, on both engines, and asks line
by line whether the evidence agreed. Three witnesses: the **screen** (a line
lit ≥ 60 % under another name for ≥ 2 s is *moved* there; weaker disagreement
lowers confidence), the **shape** of the conversation (a question answered by
the same voice within 3 s is doubted, never moved), and the **profile** (a
voice the screen named whose voiceprint sits > 0.5 from that person's profile,
once the profile has ≥ 3 meetings behind it, is doubted). Every far-end line
gets a confidence in [0.05, 0.99] and the flags that lowered it; `Me` is 0.95.
The summary rides in `stats.audit`; the receipt in the log.

The meeting view shows a quiet **?** on lines under 0.5, and every speaker
name is a button: the meeting's other speakers or a new name, for this line
or for every line by that speaker. `PATCH /api/meetings/:id/segments`
(`server/transcriptFix.js`: ≤ 200 changes, indexes in range, names ≤ 80
chars, reserved labels never a target) applies it and returns the corrected
transcript. For a meeting recorded in this session the desktop still holds
the voiceprint under the old label, so the correction **teaches** the new
name's profile — the best evidence there is — and, when the user overrules a
screen-given name everywhere and that is all the profile knew, moves it.
