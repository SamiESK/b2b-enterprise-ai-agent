'use strict';
/**
 * aiAppsInstall — the "Add to Claude" / "Add to Cursor" button (ADR 0014).
 *
 * Both apps read their MCP servers from a JSON file with the same shape:
 *   { "mcpServers": { "<name>": { "command", "args", "env" } }, …anything else }
 * Adding QuickMind is one entry under the key `QuickMind` (the name the app
 * shows); removing it is deleting that key. The user restarts the app and our tools appear.
 *
 * ── THE FILE IS THEIRS ──────────────────────────────────────────────────────
 * It holds the user's other servers and settings. So:
 *   · we touch only our own key (and the lowercase one older builds wrote),
 *     and keep every other key as read;
 *   · a file we cannot parse is left ALONE and reported — never replaced;
 *   · the first time we change a file we keep a copy beside it
 *     (`.quickmind-backup`), once, so the pre-QuickMind state is recoverable;
 *   · writes go to a temp file and are renamed into place.
 *
 * The pure half (paths, entry, merge) is exported and tested directly.
 */

const fs = require('fs');
const path = require('path');

// The key IS the name the app lists us under ("quickmind" showed in lowercase
// in Claude's Connectors). Earlier builds wrote the lowercase key; it is
// replaced on the next add/repair and removed with ours.
const ENTRY_KEY = 'QuickMind';
const LEGACY_KEYS = ['quickmind'];

const TARGETS = Object.freeze({
  claude: { id: 'claude', label: 'Claude', restartHint: 'Quit Claude completely and open it again.' },
  cursor: { id: 'cursor', label: 'Cursor', restartHint: 'Restart Cursor, or reload its MCP servers in Settings.' },
});

/**
 * Where each app keeps its MCP config.
 * @returns {{ dir: string, file: string } | null}
 */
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

/**
 * The entry: run our own bundled binary as plain Node on the MCP script, and
 * tell it where the running app publishes its bridge.
 */
function buildEntry({ execPath, scriptPath, bridgeFile }) {
  return {
    command: execPath,
    args: [scriptPath],
    env: { ELECTRON_RUN_AS_NODE: '1', QM_BRIDGE_FILE: bridgeFile },
  };
}

/** Parse the config text. Empty/missing → {}. Anything that is not a JSON
 *  object → throws, and the caller leaves the file untouched. */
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

/** Our entry under the current key. A legacy-key entry counts as installed but
 *  never as current, so the boot repair rewrites it under the new name. */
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

// ── I/O ──────────────────────────────────────────────────────────────────────

function _read(file) {
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { exists: text !== null, config: parseConfig(text) };
}

function _write(file, config, existed) {
  const backup = `${file}.quickmind-backup`;
  if (existed && !fs.existsSync(backup)) { try { fs.copyFileSync(file, backup); } catch { /* best effort */ } }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/**
 * @returns {{ target, label, appPresent: boolean, installed: boolean, current: boolean, file: string|null, error?: string }}
 *   appPresent — the app's config folder exists (it has been run here)
 *   installed  — our entry is in the file
 *   current    — and it points at THIS install (not a moved/old copy)
 */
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

/** Is this entry the LOCAL connector an earlier build wrote (ADR 0014)? It
 *  launches our script with QM_BRIDGE_FILE; the hosted connector Cursor's
 *  install link adds under the same name is `{ url }` and is not ours to touch. */
function isLocalEntry(e) {
  return !!(e && typeof e === 'object' && e.env && typeof e.env === 'object' && typeof e.env.QM_BRIDGE_FILE === 'string');
}

/** Remove only local-connector entries (current or legacy key). A file we
 *  cannot parse is left alone, silently — this runs at every launch. */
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
