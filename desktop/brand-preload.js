'use strict';



const { ipcRenderer, contextBridge } = require('electron');

let brand = null;
try { brand = ipcRenderer.sendSync('brand:get'); } catch { brand = null; }

const listeners = [];
const api = {
  get: () => brand,
  onChange: (cb) => { if (typeof cb === 'function') listeners.push(cb); },
};
try { contextBridge.exposeInMainWorld('qmBrand', api); } catch { try { window.qmBrand = api; } catch { } }

const ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'data-tooltip', 'data-tip', 'data-label', 'data-title'];
const TEST_RE = /quick\s?(mind|dot)/i;
const LOGO_RE = /(?:^|\/)assets\/icons\/(?:1-icon|dock-icon|icon(?:-[\w-]+)?)\.(?:png|svg)(?:[?#].*)?$/i;
const WORDMARK_RE = /quickmind-wordmark\.svg(?:[?#].*)?$/i;
const SKIP_SEL = 'script,style,textarea,input,[contenteditable=""],[contenteditable="true"],[data-qm-brand-skip]';

function rewrite(s) {
  const name = brand.name;
  return s
    .replace(/\bQUICK\s?MIND\b/g, name.toUpperCase())
    .replace(/Quick\s?Mind/g, name)
    .replace(/\bQUICK\s?DOT\b/g, 'MAGICDOT')
    .replace(/Quick\s?Dot/g, 'MagicDot');
}

function inSkipped(node) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  return !!(el && el.closest && el.closest(SKIP_SEL));
}

function fixText(t) {
  const v = t.nodeValue;
  if (!v || !TEST_RE.test(v) || inSkipped(t)) return;
  const n = rewrite(v);
  if (n !== v) t.nodeValue = n;
}

function lockup(img) {
  if (!img.parentNode || img.getAttribute('data-qm-brand') === 'lockup') return;
  const wrap = document.createElement('span');
  wrap.className = `${img.className || ''} qm-brand-lockup`.trim();
  wrap.setAttribute('data-qm-brand', 'lockup');
  wrap.setAttribute('role', 'img');
  wrap.setAttribute('aria-label', brand.name);
  if (brand.logoDataUrl) {
    const mark = document.createElement('img');
    mark.className = 'qm-brand-lockup__mark';
    mark.alt = '';
    mark.src = brand.logoDataUrl;
    wrap.appendChild(mark);
  }
  const name = document.createElement('span');
  name.className = 'qm-brand-lockup__name';
  name.textContent = brand.name;
  wrap.appendChild(name);
  img.replaceWith(wrap);
}

function monogram(name) {
  const ch = (String(name || '').trim()[0] || '•').toUpperCase().replace(/[<>&"']/g, '');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    `<text x="32" y="45" text-anchor="middle" font-family="Segoe UI, DM Sans, Helvetica, sans-serif" font-size="38" font-weight="700" fill="#ffffff">${ch}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
function logoFor(b) { return (b && b.logoDataUrl) || monogram(b && b.name); }

function setHasLogo(v) {
  return String(v || '').split(',').some((c) => LOGO_RE.test(c.trim().split(/\s+/)[0] || ''));
}

function fixImg(img) {
  const src = img.getAttribute('src') || '';
  if (WORDMARK_RE.test(src)) { lockup(img); return; }
  const set = img.getAttribute('srcset');
  if (!LOGO_RE.test(src) && !setHasLogo(set)) return;
  if (set !== null) img.removeAttribute('srcset');
  img.setAttribute('data-qm-brand-logo', '1');
  img.setAttribute('src', logoFor(brand));
}

function fixEl(el) {
  if (el.nodeType !== 1) return;
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (!v || !TEST_RE.test(v)) continue;
    const n = rewrite(v);
    if (n !== v) el.setAttribute(a, n);
  }
  if (el.tagName === 'IMG') fixImg(el);
  else if (el.tagName === 'SOURCE' && setHasLogo(el.getAttribute('srcset'))) el.removeAttribute('srcset');
  else if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit') && TEST_RE.test(el.value)) {
    const n = rewrite(el.value);
    if (n !== el.value) el.value = n;
  }
}

function sweep(root) {
  if (!root) return;
  if (root.nodeType === 3) { fixText(root); return; }
  if (root.nodeType !== 1 && root.nodeType !== 9) return;
  if (root.nodeType === 1) fixEl(root);
  const doc = root.ownerDocument || root;
  const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
  for (const el of els) fixEl(el);
  const walker = doc.createTreeWalker(root, 4);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) fixText(t);
}

function featureCss(b) {
  const off = Array.isArray(b && b.off) ? b.off.filter((f) => /^[a-zA-Z]+$/.test(f)) : [];
  if (!off.length) return '';
  let out = `${off.map((f) => `[data-qm-feature~="${f}"]`).join(',')}{display:none !important;}\n`;
  const tiles = 4 - (off.includes('meetings') ? 1 : 0) - (off.includes('voice') ? 2 : 0);
  if (tiles < 4) out += `.home-stats{grid-template-columns:repeat(${tiles},1fr) !important;}\n`;
  if (off.includes('voice')) {
    out += '.home-columns{grid-template-columns:1fr !important;}\n';
    out += '#regionIdle #appIconWrap,#regionIdle #btnCommand,#hotkeyBadgeApp,#hotkeyBadgeCmd{display:none !important;}\n';
    out += '.surface.is-pill{width:var(--qm-ask-pill-w,132px) !important;}\n';
  }
  out += `${off.map((f) => `[data-qm-when-off~="${f}"]`).join(',')}{display:flex !important;}\n`;
  return out;
}

function css(b) {
  const logo = `url("${logoFor(b)}")`;
  const noUpdates = b.updates ? '' : '#qmUpdateBtn,#topbarUpdateWrap,\n';
  return `${featureCss(b)}
.qm-brand-lockup{display:inline-flex;align-items:center;gap:10px;height:32px;max-width:100%;}
.sidebar-wordmark.qm-brand-lockup{display:flex;}
.sidebar.collapsed .sidebar-wordmark.qm-brand-lockup{display:none;}
.qm-brand-lockup__mark{width:28px;height:28px;border-radius:7px;object-fit:contain;flex-shrink:0;}
.qm-brand-lockup__name{font-size:17px;font-weight:700;letter-spacing:-0.01em;color:var(--t1,#f0f2f8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.conv-msg-ai:not(.conv-artifact)::before{background-image:${logo} !important;}
.pill:not(.mtg-controls) .btn-ai,.pill:not(.mtg-controls) .btn-ai:hover{background:transparent;box-shadow:none;}
[data-acc-tab="subscription"],[data-acc-tab="billing"],#qmAccSubscription,#qmAccBilling,
[data-acct="connect"],[data-acct="share"],
#aiAppsSection,[data-plan-cta],.qm-plan-card,
[data-settings-tab="aimodel"],#qmPanelAimodel,.setting-row:has(#setPreferredModel),
[data-qm-billing],[data-upgrade],.qmac-limit .qmac-limit-foot button,.qmac-credits-out .qmac-limit-foot,
${noUpdates}.qm-security__row:has(#qmChangePassword),.qm-security__row:has(#qmEnable2FA),
.qm-docs__web,[data-url*="tryquickmind.com"],a[href*="tryquickmind.com"]{display:none !important;}
`;
}

const ASK_PILL_EDGES = 14;

function askPillWidth(buttonW) { return buttonW > 0 ? Math.ceil(buttonW) + ASK_PILL_EDGES : 0; }

function paintAsk() {
  const btn = document.getElementById('btnAsk');
  const root = document.documentElement;
  if (!btn || !root || !brand) return;
  const text = `Ask ${brand.name}`;
  const label = btn.querySelector('.ask-btn__label');
  if (label && label.textContent !== text) label.textContent = text;
  if (btn.getAttribute('aria-label') !== text) btn.setAttribute('aria-label', text);
  let w = 0;
  if (Array.isArray(brand.off) && brand.off.includes('voice') && document.body) {
    const probe = btn.cloneNode(true);
    probe.removeAttribute('id');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;display:inline-flex !important;';
    document.body.appendChild(probe);
    w = askPillWidth(probe.getBoundingClientRect().width);
    probe.remove();
  }
  const want = w > 0 ? `${w}px` : '';
  if (root.style.getPropertyValue('--qm-ask-pill-w') === want) return;
  if (want) root.style.setProperty('--qm-ask-pill-w', want);
  else root.style.removeProperty('--qm-ask-pill-w');
}

let styleEl = null;
function applyStyle() {
  const root = document.head || document.documentElement;
  if (!root) return false;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-qm-brand', 'style');
  }
  styleEl.textContent = css(brand);
  if (styleEl.parentNode !== root) root.appendChild(styleEl);
  document.documentElement.classList.add('qm-enterprise');
  return true;
}

function start() {
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') fixText(r.target);
      else if (r.type === 'attributes') fixEl(r.target);
      else {
        for (const n of r.addedNodes) sweep(n);
        if (!styleEl || !styleEl.isConnected) applyStyle();
      }
    }
    mo.takeRecords();
  });
  mo.observe(document, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: [...ATTRS, 'src', 'srcset', 'value'],
  });
  const settle = () => {
    applyStyle(); sweep(document); paintAsk();
    try { document.fonts && document.fonts.ready.then(paintAsk).catch(() => {}); } catch { }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', settle, { once: true });
  else settle();
}

if (brand && brand.enterprise && brand.name) start();

ipcRenderer.on('brand:changed', (_e, next) => {
  const was = brand;
  brand = next;
  for (const cb of listeners) { try { cb(next); } catch { } }
  if (!next || !next.enterprise || !next.name) return;
  if (!was || !was.enterprise) { start(); return; }
  applyStyle();
  for (const l of document.querySelectorAll('[data-qm-brand="lockup"]')) {
    const n = l.querySelector('.qm-brand-lockup__name');
    const m = l.querySelector('.qm-brand-lockup__mark');
    if (n) n.textContent = next.name;
    if (m && next.logoDataUrl) m.src = next.logoDataUrl;
    l.setAttribute('aria-label', next.name);
  }
  for (const img of document.querySelectorAll('img[data-qm-brand-logo]')) img.setAttribute('src', logoFor(next));
  paintAsk();
  if (was.name && was.name !== next.name) {
    const walker = document.createTreeWalker(document, 4);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!inSkipped(t) && t.nodeValue && t.nodeValue.includes(was.name)) t.nodeValue = t.nodeValue.split(was.name).join(next.name);
    }
  }
});
