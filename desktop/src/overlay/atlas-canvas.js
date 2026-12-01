/* ══ ATLAS CANVAS — 3D constellation renderer ══
 *
 * Pure 2D-canvas engine that draws memory nodes as a
 * rotatable star-field with topic clusters, links,
 * fog, and mood palettes.  No WebGL, no libraries.
 *
 * Data shape (from memory.js normalizeMemories):
 *   { id, text, category, topic, weight, source, date, related[] }
 */

// ─── Mood palettes ───────────────────────────────────────────────────────────
const MOODS = {
  ink: {
    bg: '#070809', bgCenter: '#0E1018', bgEdge: '#050507', glow: 'rgba(42,48,78,0.45)',
    fg: [242, 239, 233], accent: '#8AA6FF', accentRgb: [138, 166, 255],
    isLight: false,
    topics: { rules: '#E08AB0', product: '#79B7AE', eng: '#8AA0E2', voice: '#B79CDA', story: '#D8A98C', health: '#9BBE8E', you: '#E0C28E' },
  },
  amber: {
    bg: '#0A0806', bgCenter: '#141008', bgEdge: '#060504', glow: 'rgba(74,50,30,0.42)',
    fg: [243, 233, 220], accent: '#EAA968', accentRgb: [234, 169, 104],
    isLight: false,
    topics: { rules: '#D79AAE', product: '#C7AB8C', eng: '#AE9E88', voice: '#C9A484', story: '#DC9D74', health: '#AFB487', you: '#E2BC7C' },
  },
  bone: {
    bg: '#E8E4DA', bgCenter: '#F0ECE2', bgEdge: '#D8D4CA', glow: 'rgba(255,255,255,0.5)',
    fg: [34, 31, 25], accent: '#3A4CC0', accentRgb: [58, 76, 192],
    isLight: true,
    topics: { rules: '#B0407A', product: '#2C7A70', eng: '#3C58A6', voice: '#6E54A0', story: '#A85C3C', health: '#4C7A3C', you: '#97682C' },
  },
};

// ─── Constants ───────────────────────────────────────────────────────────────
const FOCAL = 560;
const TOPIC_KEYS = ['rules', 'product', 'eng', 'voice', 'story', 'health', 'you'];
const SPHERE_RADIUS = 165;
const CAM_DIST = 640;
const IDLE_THRESHOLD = 30; // frames before auto-rotate kicks in
const RESUME_AFTER = 4000; // ms the map stays still after the last thing that held it

// ─── Helpers ─────────────────────────────────────────────────────────────────
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function lerp(a, b, t) { return a + (b - a) * t; }

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function randomUnitVector() {
  const theta = Math.random() * Math.PI * 2;
  const z = Math.random() * 2 - 1;
  const r = Math.sqrt(1 - z * z);
  return { x: r * Math.cos(theta), y: z, z: r * Math.sin(theta) };
}

// ─── Topic centroids (golden-spiral on sphere) ──────────────────────────────
export function buildCentroids() {
  const phi_golden = Math.PI * (1 + Math.sqrt(5));
  const centroids = {};
  const n = TOPIC_KEYS.length;
  for (let i = 0; i < n; i++) {
    const theta = Math.acos(1 - 2 * (i + 0.5) / n);
    const phi = phi_golden * i;
    centroids[TOPIC_KEYS[i]] = {
      x: SPHERE_RADIUS * Math.sin(theta) * Math.cos(phi),
      y: SPHERE_RADIUS * Math.cos(theta),
      z: SPHERE_RADIUS * Math.sin(theta) * Math.sin(phi),
    };
  }
  return centroids;
}

// ─── Build 3-D positions for every memory ────────────────────────────────────
export function layoutNodes(memories, centroids) {
  // Count members per topic for lobe sizing
  const memberCounts = {};
  for (const key of TOPIC_KEYS) memberCounts[key] = 0;
  for (const m of memories) memberCounts[m.topic] = (memberCounts[m.topic] || 0) + 1;

  return memories.map(m => {
    const c = centroids[m.topic] || centroids.you;
    const count = memberCounts[m.topic] || 1;
    const lobe = 24 + Math.sqrt(count) * 9;
    const spread = lobe - (m.weight - 1) * 5;
    const uv = randomUnitVector();
    const dist = spread * (0.3 + Math.random() * 0.7);
    return {
      mem: m,
      // base world position
      bx: c.x + uv.x * dist,
      by: c.y + uv.y * dist,
      bz: c.z + uv.z * dist,
      // breathing phase offsets
      px: Math.random() * Math.PI * 2,
      py: Math.random() * Math.PI * 2,
      pz: Math.random() * Math.PI * 2,
      // screen coords (filled each frame)
      sx: 0, sy: 0, depth: 0, scale: 0,
    };
  });
}

// ─── The camera, and how big the cloud is through it ────────────────────────
/** A point (relative to what the camera turns about) as the camera sees it:
 *  turned by yaw, tilted by pitch, CAM_DIST away. Its offset from the middle
 *  of the view at zoom 1 (x, y), its depth, and its perspective scale. Pure. */
export function view(px, py, pz, yaw, pitch) {
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch), sinP = Math.sin(pitch);
  const xr = px * cosY + pz * sinY;
  const z1 = -px * sinY + pz * cosY;
  const yr = py * cosP - z1 * sinP;
  const z2 = py * sinP + z1 * cosP;
  const depth = z2 + CAM_DIST;
  const k = FOCAL / Math.max(40, depth);
  return { x: xr * k, y: yr * k, depth, k };
}

/** Chrome on a Mac: one click of a mouse wheel, in pixels, in a window at zoom 1. */
const MAC_NOTCH = 4.000244140625;

/**
 * What ONE wheel event says about the map: 'zoom' (a mouse wheel or a
 * pinch), 'turn' (fingers on a trackpad) or null (it cannot say alone).
 * 2026-10-22: "moving two fingers around rotates it, two fingers apart and
 * together zooms"; 2026-10-24: a mouse wheel must zoom it too.
 *
 * DOM wheel events carry no "trackpad" flag. What tells them apart is how
 * Chromium fills the old wheelDeltaY (120 a click) beside deltaY (pixels).
 * Both are divided by the window's zoom (the app zooms its UI on large
 * displays, lib/uiScale.js), so a click is a whole 120 only at zoom 1: the
 * tell is their RATIO, wheelDeltaY ÷ −deltaY, which no zoom changes.
 *   macOS   a trackpad, a Magic Mouse, a mouse set to scroll smoothly: 3,
 *           a little under it as truncation bites (never over).
 *           A clicking wheel: 30 for a slow click, less as it speeds up
 *           (deltaY grows, wheelDeltaY stays one click).
 *   Windows a precision touchpad: 1, a little under it.
 *           A wheel, smooth (high-resolution) or not: 3.6 ÷ the lines a
 *           click scrolls, 1.2 by default.
 *   both    a pinch: ctrlKey set. Lines or pages (deltaMode ≠ 0): a wheel.
 * A whole click is 75 to 150 in wheelDeltaY at the window zooms the app
 * uses (0.8–1.6), so a step under 75 is never one.
 * Pure.
 */
export function wheelGesture({ ctrlKey = false, deltaX = 0, deltaY = 0, deltaMode = 0, wheelDeltaY } = {}, { mac = false } = {}) {
  if (ctrlKey) return 'zoom';
  if (deltaMode !== 0) return 'zoom';
  if (deltaX !== 0) return 'turn';
  if (!deltaY) return 'turn';
  if (typeof wheelDeltaY !== 'number') {
    // no legacy delta to compare: whole clicks in pixels, or small steps
    if (deltaY % MAC_NOTCH === 0 || (Number.isInteger(deltaY) && deltaY % 100 === 0)) return 'zoom';
    return Math.abs(deltaY) < 4 ? 'turn' : null;
  }
  if (!wheelDeltaY) return 'turn';   // a step under a pixel: fingers
  const ratio = -wheelDeltaY / deltaY;
  if (!(ratio > 0)) return null;
  const click = Math.abs(wheelDeltaY) >= 75;
  if (mac) {
    if (ratio > 3.05) return 'zoom';                              // past a trackpad's 3: a click
    if (ratio < 2.75 && Math.abs(deltaY) >= 4) return 'zoom';     // a trackpad step this big is 2.75–3: a click sped up
    return click ? null : 'turn';                                 // 3: fingers, or a click sped up to one line
  }
  if (ratio >= 1.1) return 'zoom';                                // a wheel
  if (click && ratio < 0.95) return 'zoom';                       // whole clicks set to 4+ lines
  if (ratio > 0.75 || Math.abs(deltaY) < 4) return 'turn';        // a touchpad
  return null;
}

/**
 * How many clicks of a wheel an event is, so a click zooms the same on a
 * Mac as on Windows. It used to zoom by the pixel, and Chrome on a Mac sends
 * a click as 4 px against Windows' 100: three clicks zoomed 1.4% on a Mac,
 * which reads as "the mouse wheel doesn't zoom". wheelDeltaY counts the
 * wheel itself, 120 a click (a smooth wheel's steps are parts of 120). Pure.
 */
export function wheelNotches({ deltaY = 0, deltaMode = 0, wheelDeltaY } = {}) {
  if (deltaMode === 1) return deltaY / 3;   // lines: three to a click
  if (deltaMode === 2) return deltaY;       // pages
  if (typeof wheelDeltaY === 'number' && wheelDeltaY !== 0) return -wheelDeltaY / 120;
  if (deltaY % MAC_NOTCH === 0) return deltaY / MAC_NOTCH;
  return deltaY / 100;                      // pixels: a click is about 100
}

/**
 * Mouse or trackpad, for a whole gesture. An event that can tell
 * (wheelGesture) decides itself and the gesture; one that cannot follows
 * the gesture until it stops (400 ms quiet). A gesture that STARTS unclear
 * is fingers on a Mac (a wheel's first click is always a slow one); on
 * Windows its timing decides, as web maps do: the first step is held a
 * moment (flush, 40 ms later); nothing after it means one click of a wheel;
 * a quick follow-up of small, fast steps means fingers, anything bigger a
 * wheel. Pure: the caller passes the time and runs flush.
 *
 * read(event, nowMs) and flush() return the moves to make now:
 * [{ kind: 'turn' | 'zoom' | 'pinch', ev }].
 */
export function createWheelReader({ mac = false, gapMs = 400, rate = 200 } = {}) {
  let type = null, lastAt = -Infinity, held = null;
  const pick = (e) => ({
    deltaX: e.deltaX || 0, deltaY: e.deltaY || 0, deltaMode: e.deltaMode || 0,
    wheelDeltaY: e.wheelDeltaY, ctrlKey: !!e.ctrlKey,
  });
  // Ctrl with a Windows wheel is a click. Chromium sends a pinch as
  // ctrl+wheel too, but as small steps of a whole click each: a ratio past 4.
  const ctrlClick = (ev) => {
    if (mac || typeof ev.wheelDeltaY !== 'number' || !ev.deltaY) return false;
    const ratio = -ev.wheelDeltaY / ev.deltaY;
    return ratio > 0 && ratio <= 4;
  };
  return {
    read(e, now) {
      const out = [];
      const gap = now - lastAt;
      lastAt = now;
      if (gap > gapMs) {
        if (held) out.push({ kind: 'zoom', ev: held });   // a lone step whose flush never ran
        type = null;
        held = null;
      }
      const ev = pick(e);
      if (ev.ctrlKey) { out.push({ kind: ctrlClick(ev) ? 'zoom' : 'pinch', ev }); return out; }
      const tell = wheelGesture(ev, { mac });
      if (tell) type = tell;
      else if (!type && mac) type = 'turn';
      else if (!type && held) type = Math.abs(gap * ev.deltaY) < rate ? 'turn' : 'zoom';
      if (!type) { held = ev; return out; }
      if (held) { out.push({ kind: type, ev: held }); held = null; }
      out.push({ kind: type, ev });
      return out;
    },
    flush() {
      if (!held) return [];
      type = 'zoom';
      const out = [{ kind: 'zoom', ev: held }];
      held = null;
      return out;
    },
  };
}

const TURN_PER_PX = 0.006;
const PINCH_PER_PX = 0.01;
const ZOOM_PER_NOTCH = 0.12;   // about 11% a click of a wheel, on any platform

/**
 * Where a reader's moves leave the view. A turn follows the fingers with
 * natural scrolling, as content does; a pinch zooms by its small steps; a
 * wheel zooms by the click (wheelNotches). Pure.
 */
export function wheelStep({ yaw, pitch, zoom }, moves) {
  for (const { kind, ev } of moves) {
    if (kind === 'turn') {
      yaw -= ev.deltaX * TURN_PER_PX;
      pitch = clamp(pitch - ev.deltaY * TURN_PER_PX, -1.4, 1.4);
    } else if (kind === 'pinch') {
      zoom = clamp(zoom * Math.exp(-ev.deltaY * PINCH_PER_PX), 0.5, 3.4);
    } else {
      zoom = clamp(zoom * Math.exp(-wheelNotches(ev) * ZOOM_PER_NOTCH), 0.5, 3.4);
    }
  }
  return { yaw, pitch, zoom };
}

/** The middle of a cloud of points: the centre of their bounds. Pure. */
export function cloudCenter(points) {
  if (!points.length) return { x: 0, y: 0, z: 0 };
  const lo = { x: Infinity, y: Infinity, z: Infinity };
  const hi = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const p of points) {
    for (const k of ['x', 'y', 'z']) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  return { x: (lo.x + hi.x) / 2, y: (lo.y + hi.y) / 2, z: (lo.z + hi.z) / 2 };
}

/** How far the cloud reaches on screen at zoom 1, either side of its middle
 *  and above or below it, over a whole turn (it turns as it idles), seen
 *  `pitch` from level: measured through the camera itself, so a point near
 *  the camera counts as bigger, as it is drawn. Pure. */
export function cloudExtent(points, center, pitch, steps = 24) {
  let halfW = 0, halfH = 0;
  for (let i = 0; i < steps; i++) {
    const yaw = (i / steps) * Math.PI * 2;
    for (const p of points) {
      const v = view(p.x - center.x, p.y - center.y, p.z - center.z, yaw, pitch);
      halfW = Math.max(halfW, Math.abs(v.x));
      halfH = Math.max(halfH, Math.abs(v.y));
    }
  }
  return { halfW, halfH };
}

// ─── Exported init ───────────────────────────────────────────────────────────
export function initAtlasCanvas(canvasEl, memories, onNodeClick, onNodeHover) {
  const ctx = canvasEl.getContext('2d');
  let dpr = window.devicePixelRatio || 1;
  let W = 0, H = 0; // logical size

  // Camera
  let yaw = 0.5, pitch = -0.22, zoom = 1.34;
  const camDist = CAM_DIST;
  let focus = 1, focusTarget = 1;
  // Horizontal pan — shifts the whole graph left when a node is selected so the
  // detail panel (which slides in from the right) doesn't cover the selection.
  let panX = 0, panXTarget = 0;

  // Mood
  let mood = MOODS.ink;

  // Layout
  const centroids = buildCentroids();
  let nodes = layoutNodes(memories, centroids);

  // The camera turns about the cloud's own middle, and the view is fitted to
  // all of it. A big topic reaches far past where its topic's centre sits
  // (278 memories spread up to ~170 from it), so fitting a fixed ring about
  // the world's middle cut the biggest topic off at the top of the window and
  // left the bottom empty. The memories are what is fitted; a topic's place
  // with nothing in it is not (no names float in the cloud now, the legend
  // names the topics), and nor is a guide oval (there is none now: it circled
  // the cloud and meant nothing). With no memories yet, the topics' places.
  const points = nodes.length
    ? nodes.map((n) => ({ x: n.bx, y: n.by, z: n.bz }))
    : TOPIC_KEYS.map((k) => centroids[k]);
  const pivot = cloudCenter(points);
  // + the breathing (5 on each axis), a point's glow and a label
  const EDGE = 20 * FOCAL / CAM_DIST;
  const measured = cloudExtent(points, pivot, pitch);
  const extent = { halfW: measured.halfW + EDGE, halfH: measured.halfH + EDGE };

  // State
  let selectedId = null;
  let selectedRelated = new Set();
  let hoveredNode = null;
  let externalHoverId = null; // node highlighted from OUTSIDE (e.g. hovering a connected memory in the detail panel)
  let topicFocus = null; // a topic lit from the legend (its row hovered, or open), or 'new': the rest dims
  let freshIds = new Set();  // learned in the last week: a soft ring each
  let markedIds = new Set(); // what a search found: an accent ring each
  let panelOpen = false;     // the reading panel is open beside the map
  let pointerOver = false;   // the pointer is on the map
  let holdUntil = 0;         // rAF time before which the map does not turn on its own
  let filterSet = null; // null = show all
  let idleFrames = 0;
  let dragging = false;
  let dragMoved = 0;
  let lastMx = 0, lastMy = 0;
  let rafId = null;
  let destroyed = false;

  // ── Layout: the text gets a lane, the sphere fits what is left ───────────
  // The hero and the legend sit over the stage at its left edge. Projecting
  // from the stage's exact centre at a fixed size worked on a wide window and
  // put the constellation under the title on a narrow one. So: the left
  // LEFT_LANE px are the reading column, the sphere is centred in the free
  // width to its right (always — predictable, and the hero always has clean
  // space), and it is scaled to fit that area on every resize. Below
  // STACK_BELOW there is no room for two columns: the root is flagged
  // `atlas--stacked` (CSS puts the hero on top and the legend into chips) and
  // the sphere centres in the full width beneath them.
  // The lane is MEASURED, not assumed: the hero and the legend are laid over
  // the stage, so the lane is wherever the wider of the two actually ends.
  // (A fixed 460px lane shoved the sphere past a lot of empty space on a
  // ~730px stage where the text only reaches ~270px.)
  const LANE_GAP = 24;           // between the text and the cloud
  const FREE_CENTER = 0.42;      // where in the free width the sphere sits (0.5 = dead centre)
  const MIN_FREE = 320;          // less free width than this → stack instead
  const STACK_TOP = 190;         // hero + chip row height in stacked mode
  const BASE_ZOOM = 1.34;        // the camera's resting zoom (scroll-zoom moves around it)
  let layoutOffsetX = 0, layoutOffsetY = 0, fitScale = 1, laneW = 0, stacked = false;
  const root = canvasEl.closest('.atlas-root');
  function measureLane() {
    if (!root) return 0;
    // Measure the text in its two-column form: stacked mode stretches the
    // hero to the full width, which would read as "no room" forever.
    const wasStacked = root.classList.contains('atlas--stacked');
    if (wasStacked) root.classList.remove('atlas--stacked');
    const stage = canvasEl.getBoundingClientRect();
    let right = 0;
    for (const sel of ['.atlas-hero', '.atlas-legend']) {
      const el = root.querySelector(sel);
      if (!el || el.style.display === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0) right = Math.max(right, r.right - stage.left);
    }
    if (wasStacked) root.classList.add('atlas--stacked');
    return right;
  }
  function computeLayout() {
    const textRight = measureLane();
    stacked = W - (textRight + LANE_GAP) < MIN_FREE;
    laneW = stacked ? 0 : textRight + LANE_GAP;
    const freeW = W - laneW;
    const topReserve = stacked ? STACK_TOP : 0;
    layoutOffsetY = topReserve / 2;
    // The visible extent is the whole cloud, its width and its height apart,
    // over a whole turn at the camera's resting zoom and tilt: fit THAT to
    // the free area, so every point is in view when the map opens, top and
    // bottom, and it fills the height it is given.
    // Sits at FREE_CENTER of the free width — a touch left of centre, so it
    // leans toward the text rather than the empty right edge — and the fit
    // uses the shorter (left) side so the cloud still clears the lane.
    const availW = Math.max(60, freeW * FREE_CENTER - 16);
    const availH = Math.max(60, (H - topReserve) * 0.44);
    fitScale = clamp(Math.min(availW / extent.halfW, availH / extent.halfH) / BASE_ZOOM, 0.3, 1.6);
    layoutOffsetX = stacked ? 0 : (laneW + freeW * FREE_CENTER) - W / 2;
    if (root) root.classList.toggle('atlas--stacked', stacked);
    applyRoom();
  }

  // ── Room beside a panel ──────────────────────────────────────────────────
  // The reading panel and an opened memory's detail sit on the right, the
  // same size and place (28-atlas.css). While one is open the cloud moves
  // into the space between the text column and the panel, eased out just
  // enough to fit it, instead of a fixed nudge that slid it under the topics.
  const PANEL_ROOM = 340 + 22 + 16;   // the panel, its margin, and a gap
  function applyRoom() {
    if (!panelOpen && !selectedId) { panXTarget = 0; focusTarget = 1; return; }
    const left = laneW, right = Math.max(left + 160, W - PANEL_ROOM);
    const natural = Math.max(1, extent.halfW * zoom * fitScale);   // half its width on screen, at focus 1
    panXTarget = (left + right) / 2 - (W / 2 + layoutOffsetX);
    focusTarget = clamp(((right - left) / 2 - 12) / natural, 0.55, 1);
  }
  // The hero's count line fills in after the data loads and the legend
  // re-renders on filter changes — re-measure when either changes size.
  const laneObs = new ResizeObserver(() => { computeLayout(); });
  if (root) for (const sel of ['.atlas-hero', '.atlas-legend']) { const el = root.querySelector(sel); if (el) laneObs.observe(el); }

  // ── Resize ───────────────────────────────────────────────────────────────
  function resize() {
    dpr = window.devicePixelRatio || 1;
    const rect = canvasEl.getBoundingClientRect();
    W = rect.width;
    H = rect.height;
    canvasEl.width = W * dpr;
    canvasEl.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    computeLayout();
  }

  const resizeObs = new ResizeObserver(resize);
  resizeObs.observe(canvasEl);
  resize();

  // ── Projection ───────────────────────────────────────────────────────────
  function project(px, py, pz) {
    const v = view(px - pivot.x, py - pivot.y, pz - pivot.z, yaw, pitch);   // turn about the cloud's middle
    const m = zoom * focus * fitScale;
    return {
      sx: W / 2 + layoutOffsetX + panX + v.x * m,
      sy: H / 2 + layoutOffsetY + v.y * m,
      depth: v.depth,
      scale: v.k * m,
    };
  }

  // ── Fog ──────────────────────────────────────────────────────────────────
  function fog(depth) {
    const near = camDist - 245;
    const far = camDist + 245;
    const floor = mood.isLight ? 0.40 : 0.46;
    return clamp((far - depth) / (far - near), floor, 1);
  }

  // ── Build link pairs ─────────────────────────────────────────────────────
  function buildLinks() {
    const idMap = {};
    for (const n of nodes) idMap[n.mem.id] = n;
    const seen = new Set();
    const links = [];
    for (const n of nodes) {
      for (const rid of n.mem.related) {
        const key = n.mem.id < rid ? n.mem.id + '|' + rid : rid + '|' + n.mem.id;
        if (seen.has(key)) continue;
        seen.add(key);
        const other = idMap[rid];
        if (other) links.push({ a: n, b: other });
      }
    }
    return links;
  }

  let links = buildLinks();

  // ── Dim test ─────────────────────────────────────────────────────────────
  function isDim(node) {
    if (filterSet && !filterSet.has(node.mem.id)) return true;
    if (selectedId) {
      if (node.mem.id !== selectedId && !selectedRelated.has(node.mem.id)) return true;
    } else if (topicFocus) {
      if (topicFocus === 'new' ? !freshIds.has(node.mem.id) : node.mem.topic !== topicFocus) return true;
    }
    return false;
  }

  // ── Draw: background + glow ──────────────────────────────────────────────
  function drawBackground() {
    ctx.clearRect(0, 0, W, H);
    const cx = W / 2 + layoutOffsetX + panX, cy = H * 0.45 + layoutOffsetY;
    const glowR = Math.max(W, H) * 0.55;
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, glowR);
    grad.addColorStop(0, mood.glow);
    grad.addColorStop(1, 'transparent');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
  }

  // ── Draw: links ──────────────────────────────────────────────────────────
  // Only the connections of the memory pointed at or opened. All of them at
  // once (hundreds of faint lines) were a tangle that said nothing about any
  // one memory (2026-10-22). No guide oval either: it circled the cloud and
  // meant nothing.
  function drawLinks() {
    const ends = new Set();
    if (selectedId) ends.add(selectedId);
    if (hoveredNode) ends.add(hoveredNode.mem.id);
    if (!ends.size) return;
    const [ar, ag, ab] = mood.accentRgb;
    for (const { a, b } of links) {
      if (!ends.has(a.mem.id) && !ends.has(b.mem.id)) continue;
      const opened = a.mem.id === selectedId || b.mem.id === selectedId;
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.strokeStyle = `rgba(${ar},${ag},${ab},${opened ? 0.5 : 0.42})`;
      ctx.lineWidth = opened ? 1 : 0.9;
      ctx.stroke();
    }
  }

  // ── Draw: nodes ──────────────────────────────────────────────────────────
  function drawNodes() {
    // Sort far to near
    const sorted = nodes.slice().sort((a, b) => b.depth - a.depth);
    const externalNode = externalHoverId ? nodes.find(x => x.mem.id === externalHoverId) : null;
    // what the memory pointed at is connected to (its lines are drawn too)
    const hoverRelated = hoveredNode && !selectedId ? new Set(hoveredNode.mem.related) : null;
    const [fr, fg_, fb] = mood.fg;

    for (const n of sorted) {
      const dim = isDim(n) && n !== externalNode;   // never dim the externally-highlighted node
      const f = fog(n.depth);
      const a = dim ? 0.16 : f;
      const topicHex = mood.topics[n.mem.topic] || mood.topics.you;
      const [tr, tg, tb] = hexToRgb(topicHex);
      const isSelected = n.mem.id === selectedId;
      const isHovered = hoveredNode === n || externalNode === n;

      const r = Math.max(1.7, (1.9 + n.mem.weight * 0.9) * n.scale);

      // Halo
      const haloR = r * 5;
      const haloGrad = ctx.createRadialGradient(n.sx, n.sy, r * 0.5, n.sx, n.sy, haloR);
      haloGrad.addColorStop(0, `rgba(${tr},${tg},${tb},${0.12 * a})`);
      haloGrad.addColorStop(1, `rgba(${tr},${tg},${tb},0)`);
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, haloR, 0, Math.PI * 2);
      ctx.fillStyle = haloGrad;
      ctx.fill();

      // Core
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, r, 0, Math.PI * 2);
      if (isSelected) {
        const [acr, acg, acb] = mood.accentRgb;
        ctx.fillStyle = `rgba(${acr},${acg},${acb},${a})`;
      } else {
        ctx.fillStyle = `rgba(${tr},${tg},${tb},${a})`;
      }
      ctx.fill();

      // Sparkle (dark moods only)
      if (!mood.isLight && !dim) {
        const sparkR = Math.max(0.5, r * 0.25);
        ctx.beginPath();
        ctx.arc(n.sx - r * 0.3, n.sy - r * 0.3, sparkR, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,255,255,${0.35 * f})`;
        ctx.fill();
      }

      // Ring (selected or hovered)
      if (isSelected || isHovered) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 3, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      // Extra emphasis for a node highlighted from the detail panel — a second,
      // wider ring so it clearly stands out ("show me that node").
      if (n === externalNode) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 8, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.55;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Learned this week: a soft ring, bright while "New this week" is lit.
      if (freshIds.has(n.mem.id)) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${fr},${fg_},${fb},${dim ? 0.1 : topicFocus === 'new' ? 0.85 : 0.4})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // What a search found: an accent ring, so a small dot is easy to find.
      if (markedIds.has(n.mem.id)) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1.3;
        ctx.globalAlpha = 0.9;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      // Connected to the memory pointed at: a light ring at the end of its line.
      if (hoverRelated && hoverRelated.has(n.mem.id)) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 3, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1;
        ctx.globalAlpha = 0.55;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
  }

  // No topic names in the cloud. They were drawn at each topic's place in the
  // layout, not where its memories are (STORY sat inside YOU, an empty topic
  // still showed its name, RULES named one dot), and they turned and faded
  // with the cloud ("they are all just hovering around there", 2026-10-22).
  // The legend names the topics; hovering a row lights its memories up.

  // ── Draw: hover / selected label ─────────────────────────────────────────
  function drawNodeLabel(n) {
    if (!n) return;
    const text = n.mem.text.length > 48 ? n.mem.text.slice(0, 46) + '\u2026' : n.mem.text;
    const [fr, fg_, fb] = mood.fg;

    const lx = n.sx + 12;
    const ly = n.sy - 6;

    // Connector line
    ctx.beginPath();
    ctx.moveTo(n.sx + 4, n.sy);
    ctx.lineTo(lx - 2, ly + 5);
    ctx.strokeStyle = `rgba(${fr},${fg_},${fb},0.25)`;
    ctx.lineWidth = 0.6;
    ctx.stroke();

    // Text
    ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = `rgba(${fr},${fg_},${fb},0.88)`;
    ctx.fillText(text, lx, ly + 5);
  }

  // ── Main render loop ─────────────────────────────────────────────────────
  let lastTs = null;
  let breathT = 0;   // the breathing's own clock: it stops while the map holds still

  function frame(ts) {
    if (destroyed) return;
    rafId = requestAnimationFrame(frame);

    const dt = lastTs === null ? 0 : Math.min(100, ts - lastTs);
    lastTs = ts;

    // Ease focus + horizontal pan
    focus += (focusTarget - focus) * 0.07;
    panX  += (panXTarget - panX) * 0.08;

    // HOLD STILL while the pointer is on the map, a memory or a topic is lit,
    // or the reading panel is open, and for RESUME_AFTER after the last of
    // these ends: a turning cloud slid the dot away as you reached for it
    // (2026-10-22). Dragging still turns it; the breathing stops too.
    const held = pointerOver || panelOpen || !!externalHoverId || !!topicFocus || !!hoveredNode;
    if (held) holdUntil = ts + RESUME_AFTER;
    const still = held || ts < holdUntil;
    if (!still) breathT += dt;

    // Idle auto-rotate
    if (!dragging && !selectedId && !still) {
      idleFrames++;
      if (idleFrames > IDLE_THRESHOLD) {
        yaw += 0.0011;
      }
    }

    // Update breathing positions and project
    for (const n of nodes) {
      const bx = n.bx + 5 * Math.sin(breathT * 0.0006 + n.px);
      const by = n.by + 5 * Math.sin(breathT * 0.0006 + n.py);
      const bz = n.bz + 5 * Math.sin(breathT * 0.0006 + n.pz);
      const p = project(bx, by, bz);
      n.sx = p.sx;
      n.sy = p.sy;
      n.depth = p.depth;
      n.scale = p.scale;
    }

    // Draw
    drawBackground();
    drawLinks();
    drawNodes();

    // Labels for the opened memory and one lit from a list. The one under the
    // pointer gets none here: its card (memory.js, #atlasTip) already says it.
    if (selectedId) {
      const sel = nodes.find(n => n.mem.id === selectedId);
      if (sel) drawNodeLabel(sel);
    }
    // Label for a node highlighted from the detail panel (if not already labeled).
    if (externalHoverId && externalHoverId !== selectedId && (!hoveredNode || hoveredNode.mem.id !== externalHoverId)) {
      const ext = nodes.find(n => n.mem.id === externalHoverId);
      if (ext) drawNodeLabel(ext);
    }
  }

  rafId = requestAnimationFrame(frame);

  // ── Hit testing ──────────────────────────────────────────────────────────
  function hitTest(mx, my) {
    let best = null;
    let bestDist = Infinity;
    for (const n of nodes) {
      const threshold = Math.max(11, 9 * n.scale + 6);
      const dx = mx - n.sx;
      const dy = my - n.sy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < threshold && d < bestDist) {
        bestDist = d;
        best = n;
      }
    }
    return best;
  }

  // ── Pointer events ───────────────────────────────────────────────────────
  function onPointerDown(e) {
    dragging = true;
    dragMoved = 0;
    lastMx = e.clientX;
    lastMy = e.clientY;
    idleFrames = 0;
  }

  function onPointerMove(e) {
    const rect = canvasEl.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (dragging) {
      const dx = e.clientX - lastMx;
      const dy = e.clientY - lastMy;
      dragMoved += Math.abs(dx) + Math.abs(dy);
      yaw += dx * 0.0075;
      pitch += dy * 0.0075;
      pitch = clamp(pitch, -1.4, 1.4);
      lastMx = e.clientX;
      lastMy = e.clientY;
      idleFrames = 0;
    } else if (e.target === canvasEl) {
      // Hover hit-test — only when pointer is directly over the canvas
      const hit = hitTest(mx, my);
      if (hit !== hoveredNode) {
        hoveredNode = hit;
        canvasEl.style.cursor = hit ? 'pointer' : 'grab';
        onNodeHover(hit ? hit.mem : null);
      }
    } else if (hoveredNode) {
      // Pointer moved off canvas onto a UI overlay — clear hover
      hoveredNode = null;
      canvasEl.style.cursor = 'grab';
      onNodeHover(null);
    }
  }

  function onPointerUp(e) {
    if (dragging && dragMoved < 5) {
      const rect = canvasEl.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const hit = hitTest(mx, my);
      onNodeClick(hit ? hit.mem : null);
    }
    dragging = false;
    canvasEl.style.cursor = hoveredNode ? 'pointer' : 'grab';
  }

  // Two fingers moving on a trackpad turn the cloud, as a drag does; a pinch,
  // or a mouse wheel, zooms (createWheelReader, wheelStep).
  const wheel = createWheelReader({ mac: window.electronAPI?.platform === 'darwin' });
  let wheelHold = null;
  function applyWheel(moves) {
    if (!moves.length) return;
    ({ yaw, pitch, zoom } = wheelStep({ yaw, pitch, zoom }, moves));
    idleFrames = 0;
  }
  function onWheel(e) {
    e.preventDefault();
    applyWheel(wheel.read(e, e.timeStamp || performance.now()));
    // A first step nothing follows is one click of a wheel (createWheelReader).
    clearTimeout(wheelHold);
    wheelHold = setTimeout(() => applyWheel(wheel.flush()), 40);
  }

  const onPointerEnter = () => { pointerOver = true; };
  const onPointerLeave = () => { pointerOver = false; };

  canvasEl.addEventListener('pointerdown', onPointerDown);
  canvasEl.addEventListener('pointerenter', onPointerEnter);
  canvasEl.addEventListener('pointerleave', onPointerLeave);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  canvasEl.addEventListener('wheel', onWheel, { passive: false });
  canvasEl.style.cursor = 'grab';

  // ── Public API ───────────────────────────────────────────────────────────
  return {
    destroy() {
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      canvasEl.removeEventListener('pointerdown', onPointerDown);
      canvasEl.removeEventListener('pointerenter', onPointerEnter);
      canvasEl.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      canvasEl.removeEventListener('wheel', onWheel);
      clearTimeout(wheelHold);
      resizeObs.disconnect();
      laneObs.disconnect();
    },

    setMood(name) {
      if (MOODS[name]) mood = MOODS[name];
    },

    setFilter(visibleIds) {
      if (!visibleIds) {
        filterSet = null;
      } else {
        filterSet = new Set(visibleIds);
      }
    },

    selectNode(id) {
      selectedId = id;
      const node = nodes.find(n => n.mem.id === id);
      if (node) {
        selectedRelated = new Set(node.mem.related);
      } else {
        selectedRelated = new Set();
      }
      // Out from under the right-hand detail panel, so the selection and its
      // connections sit in clear view.
      applyRoom();
      idleFrames = 0;
    },

    deselectNode() {
      selectedId = null;
      selectedRelated = new Set();
      applyRoom();   // back to the reading panel's room if it is still open, else the middle
    },

    // The reading panel opened or closed on the right: the cloud makes room
    // for it, as for an opened memory, and holds still while it is open (frame()).
    setPanelOpen(open) {
      panelOpen = !!open;
      applyRoom();
    },

    // Memories learned in the last week: each gets a soft ring.
    setFresh(ids) {
      freshIds = new Set(ids || []);
    },

    // What a search found: each gets an accent ring (none when cleared).
    setMarked(ids) {
      markedIds = new Set(ids || []);
    },

    // Highlight a node from outside the canvas (hovering a connected memory in the
    // detail panel) — rings + labels it so the user can see where it sits.
    highlightNode(id) {
      externalHoverId = id || null;
      idleFrames = 0;
    },
    clearHighlight() {
      externalHoverId = null;
    },

    // Light one topic's memories (a legend row is hovered, or the topic is
    // open) and dim the rest; 'new' lights those learned this week; null
    // lights them all again.
    focusTopic(key) {
      topicFocus = key || null;
    },

    // Stop the render loop while the 3D view is hidden (e.g. List view). The loop
    // reprojects and redraws every node each frame, which is wasted work — and a
    // real source of lag on software-rendered GPUs — when nothing is on screen.
    pause() {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    },

    resume() {
      if (destroyed || rafId) return;
      rafId = requestAnimationFrame(frame);
    },
  };
}
