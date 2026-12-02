'use strict';

const fs = require('fs');
const path = require('path');

const ENTRY_KEY = 'QuickMind';
const LEGACY_KEYS = ['quickmind'];

const TARGETS = Object.freeze({
  claude: { id: 'claude', label: 'Claude', restartHint: 'Quit Claude completely and open it again.' },
  cursor: { id: 'cursor', label: 'Cursor', restartHint: 'Restart Cursor, or reload its MCP servers in Settings.' },
});

function configLocation(target, { platform = process.platform, home, appData } = {}) {
  if (!home) return null;
  if (target === 'claude') {
    let dir;
    if (platform === 'darwin') dir = path.join(home, 'Library', 'Application Support', 'Claude');
    else if (platform === 'win32') dir = path.join(appData || path.join(home, 'AppData', 'Roaming'), 'Claude');
    else dir = path.join(home, '.config', 'Claude');
    return { dir, file: path.join(dir, 'claude_desktop_config.json') };
  }
  if (target === 'cursor') {
    const dir = path.join(home, '.cursor');
    return { dir, file: path.join(dir, 'mcp.json') };
  }
  return null;
}

function buildEntry({ execPath, scriptPath, bridgeFile }) {
  return {
    command: execPath,
    args: [scriptPath],
    env: { ELECTRON_RUN_AS_NODE: '1', QM_BRIDGE_FILE: bridgeFile },
  };
}

function parseConfig(text) {
  if (text == null || !String(text).trim()) return {};
  const v = JSON.parse(String(text));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object');
  return v;
}

function _servers(config) {
  return (config.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)) ? config.mcpServers : {};
}

function _withoutOurs(servers) {
  const rest = { ...servers };
  for (const k of [ENTRY_KEY, ...LEGACY_KEYS]) delete rest[k];
  return rest;
}

function withEntry(config, entry) {
  return { ...config, mcpServers: { ..._withoutOurs(_servers(config)), [ENTRY_KEY]: entry } };
}

function withoutEntry(config) {
  const servers = _servers(config);
  if (![ENTRY_KEY, ...LEGACY_KEYS].some((k) => k in servers)) return config;
  return { ...config, mcpServers: _withoutOurs(servers) };
}

function entryOf(config) {
  const s = (config && config.mcpServers) || {};
  return s[ENTRY_KEY] || null;
}

function legacyEntryOf(config) {
  const s = (config && config.mcpServers) || {};
  for (const k of LEGACY_KEYS) if (s[k]) return s[k];
  return null;
}

function sameEntry(a, b) {
  return !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
}


function _read(file) {
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { exists: text !== null, config: parseConfig(text) };
}

function _write(file, config, existed) {
  const backup = `${file}.quickmind-backup`;
  if (existed && !fs.existsSync(backup)) { try { fs.copyFileSync(file, backup); } catch { } }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function status(target, env, wantEntry) {
  const t = TARGETS[target];
  const loc = configLocation(target, env);
  if (!t || !loc) return { target, label: t ? t.label : target, appPresent: false, installed: false, current: false, file: null };
  const base = { target, label: t.label, restartHint: t.restartHint, file: loc.file, appPresent: fs.existsSync(loc.dir) };
  try {
    const { config } = _read(loc.file);
    const e = entryOf(config);
    return { ...base, installed: !!(e || legacyEntryOf(config)), current: !!e && !legacyEntryOf(config) && sameEntry(e, wantEntry) };
  } catch (err) {
    return { ...base, installed: false, current: false, error: 'unreadable' };
  }
}

function install(target, env, entry) {
  const loc = configLocation(target, env);
  if (!loc) throw new Error('Unknown app');
  let r;
  try { r = _read(loc.file); } catch {
    const e = new Error(`${TARGETS[target].label}’s settings file isn’t valid JSON, so QuickMind didn’t touch it. Fix or remove ${loc.file} and try again.`);
    e.code = 'config_unreadable';
    throw e;
  }
  if (sameEntry(entryOf(r.config), entry) && !legacyEntryOf(r.config)) return { changed: false, file: loc.file };
  _write(loc.file, withEntry(r.config, entry), r.exists);
  return { changed: true, file: loc.file };
}

function uninstall(target, env) {
  const loc = configLocation(target, env);
  if (!loc) throw new Error('Unknown app');
  let r;
  try { r = _read(loc.file); } catch {
    const e = new Error(`${TARGETS[target].label}’s settings file isn’t valid JSON, so QuickMind didn’t touch it.`);
    e.code = 'config_unreadable';
    throw e;
  }
  if (!entryOf(r.config) && !legacyEntryOf(r.config)) return { changed: false, file: loc.file };
  _write(loc.file, withoutEntry(r.config), r.exists);
  return { changed: true, file: loc.file };
}

function isLocalEntry(e) {
  return !!(e && typeof e === 'object' && e.env && typeof e.env === 'object' && typeof e.env.QM_BRIDGE_FILE === 'string');
}

function uninstallLocal(target, env) {
  const loc = configLocation(target, env);
  if (!loc) return { changed: false };
  let r;
  try { r = _read(loc.file); } catch { return { changed: false }; }
  const servers = _servers(r.config);
  const ours = [ENTRY_KEY, ...LEGACY_KEYS].filter((k) => isLocalEntry(servers[k]));
  if (!ours.length) return { changed: false, file: loc.file };
  const rest = { ...servers };
  for (const k of ours) delete rest[k];
  _write(loc.file, { ...r.config, mcpServers: rest }, r.exists);
  return { changed: true, file: loc.file };
}

module.exports = {
  isLocalEntry, uninstallLocal,
  ENTRY_KEY, LEGACY_KEYS, TARGETS, configLocation, buildEntry, parseConfig, withEntry, withoutEntry, entryOf, sameEntry,
  status, install, uninstall,
};
