'use strict';


const { screen, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const state = require('./appState');
const { getVisibleWindows } = require('./winEnum');

let _helperDpiCapture = null;
async function _helperTakesPhysical(_uia) {
  if (_helperDpiCapture !== null) return _helperDpiCapture;
  let out = null;
  try { out = await _uia.run('caps', [], { timeout: 3000, maxBuffer: 1024 }); } catch { out = null; }
  if (out === null || out === undefined) return false;
  _helperDpiCapture = /(^|\n)dpi-capture(\n|$)/.test(String(out));
  return _helperDpiCapture;
}
function _toPhysicalRect(r) {
  try {
    if (typeof screen.dipToScreenRect === 'function') {
      const p = screen.dipToScreenRect(null, { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
      if (p && p.width > 0 && p.height > 0) return p;
    }
  } catch {}
  return r;
}
async function _captureRect(_uia, r) {
  return (await _helperTakesPhysical(_uia)) ? _toPhysicalRect(r) : r;
}

async function captureScreenshot() {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;

  const cursorPoint = state.lastExternalCursorPoint || screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const { x: dx, y: dy, width: dw, height: dh } = display.bounds;

  const tmpPath = path.join(os.tmpdir(), `qm_active_${uid}.png`);

  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      const pr = await _captureRect(_uia, { x: dx, y: dy, width: dw, height: dh });
      await _uia.run('capture-screen', [String(Math.round(pr.x)), String(Math.round(pr.y)), String(Math.round(pr.width)), String(Math.round(pr.height)), tmpPath], { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) {
        const buffer = fs.readFileSync(tmpPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        return { buffer, mimeType: "image/png" };
      }
    } catch (e) { console.error('[capture] helper capture-screen failed:', e.message); }
    try { fs.unlinkSync(tmpPath); } catch {}
  }

  throw new Error('capture-screen: native helper unavailable');
}

async function captureRegion(x, y, w, h) {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const tmpPath = path.join(os.tmpdir(), `qm_region_${uid}.png`);
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      const pr = await _captureRect(_uia, { x, y, width: w, height: h });
      await _uia.run('capture-screen',
        [String(Math.round(pr.x)), String(Math.round(pr.y)), String(Math.round(pr.width)), String(Math.round(pr.height)), tmpPath],
        { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) {
        const buffer = fs.readFileSync(tmpPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        return { buffer, mimeType: 'image/png' };
      }
    } catch (e) { console.error('[capture] helper capture-region failed:', e.message); }
    try { fs.unlinkSync(tmpPath); } catch {}
  }
  throw new Error('capture-region: native helper unavailable');
}

async function activateTab(hwnd, tabTitle) {
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    let r = null;
    try { r = await _uia.run('activate-tab', [String(hwnd), String(tabTitle)], { timeout: 6000, maxBuffer: 1024 }); }
    catch (e) { console.error('[QM activateTab] helper failed:', e.message); }
    if (r !== null) return;
  }
  return;
}

const { stripBrowserSuffix } = require('./activeTabGate');

function getActiveTabTitles() {
  const out = new Map();
  try {
    for (const w of getVisibleWindows()) {
      if (!w || !w.title) continue;
      out.set(String(w.hwnd), stripBrowserSuffix(w.title));
    }
  } catch { }
  return out;
}

function getActiveTabTitle(hwnd) {
  if (!hwnd || String(hwnd) === '0') return null;
  try {
    const t = require('./winEnum').getWindowTitle(hwnd);
    return t ? stripBrowserSuffix(t) : null;
  } catch { return null; }
}

async function captureAppWindowsByHwnds(specs) {
  if (!specs || specs.length === 0 || process.platform !== 'win32') return null;

  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const images = [];

  let _winTitleMap = null;
  const _getOrigTabTitle = (hwnd) => {
    if (!_winTitleMap) _winTitleMap = getActiveTabTitles();
    return _winTitleMap.get(String(hwnd)) || null;
  };

  const _restoreMap = new Map();

  for (const spec of specs) {
    try {
      if (spec.tabTitle) {
        if (!_restoreMap.has(spec.hwnd)) {
          const orig = _getOrigTabTitle(spec.hwnd);
          if (orig && orig !== spec.tabTitle) _restoreMap.set(spec.hwnd, orig);
        }

        await activateTab(spec.hwnd, spec.tabTitle);
        await new Promise(r => setTimeout(r, 800));
      }

      const b64 = await _printWindowFull(spec.hwnd);
      if (b64) {
        images.push(nativeImage.createFromBuffer(Buffer.from(b64, 'base64')));
        console.log(`[QM captureByHwnds] PrintWindow captured hwnd=${spec.hwnd}`);
      } else {
        console.log(`[QM captureByHwnds] PrintWindow failed for hwnd=${spec.hwnd}`);
      }
    } catch (e) {
      console.error('[QM captureByHwnds] spec error:', spec.hwnd, e?.message);
    }
  }

  for (const [hwnd, origTabTitle] of _restoreMap) {
    activateTab(hwnd, origTabTitle).catch(() => {});
  }

  if (images.length === 0) return null;

  const tmpPngs = images.map((img, i) => {
    const p = path.join(os.tmpdir(), `qm_cap_${uid}_${i}.png`);
    fs.writeFileSync(p, img.toPNG());
    return p;
  });

  const outPath = path.join(os.tmpdir(), `qm_multi_${uid}.jpg`);

  let capturedPath;
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try { await _uia.run('stitch-images', [outPath, ...tmpPngs], { timeout: 10000, maxBuffer: 1024 }); }
    catch (e) { console.error('[QM stitch] helper failed:', e.message); }
    if (fs.existsSync(outPath)) {
      tmpPngs.forEach(f => { try { fs.unlinkSync(f); } catch {} });
      capturedPath = outPath;
    }
  }
  if (!capturedPath) {
    tmpPngs.forEach(f => { try { fs.unlinkSync(f); } catch {} });
    return null;
  }

  const buffer = fs.readFileSync(capturedPath);
  try { fs.unlinkSync(capturedPath); } catch {}

  let finalBuffer = buffer;
  let finalMime = 'image/jpeg';
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    const { width } = ni.getSize();
    const resized = width > 1280 ? ni.resize({ width: 1280, quality: 'best' }) : ni;
    finalBuffer = resized.toJPEG(82);
  } catch {}

  return { imageBuffer: finalBuffer, mimeType: finalMime };
}

async function _printWindowFull(hwnd) {
  if (!hwnd) return null;
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const tmpPath = path.join(os.tmpdir(), `qm_pw_${uid}.png`);

  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      await _uia.run('capture-window', [String(hwnd), tmpPath], { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) {
        const buffer = fs.readFileSync(tmpPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        const ni = nativeImage.createFromBuffer(buffer);
        const { width } = ni.getSize();
        const resized = width > 1280 ? ni.resize({ width: 1280, quality: 'best' }) : ni;
        return resized.toJPEG(82).toString('base64');
      }
    } catch (e) {
      console.log(`[QM _printWindowFull] helper failed hwnd=${hwnd}:`, e.message);
    }
    try { fs.unlinkSync(tmpPath); } catch {}
  }

  return null;
}

async function runExtractBatch(batchSpecs, charLimit) {
  const helperSpecs = batchSpecs.map(s => {
    if (s.tabTitle) return `${s.hwnd}|${s.tabTitle}`;
    if (s.tabIndex != null && s.tabIndex >= 0) return `${s.hwnd}:${s.tabIndex}`;
    return `${s.hwnd}`;
  });

  const _parseMarkers = (out) => {
    const results   = [];
    const lines     = out.split(/\r?\n/);
    let parseState  = 'idle';
    let title       = '';
    let bodyLines   = [];
    for (const line of lines) {
      if (line === '<<<QM_WINDOW_START>>>') {
        parseState = 'title'; title = ''; bodyLines = [];
      } else if (line === '<<<QM_WINDOW_BODY>>>') {
        parseState = 'body';
      } else if (line === '<<<QM_WINDOW_END>>>') {
        const text = bodyLines.join('\n').trim();
        results.push(text || null);
        parseState = 'idle';
      } else if (line === '<<<QM_WINDOW_SKIP>>>') {
        results.push(null);
      } else if (parseState === 'title') {
        title += line;
      } else if (parseState === 'body') {
        bodyLines.push(line);
      }
    }
    while (results.length < batchSpecs.length) results.push(null);
    return results;
  };

  const helperOut = await require('./uiaHelper').run(
    'extract-windows', [String(charLimit), ...helperSpecs],
    { timeout: 20000, maxBuffer: 10 * 1024 * 1024, trim: false }
  );
  if (helperOut !== null) {
    const out = helperOut.trim();
    return out ? _parseMarkers(out) : batchSpecs.map(() => null);
  }

  return batchSpecs.map(() => null);
}

const BROWSER_REREAD_MS = 700;
function _isBrowserWindow(hwnd) {
  try {
    const t = require('./winEnum').getWindowTitle(hwnd);
    return !!t && stripBrowserSuffix(t) !== t;
  } catch { return false; }
}

async function extractAccessibleText(specs) {
  if (!specs || specs.length === 0 || process.platform !== 'win32') return { text: null, failedSpecs: [] };

  const { tryExtractFromBrowser } = require('./pdfExtract');
  const charLimit = require('./contextBudget').perSourceLimit(specs.length);

  const pdfResultMap = new Map();
  const nonPdfSpecs  = [];

  for (const s of specs) {
    if (s.hwnd && s.tabTitle) {
      const extracted = await tryExtractFromBrowser(s);
      if (extracted) { pdfResultMap.set(s, extracted); continue; }
    }
    nonPdfSpecs.push(s);
  }

  const hwndTabCount = new Map();
  for (const s of nonPdfSpecs) {
    if (s.tabTitle) {
      hwndTabCount.set(s.hwnd, (hwndTabCount.get(s.hwnd) || 0) + 1);
    }
  }

  const sharedBatch   = [];
  const isolatedSpecs = [];

  for (const s of nonPdfSpecs) {
    const isBrowserTab = !!s.tabTitle;
    if (isBrowserTab && hwndTabCount.get(s.hwnd) > 1) {
      isolatedSpecs.push(s);
    } else {
      sharedBatch.push(s);
    }
  }

  const resultMap = new Map();

  if (sharedBatch.length > 0) {
    const batchResults = await runExtractBatch(sharedBatch, charLimit);
    sharedBatch.forEach((s, i) => resultMap.set(s, batchResults[i] || null));
  }

  for (const s of isolatedSpecs) {
    const [result] = await runExtractBatch([s], charLimit);
    resultMap.set(s, result || null);
  }

  const _again = nonPdfSpecs.filter(s => !s.tabTitle && !resultMap.get(s) && _isBrowserWindow(s.hwnd));
  if (_again.length > 0) {
    await new Promise(r => setTimeout(r, BROWSER_REREAD_MS));
    const second = await runExtractBatch(_again, charLimit);
    _again.forEach((s, i) => { if (second[i]) resultMap.set(s, second[i]); });
    console.log(`[QM extract] ${_again.length} browser window(s) read nothing; read again after ${BROWSER_REREAD_MS} ms: ${second.filter(Boolean).length} now readable`);
  }

  const totalSpecs = specs.length;
  const blocks      = [];
  const failedSpecs = [];

  for (const s of specs) {
    const text = pdfResultMap.get(s) || resultMap.get(s);
    if (text) {
      blocks.push(totalSpecs > 1 ? `[${s.displayName || s.hwnd}]\n${text}` : text);
    } else {
      failedSpecs.push(s);
    }
  }

  if (blocks.length === 0) return { text: null, failedSpecs: specs.slice() };
  return { text: blocks.join('\n\n---\n\n'), failedSpecs };
}

async function captureWindowBottomBase64(hwnd, heightFraction = 0.15) {
  if (process.platform !== 'win32' || !hwnd) return null;
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const tmpPath = path.join(os.tmpdir(), `qm_field_${uid}.png`);

  const _readBottom = () => {
    const buffer = fs.readFileSync(tmpPath);
    try { fs.unlinkSync(tmpPath); } catch {}
    const ni = nativeImage.createFromBuffer(buffer);
    const { width } = ni.getSize();
    const resized = width > 1024 ? ni.resize({ width: 1024, quality: 'best' }) : ni;
    return resized.toJPEG(85).toString('base64');
  };

  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      await _uia.run('capture-window-bottom', [String(hwnd), String(heightFraction), tmpPath], { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) return _readBottom();
    } catch (e) {
      console.log('[captureWindowBottomBase64] helper failed:', e.message);
    }
    try { fs.unlinkSync(tmpPath); } catch {}
  }

  return null;
}

module.exports = {
  _toPhysicalRect, _helperTakesPhysical,
  captureScreenshot,
  captureRegion,
  activateTab,
  captureAppWindowsByHwnds,
  _printWindowFull,
  runExtractBatch,
  extractAccessibleText,
  getActiveTabTitles,
  getActiveTabTitle,
  captureWindowBottomBase64,
};
