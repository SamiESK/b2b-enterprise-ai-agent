// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

// ── A company's app updates itself, from its own feed and nothing else ───────
//
// 2026-11-02: "yeah build the update feed for company app". Each company build
// is published to companies/<id>/ on QuickMind's update host
// (apps.yml), and the company's installed apps update from there
// (ADR 0037 addendum). The one thing that must never happen: a company's app
// following QuickMind's own feed (the root), which would replace it with
// QuickMind, or another company's folder. Builds from before this have no feed
// and stay as they are.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const req = createRequire(import.meta.url);
const F = req(path.join(D, 'lib/companyFeed.js'));

const ID = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const HOST = 'https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev/';
const OWN = `${HOST}companies/${ID}/`;

describe('lib/companyFeed.js: the company\'s folder on the update host', () => {
  it('a company\'s feed is its folder under QuickMind\'s host, with or without a trailing slash or a sub-folder', () => {
    expect(F.folderFor(ID)).toBe(`companies/${ID}`);
    expect(F.companyFeedUrl(HOST, ID)).toBe(OWN);
    expect(F.companyFeedUrl(HOST.replace(/\/$/, ''), ID.toUpperCase())).toBe(OWN);
    expect(F.companyFeedUrl('https://updates.example.com/qm/', ID)).toBe(`https://updates.example.com/qm/companies/${ID}/`);
  });

  it('refuses what is not a company id or not a plain https folder', () => {
    expect(() => F.folderFor('../latest')).toThrow(/not a company id/);
    expect(() => F.folderFor('')).toThrow(/not a company id/);
    expect(() => F.companyFeedUrl('http://pub.r2.dev/', ID)).toThrow(/https/);
    expect(() => F.companyFeedUrl('https://pub.r2.dev/?x=1', ID)).toThrow(/plain folder/);
    expect(() => F.companyFeedUrl('not a url', ID)).toThrow(/update host/);
  });

  it('only the company\'s own folder is its feed: never QuickMind\'s root, never another company\'s', () => {
    expect(F.isOwnFeed(OWN, ID)).toBe(true);
    expect(F.isOwnFeed(OWN.replace(/\/$/, ''), ID.toUpperCase())).toBe(true);
    expect(F.isOwnFeed(HOST, ID)).toBe(false);                                   // QuickMind's own feed
    expect(F.isOwnFeed(`${HOST}companies/${OTHER}/`, ID)).toBe(false);          // another company
    expect(F.isOwnFeed(`${HOST}companies/${ID}/../${OTHER}/`, ID)).toBe(false);  // a way out of the folder
    expect(F.isOwnFeed(`${HOST}companies/${ID}/sub/`, ID)).toBe(false);
    expect(F.isOwnFeed(OWN.replace('https:', 'http:'), ID)).toBe(false);
    expect(F.isOwnFeed(`${OWN}?x=1`, ID)).toBe(false);
    expect(F.isOwnFeed(null, ID)).toBe(false);
    expect(F.isOwnFeed(OWN, 'not-an-id')).toBe(false);
  });
});

describe('updatesFor: which apps update, and from where', () => {
  const dirs = [];
  const resources = (yml) => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'qm-feed-'));
    dirs.push(d);
    if (yml != null) writeFileSync(path.join(d, 'app-update.yml'), yml);
    return d;
  };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const company = { id: ID, name: 'GOFSCO' };

  it('QuickMind\'s own app updates as always', () => {
    expect(F.updatesFor({ enterprise: false }, { resourcesPath: resources(`provider: generic\nurl: ${HOST}\n`) })).toEqual({ enabled: true, why: null, company: null });
  });

  it('a company build updates from its own folder, read from the app-update.yml electron-builder wrote', () => {
    const r = F.updatesFor({ enterprise: true, bundled: true, company }, {
      resourcesPath: resources(`provider: generic\nurl: ${OWN}\nchannel: latest\nupdaterCacheDirName: gofsco-updater\npublisherName:\n  - Sami Eskirjeh\n`),
    });
    expect(r).toEqual({ enabled: true, why: null, company: { id: ID, feedUrl: OWN } });
    expect(F.bakedFeedUrl(resources(`url: '${OWN}'\n`))).toBe(OWN);   // quoted, as YAML may write it
  });

  it('a company build whose feed is QuickMind\'s, or another company\'s, or none, does not update', () => {
    for (const yml of [`url: ${HOST}\n`, `url: ${HOST}companies/${OTHER}/\n`, 'provider: generic\n', null]) {
      const r = F.updatesFor({ enterprise: true, bundled: true, company }, { resourcesPath: resources(yml) });
      expect(r.enabled, String(yml)).toBe(false);
      expect(r.company).toBe(null);
    }
    // the GOFSCO builds out there today: no feed at all
    expect(F.updatesFor({ enterprise: true, bundled: true, company }, { resourcesPath: resources(null) }).why).toMatch(/no update feed/);
  });

  it('QuickMind\'s installer activated with a company key does not update (its feed is QuickMind\'s)', () => {
    const r = F.updatesFor({ enterprise: true, bundled: false, company }, { resourcesPath: resources(`url: ${HOST}\n`) });
    expect(r.enabled).toBe(false);
  });
});

// ── The real ipc/updater.js in a company's app ───────────────────────────────
function loadUpdater(opts) {
  const userData = mkdtempSync(path.join(os.tmpdir(), 'qm-upd-'));
  const handlers = {};
  const sent = [];
  const updater = new EventEmitter();
  updater.checkForUpdates = vi.fn(async () => { throw new Error('Cannot find latest.yml in the latest release artifacts (HttpError: 404)'); });
  updater.downloadUpdate = vi.fn(async () => []);
  updater.quitAndInstall = vi.fn();
  updater.setFeedURL = vi.fn();
  const win = { isDestroyed: () => false, webContents: { send: (ch, d) => sent.push([ch, d]) }, isVisible: () => false, isMinimized: () => false, isFocused: () => false };
  const fakes = {
    electron: {
      app: { isPackaged: true, on: vi.fn(), getPath: () => userData, getVersion: () => '1.0.5' },
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
      powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' },
    },
    'electron-updater': { autoUpdater: updater },
  };
  const set = (id, exports) => { const f = req.resolve(id, { paths: [D] }); req.cache[f] = { id: f, filename: f, loaded: true, exports }; return f; };
  const keys = [set('electron', fakes.electron), set('electron-updater', fakes['electron-updater']),
    set(path.join(D, 'lib/appState.js'), { mainWindow: win }),
    set(path.join(D, 'ipc/meeting.js'), { meetingBusy: () => false })];
  const file = path.join(D, 'ipc/updater.js');
  delete req.cache[file];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mod = req(file);
  mod.register(opts);
  const cleanup = () => { for (const k of [...keys, file]) delete req.cache[k]; rmSync(userData, { recursive: true, force: true }); };
  return { updater, handlers, sent, mod, cleanup };
}

describe('ipc/updater.js in a company\'s app', () => {
  let u;
  const saved = process.env.UPDATE_FEED_URL;
  afterEach(() => {
    if (u) u.cleanup();
    u = null;
    if (saved === undefined) delete process.env.UPDATE_FEED_URL; else process.env.UPDATE_FEED_URL = saved;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('follows its own feed even when the client env names QuickMind\'s (UPDATE_FEED_URL is shipped to every build)', () => {
    vi.useFakeTimers();
    process.env.UPDATE_FEED_URL = HOST;
    u = loadUpdater({ company: { id: ID, feedUrl: OWN } });
    expect(u.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(u.updater.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: OWN, channel: 'latest' });
  });

  it('QuickMind\'s own app still takes the override, as before', () => {
    vi.useFakeTimers();
    process.env.UPDATE_FEED_URL = HOST;
    u = loadUpdater({});
    expect(u.updater.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: HOST, channel: 'latest' });
  });

  it('a feed with no manifest yet never sends a company\'s people to QuickMind\'s download page', async () => {
    vi.useFakeTimers();
    delete process.env.UPDATE_FEED_URL;
    u = loadUpdater({ company: { id: ID, feedUrl: OWN } });
    const r = await u.handlers['update:check']();
    expect(r.ok).toBe(false);
    expect(r.manual).toBe(false);
    expect(r.url).toBe(null);
    u.updater.emit('error', new Error('Cannot find latest.yml (HttpError: 404)'));
    expect(u.sent.map(([c]) => c)).not.toContain('update:manual');
    const menu = await u.mod.checkNow();
    expect(menu.manual).toBe(false);
    expect(JSON.stringify([r, menu, u.sent])).not.toMatch(/tryquickmind/);
  });

  it('QuickMind\'s own app keeps its website fallback for a build without a manifest', async () => {
    vi.useFakeTimers();
    delete process.env.UPDATE_FEED_URL;
    u = loadUpdater({});
    const r = await u.handlers['update:check']();
    expect(r.manual).toBe(true);
    expect(r.url).toMatch(/^https:\/\/tryquickmind\.com\/download\//);
  });

  it('a company build without a feed of its own answers "unavailable" and checks nothing', async () => {
    u = loadUpdater({ disabled: 'this build has no update feed (made before company feeds existed)' });
    expect(u.updater.setFeedURL).not.toHaveBeenCalled();
    expect(await u.handlers['update:check']()).toEqual({ ok: false, error: 'unavailable: this build has no update feed (made before company feeds existed)' });
    expect(u.updater.checkForUpdates).not.toHaveBeenCalled();
  });
});

describe('the Settings button in a company\'s app', () => {
  const S = readFileSync(path.join(D, 'src/overlay/settings.js'), 'utf8');
  it('never opens QuickMind\'s download page, and a missing manifest reads as "Couldn\'t check"', () => {
    expect(S).toMatch(/if \(_upd\.url \|\| !_isCompanyApp\(\)\) await window\.electronAPI\.openExternalUrl\(_upd\.url \|\| 'https:\/\/tryquickmind\.com\/download'\);/);
    expect(S).toMatch(/if \(!_isCompanyApp\(\) && \/latest\(-mac\)\?\\\.yml\|404/);
  });
});
