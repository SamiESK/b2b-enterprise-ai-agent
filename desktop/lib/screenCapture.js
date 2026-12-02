'use strict';


const { screen, nativeImage } = require('electron');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const state = require('./appState');
const winCapture = require('./winCapture');
const isMac = process.platform === 'darwin';
const macCapture = isMac ? require('./macCapture') : null;


function _textSpecs(rawSpecs) {
  const specs = (rawSpecs || []).filter(a => !a.isDisplay);
  if (isMac) {
    return specs
      .filter(a => a.appName)
      .map(a => ({ appName: a.appName, tabTitle: a.tabTitle || '', displayName: a.displayName, url: a.url || null }));
  }
  return specs
    .filter(a => a.hwnd && a.hwnd !== '0')
    .map(a => ({ hwnd: a.hwnd, tabTitle: a.tabTitle || '', displayName: a.displayName, url: a.url || null }));
}

function _screenshotSpecs(rawSpecs) {
  const specs = (rawSpecs || []).filter(a => !a.isBrowserTab && !a.isDisplay);
  if (isMac) {
    return specs
      .filter(a => a.appName)
      .map(a => ({ appName: a.appName, tabTitle: a.tabTitle || '', displayName: a.displayName }));
  }
  return specs
    .filter(a => a.hwnd && a.hwnd !== '0')
    .map(a => ({ hwnd: a.hwnd, displayName: a.displayName }));
}

function extractText(rawSpecs) {
  const specs = _textSpecs(rawSpecs);
  if (specs.length === 0) return Promise.resolve({ text: null, failedSpecs: [] });
  return isMac ? macCapture.extractTextMac(specs) : winCapture.extractAccessibleText(specs);
}

function captureWindows(rawSpecs) {
  const specs = _screenshotSpecs(rawSpecs);
  if (specs.length === 0) return Promise.resolve(null);
  return isMac ? macCapture.captureWindowsMac(specs) : winCapture.captureAppWindowsByHwnds(specs);
}

async function captureDisplays(rawSpecs) {
  const specs = (rawSpecs || []).filter(a => a && a.isDisplay && a.bounds);
  const out = [];
  for (const d of specs) {
    try {
      const b = d.bounds;
      const cap = isMac
        ? await macCapture.captureRegion(b.x, b.y, b.width, b.height)
        : await winCapture.captureRegion(b.x, b.y, b.width, b.height);
      if (cap && cap.buffer) {
        const jpg = _toContextJpeg(cap.buffer);
        out.push({ imageBuffer: jpg || cap.buffer, mimeType: jpg ? 'image/jpeg' : cap.mimeType, displayName: d.displayName || 'Display' });
      }
    } catch (e) { console.error('[captureDisplays]', d.displayName, e?.message); }
  }
  return out;
}

async function _withOwnOverlaysHidden(fn) {
  const touched = [];
  try {
    if (process.platform === 'win32') {
      try { await winCapture._helperTakesPhysical(require('./uiaHelper')); } catch {}
    }
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        if (w.isDestroyed() || !w.isVisible() || !w.isAlwaysOnTop()) continue;
        if (process.platform === 'win32') {
          w.setContentProtection(true);
          touched.push([w, null]);
        } else {
          const op = w.getOpacity();
          if (op <= 0) continue;
          w.setOpacity(0);
          touched.push([w, op]);
        }
      } catch {}
    }
    if (touched.length) await new Promise(r => setTimeout(r, 60));
  } catch {}
  try { return await fn(); }
  finally {
    for (const [w, op] of touched) {
      try {
        if (w.isDestroyed()) continue;
        if (op === null) w.setContentProtection(false);
        else if (w.getOpacity() === 0) w.setOpacity(op);
      } catch {}
    }
  }
}

async function captureActiveWindowScreenshot() {
  return _withOwnOverlaysHidden(_captureActiveDisplay);
}

async function _captureActiveDisplay() {
  if (process.platform === "win32") {
    return winCapture.captureScreenshot();
  }

  if (process.platform === "darwin") {
    const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const tmpImg = path.join(os.tmpdir(), `qm_active_${uid}.png`);

    const cursorPoint = state.lastExternalCursorPoint || screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const { x, y, width: dw, height: dh } = display.bounds;
    const region = `${x},${y},${dw},${dh}`;

    await new Promise((resolve, reject) => {
      exec(`screencapture -R "${region}" -x "${tmpImg}"`, { timeout: 6_000 }, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });

    if (!fs.existsSync(tmpImg)) {
      throw new Error("macOS screencapture produced no output file — Screen Recording permission may be missing.");
    }

    const buffer = fs.readFileSync(tmpImg);
    try { fs.unlinkSync(tmpImg); } catch {}
    return { buffer, mimeType: "image/png" };
  }

  throw new Error(`Screen context capture is not supported on platform: ${process.platform}`);
}


const _FOCUS_SELF_RE = require('./ownApp').anyRe();
function focusHeader(app) {
  try {
    const a = app === undefined ? require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe) : app;
    if (!a) return '';
    const name = (a.name || '').trim();
    if (!name || _FOCUS_SELF_RE.test(name) || _FOCUS_SELF_RE.test(a.exePath || '')) return '';
    const title = (a.displayName && a.displayName.trim() && a.displayName.trim() !== name) ? a.displayName.trim() : '';
    const label = title ? `${name} — ${title}` : name;
    return `[Focused app: ${label}]`;
  } catch { return ''; }
}
function withFocusHeader(text, app) {
  if (!text || typeof text !== 'string') return text;
  if (text.startsWith('[Focused app:')) return text;
  const h = focusHeader(app);
  return h ? `${h}\n\n${text}` : text;
}

function screenContextDisplay(sc) {
  if (!sc) return "";
  if (typeof sc === "string") return sc;
  return "";
}

function _toContextJpeg(buffer) {
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    if (!ni || ni.isEmpty()) return null;
    const { width } = ni.getSize();
    const resized = width > 1280 ? ni.resize({ width: 1280, quality: "best" }) : ni;
    return resized.toJPEG(85);
  } catch { return null; }
}

function _tooSmallCapture(buffer) {
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    if (!ni || ni.isEmpty()) return false;
    const { width, height } = ni.getSize();
    return width < 200 || height < 100;
  } catch { return false; }
}

function _isBlankCapture(buffer) {
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    if (!ni || ni.isEmpty()) return true;
    const { width, height } = ni.getSize();
    if (!width || !height) return true;
    const bmp = ni.toBitmap();
    const pixels = width * height;
    const stride = Math.max(1, Math.floor(pixels / 400));
    let n = 0, mB = 0, mG = 0, mR = 0;
    for (let p = 0; p < pixels; p += stride) { const i = p * 4; mB += bmp[i]; mG += bmp[i + 1]; mR += bmp[i + 2]; n++; }
    mB /= n; mG /= n; mR /= n;
    let dev = 0;
    for (let p = 0; p < pixels; p += stride) { const i = p * 4; dev += Math.abs(bmp[i] - mB) + Math.abs(bmp[i + 1] - mG) + Math.abs(bmp[i + 2] - mR); }
    return (dev / n) < 6;
  } catch { return false; }
}

function _hwnd32(v) {
  try { return BigInt.asUintN(32, typeof v === 'bigint' ? v : BigInt(String(v).trim())); } catch { return null; }
}
function _isOwnWindowHandle(h) {
  if (!h) return false;
  try {
    const { BrowserWindow } = require('electron');
    const target = _hwnd32(h);
    if (target === null) return false;
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        const buf = w.getNativeWindowHandle();
        const own = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
        if (_hwnd32(own) === target) return true;
      } catch {}
    }
  } catch {}
  return false;
}

async function captureScreenContextFromActiveWindow() {
  if (process.platform === "win32") {
    let fg = 0;
    try { fg = require('./winFocus').getForegroundWindow(); } catch {}
    let selfFront = false;
    if (!fg) {
      try { if (require('electron').BrowserWindow.getFocusedWindow()) selfFront = true; } catch {}
    }
    if ((fg && _isOwnWindowHandle(fg)) || (!fg && selfFront)) {
      selfFront = true;
      const { pickRetargetHwnd } = require('./captureTarget');
      const _cur = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
      const _ordered = _cur ? [_cur, ...(state.recentApps || []).filter(a => a !== _cur)] : state.recentApps;
      const _lf = (state.lastFocusedApp && state.lastFocusedApp.platform === 'win32') ? state.lastFocusedApp : null;
      const _src = require('./screenRef').newerRetargetSource({
        hasLast: !!(_lf && _lf.hwnd), lastAt: _lf && _lf.at,
        hasCurrent: !!(_cur && _cur.hwnd), currentAt: state.currentFocusedAt,
      });
      const _lastFocused = _src === 'current' ? { platform: 'win32', hwnd: String(_cur.hwnd) } : state.lastFocusedApp;
      const retarget = pickRetargetHwnd({ lastFocusedApp: _lastFocused, recentApps: _ordered, isOwn: _isOwnWindowHandle });
      console.log(`[QM capture] foreground is QuickMind itself — retargeting to last app hwnd=${retarget || 'none'}`);
      fg = retarget;
    }
    return captureScreenContextForHwnd(fg, { allowDisplayFallback: !selfFront });
  }
  return _captureScreenContextMacLinux();
}

function _isBrowserHwnd(hwnd) {
  try {
    const h = String(hwnd);
    if (state._tabCache && state._tabCache[`tabs_${h}`]) return true;
    const a = (state.recentApps || []).find(x => String(x.hwnd) === h);
    return !!(a && a.tabTitle);
  } catch { return false; }
}

async function captureScreenContextForHwnd(fg, { allowDisplayFallback = false } = {}) {
  const result = {};
  const hwnd = fg ? String(fg) : '';
  let text = null;
  const _app = hwnd ? (state.recentApps || []).find(a => String(a.hwnd) === hwnd) || null : null;
  let _liveTitle = null;
  if (hwnd && hwnd !== '0') {
    try { _liveTitle = winCapture.getActiveTabTitle(hwnd); } catch {}
  }
  const _hdrApp = _app
    ? { ..._app, displayName: _liveTitle || _app.displayName }
    : (_liveTitle ? { name: _liveTitle, displayName: '' } : null);
  let _cachedUrl = null;
  try {
    const _c = state._tabCache && state._tabCache[`tabs_${hwnd}`];
    const _hit = _liveTitle && _c && Array.isArray(_c.data) ? _c.data.find(t => t && t.title === _liveTitle && t.url) : null;
    if (_hit) _cachedUrl = _hit.url;
  } catch { }
  if (hwnd && hwnd !== '0' && _isBrowserHwnd(hwnd)) {
    try {
      const rich = await require('./pdfExtract').tryExtractFromBrowser({
        hwnd, tabTitle: _liveTitle || '', url: _cachedUrl,
      });
      if (rich) text = rich;
    } catch {}
  }
  if (!text && hwnd && hwnd !== '0') {
    try {
      const r = await winCapture.extractAccessibleText([{ hwnd, tabTitle: '', displayName: '' }]);
      if (r && typeof r.text === 'string' && r.text.trim()) text = r.text.trim();
    } catch {}
  }
  const _editor = require('./canvasEditor').canvasEditorKind(_cachedUrl, _liveTitle || (_app && _app.displayName));
  if (_editor && text) text = `${text}\n\n${require('./canvasEditor').pageOnlyNote(_editor)}`;
  if (text) result.text = withFocusHeader(text, _hdrApp);
  let _imgSource = '';
  if ((!text || text.length < 200) && !fg && allowDisplayFallback) {
    try {
      const cap = await captureActiveWindowScreenshot();
      const jpg = cap && cap.buffer ? _toContextJpeg(cap.buffer) : null;
      if (jpg && !_isBlankCapture(jpg)) {
        result.imageBuffer = jpg; result.mimeType = 'image/jpeg'; _imgSource = 'display screenshot (no foreground window)';
      }
    } catch (e) { console.log('[QM capture] display fallback failed:', e?.message); }
  }
  if ((!text || text.length < 200 || _editor) && fg) {
    try {
      const b64 = await winCapture._printWindowFull(fg);
      const _raw = b64 ? Buffer.from(b64, 'base64') : null;
      if (_raw && _tooSmallCapture(_raw)) console.log('[QM capture] window capture is a sliver (minimised?) — discarding');
      let jpg = (_raw && !_tooSmallCapture(_raw)) ? _toContextJpeg(_raw) : null;
      if (jpg && _isBlankCapture(jpg)) {
        console.log('[QM capture] PrintWindow frame is blank (fullscreen-exclusive/DRM?) — discarding');
        jpg = null;
      }
      if (jpg) { result.imageBuffer = jpg; result.mimeType = 'image/jpeg'; _imgSource = 'window screenshot'; }
    } catch {}
    if (!result.imageBuffer && allowDisplayFallback) {
      try {
        const cap = await captureActiveWindowScreenshot();
        const jpg = cap && cap.buffer ? _toContextJpeg(cap.buffer) : null;
        if (jpg && !_isBlankCapture(jpg)) {
          result.imageBuffer = jpg; result.mimeType = 'image/jpeg'; _imgSource = 'display screenshot (window capture blank)';
        } else if (jpg) {
          console.log('[QM capture] display frame is blank too — no usable capture');
        }
      } catch (e) { console.log('[QM capture] display fallback failed:', e?.message); }
    }
  }
  console.log(`[QM capture] hwnd=${hwnd || '?'} → ${text ? `text ${text.length} chars` : 'no text'}${_editor ? ` (Google ${_editor}: the page around it)` : ''}${_imgSource ? ' + ' + _imgSource : ''}`);
  return result;
}

async function _captureScreenContextMacLinux() {
  const result = {};

  if (process.platform === "darwin") {
    let text = null;
    let shallow = false;
    const mc = macCapture;
    const OWN = require('./ownApp').exactRe();
    let front = null;
    try { front = mc.getFrontmostAppMac ? await mc.getFrontmostAppMac().catch(() => null) : null; } catch {}
    front = front ? front.trim() : null;
    let _selfFront = !!(front && OWN.test(front));
    if (!front) {
      try { if (require('electron').BrowserWindow.getFocusedWindow()) _selfFront = true; } catch {}
    }
    if (_selfFront) {
      try {
        const ra = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
        const raApp = (ra && ra.appName && !OWN.test(ra.appName)) ? ra.appName : null;
        const lfRec = (state.lastFocusedApp && state.lastFocusedApp.platform === 'darwin') ? state.lastFocusedApp : null;
        const lfApp = (lfRec && lfRec.app && !OWN.test(lfRec.app)) ? lfRec.app : null;
        const _src = require('./screenRef').newerRetargetSource({
          hasLast: !!lfApp, lastAt: lfRec && lfRec.at, hasCurrent: !!raApp, currentAt: state.currentFocusedAt,
        });
        let prevApp = _src === 'last' ? lfApp : _src === 'current' ? raApp : null;
        console.log(`[QM capture mac] ${front ? 'frontmost is QuickMind' : 'frontmost unknown, QuickMind focused'} — retargeting to "${prevApp || 'none'}"`);
        if (prevApp && !OWN.test(prevApp)) {
          const hdrApp = (ra && ra.appName === prevApp) ? ra : { name: prevApp, displayName: '' };
          let rShallow = false;
          try {
            const r = await mc.extractTextMac([{ appName: prevApp }]);
            if (r && r.text && r.text.trim()) { result.text = withFocusHeader(r.text.trim(), hdrApp); }
            rShallow = !!(r && Array.isArray(r.failedSpecs) && r.failedSpecs.length > 0);
          } catch {}
          const _t = result.text || '';
          if (!_t || _t.length < 200 || rShallow) {
            try {
              const shot = await mc.captureAppFrontWindowMac(prevApp);
              if (shot && shot.imageBuffer && !_isBlankCapture(shot.imageBuffer)) {
                result.imageBuffer = shot.imageBuffer; result.mimeType = shot.mimeType || 'image/jpeg';
              }
            } catch {}
          }
        }
      } catch {}
      return result;
    }
    const ra0 = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
    const appNow = front || (ra0 && ra0.appName) || null;
    const isBrowserNow = !!appNow && (appNow === 'Safari' || (mc.CHROME_FAMILY && mc.CHROME_FAMILY.has(appNow)));
    let focusedTitle = null;
    if (front && isBrowserNow) {
      try { focusedTitle = await mc.getFocusedWindowTitleMac(); } catch {}
    }
    const hdrApp = !front ? undefined
      : (ra0 && ra0.appName === front)
        ? { ...ra0, displayName: focusedTitle || ra0.displayName }
        : { name: front, displayName: focusedTitle || '' };
    if (isBrowserNow) {
      try {
        const tabTitle = front
          ? (mc.usableFocusedTitle(focusedTitle) || '')
          : ((ra0 && (ra0.tabTitle || ra0.displayName)) || '');
        const rich = await require('./pdfExtract').tryExtractFromBrowser({ appName: appNow, tabTitle });
        if (rich) text = rich;
      } catch {}
    }
    try {
      if (!text) {
        const r = await mc.captureFrontmostContextMac(require('./contextBudget').SCREEN_TEXT_MAX, front
          ? { appName: front, focusedTitle: isBrowserNow ? focusedTitle : undefined }
          : {}).catch(() => null);
        if (r && r.text && r.text.trim()) {
          text = r.text.trim();
          shallow = !r.hasBody;
        }
      }
    } catch {}
    if (text) result.text = withFocusHeader(text, hdrApp);
    if (!text || text.length < 200 || shallow) {
      try {
        let cap = await macCapture.captureFocusedWindowMac(front || null).catch(() => null);
        if (cap && cap.buffer && _isBlankCapture(cap.buffer)) {
          console.log('[QM capture mac] focused-window frame is blank — falling back to display capture');
          cap = null;
        }
        if (!cap || !cap.buffer) {
          cap = await captureActiveWindowScreenshot().catch(() => null);
          if (cap && cap.buffer && _isBlankCapture(cap.buffer)) {
            console.log('[QM capture mac] display frame is blank too — no usable capture');
            cap = null;
          }
        }
        if (cap && cap.buffer) {
          const jpg = _toContextJpeg(cap.buffer);
          result.imageBuffer = jpg || cap.buffer;
          result.mimeType = jpg ? 'image/jpeg' : (cap.mimeType || 'image/png');
        }
      } catch {}
    }
    return result;
  }

  return result;
}

async function resolveScreenContextForWorkspace(extra = "") {
  let sc =
    (typeof extra === "string" ? extra : "") ||
    state.pendingScreenContext ||
    "";
  if (!sc && state.pendingScreenContextPromise) {
    try {
      sc = await state.pendingScreenContextPromise;
    } catch {
    }
  }
  state.pendingScreenContextPromise = null;
  state.pendingScreenContext = "";
  if (sc && typeof sc === "object" && state.screenContextEnabled === false) sc = "";
  if (typeof sc === "string" && sc) sc = withFocusHeader(sc);
  if (sc) {
    if (typeof sc === "string") {
      state.lastScreenContext = sc;
    } else {
      state.lastScreenCapture = sc;
      state.lastScreenContext = "[Screen captured]";
    }
  }
  return sc || null;
}

module.exports = {
  withOwnOverlaysHidden: _withOwnOverlaysHidden,
  captureActiveWindowScreenshot,
  captureScreenContextFromActiveWindow,
  captureScreenContextForHwnd,
  screenContextDisplay,
  resolveScreenContextForWorkspace,
  extractText,
  captureWindows,
  captureDisplays,
  captureAppWindowsByHwnds: winCapture.captureAppWindowsByHwnds,
  extractAccessibleText:    winCapture.extractAccessibleText,
  captureWindowBottomBase64: winCapture.captureWindowBottomBase64,
};
