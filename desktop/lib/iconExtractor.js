'use strict';


const { nativeImage } = require('electron');

let _koffi, _user32, _gdi32;
let _SendMessage, _GetClassLongPtr, _GetIconInfo, _DestroyIcon;
let _GetObjectW, _GetDIBits, _CreateCompatibleDC, _DeleteDC, _DeleteObject;
let _ICONINFO, _BITMAP, _BITMAPINFOHEADER;
let _loaded = false;

const WM_GETICON  = 0x007F;
const ICON_SMALL  = 0;
const ICON_BIG    = 1;
const ICON_SMALL2 = 2;
const GCL_HICON   = -14;
const GCL_HICONSM = -34;

function _init() {
  if (_loaded) return true;
  try {
    _koffi = require('koffi');
  } catch {
    return false;
  }

  _user32 = _koffi.load('user32.dll');
  _gdi32  = _koffi.load('gdi32.dll');

  _ICONINFO = _koffi.struct('ICONINFO', {
    fIcon:    'int',
    xHotspot: 'uint32',
    yHotspot: 'uint32',
    hbmMask:  'intptr',
    hbmColor: 'intptr',
  });

  _BITMAP = _koffi.struct('BITMAP', {
    bmType:       'long',
    bmWidth:      'long',
    bmHeight:     'long',
    bmWidthBytes: 'long',
    bmPlanes:     'uint16',
    bmBitsPixel:  'uint16',
    bmBits:       'intptr',
  });

  _BITMAPINFOHEADER = _koffi.struct('BITMAPINFOHEADER', {
    biSize:          'uint32',
    biWidth:         'long',
    biHeight:        'long',
    biPlanes:        'uint16',
    biBitCount:      'uint16',
    biCompression:   'uint32',
    biSizeImage:     'uint32',
    biXPelsPerMeter: 'long',
    biYPelsPerMeter: 'long',
    biClrUsed:       'uint32',
    biClrImportant:  'uint32',
  });

  _SendMessage     = _user32.func('__stdcall', 'SendMessageW', 'intptr', ['intptr', 'uint32', 'intptr', 'intptr']);
  _GetClassLongPtr = _user32.func('__stdcall', 'GetClassLongPtrW', 'intptr', ['intptr', 'int']);
  _GetIconInfo     = _user32.func('__stdcall', 'GetIconInfo', 'int', ['intptr', _koffi.out(_koffi.pointer(_ICONINFO))]);
  _DestroyIcon     = _user32.func('__stdcall', 'DestroyIcon', 'int', ['intptr']);

  _GetObjectW        = _gdi32.func('__stdcall', 'GetObjectW', 'int', ['intptr', 'int', _koffi.out(_koffi.pointer(_BITMAP))]);
  _GetDIBits         = _gdi32.func('__stdcall', 'GetDIBits', 'int', ['intptr', 'intptr', 'uint32', 'uint32', 'void *', _koffi.pointer(_BITMAPINFOHEADER), 'uint32']);
  _CreateCompatibleDC = _gdi32.func('__stdcall', 'CreateCompatibleDC', 'intptr', ['intptr']);
  _DeleteDC          = _gdi32.func('__stdcall', 'DeleteDC', 'int', ['intptr']);
  _DeleteObject      = _gdi32.func('__stdcall', 'DeleteObject', 'int', ['intptr']);

  _loaded = true;
  return true;
}

function _getHIcon(hwndInt) {
  let h;
  h = _SendMessage(hwndInt, WM_GETICON, ICON_BIG, 0);
  if (h) return h;
  h = _GetClassLongPtr(hwndInt, GCL_HICON);
  if (h) return h;
  h = _SendMessage(hwndInt, WM_GETICON, ICON_SMALL2, 0);
  if (h) return h;
  h = _SendMessage(hwndInt, WM_GETICON, ICON_SMALL, 0);
  if (h) return h;
  h = _GetClassLongPtr(hwndInt, GCL_HICONSM);
  if (h) return h;
  return 0;
}

function _hIconToPixels(hIcon) {
  const iconInfo = {};
  if (!_GetIconInfo(hIcon, iconInfo)) return null;

  try {
    const hbm = iconInfo.hbmColor || iconInfo.hbmMask;
    if (!hbm) return null;

    const bm = {};
    if (!_GetObjectW(hbm, _koffi.sizeof(_BITMAP), bm)) return null;

    const w = bm.bmWidth;
    const h = bm.bmHeight;
    if (w <= 0 || h <= 0 || w > 512 || h > 512) return null;

    const bih = {
      biSize:          _koffi.sizeof(_BITMAPINFOHEADER),
      biWidth:         w,
      biHeight:        -h,
      biPlanes:        1,
      biBitCount:      32,
      biCompression:   0,
      biSizeImage:     0,
      biXPelsPerMeter: 0,
      biYPelsPerMeter: 0,
      biClrUsed:       0,
      biClrImportant:  0,
    };

    const bufSize = w * h * 4;
    const pixels  = Buffer.alloc(bufSize);

    const hdc = _CreateCompatibleDC(0);
    if (!hdc) return null;

    try {
      const lines = _GetDIBits(hdc, hbm, 0, h, pixels, bih, 0);
      if (lines === 0) return null;


      let allZeroAlpha = true;
      for (let i = 3; i < bufSize; i += 4) {
        if (pixels[i] !== 0) { allZeroAlpha = false; break; }
      }
      if (allZeroAlpha) {
        for (let i = 3; i < bufSize; i += 4) pixels[i] = 255;
      }

      return { buffer: pixels, width: w, height: h };
    } finally {
      _DeleteDC(hdc);
    }
  } finally {
    if (iconInfo.hbmColor) _DeleteObject(iconInfo.hbmColor);
    if (iconInfo.hbmMask)  _DeleteObject(iconInfo.hbmMask);
  }
}

function getWindowIconAsDataUrl(hwnd) {
  const hwndInt = typeof hwnd === 'string' ? parseInt(hwnd, 10) : Number(hwnd);
  if (!hwndInt || isNaN(hwndInt)) return null;

  const hIcon = _getHIcon(hwndInt);
  if (!hIcon) return null;

  const px = _hIconToPixels(hIcon);
  if (!px) return null;

  const img = nativeImage.createFromBuffer(px.buffer, { width: px.width, height: px.height });
  if (img.isEmpty()) return null;

  return img.toDataURL();
}

function getWindowIcons(apps) {
  if (process.platform !== 'win32') return {};
  if (!_init()) return {};

  const result = {};
  for (const app of apps) {
    const h = app.hwnd;
    if (!h || h === '0' || h === 0) continue;
    try {
      const dataUrl = getWindowIconAsDataUrl(h);
      if (dataUrl) result[app.name] = dataUrl;
    } catch {}
  }
  return result;
}

function iconIsMonochrome(dataUrl) {
  try {
    if (!dataUrl) return false;
    const img = nativeImage.createFromDataURL(dataUrl);
    const { width, height } = img.getSize();
    if (!width || !height) return false;
    const bmp = img.toBitmap();
    const stride = 4 * Math.max(1, Math.floor((width * height) / 1600));
    let opaque = 0, colourful = 0;
    for (let i = 0; i + 3 < bmp.length; i += stride) {
      const b = bmp[i], g = bmp[i + 1], r = bmp[i + 2], a = bmp[i + 3];
      if (a < 40) continue;
      opaque++;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx > 0 && (mx - mn) / mx > 0.22) colourful++;
    }
    if (opaque < 12) return false;
    return (colourful / opaque) < 0.05;
  } catch { return false; }
}

module.exports = { getWindowIconAsDataUrl, getWindowIcons, iconIsMonochrome };
