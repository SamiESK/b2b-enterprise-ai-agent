import { AUTO_MIC, ownMic } from './mic-watch.js';

function _savedMicId() {
  try { return localStorage.getItem('qm_mic_device') || ''; } catch { return ''; }
}

export async function acquireMic(baseConstraints = {}, { meeting = false } = {}) {
  const saved = _savedMicId();
  const candidates = [];
  let devs = null;
  const listed = async () => {
    if (devs === null) {
      try { devs = await navigator.mediaDevices.enumerateDevices(); } catch { devs = undefined; }
    }
    return devs;
  };
  if (saved && saved !== AUTO_MIC) {
    const list = await listed();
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
