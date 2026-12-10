import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const LG_PATH = path.join(D, 'lib/liquidGlass.js');

const fresh = () => { delete require.cache[LG_PATH]; return require(LG_PATH); };
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const realGetSV = process.getSystemVersion;
const asMac = (version) => {
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  process.getSystemVersion = () => version;
};
const store = (v) => ({ get: (k, d) => (k === 'liquidGlass' ? v : d) });

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  if (realGetSV) process.getSystemVersion = realGetSV; else delete process.getSystemVersion;
  delete require.cache[LG_PATH];
  vi.restoreAllMocks();
});

describe('lib/liquidGlass.js decides', () => {
  it('only macOS 26 and later is supported', () => {
    asMac('15.6.1'); expect(fresh().isSupported()).toBe(false);
    asMac('26.0.1'); expect(fresh().isSupported()).toBe(true);
    asMac('27.0');   expect(fresh().isSupported()).toBe(true);
  });

  it('is never used off macOS, or when the user has switched it off', () => {
    expect(fresh().shouldUse(store(true))).toBe(false);
    asMac('26.0'); expect(fresh().shouldUse(store(false))).toBe(false);
  });

  it('is NOT used when the native module fails to load, so the window stays opaque', () => {
    asMac('26.0');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lg = fresh();
    expect(lg.shouldUse(store(true))).toBe(false);
    expect(lg.apply({ isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8) })).toBe(-1);
  });

  it('applies the glass with the radius the CSS uses, and retraces the shadow', () => {
    asMac('26.0');
    const lg = fresh();
    const calls = [];
    lg._setAddonForTest({ addView: (h, o) => { calls.push(o); return 7; } });
    let shadow = 0;
    const win = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8), invalidateShadow: () => { shadow++; } };
    expect(lg.shouldUse(store(true))).toBe(true);
    expect(lg.apply(win)).toBe(7);
    expect(lg.apply(win, { radius: 0 })).toBe(7);
    expect(calls).toEqual([{ cornerRadius: 16 }, { cornerRadius: 0 }]);
    expect(lg.LIQUID_GLASS_RADIUS).toBe(16);
    expect(shadow).toBe(2);
  });
});

describe('the main window is wired for it', () => {
  const WM = read('lib/windowManager.js');

  it('creates the window transparent and WITHOUT vibrancy only when Liquid Glass is in use', () => {
    expect(WM).toMatch(/const _lg = isMac \? liquidGlass\.decide\(store\) : \{ use: false \};\s*let useLiquidGlass = !!_lg\.use;/);
    expect(WM).toMatch(/transparent: !useNativeWindow \|\| useLiquidGlass,/);
    expect(WM).toMatch(/\.\.\.\(useLiquidGlass \? \{\} : \{ vibrancy: 'hud', visualEffectState: 'active' \}\),/);
    expect(WM).toMatch(/additionalArguments: \['--qm-liquid-glass'\]/);
  });

  it('puts the glass in before the page loads, and keeps the traffic lights', () => {
    const at = WM.indexOf('if (useLiquidGlass) {');
    const block = WM.slice(at, WM.indexOf("state.mainWindow.loadFile(path.join(__dirname, '..', 'overlay.html'));"));
    expect(block).toMatch(/setWindowButtonVisibility\(true\)/);
    expect(block).toMatch(/if \(liquidGlass\.apply\(state\.mainWindow\) < 0\) \{/);
  });

  it('every main-window glass repair goes through _rebuildMainGlass, which never sets vibrancy on a Liquid Glass window', () => {
    const fn = cutBetween(WM, 'const _rebuildMainGlass = ', 'let _fsShieldUp = false;');
    expect(fn.indexOf('if (state.mainWindowLiquidGlass) {')).toBeLessThan(fn.indexOf('setVibrancy(null)'));
    expect(fn).toMatch(/liquidGlass\.apply\(w, \{ radius: _fillKind\(\) \? 0 : liquidGlass\.LIQUID_GLASS_RADIUS \}\);\s*return;/);
    const hr = WM.slice(WM.indexOf('const _hardResetVibrancy = '), WM.indexOf("state.mainWindow.on('restore', _hardResetVibrancy)"));
    expect(hr).toMatch(/_rebuildMainGlass\(win\);/);
    expect(hr).not.toMatch(/\.setVibrancy\(/);
    const off = WM.slice(WM.indexOf('const _shieldOff = (why) =>'), WM.indexOf("_setGround('transparent', 220);"));
    expect(off).toMatch(/_rebuildMainGlass\(w\);/);
    expect(off).toMatch(/else if \(state\.mainWindowLiquidGlass\) \{[\s\S]*_rebuildMainGlass\(state\.mainWindow\);/);
    expect(off).not.toMatch(/\.setVibrancy\(/);
  });
});

describe('the page wears a lighter tint over it from the first frame', () => {
  it('preload exposes the flag and the pre-paint script tags <html>', () => {
    expect(read('preload.js')).toMatch(/liquidGlass: Array\.isArray\(process\.argv\) && process\.argv\.includes\('--qm-liquid-glass'\),/);
    expect(read('platform-detect.js')).toMatch(/window\.electronAPI\.liquidGlass\) root\.classList\.add\('qm-liquid-glass'\)/);
  });

  it('the shade arrives finished from JS; CSS keeps only a first-launch fallback, and the corner matches the glass', () => {
    const T = read('css/overlay/01-tokens.css');
    expect(T).toMatch(/\[data-platform=darwin\]\.qm-liquid-glass\{\s*--bg-base: rgba\(18,18,18,0\);\s*\}/);
    expect(T).not.toMatch(/qm-liquid-glass\{\s*--bg-base:[^}]*!important/);
    expect(T).not.toMatch(/\.qm-liquid-glass\.qm-fullscreen\{/);
    expect(read('css/overlay/02-layout.css')).toMatch(/html\.qm-liquid-glass:not\(\.qm-fullscreen\) \.app\{\s*border-radius:16px;/);
  });
});

describe('setting and packaging', () => {
  it('is a machine-level setting, never synced, saved and read through settings IPC', () => {
    const S = read('ipc/settings.js');
    const defaults = S.slice(S.indexOf('const USER_SETTINGS_DEFAULTS = {'), S.indexOf('};', S.indexOf('const USER_SETTINGS_DEFAULTS = {')));
    expect(defaults).not.toMatch(/liquidGlass/);
    expect(S).toMatch(/if \(settings\.liquidGlass !== undefined\) store\.set\("liquidGlass", !!settings\.liquidGlass\);/);
    expect(S).toMatch(/liquidGlassSupported:/);
  });

  it('the row shows only where it works, and a change restarts the app', () => {
    const R = read('src/overlay/settings.js');
    expect(R).toMatch(/if \(!row \|\| !s\.liquidGlassSupported\) return;/);
    expect(R).toMatch(/saveSettings\(\{ liquidGlass: on \}\)[\s\S]{0,200}relaunchApp\(\)/);
    expect(read('overlay.html')).toMatch(/id="qmLiquidGlassRow" style="display:none"/);
  });

  it('the package is optional (Windows installs skip it), pinned, and its binary is unpacked from the asar', () => {
    const P = JSON.parse(read('package.json'));
    expect(P.optionalDependencies['electron-liquid-glass']).toBe('1.1.1');
    expect(P.dependencies?.['electron-liquid-glass']).toBeUndefined();
    expect(P.build.asarUnpack.some((g) => g === 'node_modules/**' || g === 'node_modules/electron-liquid-glass/prebuilds/**'),
      'its native binary must sit outside app.asar').toBe(true);
  });
});

describe('the strip: qm-backdrop hosts NSGlassEffectView under the same mask', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');

  it('looks the class up at runtime, so older SDKs still compile and older macOS falls back', () => {
    expect(MM).toMatch(/Class glassCls = NSClassFromString\(@"NSGlassEffectView"\);/);
    expect(MM).toMatch(/\} else if \(matName == "liquidGlass" && glassCls\) \{/);
    expect(MM).toMatch(/NSGlassEffectView unavailable \(needs macOS 26\) — effect view used instead/);
  });

  it('replaces the effect view (never both), reuses a live glass view, and masks the CONTAINER', () => {
    const br = cutBetween(MM, '} else if (matName == "liquidGlass" && glassCls) {', 'NSVisualEffectMaterial mat = NSVisualEffectMaterialHUDWindow;');
    expect(br).toMatch(/if \(b\.glass && b\.glass\.superview == b\.container\) \{/);
    expect(br.indexOf('b.vev = nil;')).toBeLessThan(br.indexOf('[[glassCls alloc] initWithFrame:GlassFrame(b)]'));
    expect(br).toMatch(/\[b\.container addSubview:b\.glass\];/);
    expect(br).toMatch(/BuildMask\(b, win, CGRectIsNull\(b\.shape\) \? b\.container\.bounds : b\.shape, b\.radius\);/);
    const bm = MM.slice(MM.indexOf('static void BuildMask('), MM.indexOf('static NSString* ApplyShapeNow('));
    expect(bm).toMatch(/if \(b\.vev\) \{[\s\S]*\} else if \(b\.container\) \{[\s\S]*b\.container\.layer\.mask = b\.mask;/);
    expect(MM).toMatch(/\} else \{[\s\S]{0,200}if \(b\.glass\) \{ DropTint\(b\); \[b\.glass removeFromSuperview\]; b\.glass = nil; \}\n {8}NSVisualEffectMaterial mat = NSVisualEffectMaterialHUDWindow;/);
  });

  it('teardown, "none" and the repair pass all know about the glass view', () => {
    expect(MM).toMatch(/static void TeardownInternal\(Backdrop& b\) \{\n {2}DropTint\(b\);\n {2}DropRim\(b\);\n {2}b\.rimWanted = false;\n {2}if \(b\.glass\) \{ \[b\.glass removeFromSuperview\]; b\.glass = nil; \}/);
    expect(MM).toMatch(/if \(kind == "none"\) \{\n {8}if \(b\.glass\) \{ \[b\.glass removeFromSuperview\]; b\.glass = nil; \}/);
    expect(MM).toMatch(/\[repaired addObject:@"glassViewSuperview"\];/);
    expect(MM).toMatch(/SetS\(o, "engineInUse", b\.glass \? @"NSGlassEffectView"/);
  });

  it('the strip asks for it when the switch is on (macOS 26), and for the old material otherwise', () => {
    const B = read('lib/backdrop.js');
    expect(B).toMatch(/if \(IS_MAC && o\.material === 'acrylic'\) o\.material = _macLiquidGlass \? 'liquidGlass' : MAC_MATERIAL;/);
    expect(B).toMatch(/setMacLiquidGlass,/);
    expect(read('lib/windowManager.js')).toMatch(/try \{ backdrop\.setMacLiquidGlass\(useLiquidGlass\); \} catch \{\}/);
    expect(read('native/qm-backdrop/index.js')).toMatch(/entry\.materialOpts\.material = o\.material === 'none' \? 'none' : String\(o\.material\);/);
  });
});

describe('the strip glass is tinted dark, like the app', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');

  it('the native side sets NSGlassEffectView.tintColor, guarded, on create and on reuse', () => {
    expect(MM).toMatch(/if \(!\[b\.glass respondsToSelector:NSSelectorFromString\(@"setTintColor:"\)\]\) return;/);
    expect(MM).toMatch(/\[b\.glass setValue:c forKey:@"tintColor"\];/);
    const br = cutBetween(MM, '} else if (matName == "liquidGlass" && glassCls) {', 'NSVisualEffectMaterial mat = NSVisualEffectMaterialHUDWindow;');
    expect((br.match(/ApplyGlassTint\(b\);/g) || []).length).toBe(2);
    expect(MM).toMatch(/if \(opts\.Has\("glassTint"\) && opts\.Get\("glassTint"\)\.IsObject\(\)\)/);
  });

  it('JS sends no glass tint by default (the main window has none), overridable with QM_LIQUID_TINT, and the facade passes it through', () => {
    const B = read('lib/backdrop.js');
    expect(B).toMatch(/Number\(process\.env\.QM_LIQUID_TINT\)/);
    expect(B).toMatch(/n >= 0 && n <= 1 \? n : 0;/);
    expect(B).toMatch(/if \(IS_MAC && o\.material === 'liquidGlass' && o\.glassTint === undefined\) \{\s*o\.glassTint = \{ \.\.\.MAC_TINT_RGB, a: MAC_LIQUID_TINT_ALPHA \};/);
    expect(read('native/qm-backdrop/index.js')).toMatch(/if \(o\.glassTint !== undefined\) entry\.materialOpts\.glassTint = o\.glassTint;/);
  });
});

describe('one look whatever has focus', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');

  it('the native pin finds every NSGlassEffectView and holds its CASDFLayer, re-applied on focus changes', () => {
    expect(MM).toMatch(/if \(\[NSStringFromClass\(l\.class\) isEqualToString:@"CASDFLayer"\]\) \{\s*\[l removeAnimationForKey:@"opacity"\];\s*l\.opacity = op;/);
    expect(MM).toMatch(/if \(glassCls && \[v isKindOfClass:glassCls\]\)/);
    for (const n of ['NSWindowDidBecomeKeyNotification', 'NSWindowDidResignKeyNotification', 'NSApplicationDidBecomeActiveNotification', 'NSApplicationDidResignActiveNotification', 'NSWindowWillCloseNotification']) {
      expect(MM).toContain(n);
    }
    expect(MM).toMatch(/exports\.Set\("pinGlassLook",\s+Napi::Function::New\(env, PinGlassLook\)\);/);
    expect(MM).not.toMatch(/set_subduedState/);
  });

  it('both windows are pinned: the strip after each Liquid Glass setMaterial, the main window after apply', () => {
    const B = read('lib/backdrop.js');
    expect(B).toMatch(/const MAC_LIQUID_LOOK_OPACITY = String\(process\.env\.QM_LIQUID_LOOK \|\| ''\)\.trim\(\) === 'inactive' \? 0 : 1;/);
    expect(B).toMatch(/if \(IS_MAC && o\.material === 'liquidGlass' && res && res\.ok\) pinGlassLook\(win\);/);
    expect(read('lib/liquidGlass.js')).toMatch(/if \(id >= 0\) \{ try \{ require\('\.\/backdrop'\)\.pinGlassLook\(win\); \} catch \{\} \}/);
    expect(read('native/qm-backdrop/index.js')).toMatch(/if \(!addon \|\| typeof addon\.pinGlassLook !== 'function'\) return _fail\('unsupported'\);/);
  });
});

describe('glassProbe: a read-only diagnostic for the focus look', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  it('calls only zero-argument, non-setter, non-verb getters with number/BOOL results, and is optional in the facade', () => {
    expect(MM).toMatch(/if \(\[name containsString:@":"\] \|\| \[name hasPrefix:@"set"\] \|\| \[name hasPrefix:@"_set"\]\) continue;/);
    expect(MM).toMatch(/if \(verb\) \{ into\.Set\(name\.UTF8String, Napi::String::New\(env, std::string\("\(not called\) "\) \+ rt\)\); continue; \}/);
    expect(MM).toMatch(/exports\.Set\("glassProbe",\s+Napi::Function::New\(env, GlassProbe\)\);/);
    const F = read('native/qm-backdrop/index.js');
    expect(F).toMatch(/if \(!addon \|\| typeof addon\.glassProbe !== 'function'\) return _fail\('unsupported'\);/);
    expect(F.slice(F.indexOf('const REQUIRED'), F.indexOf(']', F.indexOf('const REQUIRED')))).not.toMatch(/glassProbe/);
  });
});

describe('hold the focused recipe: snapshot and restore the backdrop filters', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');

  it('snapshots every input of every filter on every CABackdropLayer, only once the focused state has settled', () => {
    expect(MM).toMatch(/if \(\[NSStringFromClass\(l\.class\) isEqualToString:@"CABackdropLayer"\]\) \[out addObject:l\];/);
    expect(MM).toMatch(/for \(id k in \[f valueForKey:@"inputKeys"\]\)/);
    expect(MM).toMatch(/dispatch_after\(later\(0\.40\), dispatch_get_main_queue\(\), \^\{ pass\(true\); \}\);/);
    expect(MM).toMatch(/if \(inDesiredState\) \{\s*if \(!allowCapture\) return;/);
  });

  it('restores by cancelling the transition and committing fresh filter copies, on several passes', () => {
    const r = MM.slice(MM.indexOf('static bool RestoreFilters('), MM.indexOf('static void LookForGlass('));
    expect(r).toMatch(/if \(\[k hasPrefix:@"filters"\]\) \[l removeAnimationForKey:k\];/);
    expect(r).toMatch(/id fc = \[f conformsToProtocol:@protocol\(NSCopying\)\] \? \[f copy\] : f;/);
    expect(r).toMatch(/l\.filters = next;/);
    for (const t of ['0.12', '1.00', '2.00']) expect(MM).toContain(`dispatch_after(later(${t}), dispatch_get_main_queue(), ^{ pass(false); });`);
  });

  it('the trial\'s per-focus diagnostic logging is gone from both windows', () => {
    const W = read('lib/windowManager.js');
    expect(W).not.toMatch(/_logLook|_logMain|backdrop\.glassProbe\(|backdrop\.glassLookStats\(/);
  });
});

describe('a never-focused glass borrows the latest focused recipe (no switch at startup)', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  it('captures update the shared recipe, and a glass without its own snapshot restores from it', () => {
    expect(MM).toMatch(/static NSArray\* g_lastRecipe = nil;/);
    expect(MM).toMatch(/\[p\.snaps setObject:snap forKey:glass\];\s*g_lastRecipe = snap;/);
    expect(MM).toMatch(/if \(!snap\) snap = g_lastRecipe;/);
  });
});


describe('glass windows always look focused (appearance only)', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  const hold = MM.slice(MM.indexOf('static void HoldActiveLook('), MM.indexOf('static void BuildMask('));

  it('overrides only appearance queries, never real key or main status', () => {
    expect(hold).toMatch(/@"_hasActiveAppearance", @"_hasActiveAppearanceIgnoringKeyFocus"/);
    expect(hold).toMatch(/OverrideSel\(\[win class\], NSSelectorFromString\(s\), \(IMP\)QMAppearsActive, 'B'\);/);
    expect(hold).not.toMatch(/@"isKeyWindow"|@"isMainWindow"|@"canBecomeKeyWindow"/);
  });

  it('the key-change skip touches only the glass classes, never NSView (the web contents)', () => {
    expect(MM).toMatch(/if \(\[NSStringFromClass\(\[v class\]\) containsString:@"GlassEffectView"\]\s*&& \[v respondsToSelector:NSSelectorFromString\(@"_windowChangedKeyState"\)\]\)/);
  });

  it('every other window and view keeps the original implementation', () => {
    expect(MM).toMatch(/IMP orig = OrigImpFor\(self, sel\);\s*return orig \? \(\(BOOL \(\*\)\(id, SEL\)\)orig\)\(self, sel\) : NO;/);
    expect(MM).toMatch(/if \(!g_bypassKeySkip && InActiveLook\(w\) && !ReallyFocused\(w\)\)/);
    expect(MM).toMatch(/if \(cur == imp\) return;/);
  });

  it('is opt-out (QM_LIQUID_ACTIVE=0) and only with the focused look; the facade passes it through', () => {
    const B = read('lib/backdrop.js');
    expect(B).toMatch(/const MAC_LIQUID_ALWAYS_ACTIVE = MAC_LIQUID_LOOK_OPACITY === 1 && String\(process\.env\.QM_LIQUID_ACTIVE \|\| ''\)\.trim\(\) !== '0';/);
    expect(B).toMatch(/_call\('pinGlassLook', win, opacity, opacity === 1 && MAC_LIQUID_ALWAYS_ACTIVE\)/);
    expect(read('native/qm-backdrop/index.js')).toMatch(/addon\.pinGlassLook\(buf, opacity, !!activeLook\)/);
    expect(MM).toMatch(/if \(activeLook\) \{ HoldActiveLook\(win\);/);
  });

  it('the counters stay available on demand (glassLookStats), without logging on every focus change', () => {
    expect(read('native/qm-backdrop/src/vibrancy.mm')).toMatch(/o\.Set\("asks", asks\);/);
    expect(read('lib/windowManager.js')).not.toMatch(/alwaysFocused=/);
  });
});

describe('the strip holds the focused look too', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  const hold = MM.slice(MM.indexOf('static void HoldActiveLook('), MM.indexOf('static void BuildMask('));

  it('the one refresh runs as if focused, and only that synchronous call is forced', () => {
    expect(hold).toMatch(/OverrideSel\(\[win class\], @selector\(isKeyWindow\), \(IMP\)QMForcedKey, 'B'\);/);
    expect(hold).toMatch(/OverrideSel\(\[NSApp class\], @selector\(isActive\), \(IMP\)QMForcedAppActive, 'B'\);/);
    expect(hold).toMatch(/g_forceFocusedRefresh = true;[\s\S]*objc_msgSend\)\(v, kcs\)[\s\S]*g_forceFocusedRefresh = false;/);
    expect(MM).toMatch(/if \(g_forceFocusedRefresh && InActiveLook\(\(NSWindow\*\)self\)\)/);
  });

  it('a really focused window may still update (always to the focused look); only the update away is skipped', () => {
    expect(MM).toMatch(/static bool ReallyFocused\(NSWindow\* w\) \{ return w\.isKeyWindow && NSApp\.isActive; \}/);
  });

  it('with the look held natively, the backstop restore only fires on a glass that went flat anyway', () => {
    expect(MM).toMatch(/if \(p\.activeLook && !WentFlat\(bds, snap\)\) return;/);
    expect(MM).toMatch(/\[live doubleValue\] == 0 && \[want doubleValue\] > 0\) return true;/);
    expect(MM).toMatch(/p\.activeLook = InActiveLook\(win\);/);
  });
});

describe('Liquid Glass: the strip family carries the main window shade', () => {
  it('the CSS fallback is the shade at the default slider position', async () => {
    const g = (await import('../../../lib/glassShade.js')).default;
    const B = (await import('../../../lib/backdrop.js')).default;
    expect(g.css(B.MAC_OVERLAY_ALPHA_USER_DEFAULT, { liquid: true })).toBe('rgba(18,18,18,0)');
    expect(read('css/overlay/01-tokens.css')).toMatch(/\[data-platform=darwin\]\.qm-liquid-glass\{\s*--bg-base: rgba\(18,18,18,0\);/);
  });

  it('with Liquid Glass on, every strip-family shade is the app shade; off, it is unchanged', async () => {
    const backdrop = (await import('../../../lib/backdrop.js')).default;
    expect(backdrop.macStripAlpha(0.6)).toBeCloseTo(0.6, 6);
    backdrop.setMacLiquidGlass(true);
    try {
      expect(backdrop.macStripAlpha(0.6)).toBeCloseTo(0.33, 6);
      expect(backdrop.macStripVars(0.6)['--qm-glass-shade']).toBe(backdrop.macTintCss(0.33));
      expect(backdrop.macStripVars(0.6)['--bg']).toBe(backdrop.macTintCss(0.33));
      expect(backdrop.macStripVars(-0.2)['--qm-glass-shade']).toBe('rgba(18,18,18,0)');
    } finally {
      backdrop.setMacLiquidGlass(false);
    }
  });

  it('the strip-family shade is a native layer under Liquid Glass too, on the same curve as the app', () => {
    const B = read('lib/backdrop.js');
    expect(B).not.toMatch(/if \(_macLiquidGlass\) \{ bd\.setTint\(win, \{ r, g, b, a: 0 \}\); return false; \}/);
    expect(B).toMatch(/require\('\.\/glassShade'\)\.shade\(_glassTint\.a, \{ liquid: _macLiquidGlass \}\)/);
  });

  it('"a border while the animation happens" at frost: the tint rides the glass\'s own mask, never a CSS clip', () => {
    const MM = read('native/qm-backdrop/src/vibrancy.mm');
    const ensure = MM.slice(MM.indexOf('static void EnsureTintLayer('), MM.indexOf('static void ClearMasks('));
    expect(ensure).toMatch(/CALayer\* host = b\.vev \? b\.vev\.layer : \(\(b\.glass && b\.container\) \? b\.container\.layer : nil\);/);
    expect(ensure).toMatch(/\[host addSublayer:b\.tint\];/);
    expect(MM).toMatch(/BuildMask\(b, win, CGRectIsNull\(b\.shape\) \? b\.container\.bounds : b\.shape, b\.radius\);\n {8}EnsureTintLayer\(b\);/);
    expect(MM).toMatch(/DropTint\(b\);\s*if \(b\.glass\) \{ \[b\.glass removeFromSuperview\]; b\.glass = nil; \}\s*b\.glass = \[\[glassCls alloc\] initWithFrame:GlassFrame\(b\)\];/);
  });
});

describe('the glass view\'s own rim is never on screen', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  it('every place the glass is sized uses the bled frame, never the bare container bounds', () => {
    expect(MM).toMatch(/return CGRectInset\(b\.container\.bounds, -kGlassRimBleed, -kGlassRimBleed\);/);
    expect(MM).toMatch(/\[\[glassCls alloc\] initWithFrame:GlassFrame\(b\)\]/);
    expect(MM).not.toMatch(/b\.glass\.frame = b\.container\.bounds;/);
    expect((MM.match(/b\.glass\.frame = GlassFrame\(b\);/g) || []).length).toBeGreaterThanOrEqual(2);
    expect((MM.match(/FitGlass\(b\);/g) || []).length).toBeGreaterThanOrEqual(4);
  });
});

describe('Liquid Glass is automatic: on wherever it works, with safety nets', () => {
  const mem = (init = {}) => {
    const d = { ...init };
    return { get: (k, def) => (k in d ? d[k] : def), set: (k, v) => { d[k] = v; }, _d: d };
  };
  const withAddon = () => {
    asMac('26.0');
    const lg = fresh();
    lg._setAddonForTest({ addView: () => 1 });
    return lg;
  };

  it('never chosen = automatic, and on', () => {
    const lg = withAddon();
    const d = lg.decide(mem(), { reducedTransparency: false });
    expect(d).toMatchObject({ use: true, mode: 'auto' });
  });

  it('an explicit choice is always respected, both ways', () => {
    const lg = withAddon();
    expect(lg.decide(mem({ liquidGlass: false }), { reducedTransparency: false }).use).toBe(false);
    expect(lg.decide(mem({ liquidGlass: true, liquidGlassAutoBlocked: 'x' }), { reducedTransparency: true }).use).toBe(true);
  });

  it('automatic stays off with Reduce transparency, or once a safety net has blocked it', () => {
    const lg = withAddon();
    expect(lg.decide(mem(), { reducedTransparency: true })).toMatchObject({ use: false, reason: 'Reduce transparency is on' });
    expect(lg.decide(mem({ liquidGlassAutoBlocked: 'the glass failed to attach' }), { reducedTransparency: false }).use).toBe(false);
  });

  it('older macOS and a module that will not load stay off', () => {
    asMac('15.6'); expect(fresh().decide(mem(), { reducedTransparency: false }).use).toBe(false);
    asMac('26.0');
    const lg = fresh();
    lg._setAddonForTest(null);
    expect(lg.decide(mem(), { reducedTransparency: false }).use).toBe(false);
  });

  it('blockAuto only ever touches automatic mode', () => {
    const lg = withAddon();
    const auto = mem();
    expect(lg.blockAuto(auto, 'why')).toBe(true);
    expect(auto._d.liquidGlassAutoBlocked).toBe('why');
    const chosen = mem({ liquidGlass: true });
    expect(lg.blockAuto(chosen, 'why')).toBe(false);
    expect(chosen._d.liquidGlassAutoBlocked).toBeUndefined();
  });

  it('the crash breaker: two dirty sessions WITH it on, packaged builds only', () => {
    const lg = withAddon();
    const on = () => mem({ liquidGlassInUse: true });
    expect(lg.noteLaunchOutcome(on(), { dirtyStreak: 1 }, { packaged: true }).tripped).toBe(false);
    expect(lg.noteLaunchOutcome(mem({ liquidGlassInUse: false }), { dirtyStreak: 3 }, { packaged: true }).tripped).toBe(false);
    expect(lg.noteLaunchOutcome(on(), { dirtyStreak: 2 }, { packaged: false }).devSkipped).toBe(true);
    const st = on();
    expect(lg.noteLaunchOutcome(st, { dirtyStreak: 2 }, { packaged: true }).tripped).toBe(true);
    expect(st._d.liquidGlassAutoBlocked).toMatch(/2 unclean shutdowns/);
  });

  it('wired: the breaker runs at boot; a failed attach falls back in the same launch; Settings shows the automatic state', () => {
    expect(read('main.js')).toMatch(/require\('\.\/lib\/liquidGlass'\)\.noteLaunchOutcome\(store, outcome\)/);
    const W = read('lib/windowManager.js');
    const fb = W.slice(W.indexOf('if (liquidGlass.apply(state.mainWindow) < 0) {'), W.indexOf("state.mainWindow.loadFile(path.join(__dirname, '..', 'overlay.html'));"));
    expect(fb).toMatch(/state\.mainWindow\.setVibrancy\('hud'\)/);
    expect(fb).toMatch(/backdrop\.setMacLiquidGlass\(false\)/);
    expect(fb).toMatch(/liquidGlass\.blockAuto\(store, 'the glass failed to attach'\)/);
    expect(fb).toMatch(/classList\.remove\('qm-liquid-glass'\)/);
    expect(W).toMatch(/store\.set\('liquidGlassInUse', useLiquidGlass\)/);
    expect(read('ipc/settings.js')).toMatch(/liquidGlass: d\.mode === 'on' \|\| \(d\.mode === 'auto' && d\.use\),/);
  });
});

describe('minimize / restore: the Dock animates a picture of the glass', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  const w = MM.slice(MM.indexOf('static void WatchMiniaturize('), MM.indexOf('static void BuildMask('));

  it('before the snapshot: the window as seen (glass included) is captured and laid over it, rounded, committed at once', () => {
    expect(w).toMatch(/NSWindowWillMiniaturizeNotification/);
    expect(w).toMatch(/NSImage\* shot = host \? CaptureWindowAsSeen\(w\) : nil;/);
    expect(w).toMatch(/PlaceDockShot\(w, lp, shot\);/);
    const place = MM.slice(MM.indexOf('static void PlaceDockShot('), MM.indexOf('static void CaptureScreenAsSeen('));
    expect(place).toMatch(/iv\.layer\.cornerRadius = kDockShotRadius;/);
    expect(place).toMatch(/\[host addSubview:iv positioned:NSWindowAbove relativeTo:nil\];/);
    expect(w).toMatch(/\[CATransaction flush\];/);
    const shotPath = w.slice(w.indexOf('if (shot) {'), w.indexOf('} else {', w.indexOf('if (shot) {')));
    expect(shotPath).not.toMatch(/hidden = YES/);
  });

  it('the capture reads the composited screen at the window rect, resolved at run time', () => {
    expect(MM).toMatch(/dlsym\(RTLD_DEFAULT, "CGWindowListCreateImage"\)/);
    expect(MM).toMatch(/fn\(r, kQMOnScreenBelowIncluding, \(uint32_t\)win\.windowNumber, kQMImageBestResolution\)/);
    expect(MM).toMatch(/NSMaxY\(primary\.frame\) - NSMaxY\(f\)/);
    expect(MM).toMatch(/static const CGFloat kDockShotRadius = 16\.0;/);
  });

  it('on landing: the picture fades off the live glass; the stand-in is only a fallback, and says so', () => {
    expect(w).toMatch(/NSWindowDidDeminiaturizeNotification/);
    expect(w).toMatch(/shot\.animator\.alphaValue = 0;/);
    expect(w).toMatch(/completionHandler:\^\{ \[shot removeFromSuperview\]; \}\];/);
    expect(w).toMatch(/NSLog\(@"\[liquid-glass\] dock animation: capture unavailable, translucent stand-in"\);/);
  });

  it('wired for every Liquid Glass window, and torn down with it (the observers live in the look pin)', () => {
    expect(MM).toMatch(/if \(activeLook\) \{ HoldActiveLook\(win\); WatchMiniaturize\(win\); \}/);
    expect(MM).toMatch(/id {10}obs\[8\]/);
  });
});

describe('the Dock picture keeps the colour bleed (ScreenCaptureKit, minimize held for it)', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  const q = MM.slice(MM.indexOf('static void QMMiniaturize('), MM.indexOf('static void WatchMiniaturize('));

  it('miniaturize: is held for the capture, then proceeds with the picture in place', () => {
    expect(MM).toMatch(/OverrideSel\(\[win class\], @selector\(miniaturize:\), \(IMP\)QMMiniaturize, 'v'\);/);
    expect(q).toMatch(/if \(@available\(macOS 14\.0, \*\)\)/);
    expect(q).toMatch(/PlaceDockShot\(ww, it2->second, shot\); it2->second\.dockShotReady = true;/);
    expect(q).toMatch(/g_miniBypass = true;\s*\[ww miniaturize:nil\];\s*g_miniBypass = false;/);
  });

  it('never held longer than 0.35s, never twice, and a failure still minimizes', () => {
    expect(q).toMatch(/dispatch_time\(DISPATCH_TIME_NOW, \(int64_t\)\(0\.35 \* NSEC_PER_SEC\)\)[\s\S]{0,80}proceed\(nil\)/);
    expect(q).toMatch(/if \(finished\) return;\s*finished = true;/);
    expect(q).toMatch(/if \(it->second\.miniPending\) return;/);
  });

  it('captures the DISPLAY at the window rect, no cursor; weak-linked so macOS 11-13 still load', () => {
    const c = MM.slice(MM.indexOf('static void CaptureScreenAsSeen(NSWindow* w, void (^done)(NSImage*)) {'), MM.indexOf('static bool g_miniBypass'));
    expect(c).toMatch(/\[\[SCContentFilter alloc\] initWithDisplay:disp excludingWindows:@\[\]\]/);
    expect(c).toMatch(/cfg\.sourceRect = src;/);
    expect(c).toMatch(/cfg\.showsCursor = NO;/);
    expect(c).toMatch(/SCScreenshotManager captureImageWithFilter:filter configuration:cfg/);
    expect(read('native/qm-backdrop/binding.gyp')).toMatch(/"-weak_framework ScreenCaptureKit"/);
  });

  it('the will-miniaturize hook keeps a picture already in place instead of recapturing', () => {
    const w = MM.slice(MM.indexOf('static void WatchMiniaturize('), MM.indexOf('static void BuildMask('));
    expect(w).toMatch(/if \(lp\.dockShotReady\) \{\s*lp\.dockShotReady = false;/);
  });
});

describe('the settled open strip gets the main window\'s rim and colour bleed', () => {
  const MM = read('native/qm-backdrop/src/vibrancy.mm');
  const fit = cutBetween(MM, 'static void FitGlass(', 'static void ApplyGlassTint(Backdrop& b) {');

  it('fitted = the shape and its radius; unfitted = the bled frame', () => {
    expect(fit).toMatch(/const CGRect want = fit \? b\.shape : GlassFrame\(b\);/);
    expect(fit).toMatch(/setValue:@\(fit \? b\.radius : 0\.0\) forKey:@"cornerRadius"/);
  });

  it('a fitted glass follows every shape change, and reuse/repair keep the fit instead of resetting it', () => {
    expect(MM).toMatch(/b\.radius = rad;\s*FitGlass\(b\);/);
    expect(MM).toMatch(/b\.material = true;\s*ApplyGlassTint\(b\);\s*FitGlass\(b\);\s*\[CATransaction commit\];/);
    expect(MM).toMatch(/exports\.Set\("setGlassFit",\s+Napi::Function::New\(env, SetGlassFit\)\);/);
  });

  it('off at the start of every morph, on at the expand settle; the CSS panel edge stands down when fitted', () => {
    const W = read('lib/windowManager.js');
    const morph = W.slice(W.indexOf('function _runSurfaceMorph('), W.indexOf('if (mercury) {\n    _runMercury('));
    expect(morph.indexOf('backdrop.setGlassFit(win, false)')).toBeLessThan(morph.indexOf('_startMercuryStage(win, mercury)'));
    expect(morph).toMatch(/if \(expand\) \{[\s\S]{0,120}fitted = backdrop\.setGlassFit\(win, true\);[\s\S]{0,160}'--qm-panel-edge-on': fitted \? '0' : '1'/);
    const css = read('css/collapsed-pill.css');
    expect(css).toMatch(/\.surface\.is-panel > \.bar-edge \{\s*opacity: calc\(var\(--qm-panel-edge-on, 1\) \* var\(--qm-css-edge, 1\)\);/);
    expect(css).toMatch(/to {3}\{ opacity: calc\(var\(--qm-panel-edge-on, 1\) \* var\(--qm-css-edge, 1\)\); \}/);
  });

  it('macOS + Liquid Glass only, and optional in the facade (older binaries stay valid)', () => {
    expect(read('lib/backdrop.js')).toMatch(/if \(!IS_MAC \|\| !_macLiquidGlass \|\| !bd \|\| typeof bd\.setGlassFit !== 'function'\) return false;/);
    const F = read('native/qm-backdrop/index.js');
    expect(F.slice(F.indexOf('const REQUIRED'), F.indexOf(']', F.indexOf('const REQUIRED')))).not.toMatch(/setGlassFit/);
  });
});

describe('the sign-in and onboarding window wears it too', () => {
  const WM = read('lib/windowManager.js');
  const fn = WM.slice(WM.indexOf('function createOnboardingWindow('), WM.indexOf('function createOverlayWindow('));
  it('makes the main window\'s decision, from the store every caller now passes', () => {
    expect(fn).toMatch(/const _lg = \(isMac && store\) \? liquidGlass\.decide\(store\) : \{ use: false \};/);
    for (const f of ['main.js', 'ipc/auth.js']) {
      expect(read(f), f).not.toMatch(/createOnboardingWindow\(\)/);
      expect(read(f), f).toMatch(/createOnboardingWindow\(store\)/);
    }
  });
  it('is transparent and without vibrancy only under Liquid Glass, and never re-asserts vibrancy over it', () => {
    expect(fn).toMatch(/transparent: !isMac \|\| useLiquidGlass,/);
    expect(fn).toMatch(/\.\.\.\(useLiquidGlass \? \{\} : \{ vibrancy: 'hud', visualEffectState: 'active' \}\)/);
    expect(fn).toMatch(/if \(isMac && !useLiquidGlass\) try \{ state\.onboardingWindow\.setVibrancy\('hud'\); \} catch \{\}/);
  });
  it('a glass that fails to attach falls back to vibrancy in the same launch and blocks automatic', () => {
    expect(fn).toMatch(/if \(useLiquidGlass && liquidGlass\.apply\(state\.onboardingWindow\) < 0\) \{[\s\S]*?setVibrancy\('hud'\)[\s\S]*?liquidGlass\.blockAuto\(store,/);
  });
  it('records it for the crash breaker, and puts the card CSS in before the first show, glass or vibrancy', () => {
    expect(fn).toMatch(/store\.set\('liquidGlassInUse', useLiquidGlass\)/);
    const load = fn.slice(fn.indexOf('"did-finish-load"'));
    expect(load).toMatch(/if \(isMac\) \{[\s\S]{0,200}let _t = backdrop\.MAC_OVERLAY_ALPHA_USER_DEFAULT;\s*if \(store\) \{ try \{ _t = require\('\.\.\/ipc\/settings'\)\.glassTintFor\(store\); \}/);
    const css = load.indexOf('insertCSS(liquidGlass.onboardingCardCss(_t, { liquid: useLiquidGlass }))');
    expect(css).toBeGreaterThan(-1);
    expect(css).toBeLessThan(load.indexOf('state.onboardingWindow.show();'));
  });
  it('the card takes the app\'s shade at the user\'s slider, and the glass\'s corner', () => {
    const lg = fresh();
    const { css: shadeCss } = require(path.join(D, 'lib/glassShade.js'));
    expect(lg.onboardingCardCss(0.6)).toBe(`.is-mac .ob-window { background: ${shadeCss(0.6, { liquid: true })} !important; border-radius: ${lg.LIQUID_GLASS_RADIUS}px !important; }`);
    expect(lg.onboardingCardCss(0.6)).toContain('rgba(18,18,18,0.33)');
    expect(lg.onboardingCardCss(0)).toContain('rgba(18,18,18,0)');
    expect(lg.onboardingCardCss(undefined)).toBe(lg.onboardingCardCss(0));
    expect(lg.onboardingCardCss(0.5, { liquid: false })).toBe('.is-mac .ob-window { background: rgba(18,18,18,0.5) !important; }');
    expect(lg.onboardingCardCss(undefined, { liquid: false })).toBe('.is-mac .ob-window { background: rgba(18,18,18,0) !important; }');
  });
  it('on Windows the card is the main window\'s own ground, over the acrylic that carries the slider', () => {
    expect(read('onboarding.css')).toContain('.is-win .ob-window { border-radius: 10px; background: rgba(24, 24, 27, 0.3); }');
    expect(read('css/overlay/01-tokens.css')).toMatch(/\[data-platform=win32\] \{\s*--bg-base: rgba\(24, 24, 27, var\(--qm-win-shade, 0\.3\)\);/);
  });
});

describe('a calm surface where you read: the reading plate', () => {
  const g = require(path.join(D, 'lib/glassShade.js'));
  const total = (t) => 1 - (1 - g.shade(t, { liquid: true }).darkA) * (1 - g.readPlate(t, { liquid: true }));
  it('the reading area totals 62% at slider 60 (the shade the slider gives at 80), about 54% at 50, nothing at the default 0', () => {
    expect(total(0.6)).toBeCloseTo(0.62, 2);
    expect(total(0.5)).toBeCloseTo(0.54, 2);
    expect(total(0)).toBe(0);
    expect(g.shade(0.8, { liquid: true }).darkA).toBeCloseTo(0.62, 1);
  });
  it('scales to nothing at 0, holds above the default, and is off without Liquid Glass', () => {
    expect(g.readPlate(0, { liquid: true })).toBe(0);
    expect(g.readPlate(-0.3, { liquid: true })).toBe(0);
    expect(g.readPlate(0.3, { liquid: true })).toBeCloseTo(g.READ_PLATE_MAX / 2, 2);
    expect(g.readPlate(1, { liquid: true })).toBe(g.READ_PLATE_MAX);
    expect(g.readPlate(0.6)).toBe(0);
    expect(g.readPlateCss(0.6)).toBe('transparent');
  });
  it('the main window\'s CSS writes the same curve over the WHOLE window, so the sidebar and the content are one tint', () => {
    const css = read('css/overlay/02-layout.css');
    const m = /html\.qm-liquid-glass\{\s*--qm-plate:rgba\(18,18,18,min\(([\d.]+),calc\(var\(--bg-alpha,0\) \* ([\d.]+)\)\)\);\s*\}/.exec(css);
    expect(m, 'the plate').not.toBeNull();
    expect(css).toMatch(/html\.qm-liquid-glass \.app\{\s*background:linear-gradient\(var\(--qm-plate\),var\(--qm-plate\)\),var\(--bg-base\);/);
    expect(Number(m[1])).toBe(g.READ_PLATE_MAX);
    expect(Number(m[2])).toBe(g.READ_PLATE_SLOPE);
    expect(css).not.toMatch(/qm-liquid-glass \.main\{[^}]*background/);
    expect(read('css/overlay/03-sidebar.css')).toMatch(/\.sidebar\{[^}]*background:transparent/);
  });
  it('the strip gets it under the answer, pushed with its other shades', async () => {
    const backdrop = (await import('../../../lib/backdrop.js')).default;
    expect(backdrop.macStripVars(0.6)['--qm-read-plate']).toBe('transparent');
    backdrop.setMacLiquidGlass(true);
    try {
      expect(backdrop.macStripVars(0.6)['--qm-read-plate']).toBe(g.readPlateCss(0.6, { liquid: true }));
    } finally { backdrop.setMacLiquidGlass(false); }
    expect(read('css/strip/05-result.css')).toMatch(/\.result-section\.show \{ background: var\(--qm-read-plate, transparent\); \}/);
  });
});

describe('grey, not blue-purple', () => {
  it('the shade is a neutral grey in both copies, the native tint and every ground that must match it', () => {
    for (const f of ['lib/glassShade.js', 'src/shared/glassShade.js']) {
      expect(read(f), f).toMatch(/const DARK = Object\.freeze\(\{ r: 18, g: 18, b: 18 \}\);/);
    }
    expect(read('lib/backdrop.js')).toMatch(/const MAC_TINT_RGB = Object\.freeze\(\{ r: 18, g: 18, b: 18 \}\);/);
    for (const f of ['lib/backdrop.js', 'lib/windowManager.js', 'css/overlay/01-tokens.css', 'css/overlay/02-layout.css', 'css/strip/01-tokens.css', 'src/strip/strip-init.js', 'lib/glassShade.js']) {
      expect(read(f), f).not.toMatch(/18,\s*18,\s*24/);
    }
  });
  it('the ambient orbs are off over Liquid Glass', () => {
    expect(read('css/overlay/02-layout.css')).toMatch(/html\.qm-liquid-glass \.orb\{display:none;\}/);
  });
  it('the Home hero keeps its design over Liquid Glass: its wash and both orbs', () => {
    const css = read('css/overlay/04b-banner.css');
    expect(css).not.toMatch(/html\.qm-liquid-glass \.qm-hero/);
    expect(css).toMatch(/\.qm-hero \{[^}]*background: linear-gradient\(135deg,/);
    expect(css).toMatch(/\.qm-hero__orb--green \{[^}]*radial-gradient/);
    expect(css).toMatch(/\.qm-hero__orb--purple \{[^}]*radial-gradient/);
    expect(read('overlay.html')).toMatch(/<span class="qm-hero__orb qm-hero__orb--green"><\/span>\s*<span class="qm-hero__orb qm-hero__orb--purple"><\/span>/);
  });
});
