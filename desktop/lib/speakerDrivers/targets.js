'use strict';


const { isInCallTitle, MEET_URL } = require('../meetingCapture');

const BROWSER_EXE = /^(chrome|msedge|brave|vivaldi|opera|chromium)\.exe$/i;

const BROWSER_PROCESSES_MAC = Object.freeze(['Google Chrome', 'Microsoft Edge', 'Safari', 'Brave Browser', 'Arc', 'Chromium', 'Vivaldi', 'Opera']);

const inCall = (app) => (t) => isInCallTitle(app, t);

const TARGETS = Object.freeze({
  zoom_win: Object.freeze({
    app: 'Zoom', platform: 'win32', source: 'zoom_win', driver: 'nativeWin', markersKey: 'zoom',
    exe: /^zoom\.exe$/i, title: inCall('Zoom'), browser: false,
  }),
  zoom_mac: Object.freeze({
    app: 'Zoom', platform: 'darwin', source: 'zoom_mac', driver: 'nativeMac', markersKey: 'zoom',
    processNames: Object.freeze(['zoom.us']), title: inCall('Zoom'),
  }),
  teams_win: Object.freeze({
    app: 'Microsoft Teams', platform: 'win32', source: 'teams_win', driver: 'nativeWin', markersKey: 'teams',
    exe: /^(ms-teams|teams)\.exe$/i, title: inCall('Microsoft Teams'), browser: false,
  }),
  teams_mac: Object.freeze({
    app: 'Microsoft Teams', platform: 'darwin', source: 'teams_mac', driver: 'nativeMac', markersKey: 'teams',
    processNames: Object.freeze(['MSTeams', 'Microsoft Teams']), title: inCall('Microsoft Teams'),
  }),
  slack_win: Object.freeze({
    app: 'Slack Huddle', platform: 'win32', source: 'slack_win', driver: 'nativeWin', markersKey: 'slack',
    exe: /^slack\.exe$/i, title: inCall('Slack Huddle'), browser: false,
  }),
  slack_mac: Object.freeze({
    app: 'Slack Huddle', platform: 'darwin', source: 'slack_mac', driver: 'nativeMac', markersKey: 'slack',
    processNames: Object.freeze(['Slack']), title: inCall('Slack Huddle'),
  }),
  meet_win: Object.freeze({
    app: 'Google Meet', platform: 'win32', source: 'meet_win', driver: 'nativeWin', markersKey: 'meet',
    exe: BROWSER_EXE, title: inCall('Google Meet'), browser: true,
  }),
  meet_mac: Object.freeze({
    app: 'Google Meet', platform: 'darwin', source: 'meet_mac', driver: 'nativeMac', markersKey: 'meet',
    processNames: BROWSER_PROCESSES_MAC, title: inCall('Google Meet'),
    url: (u) => MEET_URL.test(String(u || '')), browser: true,
  }),
});

const SOURCES = Object.freeze(Object.fromEntries(Object.keys(TARGETS).map((k) => [k, TARGETS[k].source])));

function targetFor(app, platform = process.platform) {
  const a = String(app || '').trim().toLowerCase();
  if (!a) return null;
  for (const key of Object.keys(TARGETS)) {
    const t = TARGETS[key];
    if (t.platform === platform && t.app.toLowerCase() === a) return t;
  }
  return null;
}

function markersFor(target, markers) {
  if (!target || !markers || typeof markers !== 'object') return {};
  const app = markers[target.markersKey];
  if (!app || typeof app !== 'object') return {};
  const plat = target.platform === 'win32' ? 'win' : 'mac';
  const cfg = app[plat];
  return cfg && typeof cfg === 'object' ? cfg : {};
}

function exeBasename(exePath) {
  const parts = String(exePath || '').split(/[\\/]/);
  return parts.length ? parts[parts.length - 1] : '';
}

function exeMatches(target, exePath) {
  if (!target || !(target.exe instanceof RegExp)) return false;
  return target.exe.test(exeBasename(exePath));
}

function titleMatches(target, title) {
  if (!target || typeof target.title !== 'function') return false;
  try { return !!target.title(String(title || '').toLowerCase()); } catch { return false; }
}

module.exports = { TARGETS, SOURCES, BROWSER_EXE, BROWSER_PROCESSES_MAC, targetFor, markersFor, exeMatches, titleMatches, exeBasename };
