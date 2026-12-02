export function applyLiveRelabel(root, labels, splits, removes) {
  if (!root) return;
  const doc = root.ownerDocument;
  const view = doc && doc.defaultView;
  const esc = (view && view.CSS && view.CSS.escape) ? (s) => view.CSS.escape(s) : (s) => String(s);
  const find = (start) => root.querySelector(`.lm-tx-line.is-others[data-start="${esc(start)}"]`);

  for (const [start, label] of Object.entries(labels || {})) {
    if (!label) continue;
    const line = find(start);
    if (!line) continue;
    if (line.classList.contains('is-split')) unsplit(doc, line);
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

function split(doc, line, pieces) {
  const sig = JSON.stringify(pieces.map((p) => [String(p.speaker || ''), String(p.text || '')]));
  if (line.dataset.split === sig) return;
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
