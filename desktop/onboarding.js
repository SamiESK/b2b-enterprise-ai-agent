'use strict';

const API = window.electronAPI || {};
const IS_MAC = (API.platform || navigator.platform).toLowerCase().includes('mac') || API.platform === 'darwin';

const OB = {
  ink: 'rgba(255,255,255,0.96)', ink2: 'rgba(255,255,255,0.62)', ink3: 'rgba(255,255,255,0.42)',
  ink4: 'rgba(255,255,255,0.26)', accent: '#2563EB', green: '#22C55E', danger: '#EF4444',
};
const LOGO = 'assets/icons/quickmind-wordmark.svg';
const BRAIN = 'assets/icons/1-icon.png';
const brainMark = (h = 26) => el('img', { src: BRAIN, alt: '', draggable: 'false', style: { height: h + 'px', width: 'auto', display: 'block' } });

const LEGAL_URLS = {
  terms:   'https://www.tryquickmind.com/terms-of-service.html',
  privacy: 'https://www.tryquickmind.com/privacy-policy.html',
};
function legalLink(label, url) {
  return el('span', { class: 'ob-check__link', role: 'link', tabindex: '0',
    onClick: (e) => { e.preventDefault(); e.stopPropagation(); try { API.openExternalUrl?.(url); } catch {} },
    onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); try { API.openExternalUrl?.(url); } catch {} } },
  }, label);
}

/* input limits + validation (client-side guard; the server validates too) */
const LIMITS = { name: 80, email: 254, password: 256 };
const OTP_LEN = 8;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isValidEmail = (e) => typeof e === 'string' && e.length <= LIMITS.email && EMAIL_RE.test(e);
const cleanText = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k.slice(0, 2) === 'on' && typeof v === 'function') e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.appendChild(typeof kid === 'string' || typeof kid === 'number' ? document.createTextNode(String(kid)) : kid);
  }
  return e;
}
function svg(markup) {
  const t = document.createElement('template');
  t.innerHTML = markup.trim();
  return t.content.firstElementChild;
}

const stroke = (c, w = 1.7) => `stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" fill="none"`;
const I = {
  back: (s = 24, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10.2" stroke="${c}" stroke-opacity="0.35" stroke-width="1.3"/><path d="M13.5 8.5 10 12l3.5 3.5" ${stroke(c, 1.6)}/></svg>`),
  mic: (s = 18, c = '#fff') => svg(`<svg width="${s}" height="${s * 1.18}" viewBox="0 0 16 19" fill="none"><rect x="4.4" y="1" width="7.2" height="10.5" rx="3.6" ${stroke(c, 1.6)}/><path d="M1.6 8.6a6.4 6.4 0 0 0 12.8 0M8 14.8V18" ${stroke(c, 1.6)}/></svg>`),
  micGlyph: (s = 26, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><rect x="9" y="2.5" width="6" height="11" rx="3" ${stroke(c, 1.8)}/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" ${stroke(c, 1.8)}/></svg>`),
  brain: (s = 18, c = '#fff') => svg(`<svg width="${s}" height="${s}" viewBox="0 0 20 20" fill="none"><path d="M8.4 3.2A2.3 2.3 0 0 0 5 5.2a2.2 2.2 0 0 0-1.5 3.4A2.4 2.4 0 0 0 4 12.8a2.2 2.2 0 0 0 2 2.6 2.1 2.1 0 0 0 2.4 1.4V3.2Z" ${stroke(c, 1.4)}/><path d="M11.6 3.2A2.3 2.3 0 0 1 15 5.2a2.2 2.2 0 0 1 1.5 3.4A2.4 2.4 0 0 1 16 12.8a2.2 2.2 0 0 1-2 2.6 2.1 2.1 0 0 1-2.4 1.4V3.2Z" ${stroke(c, 1.4)}/><path d="M8.4 7.2H6.6M8.4 11.4H6M11.6 7.2h1.8M11.6 11.4h2" ${stroke(c, 1.2)}/></svg>`),
  plus: (s = 16, c = OB.ink, w = 1.9) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none"><path d="M8 2v12M2 8h12" ${stroke(c, w)}/></svg>`),
  send: (s = 17, c = '#fff') => svg(`<svg width="${s}" height="${s}" viewBox="0 0 18 18" fill="none"><path d="M9 15V4M4 9l5-5 5 5" ${stroke(c, 2)}/></svg>`),
  chevR: (s = 14, c = OB.ink3) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 14 14" fill="none"><path d="M5 3l4 4-4 4" ${stroke(c, 1.6)}/></svg>`),
  meeting: (s = 16, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none"><rect x="2.5" y="4" width="7.5" height="8" rx="1.3" ${stroke(c, 1.4)}/><path d="M10 6.4L13.5 4.5v7L10 9.6" ${stroke(c, 1.4)}/></svg>`),
  notes: (s = 16, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none"><rect x="2.5" y="1.8" width="11" height="12.4" rx="2" ${stroke(c, 1.4)}/><path d="M5 5.6h6M5 8.2h6M5 10.8h3.6" ${stroke(c, 1.4)}/></svg>`),
  pencil: (s = 16, c = '#fff') => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>`),
  swirl: (s = 22, c = '#fff') => svg(`<svg width="${s}" height="${s}" viewBox="0 0 40 40" fill="none"><path d="M20 33C13 33 8 28 8 21C8 15 12 9 18 9" stroke="${c}" stroke-width="2.1" stroke-linecap="round"/><path d="M20 33C26 33 30 28 30 22C30 17 26 13 21 13" stroke="${c}" stroke-width="2.1" stroke-linecap="round"/><path d="M14 21C14 16 17 12 22 12C28 12 32 16 32 22" stroke="${c}" stroke-width="2.1" stroke-linecap="round"/><path d="M20 7C24 7 27 9 29 12" stroke="${c}" stroke-width="2.1" stroke-linecap="round"/><path d="M26 22C26 25 24 27 21 27C18 27 16 25 16 22" stroke="${c}" stroke-width="2.1" stroke-linecap="round"/></svg>`),
  file: (s = 16, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none"><path d="M3.5 2h5L12 5.5V14h-8.5V2Z" ${stroke(c, 1.4)}/><path d="M8.5 2v3.5H12" ${stroke(c, 1.4)}/></svg>`),
  recordDot: (s = 16, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.4" ${stroke(c, 1.4)}/><circle cx="8" cy="8" r="2.6" fill="${c}"/></svg>`),
  screen: (s = 22, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><rect x="2.5" y="4" width="19" height="13" rx="2.5" ${stroke(c, 1.7)}/><path d="M9 21h6M12 17.5V21" ${stroke(c, 1.7)}/></svg>`),
  accessibility: (s = 22, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="4.4" r="1.9" ${stroke(c, 1.7)}/><path d="M4 8.5c2.6 1.2 5 1.7 8 1.7s5.4-.5 8-1.7M12 10.2V15M12 15l-3 6M12 15l3 6" ${stroke(c, 1.7)}/></svg>`),
  stacked: (s = 30, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 30 30" fill="none"><rect x="4" y="4" width="13" height="13" rx="3.2" ${stroke(c, 2)}/><rect x="13" y="13" width="13" height="13" rx="3.2" ${stroke(c, 2)} fill="#fff"/></svg>`),
  cursorBox: (s = 26, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 26 26" fill="none"><path d="M4 4h7M4 4v7M22 4h-3M4 22v-3" ${stroke(c, 2)}/><path d="M12 11l9 3.5-3.7 1.4L15.8 20 12 11Z" ${stroke(c, 1.8)}/></svg>`),
  contextTop: (s = 26, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 26 26" fill="none"><rect x="4" y="4" width="18" height="18" rx="4" ${stroke(c, 2)}/><path d="M9 9.5l4-2.5 4 2.5" ${stroke(c, 2)}/></svg>`),
  check: (s = 14, c = '#fff', w = 2) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 14 14" fill="none"><path d="M2.5 7.2 5.6 10.3 11.5 4" ${stroke(c, w)}/></svg>`),
  arrowDown: (s = 22, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><path d="M12 4v16M6 14l6 6 6-6" ${stroke(c, 1.9)}/></svg>`),
  arrowRight: (s = 28, c = OB.ink) => svg(`<svg width="${s}" height="${s * 0.6}" viewBox="0 0 40 24" fill="none"><path d="M3 12h32M28 5l7 7-7 7" ${stroke(c, 2)}/></svg>`),
  x: (s = 12, c = '#fff', w = 1.7) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" ${stroke(c, w)}/></svg>`),
  minus: (s = 15, c = OB.ink2) => svg(`<svg width="${s}" height="3" viewBox="0 0 15 3" fill="none"><path d="M1.5 1.5h12" ${stroke(c, 1.8)}/></svg>`),
  gear: (s = 17, c = OB.ink2) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="3" ${stroke(c, 1.7)}/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" ${stroke(c, 1.5)}/></svg>`),
  history: (s = 17, c = OB.ink2) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" ${stroke(c, 1.7)}/><path d="M3 3v5h5M12 7v5l3.5 2" ${stroke(c, 1.7)}/></svg>`),
  refresh: (s = 14, c = OB.ink3) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><path d="M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5" ${stroke(c, 1.8)}/></svg>`),
  copy: (s = 14, c = OB.ink3) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><rect x="9" y="9" width="12" height="12" rx="2.5" ${stroke(c, 1.8)}/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" ${stroke(c, 1.8)}/></svg>`),
  speaker: (s = 14, c = OB.ink3) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><path d="M11 5 6 9H2v6h4l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" ${stroke(c, 1.8)}/></svg>`),
  safari: (s = 22) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 40 40" fill="none"><defs><linearGradient id="obSafariBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#19A9F5"/><stop offset="1" stop-color="#0A5BD8"/></linearGradient></defs><circle cx="20" cy="20" r="18.5" fill="url(#obSafariBg)"/><circle cx="20" cy="20" r="15.5" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="1.2"/>${[0,45,90,135,180,225,270,315].map(a => `<line x1="20" y1="5.5" x2="20" y2="8" stroke="#fff" stroke-width="1.2" transform="rotate(${a} 20 20)"/>`).join('')}<path d="M27.5 12.5 22.6 22.6 17.4 17.4Z" fill="#FF3B30"/><path d="M12.5 27.5 17.4 17.4 22.6 22.6Z" fill="#F2F2F7"/></svg>`),
  asterisk: (s = 12, c = '#fff') => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9" ${stroke(c, 2.6)}/></svg>`),
  sliders: (s = 17, c = OB.ink2) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 18 16" fill="none"><path d="M1 3.5h9M14 3.5h3M1 12.5h4M9 12.5h8" ${stroke(c, 1.6)}/><circle cx="12" cy="3.5" r="2" ${stroke(c, 1.6)}/><circle cx="7" cy="12.5" r="2" ${stroke(c, 1.6)}/></svg>`),
  clock: (s = 17, c = OB.ink2) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 18 18" fill="none"><circle cx="9" cy="9" r="7.2" ${stroke(c, 1.6)}/><path d="M9 5v4l2.8 1.6" ${stroke(c, 1.6)}/></svg>`),
  pillGlyph: (s = 30, c = OB.ink) => svg(`<svg width="${s}" height="${s * 0.5}" viewBox="0 0 40 20" fill="none"><rect x="1.2" y="1.2" width="37.6" height="17.6" rx="8.8" ${stroke(c, 2)}/><path d="M11 7v6M15 5v10M19 8v4M23 5v10M27 7v6" ${stroke(c, 1.7)}/></svg>`),
  edit: (s = 14, c = OB.ink3) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 14 14" fill="none"><path d="M9.5 2.5l2 2L5 11l-2.5.5L3 9l6.5-6.5Z" ${stroke(c, 1.4)}/></svg>`),
  terminal: (s = 26, c = OB.ink) => svg(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none"><rect x="2.5" y="4" width="19" height="16" rx="4" ${stroke(c, 1.8)}/><path d="M7 10l3 2.5L7 15M12.5 15.5h4" ${stroke(c, 1.8)}/></svg>`),
  miniBars: (c = OB.ink) => svg(`<svg width="22" height="16" viewBox="0 0 22 16" fill="none">${[3, 7, 11, 15, 19].map((x, i) => `<rect x="${x}" y="${[5, 2, 0, 3, 6][i]}" width="2.4" height="${[6, 12, 16, 10, 4][i]}" rx="1.2" fill="${c}"/>`).join('')}</svg>`),
  closeWin: () => svg(`<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`),
  minWin: () => svg(`<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2.5 6h7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`),
  google: () => svg(`<svg width="18" height="18" viewBox="0 0 18 18"><path fill="#4285F4" d="M17.6 9.2c0-.6 0-1.1-.2-1.7H9v3.3h4.8a4 4 0 0 1-1.8 2.7v2.2h2.9c1.7-1.5 2.7-3.8 2.7-6.5Z"/><path fill="#34A853" d="M9 18c2.4 0 4.5-.8 6-2.2l-2.9-2.3c-.8.5-1.8.9-3.1.9-2.4 0-4.4-1.6-5.1-3.8H.8v2.4A9 9 0 0 0 9 18Z"/><path fill="#FBBC05" d="M3.9 10.7a5.4 5.4 0 0 1 0-3.4V4.9H.8a9 9 0 0 0 0 8.2l3.1-2.4Z"/><path fill="#EA4335" d="M9 3.6c1.3 0 2.5.5 3.4 1.3l2.6-2.6A9 9 0 0 0 .8 4.9l3.1 2.4C4.6 5.1 6.6 3.6 9 3.6Z"/></svg>`),
  microsoft: () => svg(`<svg width="18" height="18" viewBox="0 0 18 18"><path fill="#F25022" d="M0 0h8.5v8.5H0z"/><path fill="#7FBA00" d="M9.5 0H18v8.5H9.5z"/><path fill="#00A4EF" d="M0 9.5h8.5V18H0z"/><path fill="#FFB900" d="M9.5 9.5H18V18H9.5z"/></svg>`),
  apple: (c = OB.ink) => svg(`<svg width="18" height="19" viewBox="-1 0 18 19" fill="${c}"><path d="M14 14.5c-.4.9-.6 1.3-1.1 2.1-.7 1.1-1.7 2.4-2.9 2.4-1.1 0-1.4-.7-2.9-.7s-1.8.7-2.9.7c-1.2 0-2.1-1.2-2.8-2.2C-.6 14-.9 9.7 1 7.4c.9-1.1 2.2-1.7 3.4-1.7 1.3 0 2 .7 3 .7s1.6-.7 3-.7c1.1 0 2.2.6 3 1.6-2.6 1.5-2.2 5.2.6 6.2ZM10.5 4.3c.5-.7.9-1.6.8-2.6-.8 0-1.8.6-2.4 1.3-.5.6-1 1.5-.8 2.5.9.1 1.8-.5 2.4-1.2Z"/></svg>`),
  favFb: () => el('span', { class: '', style: { width: '18px', height: '18px', borderRadius: '50%', background: '#1877F2', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, fontSize: '11px', fontWeight: 700, color: '#fff', fontFamily: 'Georgia, serif' } }, 'f'),
  favFigma: () => svg(`<svg width="18" height="18" viewBox="0 0 18 18"><path fill="#1ABCFE" d="M9 9a3 3 0 1 1 6 0 3 3 0 0 1-6 0Z"/><path fill="#0ACF83" d="M3 15a3 3 0 0 1 3-3h3v3a3 3 0 1 1-6 0Z"/><path fill="#FF7262" d="M9 0v6h3a3 3 0 1 0 0-6H9Z"/><path fill="#F24E1E" d="M3 3a3 3 0 0 1 3-3h3v6H6a3 3 0 0 1-3-3Z"/><path fill="#A259FF" d="M3 9a3 3 0 0 1 3-3h3v6H6a3 3 0 0 1-3-3Z"/></svg>`),
};

function waveform(color = '#fff', bars = 13, h = 18) {
  const heights = [0.4, 0.7, 1, 0.6, 0.9, 0.5, 0.8, 1, 0.55, 0.85, 0.45, 0.75, 0.6];
  const wrap = el('span', { class: 'ob-wave', style: { height: h + 'px' } });
  for (let i = 0; i < bars; i++) {
    wrap.appendChild(el('i', { style: {
      background: color, height: h + 'px',
      transform: `scaleY(${heights[i % heights.length]})`,
      animation: `obWave ${0.7 + (i % 4) * 0.12}s ease-in-out ${i * 0.06}s infinite`,
    } }));
  }
  return wrap;
}

function primaryBtn(label, onClick, { full, size, tone, style } = {}) {
  const cls = ['ob-btn'];
  if (size === 'lg') cls.push('ob-btn--lg');
  if (size === 'sm') cls.push('ob-btn--sm');
  if (full) cls.push('ob-btn--full');
  if (tone === 'navy') cls.push('ob-btn--navy');
  return el('button', { class: cls.join(' '), type: 'button', onClick, style }, label);
}
function ghostLink(label, onClick, { underline = true, ink2 } = {}) {
  const cls = ['ob-link'];
  if (!underline) cls.push('ob-link--plain');
  if (ink2) cls.push('ob-link--ink2');
  return el('button', { class: cls.join(' '), type: 'button', onClick }, label);
}
function field(placeholder, type = 'text', id, maxlength) {
  return el('input', { class: 'ob-field', type, placeholder, id, autocomplete: 'off', spellcheck: 'false', maxlength });
}
function roundCheck(checked, onToggle, labelNode) {
  let on = checked;
  const box = el('span', { class: 'ob-check__box' + (on ? ' ob-check__box--on' : '') }, on ? I.check(10, '#fff', 2.4) : null);
  const btn = el('button', { class: 'ob-check', type: 'button', onClick: () => {
    on = !on;
    box.className = 'ob-check__box' + (on ? ' ob-check__box--on' : '');
    box.innerHTML = '';
    if (on) box.appendChild(I.check(10, '#fff', 2.4));
    btn._checked = on;
    if (onToggle) onToggle(on);
  } }, box, el('span', { class: 'ob-check__label' }, labelNode));
  btn._checked = on;
  return btn;
}

function hotkeyChip(keys, { big, editable, glow, capturing, onClick } = {}) {
  const cls = ['ob-chip'];
  if (big) cls.push('ob-chip--big');
  if (glow) cls.push('ob-chip--glow');
  if (editable) cls.push('ob-chip--editable');
  if (capturing) cls.push('ob-chip--capturing');
  const kids = [];
  keys.forEach((k, i) => {
    if (i > 0) kids.push(el('span', { class: 'ob-chip__plus' }, '+'));
    kids.push(el('span', { class: 'ob-chip__key' + (k.length > 1 ? ' ob-chip__key--word' : '') }, k));
  });
  if (editable) kids.push(el('span', { class: 'ob-chip__edit' }, I.edit(14)));
  return el('div', { class: cls.join(' '), onClick, style: onClick ? { cursor: 'pointer' } : undefined }, kids);
}

const PILL_BASE_H = 44;

function createListener() {
  let stream = null, rec = null, chunks = [], mime = '';
  let actx = null, analyser = null, raf = 0, levelCb = null;
  let peak = 0;
  let state = 'idle';
  let pending = null;
  let gen = 0;

  function release() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (actx) { try { actx.close(); } catch {} actx = null; }
    analyser = null;
    if (stream) { try { stream.getTracks().forEach(t => t.stop()); } catch {} stream = null; }
    if (levelCb) { try { levelCb(0); } catch {} }
  }

  function meter() {
    if (!analyser) return;
    const buf = new Uint8Array(analyser.fftSize);
    const tick = () => {
      if (!analyser) return;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const level = Math.min(1, Math.sqrt(sum / buf.length) * 6);
      if (level > peak) peak = level;
      if (levelCb) { try { levelCb(level); } catch {} }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }

  return {
    get state() { return state; },
    get peak() { return peak; },
    onLevel(cb) { levelCb = typeof cb === 'function' ? cb : null; },

    async start() {
      if (pending) await pending;
      if (state !== 'idle') return false;
      const my = ++gen;
      pending = (async () => {
        let s;
        try {
          s = await navigator.mediaDevices.getUserMedia({ audio: {
            echoCancellation: true, noiseSuppression: true, autoGainControl: true,
            channelCount: 1, sampleRate: { ideal: 16000 },
          } });
        } catch (err) {
          release();
          const missing = err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError' || err.name === 'OverconstrainedError');
          if (!missing) { try { API.micPermissionDenied && API.micPermissionDenied(); } catch {} }
          return false;
        }
        if (my !== gen) { try { s.getTracks().forEach((t) => t.stop()); } catch {} return false; }
        stream = s;
        peak = 0;
        mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
          : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
        chunks = [];
        try {
          rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 128000 } : undefined);
        } catch { release(); return false; }
        rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
        rec.start(250);
        try {
          actx = new (window.AudioContext || window.webkitAudioContext)();
          analyser = actx.createAnalyser();
          analyser.fftSize = 512;
          analyser.smoothingTimeConstant = 0.75;
          actx.createMediaStreamSource(stream).connect(analyser);
          meter();
        } catch { }
        state = 'listening';
        try { window.QMSound && window.QMSound.play('dictation', 'start'); } catch {}
        return true;
      })();
      try { return await pending; } finally { pending = null; }
    },

    async stop() {
      if (pending && !(await pending)) return '';
      if (state !== 'listening' || !rec) return '';
      state = 'transcribing';
      try { window.QMSound && window.QMSound.play('dictation', 'stop'); } catch {}
      await new Promise((res) => { rec.onstop = res; try { rec.stop(); } catch { res(); } });
      release();
      if (!chunks.length) { state = 'idle'; return ''; }
      try {
        const blob = new Blob(chunks, mime ? { type: mime } : undefined);
        const data = await API.transcribeAudio(await blob.arrayBuffer(), mime);
        return String((data && data.transcript) || '').trim();
      } catch (e) {
        console.warn('[onboarding] transcribe failed:', e && e.message);
        return '';
      } finally { state = 'idle'; }
    },

    cancel() {
      gen++;
      if (rec && state === 'listening') { try { rec.onstop = null; rec.stop(); } catch {} }
      release();
      chunks = []; rec = null; state = 'idle';
    },
  };
}

/* The pill's bars. With `onBars` the CSS loop is switched OFF and the caller
   drives every bar from REAL microphone amplitude instead — the difference
   between a graphic that animates whether or not a mic exists and one that
   proves the machine is hearing you, which is the entire point of the demo.
   onBars receives a setLevel(0..1). */
function _pillWave(s, onBars) {
  const delays = [0, .08, .16, .24, .32, .24, .16, .08, 0, .08, .16];
  const h = Math.max(12, Math.round(18 * s));
  const w = Math.max(2, Math.round(2.5 * s));
  const wrap = el('div', { style: { display: 'flex', alignItems: 'center', gap: Math.round(3 * s) + 'px', flex: '1', justifyContent: 'center' } });
  const bars = delays.map(d => {
    const b = el('i', { style: {
      width: w + 'px', height: h + 'px', borderRadius: '99px', background: 'rgba(255,255,255,0.95)',
      transformOrigin: 'center', display: 'block',
      animation: onBars ? 'none' : `obWaveReal 0.9s ease-in-out ${d}s infinite`,
    } });
    wrap.appendChild(b);
    return b;
  });
  if (onBars) {
    const mid = (bars.length - 1) / 2;
    const weight = bars.map((_, i) => 0.55 + 0.45 * Math.cos((i - mid) / mid * 1.15));
    bars.forEach(b => { b.style.transition = 'transform 90ms linear'; b.style.transform = 'scaleY(0.2)'; });
    onBars((level) => {
      const L = Math.max(0, Math.min(1, Number(level) || 0));
      bars.forEach((b, i) => { b.style.transform = `scaleY(${(0.18 + 0.82 * L * weight[i]).toFixed(3)})`; });
    });
  }
  return wrap;
}

function _pillCircle(kind, s, onClick, glow) {
  const sz = Math.round(36 * s), ic = Math.round(18 * s);
  const isAi = kind === 'ai';
  const base = isAi
    ? 'inset 0 1px 0 rgba(255,255,255,0.15), 0 2px 10px rgba(29,78,216,0.45)'
    : 'inset 0 1px 0 rgba(255,255,255,0.06), 0 2px 8px rgba(0,0,0,0.40)';
  const ring = glow ? (isAi ? ', 0 0 0 4px rgba(37,99,235,0.32)' : ', 0 0 0 4px rgba(255,255,255,0.20)') : '';
  const aiIc = Math.round(30 * s);
  const icon = isAi
    ? el('img', { src: 'assets/icons/1-icon.png', alt: 'QuickMind', draggable: 'false', style: { width: aiIc + 'px', height: aiIc + 'px', objectFit: 'contain' } })
    : el('img', { src: 'assets/icons/li_mic.svg', alt: '', draggable: 'false', style: { width: ic + 'px', height: ic + 'px', objectFit: 'contain' } });
  return el('button', { type: 'button', onClick: onClick || undefined, disabled: !onClick, style: {
    width: sz + 'px', height: sz + 'px', flex: `0 0 ${sz}px`, borderRadius: '50%', border: 'none', padding: 0,
    background: isAi ? '#1d4ed8' : '#1e1e20', boxShadow: base + ring,
    display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: onClick ? 'pointer' : 'default',
  } }, icon);
}

function activationPill({ mode = 'idle', onMic, onAi, attention, height = 44, app: appMark }) {
  const s = height / PILL_BASE_H;
  const W = Math.round(135 * s), app = Math.round(28 * s), appImg = Math.round(22 * s);
  const mark = appMark
    ? appMark(appImg)
    : el('img', { src: 'assets/integrations/Slack_icon_2019.svg', alt: '', draggable: 'false', style: { width: appImg + 'px', height: appImg + 'px', objectFit: 'contain' } });
  return el('div', { style: {
    width: W + 'px', height: height + 'px', background: '#0a0a0b', borderRadius: '999px',
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: `${Math.round(4 * s)}px ${Math.round(6 * s)}px`, overflow: 'hidden',
    boxShadow: '0 10px 26px rgba(0,0,0,0.28)', animation: attention ? 'obFloat 2.6s ease-in-out infinite' : 'none',
  } },
    _pillCircle('mic', s, onMic, attention && mode === 'dictation'),
    el('span', { style: { width: app + 'px', height: app + 'px', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: `0 0 ${app}px` } }, mark),
    _pillCircle('ai', s, onAi, attention && (mode === 'command' || mode === 'ai')));
}

function recordStrip({ mode = 'dictation', onStop, onCancel, height = 52, onBars }) {
  const s = height / PILL_BASE_H;
  const command = mode === 'command' || mode === 'ai';
  const bg = command ? '#1d4ed8' : '#09090b';
  const W = Math.round(135 * s);
  const ctlBtn = (isStop) => {
    const sz = Math.round(22 * s);
    return el('button', { type: 'button', 'aria-label': isStop ? 'Stop' : 'Cancel', onClick: (isStop ? onStop : (onCancel || onStop)), style: {
      width: sz + 'px', height: sz + 'px', flex: `0 0 ${sz}px`, borderRadius: '50%', border: 'none', padding: 0,
      background: isStop ? 'rgba(113,113,122,0.20)' : 'rgba(113,113,122,0.22)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
    } }, isStop ? I.check(Math.round(12 * s), '#22c55e', 2.5) : I.x(Math.round(11 * s), 'rgba(255,255,255,0.9)', 2.2));
  };
  return el('div', { style: {
    width: W + 'px', height: height + 'px', background: bg, borderRadius: '999px',
    display: 'flex', alignItems: 'center', gap: Math.round(6 * s) + 'px', padding: `0 ${Math.round(10 * s)}px`,
    overflow: 'hidden', boxShadow: `0 10px 28px rgba(0,0,0,0.4), 0 0 0 2px ${bg}`,
    animation: 'obPop 0.28s cubic-bezier(0.22,1,0.36,1)',
  } }, ctlBtn(true), _pillWave(s, onBars), ctlBtn(false));
}

function progressDots(total, active, onSelect) {
  const wrap = el('div', { class: 'ob-dots' + (onSelect ? ' ob-dots--nav' : '') });
  for (let i = 0; i < total; i++) {
    const cls = 'ob-dots__d' + (i === active ? ' ob-dots__d--on' : '');
    wrap.appendChild(onSelect
      ? el('button', { class: cls, type: 'button', 'aria-label': `Slide ${i + 1} of ${total}`, onClick: () => onSelect(i) })
      : el('div', { class: cls }));
  }
  return wrap;
}

/* ───────────────────────── shortcuts ───────────────────────── */
function soloKeyOf(accel) {
  const S = window.QMSoloKey;
  return S ? S.soloKeyByName(accel) : null;
}
function formatAccel(accel) {
  if (!accel) return IS_MAC ? ['⌥', 'Space'] : ['Alt', 'Space'];
  const solo = soloKeyOf(accel);
  if (solo) return [window.QMSoloKey.soloKeyLabel(solo, IS_MAC ? 'darwin' : 'win32')];
  return accel.split('+').map(part => {
    const p = part.trim();
    switch (p) {
      case 'CommandOrControl': case 'CmdOrCtrl': return IS_MAC ? '⌘' : 'Ctrl';
      case 'Command': case 'Cmd': case 'Meta': case 'Super': return IS_MAC ? '⌘' : 'Win';
      case 'Control': case 'Ctrl': return IS_MAC ? '⌃' : 'Ctrl';
      case 'Alt': case 'Option': return IS_MAC ? '⌥' : 'Alt';
      case 'Shift': return IS_MAC ? '⇧' : 'Shift';
      case 'Space': return 'Space';
      case 'Fn': case 'fn': case 'Globe': return 'Fn';
      default: return p.length === 1 ? p.toUpperCase() : p;
    }
  });
}
function matchAccel(e, accel) {
  if (!accel) return false;
  const parts = accel.split('+').map(p => p.trim());
  let needCtrl = false, needAlt = false, needShift = false, needMeta = false, key = null;
  for (const p of parts) {
    if (p === 'CommandOrControl' || p === 'CmdOrCtrl') { IS_MAC ? (needMeta = true) : (needCtrl = true); }
    else if (p === 'Command' || p === 'Cmd' || p === 'Meta' || p === 'Super' || p === 'Win') needMeta = true;
    else if (p === 'Control' || p === 'Ctrl') needCtrl = true;
    else if (p === 'Alt' || p === 'Option') needAlt = true;
    else if (p === 'Shift') needShift = true;
    else key = p;
  }
  if (e.ctrlKey !== needCtrl || e.altKey !== needAlt || e.shiftKey !== needShift || e.metaKey !== needMeta) return false;
  if (!key) return true;
  const ek = e.key === ' ' ? 'Space' : e.key;
  return ek.toLowerCase() === key.toLowerCase();
}
function isKeyOf(e, accel) {
  const solo = soloKeyOf(accel);
  if (solo) return e.code === solo.side;
  const ek = (e.key === ' ' ? 'Space' : String(e.key || '')).toLowerCase();
  return String(accel || '').split('+').map((p) => p.trim()).some((p) => {
    if (p === 'CommandOrControl' || p === 'CmdOrCtrl') return e.key === (IS_MAC ? 'Meta' : 'Control');
    if (p === 'Command' || p === 'Cmd' || p === 'Meta' || p === 'Super' || p === 'Win') return e.key === 'Meta';
    if (p === 'Control' || p === 'Ctrl') return e.key === 'Control';
    if (p === 'Alt' || p === 'Option') return e.key === 'Alt';
    if (p === 'Shift') return e.key === 'Shift';
    return !!p && (e.code === `Key${p.toUpperCase()}` || e.code === `Digit${p}` || e.code === p || ek === p.toLowerCase());
  });
}
/* The modifier keys by side, and whether a modifier OTHER than the one just
   pressed is held (Left ⌘ then Right ⌥ is a combination, not one key). */
const MOD_SIDES = new Set(['AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight']);
const MOD_FLAG = { Alt: 'altKey', Meta: 'metaKey', Control: 'ctrlKey', Shift: 'shiftKey' };
function otherModsHeld(e) {
  const own = MOD_FLAG[String(e.code || '').replace(/(Left|Right)$/, '')];
  return ['altKey', 'metaKey', 'ctrlKey', 'shiftKey'].some((f) => f !== own && e[f]);
}
function accelFromEvent(e) {
  const mods = [];
  if (e.metaKey) mods.push(IS_MAC ? 'Command' : 'Super');
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  const c = e.code || '';
  const punct = { Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Backslash: '\\',
    Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backquote: '`' };
  const arrows = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };
  let key = null;
  if (c === 'Space') key = 'Space';
  else if (/^Key[A-Z]$/.test(c)) key = c.slice(3);
  else if (/^Digit\d$/.test(c)) key = c.slice(5);
  else if (/^F\d{1,2}$/.test(c)) key = c;
  else if (punct[c]) key = punct[c];
  else if (arrows[e.key]) key = arrows[e.key];
  else if (['Enter', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) key = e.key;
  else if (e.key && e.key.length === 1 && !['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) key = e.key.toUpperCase();
  if (!key) return null;
  if (!mods.length) return null;
  return [...mods, key].join('+');
}

/* live shortcut settings (loaded from main): command + dictation come from
   get-settings; the strip-toggle lives in strip settings (stripHotkey). */
const shortcuts = IS_MAC
  ? { command: 'RightCommand', dictation: 'Fn', strip: '' }
  : { command: 'RightCtrl', dictation: 'RightAlt', strip: '' };
let hotkeyAlts = IS_MAC
  ? { command: ['RightControl', 'Alt+Z'], dictation: ['RightOption', 'Alt+Space'] }
  : { command: ['Ctrl+Win', 'Ctrl+1'], dictation: ['Ctrl+Win', 'Ctrl+1'] };
async function loadShortcuts() {
  try {
    const s = await API.getSettings();
    if (s && s.shortcut) shortcuts.command = s.shortcut;
    if (s && s.dictationShortcut) shortcuts.dictation = s.dictationShortcut;
    const a = s && s.hotkeyAlternatives;
    if (a && Array.isArray(a.main) && Array.isArray(a.dictation)) hotkeyAlts = { command: a.main, dictation: a.dictation };
  } catch {}
  try {
    const ss = await API.getStripSettings();
    if (ss && ss.stripHotkey) shortcuts.strip = ss.stripHotkey;
  } catch {}
}

const SLOT = { command: 'main', dictation: 'dict' };
const SETTING = { command: 'shortcut', dictation: 'dictationShortcut' };
const otherOf = (which) => (which === 'command' ? 'dictation' : 'command');
const keysOf = (which) => formatAccel(shortcuts[which]);
let _keyRecorder = null;
if (API.onShortcutFnCapture) API.onShortcutFnCapture(({ down } = {}) => { if (_keyRecorder) _keyRecorder.fn(!!down); });

function recordHotkey(target, { onPick, onHint, onEnd } = {}) {
  if (_keyRecorder) _keyRecorder.stop();
  const held = new Set();
  let soloDown = null;
  let fnAlone = false;
  let checking = false;
  const rec = {};
  const stop = () => {
    if (_keyRecorder !== rec) return;
    _keyRecorder = null;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('keyup', onKeyUp, true);
    try { if (API.endShortcutCapture) API.endShortcutCapture(); } catch { }
    if (onEnd) onEnd();
  };
  const offer = async (accel) => {
    if (checking) return;
    checking = true;
    let res = null;
    try { res = API.validateShortcut ? await API.validateShortcut(target, accel) : null; } catch { res = null; }
    checking = false;
    if (_keyRecorder !== rec) return;
    if (res && res.ok === false) { if (onHint) onHint(res.message || 'That key isn’t available. Try another.'); return; }
    stop();
    if (onPick) onPick(accel);
  };
  const onKey = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') { stop(); return; }
    fnAlone = false;
    if (e.repeat) return;
    held.add(e.code);
    soloDown = MOD_SIDES.has(e.code) && held.size === 1 ? e.code : null;
    const accel = accelFromEvent(e);
    if (accel) offer(accel);
  };
  const onKeyUp = (e) => {
    e.preventDefault(); e.stopPropagation();
    const alone = !!soloDown && e.code === soloDown;
    held.delete(e.code);
    if (!alone || held.size) return;
    soloDown = null;
    const S = window.QMSoloKey;
    const k = S && S.soloKeyByCode(e.code);
    if (k) { offer(S.soloKeyToken(k, IS_MAC ? 'darwin' : 'win32')); return; }
    if (onHint) onHint((IS_MAC
      ? 'On its own a key has to be Fn or a right-side one: Right Command, Option, Control or Shift.'
      : 'On its own a key has to be a right-side one: Right Alt, Ctrl or Shift.')
      + ` Or press it with another key, like ${comboExample()}.`);
  };
  rec.stop = stop;
  rec.fn = (down) => {
    if (down) { fnAlone = held.size === 0; return; }
    if (!fnAlone) return;
    fnAlone = false;
    offer('Fn');
  };
  _keyRecorder = rec;
  try { if (API.beginShortcutCapture) API.beginShortcutCapture(); } catch { }
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKeyUp, true);
  _cleanups.push(stop);
  return stop;
}

const comboExample = () => formatAccel('Alt+1').join(' ');

function lonelyKeyName(accel) {
  if (/^\s*(fn|globe)\s*$/i.test(String(accel || ''))) return 'Fn';
  const k = soloKeyOf(accel);
  return k ? window.QMSoloKey.soloKeyLabel(k, IS_MAC ? 'darwin' : 'win32') : '';
}

async function saveHotkey(which, accel) {
  shortcuts[which] = accel;
  try { if (API.saveSettings) await API.saveSettings({ [SETTING[which]]: accel }); } catch { }
}

const freeAlternatives = (which) => (hotkeyAlts[which] || []).filter((a) => a !== shortcuts[which] && a !== shortcuts[otherOf(which)]);

async function useAlternative(which) {
  for (const alt of freeAlternatives(which)) {
    let res = null;
    try { res = API.validateShortcut ? await API.validateShortcut(SLOT[which], alt) : null; } catch { res = null; }
    if (res && res.ok === false) continue;
    await saveHotkey(which, alt);
    return alt;
  }
  return null;
}

let _keyNote = null;

function keyControls(which, { label, busy = false, chip = true, onChanged } = {}) {
  const wrap = el('div', { class: 'ob-keyctl' + (busy ? ' is-busy' : ''), 'data-keyctl': which });
  const note = el('p', { class: 'ob-keyctl__note', 'aria-live': 'polite' });
  const say = (text, tone) => {
    _keyNote = text ? { which, text, tone, at: Date.now() } : null;
    note.textContent = text || '';
    note.className = 'ob-keyctl__note' + (tone ? ` is-${tone}` : '');
  };
  let stop = null;
  const changed = () => { if (onChanged) onChanged(); else draw(false); };
  function start() {
    if (busy || stop) return;
    say(`Press a combination like ${comboExample()}, or hold one key on its own and let go. Esc cancels.`, 'info');
    draw(true);
    stop = recordHotkey(SLOT[which], {
      onPick: async (accel) => {
        await saveHotkey(which, accel);
        say(`Your ${which === 'command' ? 'AI' : 'Dictation'} key is now ${formatAccel(accel).join(' ')}.`, 'ok');
        changed();
      },
      onHint: (t) => say(t, 'warn'),
      onEnd: () => { stop = null; draw(false); },
    });
  }
  async function swap() {
    if (busy || stop) return;
    const was = lonelyKeyName(shortcuts[which]);
    const alt = await useAlternative(which);
    if (alt) say(`No ${was} key? Use ${formatAccel(alt).join(' ')} instead.`, 'ok');
    else say('Pick another key with Change key.', 'warn');
    changed();
  }
  function draw(recording) {
    wrap.innerHTML = '';
    const row = el('div', { class: 'ob-keyctl__row' });
    if (label) row.appendChild(el('span', { class: 'ob-keyctl__label' }, label));
    if (chip || recording) row.appendChild(hotkeyChip(recording ? ['Press a key…'] : keysOf(which), { capturing: recording }));
    if (recording) row.appendChild(ghostLink('Cancel', () => { if (stop) stop(); say(''); }, { ink2: true }));
    else {
      row.appendChild(ghostLink('Change key', start, { ink2: true }));
      const name = lonelyKeyName(shortcuts[which]);
      if (name && freeAlternatives(which).length) row.appendChild(ghostLink(`No ${name} key?`, swap, { ink2: true }));
    }
    wrap.append(row, note);
  }
  if (_keyNote && _keyNote.which === which && Date.now() - _keyNote.at < 8000) say(_keyNote.text, _keyNote.tone);
  draw(false);
  return wrap;
}

function gestureGuide(which, { lit = null } = {}) {
  const key = keysOf(which).join(' ');
  const tone = which === 'command' ? 'ai' : 'dict';
  const card = (kind, title, timeline, text) => el('div', {
    class: `ob-gesture ob-gesture--${tone}` + (lit === kind ? ' is-lit' : lit ? ' is-dim' : ''), 'data-gesture': kind },
  el('div', { class: 'ob-gesture__title' }, title),
  timeline,
  el('p', { class: 'ob-gesture__text' }, ...text));
  const talk = () => el('span', { class: 'ob-tl__talk' }, 'talking…');
  const hold = el('div', { class: 'ob-tl' },
    el('span', { class: 'ob-tl__hold' }, talk()),
    el('span', { class: 'ob-tl__cap ob-tl__cap--a' }, 'hold'),
    el('span', { class: 'ob-tl__cap ob-tl__cap--z' }, 'let go'));
  const dbl = el('div', { class: 'ob-tl' },
    el('span', { class: 'ob-tl__tap ob-tl__tap--1' }), el('span', { class: 'ob-tl__tap ob-tl__tap--2' }),
    el('span', { class: 'ob-tl__free' }, talk()),
    el('span', { class: 'ob-tl__tap ob-tl__tap--3' }),
    el('span', { class: 'ob-tl__cap ob-tl__cap--a' }, 'tap tap'),
    el('span', { class: 'ob-tl__cap ob-tl__cap--z' }, 'tap'));
  return el('div', { class: 'ob-gestures', 'data-gestures': which },
    card('hold', 'Hold to talk', hold, ['Hold ', el('b', {}, key), ' and talk. ', el('b', {}, 'Let go'), ' to finish.']),
    card('hands-free', 'Double-tap for hands-free', dbl, ['Tap ', el('b', {}, key), ' twice and talk. ', el('b', {}, 'Press it once more'), ' to finish.']));
}
function litGesture(guide, kind) {
  if (!guide) return;
  for (const c of guide.querySelectorAll('.ob-gesture')) {
    const on = c.getAttribute('data-gesture') === kind;
    c.classList.toggle('is-lit', !!kind && on);
    c.classList.toggle('is-dim', !!kind && !on);
  }
}

const EMAIL_VERIFICATION = true;

const SIGNUP_TOUR = ['permissions', 'spin-intro', 'meet-pill', 'cmd-press', 'cmd-ai',
                     'dict-intro', 'dict-demo', 'hotkeys', 'final'];
const ABOUT_STEPS = ['about-role', 'about-uses', 'about-heard'];
const FLOWS = {
  signup: EMAIL_VERIFICATION ? ['signup', 'code', ...ABOUT_STEPS, ...SIGNUP_TOUR] : ['signup', ...ABOUT_STEPS, ...SIGNUP_TOUR],
  signin: ['signin', 'permissions'],
  mfa: ['mfa', 'permissions'],
  reset: ['forgot', 'reset'],
  enterprise: ['ent-key', 'ent-email', 'ent-code', 'permissions', 'spin-intro', 'meet-pill', 'cmd-press', 'cmd-ai',
               'dict-intro', 'dict-demo', 'hotkeys', 'ent-team', 'final'],
  entReturn: ['ent-email', 'permissions'],
};
const BRAND = { ...((window.qmBrand && window.qmBrand.get && window.qmBrand.get()) || { enterprise: false, name: 'QuickMind' }) };
const OFF = new Set(BRAND.enterprise && Array.isArray(BRAND.off) ? BRAND.off : []);
const NO_MEETINGS = OFF.has('meetings');
const ENT_NEEDS_KEY = !!BRAND.needsActivation;
const KEY_MATCH = {
  'cmd-press': (e) => matchAccel(e, shortcuts.command),
  'cmd-ai':    (e) => matchAccel(e, shortcuts.command),
  'dict-intro':(e) => matchAccel(e, shortcuts.dictation),
  'dict-demo': (e) => matchAccel(e, shortcuts.dictation),
};

const session = { name: '', email: '', user: null, role: null };
let mode = BRAND.enterprise ? 'enterprise' : 'signup', index = 0;
let navRef = null;
let _cleanups = [];

const root = document.getElementById('root');
const stage = el('div', { class: 'ob-stage' });
const canvas = el('div', { class: 'ob-canvas' });
const windowEl = el('div', { class: 'ob-window' });
canvas.appendChild(windowEl);
stage.appendChild(canvas);
root.appendChild(stage);

function flow() {
  if (mode !== 'enterprise') return FLOWS[mode];
  return FLOWS.enterprise.filter((s) => (s !== 'ent-key' || ENT_NEEDS_KEY) && (s !== 'ent-team' || session.role === 'admin'));
}
function step() { return flow()[index]; }
const TOUR_STEPS = new Set(['spin-intro', 'meet-pill', 'cmd-press', 'cmd-ai', 'dict-intro', 'dict-demo', 'hotkeys']);
function skipTour() {
  const after = flow().slice(index + 1).find((s) => !TOUR_STEPS.has(s));
  if (after) goToStep(after);
}
function setIndex(i) { index = Math.max(0, Math.min(flow().length - 1, i)); render(); }
function next() { setIndex(index + 1); }
function goToStep(name) { const i = flow().indexOf(name); if (i >= 0) setIndex(i); }
function switchMode(m) { mode = m; index = 0; render(); }
function restart() {
  if (BRAND.enterprise) { mode = 'enterprise'; goToStep('spin-intro'); return; }
  mode = 'signup'; index = 0; session.name = ''; session.email = ''; session.user = null; session.role = null; render();
}
function back() {
  if ((step() === 'cmd-ai' || step() === 'permissions') && navRef && navRef.canBack()) { navRef.back(); return; }
  setIndex(index - 1);
}
function advance() { next(); }

const quietly = async (fn) => { try { return await fn(); } catch { return null; } };

async function complete() {
  const reopen = IS_MAC && !!(await quietly(() => API.screenReopenNeeded?.()));
  try {
    await API.completeOnboarding({
      name: session.name, email: session.email,
      shortcut: shortcuts.command, dictationShortcut: shortcuts.dictation, stripHotkey: shortcuts.strip,
      reopen,
    });
  } catch {}
}
async function permissionsAllGranted() {
  try {
    const p = await API.checkPermissions();
    if (p.mic !== 'granted') return false;
    if (IS_MAC && (p.screen !== 'granted' || !p.accessibility)) return false;
    return true;
  } catch { return false; }
}

async function routeAfterAuth() {
  let onboarded = false, aboutDone = false;
  try { const r = await API.getOnboardingStatus(); onboarded = !!(r && r.onboarded); aboutDone = !!(r && r.aboutDone); } catch {}

  if (onboarded) {
    let pending = false;
    try { pending = !!(await API.getPermissionsPending?.()); } catch {}
    if (!pending && await permissionsAllGranted()) { await complete(); return; }
    mode = BRAND.enterprise ? 'entReturn' : 'signin';
    goToStep('permissions');
    return;
  }

  if (BRAND.enterprise) { mode = 'enterprise'; goToStep('permissions'); return; }
  mode = 'signup';
  goToStep(firstTourStep(aboutDone));
}

/* The canvas is a fixed 1320×920 design; the OS window is zoomed (setZoomFactor)
   so the viewport is ~1320×920 and the canvas fills it crisply — no CSS transform
   (which blurs text). The stage flex-centers any rounding remainder. */

const STEP_KEY = { 'cmd-press': 'command', 'cmd-ai': 'command', 'dict-intro': 'dictation', 'dict-demo': 'dictation' };
const INTRO_STEP = { command: 'cmd-press', dictation: 'dict-intro' };
let _openedByKey = null;

const practice = (() => {
  const claims = { command: null, dictation: null };
  const machines = {};
  const call = (which, name, arg) => {
    const h = claims[which];
    if (!h || typeof h[name] !== 'function') return undefined;
    try { return h[name](arg); } catch (e) { console.warn(`[practice] ${name}: ${e && e.message}`); return undefined; }
  };
  const machine = (which) => {
    if (!machines[which] && window.QMVoiceGesture) {
      machines[which] = window.QMVoiceGesture.createVoiceGesture({
        onStart: (a) => call(which, 'start', a) === true,
        onLock: () => call(which, 'lock'),
        onHoldEnd: () => call(which, 'finish'),
        onStop: () => call(which, 'finish'),
        onTapAlone: () => call(which, 'tapAlone'),
        onAbandon: () => call(which, 'cancel'),
        othersTake: () => call(which, 'busy') === true,
      });
    }
    return machines[which] || null;
  };
  return {
    claim(which, handlers) {
      claims[which] = handlers;
      const m = machine(which);
      if (m) m.reset();
      return () => {
        if (claims[which] !== handlers) return;
        claims[which] = null;
        if (machines[which]) machines[which].reset();
      };
    },
    press(which, t) { const m = claims[which] && machine(which); if (m) m.press(t); },
    release(which, t) { const m = machines[which]; if (m) m.release(t); },
    ended(which) { const m = machines[which]; if (m) m.ended(); },
    abandon(which) { const m = machines[which]; if (m) m.abandon(); },
    down: (which) => !!(machines[which] && machines[which].down),
  };
})();

/* A press of a voice key, wherever it came from. Not while a key is being
   recorded: that press is the new key, not a take. */
function voicePress(which, t = Date.now()) {
  if (_keyRecorder) return;
  if (STEP_KEY[step()] !== which) return;
  if (step() === INTRO_STEP[which]) { _openedByKey = which; next(); _openedByKey = null; }
  practice.press(which, t);
}

if (API.onOnboardingHotkey) API.onOnboardingHotkey((which) => voicePress(which));
if (API.onOnboardingHotkeyRelease) API.onOnboardingHotkeyRelease((which) => { if (!_keyRecorder) practice.release(which); });

window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  const m = KEY_MATCH[step()];
  if (m && m(e)) { e.preventDefault(); voicePress(STEP_KEY[step()]); }
});

let _soloDown = null;
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (_soloDown) {
    if (e.code !== _soloDown.code) { practice.abandon(_soloDown.which); _soloDown = null; }
    return;
  }
  const which = STEP_KEY[step()];
  const k = which ? soloKeyOf(shortcuts[which]) : null;
  if (k && e.code === k.side && !otherModsHeld(e)) { _soloDown = { which, code: e.code }; voicePress(which); }
});

window.addEventListener('keyup', (e) => {
  if (_soloDown && e.code === _soloDown.code) _soloDown = null;
  for (const which of ['command', 'dictation']) {
    if (practice.down(which) && isKeyOf(e, shortcuts[which])) practice.release(which);
  }
});
window.addEventListener('blur', () => {
  _soloDown = null;
  practice.release('command');
  practice.release('dictation');
});

function chrome() {
  const frag = document.createDocumentFragment();
  frag.appendChild(el('div', { class: 'ob-drag' }));
  const controls = el('div', { class: 'ob-controls' },
    el('button', { class: 'ob-ctrl ob-ctrl--min', type: 'button', title: 'Minimize', onClick: () => API.onboardingMinimize && API.onboardingMinimize() }, I.minWin()),
    el('button', { class: 'ob-ctrl ob-ctrl--close', type: 'button', title: 'Close', onClick: () => API.onboardingClose && API.onboardingClose() }, I.closeWin()));
  frag.appendChild(controls);
  const prev = flow()[index - 1];
  const hideBack = step() === 'about-role' || (BRAND.enterprise && (prev === 'ent-code' || prev === 'ent-key'));
  if (index > 0 && !hideBack) {
    frag.appendChild(el('button', { class: 'ob-back', type: 'button', onClick: back }, I.back(20, OB.ink), 'Back'));
  }
  if (TOUR_STEPS.has(step())) {
    frag.appendChild(el('button', { class: 'ob-skip', type: 'button', onClick: skipTour }, 'Skip tour'));
  }
  return frag;
}

function render() {
  _cleanups.forEach(fn => { try { fn(); } catch {} });
  _cleanups = [];
  navRef = null;
  windowEl.innerHTML = '';

  let screen;
  switch (step()) {
    case 'signup':      screen = SignUp(); break;
    case 'signin':      screen = SignIn(); break;
    case 'forgot':      screen = ForgotPassword(); break;
    case 'reset':       screen = ResetPassword(); break;
    case 'code':        screen = CodeVerify(); break;
    case 'mfa':         screen = MfaVerify(); break;
    case 'about-role':  screen = AboutRole(); break;
    case 'about-uses':  screen = AboutUses(); break;
    case 'about-heard': screen = AboutHeard(); break;
    case 'permissions': screen = PermissionsScreen(); break;
    case 'spin-intro':  screen = SpinIntro(); break;
    case 'meet-pill':   screen = MeetPill(); break;
    case 'cmd-press':   screen = CmdPress(); break;
    case 'cmd-ai':      screen = CmdAI(); break;
    case 'dict-intro':  screen = DictIntro(); break;
    case 'dict-demo':   screen = DictDemo(); break;
    case 'hotkeys':     screen = Hotkeys(); break;
    case 'final':       screen = FinalScreen(); break;
    case 'ent-key':     screen = EntKey(); break;
    case 'ent-email':   screen = EntEmail(); break;
    case 'ent-code':    screen = EntCode(); break;
    case 'ent-team':    screen = EntTeam(); break;
    default:            screen = BRAND.enterprise ? EntEmail() : SignUp();
  }
  const wrap = el('div', { class: 'ob-screen' }, screen);
  windowEl.appendChild(wrap);
  windowEl.appendChild(chrome());
}


function _scWords(text, { delay = 0, step = 0.11, cls = 'sc-word' } = {}) {
  return text.split(' ').map((w, i) => el('span', { class: cls, style: { animationDelay: `${delay + i * step}s` } }, w + ' '));
}
function _scLine(text, delay, cls = 'sc-line') {
  return el('div', { class: cls, style: { animationDelay: `${delay}s` } }, text);
}

const _SC_PANEL = { width: 470, height: 540 };
const _msgUser = (text, delay) => el('div', { class: 'msg-user sc-in', style: { animationDelay: `${delay}s` } }, el('div', { class: 'msg-user__bubble' }, text));
const _msgAi = (delay, ...kids) => el('div', { class: 'msg-ai sc-in', style: { animationDelay: `${delay}s` } }, ...kids,
  el('div', { class: 'msg-ai__meta' }, el('span', {}, '11:10 AM'), I.refresh(13), I.copy(13), I.speaker(13)));

const AUTH_SLIDES = [
  {
    head: 'Speak.\nIt types.',
    sub: 'Dictate into any app — cleaned up, punctuated, in your style.',
    art() {
      const body = el('div', { class: 'sc-target__body' },
        ..._scWords('Hi Maya, can we push the review to Thursday at 3? I’ll send the deck before then so everyone has time to read it. Thanks!', { delay: 0.6, step: 0.09 }),
        el('span', { class: 'dict-caret' }));
      const field = (k, v) => el('div', { class: 'sc-target__field' }, el('span', {}, k), el('b', {}, v));
      const win = el('div', { class: 'sc-target' },
        el('div', { class: 'sc-target__bar' }, el('i'), el('i'), el('i'), el('span', {}, 'New message')),
        field('To', 'maya@northwind.co'), field('Subject', 'Thursday review'),
        body);
      return el('div', { class: 'sc sc--dictate' }, win, el('div', { class: 'sc-pill' }, recordStrip({ mode: 'dictation', height: 52 })));
    },
  },
  {
    head: 'Ask about\nyour screen.',
    sub: 'Summon it over any window. QuickMind sees what you see.',
    hold: 10000,
    art() {
      const line = (w) => el('div', { class: 'sc-doc__line', style: { width: `${w}%` } });
      const doc = el('div', { class: 'sc-doc' },
        el('div', { class: 'sc-doc__bar' }, el('i'), el('i'), el('i'), el('span', {}, 'Master Services Agreement — Northwind.pdf')),
        el('div', { class: 'sc-doc__body' },
          el('div', { class: 'sc-doc__h' }, '12. Term and renewal'),
          line(96), line(88), line(92),
          el('p', { class: 'sc-doc__clause' }, '12.3 ', el('mark', {}, 'This Agreement shall automatically renew for successive twelve (12) month terms unless either party gives written notice of non-renewal at least thirty (30) days prior to the end of the then-current term.'), ' Fees for any renewal term shall be the fees in effect at the end of the prior term.'),
          line(90), line(72), el('div', { class: 'sc-doc__h', style: { marginTop: '14px' } }, '13. Fees'), line(94), line(60)));
      const pillWrap = el('div', { class: 'sc-summon__pill' }, activationPill({ mode: 'command', height: 48, app: (sz) => I.safari(sz) }));
      const say = el('div', { class: 'sc-summon__say' });
      const root = el('div', { class: 'sc sc--summon' }, doc, say, pillWrap);
      const t1 = setTimeout(() => {
        pillWrap.replaceChildren(recordStrip({ mode: 'ai', height: 48 }));
        say.replaceChildren(..._scWords('“What does this clause mean?”', { delay: 0.15, step: 0.14 }));
      }, 900);
      const t2 = setTimeout(() => {
        root.classList.add('is-summoned');
        const panel = commandPanel({ width: 410, height: 440, chat: [
          _msgUser('What does this clause mean?', 0.25),
          _msgAi(0.8,
            el('p', {}, 'It’s an auto-renewal clause:'),
            el('ul', {}, ['Renews for another 12 months on its own', 'Cancel in writing 30 days before it ends', 'The current rate carries over'].map(b => el('li', {}, el('span', {}, b)))),
            el('p', { style: { marginTop: '10px' } }, 'Want me to draft the cancellation notice?')),
        ] });
        root.appendChild(el('div', { class: 'sc-summon__panel' }, panel));
      }, 3100);
      const t3 = setTimeout(() => { pillWrap.remove(); say.remove(); }, 3500);
      root._timers = [t1, t2, t3];
      return root;
    },
  },
  {
    feature: 'meetings',
    head: 'Meetings,\nremembered.',
    sub: 'Hit record. Get the summary, the decisions and the to-dos.',
    art() {
      const panel = commandPanel({ ..._SC_PANEL, highlightHeader: 'record', chat: [
        _msgAi(0.6,
          el('p', {}, el('b', {}, 'Product sync'), ' · 32 min · summary'),
          el('ul', {}, ['Decision: ship the pricing page Friday', 'Owner: Maya — final copy by Wednesday', 'Follow-up: send the deck to Sales'].map(b => el('li', {}, el('span', {}, b)))),
          el('p', { style: { marginTop: '14px' } }, el('b', {}, 'Your to-dos')),
          el('ul', {}, ['Book the design review — Tue 2 pm', 'Reply to Sam about the launch email', 'Share the summary with the team'].map(b => el('li', {}, el('span', {}, b)))),
          el('p', { style: { marginTop: '14px' } }, 'Want me to add these to your calendar and email the summary to everyone who was on the call?')),
      ] });
      return el('div', { class: 'sc sc--panel' }, el('div', { class: 'sc-panel' }, panel));
    },
  },
  {
    head: 'Your apps,\nconnected.',
    sub: 'Draft the reply, book the slot, find the file — from one place.',
    art() {
      const mail = el('div', { class: 'sc-mail' },
        el('div', { class: 'sc-mail__hd' }, el('b', {}, 'Re: Thursday review'), el('span', {}, 'to Maya')),
        el('div', {}, 'Thursday at 3 works — it’s on the calendar, deck attached.'),
        el('div', { class: 'sc-mail__att' }, I.file(12, OB.ink2), 'Pricing deck v4.pdf'));
      const panel = commandPanel({ ..._SC_PANEL, chat: [
        _msgUser('Reply to Maya: Thursday at 3, attach the deck', 0.6),
        _msgAi(1.3, el('p', {}, 'Drafted in Gmail — ready to send:'), mail),
        _msgUser('Also block Thursday 2 to 3 for prep', 2.2),
        _msgAi(2.8, el('p', {}, 'Done — “Review prep” is on your calendar, Thursday 2–3 pm.')),
      ] });
      const app = (src, label, delay) => el('div', { class: 'sc-app', style: { animationDelay: `${delay}s` } }, el('img', { src, alt: '', draggable: 'false' }), label);
      const apps = el('div', { class: 'sc-apps' },
        app('assets/integrations/Google_Favicon_2025.svg', 'Google', 0.1));
      return el('div', { class: 'sc sc--panel' }, apps, el('div', { class: 'sc-panel' }, panel));
    },
  },
  {
    head: 'See your\nprogress.',
    sub: 'Time back, every day you used it, how it’s growing — your year in words.',
    bleed: true,
    art() {
      const tb = (label, val, pct, color, delay) => el('div', { class: 'sc-ins__tb', style: { animationDelay: `${delay}s` } },
        el('div', { class: 'sc-ins__tb-top' }, el('span', {}, label), el('b', {}, val)),
        el('div', { class: 'sc-ins__tb-track' }, el('div', { style: { width: `${pct}%`, background: color } })));
      const hero = el('div', { class: 'sc-ins__hero', style: { animationDelay: '0.4s' } },
        el('div', { class: 'sc-ins__hero-l' },
          el('div', { class: 'sc-ins__kicker' }, 'Time back'),
          el('div', { class: 'sc-ins__headline' }, el('span', { class: 'sc-ins__big' }, '5.3'), el('span', { class: 'sc-ins__noun' }, 'hours')),
          el('div', { class: 'sc-ins__sub' }, '17,560 words said, not typed.')),
        el('div', { class: 'sc-ins__hero-r' },
          tb('Typing it', '7.3 h', 100, 'rgba(255,255,255,0.4)', 0.7),
          tb('Saying it', '2.0 h', 27, 'rgba(110,231,183,0.55)', 0.8),
          tb('Back to you', '5.3 h', 73, '#34D399', 0.9)));
      let seed = 11;
      const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
      const KIND = ['#60A5FA', '#60A5FA', '#60A5FA', '#F59E0B', '#F59E0B', '#A78BFA', '#F472B6', '#34D399'];
      const N = 60, C = 100, R0 = 46, SPAN = 36, GAP = 26;
      const at = (r, i) => { const a = (-90 + GAP / 2 + i / (N - 1) * (360 - GAP)) * Math.PI / 180; return [C + r * Math.cos(a), C + r * Math.sin(a)]; };
      let lines = '', dots = '', used = 0, busiest = null;
      for (let i = 0; i < N; i++) {
        if (rnd() < 0.36 && i !== N - 1) { const [x, y] = at(R0 + 2, i); dots += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.1" fill="rgba(255,255,255,0.4)"/>`; continue; }
        const len = 6 + rnd() * SPAN, [x1, y1] = at(R0, i), [x2, y2] = at(R0 + len, i);
        lines += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${KIND[Math.floor(rnd() * KIND.length)]}" stroke-width="2.6" stroke-linecap="round"/>`;
        used++;
        if (!busiest || len > busiest.len) busiest = { len, x: x2, y: y2 };
      }
      const [tx, ty] = at(R0 - 8, N - 1);
      const clock = el('div', { class: 'sc-ins__clock', style: { animationDelay: '1.1s' } },
        el('div', { class: 'sc-ins__kicker' }, 'Since you started'),
        svg(`<svg viewBox="0 0 200 200" width="100%" aria-hidden="true">
          ${dots}${lines}
          <circle cx="${busiest.x.toFixed(1)}" cy="${busiest.y.toFixed(1)}" r="3.4" fill="#fff" stroke="#15171d" stroke-width="1.4"/>
          <circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="3.4" fill="#fff"/>
          <text x="100" y="102" text-anchor="middle" font-size="30" font-weight="600" fill="#fff">${used}</text>
          <text x="100" y="119" text-anchor="middle" font-size="10" fill="rgba(255,255,255,0.7)">days used</text>
        </svg>`),
        el('div', { class: 'sc-ins__cap' }, 'A line for each day you used it: longer is busier'));
      const kpi = (label, value, delta, color, pts, delay) => el('div', { class: 'sc-ins__kpi', style: { animationDelay: `${delay}s` } },
        el('div', { class: 'sc-ins__kpi-top' }, el('span', {}, label), el('b', {}, delta)),
        el('div', { class: 'sc-ins__kpi-num' }, value),
        svg(`<svg class="sc-ins__spark" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,34 ${pts} 120,34" fill="${color}" fill-opacity="0.14"/><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>`),
        el('div', { class: 'sc-ins__months' }, el('span', {}, 'Aug'), el('span', {}, 'Sep'), el('span', {}, 'Oct')));
      const kpis = el('div', { class: 'sc-ins__kpis' },
        kpi('Words dictated', '17,560', '↗ 58%', '#34D399', '0,26 11,18 22,27 33,26 44,22 55,25 66,17 77,24 88,10 99,19 109,6 120,22', 1.3),
        kpi('Commands', '803', '↗ 61%', '#60A5FA', '0,24 11,14 22,27 33,26 44,25 55,20 66,22 77,12 88,24 99,8 109,14 120,23', 1.45));
      const card = el('div', { class: 'sc-ins' },
        el('div', { class: 'sc-ins__eyebrow' }, 'Insights'),
        el('div', { class: 'sc-ins__title' }, 'Your year in words'),
        hero,
        el('div', { class: 'sc-ins__row' }, clock, kpis));
      return el('div', { class: 'sc sc--ins' }, card);
    },
  },
  {
    head: 'It remembers.',
    sub: 'Every fact, preference and rule — mapped, searchable, yours to edit or forget.',
    bleed: true,
    art() {
      const T = { rules: '#E08AB0', product: '#79B7AE', eng: '#8AA0E2', voice: '#B79CDA', story: '#D8A98C', you: '#E0C28E' };
      const keys = Object.keys(T);
      let seed = 7;
      const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
      const W = 470, H = 430, cx = 262, cy = 215;
      const nodes = [];
      for (let i = 0; i < 34; i++) {
        const a = rnd() * Math.PI * 2, d = 46 + rnd() * 122, k = keys[i % keys.length];
        nodes.push({ x: cx + Math.cos(a) * d * 1.3, y: cy + Math.sin(a) * d * 0.95, r: 2.4 + rnd() * 3, c: T[k], k });
      }
      const links = [];
      for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[i].x - nodes[j].x, dy = nodes[i].y - nodes[j].y;
        if (Math.hypot(dx, dy) < 78) links.push([nodes[i], nodes[j]]);
      }
      const field = svg(`<svg class="sc-atlas__field" viewBox="0 0 ${W} ${H}" width="100%" height="100%" preserveAspectRatio="xMidYMid slice">
        <ellipse cx="${cx}" cy="${cy}" rx="200" ry="150" fill="none" stroke="rgba(230,236,255,0.07)" stroke-dasharray="2 5"/>
        <g class="sc-atlas__spin">
          ${links.map(([a, b]) => `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="rgba(230,236,255,0.13)" stroke-width="1"/>`).join('')}
          ${nodes.map((n, i) => `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${n.r.toFixed(1)}" fill="${n.c}" style="animation-delay:${(i * 0.23 % 2.4).toFixed(2)}s"/>`).join('')}
        </g></svg>`);
      const hero = el('div', { class: 'sc-atlas__hero' },
        el('div', { class: 'sc-atlas__eyebrow' }, 'What QuickMind remembers'),
        el('div', { class: 'sc-atlas__title' }, 'Your memory,\nmapped.'));
      const row = (k, label, n, pct, delay) => el('div', { class: 'sc-atlas__row', style: { animationDelay: `${delay}s` } },
        el('div', { class: 'sc-atlas__row-top' }, el('i', { style: { background: T[k] } }), el('span', {}, label), el('b', {}, String(n))),
        el('div', { class: 'sc-atlas__track' }, el('div', { style: { width: `${pct}%`, background: T[k] } })));
      const legend = el('div', { class: 'sc-atlas__legend' },
        row('you', 'You', 41, 100, 0.8), row('product', 'Product & Design', 27, 66, 0.95), row('eng', 'Engineering', 19, 46, 1.1), row('rules', 'Rules', 12, 30, 1.25));
      return el('div', { class: 'sc sc--atlas' }, el('div', { class: 'sc-atlas' }, field, hero, legend));
    },
  },
];

function authShell(formInner) {
  const scene = el('div', { class: 'auth__scene' });
  const tagline = el('div', { class: 'auth__tagline' });
  const sub = el('div', { class: 'auth__tagline-sub' });
  const SLIDES = AUTH_SLIDES.filter((sl) => !sl.feature || !OFF.has(sl.feature));
  const N = SLIDES.length;
  let ci = 0;
  let dots;
  const show = (i) => {
    const s = SLIDES[i];
    for (const t of (scene.firstElementChild && scene.firstElementChild._timers) || []) clearTimeout(t);
    scene.replaceChildren(s.art());
    scene.classList.toggle('auth__scene--bleed', !!s.bleed);
    tagline.textContent = s.head;
    sub.textContent = s.sub;
    const next = progressDots(N, i, goTo);
    if (dots) dots.replaceWith(next); dots = next;
  };
  let timer = null;
  let busy = false;
  function goTo(i, { manual = true } = {}) {
    const target = ((i % N) + N) % N;
    if (busy || target === ci) return;
    busy = true; ci = target;
    scene.style.opacity = tagline.style.opacity = sub.style.opacity = '0';
    setTimeout(() => { show(ci); scene.style.opacity = tagline.style.opacity = sub.style.opacity = '1'; busy = false; }, 220);
    if (manual) arm();
  }
  function arm() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { goTo(ci + 1, { manual: false }); arm(); }, SLIDES[ci].hold || 6500);
  }
  show(0);
  arm();
  _cleanups.push(() => clearTimeout(timer));
  const taglineWrap = el('div', { class: 'auth__tagline-wrap' }, tagline, sub, dots);
  const brand = el('div', { class: 'auth__brand' }, scene, taglineWrap);

  let px = null, py = null;
  brand.addEventListener('pointerdown', (e) => { if (e.button === 0) { px = e.clientX; py = e.clientY; } });
  brand.addEventListener('pointerup', (e) => {
    if (px == null) return;
    const dx = e.clientX - px, dy = e.clientY - py; px = py = null;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.5) goTo(ci + (dx < 0 ? 1 : -1));
  });
  brand.addEventListener('pointercancel', () => { px = py = null; });
  let wheelAt = 0;
  brand.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) < 24 || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    const now = Date.now();
    if (now - wheelAt < 700) return;
    wheelAt = now;
    goTo(ci + (e.deltaX > 0 ? 1 : -1));
  }, { passive: true });
  const form = el('div', { class: 'auth__form' }, el('div', { class: 'auth__form-inner' }, formInner));
  return el('div', { class: 'auth' }, brand, form);
}

function logo(h = 50) {
  return el('div', { class: 'auth__logo-wrap' },
    el('img', { class: 'auth__logo', src: LOGO, alt: 'QuickMind', draggable: 'false', style: { height: h + 'px' } }));
}

function socialRow(getRemember) {
  const err = el('p', { class: 'ob-err' });
  const mk = (provider, icon, label) => {
    const lbl = el('span', {}, label);
    const btn = el('button', { class: 'auth__social-btn', type: 'button', onClick: async () => {
      lbl.textContent = 'Opening…'; btn.disabled = true; err.textContent = '';
      try {
        const r = await API.authSocial(provider, getRemember ? getRemember() : true);
        if (r && r.success) { session.user = r.user; session.name = r.user?.name || session.name; session.email = r.user?.email || session.email; await routeAfterAuth(); return; }
        if (r && r.mfaRequired) { session.email = r.email || session.email; switchMode('mfa'); return; }
        err.textContent = (r && r.error) || `Couldn’t finish signing in with ${label}. Please try again.`;
      } catch (e) { err.textContent = (e && e.message) || `Couldn’t finish signing in with ${label}. Please try again.`; }
      lbl.textContent = label; btn.disabled = false;
    } }, icon, lbl);
    return btn;
  };
  return el('div', {},
    el('div', { class: 'auth__social' }, mk('google', I.google(), 'Google'), mk('apple', I.apple(OB.ink), 'Apple')),
    err);
}
function orDivider() { return el('div', { class: 'auth__or' }, 'or'); }

function SignUp() {
  const nameI = field('Full Name', 'text', 'suName', LIMITS.name);
  const emailI = field('Email Address', 'email', 'suEmail', LIMITS.email);
  const passI = field('Password', 'password', 'suPass', LIMITS.password);
  let agree = true;
  const err = el('p', { class: 'ob-err' });
  const btn = primaryBtn('Create Account', submit, { full: true, size: 'lg' });
  async function submit() {
    err.textContent = '';
    const name = cleanText(nameI.value, LIMITS.name);
    const email = emailI.value.trim().slice(0, LIMITS.email);
    const password = passI.value;
    if (!name || !email || !password) { err.textContent = 'Please fill in all fields.'; return; }
    if (name.length < 2) { err.textContent = 'Please enter your name.'; return; }
    if (!isValidEmail(email)) { err.textContent = 'Please enter a valid email address.'; return; }
    if (password.length < 8) { err.textContent = 'Password must be at least 8 characters.'; return; }
    if (password.length > LIMITS.password) { err.textContent = 'Password is too long.'; return; }
    if (!agree) { err.textContent = 'Please agree to the Terms of Service.'; return; }
    btn.textContent = 'Creating account…'; btn.disabled = true;
    try {
      const r = await API.authSignup(name, email, password);
      session.name = name; session.email = (r && r.email) || email;
      if (EMAIL_VERIFICATION && r && r.success && r.needsVerification) { goToStep('code'); return; }
      if (r && r.success && !r.needsVerification) { session.user = r.user || null; await routeAfterAuth(); return; }
      if (r && r.needsVerification) {
        err.textContent = 'This email already has an account. Please sign in instead.';
      } else {
        err.textContent = (r && r.error) || 'Signup failed. Please try again.';
      }
    } catch (e) { err.textContent = 'Signup failed. Please try again.'; }
    btn.textContent = 'Create Account'; btn.disabled = false;
  }
  passI.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  return authShell([
    logo(50),
    el('h1', { class: 'auth__title' }, 'Create your account'),
    socialRow(),
    orDivider(),
    el('div', { class: 'auth__fields' }, nameI, emailI, passI),
    roundCheck(true, v => agree = v, el('span', {}, 'I agree to the ', legalLink('Terms of Service', LEGAL_URLS.terms), ' and ', legalLink('Privacy Policy', LEGAL_URLS.privacy))),
    err,
    btn,
    el('div', { class: 'auth__footer' }, 'Already have an account? ', ghostLink('Sign in', () => switchMode('signin'))),
  ]);
}

function SignIn() {
  const emailI = field('Email', 'email', 'siEmail', LIMITS.email);
  const passI = field('Password', 'password', 'siPass', LIMITS.password);
  const err = el('p', { class: 'ob-err' });
  const btn = primaryBtn('Sign in', submit, { full: true, size: 'lg' });
  let remember = true;
  async function submit() {
    err.textContent = '';
    const email = emailI.value.trim().slice(0, LIMITS.email);
    const password = passI.value;
    if (!email || !password) { err.textContent = 'Please enter your email and password.'; return; }
    if (!isValidEmail(email)) { err.textContent = 'Please enter a valid email address.'; return; }
    btn.textContent = 'Signing in…'; btn.disabled = true;
    try {
      const r = await API.authLogin(email, password, remember);
      if (r && r.success) {
        session.user = r.user || null; session.email = email; session.name = r.user?.name || '';
        await routeAfterAuth();
        return;
      }
      if (r && r.mfaRequired) { session.email = r.email || email; switchMode('mfa'); return; }
      err.textContent = (r && r.error) || 'Invalid email or password.';
    } catch { err.textContent = 'Invalid email or password.'; }
    btn.textContent = 'Sign in'; btn.disabled = false;
  }
  passI.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  return authShell([
    logo(50),
    el('h1', { class: 'auth__title' }, 'Welcome back'),
    socialRow(() => remember),
    orDivider(),
    el('div', { class: 'auth__fields' }, emailI, passI),
    el('div', { class: 'auth__row' }, ghostLink('Forgot Password', () => { session.email = emailI.value.trim(); switchMode('reset'); }, { underline: false }), roundCheck(remember, (v) => { remember = v; }, 'Remember me')),
    err,
    btn,
    el('div', { class: 'auth__footer' }, "Don’t have an account? ", ghostLink('Sign up', () => switchMode('signup'))),
  ]);
}

/* N-digit OTP — cell count matches Supabase's OTP length (OTP_LEN). */
function otpInput(onChange, len = OTP_LEN) {
  const cells = [];
  const row = el('div', { class: 'ob-otp' });
  const value = () => cells.map(c => c.value).join('');
  for (let i = 0; i < len; i++) {
    const c = el('input', { class: 'ob-otp__cell', inputmode: 'numeric', maxlength: '1', autocomplete: 'off' });
    c.addEventListener('input', () => {
      c.value = c.value.replace(/\D/g, '').slice(-1);
      c.classList.toggle('ob-otp__cell--filled', !!c.value);
      if (c.value && i < len - 1) cells[i + 1].focus();
      onChange(value());
    });
    c.addEventListener('keydown', e => { if (e.key === 'Backspace' && !c.value && i > 0) cells[i - 1].focus(); });
    c.addEventListener('paste', e => {
      e.preventDefault();
      const txt = (e.clipboardData || window.clipboardData).getData('text').replace(/\D/g, '').slice(0, len);
      cells.forEach((cell, j) => { cell.value = txt[j] || ''; cell.classList.toggle('ob-otp__cell--filled', !!cell.value); });
      if (txt.length) cells[Math.min(txt.length, len - 1)].focus();
      onChange(value());
    });
    cells.push(c); row.appendChild(c);
  }
  setTimeout(() => cells[0].focus(), 60);
  row._cells = cells;
  return row;
}

function CodeVerify() {
  let code = '';
  const err = el('p', { class: 'ob-err' });
  const otp = otpInput(v => { code = v; btn.disabled = code.length !== OTP_LEN; btn.classList.toggle('ob-btn--inactive', code.length !== OTP_LEN); });
  const btn = primaryBtn('Continue', submit, { full: true, size: 'lg' });
  btn.disabled = true; btn.classList.add('ob-btn--inactive');
  async function submit() {
    if (code.length !== OTP_LEN) return;
    btn.textContent = 'Verifying…'; btn.disabled = true; err.textContent = '';
    try {
      const r = await API.authVerifyOtp(session.email, code);
      if (r && r.success) { session.user = r.user || null; await routeAfterAuth(); return; }
      err.textContent = (r && r.error) || 'Invalid code. Please try again.';
    } catch { err.textContent = 'Invalid code. Please try again.'; }
    btn.textContent = 'Continue'; btn.disabled = false;
  }
  const resend = ghostLink('Resend', async () => {
    resend.textContent = 'Sending…'; resend.disabled = true;
    try { await API.authResendOtp(session.email); } catch {}
    resend.textContent = 'Code sent!';
    setTimeout(() => { resend.textContent = 'Resend'; resend.disabled = false; }, 20000);
  });
  return authShell([
    el('h1', { class: 'auth__title' }, 'Verify your email'),
    el('div', {},
      el('div', { class: 'auth__sub' }, 'We sent a code to ', el('b', {}, session.email || 'your email')),
      el('div', { class: 'auth__sub2' }, 'You may need to wait a few minutes')),
    el('div', { style: { marginTop: '4px' } }, otp),
    err,
    btn,
    el('div', { class: 'auth__footer', style: { textAlign: 'left' } }, "Didn’t get a code? ", resend),
  ]);
}

const ENT_CODE_LEN = 6;

function EntKey() {
  const keyI = field('XXXXX-XXXXX-XXXXX-XXXXX', 'text', 'entKey', 29);
  const err = el('p', { class: 'ob-err' });
  const btn = primaryBtn('Continue', submit, { full: true, size: 'lg' });
  async function submit() {
    err.textContent = '';
    const key = keyI.value.trim();
    if (key.replace(/[\s-]/g, '').length !== 20) { err.textContent = 'The key is 20 letters and numbers.'; return; }
    btn.textContent = 'Checking…'; btn.disabled = true;
    try {
      const r = await API.brandActivate(key);
      if (r && r.ok) { Object.assign(BRAND, r.brand || {}); next(); return; }
      err.textContent = (r && r.error) || "That license key isn't right. Check it and try again.";
    } catch { err.textContent = "Couldn't reach the server. Check your connection and try again."; }
    btn.textContent = 'Continue'; btn.disabled = false;
  }
  keyI.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  return authShell([
    el('h1', { class: 'auth__title' }, 'Enter your license key'),
    el('div', { class: 'auth__sub' }, 'Your organization was given one. It sets this app up for them.'),
    el('div', { class: 'auth__fields' }, keyI),
    err,
    btn,
  ]);
}

function EntEmail() {
  const emailI = field('Work email', 'email', 'entEmail', LIMITS.email);
  if (session.email) emailI.value = session.email;
  const err = el('p', { class: 'ob-err' });
  const btn = primaryBtn('Continue', submit, { full: true, size: 'lg' });
  async function submit() {
    err.textContent = '';
    const email = emailI.value.trim().slice(0, LIMITS.email);
    if (!isValidEmail(email)) { err.textContent = 'Enter your work email address.'; return; }
    btn.textContent = 'Sending a code…'; btn.disabled = true;
    try {
      const r = await API.entSignInStart(email);
      if (r && r.success) { session.email = email; mode = 'enterprise'; goToStep('ent-code'); return; }
      err.textContent = (r && r.error) || "We couldn't send the code. Try again.";
    } catch { err.textContent = "We couldn't send the code. Try again."; }
    btn.textContent = 'Continue'; btn.disabled = false;
  }
  emailI.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  setTimeout(() => { try { emailI.focus(); } catch {} }, 60);
  const msSlot = el('div', { class: 'auth__ms', style: { display: 'contents' } });
  (async () => {
    let on = false;
    try { on = !!(((await API.entSignInOptions?.()) || {}).microsoft); } catch {}
    if (on) msSlot.replaceChildren(orDivider(), microsoftButton(() => emailI.value.trim().slice(0, LIMITS.email), err));
  })();
  return authShell([
    logo(50),
    el('h1', { class: 'auth__title' }, `Sign in to ${BRAND.name}`),
    el('div', { class: 'auth__sub' }, 'Use the email your invitation went to. A sign-in code is sent there.'),
    el('div', { class: 'auth__fields' }, emailI),
    err,
    btn,
    msSlot,
  ]);
}

function microsoftButton(getEmail, err) {
  const label = 'Continue with Microsoft';
  const lbl = el('span', {}, label);
  const b = el('button', { class: 'auth__social-btn', type: 'button', onClick: async () => {
    lbl.textContent = 'Opening Microsoft…'; b.disabled = true; err.textContent = '';
    try {
      const r = await API.entSignInMicrosoft(getEmail());
      if (r && r.success) {
        session.user = r.user || null; session.email = (r.user && r.user.email) || session.email;
        session.name = (r.user && r.user.name) || ''; session.role = r.role || null; mode = 'enterprise';
        await routeAfterAuth();
        return;
      }
      if (!(r && r.cancelled)) err.textContent = (r && r.error) || 'Microsoft didn’t finish the sign-in. Try again, or use the emailed code.';
    } catch { err.textContent = 'Microsoft didn’t finish the sign-in. Try again, or use the emailed code.'; }
    lbl.textContent = label; b.disabled = false;
  } }, I.microsoft(), lbl);
  return el('div', { class: 'auth__social' }, b);
}

function EntCode() {
  let code = '';
  let busy = false;
  const err = el('p', { class: 'ob-err' });
  const btn = primaryBtn('Continue', submit, { full: true, size: 'lg' });
  btn.disabled = true; btn.classList.add('ob-btn--inactive');
  const otp = otpInput((v) => {
    code = v;
    const ok = code.length === ENT_CODE_LEN;
    btn.disabled = !ok; btn.classList.toggle('ob-btn--inactive', !ok);
    if (ok) submit();
  }, ENT_CODE_LEN);
  async function submit() {
    if (busy || code.length !== ENT_CODE_LEN) return;
    busy = true; btn.textContent = 'Signing in…'; btn.disabled = true; err.textContent = '';
    try {
      const r = await API.entSignInVerify(session.email, code);
      if (r && r.success) {
        session.user = r.user || null; session.name = (r.user && r.user.name) || ''; session.role = r.role || null;
        await routeAfterAuth();
        return;
      }
      err.textContent = (r && r.error) || "That code isn't right. Check the email and try again.";
    } catch { err.textContent = "That code isn't right. Check the email and try again."; }
    busy = false; btn.textContent = 'Continue'; btn.disabled = false;
  }
  const resend = ghostLink('Send a new code', async () => {
    resend.textContent = 'Sending…'; resend.disabled = true;
    let sent = false;
    try { const r = await API.entSignInStart(session.email); sent = !!(r && r.success); if (!sent) err.textContent = (r && r.error) || "We couldn't send a new code."; } catch {}
    resend.textContent = sent ? 'Code sent' : 'Send a new code';
    setTimeout(() => { resend.textContent = 'Send a new code'; resend.disabled = false; }, sent ? 20000 : 0);
  });
  return authShell([
    el('h1', { class: 'auth__title' }, 'Check your email'),
    el('div', {},
      el('div', { class: 'auth__sub' }, 'We sent a 6-digit code to ', el('b', {}, session.email || 'your email')),
      el('div', { class: 'auth__sub2' }, 'It works for 10 minutes.')),
    el('div', { style: { marginTop: '4px' } }, otp),
    err,
    btn,
    el('div', { class: 'auth__footer', style: { textAlign: 'left' } }, 'Didn’t get it? ', resend, ' · ',
      ghostLink('Use another email', () => goToStep('ent-email'))),
  ]);
}

function EntTeam() {
  const box = el('textarea', { class: 'ob-field ent-team__emails', rows: '4', placeholder: 'name@company.com, another@company.com', spellcheck: 'false' });
  const err = el('p', { class: 'ob-err' });
  const done = el('p', { class: 'ent-team__done', hidden: true });
  const send = primaryBtn('Send invitations', submit);
  const onward = ghostLink('Skip for now', () => next(), { ink2: true });
  async function submit() {
    err.textContent = '';
    const emails = box.value.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    if (!emails.length) { err.textContent = 'Add at least one email address.'; return; }
    const bad = emails.find((x) => !isValidEmail(x));
    if (bad) { err.textContent = `"${bad}" isn't an email address.`; return; }
    send.textContent = 'Sending…'; send.disabled = true;
    try {
      const r = await API.entInvite(emails, 'member');
      if (r && r.ok) {
        const n = (r.invited || []).length;
        const skipped = (r.skipped || []).length;
        done.textContent = `${n} invitation${n === 1 ? '' : 's'} sent.` + (skipped ? ` ${skipped} already ${skipped === 1 ? 'was' : 'were'} in or invited.` : '');
        done.hidden = false;
        box.value = '';
        onward.textContent = 'Continue';
      } else {
        err.textContent = (r && r.error) || "We couldn't send the invitations. Try again.";
      }
    } catch { err.textContent = "We couldn't send the invitations. Try again."; }
    send.textContent = 'Send invitations'; send.disabled = false;
  }
  return spinShell(heroCenter({
    title: 'Invite your team',
    sub: `Each person gets an email from ${BRAND.name} with the download link and how to sign in. You can also do this later in Settings → Organization.`,
    extra: el('div', { class: 'ent-team' },
      box,
      err,
      done,
      el('div', { style: { marginTop: '14px', display: 'flex', alignItems: 'center', gap: '18px' } }, send, onward)),
  }), { active: 4, sub: 1 });
}

const TOTP_LEN = 6;
const SUPPORT_EMAIL = 'support@tryquickmind.com';
function MfaVerify() {
  let code = '', useRecovery = false;
  const err = el('p', { class: 'ob-err' });
  const otp = otpInput(v => { code = v; sync(); }, TOTP_LEN);
  const recI = field('xxxx-xxxx', 'text', 'mfaRecoveryCode', 12);
  recI.style.display = 'none';
  recI.addEventListener('input', () => sync());
  recI.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  const btn = primaryBtn('Verify', submit, { full: true, size: 'lg' });
  const APP_SUB = 'Enter the 6-digit code from your authenticator app.';
  const REC_SUB = 'Enter one of the recovery codes you saved when you turned on two-step verification. It works once.';
  const sub = el('div', { class: 'auth__sub' }, APP_SUB);

  const ready = () => useRecovery ? recI.value.replace(/[^a-z0-9]/gi, '').length === 8 : code.length === TOTP_LEN;
  function sync() { const ok = ready(); btn.disabled = !ok; btn.classList.toggle('ob-btn--inactive', !ok); }
  sync();

  async function submit() {
    if (!ready()) return;
    const label = btn.textContent;
    btn.textContent = 'Verifying…'; btn.disabled = true; err.textContent = '';
    try {
      const r = useRecovery ? await API.authMfaRecover(recI.value) : await API.authMfaVerify(code);
      if (r && r.success) {
        session.user = r.user || null; session.email = r.user?.email || session.email; session.name = r.user?.name || '';
        await routeAfterAuth();
        return;
      }
      err.textContent = (r && r.error) || (useRecovery ? 'That recovery code is not valid.' : 'That code is not right. Try the next one.');
    } catch { err.textContent = useRecovery ? 'That recovery code is not valid.' : 'That code is not right. Try the next one.'; }
    btn.textContent = label; sync();
  }

  const toggle = ghostLink('Use a recovery code instead', () => {
    useRecovery = !useRecovery;
    otp.style.display = useRecovery ? 'none' : '';
    recI.style.display = useRecovery ? '' : 'none';
    sub.textContent = useRecovery ? REC_SUB : APP_SUB;
    toggle.textContent = useRecovery ? 'Use my authenticator app instead' : 'Use a recovery code instead';
    btn.textContent = useRecovery ? 'Use recovery code' : 'Verify';
    err.textContent = '';
    sync();
    setTimeout(() => (useRecovery ? recI : otp._cells?.[0])?.focus(), 50);
  });

  const support = el('div', { class: 'auth__sub2', style: { marginTop: '14px' } },
    'Lost your phone and your recovery codes? Email ',
    ghostLink(SUPPORT_EMAIL, () => { try { API.openExternalUrl?.(`mailto:${SUPPORT_EMAIL}?subject=Two-step%20verification%20reset`); } catch {} }),
    ' from the address on your account.');

  return authShell([
    logo(50),
    el('h1', { class: 'auth__title' }, 'Two-step verification'),
    el('div', {}, sub, session.email ? el('div', { class: 'auth__sub2' }, 'Signing in as ', el('b', {}, session.email)) : null),
    el('div', { style: { marginTop: '4px' } }, otp, recI),
    err,
    btn,
    el('div', { class: 'auth__footer', style: { textAlign: 'left' } }, toggle),
    el('div', { class: 'auth__footer' }, ghostLink('Back to sign in', () => switchMode('signin'))),
    support,
  ]);
}

function ForgotPassword() {
  const emailI = field('Email', 'email', 'fpEmail', LIMITS.email);
  if (session.email) emailI.value = session.email;
  const err = el('p', { class: 'ob-err' });
  const btn = primaryBtn('Send reset code', submit, { full: true, size: 'lg' });
  async function submit() {
    err.textContent = '';
    const email = emailI.value.trim().slice(0, LIMITS.email);
    if (!email || !isValidEmail(email)) { err.textContent = 'Please enter a valid email address.'; return; }
    btn.textContent = 'Sending…'; btn.disabled = true;
    try { await API.authForgotPassword(email); } catch {}
    session.email = email;
    next();
  }
  emailI.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  return authShell([
    logo(50),
    el('h1', { class: 'auth__title' }, 'Reset password'),
    el('div', { class: 'auth__sub' }, `Enter your email and we'll send you a ${OTP_LEN}-digit code.`),
    el('div', { class: 'auth__fields' }, emailI),
    err,
    btn,
    el('div', { class: 'auth__footer' }, 'Remembered it? ', ghostLink('Sign in', () => switchMode('signin'))),
  ]);
}

function ResetPassword() {
  let code = '';
  const err = el('p', { class: 'ob-err' });
  const passI = field('New password', 'password', 'rpPass', LIMITS.password);
  const btn = primaryBtn('Reset password', submit, { full: true, size: 'lg' });
  const otp = otpInput(v => { code = v; refresh(); });
  function refresh() {
    const ok = code.length === OTP_LEN && passI.value.length >= 8;
    btn.disabled = !ok; btn.classList.toggle('ob-btn--inactive', !ok);
  }
  passI.addEventListener('input', refresh);
  refresh();
  async function submit() {
    if (code.length !== OTP_LEN) { err.textContent = `Enter the ${OTP_LEN}-digit code.`; return; }
    if (passI.value.length < 8) { err.textContent = 'Password must be at least 8 characters.'; return; }
    btn.textContent = 'Resetting…'; btn.disabled = true; err.textContent = '';
    try {
      const r = await API.authResetPassword(session.email, code, passI.value);
      if (r && r.success) { session.user = r.user || null; session.name = r.user?.name || session.name; await routeAfterAuth(); return; }
      err.textContent = (r && r.error) || 'Invalid or expired code.';
    } catch { err.textContent = 'Something went wrong. Please try again.'; }
    btn.textContent = 'Reset password'; btn.disabled = false; refresh();
  }
  const resend = ghostLink('Resend', async () => {
    resend.textContent = 'Sending…'; resend.disabled = true;
    try { await API.authForgotPassword(session.email); } catch {}
    resend.textContent = 'Code sent!';
    setTimeout(() => { resend.textContent = 'Resend'; resend.disabled = false; }, 20000);
  });
  passI.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  return authShell([
    el('h1', { class: 'auth__title' }, 'Set a new password'),
    el('div', {},
      el('div', { class: 'auth__sub' }, 'We sent a code to ', el('b', {}, session.email || 'your email')),
      el('div', { class: 'auth__sub2' }, 'Enter it below with your new password')),
    el('div', { style: { marginTop: '4px' } }, otp),
    el('div', { class: 'auth__fields', style: { marginTop: '10px' } }, passI),
    err,
    btn,
    el('div', { class: 'auth__footer', style: { textAlign: 'left' } }, "Didn’t get a code? ", resend),
  ]);
}

const PERM_COPY = {
  mic: {
    title: 'Let QuickMind hear you',
    body: `For voice commands${NO_MEETINGS ? ' and dictation' : ', dictation and meeting notes'}. ${IS_MAC
      ? 'macOS asks once, right here.'
      : 'Windows has the microphone switched off for apps, so QuickMind opens that switch for you.'}`,
    cta: IS_MAC ? 'Allow microphone' : 'Open microphone settings',
    on: 'Microphone is on',
  },
  access: {
    title: 'Use QuickMind in any app',
    body: 'So your hotkey works everywhere and answers paste right where you type. macOS asks twice: a quick pop-up, then Accessibility in System Settings.',
    cta: 'Turn on',
    on: 'QuickMind works in every app',
  },
  screen: {
    title: NO_MEETINGS ? 'See your screen' : 'See your screen, hear your meetings',
    body: NO_MEETINGS
      ? 'So answers fit what you’re looking at. macOS calls this Screen & System Audio Recording.'
      : 'So answers fit what you’re looking at, and meeting notes include everyone, not just you. macOS calls this Screen & System Audio Recording.',
    cta: 'Open System Settings',
    on: 'Screen & audio is on',
    onReopen: 'On. It switches on when QuickMind reopens',
  },
};
const PERM_ICON = {
  mic: () => I.micGlyph(30, '#93C5FD'),
  access: () => I.accessibility(30, '#93C5FD'),
  screen: () => I.screen(30, '#93C5FD'),
};

function PermissionsScreen() {
  const steps = IS_MAC ? ['mic', 'access', 'screen'] : ['mic'];
  const on = { mic: false, access: false, screen: false };
  let screenOnReopen = false;
  let cur = 0;
  let waiting = false;
  let movingOn = false;
  let probeAt = 0;
  let gone = false;
  const view = el('div', { class: 'perm-step' });

  quietly(() => API.setPermissionsPending?.(true));
  _cleanups.push(() => { gone = true; });

  const finish = () => {
    quietly(() => API.setPermissionsPending?.(false));
    return mode === 'signin' ? complete() : next();
  };
  const firstOwed = (from) => { let i = from; while (i < steps.length && on[steps[i]]) i++; return i; };
  function go(i) {
    if (gone) return;
    if (i >= steps.length) { finish(); return; }
    cur = Math.max(0, i); waiting = false; movingOn = false;
    draw();
  }
  navRef = { canBack: () => cur > 0, back: () => go(cur - 1) };

  function grant(key, { quiet = false } = {}) {
    if (on[key]) return;
    on[key] = true;
    if (quiet || steps[cur] !== key || movingOn) return;
    movingOn = true;
    quietly(() => API.permissionsDone?.(key));
    draw();
    setTimeout(() => go(firstOwed(cur + 1)), 900);
  }

  async function check({ quiet = false } = {}) {
    const p = await quietly(() => API.checkPermissions());
    if (!p || gone) return;
    if (p.mic === 'granted') grant('mic', { quiet });
    if (!IS_MAC) return;
    if (p.accessibility) grant('access', { quiet });
    if (p.screen === 'granted') grant('screen', { quiet });
    if (!on.screen && steps[cur] === 'screen' && Date.now() - probeAt > 1500) {
      probeAt = Date.now();
      const fresh = await quietly(() => API.screenGrantFresh?.());
      if (fresh === true && !gone) { screenOnReopen = true; grant('screen', { quiet }); }
    }
  }

  async function ask() {
    const key = steps[cur];
    if (key === 'mic') {
      if (!IS_MAC) {
        waiting = true; draw();
        await quietly(() => API.openPrivacyPane?.('Win_Microphone'));
        return;
      }
      const r = await quietly(() => API.requestMicPermission());
      if (r === 'granted' || r === true) { grant('mic'); return; }
      waiting = true; draw();
      await quietly(() => API.openPrivacyPane?.('Privacy_Microphone'));
      return;
    }
    waiting = true; draw();
    if (key === 'access') {
      const p = await quietly(() => API.checkPermissions());
      const se = p && p.automation && p.automation.systemEvents;
      if (se === 'not-determined' || se === 'not-running') await quietly(() => API.requestAutomationPermission?.('systemEvents'));
      if (!on.access && !gone) await quietly(() => API.requestAccessibilityPermission());
      return;
    }
    await quietly(() => API.requestScreenRecordingPermission());
  }

  function draw() {
    const key = steps[cur];
    const c = PERM_COPY[key];
    const isOn = on[key];
    const actions = [];
    const links = [];
    if (isOn) {
      const said = key === 'screen' && screenOnReopen ? c.onReopen : c.on;
      actions.push(el('span', { class: 'perm-step__on', role: 'status' }, I.check(15, '#86EFAC', 2.4), said));
      if (!movingOn) actions.push(primaryBtn('Continue', () => go(firstOwed(cur + 1)), { size: 'sm' }));
    } else if (waiting) {
      actions.push(el('span', { class: 'perm-step__waiting', role: 'status' },
        el('span', { class: 'perm-step__dots', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
        IS_MAC ? 'Waiting for you in System Settings…' : 'Waiting for you in Settings…'));
      links.push(ghostLink(IS_MAC ? 'Open System Settings again' : 'Open Settings again', ask, { underline: false }));
      if (key === 'screen') links.push(ghostLink('I’ve turned it on', () => { on.screen = true; screenOnReopen = true; quietly(() => API.permissionsDone?.('screen')); go(firstOwed(cur + 1)); }, { underline: false }));
    } else {
      actions.push(primaryBtn(c.cta, ask, { size: 'lg' }));
    }
    if (!isOn) links.push(ghostLink('Skip for now', () => go(firstOwed(cur + 1)), { underline: false, ink2: true }));
    const many = steps.length > 1;
    view.replaceChildren(...[
      many ? el('div', { class: 'perm-step__progress' },
        el('span', { class: 'perm-step__count' }, `Step ${cur + 1} of ${steps.length}`),
        el('div', { class: 'perm-step__segs', 'aria-hidden': 'true' },
          ...steps.map((_, i) => el('span', { class: 'perm-step__seg' + (i < cur ? ' is-done' : i === cur ? ' is-current' : '') })))) : null,
      el('div', { class: 'perm-step__icon', 'aria-hidden': 'true' }, PERM_ICON[key]()),
      el('div', { class: 'perm-step__text' },
        el('h1', { class: 'auth__title' }, c.title),
        el('p', { class: 'auth__sub' }, c.body)),
      el('div', { class: 'perm-step__actions' }, ...actions),
      key === 'screen' && !isOn
        ? el('p', { class: 'perm-step__note' }, 'macOS will offer to Quit & Reopen. Choose Later: QuickMind reopens once, when you finish setup.')
        : null,
      links.length ? el('div', { class: 'perm-step__links' }, ...links) : null,
      el('p', { class: 'perm-step__foot' }, 'You can change these any time in Settings › Permissions.'),
    ].filter(Boolean));
  }

  draw();
  check({ quiet: true }).then(() => { if (!gone && on[steps[cur]]) go(firstOwed(cur)); });
  const poll = setInterval(() => check(), 800);
  _cleanups.push(() => clearInterval(poll));

  return authShell([view]);
}

/* ═════════════════════════ ABOUT YOU ═════════════════════════ */
const about = { choices: null, role: null, roleOther: '', useCases: new Set(), heardFrom: null, heardOther: '' };
async function loadAboutChoices() {
  try { about.choices = await (API.getAboutChoices ? API.getAboutChoices() : null); } catch { about.choices = null; }
}
function firstTourStep(aboutDone) {
  return !aboutDone && about.choices ? ABOUT_STEPS[0] : 'permissions';
}
function saveAbout() {
  const payload = {
    role: about.role, roleOther: about.role === 'other' ? about.roleOther : '',
    useCases: [...about.useCases],
    heardFrom: about.heardFrom, heardOther: about.heardFrom === 'other' ? about.heardOther : '',
  };
  const send = (async () => { try { await API.saveAboutYou?.(payload); } catch {} })();
  return Promise.race([send, new Promise(r => setTimeout(r, 1500))]);
}

const _aboutSvg = (d) => svg(`<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`);
const ABOUT_ICONS = {
  founder: '<path d="M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z"/>',
  engineering: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>',
  product: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/>',
  design: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.6-.9 1.3-1.8-.4-1 .3-2.2 1.5-2.2H17a4 4 0 0 0 4-4c0-5.5-4-10-9-10z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10.5" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>',
  sales: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  marketing: '<path d="M3 11v2a1 1 0 0 0 1 1h3l6 5V5L7 10H4a1 1 0 0 0-1 1z"/><path d="M17 9a4 4 0 0 1 0 6"/>',
  support: '<path d="M4 13v-1a8 8 0 0 1 16 0v1"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/>',
  operations: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  student: '<path d="M2 9l10-5 10 5-10 5z"/><path d="M6 11v5c3 2 9 2 12 0v-5"/>',
  creator: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  messages: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  meetings: '<rect x="3" y="6" width="12" height="12" rx="2"/><path d="M15 10l6-3v10l-6-3"/>',
  ask: '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 4v-4z"/>',
  rewrite: '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="8"/>',
  code: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4"/>',
  notes: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
};
const _aboutIcon = (id) => _aboutSvg(ABOUT_ICONS[id] || '<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>');
const USE_SUBS = {
  messages: 'Talk instead of typing, in any app', meetings: 'Notes and action items from any call',
  ask: 'Replies, summaries and files', rewrite: 'Rewrite selected text in place',
  code: 'Talk through prompts for AI tools', notes: 'Keep things and get reminded',
};

function aboutShell(i, title, sub, body, actions) {
  return spinShell(el('div', { class: 'about' },
    progressDots(ABOUT_STEPS.length, i),
    el('h1', { class: 'spin-hero__title about__title' }, title),
    sub ? el('p', { class: 'spin-hero__sub about__sub' }, sub) : null,
    body,
    el('div', { class: 'about__actions' }, actions),
    el('p', { class: 'about__note' }, 'Optional. Your answers help us understand who uses QuickMind.')));
}
function singleChoice(list, current, otherText, onPick, onOther) {
  const chips = el('div', { class: 'about-chips' });
  const otherI = field('Tell us in a few words', 'text', 'aboutOther', 80);
  otherI.value = otherText || '';
  const otherRow = el('div', { class: 'about-other' + (current === 'other' ? ' is-open' : '') }, otherI,
    primaryBtn('Continue', () => onOther(otherI.value.trim()), { size: 'sm' }));
  otherI.addEventListener('keydown', (e) => { if (e.key === 'Enter') onOther(otherI.value.trim()); });
  list.forEach((c) => {
    const b = el('button', { class: 'about-chip' + (c.id === current ? ' is-on' : ''), type: 'button' },
      ABOUT_ICONS[c.id] ? _aboutIcon(c.id) : null, c.label);
    b.addEventListener('click', () => {
      chips.querySelectorAll('.about-chip').forEach((x) => x.classList.toggle('is-on', x === b));
      if (c.id === 'other') { otherRow.classList.add('is-open'); onPick('other', false); setTimeout(() => otherI.focus(), 30); return; }
      otherRow.classList.remove('is-open');
      onPick(c.id, true);
    });
    chips.appendChild(b);
  });
  return el('div', { class: 'about-q' }, chips, otherRow);
}

function _aboutUnavailable() {
  setTimeout(() => goToStep('permissions'), 0);
  return el('div');
}

function AboutRole() {
  if (!about.choices) return _aboutUnavailable();
  let t = null;
  _cleanups.push(() => clearTimeout(t));
  const q = singleChoice(about.choices.roles, about.role, about.roleOther,
    (id, advance) => { about.role = id; if (advance) t = setTimeout(next, 260); },
    (text) => { about.roleOther = text; next(); });
  return aboutShell(0, 'What do you do?', 'Pick the one closest to your work.', q,
    [ghostLink('Skip', () => { about.role = null; about.roleOther = ''; next(); }, { ink2: true })]);
}

function AboutUses() {
  if (!about.choices) return _aboutUnavailable();
  const cont = primaryBtn('Continue', () => next());
  const sync = () => { cont.disabled = about.useCases.size === 0; };
  const grid = el('div', { class: 'about-tiles' });
  about.choices.useCases.forEach((c) => {
    const on = about.useCases.has(c.id);
    const tile = el('button', { class: 'about-tile' + (on ? ' is-on' : ''), type: 'button', 'aria-pressed': String(on) },
      el('span', { class: 'about-tile__ic' }, _aboutIcon(c.id)),
      el('span', { class: 'about-tile__t' }, el('b', {}, c.label), USE_SUBS[c.id] ? el('span', {}, USE_SUBS[c.id]) : null),
      el('span', { class: 'about-tile__check' }, I.check(11, '#fff', 2.4)));
    tile.addEventListener('click', () => {
      if (about.useCases.has(c.id)) about.useCases.delete(c.id); else about.useCases.add(c.id);
      const now = about.useCases.has(c.id);
      tile.classList.toggle('is-on', now); tile.setAttribute('aria-pressed', String(now));
      sync();
    });
    grid.appendChild(tile);
  });
  sync();
  return aboutShell(1, 'What will you use it for?', 'Pick as many as you like.', grid,
    [cont, ghostLink('Skip', () => { about.useCases.clear(); next(); }, { ink2: true })]);
}

function AboutHeard() {
  if (!about.choices) return _aboutUnavailable();
  let busy = false, t = null;
  _cleanups.push(() => clearTimeout(t));
  const finish = async () => { if (busy) return; busy = true; await saveAbout(); next(); };
  const q = singleChoice(about.choices.heardFrom, about.heardFrom, about.heardOther,
    (id, advance) => { about.heardFrom = id; if (advance) t = setTimeout(finish, 260); },
    (text) => { about.heardOther = text; finish(); });
  return aboutShell(2, 'How did you hear about QuickMind?', 'Last one.', q,
    [ghostLink('Skip', () => { about.heardFrom = null; about.heardOther = ''; finish(); }, { ink2: true })]);
}

const CHAPTERS = ['Pill', 'AI', 'Dictation', 'Hotkey'];
function spinTabs(active, sub) {
  const wrap = el('div', { class: 'spin-tabs' });
  CHAPTERS.forEach((c, i) => {
    const done = i < active, current = i === active;
    const fillW = done ? 1 : current ? sub : 0;
    const lit = done || current;
    wrap.appendChild(el('div', { class: 'spin-tab' },
      el('span', { class: 'spin-tab__label' + (lit ? ' is-lit' : '') }, c),
      el('div', { class: 'spin-tab__track' }, el('div', { class: 'spin-tab__fill', style: { width: (fillW * 100) + '%' } }))));
  });
  return wrap;
}
function spinShell(body, tab) {
  const wrap = el('div', { class: 'spin' }, el('div', { class: 'spin__body' }, body));
  if (tab) wrap.appendChild(spinTabs(tab.active, tab.sub));
  return wrap;
}
function heroCenter({ icon, title, sub, extra, gap = 18 }) {
  return el('div', { class: 'spin-hero', style: { gap: gap + 'px' } },
    icon ? el('div', {}, icon) : null,
    title ? el('h1', { class: 'spin-hero__title' }, title) : null,
    sub ? el('p', { class: 'spin-hero__sub' }, sub) : null,
    extra || null);
}
function leftBlock({ icon, title, bodyNodes, cta }) {
  return el('div', { class: 'left-block' },
    icon ? el('div', { class: 'left-block__icon' }, icon) : null,
    el('h2', { class: 'left-block__title' }, title),
    el('div', { class: 'left-block__body' }, bodyNodes),
    cta ? el('div', { class: 'left-block__cta' }, cta) : null);
}

function SpinIntro() {
  return spinShell(heroCenter({
    icon: I.stacked(40), title: "Let's take you for a Quick spin",
    sub: "Before you dive in, we'll walk you through each feature together. It only takes a couple of minutes — and you'll actually use them, not just read about them.",
    extra: el('div', { style: { marginTop: '14px' } }, primaryBtn("Let’s do it", () => next())),
  }));
}

function MeetPill() {
  const cols = el('div', { style: { display: 'flex', width: '100%' } });
  [['Dictation', 'speaks your words anywhere you type'], ['AI', 'opens your AI overlay for answers']].forEach(([t, d]) => {
    cols.appendChild(el('div', { style: { flex: '1', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '7px', padding: '0 8px' } },
      el('span', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '20px', color: OB.ink } }, t),
      el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14px', color: OB.ink2, textAlign: 'center', lineHeight: '1.4' } }, d),
      el('div', { style: { marginTop: '6px' } }, I.arrowDown(24))));
  });
  const body = el('div', { class: 'spin-hero', style: { gap: '16px', maxWidth: '720px' } },
    I.pillGlyph(42),
    el('h1', { class: 'spin-hero__title', style: { fontSize: '36px' } }, 'Meet the Pill'),
    el('p', { class: 'spin-hero__sub', style: { maxWidth: '560px' } }, 'Every time you activate QuickMind, your Pill appears. One side thinks. One side transcribes.'),
    el('div', { style: { width: '380px', marginTop: '18px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' } },
      cols, activationPill({ mode: 'idle', height: 84 })),
    el('p', { style: { fontFamily: 'var(--ob-sans)', fontSize: '16px', color: OB.ink, marginTop: '20px' } }, 'One pill. Two effects. Infinite possibilities.'),
    el('div', { style: { marginTop: '6px' } }, primaryBtn('Next', () => next())));
  return spinShell(body, { active: 0, sub: 0.12 });
}

function CmdPress() {
  const cmdKeys = keysOf('command');
  const body = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '20px' } },
    el('h2', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '28px', color: OB.ink } }, 'Hold your AI hotkey'),
    hotkeyChip(cmdKeys, { big: true, glow: true, onClick: () => advance() }),
    keyControls('command', { chip: false, onChanged: () => render() }),
    gestureGuide('command'),
    el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '13px', marginTop: '10px' } },
      activationPill({ mode: 'ai', attention: true, onAi: () => advance(), height: 62 }),
      el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14px', color: OB.ink3 } }, `Hold ${cmdKeys.join(' ')} — or click the blue side`)));
  return spinShell(body, { active: 0, sub: 0.55 });
}

function commandPanel({ width, height, chat = [], highlightPlus, onPlus, contextSheet = null, dim, highlightHeader }) {
  const hi = (k) => highlightHeader === k || highlightHeader === 'both';
  const circle = (active, child, title) => el('div', { class: 'cmd-head__circle' + (active ? ' is-active' : ''), title }, child);
  const header = el('div', { class: 'cmd-head' },
    el('div', { class: 'cmd-head__left' }, I.minus(14, OB.ink3), I.gear(17, OB.ink2), I.history(17, OB.ink2)),
    el('div', { class: 'cmd-head__right' },
      NO_MEETINGS ? null : circle(hi('record'), el('span', { class: 'cmd-head__rec-dot' }), 'Record meeting'),
      circle(hi('notes'), I.pencil(15, '#fff'), 'Notes'),
      circle(false, I.plus(14, '#fff'), 'New chat')));

  const plus = el('button', { class: 'cmd-plus' + (highlightPlus ? ' is-highlight' : ''), type: 'button', title: 'Add context', onClick: onPlus || undefined }, I.plus(15, '#fff'));
  const ctxRow = el('div', { class: 'cmd-ctx-row' }, plus,
    el('span', { class: 'cmd-ctx-chip' }, el('i', { class: 'cmd-ctx-chip__icon' }, I.asterisk(10)), el('span', {}, 'Screen Context')));
  const inputBar = el('div', { class: 'cmd-input-wrap' }, ctxRow,
    el('div', { class: 'cmd-input' },
      el('div', { class: 'cmd-input__mic' }, I.mic(17, '#fff')),
      el('span', { class: 'cmd-input__placeholder' }, 'Ask anything'),
      el('div', { class: 'cmd-input__send' }, I.send(17, '#fff'))));

  const panel = el('div', { class: 'cmd-panel', style: { width: width + 'px', height: height + 'px' } },
    header,
    el('div', { class: 'cmd-body ob-scroll' }, ...chat),
    inputBar);
  if (contextSheet) panel.appendChild(contextSheet);
  if (dim) panel.appendChild(el('div', { class: 'cmd-panel__dim' }));
  return panel;
}

function CmdAI() {
  const ORDER = NO_MEETINGS ? ['w0', 'w1', 'w2', 'w4'] : ['w0', 'w1', 'w2', 'w3', 'w4'];
  const subFor = { say: 0.9, w0: 0.3, w1: 0.5, w2: 0.68, w3: 0.85, w4: 1 };
  let phase = 'say';
  let summoned = false;
  const host = el('div', { style: { width: '100%', height: '100%' } });

  const SAY_LINE = 'Write a thank-you note to my team';
  let say = 'idle';
  let heard = '';
  let heardKind = '';
  let setLevel = null;
  const listener = createListener();
  _cleanups.push(() => listener.cancel());

  async function beginSay() {
    if (say === 'listening' || say === 'thinking') return;
    heard = ''; say = 'listening'; draw();
    const ok = await listener.start();
    if (say !== 'listening') return;
    if (!ok) { say = 'micfail'; practice.ended('command'); draw(); return; }
    listener.onLevel((l) => { if (setLevel) setLevel(l); });
  }

  async function endSay() {
    if (say !== 'listening') return;
    practice.ended('command');
    say = 'thinking'; draw();
    heard = await listener.stop();
    heardKind = window.QMPhrase
      ? window.QMPhrase.heardSomething({ text: heard, peak: listener.peak })
      : (heard ? 'words' : 'nothing');
    if (heardKind !== 'nothing') {
      say = 'good'; draw();
      try { window.QMSound && window.QMSound.notify('actionable'); } catch {}
      setTimeout(() => { if (say === 'good' && phase === 'say') setPhase('w0'); }, 1500);
    } else {
      say = 'retry'; draw();
      try { window.QMSound && window.QMSound.notify('failure'); } catch {}
    }
  }

  let voice = 'hands-free';
  let sayHint = null;
  let sayGuide = null;
  const cmdKey = () => keysOf('command').join(' ');
  const listeningHint = () => (voice === 'held' ? `Let go of ${cmdKey()} to finish` : `Hands-free · press ${cmdKey()} once more to finish`);
  const dropSay = () => { listener.cancel(); practice.ended('command'); say = 'idle'; heard = ''; draw(); };
  _cleanups.push(practice.claim('command', {
    start: () => {
      if (phase !== 'say') { phase = 'w0'; draw(); return false; }
      if (say === 'listening' || say === 'thinking') return false;
      voice = 'held';
      beginSay();
      return true;
    },
    lock: () => { voice = 'hands-free'; if (sayHint && say === 'listening') sayHint.textContent = listeningHint(); litGesture(sayGuide, 'hands-free'); },
    finish: () => endSay(),
    tapAlone: dropSay,
    cancel: dropSay,
    busy: () => say === 'listening',
  }));
  navRef = {
    canBack: () => phase !== 'say',
    back: () => { const i = ORDER.indexOf(phase); phase = i <= 0 ? 'say' : ORDER[i - 1]; draw(); },
  };
  const setPhase = (p) => { listener.cancel(); practice.ended('command'); phase = p; draw(); };

  function panelChat() {
    const first = String(session.name || '').trim().split(/\s+/)[0] || '';
    return [
      el('div', { class: 'msg-user' }, el('div', { class: 'msg-user__bubble' }, SAY_LINE)),
      el('div', { class: 'msg-ai' },
        el('p', {}, 'Here’s a note you can send:'),
        el('div', { class: 'msg-ai__draft' },
          el('p', {}, 'Hi team,'),
          el('p', {}, 'Thank you for everything you put in this week. You made a hard stretch look easy, and it didn’t go unnoticed.'),
          el('p', {}, 'I’m grateful to work with every one of you.'),
          el('p', {}, 'Best,', first ? el('br') : null, first || null)),
        el('p', { class: 'msg-ai__foot' }, 'It goes where your cursor was, ready to edit.')),
    ];
  }

  function contextSheet() {
    const tabsData = ['Facebook - Marketplace', 'Google Search - What is the c…', 'Figma - QuickMind Project'];
    const favs = [I.favFb(), I.google(), I.favFigma()];
    let tab = 'all';
    let sel = [2];
    const sheet = el('div', { class: 'ctx-sheet' });
    function drawSheet() {
      sheet.innerHTML = '';
      const seg = el('div', { class: 'ctx-seg' });
      [['all', 'All'], ['tabs', 'Browser Tabs']].forEach(([id, lbl]) => {
        seg.appendChild(el('button', { class: 'ctx-seg__btn' + (tab === id ? ' is-active' : ''), type: 'button', onClick: () => { tab = id; drawSheet(); } }, lbl));
      });
      sheet.appendChild(seg);
      const listWrap = el('div', { style: { padding: '2px 2px' } });
      tabsData.forEach((t, i) => {
        const selected = sel.includes(i);
        listWrap.appendChild(el('button', { class: 'ctx-row', type: 'button', onClick: () => { sel = selected ? sel.filter(x => x !== i) : [...sel, i]; drawSheet(); } },
          favs[i].cloneNode(true),
          el('span', { class: 'ctx-row__name' }, t),
          el('span', { class: 'ctx-check' + (selected ? ' is-on' : '') }, selected ? I.check(9, '#fff', 2.4) : null)));
      });
      sheet.appendChild(listWrap);
      sheet.appendChild(el('div', { class: 'ctx-clear-row' }, el('button', { class: 'ctx-clear', type: 'button', onClick: () => { sel = []; drawSheet(); } }, 'Clear All')));
      sheet.appendChild(el('div', { class: 'ctx-foot' },
        el('button', { class: 'ctx-row ctx-row__strong', type: 'button' }, I.file(16, OB.ink), el('span', { class: 'ctx-row__name', style: { fontWeight: '600' } }, 'File Upload')),
        NO_MEETINGS ? null : el('button', { class: 'ctx-row ctx-row__strong', type: 'button' }, I.meeting(16, OB.ink), el('span', { class: 'ctx-row__name', style: { fontWeight: '600' } }, 'Meeting Notes'), I.chevR(14, OB.ink3))));
    }
    drawSheet();
    return sheet;
  }

  function leftFor(p) {
    switch (p) {
      case 'w0': return leftBlock({ icon: brainMark(34), title: 'Your AI sees, knows, and acts',
        bodyNodes: [el('p', {}, 'The moment you summon it, this window floats on top of whatever you’re working on — reading your screen and ready to answer.')],
        cta: primaryBtn('Next', () => setPhase('w1')) });
      case 'w1': return leftBlock({ icon: I.cursorBox(26, OB.ink), title: 'Add context to your AI',
        bodyNodes: [el('p', {}, 'Tap the ', el('b', {}, '+'), ' to open your context menu — this is where you give QuickMind everything it needs to help you better.')] });
      case 'w2': return leftBlock({ icon: I.contextTop(26, OB.ink), title: 'Your context menu',
        bodyNodes: [
          el('p', {}, el('b', {}, 'Active tabs'), ' — add any open window or browser tab for context'),
          el('p', {}, el('b', {}, 'File Upload'), ' — add any file'),
          NO_MEETINGS ? null : el('p', {}, el('b', {}, 'Meeting Notes'), ' — access all your past captured meetings')],
        cta: primaryBtn('Next', () => setPhase(NO_MEETINGS ? 'w4' : 'w3')) });
      case 'w3': return leftBlock({ icon: I.recordDot(24, OB.ink), title: 'Capture meetings & keep every note',
        bodyNodes: [
          el('p', {}, el('b', {}, 'Record meeting'), ' — hit record from the top bar and QuickMind listens, takes notes, and summarizes the whole meeting for you.'),
          el('p', {}, el('b', {}, 'Notes'), ' — every capture lands here. Reopen, search, and reuse any meeting or note anytime.')],
        cta: primaryBtn('Next', () => setPhase('w4')) });
      case 'w4': {
        const asks = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', fontWeight: '500', color: OB.ink } },
          el('span', {}, '“Send an email to Michael”'), el('span', {}, '“Summarize this article”'),
          el('span', {}, '“Block off my afternoon on the calendar”'), el('span', {}, '“What’s this document about?”'));
        return leftBlock({ icon: brainMark(34), title: 'Ask it anything',
          bodyNodes: [el('p', { style: { marginBottom: '4px' } }, 'QuickMind sees your screen and connects to your apps, so you can just ask:'), asks],
          cta: primaryBtn('Cool!', () => next()) });
      }
      default: return null;
    }
  }

  function draw() {
    host.innerHTML = '';
    const tab = { active: phase === 'say' ? 0 : 1, sub: subFor[phase] };
    let body;
    if (phase === 'say') {
      setLevel = null;
      const heading = say === 'good' ? 'Heard you, loud and clear' : 'Say anything';
      const hint = el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14px', color: OB.ink3, minHeight: '20px' } },
        say === 'listening' ? listeningHint()
          : say === 'thinking' ? 'Getting your words…'
          : say === 'good' ? (heardKind === 'sound' ? 'Your microphone works.' : 'That is exactly how you talk to QuickMind.')
          : say === 'micfail' ? 'No microphone reached QuickMind.'
          : say === 'retry' ? 'Didn’t hear anything. Check your microphone and try again.'
          : `Hold ${cmdKey()} to talk · double-tap for hands-free`);
      sayHint = hint;
      const taking = say === 'listening' || say === 'thinking';
      sayGuide = gestureGuide('command', { lit: say === 'listening' ? (voice === 'held' ? 'hold' : 'hands-free') : null });

      const echo = el('div', { style: {
        minHeight: '34px', maxWidth: '620px', textAlign: 'center',
        fontFamily: 'var(--ob-sans)', fontSize: '17px', lineHeight: '1.5',
        color: say === 'good' ? '#16a34a' : OB.ink2,
        fontWeight: say === 'good' ? '600' : '500',
        animation: heard ? 'obFadeIn 0.3s ease' : 'none',
      } }, heard ? `“${heard}”` : '');

      let ctl;
      if (say === 'listening' || say === 'thinking') {
        ctl = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '13px' } },
          recordStrip({
            mode: 'ai',
            onStop: () => endSay(),
            onCancel: dropSay,
            onBars: (fn) => { setLevel = fn; },
          }), hint);
      } else if (say === 'good') {
        ctl = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '13px' } },
          el('div', { style: {
            width: '56px', height: '56px', borderRadius: '50%', background: 'rgba(22,163,74,0.12)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            animation: 'obPop 0.42s cubic-bezier(0.22,1,0.36,1)',
          } }, I.check(28, '#16a34a', 2.6)), hint);
      } else {
        ctl = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '13px' } },
          activationPill({ mode: 'ai', attention: true, onAi: () => { voice = 'hands-free'; beginSay(); }, height: 62 }),
          hint,
          (say === 'retry' || say === 'micfail')
            ? ghostLink('Skip this step', () => setPhase('w0'), { ink2: true })
            : null);
      }

      body = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' } },
        el('p', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '22px', color: OB.ink, whiteSpace: 'nowrap' } }, heading),
        el('p', { style: { fontFamily: 'var(--ob-sans)', fontSize: '17px', color: OB.ink3, textAlign: 'center', maxWidth: '620px' } },
          'This checks QuickMind can hear you. Need an idea? ',
          el('span', { style: { color: OB.ink2, fontWeight: '500' } }, `“${SAY_LINE}”`)),
        echo,
        sayGuide,
        el('div', { style: { marginTop: '6px', minHeight: '112px' } }, ctl),
        keyControls('command', { label: 'Your AI key', busy: taking, onChanged: () => draw() }));
    } else {
      const playSummon = !summoned;
      summoned = true;
      const panelWrap = el('div', { style: { animation: playSummon ? 'obSummon 0.8s cubic-bezier(0.22,1,0.36,1) both' : 'none', transformOrigin: 'center bottom' } },
        commandPanel({ width: 462, height: 600, chat: panelChat(), highlightPlus: phase === 'w1', onPlus: phase === 'w1' ? () => setPhase('w2') : undefined, contextSheet: phase === 'w2' ? contextSheet() : null, dim: phase === 'w2', highlightHeader: phase === 'w3' ? 'both' : null }));
      const right = el('div', { style: { position: 'relative' } }, panelWrap);
      if (phase === 'w1') right.appendChild(el('div', { class: 'cmd-clickhere' },
        el('span', { class: 'cmd-clickhere__label' }, 'Click Here'), el('div', { class: 'cmd-clickhere__arrow' }, I.arrowRight(34))));
      if (phase === 'w3') {
        right.appendChild(miniCallout('Record meeting', 112, -78, 50));
        right.appendChild(miniCallout('Notes', 72, -44, 16));
      }
      body = el('div', { class: 'spin-split' },
        el('div', { class: 'spin-split__left' }, el('div', { style: { animation: 'obFadeIn 0.4s ease' } }, leftFor(phase))),
        el('div', { class: 'spin-split__right' }, right));
    }
    host.appendChild(spinShell(body, tab));
  }

  function miniCallout(label, rightCenter, top, line) {
    return el('div', { class: 'mini-callout', style: { top: top + 'px', right: rightCenter + 'px' } },
      el('span', { class: 'mini-callout__label' }, label),
      el('div', { class: 'mini-callout__line', style: { height: line + 'px' } }),
      el('div', { class: 'mini-callout__dot' }));
  }

  draw();
  return host;
}

function DictIntro() {
  const dictKeys = keysOf('dictation');
  const body = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' } },
    I.micGlyph(34, OB.ink),
    el('h1', { class: 'spin-hero__title', style: { fontSize: '36px' } }, 'Time to try Dictation'),
    el('p', { class: 'spin-hero__sub', style: { maxWidth: '620px' } }, 'Hold your Dictation hotkey, say anything, and let go to watch your words get printed instantly.'),
    el('div', { style: { marginTop: '4px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' } },
      el('span', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '18px', color: OB.ink, whiteSpace: 'nowrap' } }, 'Hold your Dictation hotkey'),
      hotkeyChip(dictKeys, { glow: true }),
      keyControls('dictation', { chip: false, onChanged: () => render() })),
    gestureGuide('dictation'),
    el('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '13px' } },
      activationPill({ mode: 'dictation', attention: true, onMic: () => advance(), height: 62 }),
      el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14px', color: OB.ink3 } }, `Hold ${dictKeys.join(' ')} — or click the dark side`)));
  return spinShell(body, { active: 2, sub: 0.2 });
}

const DICT_QUOTE = 'Most people overcomplicate things. The answer is usually simpler than you think, the path is shorter than it looks, and the only thing standing between you and progress is the decision to start.';

function DictDemo() {
  const keys = () => keysOf('dictation').join(' ');
  const byKey = _openedByKey === 'dictation';
  let phase = byKey ? 'ready' : 'recording';
  let voice = 'hands-free';
  let hintEl = null;
  let guideEl = null;
  const listeningHint = () => (voice === 'held' ? `Let go of ${keys()} to finish` : `Hands-free · press ${keys()} once more to finish`);
  let spoken = '';
  let typed = '';
  let typeTimer = null;
  let setLevel = null;
  const host = el('div', { style: { width: '100%', height: '100%' } });
  let bubbleP = null;

  const listener = createListener();
  _cleanups.push(() => { listener.cancel(); if (typeTimer) clearInterval(typeTimer); });

  const backToReady = () => { listener.cancel(); practice.ended('dictation'); phase = 'ready'; draw(); };
  _cleanups.push(practice.claim('dictation', {
    start: () => {
      if (phase !== 'ready' && phase !== 'empty' && phase !== 'micfail') return false;
      voice = 'held';
      startNow();
      return true;
    },
    lock: () => { voice = 'hands-free'; if (hintEl && phase === 'recording') hintEl.textContent = listeningHint(); litGesture(guideEl, 'hands-free'); },
    finish: () => endNow(),
    tapAlone: backToReady,
    cancel: backToReady,
    busy: () => phase === 'recording',
  }));

  async function startNow() {
    spoken = ''; typed = ''; phase = 'recording'; draw();
    const ok = await listener.start();
    if (phase !== 'recording') return;
    if (!ok) { phase = 'micfail'; practice.ended('dictation'); draw(); return; }
    listener.onLevel((l) => { if (setLevel) setLevel(l); });
  }

  async function endNow() {
    if (phase !== 'recording') return;
    practice.ended('dictation');
    phase = 'thinking'; draw();
    spoken = await listener.stop();
    const got = window.QMPhrase
      ? window.QMPhrase.heardSomething({ text: spoken, peak: listener.peak })
      : (spoken ? 'words' : 'nothing');
    if (got === 'nothing') { phase = 'empty'; draw(); try { window.QMSound && window.QMSound.notify('failure'); } catch {} return; }
    if (got === 'sound') { spoken = ''; phase = 'heard'; draw(); try { window.QMSound && window.QMSound.notify('actionable'); } catch { } return; }
    phase = 'typing'; typed = ''; draw();
    const words = spoken.split(/\s+/).filter(Boolean);
    let i = 0;
    typeTimer = setInterval(() => {
      i += 1;
      typed = words.slice(0, i).join(' ');
      updateBubble();
      if (i >= words.length) {
        clearInterval(typeTimer); typeTimer = null;
        setTimeout(() => { phase = 'done'; draw(); try { window.QMSound && window.QMSound.notify('actionable'); } catch {} }, 420);
      }
    }, 90);
  }

  function updateBubble() {
    if (!bubbleP) return;
    bubbleP.textContent = phase === 'done' ? spoken : typed;
    if (phase === 'recording' || phase === 'typing') bubbleP.appendChild(el('span', { class: 'dict-caret' }));
  }

  function draw() {
    host.innerHTML = '';
    setLevel = null;
    const top = el('div', { style: { height: '124px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: '10px' } });
    if (phase === 'ready' || phase === 'recording' || phase === 'thinking' || phase === 'empty' || phase === 'micfail') {
      top.append(
        el('p', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '20px', color: OB.ink, whiteSpace: 'nowrap' } },
          phase === 'empty' ? 'Didn’t hear anything' : phase === 'micfail' ? 'No microphone reached QuickMind' : 'Say anything'),
        el('p', { style: { fontFamily: 'var(--ob-sans)', fontSize: '16px', color: OB.ink3, textAlign: 'center', lineHeight: '1.55', maxWidth: '680px' } },
          el('span', { style: { color: OB.ink2, fontWeight: '600' } }, 'Need an idea? '), DICT_QUOTE));
    } else if (phase === 'heard') {
      top.append(
        el('p', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '22px', color: OB.ink, whiteSpace: 'nowrap' } }, 'QuickMind can hear you'),
        el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '13.5px', color: OB.ink3 } }, 'No words came through that time, but your microphone works.'));
    } else {
      top.append(
        el('p', { style: { fontFamily: 'var(--ob-display)', fontWeight: '700', fontSize: '22px', color: OB.ink, whiteSpace: 'nowrap' } }, 'Your words, dictated instantly'),
        el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '13.5px', color: OB.ink3 } }, 'Hold to talk · double-tap for hands-free'));
    }
    bubbleP = el('p', {}, phase === 'done' ? spoken : typed);
    if (phase === 'recording' || phase === 'typing') bubbleP.appendChild(el('span', { class: 'dict-caret' }));
    const bubble = phase === 'heard' ? null : el('div', { class: 'dict-bubble' }, bubbleP);

    const ctrl = el('div', { style: { height: '84px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start' } });
    hintEl = null;
    if (phase === 'recording' || phase === 'thinking') {
      hintEl = el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14px', color: OB.ink3 } },
        phase === 'thinking' ? 'Getting your words…' : listeningHint());
      ctrl.appendChild(el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px', animation: phase === 'thinking' ? 'obVanish 0.34s cubic-bezier(0.4,0,1,1) forwards' : 'none' } },
        recordStrip({
          mode: 'dictation',
          onStop: () => endNow(),
          onCancel: backToReady,
          onBars: (fn) => { setLevel = fn; },
        }),
        hintEl));
    } else if (phase === 'ready') {
      ctrl.appendChild(el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' } },
        el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14px', color: OB.ink3 } }, `Hold ${keys()} to talk · double-tap for hands-free`),
        ghostLink('Skip this step', () => next(), { ink2: true })));
    } else if (phase === 'empty' || phase === 'micfail') {
      ctrl.appendChild(el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' } },
        primaryBtn('Try again', () => { voice = 'hands-free'; startNow(); }),
        ghostLink('Skip this step', () => next(), { ink2: true })));
    } else if (phase === 'done') {
      ctrl.appendChild(el('div', { style: { animation: 'obFadeIn 0.45s ease' } }, primaryBtn('Next', () => next())));
    } else if (phase === 'heard') {
      ctrl.appendChild(el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px', animation: 'obFadeIn 0.45s ease' } },
        primaryBtn('Next', () => next()),
        ghostLink('Try again', () => { voice = 'hands-free'; startNow(); }, { ink2: true })));
    }
    const taking = phase === 'recording' || phase === 'thinking' || phase === 'typing';
    guideEl = gestureGuide('dictation', { lit: phase === 'recording' ? (voice === 'held' ? 'hold' : 'hands-free') : null });
    const body = el('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '20px', padding: '0 80px' } },
      top, bubble, ctrl, guideEl,
      keyControls('dictation', { label: 'Your Dictation key', busy: taking, onChanged: () => draw() }));
    host.appendChild(spinShell(body, { active: 2, sub: phase === 'done' || phase === 'heard' ? 1 : 0.65 }));
  }
  draw();
  if (!byKey) startNow();
  return host;
}

/* ───────────────────────── Hotkeys (reads/writes real settings) ───────────────────────── */
function Hotkeys() {
  const cols = [
    { label: 'Command Mode', sub: 'Hold to ask · double-tap for hands-free', settingKey: 'shortcut', live: 'command', target: 'main', strip: false },
    { label: 'Dictation', sub: 'Hold to talk · double-tap for hands-free', settingKey: 'dictationShortcut', live: 'dictation', target: 'dict', strip: false },
    { label: 'Assistant Strip', sub: 'Show / hide the Assistant Strip', settingKey: 'stripHotkey', live: 'strip', target: 'strip', strip: true },
  ];
  const row = el('div', { style: { display: 'flex', gap: '24px', marginTop: '26px' } });

  cols.forEach(col => {
    let capturing = false;
    const colEl = el('div', { class: 'hotkey-col' });
    const chipHost = el('div', { style: { marginTop: '6px' } });
    const hint = el('span', { style: { fontFamily: 'var(--ob-sans)', fontSize: '12.5px', color: OB.ink3, maxWidth: '220px', lineHeight: '1.4' } });
    function renderChip() {
      chipHost.innerHTML = '';
      const val = shortcuts[col.live];
      const keys = capturing ? ['Press', 'keys…'] : (val ? formatAccel(val) : ['Set']);
      const chip = hotkeyChip(keys, { editable: true, capturing, onClick: () => { if (!capturing) startCapture(); } });
      chipHost.appendChild(chip);
    }
    function startCapture() {
      capturing = true; hint.textContent = `A combination like ${comboExample()}, or one key on its own. Esc cancels.`; renderChip();
      recordHotkey(col.target, {
        onPick: (accel) => {
          shortcuts[col.live] = accel;
          try {
            if (col.strip) API.saveStripSettings && API.saveStripSettings({ stripHotkey: accel });
            else API.saveSettings && API.saveSettings({ [col.settingKey]: accel });
          } catch {}
          renderChip();
        },
        onHint: (t) => { hint.textContent = t; },
        onEnd: () => { capturing = false; hint.textContent = ''; renderChip(); },
      });
    }
    renderChip();
    colEl.append(
      el('div', { class: 'hotkey-col__head' }, I.miniBars(OB.ink), el('span', { class: 'hotkey-col__label' }, col.label)),
      el('span', { class: 'hotkey-col__sub' }, col.sub),
      chipHost,
      hint);
    row.appendChild(colEl);
  });

  const deviceWord = IS_MAC ? 'Mac' : 'computer';
  const body = el('div', { class: 'spin-hero', style: { gap: '16px', maxWidth: '900px' } },
    I.terminal(30, OB.ink),
    el('h1', { class: 'spin-hero__title', style: { fontSize: '34px' } }, 'Set up your hotkeys'),
    el('p', { class: 'spin-hero__sub', style: { maxWidth: '660px' } }, `These shortcuts let you control QuickMind from anywhere on your ${deviceWord}. We’ve set defaults, but you can change any of them to fit your workflow.`),
    row,
    el('p', { style: { fontFamily: 'var(--ob-sans)', fontSize: '14.5px', color: OB.ink3, marginTop: '28px' } }, 'You can change these anytime in Settings'),
    el('div', { style: { marginTop: '8px' } }, primaryBtn('Done', () => next())));
  return spinShell(body, { active: 3, sub: 0.5 });
}

function FinalScreen() {
  const cmdKeys = formatAccel(shortcuts.command);
  const deviceWord = IS_MAC ? 'Mac' : 'computer';
  const chips = el('div', { class: 'perm-final__chips', hidden: true });
  const reopenNote = el('p', { class: 'perm-final__note', hidden: true },
    'QuickMind reopens once to switch on screen & audio. It takes a few seconds.');
  if (IS_MAC) (async () => {
    const p = await quietly(() => API.checkPermissions());
    const reopen = !!(await quietly(() => API.screenReopenNeeded?.()));
    if (!p) return;
    const chip = (label, state) => el('span', { class: `perm-final__chip is-${state}` },
      state === 'on' ? I.check(13, '#86EFAC', 2.6) : null, label);
    chips.replaceChildren(
      chip('Microphone', p.mic === 'granted' ? 'on' : 'off'),
      chip('Accessibility', p.accessibility ? 'on' : 'off'),
      reopen ? chip('Screen & audio, on reopen', 'reopen') : chip('Screen & audio', p.screen === 'granted' ? 'on' : 'off'));
    chips.hidden = false;
    reopenNote.hidden = !reopen;
  })();
  return spinShell(heroCenter({
    title: "You’re all set",
    sub: `QuickMind is ready and listening. Hold your Command hotkey (${cmdKeys.join(' ')}) anytime and ask — anywhere on your ${deviceWord}.`,
    extra: el('div', { class: 'perm-final' },
      chips,
      el('div', { style: { marginTop: '16px', display: 'flex', alignItems: 'center', gap: '18px' } },
        primaryBtn('Open QuickMind', complete),
        ghostLink('Restart tour', restart, { ink2: true })),
      reopenNote),
  }), { active: 4, sub: 1 });
}

document.documentElement.classList.add(IS_MAC ? 'is-mac' : 'is-win');

async function bootOnboarding() {
  try {
    const p = await (API.authMfaPending ? API.authMfaPending() : null);
    if (p && p.pending) { session.email = p.email || ''; switchMode('mfa'); return; }
  } catch {}
  try {
    const authed = await (API.getAuthUser ? API.getAuthUser() : null);
    if (authed && authed.email) {
      let onboarded = false, aboutDone = false;
      try { const st = await API.getOnboardingStatus?.(); onboarded = !!(st && st.onboarded); aboutDone = !!(st && st.aboutDone); } catch {}
      if (!onboarded) {
        session.email = authed.email;
        session.name  = authed.name || '';
        session.user  = authed;
        if (BRAND.enterprise) {
          try { const me = await API.entMe?.(); session.role = me && me.ok ? me.role : null; } catch {}
          mode = 'enterprise'; goToStep('permissions');
          return;
        }
        mode = 'signup';
        goToStep(firstTourStep(aboutDone));
        return;
      }
      let pending = false;
      try { pending = !!(await API.getPermissionsPending?.()); } catch {}
      if (pending || !(await permissionsAllGranted())) {
        session.email = authed.email;
        session.name  = authed.name || '';
        session.user  = authed;
        mode = BRAND.enterprise ? 'entReturn' : 'signin';
        goToStep('permissions');
        return;
      }
      await complete();
      return;
    }
  } catch {}
  render();
}

Promise.all([loadShortcuts(), loadAboutChoices()]).finally(bootOnboarding);
