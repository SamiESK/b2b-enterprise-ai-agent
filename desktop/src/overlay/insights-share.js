import QRCode from 'qrcode';
import { esc, showOk, showErr } from './utils.js';
import { fmt, hoursText } from './insights-model.js';

export const QR_URL = 'https://tryquickmind.com';
const NAME_PREF = 'qm_share_name';

const MONO = '"DM Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';
const SANS = '"DM Sans", system-ui, sans-serif';
const PAPER = '#F5F2EA', INK = '#17171A', SOFT = '#4A4A50';
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DOW = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const KIND_ITEMS = [
  ['rewrite', 'REWRITE', 'REWRITES'],
  ['reply', 'REPLY DRAFTED', 'REPLIES DRAFTED'],
  ['dictation', 'DICTATION', 'DICTATIONS'],
  ['explain', 'QUESTION ANSWERED', 'QUESTIONS ANSWERED'],
  ['summarize', 'SUMMARY', 'SUMMARIES'],
  ['extract_tasks', 'TASK LIST', 'TASK LISTS'],
  ['ai', 'VOICE COMMAND', 'VOICE COMMANDS'],
  ['general', 'OTHER REQUEST', 'OTHER REQUESTS'],
];

const dateOf = (key) => new Date(`${key}T12:00:00`);
const stamp = (key, withYear) => {
  const d = dateOf(key);
  return `${MON[d.getMonth()]} ${d.getDate()}${withYear ? `, ${d.getFullYear()}` : ''}`;
};

export function shareFacts(m, { name = '', showName = false } = {}) {
  const first = showName ? String(name || '').trim().split(/\s+/)[0].slice(0, 24) : '';

  const counts = {};
  for (const s of m.commands.mix) counts[s.key] = s.n;
  const named = new Set(KIND_ITEMS.map(([k]) => k));
  for (const [k, n] of Object.entries(counts)) if (!named.has(k)) counts.general = (counts.general || 0) + n;

  const items = [];
  const item = (n, one, many, qty = fmt(n)) => { if (n > 0) items.push({ qty, item: n === 1 ? one : many }); };
  for (const [key, one, many] of KIND_ITEMS) {
    if (key === 'dictation' && m.voice.spoken > 0) item(m.voice.spoken, 'WORD DICTATED', 'WORDS DICTATED');
    else item(counts[key] || 0, one, many);
  }
  if (m.facts.meetings) item(m.facts.meetings.count, 'MEETING CAPTURED', 'MEETINGS CAPTURED');
  item(m.conversations.total, 'CONVERSATION', 'CONVERSATIONS');

  const totals = [];
  if (m.allTime > 0) totals.push({ label: 'COMMANDS', value: fmt(m.allTime) });
  totals.push({ label: 'DAYS USED', value: fmt(m.activeDays) });
  if (m.longest >= 2) totals.push({ label: 'LONGEST STREAK', value: `${fmt(m.longest)} DAYS` });
  const busiest = m.calendar.flatMap((w) => w.days).reduce((a, d) => (d.n > (a ? a.n : 0) ? d : a), null);
  if (busiest) {
    const d = dateOf(busiest.key);
    totals.push({ label: 'BUSIEST DAY', value: `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()}` });
  }

  const start = m.started.key, today = m.todayKey;
  const range = start === today ? stamp(today, true)
    : `${stamp(start, start.slice(0, 4) !== today.slice(0, 4))} – ${stamp(today, true)}`;
  return {
    title: first ? `${first}'s year in words` : 'My year in words',
    who: first.toUpperCase(),
    range,
    day: m.started.dayLabel.toUpperCase(),
    items,
    totals,
    saved: m.timeBack && m.timeBack.backH > 0 ? hoursText(m.timeBack.backH).toUpperCase() : null,
    profile: m.profile ? m.profile.name.toUpperCase() : null,
    url: QR_URL,
  };
}

export function qrMatrix(url = QR_URL) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  return { size: modules.size, dark: (x, y) => !!modules.get(x, y) };
}


const PAPER_W = 640, PAD_X = 52, TEAR = 14, QR_MODULE = 6;
export const SCALE = 2;

const spacing = (ctx, px) => { if ('letterSpacing' in ctx) ctx.letterSpacing = `${px}px`; };

function receiptLines(f, qr) {
  const lines = [];
  const add = (h, draw) => lines.push({ h, draw });
  const text = (ctx, s, x, y, font, color, align, track = 0) => {
    ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align; spacing(ctx, track);
    ctx.fillText(s, x, y);
    spacing(ctx, 0);
  };
  const center = (s, font, color, base, track) => (ctx, y, l, r, mid) => text(ctx, s, mid, y + base, font, color, 'center', track);
  const pair = (a, b, fontA, fontB, color, base) => (ctx, y, l, r) => {
    text(ctx, a, l, y + base, fontA, color, 'left');
    text(ctx, b, r, y + base, fontB, color, 'right');
  };
  const rule = (at) => (ctx, y, l, r) => {
    ctx.save();
    ctx.strokeStyle = INK; ctx.lineWidth = 2; ctx.setLineDash([10, 7]);
    ctx.beginPath(); ctx.moveTo(l, y + at); ctx.lineTo(r, y + at); ctx.stroke();
    ctx.restore();
  };

  add(46, null);
  add(44, center('QuickMind', `600 34px ${SANS}`, INK, 34, -0.8));
  add(30, center('YEAR IN WORDS', `400 17px ${MONO}`, INK, 22, 3));
  add(24, center(f.who ? `${f.who} · ${f.range}` : f.range, `400 15px ${MONO}`, SOFT, 18));
  add(24, center(f.day, `400 15px ${MONO}`, SOFT, 18));
  add(34, rule(22));
  add(26, pair('QTY', 'ITEM', `400 14px ${MONO}`, `400 14px ${MONO}`, SOFT, 16));
  for (const it of f.items) add(37, pair(it.qty, it.item, `500 21px ${MONO}`, `400 21px ${MONO}`, INK, 27));
  add(30, rule(16));
  for (const t of f.totals) add(32, pair(t.label, t.value, `400 18px ${MONO}`, `400 18px ${MONO}`, '#2A2A30', 23));
  add(30, rule(16));
  if (f.saved) {
    add(44, pair('TIME SAVED BY TALKING', f.saved, `500 22px ${MONO}`, `500 30px ${MONO}`, INK, 32));
    add(30, rule(16));
  }
  if (f.profile) add(28, center(`PROFILE: ${f.profile}`, `400 16px ${MONO}`, INK, 20));
  add(28, center('THANK YOU FOR TALKING, NOT TYPING', `400 16px ${MONO}`, SOFT, 20));
  const side = qr.size * QR_MODULE;
  add(side + 34, (ctx, y, l, r, mid) => {
    const x0 = Math.round(mid - side / 2), y0 = Math.round(y + 17);
    ctx.fillStyle = INK;
    for (let qy = 0; qy < qr.size; qy++) {
      for (let qx = 0; qx < qr.size; qx++) if (qr.dark(qx, qy)) ctx.fillRect(x0 + qx * QR_MODULE, y0 + qy * QR_MODULE, QR_MODULE, QR_MODULE);
    }
  });
  add(26, center('SCAN TO TRY QUICKMIND', `400 15px ${MONO}`, INK, 18, 1.8));
  add(24, center('TRYQUICKMIND.COM', `400 14px ${MONO}`, SOFT, 18));
  add(34, null);
  return lines;
}

const paperHeight = (lines) => lines.reduce((a, l) => a + l.h, 0);

export function cardSize(f, qr = qrMatrix(f.url)) {
  return { w: PAPER_W * SCALE, h: (paperHeight(receiptLines(f, qr)) + TEAR) * SCALE };
}

export function drawShareCard(ctx, f, { qr = qrMatrix(f.url) } = {}) {
  const lines = receiptLines(f, qr);
  const paperH = paperHeight(lines);
  ctx.save();
  ctx.scale(SCALE, SCALE);

  ctx.beginPath();
  ctx.moveTo(0, 0); ctx.lineTo(PAPER_W, 0); ctx.lineTo(PAPER_W, paperH);
  const teeth = 32;
  for (let i = teeth - 1; i >= 0; i--) ctx.lineTo(i * PAPER_W / teeth, paperH + (i % 2 ? TEAR : 0));
  ctx.closePath();
  ctx.fillStyle = PAPER;
  ctx.fill();

  ctx.textBaseline = 'alphabetic';
  let y = 0;
  for (const line of lines) {
    if (line.draw) line.draw(ctx, y, PAD_X, PAPER_W - PAD_X, PAPER_W / 2);
    y += line.h;
  }
  ctx.restore();
}


async function paint(canvas, facts, qr) {
  try {
    await Promise.all([document.fonts.load(`500 21px ${MONO}`), document.fonts.load(`400 21px ${MONO}`), document.fonts.load(`600 34px ${SANS}`)]);
  } catch { }
  const { w, h } = cardSize(facts, qr);
  canvas.width = w;
  canvas.height = h;
  drawShareCard(canvas.getContext('2d'), facts, { qr });
}

const pngBytes = (canvas) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? b.arrayBuffer().then((a) => resolve(new Uint8Array(a)), reject) : reject(new Error('No image'))), 'image/png');
});

const ICON = {
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
};

const readPref = () => { try { return localStorage.getItem(NAME_PREF) === '1'; } catch { return false; } };
const writePref = (on) => { try { localStorage.setItem(NAME_PREF, on ? '1' : '0'); } catch { } };

export async function openShare(model) {
  if (!model || document.querySelector('.qi-share')) return;
  const api = window.electronAPI || {};
  let name = '';
  try { const u = await api.getAuthUser?.(); name = (u && u.name) || ''; } catch { }
  const mac = api.platform === 'darwin' && typeof api.shareMenu === 'function';
  let showName = !!name && readPref();

  const backdrop = document.createElement('div');
  backdrop.className = 'qm-dlg-backdrop';
  backdrop.innerHTML = `
    <div class="qm-dlg qi-share" role="dialog" aria-modal="true" aria-labelledby="qiShareTitle">
      <div class="qi-share__card"><canvas aria-label="Your receipt"></canvas></div>
      <div class="qi-share__side">
        <div class="qi-share__head">
          <div class="m-title" id="qiShareTitle">Share your year</div>
          <button class="qi-share__x" data-act="close" aria-label="Close">${ICON.close}</button>
        </div>
        <p class="m-body">A receipt of your year with QuickMind: everything you did, item by item, ready to post or send to a friend.</p>
        ${name ? `<button class="qi-share__opt" role="switch" aria-checked="${showName}" data-act="name">
          <span class="qi-switch" aria-hidden="true"></span>
          <span>Show my first name<small>${esc(name.trim().split(/\s+/)[0])}</small></span>
        </button>` : ''}
        <div class="qi-share__private">${ICON.lock}<span>Only counts are on it: nothing you said or wrote, and no app names. Its code opens tryquickmind.com.</span></div>
        <div class="qi-share__actions">
          ${mac ? `<button class="mbtn blue qi-share__main" data-act="menu">${ICON.share}Share…</button>` : ''}
          <div class="qi-share__row">
            <button class="mbtn ${mac ? 'ghost' : 'blue'}" data-act="copy">${ICON.copy}Copy image</button>
            <button class="mbtn ghost" data-act="save">${ICON.save}Save…</button>
          </div>
        </div>
      </div>
    </div>`;

  const blurTargets = () => document.querySelectorAll('.main, .sidebar');
  blurTargets().forEach((el) => el.classList.add('qm-dlg-blurred'));
  const canvas = backdrop.querySelector('canvas');
  const qr = qrMatrix(QR_URL);
  const facts = () => shareFacts(model, { name, showName });
  const fileName = () => `QuickMind - ${facts().title}`;
  let png = null;
  const draw = () => {
    png = paint(canvas, facts(), qr).then(() => pngBytes(canvas));
    png.catch(() => { });
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    if (!document.querySelector('.qm-dlg-backdrop')) blurTargets().forEach((el) => el.classList.remove('qm-dlg-blurred'));
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);

  let busy = false;
  const act = async (what, btn) => {
    if (busy) return;
    busy = true;
    btn.classList.add('is-busy');
    try {
      const bytes = await png;
      if (what === 'copy') {
        const r = await api.shareCopyImage(bytes);
        if (!r || !r.ok) throw new Error((r && r.error) || 'Could not copy the image.');
        showOk('Image copied', 'Paste it into a post or a message.');
      } else if (what === 'save') {
        const r = await api.shareSaveImage(bytes, fileName());
        if (r && r.ok) showOk('Image saved', r.name);
        else if (!r || !r.canceled) throw new Error((r && r.error) || 'Could not save the image.');
      } else if (what === 'menu') {
        const b = btn.getBoundingClientRect();
        const r = await api.shareMenu(bytes, fileName(), { x: Math.round(b.left), y: Math.round(b.bottom + 4) });
        if (!r || !r.ok) throw new Error((r && r.error) || 'Could not open sharing.');
      }
    } catch (e) {
      showErr(e.message || 'Something went wrong.');
    } finally {
      busy = false;
      btn.classList.remove('is-busy');
    }
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) return close();
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const what = btn.dataset.act;
    if (what === 'close') return close();
    if (what === 'name') {
      showName = !showName;
      writePref(showName);
      btn.setAttribute('aria-checked', String(showName));
      draw();
      return;
    }
    act(what, btn);
  });

  document.body.appendChild(backdrop);
  draw();
  backdrop.querySelector('.qi-share__actions .mbtn')?.focus();
}
