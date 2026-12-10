const _file = (card) => (card && (card._file || card._driveFile)) || null;
const _hasBytes = (card) => { const f = _file(card); return !!(f && f.base64); };
const _nameOf = (f) => (f ? (f.filename || (f.spec && f.spec.filename) || '') : '');
const _fromProgram = (f) => !!(f && f.spec && f.spec.source === 'code_task');

export function cardFor(cards, file) {
  if (!file) return null;
  const list = [...new Set(Array.from(cards || []))];
  const same = list.find((c) => _hasBytes(c) && _nameOf(_file(c)) === _nameOf(file));
  if (same) return same;
  if (_fromProgram(file)) return null;
  return list.find((c) => !_hasBytes(c)) || null;
}

export function slotFor(count) {
  return count > 0 ? `w3.${count}` : 'w3';
}

export function filesReady(list, last) {
  const all = (Array.isArray(list) && list.length ? list : [last]).filter((f) => f && (f.filename || f.spec));
  const out = [];
  for (const f of all) {
    const i = out.findIndex((x) => _nameOf(x) === _nameOf(f));
    if (i >= 0) out[i] = f; else out.push(f);
  }
  return out;
}
