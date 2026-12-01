/* ══ A NEW MICROPHONE ══
 *
 * When a microphone is plugged in or connects (AirPods, a USB mic), QuickMind
 * offers to use it: "AirPods Pro connected — switch to it?". The pure
 * half, used by the overlay (src/overlay/microphone.js) and unit-tested
 * (src/overlay/__tests__/mic-watch.test.js):
 *
 *   · which inputs are new since the last look (by device id);
 *   · which ones are not worth a word: the "default"/"communications" aliases,
 *     and virtual devices that come and go with other apps (Zoom's, Teams',
 *     BlackHole, Loopback…), which would otherwise prompt at every launch;
 *   · what to say: nothing (it is already the one in use, or the user has said
 *     no to it twice), "now using" (QuickMind follows the system default and
 *     the system just moved to it), or the offer.
 */

const VIRTUAL_RE = /\b(zoom ?audio ?device|microsoft teams audio|teams audio|blackhole|loopback|soundflower|aggregate|multi-output|virtual|vb-audio|voicemeeter|cable output|camo|nvidia broadcast|steam streaming|obs|ishowu|rogue amoeba|ecamm|mmhmm|descript)\b/i;

/** "Default - AirPods Pro (Bluetooth)" → "AirPods Pro". */
export function cleanMicLabel(label) {
  return String(label || '')
    .replace(/^(Default|Communications)\s*-\s*/i, '')
    .replace(/\s*\((Bluetooth|Built-in|Virtual|USB)\)\s*$/i, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isVirtualMic(label) {
  return VIRTUAL_RE.test(String(label || ''));
}

// lib/readyMic.js's rules, kept equal by mic-watch.test.js (that file is a
// classic script in the pill; this one is bundled for the overlay): a
// Bluetooth headset by its label, and the computer's own mic.
export const BLUETOOTH_RE = /\(Bluetooth( LE)?\)|\bBluetooth\b|Hands-?Free|\bAG Audio\b|\bLE Audio\b/i;
export const WIRELESS_RE = /\b(AirPods|Powerbeats|Beats (Fit|Studio|Solo|Flex)|Galaxy Buds|Pixel Buds|Surface (Earbuds|Headphones)|W[HF]-1000XM\d|LinkBuds|QuietComfort|QC ?(35|45|Ultra)|Jabra Elite|Soundcore|Nothing Ear)/i;
export const BUILT_IN_RE = /\(Built-in\)|\bMicrophone Array\b/i;

export function isHeadsetMic(label) {
  const l = String(label || '');
  return BLUETOOTH_RE.test(l) || WIRELESS_RE.test(l);
}

// Settings → Microphone (qm_mic_device): '' (never picked) is "Built-in mic
// (recommended)", AUTO_MIC is "Auto-detect" (the computer's own setting),
// anything else a device id. lib/readyMic.js keeps the same value.
export const AUTO_MIC = 'auto';

/** The computer's own mic from enumerateDevices(): never an alias, a headset or a virtual device. */
export function ownMic(devices) {
  return (Array.isArray(devices) ? devices : []).find((d) => d && d.kind === 'audioinput'
    && d.deviceId !== 'default' && d.deviceId !== 'communications'
    && BUILT_IN_RE.test(d.label || '') && !isHeadsetMic(d.label)) || null;
}

export function hasOwnMic(devices) {
  return !!ownMic(devices);
}

/** Real microphones from enumerateDevices(): no aliases, no virtual devices, labelled. */
export function realInputs(devices) {
  return (Array.isArray(devices) ? devices : [])
    .filter((d) => d && d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .filter((d) => d.label && !isVirtualMic(d.label))
    .map((d) => ({ id: d.deviceId, label: cleanMicLabel(d.label), groupId: d.groupId || '' }));
}

/** Inputs in `after` that were not in `before`. */
export function newInputs(before, after) {
  const had = new Set((before || []).map((d) => d.id));
  return (after || []).filter((d) => !had.has(d.id));
}

/** The label of the microphone dictation uses now: the chosen one, else the built-in (not on Auto-detect), else the system default. */
export function currentMicLabel(devices, selected) {
  const list = Array.isArray(devices) ? devices : [];
  const chosen = selected && selected !== AUTO_MIC && list.find((d) => d.kind === 'audioinput' && d.deviceId === selected);
  if (chosen) return cleanMicLabel(chosen.label);
  const own = selected === AUTO_MIC ? null : ownMic(list);
  if (own) return cleanMicLabel(own.label);
  const def = list.find((d) => d.kind === 'audioinput' && d.deviceId === 'default');
  return def ? cleanMicLabel(def.label) : '';
}

export const DECLINES_BEFORE_QUIET = 2;

/**
 * What to say about a microphone that just appeared.
 * @param {object} o
 * @param {{id,label,groupId}} o.device   the new one
 * @param {object[]} o.devices            the full enumerateDevices() list now
 * @param {string} o.selected             qm_mic_device ('' = system default)
 * @param {object} o.declines             { [id]: count }
 * @returns {null | { kind: 'offer'|'following', name: string, current: string }}
 */
export function decide({ device, devices, selected = '', declines = {} }) {
  if (!device || !device.id) return null;
  if (selected && selected === device.id) return null;              // already the one in use
  if ((declines[device.id] || 0) >= DECLINES_BEFORE_QUIET) return null;
  const own = ownMic(devices);
  // The built-in mic, the default choice, coming back (a lid opened): it is
  // already the one in use.
  if (!selected && own && own.deviceId === device.id) return null;
  // A Bluetooth headset is not offered while the computer has a mic of its
  // own: its mic switches it to call quality, and the first words of a take
  // are silence (lib/readyMic.js targetMic). On Auto-detect it is followed,
  // as the user asked; picked in Settings, it is used.
  const raw = ((devices || []).find((d) => d && d.deviceId === device.id) || {}).label || device.label;
  if (isHeadsetMic(raw) && own && selected !== AUTO_MIC) return null;
  const name = device.label || 'A microphone';
  const def = (devices || []).find((d) => d && d.kind === 'audioinput' && d.deviceId === 'default');
  // Following the computer (Auto-detect, or the default with no mic of its
  // own) and the computer itself moved to it: "now using".
  const follows = selected === AUTO_MIC || (!selected && !own);
  if (follows && def && device.groupId && def.groupId === device.groupId) {
    return { kind: 'following', name, current: name };
  }
  return { kind: 'offer', name, current: currentMicLabel(devices, selected) };
}
