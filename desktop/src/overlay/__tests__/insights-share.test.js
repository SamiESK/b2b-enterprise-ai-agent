import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInsightsModel, dayKey } from '../insights-model.js';
import { shareFacts, drawShareCard, cardSize, qrMatrix, SCALE, QR_URL } from '../insights-share.js';

// Insights → Share (2026-10-22): the Share button makes a receipt of your
// year to copy, save or send: what you did item by item, the totals, and a QR
// code that opens tryquickmind.com. It is made to leave the computer, so what
// may be on it is decided in one place (shareFacts) and is counts only: never
// anything the user said or wrote, and never an app's name. The main process
// takes a PNG and nothing else (ipc/share.js).

const require = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

const NOW = new Date(2026, 9, 22, 15, 0);
const PRIVATE = ['Tell Dana the merger slipped', 'can you make this shorter', 'kubernetes', 'Secret Project Gmail', 'Visual Studio Code', 'roadmap'];

function busyModel() {
  const dailyCounts = {}, dailyKinds = {}, dailySpoken = {};
  for (let i = 0; i < 40; i++) {
    const k = dayKey(new Date(2026, 8, 1 + i, 12));
    dailyCounts[k] = 6; dailyKinds[k] = { rewrite: 4, reply: 2 }; dailySpoken[k] = 120;
  }
  const stats = {
    firstUseDate: new Date(2026, 8, 1, 9).getTime(), allTime: 240, intentCounts: { rewrite: 160, reply: 80 },
    dailyCounts, dailyKinds, dailySpoken, spokenWords: 4800, avgWpm: 150, wordsProcessed: 9000,
    phrases: { 'can you make this shorter': { n: 30, intent: 'rewrite', text: 'can you make this shorter' } },
    wordCounts: { kubernetes: 40, roadmap: 22 }, vocab: ['kubernetes'],
    appWords: { 'Secret Project Gmail': 900, 'Visual Studio Code': 400 }, appCmds: { 'Visual Studio Code': 50 },
    history: [{ command: 'Tell Dana the merger slipped', intent: 'dictation', timestamp: NOW.getTime() - 3600e3, app: 'Secret Project Gmail' }],
  };
  return buildInsightsModel({
    stats, now: NOW,
    conversations: [{ timestamp: NOW.getTime() - 86400e3, messageCount: 4 }],
    meetings: [{ started_at: new Date(2026, 9, 1).toISOString(), duration_seconds: 3600, action_items: [{}] }],
    memories: [],
  });
}

// A 2D context that keeps every string it is asked to draw, counts the
// squares it fills (the QR code's modules among them) and notes every setting
// it is given (a shadow would be one).
function recordingContext() {
  const drawn = [];
  const settings = new Set();
  let squares = 0;
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'fillText') return (s) => drawn.push(String(s));
      if (k === 'fillRect') return () => { squares++; };
      if (k === 'measureText') return (s) => ({ width: String(s).length * 12 });
      if (k in t) return t[k];
      return () => {};
    },
    set(t, k, v) { t[k] = v; settings.add(k); return true; },
  });
  return { ctx, drawn, settings, squares: () => squares };
}

describe('the receipt (insights-share.js)', () => {
  it('holds counts only: nothing said or written, no app names', () => {
    const m = busyModel();
    // The model itself has them (the page shows them to you)...
    expect(JSON.stringify(m)).toContain('Tell Dana the merger slipped');
    // ...the receipt does not.
    const f = shareFacts(m, { name: 'Alex Rivera', showName: true });
    const json = JSON.stringify(f);
    for (const s of PRIVATE) expect(json).not.toContain(s);
    expect(f.items).toEqual([
      { qty: '160', item: 'REWRITES' },
      { qty: '80', item: 'REPLIES DRAFTED' },
      { qty: '4,800', item: 'WORDS DICTATED' },
      { qty: '1', item: 'MEETING CAPTURED' },
      { qty: '1', item: 'CONVERSATION' },
    ]);
    expect(f.totals).toEqual([
      { label: 'COMMANDS', value: '240' },
      { label: 'DAYS USED', value: '40' },
      { label: 'LONGEST STREAK', value: '40 DAYS' },
      { label: 'BUSIEST DAY', value: 'TUE SEP 1' },
    ]);
    expect(f).toMatchObject({ range: 'SEP 1 – OCT 22, 2026', day: 'DAY 52', saved: '1.5 H', profile: 'THE REFINER', url: 'https://tryquickmind.com' });
  });

  it('draws only what the facts hold, and the QR code square by square', () => {
    const f = shareFacts(busyModel(), { name: 'Alex Rivera', showName: true });
    const qr = qrMatrix(f.url);
    const { ctx, drawn, squares } = recordingContext();
    drawShareCard(ctx, f, { qr });
    const allowed = new Set([
      'QuickMind', 'YEAR IN WORDS', 'QTY', 'ITEM', 'TIME SAVED BY TALKING', 'THANK YOU FOR TALKING, NOT TYPING', 'SCAN TO TRY QUICKMIND', 'TRYQUICKMIND.COM',
      `${f.who} · ${f.range}`, f.day, f.saved, `PROFILE: ${f.profile}`,
      ...f.items.flatMap((i) => [i.qty, i.item]), ...f.totals.flatMap((t) => [t.label, t.value]),
    ]);
    expect(drawn.length).toBeGreaterThan(20);
    for (const s of drawn) expect(allowed.has(s), s).toBe(true);
    for (const s of PRIVATE) expect(drawn.join('\n')).not.toContain(s);
    let dark = 0;
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.dark(x, y)) dark++;
    expect(squares()).toBe(dark);   // every dark module, and nothing else
  });

  it('the picture is the receipt alone: no ground, no shadow, sized to the slip', () => {
    const f = shareFacts(busyModel());
    const qr = qrMatrix(f.url);
    const { ctx, settings, squares } = recordingContext();
    drawShareCard(ctx, f, { qr });
    let dark = 0;
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.dark(x, y)) dark++;
    expect(squares()).toBe(dark);                       // no fill behind the slip
    expect(settings.has('shadowBlur') || settings.has('shadowColor')).toBe(false);
    const size = cardSize(f, qr);
    expect(SCALE).toBe(2);
    expect(size.w).toBe(1280);                          // the slip's 640, twice over
    // a longer receipt is a taller picture, never a smaller one
    const short = shareFacts(buildInsightsModel({
      stats: { firstUseDate: NOW.getTime() - 3600e3, allTime: 1, intentCounts: { general: 1 }, dailyCounts: { [dayKey(NOW)]: 1 }, dailyKinds: { [dayKey(NOW)]: { general: 1 } } },
      now: NOW,
    }));
    expect(cardSize(short).w).toBe(1280);
    expect(cardSize(short).h).toBeLessThan(size.h);
    expect(read('css/overlay/27-insights.css')).not.toMatch(/\.qi-share__card \{[^}]*background/);
  });

  it('the QR code is a real one, for the site', () => {
    expect(QR_URL).toBe('https://tryquickmind.com');
    const qr = qrMatrix();
    expect(qr.size).toBe(25);   // version 2: big modules, easy to scan from a screen
    // the three finder squares in their corners
    for (const [ox, oy] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]]) {
      for (let i = 0; i < 7; i++) {
        expect(qr.dark(ox + i, oy)).toBe(true);
        expect(qr.dark(ox + i, oy + 6)).toBe(true);
      }
    }
  });

  it('your first name only, and only when you turn it on', () => {
    const m = busyModel();
    expect(shareFacts(m, { name: 'Alex Rivera' })).toMatchObject({ who: '', title: 'My year in words' });
    expect(shareFacts(m, { name: 'Alex Rivera', showName: true })).toMatchObject({ who: 'ALEX', title: "Alex's year in words" });
    expect(JSON.stringify(shareFacts(m, { name: 'Alex Rivera', showName: true }))).not.toMatch(/Rivera/i);
    expect(shareFacts(m, { name: '', showName: true }).who).toBe('');
  });

  it('day one: what there is so far, and no one-day "streak"', () => {
    const m = buildInsightsModel({
      stats: { firstUseDate: NOW.getTime() - 3600e3, allTime: 1, intentCounts: { general: 1 }, dailyCounts: { [dayKey(NOW)]: 1 }, dailyKinds: { [dayKey(NOW)]: { general: 1 } } },
      conversations: [{ timestamp: NOW.getTime() - 60e3, messageCount: 2 }], now: NOW,
    });
    const f = shareFacts(m);
    expect(f).toMatchObject({ day: 'DAY ONE', range: 'OCT 22, 2026', saved: null, profile: null });
    expect(f.items).toEqual([{ qty: '1', item: 'OTHER REQUEST' }, { qty: '1', item: 'CONVERSATION' }]);
    expect(f.totals.map((t) => t.label)).toEqual(['COMMANDS', 'DAYS USED', 'BUSIEST DAY']);
  });
});

describe('what the main process takes (ipc/share.js)', () => {
  const { pngBuffer, cardFileName } = require(path.join(DESKTOP, 'ipc/share.js'));
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

  it('a PNG of a sane size, and nothing else', () => {
    expect(pngBuffer(PNG)).toBeInstanceOf(Buffer);
    expect(pngBuffer(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0]))).toBeNull();   // a JPEG
    expect(pngBuffer('iVBORw0KGgo=')).toBeNull();                                          // a string
    expect(pngBuffer(PNG.slice(0, 8))).toBeNull();                                         // a signature alone
    const big = new Uint8Array(15 * 1024 * 1024 + 1); big.set(PNG);
    expect(pngBuffer(big)).toBeNull();
  });

  it('the file name: no path, no odd characters, always .png', () => {
    expect(cardFileName("QuickMind - Alex's year in words")).toBe("QuickMind - Alex's year in words.png");
    expect(cardFileName('../../etc/passwd')).toBe('.._.._etc_passwd.png');
    expect(cardFileName('a:b*c?d"e<f>g|h')).toBe('a_b_c_d_e_f_g_h.png');
    expect(cardFileName('')).toBe('QuickMind.png');
  });

  it('wiring: the Mac share menu only on a Mac, PNG saves, the bridge, the button', () => {
    const src = read('ipc/share.js');
    const menu = src.slice(src.indexOf("'share:menu'"));
    expect(menu.indexOf("process.platform !== 'darwin'")).toBeLessThan(menu.indexOf('new ShareMenu'));
    expect(src).toMatch(/filters: \[\{ name: 'PNG image', extensions: \['png'\] \}\]/);
    expect(src).toMatch(/clipboard\.writeImage\(img\)/);
    const preload = read('preload.js');
    for (const [fn, ch] of [['shareCopyImage', 'share:copy-image'], ['shareSaveImage', 'share:save-image'], ['shareMenu', 'share:menu']]) {
      expect(preload).toMatch(new RegExp(`${fn}:\\s*\\([^)]*\\)\\s*=> ipcRenderer\\.invoke\\('${ch}'`));
    }
    expect(read('main.js')).toMatch(/require\('\.\/ipc\/share'\)[\s\S]*ipcShare\.register\(\)/);
    // the button, and the account menu's Share your year, both through shareYear()
    const ins = read('src/overlay/insights.js');
    expect(ins).toMatch(/\.qm-ins__share'\)\?\.addEventListener\('click', shareYear\);/);
    expect(ins).toMatch(/export function shareYear\(\) \{\s*openShare\(/);
  });
});
