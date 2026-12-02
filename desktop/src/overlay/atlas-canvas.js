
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

const FOCAL = 560;
const TOPIC_KEYS = ['rules', 'product', 'eng', 'voice', 'story', 'health', 'you'];
const SPHERE_RADIUS = 165;
const CAM_DIST = 640;
const IDLE_THRESHOLD = 30;
const RESUME_AFTER = 4000;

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

export function layoutNodes(memories, centroids) {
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
      bx: c.x + uv.x * dist,
      by: c.y + uv.y * dist,
      bz: c.z + uv.z * dist,
      px: Math.random() * Math.PI * 2,
      py: Math.random() * Math.PI * 2,
      pz: Math.random() * Math.PI * 2,
      sx: 0, sy: 0, depth: 0, scale: 0,
    };
  });
}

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

const MAC_NOTCH = 4.000244140625;

export function wheelGesture({ ctrlKey = false, deltaX = 0, deltaY = 0, deltaMode = 0, wheelDeltaY } = {}, { mac = false } = {}) {
  if (ctrlKey) return 'zoom';
  if (deltaMode !== 0) return 'zoom';
  if (deltaX !== 0) return 'turn';
  if (!deltaY) return 'turn';
  if (typeof wheelDeltaY !== 'number') {
    if (deltaY % MAC_NOTCH === 0 || (Number.isInteger(deltaY) && deltaY % 100 === 0)) return 'zoom';
    return Math.abs(deltaY) < 4 ? 'turn' : null;
  }
  if (!wheelDeltaY) return 'turn';
  const ratio = -wheelDeltaY / deltaY;
  if (!(ratio > 0)) return null;
  const click = Math.abs(wheelDeltaY) >= 75;
  if (mac) {
    if (ratio > 3.05) return 'zoom';
    if (ratio < 2.75 && Math.abs(deltaY) >= 4) return 'zoom';
    return click ? null : 'turn';
  }
  if (ratio >= 1.1) return 'zoom';
  if (click && ratio < 0.95) return 'zoom';
  if (ratio > 0.75 || Math.abs(deltaY) < 4) return 'turn';
  return null;
}

export function wheelNotches({ deltaY = 0, deltaMode = 0, wheelDeltaY } = {}) {
  if (deltaMode === 1) return deltaY / 3;
  if (deltaMode === 2) return deltaY;
  if (typeof wheelDeltaY === 'number' && wheelDeltaY !== 0) return -wheelDeltaY / 120;
  if (deltaY % MAC_NOTCH === 0) return deltaY / MAC_NOTCH;
  return deltaY / 100;
}

export function createWheelReader({ mac = false, gapMs = 400, rate = 200 } = {}) {
  let type = null, lastAt = -Infinity, held = null;
  const pick = (e) => ({
    deltaX: e.deltaX || 0, deltaY: e.deltaY || 0, deltaMode: e.deltaMode || 0,
    wheelDeltaY: e.wheelDeltaY, ctrlKey: !!e.ctrlKey,
  });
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
        if (held) out.push({ kind: 'zoom', ev: held });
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
const ZOOM_PER_NOTCH = 0.12;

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

export function cloudCenter(points) {
  if (!points.length) return { x: 0, y: 0, z: 0 };
  const lo = { x: Infinity, y: Infinity, z: Infinity };
  const hi = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const p of points) {
    for (const k of ['x', 'y', 'z']) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  return { x: (lo.x + hi.x) / 2, y: (lo.y + hi.y) / 2, z: (lo.z + hi.z) / 2 };
}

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

export function initAtlasCanvas(canvasEl, memories, onNodeClick, onNodeHover) {
  const ctx = canvasEl.getContext('2d');
  let dpr = window.devicePixelRatio || 1;
  let W = 0, H = 0;

  let yaw = 0.5, pitch = -0.22, zoom = 1.34;
  const camDist = CAM_DIST;
  let focus = 1, focusTarget = 1;
  let panX = 0, panXTarget = 0;

  let mood = MOODS.ink;

  const centroids = buildCentroids();
  let nodes = layoutNodes(memories, centroids);

  const points = nodes.length
    ? nodes.map((n) => ({ x: n.bx, y: n.by, z: n.bz }))
    : TOPIC_KEYS.map((k) => centroids[k]);
  const pivot = cloudCenter(points);
  const EDGE = 20 * FOCAL / CAM_DIST;
  const measured = cloudExtent(points, pivot, pitch);
  const extent = { halfW: measured.halfW + EDGE, halfH: measured.halfH + EDGE };

  let selectedId = null;
  let selectedRelated = new Set();
  let hoveredNode = null;
  let externalHoverId = null;
  let topicFocus = null;
  let freshIds = new Set();
  let markedIds = new Set();
  let panelOpen = false;
  let pointerOver = false;
  let holdUntil = 0;
  let filterSet = null;
  let idleFrames = 0;
  let dragging = false;
  let dragMoved = 0;
  let lastMx = 0, lastMy = 0;
  let rafId = null;
  let destroyed = false;

  const LANE_GAP = 24;
  const FREE_CENTER = 0.42;
  const MIN_FREE = 320;
  const STACK_TOP = 190;
  const BASE_ZOOM = 1.34;
  let layoutOffsetX = 0, layoutOffsetY = 0, fitScale = 1, laneW = 0, stacked = false;
  const root = canvasEl.closest('.atlas-root');
  function measureLane() {
    if (!root) return 0;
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
    const availW = Math.max(60, freeW * FREE_CENTER - 16);
    const availH = Math.max(60, (H - topReserve) * 0.44);
    fitScale = clamp(Math.min(availW / extent.halfW, availH / extent.halfH) / BASE_ZOOM, 0.3, 1.6);
    layoutOffsetX = stacked ? 0 : (laneW + freeW * FREE_CENTER) - W / 2;
    if (root) root.classList.toggle('atlas--stacked', stacked);
    applyRoom();
  }

  const PANEL_ROOM = 340 + 22 + 16;
  function applyRoom() {
    if (!panelOpen && !selectedId) { panXTarget = 0; focusTarget = 1; return; }
    const left = laneW, right = Math.max(left + 160, W - PANEL_ROOM);
    const natural = Math.max(1, extent.halfW * zoom * fitScale);
    panXTarget = (left + right) / 2 - (W / 2 + layoutOffsetX);
    focusTarget = clamp(((right - left) / 2 - 12) / natural, 0.55, 1);
  }
  const laneObs = new ResizeObserver(() => { computeLayout(); });
  if (root) for (const sel of ['.atlas-hero', '.atlas-legend']) { const el = root.querySelector(sel); if (el) laneObs.observe(el); }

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

  function project(px, py, pz) {
    const v = view(px - pivot.x, py - pivot.y, pz - pivot.z, yaw, pitch);
    const m = zoom * focus * fitScale;
    return {
      sx: W / 2 + layoutOffsetX + panX + v.x * m,
      sy: H / 2 + layoutOffsetY + v.y * m,
      depth: v.depth,
      scale: v.k * m,
    };
  }

  function fog(depth) {
    const near = camDist - 245;
    const far = camDist + 245;
    const floor = mood.isLight ? 0.40 : 0.46;
    return clamp((far - depth) / (far - near), floor, 1);
  }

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

  function isDim(node) {
    if (filterSet && !filterSet.has(node.mem.id)) return true;
    if (selectedId) {
      if (node.mem.id !== selectedId && !selectedRelated.has(node.mem.id)) return true;
    } else if (topicFocus) {
      if (topicFocus === 'new' ? !freshIds.has(node.mem.id) : node.mem.topic !== topicFocus) return true;
    }
    return false;
  }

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

  function drawNodes() {
    const sorted = nodes.slice().sort((a, b) => b.depth - a.depth);
    const externalNode = externalHoverId ? nodes.find(x => x.mem.id === externalHoverId) : null;
    const hoverRelated = hoveredNode && !selectedId ? new Set(hoveredNode.mem.related) : null;
    const [fr, fg_, fb] = mood.fg;

    for (const n of sorted) {
      const dim = isDim(n) && n !== externalNode;
      const f = fog(n.depth);
      const a = dim ? 0.16 : f;
      const topicHex = mood.topics[n.mem.topic] || mood.topics.you;
      const [tr, tg, tb] = hexToRgb(topicHex);
      const isSelected = n.mem.id === selectedId;
      const isHovered = hoveredNode === n || externalNode === n;

      const r = Math.max(1.7, (1.9 + n.mem.weight * 0.9) * n.scale);

      const haloR = r * 5;
      const haloGrad = ctx.createRadialGradient(n.sx, n.sy, r * 0.5, n.sx, n.sy, haloR);
      haloGrad.addColorStop(0, `rgba(${tr},${tg},${tb},${0.12 * a})`);
      haloGrad.addColorStop(1, `rgba(${tr},${tg},${tb},0)`);
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, haloR, 0, Math.PI * 2);
      ctx.fillStyle = haloGrad;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(n.sx, n.sy, r, 0, Math.PI * 2);
      if (isSelected) {
        const [acr, acg, acb] = mood.accentRgb;
        ctx.fillStyle = `rgba(${acr},${acg},${acb},${a})`;
      } else {
        ctx.fillStyle = `rgba(${tr},${tg},${tb},${a})`;
      }
      ctx.fill();

      if (!mood.isLight && !dim) {
        const sparkR = Math.max(0.5, r * 0.25);
        ctx.beginPath();
        ctx.arc(n.sx - r * 0.3, n.sy - r * 0.3, sparkR, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,255,255,${0.35 * f})`;
        ctx.fill();
      }

      if (isSelected || isHovered) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 3, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      if (n === externalNode) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 8, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.55;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      if (freshIds.has(n.mem.id)) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${fr},${fg_},${fb},${dim ? 0.1 : topicFocus === 'new' ? 0.85 : 0.4})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      if (markedIds.has(n.mem.id)) {
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = mood.accent;
        ctx.lineWidth = 1.3;
        ctx.globalAlpha = 0.9;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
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


  function drawNodeLabel(n) {
    if (!n) return;
    const text = n.mem.text.length > 48 ? n.mem.text.slice(0, 46) + '\u2026' : n.mem.text;
    const [fr, fg_, fb] = mood.fg;

    const lx = n.sx + 12;
    const ly = n.sy - 6;

    ctx.beginPath();
    ctx.moveTo(n.sx + 4, n.sy);
    ctx.lineTo(lx - 2, ly + 5);
    ctx.strokeStyle = `rgba(${fr},${fg_},${fb},0.25)`;
    ctx.lineWidth = 0.6;
    ctx.stroke();

    ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = `rgba(${fr},${fg_},${fb},0.88)`;
    ctx.fillText(text, lx, ly + 5);
  }

  let lastTs = null;
  let breathT = 0;

  function frame(ts) {
    if (destroyed) return;
    rafId = requestAnimationFrame(frame);

    const dt = lastTs === null ? 0 : Math.min(100, ts - lastTs);
    lastTs = ts;

    focus += (focusTarget - focus) * 0.07;
    panX  += (panXTarget - panX) * 0.08;

    const held = pointerOver || panelOpen || !!externalHoverId || !!topicFocus || !!hoveredNode;
    if (held) holdUntil = ts + RESUME_AFTER;
    const still = held || ts < holdUntil;
    if (!still) breathT += dt;

    if (!dragging && !selectedId && !still) {
      idleFrames++;
      if (idleFrames > IDLE_THRESHOLD) {
        yaw += 0.0011;
      }
    }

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

    drawBackground();
    drawLinks();
    drawNodes();

    if (selectedId) {
      const sel = nodes.find(n => n.mem.id === selectedId);
      if (sel) drawNodeLabel(sel);
    }
    if (externalHoverId && externalHoverId !== selectedId && (!hoveredNode || hoveredNode.mem.id !== externalHoverId)) {
      const ext = nodes.find(n => n.mem.id === externalHoverId);
      if (ext) drawNodeLabel(ext);
    }
  }

  rafId = requestAnimationFrame(frame);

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
      const hit = hitTest(mx, my);
      if (hit !== hoveredNode) {
        hoveredNode = hit;
        canvasEl.style.cursor = hit ? 'pointer' : 'grab';
        onNodeHover(hit ? hit.mem : null);
      }
    } else if (hoveredNode) {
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
      applyRoom();
      idleFrames = 0;
    },

    deselectNode() {
      selectedId = null;
      selectedRelated = new Set();
      applyRoom();
    },

    setPanelOpen(open) {
      panelOpen = !!open;
      applyRoom();
    },

    setFresh(ids) {
      freshIds = new Set(ids || []);
    },

    setMarked(ids) {
      markedIds = new Set(ids || []);
    },

    highlightNode(id) {
      externalHoverId = id || null;
      idleFrames = 0;
    },
    clearHighlight() {
      externalHoverId = null;
    },

    focusTopic(key) {
      topicFocus = key || null;
    },

    pause() {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    },

    resume() {
      if (destroyed || rafId) return;
      rafId = requestAnimationFrame(frame);
    },
  };
}
