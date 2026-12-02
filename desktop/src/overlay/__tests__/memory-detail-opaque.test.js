import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const css = readFileSync(path.join(D, 'css/overlay/28-atlas.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (sel) => {
  const i = css.indexOf(`\n${sel} {`);
  return i < 0 ? '' : css.slice(i, css.indexOf('}', i));
};

describe('in-page memory surfaces are never veils', () => {
  it('the hover tooltip is a solid box', () => {
    const r = rule('.atlas-tip');
    expect(r, '.atlas-tip rule missing').not.toBe('');
    expect(r).toMatch(/background:\s*#181a20;/);
    expect(r).not.toMatch(/backdrop-filter/);
    expect(r).not.toMatch(/rgba\(\d+,\s*\d+,\s*\d+,\s*0\.\d+\)\s*\d+%/);
  });

  it('the detail panel is a pane of the window: clear, with the list and the map cut away beneath it', () => {
    const r = rule('.atlas-detail');
    expect(r).toMatch(/background:\s*transparent;/);
    expect(r).not.toMatch(/backdrop-filter/);
    expect(readFileSync(path.join(D, 'src/overlay/main.js'), 'utf8'))
      .toContain("startGlassHoles({ hosts: '#atlasIndex, #atlasCanvasWrap', panels: '.atlas-read, .atlas-detail', scrims: '' });");
  });

  it('the view bar is not a box over the map at all: a hairline row above the stage, Map / List as tabs', () => {
    const r = rule('.atlas-bar');
    expect(r).toMatch(/flex: none;/);
    expect(r).toMatch(/border-bottom: 1px solid/);
    expect(r).not.toMatch(/background|backdrop-filter|box-shadow|position: absolute/);
    expect(rule('.atlas-tab.is-active::after')).toMatch(/background: #e9c27e;/);
    const html = readFileSync(path.join(D, 'overlay.html'), 'utf8');
    const root = html.slice(html.indexOf('id="atlasRoot"'), html.indexOf('id="atlasStage"'));
    expect(root).toMatch(/class="atlas-bar" id="atlasDock"/);
    expect(root).toMatch(/data-atlas-view="field" role="tab">Map</);
    expect(root).toMatch(/data-atlas-view="index" role="tab">List</);
    expect(root).toMatch(/id="atlasSearchInput"/);
    const page = cutBetween(html, 'id="atlasRoot"', '<div id="memoryPanelMap"');
    expect(page).not.toMatch(/3D Map|atlas-seg/);
  });

  it('the native Windows detail window keeps its own acrylic styling', () => {
    const html = readFileSync(path.join(D, 'memory-detail.html'), 'utf8');
    expect(html).toMatch(/\.atlas-detail#panel \{[\s\S]*rgba\(22,23,30,0\.55\)/);
  });
});

describe('the detail panel offers only what works', () => {
  it('no Pin, in either panel or anything that relayed it', () => {
    const read = (p) => readFileSync(path.join(D, p), 'utf8');
    for (const p of ['overlay.html', 'src/overlay/memory.js', 'memory-detail.html', 'preload.js',
      'preload-memory-detail.js', 'ipc/memoryDetail.js', 'css/overlay/28-atlas.css']) {
      expect(read(p), p).not.toMatch(/atlas-btn-pin|atlasDetailPin|mdetail:pin|memory-detail:pin|onMemoryDetailPin/);
    }
    expect(read('src/overlay/memory.js')).toMatch(/<span class="atlas-spacer"><\/span>\s*<button class="atlas-forget" id="atlasDetailForgetBtn">/);
  });
});
