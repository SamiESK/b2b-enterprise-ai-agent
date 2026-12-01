# whisper-transcriber — cross-platform local STT (Windows / older macOS / Linux)

The **whisper.cpp** "Local" engine. It matches the macOS SpeechAnalyzer helper's
JSON contract, so the Electron/meeting plumbing (M3 `LocalMeetingStream`) is
identical no matter which engine runs.

- **In:** raw **16 kHz, mono, s16le PCM** for ONE channel on stdin.
- **Out:** newline-delimited JSON — `status` / `segment` / `error` — same shape as
  `../mac-transcriber`.
- **Speaker labels with no diarization:** the Electron main spawns **two** — one
  per channel — so the *channel is the speaker*:
  ```
  node transcribe.js --speaker Me     --model ggml-small.en.bin  < mic PCM
  node transcribe.js --speaker others --model ggml-small.en.bin  < system PCM
  ```
- **Stop:** close stdin (EOF) or send SIGTERM. (stdin carries PCM, so control is
  out-of-band — unlike the macOS helper which reads a `stop` line.)

## Setup

```bash
cd desktop/native/whisper-transcriber
npm install                       # pulls smart-whisper (a whisper.cpp native addon)
```

Download a model (ggml format), e.g. from Hugging Face `ggerganov/whisper.cpp`:
- `ggml-base.en.bin`  (~150 MB) — fastest, ok accuracy
- `ggml-small.en.bin` (~500 MB) — good balance (recommended default)
- `ggml-medium.en.bin`(~1.5 GB) — best accuracy, heavier

Quick smoke test with a raw PCM file (16 kHz mono s16le):
```bash
node transcribe.js --speaker Me --model ./ggml-small.en.bin < sample.pcm
# make a sample: ffmpeg -i any.wav -ar 16000 -ac 1 -f s16le sample.pcm
```

## Known limitations (first scaffold — refine later)

- **Streaming is window-based**, not word-by-word: it transcribes ~8 s windows
  with a 1 s overlap and a simple end-time dedup. Good enough for meeting notes;
  for tighter boundaries, switch to **VAD-based chunking** (cut on silence).
- **Accuracy vs Deepgram** depends on model size + hardware; custom vocabulary
  (your keyterms) is weaker than Deepgram — that's why Cloud stays the
  "max-accuracy" option.
- The `whisper.transcribe()` return shape is written against smart-whisper; verify
  against the installed version.

## Packaging (M6 — open)

`smart-whisper` is a **native addon**. In a packaged Electron app it must either:
1. be built for Electron's ABI (`electron-rebuild`) and spawned via the app with
   `ELECTRON_RUN_AS_NODE=1`, **or**
2. be spawned with a **bundled standalone Node** runtime (plain Node ABI, no rebuild).

GPU acceleration (CUDA / Vulkan / DirectML) is available in whisper.cpp builds —
pick per-hardware. Decide this alongside the Windows signing pipeline.
