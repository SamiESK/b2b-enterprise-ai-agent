
export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _subHtml(sub) {
  const parts = (Array.isArray(sub) ? sub : [sub]).filter(v => v != null && v !== '');
  return parts.map(escHtml).join('<span class="qmac-d"></span>');
}

export function actionCard({ kind = 'file', badge = null, icon = '', title = '', sub = [], busy = false } = {}) {
  const card = document.createElement('div');
  card.className = 'qmac-card' + (busy ? ' qmac-busy' : '') + (kind === 'gone' ? ' qmac-gone' : '');
  const tileCls = ['qmac-tile', 'qmac-' + kind];
  if (badge) tileCls.push('qmac-' + badge);
  const subHtml = _subHtml(sub);
  card.innerHTML =
    `<span class="${tileCls.join(' ')}">${icon || ''}</span>` +
    `<div class="qmac-cbody">` +
      `<span class="qmac-ctitle">${escHtml(title)}</span>` +
      (subHtml ? `<span class="qmac-csub">${subHtml}</span>` : '') +
    `</div>` +
    `<div class="qmac-cact"></div>`;
  return card;
}

export function setCardSub(card, sub) {
  if (!card) return;
  let el = card.querySelector('.qmac-csub');
  const html = _subHtml(sub);
  if (!el && html) {
    el = document.createElement('span');
    el.className = 'qmac-csub';
    card.querySelector('.qmac-cbody')?.appendChild(el);
  }
  if (el) el.innerHTML = html;
}

export function cardButton({ label = '', icon = '', variant = '' } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'qmac-btn' + (variant ? ' qmac-' + variant : '');
  b.innerHTML = (icon || '') + (icon && label ? ' ' : '') + escHtml(label);
  return b;
}

export function busyCard({ kind = 'file', icon = '', title = '', sub = [], bar = false } = {}) {
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-busy';
  const subHtml = _subHtml(sub);
  card.innerHTML =
    `<span class="qmac-tile qmac-${kind}">${icon || ''}</span>` +
    `<div class="qmac-cbody">` +
      `<span class="qmac-ctitle">${escHtml(title)}</span>` +
      (subHtml ? `<span class="qmac-csub">${subHtml}</span>` : '') +
      (bar ? `<div class="qmac-bar"><i></i></div>` : '') +
    `</div>` +
    `<div class="qmac-cact"><span class="qmac-spin"></span></div>`;
  return card;
}

const _FILE_FORMATS = { pdf: 'PDF', csv: 'CSV', xlsx: 'XLSX', docx: 'DOCX', txt: 'TXT', md: 'MD', markdown: 'MD', pptx: 'PPTX', ppt: 'PPTX', powerpoint: 'PPTX' };

export function parseFileMeta(text = '') {
  const i = String(text).indexOf('[FILE]');
  if (i < 0) return null;
  const seg = text.slice(i, i + 400);
  const type  = (seg.match(/"type"\s*:\s*"([a-z0-9]+)"/i) || [])[1];
  const fname = (seg.match(/"filename"\s*:\s*"([^"]+)"/)   || [])[1];
  if (!type && !fname) return null;
  return {
    format: type ? (_FILE_FORMATS[type.toLowerCase()] || type.toUpperCase()) : null,
    name:   fname ? fname.replace(/\.[a-z0-9]+$/i, '') : null,
  };
}

export function syncFileBusyMeta(card, text) {
  if (!card || card._metaSet) return;
  const meta = parseFileMeta(text);
  if (!meta) return;
  setCardSub(card, [meta.format, meta.name].filter(Boolean));
  if (meta.format && meta.name) card._metaSet = true;
}

export function diffLines(oldText = '', newText = '') {
  const a = String(oldText || '').split('\n');
  const b = String(newText || '').split('\n');
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ t: 'same', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'rem', text: a[i] }); i++; }
    else { out.push({ t: 'add', text: b[j] }); j++; }
  }
  while (i < n) out.push({ t: 'rem', text: a[i++] });
  while (j < m) out.push({ t: 'add', text: b[j++] });
  return out;
}

export function renderDiff(oldText, newText) {
  const rows = diffLines(oldText, newText).filter(r => r.t !== 'same' && r.text.trim() !== '');
  if (!rows.length) return '';
  const lines = rows.map(r =>
    `<div class="qmac-dl qmac-${r.t}"><span class="qmac-sg">${r.t === 'add' ? '+' : '−'}</span><span>${escHtml(r.text)}</span></div>`
  ).join('');
  return `<div class="qmac-diff">${lines}</div>`;
}

export function setButton(btn, { label = '', icon = '', variant = null } = {}) {
  if (!btn) return;
  btn.innerHTML = (icon || '') + (icon && label ? ' ' : '') + escHtml(label);
  if (variant) btn.classList.add('qmac-' + variant);
}
