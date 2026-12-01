/**
 * meetingSpeakers.js — display names for the speaker labels a meeting arrives with.
 *
 * `meetings.speaker_names` is a label -> display-name map. It exists so the UI has
 * something to draw (the list endpoint does not return transcript_json, so the
 * avatars come from this map's KEYS) and something to rename (PATCH /:id/speakers,
 * or an external mapping such as the observed speaker names of ADR 0012).
 *
 * THE BUG THIS EXISTS FOR: it used to be built by numbering every unique label in
 * order of appearance —
 *
 *     uniqueSpeakers.forEach((label, i) => { names[label] = `Speaker ${i + 1}`; });
 *
 * — which renamed "Me" to "Speaker 1". The user recorded a meeting, spoke, and read
 * themselves back as a stranger. The clients label the mic channel "Me" all the way
 * through (live transcript, summary prompt, memory attribution); only the save path
 * threw that away.
 *
 * The labels a client can send are not interchangeable:
 *   · "Me"      — the user's own microphone. Never renamed. Never numbered.
 *   · "others"  — the far end when it was NOT split by speaker: one label covering
 *                 everybody who is not the user. Titled for display, never numbered
 *                 (a number would read as one person).
 *   · "Speaker N" — one anonymous voice. Deepgram counts from 0 and the local
 *                 diarizer from 1, so these ARE renumbered, densely and 1-based,
 *                 among themselves — which is all the original numbering was for.
 *   · anything else — already a real name (observed participant, user rename): kept.
 */

const ME_LABEL = 'Me';
const OTHERS_LABEL = 'others';

/** "Speaker 3" -> 3, anything else -> null. The one anonymous label shape. */
function anonIndex(label) {
  const m = /^Speaker\s+(\d+)$/i.exec(String(label || '').trim());
  return m ? Number(m[1]) : null;
}

/**
 * Build the auto-generated speaker_names map for a set of labels.
 * Every label gets a key (the avatars depend on it); only the anonymous ones
 * get a new value.
 */
function autoSpeakerNames(labels) {
  const seen = [...new Set((labels || []).filter(Boolean).map(String))];

  // Anonymous labels are compacted in numeric order, so 0/1/2 and 1/2/3 both
  // land on 1/2/3 and a gap (a cluster dropped as noise) does not leave a hole.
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

/**
 * Has this label been given a REAL name — by the user, or by an external
 * mapping (e.g. the desktop's UI-observed speaker names, ADR 0012) — as
 * opposed to the placeholder this module generated for it?
 *
 * An earlier external mapping (the since-removed Zoom join-order auto-map)
 * filled in `if (!speakerNames[label])`, which was dead code: the save path had
 * already written a placeholder for every label, so nothing was ever missing
 * and no participant name was ever applied. A placeholder is not a name.
 *
 * And an identity mapping is not automatically a placeholder. The desktop now
 * sends real names AS labels ("Dana Cruz" → "Dana Cruz" after autoSpeakerNames
 * kept it); treating that as unnamed let a later mapping overwrite an observed
 * name with a guess. A label that is not "Me", not "others" and not anonymous
 * IS a name, whatever its value says — only the anonymous shapes are
 * placeholders.
 */
function hasRealName(speakerNames, label) {
  const value = (speakerNames || {})[label];
  if (!value) return false;
  if (label === ME_LABEL) return false;               // "Me" is the user; nothing may rename it
  if (anonIndex(value) !== null) return false;        // "Speaker N" → itself, or renumbered: a placeholder
  if (label === OTHERS_LABEL) return value !== 'Others' && value !== OTHERS_LABEL;   // the un-split far end, titled
  return true;                                        // a real name — assigned, or the label itself
}

module.exports = { autoSpeakerNames, hasRealName, anonIndex, ME_LABEL, OTHERS_LABEL };
