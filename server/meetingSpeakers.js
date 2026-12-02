
const ME_LABEL = 'Me';
const OTHERS_LABEL = 'others';

function anonIndex(label) {
  const m = /^Speaker\s+(\d+)$/i.exec(String(label || '').trim());
  return m ? Number(m[1]) : null;
}

function autoSpeakerNames(labels) {
  const seen = [...new Set((labels || []).filter(Boolean).map(String))];

  const rank = new Map();
  seen
    .filter(l => anonIndex(l) !== null)
    .sort((a, b) => anonIndex(a) - anonIndex(b))
    .forEach((l, i) => rank.set(l, `Speaker ${i + 1}`));

  const names = {};
  for (const label of seen) {
    if (label === ME_LABEL) names[label] = ME_LABEL;
    else if (label === OTHERS_LABEL) names[label] = 'Others';
    else names[label] = rank.get(label) || label;
  }
  return names;
}

function hasRealName(speakerNames, label) {
  const value = (speakerNames || {})[label];
  if (!value) return false;
  if (label === ME_LABEL) return false;
  if (anonIndex(value) !== null) return false;
  if (label === OTHERS_LABEL) return value !== 'Others' && value !== OTHERS_LABEL;
  return true;
}

module.exports = { autoSpeakerNames, hasRealName, anonIndex, ME_LABEL, OTHERS_LABEL };
