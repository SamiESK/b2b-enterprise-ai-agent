# Local meeting transcription — the "Local / Cloud" toggle

**Goal:** let users transcribe meetings **on-device** ("Local") instead of via
Deepgram ("Cloud"). Local = **$0 marginal STT cost** *and* a privacy story a
cloud-only competitor (Granola ships audio to the cloud) structurally can't
match: **your meeting audio never leaves your machine — only the finished text
goes to the LLM for notes.** Cloud stays available for max accuracy + custom
vocabulary (Deepgram keyterms).

This is the "local AI" moat from the BRD/pitch, made concrete.

---

## 1. Why it's a project, not a flag

Deepgram gives us four things for free that we now own in Local mode:

| Concern | Cloud (Deepgram) | Local — how we handle it |
|---|---|---|
| Real-time streaming | built-in | SpeechAnalyzer streams natively; whisper.cpp needs rolling-window feeding |
| Speaker labels | `diarize=true` | **free trick:** mic channel = "Me", system channel = "others" (we already capture them separately) — no diarization model needed |
| Custom vocabulary | keyterms | weaker locally (`initial_prompt` / contextual strings) — Cloud stays the "max accuracy" option |
| Cross-platform | one API | **two engines** (see matrix) |

## 2. Engine matrix ("Local" picks the best per machine)

| Platform | Engine | Notes |
|---|---|---|
| **macOS 26+** | **Apple `SpeechAnalyzer` / `SpeechTranscriber`** | native, on-device, streaming, excellent quality, no model to ship (downloads a language asset once). **Flagship path — build first.** |
| macOS < 26 | whisper.cpp (fallback) | or legacy `SFSpeechRecognizer` on-device |
| **Windows** | **whisper.cpp** | Metal has no equivalent; use CPU / Vulkan / DirectML. Pick model size by hardware. |

So "Local" in the UI = *"best on-device engine available here."* We ship the
**macOS SpeechAnalyzer** path first (biggest, newest, best), then whisper.cpp as
the cross-platform floor for Windows + older Macs.

## 3. Permissions

`SpeechAnalyzer` is on-device but still **TCC-gated by Speech Recognition**:
- Add **`NSSpeechRecognitionUsageDescription`** to Info.plist; request auth at runtime
  (`SFSpeechRecognizer.requestAuthorization`). User sees a normal "allow speech
  recognition" prompt.
- **Microphone** — already granted.
- **Screen Recording** — already granted; reused to capture **system audio** via
  ScreenCaptureKit (for the "others" channel).

Add Speech Recognition to the onboarding permission set alongside Mic /
Accessibility / Screen Recording / Automation. No new *kind* of permission.

## 4. Architecture

SpeechAnalyzer is Swift/Apple-framework, so it lives in a **native helper** the
Electron main process spawns — same pattern as `native/uia/QuickMindUIA.exe` on
Windows.

```
Electron main (meetingStream.js)
   │  spawn, when meeting STT mode = "local" on macOS 26+
   ▼
native/mac-transcriber  (Swift, signed via the mac hardened-runtime pipeline)
   • AVAudioEngine        → mic     → SpeechTranscriber #1 → speaker "Me"
   • ScreenCaptureKit     → system  → SpeechTranscriber #2 → speaker "others"
   • emits newline-delimited JSON segments on stdout:
       {"type":"segment","speaker":"Me","text":"…","final":true,"start":..,"end":..}
   ▲
   │  parse stdout → same { speaker, text, start, end } segment shape MeetingStream returns
Electron main → identical downstream flow (save, summarize, memory) — Cloud vs
Local differ ONLY at the transcription layer.
```

Key design choice: **Local is a drop-in backend behind the existing MeetingStream
segment interface.** Everything after transcription (summary, memory, UI) is
unchanged. A `LocalMeetingStream` (Node) mirrors `MeetingStream`'s
`open()/sendAudio()/stop()` and returns the same `{ segments, durationSeconds, … }`.

## 5. Milestones

- [x] **M1 — Spike.** Standalone Swift helper: mic → live on-device transcription as
      JSON. Prove API + permission + model download + latency/accuracy on a real Mac.
        ```
        cd desktop/native/mac-transcriber && swift build -c release
        .build/release/QuickMindTranscriber --mic-only   # M1: mic only
        ```
- [x] **M2 — System audio (scaffolded).** Second SpeechTranscriber fed by
      ScreenCaptureKit system audio → speaker "others"; mic → "Me". Default mode now
      captures both. Graceful stop via stdin `stop` / EOF / SIGTERM.
        ```
        .build/release/QuickMindTranscriber              # mic ("Me") + system ("others")
        ```
      Structure: `main.swift` (orchestrator + stop control), `ChannelTranscriber.swift`
      (per-channel SpeechAnalyzer), `AudioSources.swift` (mic + system capture).
      *Needs a real Mac (macOS 26+) to compile/verify the flagged SDK API spots.*
- [x] **M3 — Electron integration.** `lib/localMeetingStream.js` — a drop-in for
      `MeetingRecorder` (same `start/sendMic/sendSystem/stop/getStats`, same result
      shape, `deepgramMinutes: 0`). Picks engine via `localEngine()` (mac-native vs
      whisper), spawns the helper(s), parses JSON → segments. mac-native self-captures;
      whisper needs PCM piped (see caveat). `ipc/meeting.js` selects it when
      `meetingSttMode === 'local'`.
      **Renderer capture is now mode-aware** (`meetingStart` returns `captureMode`):
      `webm` (Cloud), `pcm` (whisper — renderer downsamples mic/system to 16 kHz mono
      s16le via a ScriptProcessor and sends on the existing chunk channels), `none`
      (mac-native — renderer doesn't capture; the helper self-captures).
- [x] **M4 — The toggle (since removed).** Settings used to carry a
      "Use Deepgram (Cloud)" toggle (`saveSettings({ meetingSttMode })`). Removed
      2026-09: `ipc/meeting.js` pins the engine to local and ignores a stored
      `meetingSttMode`; Deepgram remains only as the automatic per-session fallback
      when the bundled on-device engine is missing on a machine.
      `NSSpeechRecognitionUsageDescription` is in the mac Info.plist so the
      on-first-use Speech Recognition prompt works.
- [x] **M5 — whisper.cpp backend (scaffolded).** `native/whisper-transcriber/` — a
      cross-platform Node helper (Windows + older macOS/Linux). Reads one PCM channel
      (16 kHz mono s16le) on stdin, transcribes on-device via whisper.cpp
      (`smart-whisper`), emits the **same JSON** as the macOS helper. Spawn one per
      channel (`--speaker Me` / `--speaker others`). Stop via stdin EOF / SIGTERM.
      Window-based streaming (8 s + 1 s overlap + end-time dedup). Native-addon
      packaging is an open M6 item (see its README).
- [x] **M5.1 — Runs on weak laptops.** whisper is CPU-bound; a transcriber that
      can't stay ahead of real-time falls progressively behind. Two mitigations so
      it holds up on modest Windows work laptops (Macs use SpeechAnalyzer on the
      Neural Engine — near-zero cost):
      - **VAD gating** — an energy gate skips the (expensive) whisper call on silent
        windows. Each channel is quiet most of a meeting, so this is the biggest CPU
        saver. `QM_VAD_THRESHOLD` tunes it; `QM_VAD_OFF=1` disables.
      - **Hardware-adaptive model** — `localMeetingStream._whisperModelName()` picks
        `tiny.en` / `base.en` / `small.en` by logical-core count (Apple Silicon → `small`).
        `QM_WHISPER_MODEL_NAME` overrides. The chosen model downloads on first use.
- [ ] **M6 — Packaging + signing.** Build the Swift helper in CI, sign it with the
      mac hardened-runtime pipeline, bundle as an extra resource (mirror the
      Windows `QuickMindUIA.exe` flow). Also bundle a Node runtime for the whisper
      helper (its native addon is built for Node's ABI, not Electron's).

## 6. Open questions to answer during M1

- SpeechAnalyzer on-device transcription quality vs Deepgram nova-3 **with our jargon**
  (client/product names). If it's close, Local can be default; if not, Cloud stays default.
- CPU/thermal cost of running **two** transcribers for a 60–90 min meeting on a
  MacBook (should be fine on Apple Silicon; measure).
- Exact `SpeechTranscriber` init options / result properties in the shipped SDK
  (the M1 skeleton flags the spots to verify).
- Does `SpeechAnalyzer` accept two independent module instances in one analyzer, or
  do we run two `SpeechAnalyzer`s (one per channel)? (Likely two analyzers.)
