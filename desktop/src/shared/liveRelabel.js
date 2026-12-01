// LIVE speaker relabel + word-level split for the meeting transcript.
//
// During a meeting the far-end lines land labelled "others" and the live
// diarizer (localMeetingStream `_liveDiarTick`) later works out who actually
// spoke — with the SAME word-level re-segmentation the stop pass uses, so what
// the live view shows is what the saved transcript will say. It sends two maps
// keyed by the segment start stringified the SAME way both sides do it
// (`String(seg.start)`, which is what `_appendLiveSegment` stamps on each
// committed line's `data-start`):
//   labels — { startKey: "Speaker N" }: the line is one speaker; rewrite its label.
//   splits — { startKey: [{speaker, text}, …] }: a whisper window that spans a
//            speaker change. The line becomes N stacked pieces, one per run —
//            "Look, he's back now." for Speaker 2, "You want a train?" for
//            Speaker 3 — instead of one label over both people's words.
// Every tick re-diarizes from t=0 with more audio, so a line split on one tick
// can be found to be one speaker on the next (or split differently). Both
// directions rewrite from the payload, never from what is already on screen,
// and the line keeps its element and its `data-start` so later ticks still
// find it.
//
//   removes — [startKey, …]: "Me" lines that were the far end after all. The
//            echo gate (localMeetingStream `_gateMe`) drops mic bleed before it
//            is shown, but it needs a dozen seconds of both feeds before it can
//            tell the channels are coupled; the lines that landed before that
//            are taken back here once it has.
//
// Rules the tests pin: labels/splits never touch the user's own "Me" side
// (that channel is known, not inferred) — and a Me line sharing a key must not
// hide the far-end line behind it; removes touch ONLY the Me side; a key that
// matches no line is skipped; an unchanged split is not re-rendered (no
// flicker). Pure DOM, no module imports — so it runs under jsdom.
export function applyLiveRelabel(root, labels, splits, removes) {
  if (!root) return;
  const doc = root.ownerDocument;
  // Resolve CSS.escape from the line's own document so this works in the browser
  // (global CSS) and under jsdom (window.CSS) alike; the keys are numeric strings
  // so escaping is only defensive.
  const view = doc && doc.defaultView;
  const esc = (view && view.CSS && view.CSS.escape) ? (s) => view.CSS.escape(s) : (s) => String(s);
  // Scoped to the far end, not just keyed: the Me channel stamps `data-start`
  // too, on its own clock that also begins at 0, so the first line of each side
  // routinely shares a key. A bare `[data-start]` lookup returns whichever is
  // first in the DOM — the Me line when the user spoke first — and the far-end
  // line at that key would then never be labelled or split.
  const find = (start) => root.querySelector(`.lm-tx-line.is-others[data-start="${esc(start)}"]`);

  for (const [start, label] of Object.entries(labels || {})) {
    if (!label) continue;
    const line = find(start);
    if (!line) continue;
    if (line.classList.contains('is-split')) unsplit(doc, line); // more audio said: one speaker after all
    const el = line.querySelector('.lm-tx-speaker');
    if (el && el.textContent !== label) el.textContent = label;
  }
  for (const [start, pieces] of Object.entries(splits || {})) {
    if (!Array.isArray(pieces) || pieces.length < 2) continue;
    const line = find(start);
    if (!line) continue;
    split(doc, line, pieces);
  }
  for (const start of Array.isArray(removes) ? removes : []) {
    const line = root.querySelector(`.lm-tx-line.is-me[data-start="${esc(String(start))}"]`);
    if (line) line.remove();
  }
}

function el(doc, className, text) {
  const e = doc.createElement('div');
  e.className = className;
  e.textContent = text;
  return e;
}

// Replace the line's single speaker/text pair with one `.lm-tx-piece` per run.
// The signature of what is on screen is kept on the element so an identical
// payload on the next tick (the common case) leaves the DOM alone.
function split(doc, line, pieces) {
  const sig = JSON.stringify(pieces.map((p) => [String(p.speaker || ''), String(p.text || '')]));
  if (line.dataset.split === sig) return;
  // Keep the whole text once, so an unsplit later can restore the single line.
  if (line.dataset.text == null) {
    const t = line.querySelector('.lm-tx-text');
    line.dataset.text = t ? t.textContent : '';
  }
  line.textContent = '';
  for (const p of pieces) {
    const piece = doc.createElement('div');
    piece.className = 'lm-tx-piece';
    piece.appendChild(el(doc, 'lm-tx-speaker', String(p.speaker || '')));
    piece.appendChild(el(doc, 'lm-tx-text', String(p.text || '')));
    line.appendChild(piece);
  }
  line.classList.add('is-split');
  line.dataset.split = sig;
}

// Back to one speaker/text pair; the caller sets the label right after.
function unsplit(doc, line) {
  const text = line.dataset.text != null
    ? line.dataset.text
    : Array.from(line.querySelectorAll('.lm-tx-text'), (t) => t.textContent).join(' ');
  line.textContent = '';
  line.appendChild(el(doc, 'lm-tx-speaker', ''));
  line.appendChild(el(doc, 'lm-tx-text', text));
  line.classList.remove('is-split');
  delete line.dataset.split;
}
