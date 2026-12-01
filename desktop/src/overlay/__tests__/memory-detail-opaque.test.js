import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const css = readFileSync(path.join(D, 'css/overlay/28-atlas.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (sel) => {
  const i = css.indexOf(`\n${sel} {`);
  return i < 0 ? '' : css.slice(i, css.indexOf('}', i));
};

/**
 * The in-page memory detail panel (macOS shows it; Windows floats a native
 * acrylic window instead) was a 78% tint under a backdrop-filter that frosts
 * nothing — the memory list read straight through it. The dock had already
 * been made a solid box for the same measured reason. These pin the panel
 * and the hover tooltip to that decision.
 */
describe('in-page memory surfaces are never veils', () => {
  it('the hover tooltip is a solid box', () => {
    const r = rule('.atlas-tip');
    expect(r, '.atlas-tip rule missing').not.toBe('');
    expect(r).toMatch(/background:\s*#181a20;/);
    expect(r).not.toMatch(/backdrop-filter/);
    expect(r).not.toMatch(/rgba\(\d+,\s*\d+,\s*\d+,\s*0\.\d+\)\s*\d+%/); // no translucent gradient
  });

  it('the detail panel is a pane of the window: clear, with the list and the map cut away beneath it', () => {
    // Clear over the list was the veil; clear over a CUT list is the window's
    // own glass and tint (src/shared/glass-holes.js, glass-panels.test.js).
    const r = rule('.atlas-detail');
    expect(r).toMatch(/background:\s*transparent;/);
    expect(r).not.toMatch(/backdrop-filter/);
    expect(readFileSync(path.join(D, 'src/overlay/main.js'), 'utf8'))
      .toContain("startGlassHoles({ hosts: '#atlasIndex, #atlasCanvasWrap', panels: '.atlas-read, .atlas-detail', scrims: '' });");
  });

  it('the view bar is not a box over the map at all: a hairline row above the stage, Map / List as tabs', () => {
    // "I fucking hate how it looks" — the bottom-centre dock with blue
    // "3D Map" / "List" buttons became option C: editorial tabs at the top.
    const r = rule('.atlas-bar');
    expect(r).toMatch(/flex: none;/);
    expect(r).toMatch(/border-bottom: 1px solid/);
    expect(r).not.toMatch(/background|backdrop-filter|box-shadow|position: absolute/);
    expect(rule('.atlas-tab.is-active::after')).toMatch(/background: #e9c27e;/);
    const html = readFileSync(path.join(D, 'overlay.html'), 'utf8');
    const root = html.slice(html.indexOf('id="atlasRoot"'), html.indexOf('id="atlasStage"'));
    expect(root).toMatch(/class="atlas-bar" id="atlasDock"/);   // in the root, BEFORE the stage
    expect(root).toMatch(/data-atlas-view="field" role="tab">Map</);
    expect(root).toMatch(/data-atlas-view="index" role="tab">List</);
    expect(root).toMatch(/id="atlasSearchInput"/);
    // …and nothing of the old dock is left anywhere in the Memory page.
    const page = html.slice(html.indexOf('id="atlasRoot"'), html.indexOf('<!-- Legacy panels kept for compat -->'));
    expect(page).not.toMatch(/3D Map|atlas-seg/);
  });

  it('the native Windows detail window keeps its own acrylic styling', () => {
    // That one IS glass — a real WCA acrylic window — and stays translucent.
    const html = readFileSync(path.join(D, 'memory-detail.html'), 'utf8');
    expect(html).toMatch(/\.atlas-detail#panel \{[\s\S]*rgba\(22,23,30,0\.55\)/);
  });
});

describe('the detail panel offers only what works', () => {
  // A "Pin" button sat beside Forget and did nothing — its handler was an
  // empty comment. Taken off by request, with every relay that carried it.
  it('no Pin, in either panel or anything that relayed it', () => {
    const read = (p) => readFileSync(path.join(D, p), 'utf8');
    for (const p of ['overlay.html', 'src/overlay/memory.js', 'memory-detail.html', 'preload.js',
      'preload-memory-detail.js', 'ipc/memoryDetail.js', 'css/overlay/28-atlas.css']) {
      expect(read(p), p).not.toMatch(/atlas-btn-pin|atlasDetailPin|mdetail:pin|memory-detail:pin|onMemoryDetailPin/);
    }
    // Forget stays, on the right.
    expect(read('src/overlay/memory.js')).toMatch(/<span class="atlas-spacer"><\/span>\s*<button class="atlas-forget" id="atlasDetailForgetBtn">/);
  });
});
