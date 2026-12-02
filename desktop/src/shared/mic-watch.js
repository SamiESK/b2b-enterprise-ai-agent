
const VIRTUAL_RE = /\b(zoom ?audio ?device|microsoft teams audio|teams audio|blackhole|loopback|soundflower|aggregate|multi-output|virtual|vb-audio|voicemeeter|cable output|camo|nvidia broadcast|steam streaming|obs|ishowu|rogue amoeba|ecamm|mmhmm|descript)\b/i;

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

export const BLUETOOTH_RE = /\(Bluetooth( LE)?\)|\bBluetooth\b|Hands-?Free|\bAG Audio\b|\bLE Audio\b/i;
export const WIRELESS_RE = /\b(AirPods|Powerbeats|Beats (Fit|Studio|Solo|Flex)|Galaxy Buds|Pixel Buds|Surface (Earbuds|Headphones)|W[HF]-1000XM\d|LinkBuds|QuietComfort|QC ?(35|45|Ultra)|Jabra Elite|Soundcore|Nothing Ear)/i;
export const BUILT_IN_RE = /\(Built-in\)|\bMicrophone Array\b/i;

export function isHeadsetMic(label) {
  const l = String(label || '');
  return BLUETOOTH_RE.test(l) || WIRELESS_RE.test(l);
}

export const AUTO_MIC = 'auto';

export function ownMic(devices) {
  return (Array.isArray(devices) ? devices : []).find((d) => d && d.kind === 'audioinput'
    && d.deviceId !== 'default' && d.deviceId !== 'communications'
    && BUILT_IN_RE.test(d.label || '') && !isHeadsetMic(d.label)) || null;
}

export function hasOwnMic(devices) {
  return !!ownMic(devices);
}

export function realInputs(devices) {
  return (Array.isArray(devices) ? devices : [])
    .filter((d) => d && d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .filter((d) => d.label && !isVirtualMic(d.label))
    .map((d) => ({ id: d.deviceId, label: cleanMicLabel(d.label), groupId: d.groupId || '' }));
}

export function newInputs(before, after) {
  const had = new Set((before || []).map((d) => d.id));
  return (after || []).filter((d) => !had.has(d.id));
}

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

export function decide({ device, devices, selected = '', declines = {} }) {
  if (!device || !device.id) return null;
  if (selected && selected === device.id) return null;
  if ((declines[device.id] || 0) >= DECLINES_BEFORE_QUIET) return null;
  const own = ownMic(devices);
  if (!selected && own && own.deviceId === device.id) return null;
  const raw = ((devices || []).find((d) => d && d.deviceId === device.id) || {}).label || device.label;
  if (isHeadsetMic(raw) && own && selected !== AUTO_MIC) return null;
  const name = device.label || 'A microphone';
  const def = (devices || []).find((d) => d && d.kind === 'audioinput' && d.deviceId === 'default');
  const follows = selected === AUTO_MIC || (!selected && !own);
  if (follows && def && device.groupId && def.groupId === device.groupId) {
    return { kind: 'following', name, current: name };
  }
  return { kind: 'offer', name, current: currentMicLabel(devices, selected) };
}
