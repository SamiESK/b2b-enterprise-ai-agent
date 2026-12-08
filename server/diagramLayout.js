'use strict';

const KINDS = ['flow', 'org', 'timeline', 'cycle', 'layers', 'matrix'];
const LIMITS = {
  flow: { min: 2, max: 8, edges: 12, perRank: 4, down: 6, groups: 4, decision: 24 },
  org: { min: 2, max: 15, depth: 4, width: 6 },
  timeline: { min: 2, max: 8 },
  cycle: { min: 3, max: 8 },
  layers: { min: 2, max: 6 },
  matrix: { min: 4, max: 4 },
};
const LABEL_MAX = 40;
const EDGE_LABEL_MAX = 30;
const DATE_MAX = 30;
const KIND_ALIAS = { orgchart: 'org', flowchart: 'flow' };
const KIND_NAME = { flow: 'a flow diagram', org: 'an org chart', timeline: 'a timeline', cycle: 'a cycle', layers: 'a layer diagram', matrix: 'a 2x2 matrix' };
const NODE_WORD = { flow: 'steps', org: 'boxes', timeline: 'dated points', cycle: 'steps', layers: 'layers', matrix: 'quadrants' };
const FLOW_TYPES = new Set(['step', 'decision', 'start', 'end']);

const _isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const _str = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '');
const _short = (s) => (s.length > 30 ? `${s.slice(0, 30)}...` : s);

function _ranks(nodes, edges) {
  const n = nodes.length;
  const idx = new Map(nodes.map((x, i) => [x.id, i]));
  const out = nodes.map(() => []);
  edges.forEach((e, k) => out[idx.get(e.from)].push([idx.get(e.to), k]));
  const state = new Array(n).fill(0);
  const back = new Set();
  const visit = (u) => {
    state[u] = 1;
    for (const [v, k] of out[u]) {
      if (state[v] === 1) back.add(k);
      else if (state[v] === 0) visit(v);
    }
    state[u] = 2;
  };
  for (let i = 0; i < n; i++) if (state[i] === 0) visit(i);
  const indeg = new Array(n).fill(0);
  edges.forEach((e, k) => { if (!back.has(k)) indeg[idx.get(e.to)]++; });
  const rank = new Array(n).fill(0);
  const queue = [];
  for (let i = 0; i < n; i++) if (!indeg[i]) queue.push(i);
  while (queue.length) {
    const u = queue.shift();
    for (const [v, k] of out[u]) {
      if (back.has(k)) continue;
      rank[v] = Math.max(rank[v], rank[u] + 1);
      if (--indeg[v] === 0) queue.push(v);
    }
  }
  return { rank, back };
}

function _tree(nodes, edges) {
  const idx = new Map(nodes.map((x, i) => [x.id, i]));
  const parent = new Array(nodes.length).fill(-1);
  const kids = nodes.map(() => []);
  for (const e of edges) {
    const p = idx.get(e.from), c = idx.get(e.to);
    if (parent[c] !== -1) return { error: `"${_short(nodes[c].label)}" has more than one box above it` };
    parent[c] = p;
    kids[p].push(c);
  }
  const level = new Array(nodes.length).fill(-1);
  const slot = new Array(nodes.length).fill(0);
  const leaves = new Array(nodes.length).fill(0);
  let next = 0, depth = 0;
  const place = (u, l) => {
    level[u] = l;
    depth = Math.max(depth, l + 1);
    if (!kids[u].length) { slot[u] = next++; leaves[u] = 1; return; }
    kids[u].forEach((c) => place(c, l + 1));
    const first = kids[u][0], last = kids[u][kids[u].length - 1];
    slot[u] = (slot[first] + slot[last]) / 2;
    leaves[u] = kids[u].reduce((s, c) => s + leaves[c], 0);
  };
  nodes.forEach((x, i) => { if (parent[i] === -1) place(i, 0); });
  if (level.some((l) => l === -1)) return { error: 'its lines go round in a loop' };
  const start = nodes.map(() => 0);
  const firstLeaf = (u) => (kids[u].length ? firstLeaf(kids[u][0]) : slot[u]);
  nodes.forEach((x, i) => { start[i] = firstLeaf(i); });
  return { parent, kids, level, slot, leaves, start, depth, width: next };
}

function checkDiagram(raw) {
  const src = _isObj(raw) ? raw : {};
  const nodes = [];
  (Array.isArray(src.nodes) ? src.nodes : []).forEach((x) => {
    const o = _isObj(x);
    const label = _str(o ? x.label : x);
    if (!label) return;
    const node = { id: _str(o && x.id != null ? x.id : label) || label, label };
    if (o) {
      const type = _str(x.type).toLowerCase();
      if (FLOW_TYPES.has(type) && type !== 'step') node.type = type;
      const date = _str(x.date);
      if (date) node.date = date;
      const parent = _str(x.parent);
      if (parent) node.parent = parent;
    }
    nodes.push(node);
  });
  const labels = nodes.map((x) => (x.date ? `${x.date}: ${x.label}` : x.label));
  const fail = (reason) => ({ ok: false, reason, labels });
  const kindRaw = _str(src.kind);
  const key = kindRaw.toLowerCase().replace(/[^a-z0-9]/g, '');
  const kind = KIND_ALIAS[key] || key;
  if (!KINDS.includes(kind)) return fail(kindRaw ? `"${_short(kindRaw)}" is not one of the diagram kinds (${KINDS.join(', ')})` : 'it names no diagram kind');
  const lim = LIMITS[kind];
  if (nodes.length < lim.min || nodes.length > lim.max) {
    const range = lim.min === lim.max ? `exactly ${lim.min}` : `${lim.min} to ${lim.max}`;
    return fail(`${KIND_NAME[kind]} holds ${range} ${NODE_WORD[kind]} and ${nodes.length} ${nodes.length === 1 ? 'was' : 'were'} given`);
  }
  const long = nodes.find((x) => x.label.length > LABEL_MAX);
  if (long) return fail(`the label "${_short(long.label)}" is longer than ${LABEL_MAX} characters`);
  const ask = kind === 'flow' && nodes.find((x) => x.type === 'decision' && x.label.length > lim.decision);
  if (ask) return fail(`the decision "${_short(ask.label)}" is longer than ${lim.decision} characters`);
  const longDate = nodes.find((x) => x.date && x.date.length > DATE_MAX);
  if (longDate) return fail(`the date "${_short(longDate.date)}" is longer than ${DATE_MAX} characters`);
  const ids = new Map();
  for (const x of nodes) {
    if (ids.has(x.id)) return fail(`two boxes share the id "${_short(x.id)}"`);
    ids.set(x.id, x);
  }
  const byLabel = new Map(nodes.map((x) => [x.label, x]));
  const ref = (v) => { const s = _str(v); return ids.get(s) || byLabel.get(s) || null; };
  const out = { kind, nodes: nodes.map(({ parent, ...x }) => x) };

  if (kind === 'flow' || kind === 'org') {
    const edges = [];
    const list = Array.isArray(src.edges) ? src.edges : [];
    for (const e of list) {
      if (!_isObj(e)) continue;
      const a = ref(e.from), b = ref(e.to);
      if (!a || !b) return fail(`a line points to "${_short(_str(a ? e.to : e.from))}", which is not one of its boxes`);
      if (a === b) return fail(`a line goes from "${_short(a.label)}" to itself`);
      const label = _str(e.label);
      if (label.length > EDGE_LABEL_MAX) return fail(`the line label "${_short(label)}" is longer than ${EDGE_LABEL_MAX} characters`);
      edges.push(label ? { from: a.id, to: b.id, label } : { from: a.id, to: b.id });
    }
    if (kind === 'org') {
      for (const x of nodes) {
        if (!x.parent) continue;
        const p = ref(x.parent);
        if (!p) return fail(`"${_short(x.label)}" names "${_short(x.parent)}" above it, which is not one of its boxes`);
        if (p === x) return fail(`"${_short(x.label)}" names itself above it`);
        if (!edges.some((e) => e.from === p.id && e.to === x.id)) edges.push({ from: p.id, to: x.id });
      }
      const t = _tree(out.nodes, edges);
      if (t.error) return fail(t.error);
      if (t.depth > lim.depth) return fail(`an org chart holds at most ${lim.depth} levels and this one has ${t.depth}`);
      if (t.width > lim.width) return fail(`an org chart holds at most ${lim.width} boxes side by side and this one needs ${t.width}`);
      out.edges = edges;
      return { ok: true, diagram: out, labels };
    }
    if (!edges.length) for (let i = 1; i < nodes.length; i++) edges.push({ from: nodes[i - 1].id, to: nodes[i].id });
    if (edges.length > lim.edges) return fail(`a flow diagram holds at most ${lim.edges} lines and ${edges.length} were given`);
    out.edges = edges;
    const { rank } = _ranks(out.nodes, edges);
    const per = {};
    rank.forEach((r) => { per[r] = (per[r] || 0) + 1; });
    const widest = Math.max(...Object.values(per));
    if (widest > lim.perRank) return fail(`a flow diagram holds at most ${lim.perRank} steps side by side and this one needs ${widest}`);
    if (_str(src.direction).toLowerCase() === 'down') {
      const steps = Math.max(...rank) + 1;
      if (steps > lim.down) return fail(`a flow diagram that runs down holds at most ${lim.down} steps in a line and this one needs ${steps}`);
      out.direction = 'down';
    }
    const groups = [];
    for (const g of Array.isArray(src.groups) ? src.groups : []) {
      if (!_isObj(g)) continue;
      const label = _str(g.label);
      const members = [];
      for (const m of Array.isArray(g.nodes) ? g.nodes : []) {
        const x = ref(m);
        if (!x) return fail(`a group names "${_short(_str(m))}", which is not one of its boxes`);
        if (!members.includes(x.id)) members.push(x.id);
      }
      if (!members.length) continue;
      if (label.length > LABEL_MAX) return fail(`the group label "${_short(label)}" is longer than ${LABEL_MAX} characters`);
      groups.push({ label, nodes: members });
    }
    if (groups.length > lim.groups) return fail(`a flow diagram holds at most ${lim.groups} groups and ${groups.length} were given`);
    if (groups.length) out.groups = groups;
    return { ok: true, diagram: out, labels };
  }
  if (kind === 'matrix' && _isObj(src.axes)) {
    const axes = {};
    for (const k of ['x', 'y']) {
      const s = _str(src.axes[k]);
      if (s.length > LABEL_MAX) return fail(`the axis label "${_short(s)}" is longer than ${LABEL_MAX} characters`);
      if (s) axes[k] = s;
    }
    if (Object.keys(axes).length) out.axes = axes;
  }
  return { ok: true, diagram: out, labels };
}

function diagramNote(reason, where) {
  return `The diagram${where ? ` ${where}` : ''} is a plain list in the file, because ${reason}.`;
}

function fitFont(text, w, h, max = 16, min = 8) {
  const words = String(text).split(' ');
  for (let s = max; s > min; s--) {
    const per = Math.max(3, Math.floor((w * 72) / (s * 0.55)));
    let lines = 1, used = 0;
    for (const word of words) {
      const len = word.length;
      if (len > per) { lines += Math.ceil(len / per) - (used ? 0 : 1); used = len % per; continue; }
      if (used && used + 1 + len > per) { lines++; used = len; } else used += (used ? 1 : 0) + len;
    }
    if (lines * s * 1.2 <= h * 72) return s;
  }
  return min;
}

const _SHAPE_ROOM = { rect: 1, roundRect: 0.94, ellipse: 0.72, diamond: 0.5 };
const _MARGIN = { diamond: 1 };
const PAD = 0.08;

function textRoom(b) {
  const k = _SHAPE_ROOM[b.shape] || 1, pad = ((_MARGIN[b.shape] || 3) / 72) * 2;
  return { w: Math.max(0.05, b.w * k - pad), h: Math.max(0.05, b.h * k - pad) };
}

function _box(label, shape, role, x, y, w, h, max = 16) {
  const r = textRoom({ shape, w, h });
  return { label, shape, role, x, y, w, h, size: fitFont(label, r.w, r.h, max) };
}

function _clip(b, dx, dy) {
  const hw = b.w / 2, hh = b.h / 2;
  if (!dx && !dy) return { x: b.x + hw, y: b.y + hh };
  let t;
  if (b.shape === 'ellipse') t = 1 / Math.sqrt((dx / hw) ** 2 + (dy / hh) ** 2);
  else if (b.shape === 'diamond') t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  else t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  return { x: b.x + hw + dx * t, y: b.y + hh + dy * t };
}

function _link(a, b) {
  const dx = (b.x + b.w / 2) - (a.x + a.w / 2), dy = (b.y + b.h / 2) - (a.y + a.h / 2);
  const p = _clip(a, dx, dy), q = _clip(b, -dx, -dy);
  return { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
}

function _flow(d, a) {
  const { rank, back } = _ranks(d.nodes, d.edges);
  const horiz = d.direction !== 'down';
  const R = Math.max(...rank) + 1;
  const per = new Array(R).fill(0);
  const pos = rank.map((r) => per[r]++);
  const most = Math.max(...per);
  const lane = back.size ? 0.45 : 0;
  const top = d.groups ? 0.3 : 0;
  const mainLen = horiz ? a.w : a.h;
  const crossLen = (horiz ? a.h : a.w) - lane - top;
  const slotM = mainLen / R, slotC = crossLen / most;
  const bm = horiz ? Math.min(2.6, slotM * 0.78) : Math.min(1.0, slotM * 0.7);
  const bc = horiz ? Math.min(1.3, slotC * 0.75) : Math.min(2.8, slotC * 0.8);
  const dm = Math.min(slotM * 0.92, bm * (horiz ? 1.25 : 1.45)), dc = Math.min(slotC * 0.92, bc * (horiz ? 1.45 : 1.25));
  const boxes = d.nodes.map((n, i) => {
    const m = slotM * (rank[i] + 0.5);
    const c = top + slotC * (pos[i] + 0.5 + (most - per[rank[i]]) / 2);
    const m1 = n.type === 'decision' ? dm : bm, c1 = n.type === 'decision' ? dc : bc;
    const w = horiz ? m1 : c1, h = horiz ? c1 : m1;
    const cx = horiz ? a.x + m : a.x + c, cy = horiz ? a.y + c : a.y + m;
    const shape = n.type === 'decision' ? 'diamond' : n.type ? 'ellipse' : 'roundRect';
    return _box(n.label, shape, n.type === 'decision' ? 'alt' : 'main', cx - w / 2, cy - h / 2, w, h);
  });
  const idx = new Map(d.nodes.map((n, i) => [n.id, i]));
  const lines = [], texts = [];
  d.edges.forEach((e, k) => {
    const s = boxes[idx.get(e.from)], t = boxes[idx.get(e.to)];
    let mid;
    if (back.has(k)) {
      if (horiz) {
        const ly = a.y + a.h - lane / 2;
        const sx = s.x + s.w / 2, tx = t.x + t.w / 2;
        lines.push({ x1: sx, y1: s.y + s.h, x2: sx, y2: ly }, { x1: sx, y1: ly, x2: tx, y2: ly }, { x1: tx, y1: ly, x2: tx, y2: t.y + t.h, arrow: true });
        mid = { x: (sx + tx) / 2, y: ly };
      } else {
        const lx = a.x + a.w - lane / 2;
        const sy = s.y + s.h / 2, ty = t.y + t.h / 2;
        lines.push({ x1: s.x + s.w, y1: sy, x2: lx, y2: sy }, { x1: lx, y1: sy, x2: lx, y2: ty }, { x1: lx, y1: ty, x2: t.x + t.w, y2: ty, arrow: true });
        mid = { x: lx, y: (sy + ty) / 2 };
      }
    } else {
      const l = _link(s, t);
      lines.push({ ...l, arrow: true });
      mid = { x: (l.x1 + l.x2) / 2, y: (l.y1 + l.y2) / 2 };
    }
    if (e.label) {
      const w = Math.min(1.4, Math.max(0.5, e.label.length * 0.08 + 0.2)), h = 0.28;
      texts.push({ text: e.label, x: Math.min(a.x + a.w - w, Math.max(a.x, mid.x - w / 2)), y: Math.min(a.y + a.h - h, Math.max(a.y, mid.y - h / 2)), w, h, size: fitFont(e.label, w - 0.05, h, 10), fill: true });
    }
  });
  const groups = (d.groups || []).map((g) => {
    const members = g.nodes.map((id) => boxes[idx.get(id)]);
    const x1 = Math.max(a.x, Math.min(...members.map((b) => b.x)) - 0.12);
    const y1 = Math.max(a.y, Math.min(...members.map((b) => b.y)) - 0.3);
    const x2 = Math.min(a.x + a.w, Math.max(...members.map((b) => b.x + b.w)) + 0.12);
    const y2 = Math.min(a.y + a.h, Math.max(...members.map((b) => b.y + b.h)) + 0.12);
    return { label: g.label, x: x1, y: y1, w: x2 - x1, h: y2 - y1, size: 9 };
  });
  return { boxes, lines, texts, groups };
}

function _org(d, a) {
  const t = _tree(d.nodes, d.edges);
  const slotW = a.w / t.width, levelH = a.h / t.depth;
  const w = Math.min(2.4, slotW * 0.88), h = Math.min(1.0, levelH * 0.7);
  const boxes = d.nodes.map((n, i) => {
    const cx = a.x + slotW * (t.slot[i] + 0.5), cy = a.y + levelH * (t.level[i] + 0.5);
    return _box(n.label, t.level[i] ? 'rect' : 'roundRect', t.level[i] ? 'soft' : 'main', cx - w / 2, cy - h / 2, w, h, 14);
  });
  const lines = [];
  t.kids.forEach((kids, p) => {
    if (!kids.length) return;
    const pb = boxes[p];
    const px = pb.x + pb.w / 2, bus = pb.y + pb.h + (levelH - h) / 2;
    lines.push({ x1: px, y1: pb.y + pb.h, x2: px, y2: bus });
    const xs = kids.map((c) => boxes[c].x + boxes[c].w / 2);
    if (kids.length > 1) lines.push({ x1: Math.min(...xs), y1: bus, x2: Math.max(...xs), y2: bus });
    kids.forEach((c, j) => lines.push({ x1: xs[j], y1: bus, x2: xs[j], y2: boxes[c].y, arrow: true }));
  });
  return { boxes, lines, texts: [], groups: [] };
}

function _timeline(d, a) {
  const n = d.nodes.length;
  const slot = a.w / n;
  const dateH = Math.min(0.5, a.h * 0.16);
  const axisY = a.y + dateH + 0.25;
  const lines = [{ x1: a.x, y1: axisY, x2: a.x + a.w, y2: axisY, arrow: true }];
  const boxes = [], texts = [];
  const lh = Math.max(0.3, Math.min(1.8, a.y + a.h - axisY - 0.3));
  d.nodes.forEach((x, i) => {
    const cx = a.x + slot * (i + 0.5);
    boxes.push({ label: '', shape: 'ellipse', role: 'main', x: cx - 0.11, y: axisY - 0.11, w: 0.22, h: 0.22, size: 8 });
    const w = slot * 0.9;
    if (x.date) texts.push({ text: x.date, x: cx - w / 2, y: a.y, w, h: dateH, size: fitFont(x.date, w - PAD * 2, dateH, 14), bold: true, accent: true, align: 'center', valign: 'bottom' });
    boxes.push(_box(x.label, 'roundRect', 'soft', cx - w / 2, axisY + 0.3, w, lh, 14));
  });
  return { boxes, lines, texts, groups: [] };
}

function _cycle(d, a) {
  const n = d.nodes.length;
  const bw = Math.min(2.2, a.w * 0.22), bh = Math.min(1.0, a.h * 0.2);
  const rx = (a.w - bw) / 2, ry = (a.h - bh) / 2;
  const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
  const boxes = d.nodes.map((x, i) => {
    const ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
    return _box(x.label, 'roundRect', i ? 'main' : 'alt', cx + rx * Math.cos(ang) - bw / 2, cy + ry * Math.sin(ang) - bh / 2, bw, bh, 14);
  });
  const lines = boxes.map((b, i) => ({ ..._link(b, boxes[(i + 1) % n]), arrow: true }));
  return { boxes, lines, texts: [], groups: [] };
}

function _layers(d, a) {
  const n = d.nodes.length, gap = 0.08;
  const h = (a.h - gap * (n - 1)) / n;
  const boxes = d.nodes.map((x, i) => ({ ..._box(x.label, 'rect', `band${i}`, a.x, a.y + i * (h + gap), a.w, h, 18), band: i / Math.max(1, n - 1) }));
  return { boxes, lines: [], texts: [], groups: [] };
}

function _matrix(d, a) {
  const ax = d.axes || {};
  const left = 0.5, bottom = 0.5, gap = 0.1;
  const gx = a.x + left, gy = a.y, gw = a.w - left, gh = a.h - bottom;
  const w = (gw - gap) / 2, h = (gh - gap) / 2;
  const boxes = d.nodes.map((x, i) => _box(x.label, 'rect', i === 1 ? 'main' : 'soft', gx + (i % 2) * (w + gap), gy + Math.floor(i / 2) * (h + gap), w, h, 18));
  const lines = [
    { x1: gx - 0.12, y1: gy + gh, x2: gx - 0.12, y2: gy, arrow: true },
    { x1: gx - 0.12, y1: gy + gh + 0.12, x2: gx + gw, y2: gy + gh + 0.12, arrow: true },
  ];
  const texts = [];
  if (ax.y) texts.push({ text: ax.y, x: a.x, y: gy, w: left - 0.17, h: gh, size: fitFont(ax.y, gh, left - 0.17, 12), vert: 'vert270', align: 'center' });
  if (ax.x) texts.push({ text: ax.x, x: gx, y: gy + gh + 0.16, w: gw, h: 0.32, size: fitFont(ax.x, gw, 0.32, 12), align: 'center' });
  return { boxes, lines, texts, groups: [] };
}

const _LAYOUT = { flow: _flow, org: _org, timeline: _timeline, cycle: _cycle, layers: _layers, matrix: _matrix };

function layoutDiagram(d, area) {
  return _LAYOUT[d.kind](d, area);
}

const _hex = (v, f) => (typeof v === 'string' && /^[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : f);
function _mix(hex, to, t) {
  const p = (h, i) => parseInt(h.slice(i, i + 2), 16);
  return [0, 2, 4].map((i) => Math.round(p(hex, i) + (p(to, i) - p(hex, i)) * t).toString(16).padStart(2, '0')).join('').toUpperCase();
}
function _ink(hex) {
  const p = (i) => parseInt(hex.slice(i, i + 2), 16);
  return (0.299 * p(0) + 0.587 * p(2) + 0.114 * p(4)) > 150 ? '1F2937' : 'FFFFFF';
}

function _palette(colors) {
  const c = colors || {};
  const accent = _hex(c.accent, '2F5D8A');
  const text = _hex(c.text, '1F2937');
  const bg = _hex(c.background, 'FFFFFF');
  const alt = _hex(Array.isArray(c.chart) && c.chart[1], _mix(accent, '000000', 0.3));
  const soft = _mix(accent, 'FFFFFF', 0.86);
  const fill = (role, band) => {
    if (role === 'main') return accent;
    if (role === 'alt') return alt;
    if (role === 'soft') return soft;
    return _mix(accent, 'FFFFFF', 0.75 * (band || 0));
  };
  return { accent, text, bg, alt, soft, muted: _hex(c.muted, '6B7280'), fill, ink: (role, band) => (role === 'soft' ? text : _ink(fill(role, band))) };
}

function _line(l) {
  return { x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x2 - l.x1), h: Math.abs(l.y2 - l.y1), flipH: l.x2 < l.x1, flipV: l.y2 < l.y1 };
}

function drawPptDiagram(slide, raw, theme, area) {
  const c = checkDiagram(raw);
  if (!c.ok) return null;
  const L = layoutDiagram(c.diagram, area);
  const P = _palette(theme.colors);
  const font = (theme.fonts && theme.fonts.body) || 'Calibri';
  for (const g of L.groups) {
    slide.addText(g.label || '', { shape: 'roundRect', x: g.x, y: g.y, w: g.w, h: g.h, rectRadius: 0.08, fill: { color: _mix(P.soft, 'FFFFFF', 0.5) }, line: { color: P.muted, width: 1, dashType: 'dash' }, fontFace: font, fontSize: g.size, color: P.muted, align: 'left', valign: 'top', margin: 3 });
  }
  for (const l of L.lines) {
    const g = _line(l);
    slide.addShape('line', { ...g, line: { color: P.muted, width: 1.5, ...(l.arrow ? { endArrowType: 'triangle' } : {}) } });
  }
  for (const b of L.boxes) {
    const fill = P.fill(b.role, b.band);
    slide.addText(b.label, { shape: b.shape, x: b.x, y: b.y, w: b.w, h: b.h, ...(b.shape === 'roundRect' ? { rectRadius: Math.min(0.12, b.h / 4) } : {}), fill: { color: fill }, line: { color: b.role === 'soft' ? P.accent : fill, width: 1 }, fontFace: font, fontSize: b.size, color: P.ink(b.role, b.band), align: 'center', valign: 'middle', margin: _MARGIN[b.shape] || 3 });
  }
  for (const t of L.texts) {
    slide.addText(t.text, { x: t.x, y: t.y, w: t.w, h: t.h, fontFace: font, fontSize: t.size, bold: !!t.bold, color: t.accent ? P.accent : P.text, align: t.align || 'center', valign: t.valign || 'middle', margin: 1, ...(t.fill ? { fill: { color: P.bg } } : {}), ...(t.vert ? { vert: t.vert } : {}) });
  }
  return L;
}

function docxDiagram(docx, raw, colors) {
  const c = checkDiagram(raw);
  if (!c.ok) return [];
  const d = c.diagram;
  const { Table, TableRow, TableCell, Paragraph, TextRun, WidthType, BorderStyle, AlignmentType, VerticalAlign, TextDirection } = docx;
  const P = _palette(colors);
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const thin = { style: BorderStyle.SINGLE, size: 4, color: 'FFFFFF' };
  const noBorders = { top: none, bottom: none, left: none, right: none };
  const para = (text, o = {}) => new Paragraph({ alignment: o.align || AlignmentType.CENTER, spacing: { before: 40, after: 40 }, children: [new TextRun({ text, bold: !!o.bold, italics: !!o.italic, size: o.size || 20, color: o.color || P.text })] });
  const cell = (text, o = {}) => new TableCell({
    children: [para(text, o)],
    verticalAlign: VerticalAlign.CENTER,
    borders: o.borders || (o.fill ? { top: thin, bottom: thin, left: thin, right: thin } : noBorders),
    ...(o.fill ? { shading: { fill: o.fill } } : {}),
    ...(o.span > 1 ? { columnSpan: o.span } : {}),
    ...(o.rowSpan > 1 ? { rowSpan: o.rowSpan } : {}),
    ...(o.dir ? { textDirection: o.dir } : {}),
    ...(o.width ? { width: { size: o.width, type: WidthType.DXA } } : {}),
  });
  const box = (text, role, band, o = {}) => cell(text, { ...o, fill: P.fill(role, band), color: P.ink(role, band), bold: role !== 'soft' });
  const arrow = (text, o = {}) => cell(text, { ...o, color: P.muted, size: 18 });
  const even = (n, total = 9000) => new Array(n).fill(Math.round(total / n));
  const table = (rows, widths, center = false) => new Table({
    width: { size: widths.reduce((s, w) => s + w, 0), type: WidthType.DXA },
    columnWidths: widths,
    ...(center ? { alignment: AlignmentType.CENTER } : {}),
    rows: rows.map((children) => new TableRow({ children })),
  });
  const kind = d.kind;
  const byId = new Map(d.nodes.map((n) => [n.id, n]));

  if (kind === 'flow' || kind === 'cycle') {
    const edges = kind === 'cycle' ? d.nodes.map((n, i) => ({ from: n.id, to: d.nodes[(i + 1) % d.nodes.length].id })) : d.edges;
    const groupOf = new Map();
    (d.groups || []).forEach((g) => g.nodes.forEach((id) => { if (!groupOf.has(id)) groupOf.set(id, g); }));
    const shown = new Set();
    const rows = [];
    d.nodes.forEach((n, i) => {
      const g = groupOf.get(n.id);
      if (g && g.label && !shown.has(g)) { shown.add(g); rows.push([cell(g.label, { italic: true, color: P.muted, size: 18 })]); }
      rows.push([box(n.label, n.type === 'decision' ? 'alt' : 'main')]);
      const outs = edges.filter((e) => e.from === n.id);
      const next = d.nodes[i + 1];
      const words = outs.map((e) => {
        if (kind === 'cycle' && !next) return `↻ back to ${byId.get(e.to).label}`;
        if (next && e.to === next.id && !e.label) return '↓';
        return `→ ${e.label ? `${e.label}: ` : ''}${byId.get(e.to).label}`;
      });
      if (words.length) rows.push([arrow(words.join('     '))]);
    });
    return [table(rows, [5400], true)];
  }
  if (kind === 'org') {
    const t = _tree(d.nodes, d.edges);
    const rows = [];
    for (let l = 0; l < t.depth; l++) {
      const boxes = [], arrows = [];
      for (let col = 0; col < t.width;) {
        const i = d.nodes.findIndex((_, k) => t.level[k] === l && t.start[k] === col);
        if (i === -1) { boxes.push(cell('')); arrows.push(cell('')); col++; continue; }
        const span = t.leaves[i];
        boxes.push(box(d.nodes[i].label, l ? 'soft' : 'main', 0, { span }));
        arrows.push(t.kids[i].length ? arrow('↓', { span }) : cell('', { span }));
        col += span;
      }
      rows.push(boxes);
      if (l < t.depth - 1) rows.push(arrows);
    }
    return [table(rows, even(t.width))];
  }
  if (kind === 'timeline') {
    const line = { style: BorderStyle.SINGLE, size: 18, color: P.accent };
    const dates = d.nodes.map((n) => cell(n.date || '', { bold: true, color: P.accent, borders: { top: none, left: none, right: none, bottom: line } }));
    const labels = d.nodes.map((n) => box(n.label, 'soft'));
    const end = cell('▶', { color: P.accent, size: 16, borders: { top: none, left: none, right: none, bottom: line } });
    return [table([[...dates, end], [...labels, cell('')]], [...even(d.nodes.length, 8600), 400])];
  }
  if (kind === 'layers') {
    const n = d.nodes.length;
    return [table(d.nodes.map((x, i) => [box(x.label, `band${i}`, i / Math.max(1, n - 1))]), [9000])];
  }
  const ax = d.axes || {};
  const q = d.nodes.map((x, i) => box(x.label, i === 1 ? 'main' : 'soft'));
  const side = ax.y ? [cell(`${ax.y} →`, { rowSpan: 2, dir: TextDirection.BOTTOM_TO_TOP_LEFT_TO_RIGHT, color: P.muted, width: 600 })] : [];
  const rows = [[...side, q[0], q[1]], [q[2], q[3]]];
  if (ax.x) rows.push([...(ax.y ? [cell('')] : []), cell(`${ax.x} →`, { span: 2, color: P.muted })]);
  return [table(rows, ax.y ? [600, 4200, 4200] : even(2))];
}

module.exports = { KINDS, LIMITS, LABEL_MAX, checkDiagram, diagramNote, layoutDiagram, drawPptDiagram, docxDiagram, fitFont, textRoom };
