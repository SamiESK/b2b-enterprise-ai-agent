
export function capitalizeFirst(text) {
  if (!text) return text;
  return text.replace(/^([\s"'“”‘’(\[{<]*)(\p{Ll})/u, (_m, pre, ch) => pre + ch.toUpperCase());
}

const _EDIT_COMMANDS = [
  ['scratch that last sentence', 'scratch', false],
  ['scratch that last part', 'scratch', false],
  ['scratch the last part', 'scratch', false],
  ['delete that last part', 'scratch', false],
  ['delete the last part', 'scratch', false],
  ['scratch all that', 'wipe', false],
  ['forget what i said', 'wipe', false],
  ['scratch that', 'scratch', false],
  ['start over', 'wipe', true],
  ['delete that', 'scratch', true],
  ['cancel that', 'scratch', true],
  ['forget that', 'scratch', true],
];
const _SEP = '[\\s.,!?;:\\-\u2013\u2014]*';
const _CMD_RES = _EDIT_COMMANDS.map(([phrase, kind, standalone]) => ({
  kind,
  re: new RegExp(
    '(?<![\\p{L}\\p{N}\'])' + phrase.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(_SEP) +
    (standalone ? '(?=\\s*(?:[.,!?;:]|$))' : '(?![\\p{L}\\p{N}\'])') + '[\\s.,!?;:\\-\u2013\u2014]*',
    'giu'),
}));

function _clauseStart(text, end) {
  const head = text.slice(0, end).replace(/[\s.,!?;:\-\u2013\u2014]+$/u, '');
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '), head.lastIndexOf('\n'));
  return sentence === -1 ? 0 : sentence + 2;
}

export function applyVoiceEdits(text) {
  if (!text) return text;
  let out = String(text);
  for (let guard = 0; guard < 50; guard++) {
    let first = null;
    for (const c of _CMD_RES) {
      c.re.lastIndex = 0;
      const m = c.re.exec(out);
      if (m && (!first || m.index < first.index || (m.index === first.index && m[0].length > first.len))) {
        first = { index: m.index, len: m[0].length, kind: c.kind };
      }
    }
    if (!first) break;
    const after = out.slice(first.index + first.len);
    if (first.kind === 'wipe') { out = after; continue; }
    const from = _clauseStart(out, first.index);
    out = (out.slice(0, from) + after).replace(/[ \t]{2,}/g, ' ');
  }
  return out.trim();
}

export function cleanDisfluencies(text) {
  if (!text) return text;
  const tokens = text.split(/(\s+)/);
  const words = tokens.filter((_, i) => i % 2 === 0);
  const spaces = tokens.filter((_, i) => i % 2 === 1);

  const out = [...words];
  for (let len = 4; len >= 1; len--) {
    let i = 0;
    while (i <= out.length - len * 2) {
      const phrase     = out.slice(i, i + len).join(' ').toLowerCase().replace(/[.,!?;:]+$/, '');
      const nextPhrase = out.slice(i + len, i + len * 2).join(' ').toLowerCase().replace(/[.,!?;:]+$/, '');
      if (phrase && phrase === nextPhrase) {
        out.splice(i + len, len);
      } else {
        i++;
      }
    }
  }

  return out.map((w, i) => w + (spaces[i] ?? (i < out.length - 1 ? ' ' : ''))).join('').trim();
}
