import { $, esc, escA, showErr, showOk } from './utils.js';
import { realInputs, decide, cleanMicLabel, isHeadsetMic, ownMic, AUTO_MIC } from '../shared/mic-watch.js';
import { featureOff } from '../shared/company-features.js';

let _micTestStream = null, _micTestCtx = null, _micTestAnalyser = null, _micTestRAF = null;

let _micCtx = { own: null, def: null, picks: [] };

const MIC_HINTS = {
  builtIn: 'Recommended. Starts listening at once and leaves your headphones playing at full quality.',
  auto: 'Uses the microphone your computer is set to.',
  device: 'Used for dictation and voice commands.',
  headset: '⚠ Bluetooth headphones switch to call quality while their mic is on: dictation starts late, your music drops, and more words come out wrong. The built-in mic is recommended.',
};

function _micFor(value, ctx = _micCtx) {
  if (value && value !== AUTO_MIC) return ctx.picks.find((d) => d.deviceId === value) || ctx.own || ctx.def;
  return value === AUTO_MIC || !ctx.own ? ctx.def : ctx.own;
}

function _micHint(value) {
  const el = $('qmMicHint');
  if (!el) return;
  const dev = _micFor(value);
  const headset = !!(dev && isHeadsetMic(dev.label));
  el.textContent = headset ? MIC_HINTS.headset
    : !value && _micCtx.own ? MIC_HINTS.builtIn
    : !value || value === AUTO_MIC ? MIC_HINTS.auto : MIC_HINTS.device;
  el.classList.toggle('qm-row__sub--warn', headset);
}

export async function loadMicDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const mics = devices.filter(d => d.kind === 'audioinput');
  const saved = localStorage.getItem('qm_mic_device') || '';
  const own = ownMic(mics);
  const def = mics.find((d) => d.deviceId === 'default') || null;
  const picks = mics.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
    && !(own && d.deviceId === own.deviceId));
  _micCtx = { own, def, picks };
  const sel = picks.some((d) => d.deviceId === saved) ? saved : (saved === AUTO_MIC && own ? AUTO_MIC : '');
  const warn = (label) => (isHeadsetMic(label) ? ' ⚠' : '');
  const auto = `Auto-detect${def ? ` (${cleanMicLabel(def.label)})` : ''}${def ? warn(def.label) : ''}`;
  const opt = (value, text) => `<option value="${escA(value)}"${value === sel ? ' selected' : ''}>${esc(text)}</option>`;
  const optionsHTML = (own ? opt('', 'Built-in mic (recommended)') + opt(AUTO_MIC, auto) : opt('', auto))
    + picks.map((d) => opt(d.deviceId, (cleanMicLabel(d.label) || 'Microphone ' + d.deviceId.slice(0, 6)) + warn(d.label))).join('');
  _micHint(sel);

  const newSel = $('qmMicSelect');
  if (newSel) newSel.innerHTML = optionsHTML;
  const oldSel = $('micSelect');
  if (oldSel) oldSel.innerHTML = optionsHTML;
}

try {
  $('qmMicRefresh').addEventListener('click', () => loadMicDevices());
} catch {}
window.addEventListener('qm-mic-changed', () => { loadMicDevices().catch(() => {}); });

const _MIC_DECLINES = 'qm_mic_declines';
let _micSeen = null;
let _micLookTimer = null;
function _micDeclines() {
  try { return JSON.parse(localStorage.getItem(_MIC_DECLINES) || '{}') || {}; } catch { return {}; }
}
async function _micLook() {
  let devices;
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  const ids = new Set(devices.filter((d) => d.kind === 'audioinput' && d.deviceId).map((d) => d.deviceId));
  if (_micSeen === null) { _micSeen = ids; return; }
  const fresh = realInputs(devices).filter((d) => !_micSeen.has(d.id));
  for (const id of ids) _micSeen.add(id);
  try { window.electronAPI?.micDevicesChanged?.(); } catch {}
  if (!fresh.length) return;
  if (featureOff('voice')) return;
  let selected = '';
  try { selected = localStorage.getItem('qm_mic_device') || ''; } catch {}
  const device = fresh[fresh.length - 1];
  const verdict = decide({ device, devices, selected, declines: _micDeclines() });
  if (verdict) window.electronAPI?.micConnected?.({ ...verdict, id: device.id });
}
try {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    clearTimeout(_micLookTimer);
    _micLookTimer = setTimeout(() => { _micLook().catch(() => {}); }, 1500);
  });
  _micLook().catch(() => {});
} catch {}

try {
  window.electronAPI?.onMicSwitch?.(({ id } = {}) => {
    if (!id) return;
    try { localStorage.setItem('qm_mic_device', id); } catch {}
    window.dispatchEvent(new CustomEvent('qm-mic-changed'));
  });
  window.electronAPI?.onMicDeclined?.(({ id } = {}) => {
    if (!id) return;
    const d = _micDeclines();
    d[id] = (d[id] || 0) + 1;
    try { localStorage.setItem(_MIC_DECLINES, JSON.stringify(d)); } catch {}
  });
} catch {}
try {
  $('micRefreshBtn').addEventListener('click', () => loadMicDevices());
} catch {}

try {
  $('qmMicSelect').addEventListener('change', e => {
    localStorage.setItem('qm_mic_device', e.target.value);
    _micHint(e.target.value);
    showOk('Microphone updated');
    stopMicTest();
  });
} catch {}
try {
  $('micSelect').addEventListener('change', e => {
    localStorage.setItem('qm_mic_device', e.target.value);
    _micHint(e.target.value);
    showOk('Microphone updated');
    stopMicTest();
  });
} catch {}

try {
  $('qmMicTestBtn').addEventListener('click', () => {
    if (_micTestStream) { stopMicTest(); return; }
    startMicTest();
  });
} catch {}
try {
  $('micTestBtn').addEventListener('click', () => {
    if (_micTestStream) { stopMicTest(); return; }
    startMicTest();
  });
} catch {}

async function startMicTest() {
  try {
    const dev = _micFor(($('qmMicSelect') || $('micSelect')).value);
    const deviceId = dev && dev.deviceId !== 'default' ? dev.deviceId : '';
    const constraints = { audio: deviceId ? { deviceId: { exact: deviceId } } : true };
    _micTestStream = await navigator.mediaDevices.getUserMedia(constraints);
    _micTestCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = _micTestCtx.createMediaStreamSource(_micTestStream);
    _micTestAnalyser = _micTestCtx.createAnalyser();
    _micTestAnalyser.fftSize = 512;
    _micTestAnalyser.smoothingTimeConstant = 0.8;
    src.connect(_micTestAnalyser);
    const data = new Uint8Array(_micTestAnalyser.fftSize);

    const btn = $('qmMicTestBtn');
    if (btn) { btn.textContent = 'Stop'; btn.classList.add('is-active'); }
    const oldBtn = $('micTestBtn');
    if (oldBtn) { oldBtn.textContent = 'Stop'; oldBtn.style.borderColor = 'var(--red,#e05252)'; oldBtn.style.color = 'var(--red,#e05252)'; }

    function tick() {
      if (!_micTestAnalyser) return;
      _micTestAnalyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
      const rms = Math.min(Math.sqrt(sum / data.length) * 8, 1);
      const pct = Math.round(rms * 100);

      const bar = $('qmMicLevelBar');
      const lbl = $('qmMicLevelPct');
      if (bar) {
        bar.style.width = pct + '%';
        if (rms < 0.05) bar.style.background = 'rgba(255,255,255,0.3)';
        else if (rms < 0.7) bar.style.background = '#22C55E';
        else bar.style.background = '#EF4444';
      }
      if (lbl) {
        if (rms < 0.05) lbl.textContent = 'Low';
        else if (rms < 0.7) lbl.textContent = pct + '%';
        else lbl.textContent = 'Loud';
      }
      const oldBar = $('micLevelBar');
      const oldLbl = $('micLevelLabel');
      if (oldBar) {
        oldBar.style.width = pct + '%';
        if (rms < 0.05) oldBar.style.background = 'var(--txt-muted,#666)';
        else if (rms < 0.7) oldBar.style.background = '#34d399';
        else oldBar.style.background = '#f87171';
      }
      if (oldLbl) {
        if (rms < 0.05) oldLbl.textContent = 'Low';
        else if (rms < 0.7) oldLbl.textContent = pct + '%';
        else oldLbl.textContent = 'Loud';
      }

      _micTestRAF = requestAnimationFrame(tick);
    }
    tick();
  } catch (e) {
    showErr('Mic access denied');
  }
}

function stopMicTest() {
  if (_micTestRAF) { cancelAnimationFrame(_micTestRAF); _micTestRAF = null; }
  if (_micTestStream) { _micTestStream.getTracks().forEach(t => t.stop()); _micTestStream = null; }
  if (_micTestCtx) { try { _micTestCtx.close(); } catch {} _micTestCtx = null; _micTestAnalyser = null; }

  const bar = $('qmMicLevelBar');
  const lbl = $('qmMicLevelPct');
  const btn = $('qmMicTestBtn');
  if (bar) bar.style.width = '0%';
  if (lbl) lbl.textContent = '\u2014';
  if (btn) { btn.textContent = 'Test mic'; btn.classList.remove('is-active'); }

  try { $('micLevelBar').style.width = '0%'; } catch {}
  try { $('micLevelLabel').textContent = '\u2014'; } catch {}
  try { const ob = $('micTestBtn'); ob.textContent = 'Test Mic'; ob.style.borderColor = 'var(--accent,#7c6af7)'; ob.style.color = 'var(--accent,#7c6af7)'; } catch {}
}
