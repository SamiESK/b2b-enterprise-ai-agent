/* ══ SHARED MIC ACQUISITION ══
   Ranked microphone resolution, used by every recording path but the pill's
   hotkey take (lib/readyMic.js, same rules): the strip's and the chat's mics,
   and meetings. Settings → Microphone (qm_mic_device):
     1. the mic the user picked there, if still present;
     2. for dictation and commands, the built-in mic ("Built-in mic
        (recommended)", the default): a Bluetooth headset's mic switches it to
        call quality, starts late and loses the first words. Not on
        "Auto-detect" (AUTO_MIC), and not for a meeting, which follows the
        computer's setting: the call app already holds the headset's mic;
     3. the system default.
   A saved device that's been unplugged silently falls down the list instead of
   failing the recording (the old behavior when a picked headset disappeared).
   The last candidate's error is rethrown so callers keep their existing
   NotFoundError / NotAllowedError classification ("No microphone found" vs
   "Mic access denied"). */
import { AUTO_MIC, ownMic } from './mic-watch.js';

function _savedMicId() {
  try { return localStorage.getItem('qm_mic_device') || ''; } catch { return ''; }
}

export async function acquireMic(baseConstraints = {}, { meeting = false } = {}) {
  const saved = _savedMicId();
  const candidates = [];
  let devs = null;   // listed once, only when needed
  const listed = async () => {
    if (devs === null) {
      try { devs = await navigator.mediaDevices.enumerateDevices(); } catch { devs = undefined; }
    }
    return devs;
  };
  if (saved && saved !== AUTO_MIC) {
    const list = await listed();
    // enumeration failed — still try the saved id below
    const present = !list || list.some((d) => d.kind === 'audioinput' && d.deviceId === saved);
    if (present) candidates.push({ label: 'saved', extra: { deviceId: { exact: saved } } });
    else console.warn('[mic] saved mic not connected — falling back');
  }
  if (!meeting && saved !== AUTO_MIC) {
    const own = ownMic(await listed());
    if (own && own.deviceId !== saved) candidates.push({ label: 'built-in', extra: { deviceId: { exact: own.deviceId } } });
  }
  candidates.push({ label: 'default', extra: {} });

  let lastErr;
  for (const cand of candidates) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...baseConstraints, ...cand.extra },
      });
      const label = stream.getAudioTracks()[0]?.label || '';
      console.log(`[mic] acquired (${cand.label}): "${label}"`);
      return stream;
    } catch (e) {
      lastErr = e;
      console.warn(`[mic] ${cand.label} mic failed: ${e.name}: ${e.message}`);
    }
  }
  throw lastErr;
}
