/**
 * Help → Resources: each link opens real content, never "coming soon".
 */
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { keycaps, permState, docText, GUIDE_PAGES, renderLearn, wireGuideLinks } from '../help-resources.js';
import { DOCS, CHANGELOG } from '../help-content.js';

const src = (p) => readFileSync(resolve(__dirname, '../../../..', p), 'utf8');

describe('keycaps', () => {
  it('draws the stored accelerator as the keys on the keyboard', () => {
    expect(keycaps('Alt+Z', true)).toEqual(['⌥', 'Z']);
    expect(keycaps('Alt+Space', true)).toEqual(['⌥', 'Space']);
    expect(keycaps('Ctrl+Win', false)).toEqual(['Ctrl', 'Win']);
    expect(keycaps('CommandOrControl+Shift+k', false)).toEqual(['Ctrl', 'Shift', 'K']);
    expect(keycaps('', true)).toEqual([]);
  });
});

describe('system status', () => {
  it('reads a permission as allowed, not asked yet, or blocked', () => {
    expect(permState('granted')).toBe('ok');
    expect(permState(true)).toBe('ok');
    expect(permState('not-determined')).toBe('warn');
    expect(permState('denied')).toBe('bad');
    expect(permState(false)).toBe('bad');
  });
  it('asks the API itself, through a main-process handler', () => {
    expect(src('desktop/preload.js')).toMatch(/getServerHealth: \(\) => ipcRenderer\.invoke\("get-server-health"\)/);
    expect(src('desktop/ipc/settings.js')).toMatch(/ipcMain\.handle\("get-server-health"[\s\S]{0,300}\/health'/);
  });
});

describe('content', () => {
  it('every guide has a group, a colour, an icon, a summary and something to read', () => {
    expect(DOCS.length).toBeGreaterThanOrEqual(9);
    expect(DOCS[0].id).toBe('start');
    for (const d of DOCS) {
      expect(d.id && d.title && d.lede && d.group && d.tone && d.icon, d.id).toBeTruthy();
      expect((d.intro ? 1 : 0) + (d.steps || []).length + (d.good || []).length, d.id).toBeGreaterThan(1);
      for (const a of d.actions || []) expect(a.go || /^https:\/\/tryquickmind\.com\//.test(a.url), d.id).toBeTruthy();
    }
    expect(new Set(DOCS.map((d) => d.id)).size).toBe(DOCS.length);
  });
  it('search looks through every word of a guide', () => {
    const g = DOCS.find((d) => d.id === 'google');
    expect(docText(g)).toContain('drive');
    expect(docText(g)).toContain('send-only');
  });
  it('release notes are dated, newest first, and none is empty', () => {
    const t = CHANGELOG.map((r) => Date.parse(r.date));
    expect(t.every(Number.isFinite)).toBe(true);
    expect([...t].sort((a, b) => b - a)).toEqual(t);
    for (const r of CHANGELOG) expect(r.items.length, r.title).toBeGreaterThan(0);
  });
  it('the Help page wires the links to the sheets; nothing says coming soon', () => {
    const h = src('desktop/src/overlay/help.js');
    expect(h).toMatch(/wireResources\(\);/);
    expect(h).not.toMatch(/coming soon/i);
    expect(h).not.toMatch(/Ctrl \+ V by default/);
    expect(h).not.toMatch(/Offline support with local models is planned/);
  });
});

describe('the guides are where people look', () => {
  // They were one link in the Resources panel, under "Share feedback":
  // Help → Resources → Documentation. Now they lead the Help page, and each
  // feature page links its own guide.
  const html = src('desktop/overlay.html');

  it('the Help page opens on one search and a card per guide, above the FAQ', () => {
    expect(html).toMatch(/id="qmHelpSearch"/);
    expect(html).toMatch(/id="qmLearnGrid"/);
    expect(html.indexOf('id="qmLearn"')).toBeLessThan(html.indexOf('id="qmFaqList"'));
    document.body.innerHTML = '<section id="qmLearn"><div id="qmLearnGrid"></div><p id="qmLearnEmpty" hidden></p></section>' +
      '<input id="qmHelpSearch"><div id="qmFaqList"><div class="qm-faq-item">Why isn\'t my microphone detected?</div></div>';
    renderLearn();
    const cards = [...document.querySelectorAll('#qmLearnGrid [data-doc]')];
    expect(cards.map((c) => c.dataset.doc)).toEqual(DOCS.map((d) => d.id));
    // One search covers both: a word only an answer has hides the guides and opens the answer.
    const input = document.getElementById('qmHelpSearch');
    input.value = 'microphone'; input.dispatchEvent(new Event('input'));
    expect(document.getElementById('qmLearn').hidden).toBe(true);
    expect(document.querySelector('.qm-faq-item').classList.contains('is-open')).toBe(true);
    input.value = 'meeting'; input.dispatchEvent(new Event('input'));
    expect(document.getElementById('qmLearn').hidden).toBe(false);
    expect(document.querySelector('[data-doc="meetings"]').hidden).toBe(false);
    input.value = 'zzqx'; input.dispatchEvent(new Event('input'));
    expect(document.getElementById('qmLearnEmpty').hidden).toBe(false);
  });

  it('every feature page it names exists, with the title it sits beside, and a real guide', () => {
    for (const g of GUIDE_PAGES) {
      expect(html, g.view).toMatch(new RegExp(`id="${g.view}"`));
      expect(DOCS.some((d) => d.id === g.doc), g.doc).toBe(true);
    }
    // A page whose title is drawn by its own module re-runs the wiring itself.
    expect(src('desktop/src/overlay/style.js')).toMatch(/sr-title[\s\S]*wireGuideLinks\(container/);
    document.body.innerHTML = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
    wireGuideLinks();
    wireGuideLinks();   // idempotent
    for (const g of GUIDE_PAGES.filter((x) => !x.drawn)) {
      const links = document.querySelectorAll(`#${g.view} ${g.sel} .qm-guide-link`);
      expect(links.length, g.view).toBe(1);
      expect(links[0].dataset.guide).toBe(g.doc);
    }
  });

  it('no "?" beside the Dictionary title (taken off by request); its banner still links the guide', async () => {
    expect(GUIDE_PAGES.some((g) => g.view === 'dictionaryView')).toBe(false);
    const { GUIDE_BANNERS } = await import('../help-resources.js');
    expect(GUIDE_BANNERS).toContainEqual({ view: 'dictionaryView', banner: '#dvBanner', chips: '.qm-banner__chips', doc: 'dictionary' });
    document.body.innerHTML = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
    wireGuideLinks();
    expect(document.querySelectorAll('#dictionaryView .dv-title .qm-guide-link')).toHaveLength(0);
  });

  it('the Help module draws both', () => {
    const help = src('desktop/src/overlay/help.js');
    expect(help).toMatch(/renderLearn\(\);/);
    expect(help).toMatch(/wireGuideLinks\(\);/);
  });
});

describe('guide entry option D: steps in the banner, a quiet "?" after', () => {
  it('each banner page gets its three short steps and a guide link, once', async () => {
    const { GUIDE_BANNERS, wireGuideBanners, guideBannerHtml } = await import('../help-resources.js');
    const html = src('desktop/overlay.html');
    document.body.innerHTML = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
    wireGuideBanners(); wireGuideBanners();
    for (const g of GUIDE_BANNERS) {
      const banner = document.querySelector(`#${g.view} ${g.banner}`);
      expect(banner, g.view).toBeTruthy();
      expect(banner.querySelectorAll('.qm-banner-steps').length, g.view).toBe(1);
      expect(banner.querySelectorAll('.qm-banner-steps li').length).toBe(3);
      expect(banner.querySelectorAll('.qm-banner-guide').length).toBe(1);
      expect(banner.querySelector('.qm-banner-guide').dataset.guide).toBe(g.doc);
    }
    expect(guideBannerHtml('rules')).toMatch(/qm-banner-steps/);
    expect(src('desktop/src/overlay/style.js')).toMatch(/guideBannerHtml\('rules'\)/);
  });

  it('the "?" stays beside the title on every page, banner or not, and is a quiet icon, not a pill', () => {
    const css = src('desktop/css/overlay/10-help.css');
    expect(css).not.toMatch(/:has\([^)]*banner[^)]*\)[^{]*\.qm-guide-link \{ display: none/);
    expect(src('desktop/src/overlay/help-resources.js')).not.toMatch(/<span>How it works<\/span>/);
  });

  // Memory's "?" sits in .atlas-hero, which floats over the map with
  // pointer-events: none so drags reach the canvas — the "?" inherited it and
  // could not be clicked. The button takes clicks back itself, wherever it sits.
  it('the "?" is clickable even inside a layer that passes clicks through', () => {
    const css = src('desktop/css/overlay/10-help.css');
    const rule = css.slice(css.indexOf('.qm-guide-link {'), css.indexOf('}', css.indexOf('.qm-guide-link {')));
    expect(rule).toMatch(/pointer-events: auto/);
    const memory = GUIDE_PAGES.find((g) => g.view === 'memoryView');
    expect(memory.sel).toBe('.atlas-hero__eyebrow');
    expect(src('desktop/css/overlay/28-atlas.css')).toMatch(/\.atlas-hero \{[^}]*pointer-events: none/);
  });

  it('every guide that names a demo has one, and each rests on its last frame', async () => {
    const css = src('desktop/css/overlay/10-help.css');
    for (const d of DOCS.filter((x) => x.demo)) expect(src('desktop/src/overlay/help-resources.js'), d.id).toMatch(new RegExp(`\\n  ${d.demo}: \\{`));
    // Animations only run when motion is allowed; resting styles are the result.
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.qdx-wrong \{ animation/);
    expect(css).toMatch(/\.qdx-right \{ opacity: 1;/);
  });

  it('snippets and rules carry examples, and the guides say how a fix is learned', () => {
    const by = (id) => DOCS.find((d) => d.id === id);
    expect(by('snippets').examples.length).toBeGreaterThanOrEqual(3);
    expect(by('rules').examples.length).toBeGreaterThanOrEqual(3);
    const dict = JSON.stringify(by('dictionary'));
    expect(dict).toMatch(/press Enter to send/);
    expect(dict).toMatch(/add Priya to my dictionary/);
    expect(dict).toMatch(/Add new/);
  });
});
