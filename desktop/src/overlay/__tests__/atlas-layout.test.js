import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const js = readFileSync(path.join(D, 'src', 'overlay', 'atlas-canvas.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
const css = readFileSync(path.join(D, 'css', 'overlay', '28-atlas.css'), 'utf8');

/**
 * The memory map projected from the stage's exact centre at a fixed size, so
 * on a narrow overlay the constellation landed under the hero title and the
 * legend. Now the left 460px are the reading lane, the sphere is centred in
 * the free width to its right and scaled to fit it on every resize, and
 * below 760px the layout stacks (hero on top, legend as chips, sphere in the
 * full width beneath).
 */
describe('memory atlas: the text gets a lane, the sphere fits what is left', () => {
  it('layout is recomputed on every resize and drives the projection', () => {
    expect(js).toMatch(/function resize\(\) \{[\s\S]*?computeLayout\(\);\s*\n\s*\}/);
    expect(js).toMatch(/const k = FOCAL \/ Math\.max\(40, depth\);/);
    expect(js).toMatch(/const m = zoom \* focus \* fitScale;/);
    expect(js).toMatch(/sx: W \/ 2 \+ layoutOffsetX \+ panX \+ v\.x \* m,/);
    expect(js).toMatch(/sy: H \/ 2 \+ layoutOffsetY \+ v\.y \* m,/);
  });

  it('the lane is MEASURED from where the hero and legend actually end — in two-column form — and re-measured when they change', () => {
    expect(js).toMatch(/function measureLane\(\) \{/);
    expect(js).toMatch(/for \(const sel of \['\.atlas-hero', '\.atlas-legend'\]\)/);
    expect(js).toMatch(/if \(wasStacked\) root\.classList\.remove\('atlas--stacked'\);[\s\S]*?if \(wasStacked\) root\.classList\.add\('atlas--stacked'\);/);
    expect(js).toMatch(/laneW = stacked \? 0 : textRight \+ LANE_GAP;/);
    expect(js).toMatch(/const laneObs = new ResizeObserver\(\(\) => \{ computeLayout\(\); \}\);/);
    expect(js).toMatch(/laneObs\.disconnect\(\);/);
    expect(js).not.toMatch(/LEFT_LANE/);
  });

  it('the cloud sits a touch left of centre in the free width (FREE_CENTER) and its measured extent (at resting zoom) is fitted to the shorter side and the height', () => {
    expect(js).toMatch(/const FREE_CENTER = 0\.42;/);
    expect(js).toMatch(/layoutOffsetX = stacked \? 0 : \(laneW \+ freeW \* FREE_CENTER\) - W \/ 2;/);
    expect(js).toMatch(/const measured = cloudExtent\(points, pivot, pitch\);/);
    expect(js).toMatch(/const availW = Math\.max\(60, freeW \* FREE_CENTER - 16\);/);
    expect(js).toMatch(/const availH = Math\.max\(60, \(H - topReserve\) \* 0\.44\);/);
    expect(js).toMatch(/fitScale = clamp\(Math\.min\(availW \/ extent\.halfW, availH \/ extent\.halfH\) \/ BASE_ZOOM, 0\.3, 1\.6\);/);
    expect(js).not.toMatch(/\(GUIDE_RING_RADIUS \+ 12\) \* FOCAL/);   // not the guide ring any more
    // the fit assumes the camera's resting zoom — keep the two in step
    expect(js).toMatch(/const BASE_ZOOM = 1\.34;/);
    expect(js).toMatch(/let yaw = 0\.5, pitch = -0\.22, zoom = 1\.34;/);
  });

  it('the background glow follows the new centre', () => {
    expect(js).toMatch(/const cx = W \/ 2 \+ layoutOffsetX \+ panX, cy = H \* 0\.45 \+ layoutOffsetY;/);
  });

  // 2026-10-22: the topics' names floated in the cloud at each topic's place in
  // the layout, not where its memories were (STORY inside YOU, RULES naming one
  // dot), turning and fading with it. The legend names the topics now, and
  // pointing at a row lights that topic's memories where they really are.
  it('no topic names in the cloud; a pointed-at legend row lights its topic, leaving it goes back to the open one', () => {
    expect(js).not.toMatch(/drawTopicLabels|key\.toUpperCase\(\)/);
    expect(js).toMatch(/if \(topicFocus === 'new' \? !freshIds\.has\(node\.mem\.id\) : node\.mem\.topic !== topicFocus\) return true;/);
    expect(js).toMatch(/focusTopic\(key\) \{\s*topicFocus = key \|\| null;/);
    const mem = readFileSync(path.join(D, 'src', 'overlay', 'memory.js'), 'utf8');
    expect(mem).toMatch(/el\.addEventListener\('mouseover', \(e\) => \{\s*const r = e\.target\.closest\('\.atlas-legend__row'\);\s*if \(r\) _canvasCtrl\?\.focusTopic\(r\.dataset\.topic\);/);
    expect(mem).toMatch(/el\.addEventListener\('mouseleave', \(\) => _canvasCtrl\?\.focusTopic\(_mapFocus\(\)\)\);/);
    expect(css).toMatch(/\.atlas-legend__list:hover \.atlas-legend__row:not\(:hover\) \{ opacity: 0\.5; \}/);
  });

  // 2026-10-22: the cloud turned on its own all the time, so the dot you
  // reached for slid away; hundreds of faint lines were drawn at once; and a
  // guide oval circled it all, meaning nothing.
  it('holds still while pointed at, lit, or beside the open panel, and turns again 4 s after', () => {
    expect(js).toMatch(/const RESUME_AFTER = 4000;/);
    expect(js).toMatch(/const held = pointerOver \|\| panelOpen \|\| !!externalHoverId \|\| !!topicFocus \|\| !!hoveredNode;/);
    expect(js).toMatch(/if \(held\) holdUntil = ts \+ RESUME_AFTER;/);
    expect(js).toMatch(/if \(!dragging && !selectedId && !still\) \{/);
    expect(js).toMatch(/if \(!still\) breathT \+= dt;/);   // the breathing stops too
    expect(js).toMatch(/canvasEl\.addEventListener\('pointerenter', onPointerEnter\);/);
    expect(js).toMatch(/canvasEl\.addEventListener\('pointerleave', onPointerLeave\);/);
  });

  it('connections only for the memory pointed at or opened; no guide oval', () => {
    const draw = js.slice(js.indexOf('function drawLinks()'), js.indexOf('function drawNodes()'));
    expect(draw).toMatch(/if \(selectedId\) ends\.add\(selectedId\);/);
    expect(draw).toMatch(/if \(hoveredNode\) ends\.add\(hoveredNode\.mem\.id\);/);
    expect(draw).toMatch(/if \(!ends\.size\) return;/);
    expect(draw).toMatch(/if \(!ends\.has\(a\.mem\.id\) && !ends\.has\(b\.mem\.id\)\) continue;/);
    expect(js).not.toMatch(/GUIDE_RING|drawGuideRing/);
  });

  it('rings: learned this week (soft), what a search found (accent); the panel gets room', () => {
    expect(js).toMatch(/if \(freshIds\.has\(n\.mem\.id\)\) \{/);
    expect(js).toMatch(/if \(markedIds\.has\(n\.mem\.id\)\) \{/);
    expect(js).toMatch(/setFresh\(ids\) \{\s*freshIds = new Set\(ids \|\| \[\]\);/);
    expect(js).toMatch(/setMarked\(ids\) \{\s*markedIds = new Set\(ids \|\| \[\]\);/);
    // the room: between the text column and the panel, eased out just enough to fit
    expect(js).toMatch(/setPanelOpen\(open\) \{\s*panelOpen = !!open;\s*applyRoom\(\);/);
    expect(js).toMatch(/const PANEL_ROOM = 340 \+ 22 \+ 16;/);
    expect(js).toMatch(/panXTarget = \(left \+ right\) \/ 2 - \(W \/ 2 \+ layoutOffsetX\);/);
    expect(js).toMatch(/focusTarget = clamp\(\(\(right - left\) \/ 2 - 12\) \/ natural, 0\.55, 1\);/);
  });

  it('too little free width → the root is flagged and CSS stacks: hero on top, legend as chips', () => {
    expect(js).toMatch(/root\.classList\.toggle\('atlas--stacked', stacked\);/);
    expect(js).toMatch(/stacked = W - \(textRight \+ LANE_GAP\) < MIN_FREE;/);
    for (const rule of ['.atlas--stacked .atlas-side {', '.atlas--stacked .atlas-hero {', '.atlas--stacked .atlas-legend {', '.atlas--stacked .atlas-legend__list { flex-direction: row; flex-wrap: wrap;', '.atlas--stacked .atlas-legend__track,', '.atlas--stacked .atlas-hero__sub { display: none; }']) {
      expect(css, rule).toContain(rule);
    }
  });
});

/**
 * The map opened cut off at the top with empty space below (2026-10-22, 455
 * memories, 278 of them under "You"). The fit was made to the guide ring
 * about the world's middle, but a big topic spreads far past the ring, and
 * "You" sits near the top. Now the camera turns about the cloud's own middle
 * and the fit is made to the cloud as the camera sees it, over a whole turn.
 */
describe('memory atlas: it opens with the whole cloud in view', () => {
  const MIX = { you: 278, product: 88, eng: 57, health: 15, voice: 12, story: 5 };
  const PITCH = -0.22, BASE_ZOOM = 1.34;
  // the free area beside the text in a 1330 × 822 window, CSS px from the middle
  const AVAIL_W = 207, AVAIL_H = 242;

  let mod;
  let cloud;
  beforeAll(async () => {
    mod = await import('../atlas-canvas.js');
    let s = 4242;
    const rnd = vi.spyOn(Math, 'random').mockImplementation(() => { s = (s * 16807) % 2147483647; return s / 2147483647; });
    const memories = Object.entries(MIX).flatMap(([topic, n]) => Array.from({ length: n }, (_, i) => ({ id: `${topic}${i}`, topic, weight: 1 + (i % 3) })));
    const centroids = mod.buildCentroids();
    // the memories themselves: a topic's place with nothing in it is not fitted (no names float there now)
    cloud = mod.layoutNodes(memories, centroids).map((n) => ({ x: n.bx, y: n.by, z: n.bz }));
    rnd.mockRestore();
  });

  const reach = (points, c, fit) => {
    let w = 0, h = 0;
    for (let yaw = 0; yaw < Math.PI * 2; yaw += 0.04) {
      for (const p of points) {
        const v = mod.view(p.x - c.x, p.y - c.y, p.z - c.z, yaw, PITCH);
        w = Math.max(w, Math.abs(v.x) * BASE_ZOOM * fit);
        h = Math.max(h, Math.abs(v.y) * BASE_ZOOM * fit);
      }
    }
    return { w, h };
  };

  it('before: the guide ring fitted about the world middle let the big topic run off the top', () => {
    const oldFit = Math.min(AVAIL_W, AVAIL_H) / ((198 + 12) * 560 / 640 * BASE_ZOOM);
    expect(reach(cloud, { x: 0, y: 0, z: 0 }, oldFit).h).toBeGreaterThan(AVAIL_H * 1.2);
  });

  it('now: turned about its own middle and fitted to what the camera sees, every point stays in view at every turn', () => {
    const c = mod.cloudCenter(cloud);
    expect(c.y).toBeLessThan(-20);   // the middle moves toward the big topic, near the top
    const ext = mod.cloudExtent(cloud, c, PITCH);
    const fit = Math.min(AVAIL_W / ext.halfW, AVAIL_H / ext.halfH) / BASE_ZOOM;
    const r = reach(cloud, c, fit);   // a finer turn than the 24 steps measured
    expect(r.w).toBeLessThanOrEqual(AVAIL_W * 1.02);
    expect(r.h).toBeLessThanOrEqual(AVAIL_H * 1.02);
    expect(r.h).toBeGreaterThan(AVAIL_H * 0.9);   // and it fills the height, not a speck in the middle
  });

  it('the projection turns about the cloud\'s own middle', () => {
    expect(js).toMatch(/const pivot = cloudCenter\(points\);/);
    expect(js).toMatch(/const v = view\(px - pivot\.x, py - pivot\.y, pz - pivot\.z, yaw, pitch\);/);
  });
});
