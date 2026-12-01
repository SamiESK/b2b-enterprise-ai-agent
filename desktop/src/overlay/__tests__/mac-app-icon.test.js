import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const {
  fingerprintBitmap, isBlankBitmap, isFlatBitmap, judgeIconBitmap,
  createIconLedger, bplistIconName, COLLISION_LIMIT,
} = require_(path.join(desktopRoot, 'lib/macAppIcon.js'));

// ── Bitmap builders — raw BGRA, the shape nativeImage.toBitmap() returns ──
const W = 32, H = 32;

/** A uniform block of one colour at one alpha. */
const solid = (b, g, r, a, w = W, h = H) => {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = a; }
  return buf;
};

/** Something with real internal structure — quadrants of different colours. */
const quadrants = (w = W, h = H) => {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const left = x < w / 2, top = y < h / 2;
      buf[i]     = left && top ? 220 : 20;    // B
      buf[i + 1] = left ? 30 : 200;           // G
      buf[i + 2] = top ? 240 : 10;            // R
      buf[i + 3] = 255;
    }
  }
  return buf;
};

describe('reading a macOS icon bitmap', () => {
  describe('blank', () => {
    it('calls a fully transparent image blank', () => {
      expect(isBlankBitmap(solid(200, 200, 200, 0), W, H)).toBe(true);
    });

    it('calls an image with a handful of opaque pixels blank', () => {
      const buf = solid(0, 0, 0, 0);
      for (let i = 0; i < 8; i++) buf[i * 4 + 3] = 255;   // 8 of 1024
      expect(isBlankBitmap(buf, W, H)).toBe(true);
    });

    it('does not call a real icon blank', () => {
      expect(isBlankBitmap(quadrants(), W, H)).toBe(false);
    });

    it('treats a truncated buffer as blank rather than reading past it', () => {
      expect(isBlankBitmap(Buffer.alloc(16), W, H)).toBe(true);
    });
  });

  describe('flat', () => {
    // This is the shape of the failure that reached the field: a plain
    // light-grey rounded square, opaque and correctly sized, that no earlier
    // guard could distinguish from a real icon.
    it('calls one flat colour flat', () => {
      expect(isFlatBitmap(solid(214, 214, 214, 255), W, H)).toBe(true);
    });

    it('tolerates the slight gradient a placeholder can carry', () => {
      const buf = solid(210, 210, 210, 255);
      for (let i = 0; i < W * H * 4; i += 4) { buf[i] += 4; buf[i + 1] += 4; buf[i + 2] += 4; }
      expect(isFlatBitmap(buf, W, H)).toBe(true);
    });

    it('does not call an icon with edges flat', () => {
      expect(isFlatBitmap(quadrants(), W, H)).toBe(false);
    });

    it('ignores the transparent margin around a real icon', () => {
      // A small opaque colourful core in a transparent field: the margin must
      // not be averaged in, or every icon would read as flat.
      const buf = solid(0, 0, 0, 0);
      for (let y = 8; y < 24; y++) {
        for (let x = 8; x < 24; x++) {
          const i = (y * W + x) * 4;
          buf[i] = x * 8 % 256; buf[i + 1] = 40; buf[i + 2] = 200; buf[i + 3] = 255;
        }
      }
      expect(isFlatBitmap(buf, W, H)).toBe(false);
    });

    it('declines to judge when there is almost nothing opaque', () => {
      // Too little evidence — blank/collision decide instead, not a coin flip.
      const buf = solid(0, 0, 0, 0);
      for (let i = 0; i < 6; i++) buf[i * 4 + 3] = 255;
      expect(isFlatBitmap(buf, W, H)).toBe(false);
    });
  });

  describe('fingerprint', () => {
    it('gives the same image the same print', () => {
      expect(fingerprintBitmap(quadrants(), W, H)).toBe(fingerprintBitmap(quadrants(), W, H));
    });

    it('gives different images different prints', () => {
      expect(fingerprintBitmap(quadrants(), W, H)).not.toBe(fingerprintBitmap(solid(10, 20, 30, 255), W, H));
    });

    it('survives a pixel of antialiasing, so two renders of one icon still match', () => {
      // The same app resolved natively and then via AppleScript differs
      // slightly. Those must compare EQUAL or the collision counter never
      // reaches the limit and a placeholder is never recognised.
      const a = quadrants();
      const b = quadrants();
      for (let i = 0; i < 400; i += 4) b[i] = Math.min(255, b[i] + 3);
      expect(fingerprintBitmap(a, W, H)).toBe(fingerprintBitmap(b, W, H));
    });

    it('returns null rather than a print it cannot stand behind', () => {
      expect(fingerprintBitmap(null, W, H)).toBeNull();
      expect(fingerprintBitmap(Buffer.alloc(8), W, H)).toBeNull();
      expect(fingerprintBitmap(quadrants(), 0, 0)).toBeNull();
    });

    it('works at any size — icons arrive at 16, 32 and 64', () => {
      for (const n of [16, 32, 64]) {
        expect(fingerprintBitmap(quadrants(n, n), n, n)).toEqual(expect.any(String));
      }
    });
  });
});

describe('the collision ledger', () => {
  it('accepts an icon no one else has', () => {
    const ledger = createIconLedger();
    expect(ledger.record('/Applications/Slack.app', 'aaa').generic).toBe(false);
  });

  it('lets two apps legitimately share an icon', () => {
    // An app and its helper, or one app aliased into two locations.
    const ledger = createIconLedger();
    ledger.record('/Applications/Foo.app', 'shared');
    expect(ledger.record('/Applications/Foo Helper.app', 'shared').generic).toBe(false);
  });

  it('condemns an icon once too many unrelated apps are handed it', () => {
    const ledger = createIconLedger();
    let verdict;
    for (let i = 0; i < COLLISION_LIMIT; i++) {
      verdict = ledger.record(`/Applications/App${i}.app`, 'placeholder');
    }
    expect(verdict.generic).toBe(true);
  });

  it('names the earlier holders so their caches can be cleaned out', () => {
    // They were cached before there was enough evidence to condemn the image.
    const ledger = createIconLedger();
    let verdict;
    for (let i = 0; i < COLLISION_LIMIT; i++) {
      verdict = ledger.record(`/Applications/App${i}.app`, 'placeholder');
    }
    expect(verdict.alsoDrop).toHaveLength(COLLISION_LIMIT - 1);
    expect(verdict.alsoDrop).not.toContain(`/Applications/App${COLLISION_LIMIT - 1}.app`);
  });

  it('asks for the cleanup exactly once', () => {
    // Only the call that crosses the line owes a list; re-asking afterwards
    // would evict the same paths on every enumeration, forever.
    const ledger = createIconLedger();
    for (let i = 0; i < COLLISION_LIMIT; i++) ledger.record(`/Applications/App${i}.app`, 'p');
    const again = ledger.record('/Applications/AppNew.app', 'p');
    expect(again.generic).toBe(true);
    expect(again.alsoDrop).toEqual([]);
  });

  it('does not count one app twice towards the limit', () => {
    // The same bundle re-resolved on every focus change must never be able to
    // condemn its own perfectly good icon.
    const ledger = createIconLedger();
    for (let i = 0; i < COLLISION_LIMIT + 3; i++) {
      expect(ledger.record('/Applications/Slack.app', 'slack').generic).toBe(false);
    }
  });

  it('keeps condemning an image it has already condemned', () => {
    const ledger = createIconLedger();
    for (let i = 0; i < COLLISION_LIMIT; i++) ledger.record(`/Applications/App${i}.app`, 'p');
    expect(ledger.isCondemned('p')).toBe(true);
    expect(ledger.record('/Applications/Later.app', 'p').generic).toBe(true);
  });

  it('ignores a record with nothing to record', () => {
    const ledger = createIconLedger();
    expect(ledger.record('/Applications/A.app', null).generic).toBe(false);
    expect(ledger.record(null, 'print').generic).toBe(false);
    expect(ledger._size()).toBe(0);
  });
});

describe('the whole verdict', () => {
  it('passes a real icon', () => {
    const v = judgeIconBitmap(quadrants(), W, H);
    expect(v.ok).toBe(true);
    expect(v.print).toEqual(expect.any(String));
  });

  it('rejects the placeholder square, and says why', () => {
    expect(judgeIconBitmap(solid(214, 214, 214, 255), W, H)).toMatchObject({ ok: false, reason: 'flat' });
  });

  it('rejects an empty image, and says why', () => {
    expect(judgeIconBitmap(solid(0, 0, 0, 0), W, H)).toMatchObject({ ok: false, reason: 'blank' });
  });

  it('rejects what it cannot decode rather than guessing', () => {
    expect(judgeIconBitmap(Buffer.alloc(4), W, H)).toMatchObject({ ok: false, reason: 'undecodable' });
  });
});

// ── Wiring ────────────────────────────────────────────────────────────────────
// The pure core above is worthless if a caller still takes an unverified icon.
// These pin the call sites, which need a live Electron main process to run.

const read = (rel) => readFileSync(path.join(desktopRoot, rel), 'utf8');

describe('every macOS icon reaches the UI through the resolver', () => {
  it('macCapture exports the resolver and the stale-path drain', () => {
    const src = read('lib/macCapture.js');
    expect(src).toMatch(/async function resolveMacAppIcon\(bundlePath\)/);
    expect(src).toMatch(/function takeStaleIconPaths\(\)/);
    expect(src).toMatch(/resolveMacAppIcon,/);
    expect(src).toMatch(/takeStaleIconPaths,/);
  });

  it('the resolver returns null instead of an icon it could not verify', () => {
    const src = read('lib/macCapture.js');
    const body = src.slice(src.indexOf('async function resolveMacAppIcon'));
    const end = body.indexOf('\nmodule.exports');
    const fn = body.slice(0, end > 0 ? end : 2000);
    // Every accepted return is gated on a verdict; the fall-through is null.
    expect(fn).toMatch(/if \(verdict\.ok\) return \{ dataUrl, source/);
    expect(fn).toMatch(/return null;/);
  });

  it('the bundle\'s own icon first; the AppleScript source last and rate-limited', () => {
    // AppleScript spawns a process that enumerates every running application.
    // N of those at once is how a whole batch times out and falls through to
    // the placeholder that this change exists to stop shipping.
    const src = read('lib/macCapture.js');
    const order = ['bundle-icns', 'applescript'].map(s => src.indexOf(`['${s}'`));
    expect(order[0]).toBeGreaterThan(0);
    expect(order[0]).toBeLessThan(order[1]);
    expect(src).toMatch(/_withAppleScriptSlot\(\(\) => getAppIconMac/);
    expect(src).toMatch(/_AS_ICON_CONCURRENCY = \d+/);
  });

  it('app.getFileIcon is not a macOS source: it answers for the file TYPE, the generic icon for every .app', () => {
    // Chromium's icon_loader_mac.mm: GroupForFilepath reads NSURLContentTypeKey
    // and ReadIcon asks -[NSWorkspace iconForContentType:], so for any .app the
    // answer is the generic application icon, and IconManager caches that one
    // image for every .app asked after. It sat FIRST in the resolver believing
    // it was per-file; the ledger condemns a print only once four bundles share
    // it, so the first three apps resolved in every process wore the white
    // square and were cached with it (Insights' lists, 2026-10-25: Claude and
    // Messages white, Safari a document).
    const src = read('lib/macCapture.js');
    expect(src).not.toMatch(/\['getFileIcon'/);
    expect(src).not.toMatch(/_getFileIconDataUrl/);
    expect(src.match(/app\.getFileIcon\(/g) || []).toHaveLength(0);
  });

  it('getFileIcon is never asked for the large size', () => {
    // size:'large' trips a NOTREACHED in packaged builds off the main thread.
    const src = read('lib/macCapture.js');
    expect(src).not.toMatch(/getFileIcon\([^)]*size:\s*'large'/);
  });

  it('each source is one source — no unverified fallback hidden inside one', () => {
    // getAppIconMac used to end with its own app.getFileIcon fallback, which is
    // where the white squares came from: the generic icon of the .app type,
    // and the function reported success.
    const src = read('lib/macCapture.js');
    const start = src.indexOf('async function getAppIconMac');
    expect(start).toBeGreaterThan(0);
    // The function ends at the next brace in column 0.
    const end = src.indexOf('\n}\n', start);
    expect(end).toBeGreaterThan(start);
    expect(src.slice(start, end)).not.toMatch(/getFileIcon/);
  });

  it('the focus tracker verifies before the Screen Context chip shows an icon', () => {
    const src = read('lib/focusTracker.js');
    const fn = src.slice(src.indexOf('async function _getFileIconSafe'));
    const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
    expect(body).toMatch(/darwin/);
    expect(body).toMatch(/resolveMacAppIcon/);
  });

  it('the picker asks the resolver, not a raw source', () => {
    const src = read('ipc/strip.js');
    expect(src).toMatch(/resolveMacAppIcon\(iconPath\)/);
    // The old chain called these two directly and took whatever came back.
    expect(src).not.toMatch(/await getAppIconFromBundle\(/);
    expect(src).not.toMatch(/await getAppIconMac\(/);
  });

  it('an unverified icon is never cached, on either path', () => {
    // The cache is persisted, so one placeholder written here used to pin white
    // squares in place across every future launch.
    // The picker's list (2026-10-27) resolves its missing icons behind the list
    // (lib/openAppIcons.js): through the verifying resolver, and only a result
    // it vouched for is saved.
    const strip = read('ipc/strip.js');
    expect(strip).toContain('resolve: (iconPath) => resolveMacAppIcon(iconPath),');
    const fill = read('lib/openAppIcons.js');
    expect(fill).toMatch(/if \(!got \|\| !got\.dataUrl\) return;[\s\S]{0,120}?persist\(iconPath, got\.dataUrl\)/);

    const ft = read('lib/focusTracker.js');
    expect(ft).toMatch(/const got = await resolveMacAppIcon\(iconPath\)[\s\S]{0,400}?if \(got\) persistIcon\(iconPath, got\.dataUrl\);/);
  });

  it('bumps the cache version so a poisoned cache re-extracts', () => {
    // Anyone already holding placeholder icons on disk would otherwise keep
    // showing white squares no matter how good the resolver gets. 11: the
    // getFileIcon-first era cached the type's generic icon for the first three
    // bundles of every process.
    const src = read('lib/focusTracker.js');
    const m = src.match(/const ICON_CACHE_VERSION = (\d+)/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeGreaterThanOrEqual(11);
  });

  it('retroactively drops placeholder icons already cached', () => {
    expect(read('lib/focusTracker.js')).toMatch(/function _dropStaleIcons\(paths\)/);
    expect(read('lib/focusTracker.js')).toMatch(/_dropStaleIcons\(takeStaleIconPaths\(\)\)/);
    expect(read('ipc/strip.js')).toMatch(/takeStaleIconPaths\(\)/);
  });
});

describe('the renderer still has somewhere to fall back to', () => {
  it('draws a letter tile when no icon was established', () => {
    // This is the whole payoff: a verified failure now reaches a fallback that
    // reads as an app, instead of a plausible grey square that reads as a bug.
    const src = read('src/overlay/context-picker.js');
    expect(src).toMatch(/_letterTile/);
    expect(src).toMatch(/el\.appendChild\(_letterTile\(\)\);/);
  });
});

describe('CFBundleIconFile in a binary plist', () => {
  // Xcode writes binary plists by default, so most installed apps used to take
  // the give-up path, and we went looking for an AppIcon.icns that mostly isn't
  // there (Slack's is electron.icns).

  /** A key followed by its short-ASCII value, as a bplist lays them out. */
  const shortStr = (key, value) => Buffer.concat([
    Buffer.from('bplist00', 'latin1'),
    Buffer.from([0x50 | key.length]), Buffer.from(key, 'latin1'),
    Buffer.from([0x50 | value.length]), Buffer.from(value, 'latin1'),
  ]);

  /** The same, with a value long enough to need its own length object. */
  const longStr = (key, value) => Buffer.concat([
    Buffer.from('bplist00', 'latin1'),
    Buffer.from([0x50 | key.length]), Buffer.from(key, 'latin1'),
    Buffer.from([0x5f, 0x10, value.length]), Buffer.from(value, 'latin1'),
  ]);

  it('reads the declared name instead of guessing AppIcon', () => {
    expect(bplistIconName(shortStr('CFBundleIconFile', 'electron.icns'))).toBe('electron.icns');
  });

  it('reads a name too long for the short form', () => {
    const name = 'Adobe Photoshop 2026 Application.icns';
    expect(bplistIconName(longStr('CFBundleIconFile', name))).toBe(name);
  });

  it('accepts a name with no extension — plenty of bundles omit it', () => {
    expect(bplistIconName(shortStr('CFBundleIconFile', 'app'))).toBe('app');
  });

  it('falls back when the key is absent', () => {
    expect(bplistIconName(shortStr('CFBundleName', 'Slack'))).toBe('AppIcon');
  });

  it('falls back when what follows the key is not a string object', () => {
    // Misreading the table must not produce a confident wrong answer.
    const buf = Buffer.concat([
      Buffer.from('bplist00CFBundleIconFile', 'latin1'),
      Buffer.from([0x10, 0x2a]),   // an integer, not a string
    ]);
    expect(bplistIconName(buf)).toBe('AppIcon');
  });

  it('falls back rather than reading past the end of the buffer', () => {
    const buf = Buffer.concat([
      Buffer.from('bplist00CFBundleIconFile', 'latin1'),
      Buffer.from([0x5f, 0x10, 60]), Buffer.from('short', 'latin1'),
    ]);
    expect(bplistIconName(buf)).toBe('AppIcon');
  });

  it('rejects a value that does not look like a filename', () => {
    expect(bplistIconName(shortStr('CFBundleIconFile', 'bin'))).toBe('AppIcon');
  });

  it('survives being handed nothing', () => {
    expect(bplistIconName(null)).toBe('AppIcon');
    expect(bplistIconName(Buffer.alloc(0))).toBe('AppIcon');
  });

  it('is what the bundle reader actually calls', () => {
    expect(read('lib/macCapture.js')).toMatch(/return _bplistIconName\(buf\)/);
  });
});
