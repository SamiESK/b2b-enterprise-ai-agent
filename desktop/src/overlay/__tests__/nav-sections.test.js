// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The sidebar's sections (2026-11-08): "the workspace and personalize and the
// admin section should be … you can drag them around … to put them up or
// down, and you can … collapse them … And for admin users, make the admin
// section be at the top." Also: "the left arrow button to … minimize the
// tabs on the left is … gray. It needs to be white just like all the other
// tabs." This runs the real module on the real sidebar markup; the drag runs
// with a stand-in for layout (jsdom has none). scripts/nav-sections-probe.js
// runs it all on the real page with the real mouse.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const HTML = read('overlay.html');
const CSS = read('css/overlay/03-sidebar.css');
const NAV = HTML.slice(HTML.indexOf('<aside class="sidebar">'), HTML.indexOf('</aside>') + '</aside>'.length);

let mod;
const box = () => document.getElementById('navSections');
const order = () => [...box().children].map((s) => s.dataset.section);
const shownOrder = () => [...box().children].filter((s) => !s.querySelector('.nav-section-label').hidden).map((s) => s.dataset.section);
const section = (id) => document.querySelector(`.nav-section[data-section="${id}"]`);
const label = (id) => section(id).querySelector('.nav-section-label');
const saved = (k) => JSON.parse(localStorage.getItem(k) || 'null');
const setAdmin = (on) => { for (const el of section('admin').querySelectorAll('[id^="navAdmin"]')) el.hidden = !on; };

function fresh({ order: o, folded } = {}) {
  localStorage.clear();
  if (o) localStorage.setItem('qm-nav-order', JSON.stringify(o));
  if (folded) localStorage.setItem('qm-nav-folded', JSON.stringify(folded));
  document.body.innerHTML = NAV;
  return mod.initNavSections();
}

/* ── Layout, as the page would have it: each section a fixed height, the box at y=100 ── */
const HEIGHT = { admin: 210, workspace: 180, personalize: 180 };
const shown = (s) => !s.querySelector(':scope > .nav-section-label').hidden;
const shiftOf = (el) => { const m = /translateY\((-?[\d.]+)px\)/.exec(el.style.transform || ''); return m ? Number(m[1]) : 0; };
function layout(el) {
  if (!el.classList?.contains('nav-section')) return null;
  let top = 0;
  for (const x of el.parentElement.children) {
    if (x === el) break;
    if (shown(x)) top += HEIGHT[x.dataset.section] + 1;
  }
  return { top, height: shown(el) ? HEIGHT[el.dataset.section] : 0 };
}
beforeAll(() => {
  const P = window.HTMLElement.prototype;
  const rect = P.getBoundingClientRect;
  Object.defineProperty(P, 'offsetTop', { configurable: true, get() { const l = layout(this); return l ? l.top : 0; } });
  Object.defineProperty(P, 'offsetHeight', { configurable: true, get() { const l = layout(this); return l ? l.height : 0; } });
  P.getBoundingClientRect = function () {
    if (this.id === 'navSections') return { top: 100, bottom: 700, left: 0, right: 200, width: 200, height: 600 };
    const l = layout(this);
    if (l) { const top = 100 + l.top + shiftOf(this); return { top, bottom: top + l.height, left: 0, right: 200, width: 200, height: l.height }; }
    if (this.classList?.contains('nav-section-label')) { const r = this.parentElement.getBoundingClientRect(); return { ...r, bottom: r.top + 30, height: 30 }; }
    return rect.call(this);
  };
});

beforeAll(async () => {
  document.body.innerHTML = NAV;
  mod = await import('../nav-sections.js');
});
beforeEach(() => localStorage.clear());

const ev = (type, init) => new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
/** Press a section's name at its top, move to `y` in steps, and leave the button down. */
function press(id) {
  const top = section(id).getBoundingClientRect().top + 10;
  label(id).dispatchEvent(ev('pointerdown', { clientX: 40, clientY: top }));
  return {
    to(y, steps = 8) {
      const from = this.y ?? top;
      for (let i = 1; i <= steps; i++) window.dispatchEvent(ev('pointermove', { clientX: 40, clientY: from + ((y - from) * i) / steps }));
      this.y = y;
      return this;
    },
    up() { window.dispatchEvent(ev('pointerup', { clientX: 40, clientY: this.y ?? top })); label(id).click(); },
  };
}

describe('the order', () => {
  it('nothing saved: the markup\'s, ADMIN first', () => {
    expect(mod.SECTIONS).toEqual(['admin', 'workspace', 'personalize']);
    expect(mod.arrange(null)).toEqual(['admin', 'workspace', 'personalize']);
    expect(mod.arrange('junk')).toEqual(['admin', 'workspace', 'personalize']);
  });

  it('a saved order is kept, unknown and repeated names dropped', () => {
    expect(mod.arrange(['personalize', 'admin', 'workspace'])).toEqual(['personalize', 'admin', 'workspace']);
    expect(mod.arrange(['workspace', 'admin', 'personalize', 'meetings', 'workspace'])).toEqual(['workspace', 'admin', 'personalize']);
  });

  it('an order saved before the person was an admin puts ADMIN on top of it', () => {
    expect(mod.arrange(['personalize', 'workspace'])).toEqual(['admin', 'personalize', 'workspace']);
  });

  it('a section missing from it goes after the rest', () => {
    expect(mod.arrange(['personalize', 'admin'])).toEqual(['personalize', 'admin', 'workspace']);
  });

  it('moving by one, never past either end', () => {
    expect(mod.moveBy(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b']);
    expect(mod.moveBy(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(mod.moveBy(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c']);
    expect(mod.moveBy(['a', 'b'], 'x', 1)).toEqual(['a', 'b']);
  });

  it('the folds saved, known sections only', () => {
    expect(mod.foldedFrom(['personalize', 'nope'])).toEqual(['personalize']);
    expect(mod.foldedFrom({})).toEqual([]);
  });
});

describe('the markup', () => {
  it('three sections in one box, ADMIN first, each its name and its pages', () => {
    document.body.innerHTML = NAV;
    expect(order()).toEqual(['admin', 'workspace', 'personalize']);
    expect([...document.querySelectorAll('.nav-section')].map((s) => s.firstElementChild.className)).toEqual(Array(3).fill('nav-section-label'));
    expect(HTML).toContain('<div class="nav-section-label" id="navAdminLabel" hidden>ADMIN</div>');
    expect(HTML).toContain('<div class="nav-section-label">WORKSPACE</div>');
    expect(HTML).toContain('<div class="nav-section-label">PERSONALIZE</div>');
    // The admin pages are still siblings after their name (organization.js, admin-activity-probe.js).
    expect(document.querySelectorAll('#navAdminLabel ~ .nav-btn[id^="navAdmin"]').length).toBe(5);
  });

  it('Memory moves and folds with Personalize; nothing visible is left outside a section', () => {
    expect(section('personalize').querySelector('.nav-btn[data-view="memoryView"]')).toBeTruthy();
    document.body.innerHTML = NAV;
    const loose = [...document.querySelectorAll('.nav > .nav-btn')].filter((b) => b.style.display !== 'none' && !b.hidden).map((b) => b.dataset.view);
    expect(loose).toEqual(['homeView', 'insightsView']);
  });

  it('the overlay loads the module', () => {
    expect(read('src/overlay/main.js')).toMatch(/import '\.\/nav-counts\.js';\n.*\nimport '\.\/nav-sections\.js';/);
  });
});

describe('fold', () => {
  it('a click on a name folds its section, says so and remembers it; a second unfolds it', () => {
    fresh();
    const w = label('workspace');
    expect([w.getAttribute('role'), w.tabIndex, w.getAttribute('aria-expanded')]).toEqual(['button', 0, 'true']);
    w.click();
    expect(section('workspace').classList.contains('is-folded')).toBe(true);
    expect(w.getAttribute('aria-expanded')).toBe('false');
    expect(saved('qm-nav-folded')).toEqual(['workspace']);
    w.click();
    expect(section('workspace').classList.contains('is-folded')).toBe(false);
    expect(saved('qm-nav-folded')).toEqual([]);
  });

  it('Enter and Space fold from the keyboard', () => {
    fresh();
    label('personalize').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(section('personalize').classList.contains('is-folded')).toBe(true);
    label('personalize').dispatchEvent(new window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(section('personalize').classList.contains('is-folded')).toBe(false);
  });

  it('the folds saved come back', () => {
    fresh({ folded: ['personalize'] });
    expect(section('personalize').classList.contains('is-folded')).toBe(true);
    expect(label('personalize').getAttribute('aria-expanded')).toBe('false');
    expect(section('workspace').classList.contains('is-folded')).toBe(false);
  });
});

describe('move', () => {
  it('the saved order is put back at start', () => {
    fresh({ order: ['personalize', 'workspace'] });
    expect(order()).toEqual(['admin', 'personalize', 'workspace']);
  });

  it('Alt+↓ / Alt+↑ move among the sections on screen, and only those are saved', () => {
    fresh();
    label('workspace').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
    expect(shownOrder()).toEqual(['personalize', 'workspace']);
    expect(saved('qm-nav-order')).toEqual(['personalize', 'workspace']);   // no hidden ADMIN in it
    expect(section('workspace').classList.contains('is-folded')).toBe(false);
  });

  it('an admin can move ADMIN, and that order is theirs', () => {
    fresh();
    setAdmin(true);
    label('workspace').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }));
    expect(order()).toEqual(['workspace', 'admin', 'personalize']);
    expect(saved('qm-nav-order')).toEqual(['workspace', 'admin', 'personalize']);
  });

  it('a drag on a name moves its section past the others, and the release folds nothing', () => {
    fresh();
    setAdmin(true);
    // Personalize (at 100 + 392) up past Workspace (100 + 211) and ADMIN (100).
    press('personalize').to(110).up();
    expect(order()).toEqual(['personalize', 'admin', 'workspace']);
    expect(saved('qm-nav-order')).toEqual(['personalize', 'admin', 'workspace']);
    expect(document.querySelectorAll('.nav-section.is-folded').length).toBe(0);
  });

  it('a section moves only once its middle passes the other\'s', () => {
    fresh();
    const p = press('workspace');
    // Workspace (180 tall, at 100) down: Personalize's middle is at 100 + 181 + 90.
    p.to(100 + 10 + 150);   // its middle at 340: not yet
    expect(order()).toEqual(['admin', 'workspace', 'personalize']);
    p.to(100 + 10 + 200);   // its middle at 390, past 371
    expect(order()).toEqual(['admin', 'personalize', 'workspace']);
    p.up();
  });

  it('a press that moves less than 4px is a click', () => {
    fresh();
    label('workspace').dispatchEvent(ev('pointerdown', { clientX: 40, clientY: 110 }));
    window.dispatchEvent(ev('pointermove', { clientX: 41, clientY: 112 }));
    window.dispatchEvent(ev('pointerup', { clientX: 41, clientY: 112 }));
    label('workspace').click();
    expect(section('workspace').classList.contains('is-folded')).toBe(true);
    expect(saved('qm-nav-order')).toBe(null);
  });

  it('Escape mid-drag puts it back; the release that follows folds nothing and saves nothing', () => {
    fresh();
    const p = press('personalize').to(100);
    expect(shownOrder()).toEqual(['personalize', 'workspace']);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(shownOrder()).toEqual(['workspace', 'personalize']);
    p.to(130);   // the pointer still moving: nothing follows it now
    expect(shownOrder()).toEqual(['workspace', 'personalize']);
    p.up();
    expect(section('personalize').classList.contains('is-folded')).toBe(false);
    expect(saved('qm-nav-order')).toBe(null);
  });

  it('the window losing focus mid-drag puts it back', () => {
    fresh();
    press('personalize').to(100);
    expect(shownOrder()).toEqual(['personalize', 'workspace']);
    window.dispatchEvent(new window.Event('blur'));
    expect(shownOrder()).toEqual(['workspace', 'personalize']);
    expect(document.documentElement.classList.contains('qm-nav-sorting')).toBe(false);
  });

  it('nothing moves on the collapsed rail', () => {
    fresh();
    document.querySelector('.sidebar').classList.add('collapsed');
    press('personalize').to(100).up();
    expect(shownOrder()).toEqual(['workspace', 'personalize']);
    expect(saved('qm-nav-order')).toBe(null);
  });
});

describe('the look', () => {
  it('the collapse arrow is the pages\' white, not --t3\'s gray', () => {
    const at = CSS.indexOf('\n.sidebar-collapse-btn{');   // the button's own rule, not the rail's turn of it
    const btn = CSS.slice(at, CSS.indexOf('}', at));
    expect(btn).toContain('color:rgba(255,255,255,0.82)');
    expect(btn).not.toContain('var(--t3)');
    expect(CSS).toContain('.sidebar-collapse-btn:hover{background:var(--bg-hovr);color:#fff;}');
    expect(CSS).toMatch(/\.nav-btn\{[^}]*color:rgba\(255,255,255,0\.82\)/);
  });

  it('folded keeps the open page and a meeting being recorded or written, and only off the rail', () => {
    expect(CSS).toContain('.sidebar:not(.collapsed) .nav-section.is-folded > .nav-btn:not(.active):not(.nav-btn--live):not(.nav-btn--processing){display:none;}');
  });

  it('ADMIN\'s section goes with its hidden name', () => {
    expect(CSS).toContain('.nav-section:has(> .nav-section-label[hidden]){display:none;}');
  });

  it('the name keeps its place: 18px above it, 12 of them outside so the gap is not a handle', () => {
    expect(CSS).toMatch(/\.nav-section-label\{[^}]*color:rgba\(255,255,255,0\.5\);padding:6px 10px;/);
    expect(CSS).toMatch(/\.nav-section\{[^}]*margin-top:12px;/);
    expect(CSS).toContain('.sidebar.collapsed .nav-section{margin-top:0;}');
  });
});
