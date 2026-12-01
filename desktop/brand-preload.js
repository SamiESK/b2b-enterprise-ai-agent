'use strict';

/* global window, document, MutationObserver */

/**
 * brand-preload.js — every window of a company's app shows the company's name
 * and logo (ADR 0037). Registered for the whole session by main.js, only in a
 * company's app, so it runs before each window's own preload and its page.
 *
 * It asks main for the brand once, synchronously (lib/brand.js), then watches
 * the page as it is built and as it changes:
 *   - text and labels that say QuickMind say the company's name; QuickDot is
 *     MagicDot (never inside a text field or an editable note: those are the
 *     person's own words);
 *   - QuickMind's logo images become the company's logo, and the sidebar's
 *     wordmark becomes the logo beside the name; the pill's command button is
 *     the company's logo alone, with no blue button behind it (2026-11-07;
 *     its meeting Stop look is untouched);
 *   - billing, plans, credits, the connector for other AI apps (its section of
 *     Settings › Connect and its account-menu row; the rest of Connect, the
 *     person's own connected apps and the organization's data sources, stays:
 *     an enterprise tester, 2026-11-05, "I can't find the connections") and the
 *     "share your year" card are hidden: a company's people are never billed; so are
 *     the AI Model page and the strip's model picker — the app is the
 *     company's AI, names no model and offers no key plan (a GOFSCO admin,
 *     2026-11-02: "nothing related to other models should show"); and so
 *     are links to QuickMind's website (Help's "More on the web" and guides),
 *     and the account page's password and two-step rows (a company's people
 *     sign in with an emailed code). The account menu is a company's own
 *     (src/overlay/account-menu.js companyView), not QuickMind's with holes;
 *   - meetings and MagicDot are not in a company's app at all (2026-11-08,
 *     lib/companyFeatures.js): every element marked data-qm-feature with one
 *     of the brand's `off` goes (featureCss).
 *
 * The observer starts before the page's first element is parsed, so nothing
 * is drawn with QuickMind's name first. Sandboxed: only `electron` may be
 * required, so the whole of it is in this file. It shares the page's DOM, not
 * its JavaScript; pages that want the brand read window.qmBrand.
 */

const { ipcRenderer, contextBridge } = require('electron');

let brand = null;
try { brand = ipcRenderer.sendSync('brand:get'); } catch { brand = null; }

const listeners = [];
const api = {
  get: () => brand,
  onChange: (cb) => { if (typeof cb === 'function') listeners.push(cb); },
};
try { contextBridge.exposeInMainWorld('qmBrand', api); } catch { try { window.qmBrand = api; } catch { /* no window */ } }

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

/** A company with no logo yet shows its initial, never QuickMind's mark. */
function monogram(name) {
  const ch = (String(name || '').trim()[0] || '•').toUpperCase().replace(/[<>&"']/g, '');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    `<text x="32" y="45" text-anchor="middle" font-family="Segoe UI, DM Sans, Helvetica, sans-serif" font-size="38" font-weight="700" fill="#ffffff">${ch}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
function logoFor(b) { return (b && b.logoDataUrl) || monogram(b && b.name); }

/**
 * QuickMind's logo named by ANY candidate of a srcset ("a.png 1x, b.png 2x").
 * The browser picks one candidate by the screen's scale, and Chromium takes the
 * 2x copy at ANY scale above 100% (measured: 117%, 125%, 150%), Windows' Text
 * size included — so swapping `src` alone still drew QuickMind's logo on every
 * scaled screen: the pill's command button in a tester's GOFSCO app
 * (2026-11-02, Text size ~117%), whose markup lists 1-icon.png as its 2x.
 */
function setHasLogo(v) {
  return String(v || '').split(',').some((c) => LOGO_RE.test(c.trim().split(/\s+/)[0] || ''));
}

function fixImg(img) {
  const src = img.getAttribute('src') || '';
  if (WORDMARK_RE.test(src)) { lockup(img); return; }
  const set = img.getAttribute('srcset');
  if (!LOGO_RE.test(src) && !setHasLogo(set)) return;
  // One picture at every scale: a srcset here can only name QuickMind's files.
  if (set !== null) img.removeAttribute('srcset');
  img.setAttribute('data-qm-brand-logo', '1');
  img.setAttribute('src', logoFor(brand));
}

// ONLY A CHANGE IS WRITTEN. Writing an attribute, even the value it already
// has, is a mutation, and this file's own observer hears it. TEST_RE finds
// values rewrite() leaves as they are ("tryquickmind.com": lowercase, inside
// a word), and writing those back put the observer in a loop that never let
// the page go: the + menu froze in a company's app on a tab row titled
// "QuickMind Admin — tryquickmind.com" (2026-11-07, brand-preload-settles.test.js).
function fixEl(el) {
  if (el.nodeType !== 1) return;
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (!v || !TEST_RE.test(v)) continue;
    const n = rewrite(v);
    if (n !== v) el.setAttribute(a, n);
  }
  if (el.tagName === 'IMG') fixImg(el);
  // A <picture>'s <source> would win over its <img>: without a srcset it is
  // skipped, and the <img> (swapped above) is what shows.
  else if (el.tagName === 'SOURCE' && setHasLogo(el.getAttribute('srcset'))) el.removeAttribute('srcset');
  else if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit') && TEST_RE.test(el.value)) {
    // A button's value IS its attribute: setting it is a mutation too.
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
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) fixText(t);
}

/**
 * What the app leaves out (the brand's `off`, lib/companyFeatures.js: meetings
 * and MagicDot, 2026-11-08). Every way into one is marked in the pages with
 * data-qm-feature="<name>" (a space-separated list where it serves two), and
 * goes. One rule per feature, so a new entry point only needs the mark.
 */
function featureCss(b) {
  const off = Array.isArray(b && b.off) ? b.off.filter((f) => /^[a-zA-Z]+$/.test(f)) : [];
  if (!off.length) return '';
  let out = `${off.map((f) => `[data-qm-feature~="${f}"]`).join(',')}{display:none !important;}\n`;
  // Home's numbers are a row of four; without the meetings card, three.
  if (off.includes('meetings')) out += '.home-stats{grid-template-columns:repeat(3,1fr) !important;}\n';
  return out;
}

function css(b) {
  const logo = `url("${logoFor(b)}")`;
  // The update controls only when the app updates from its own feed (main.js,
  // lib/companyFeed.js); a build without one has nothing for them to do.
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
    // What was queued while this ran came from this run's own writes (the
    // page cannot run in between), and they are already the company's: never
    // feed on them. A second guard against the loop fixEl's comment tells.
    mo.takeRecords();
  });
  mo.observe(document, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: [...ATTRS, 'src', 'srcset', 'value'],
  });
  const settle = () => { applyStyle(); sweep(document); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', settle, { once: true });
  else settle();
}

if (brand && brand.enterprise && brand.name) start();

ipcRenderer.on('brand:changed', (_e, next) => {
  const was = brand;
  brand = next;
  for (const cb of listeners) { try { cb(next); } catch { /* a page's own handler */ } }
  if (!next || !next.enterprise || !next.name) return;
  if (!was || !was.enterprise) { start(); return; }
  applyStyle();
  // A new name or logo: put the lockups back to the image the page had, then sweep.
  for (const l of document.querySelectorAll('[data-qm-brand="lockup"]')) {
    const n = l.querySelector('.qm-brand-lockup__name');
    const m = l.querySelector('.qm-brand-lockup__mark');
    if (n) n.textContent = next.name;
    if (m && next.logoDataUrl) m.src = next.logoDataUrl;
    l.setAttribute('aria-label', next.name);
  }
  // Every picture swapped for the brand takes the new logo (or initial).
  for (const img of document.querySelectorAll('img[data-qm-brand-logo]')) img.setAttribute('src', logoFor(next));
  if (was.name && was.name !== next.name) {
    const walker = document.createTreeWalker(document, 4);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!inSkipped(t) && t.nodeValue && t.nodeValue.includes(was.name)) t.nodeValue = t.nodeValue.split(was.name).join(next.name);
    }
  }
});
