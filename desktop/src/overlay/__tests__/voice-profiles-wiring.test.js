import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

/**
 * A VOICE KEEPS ITS NAME ACROSS MEETINGS — AND CAN BE FORGOTTEN IN ONE CLICK.
 *
 * The store and the arithmetic have their own tests. Pinned here: the
 * diarizer's id survives the repair and the bounds so a final label can get
 * its voiceprint; the recorder names by voice what the screen did not and
 * teaches what it did; conflicts teach nothing; the store is one per app and
 * reaches the recorder, Settings and the wipe; and vectors never reach the
 * renderer or the diagnostic bundle.
 */

describe('the recorder', () => {
  const lms = read('lib/localMeetingStream.js');

  it('tags every region with the diarizer\'s id before the repair and the bounds', () => {
    const fn = lms.slice(lms.indexOf('_boundRegions(regions, { live = false } = {}) {'), lms.indexOf('/** One voiceprint per final label'));
    expect(fn.indexOf("r.src == null ? { ...r, src: r.speaker } : r")).toBeLessThan(fn.indexOf('repairByScreen(regions, ivs)'));
  });

  it('builds one voiceprint per final label from the clusters under it', () => {
    expect(lms).toContain('const { segments: farSegs, speakers, rank } = resegmentBySpeaker(others, regions, off);');
    expect(lms).toContain('const voiceprints = this._voiceprintsFor(regions, rank);');
    expect(lms).toContain("this._voiceprints = diar.voiceprints || {};");
  });

  it('after the screen vote: names by voice, learns from the screen, never learns a conflict', () => {
    const stop = lms.slice(lms.indexOf("const named = this._step('screen naming', () => this._nameSpeakersFromObservations(segments),"), lms.indexOf('for (const s of segments) { if (s.embedding) delete s.embedding;'));
    expect(stop).toContain("const voices = this._step('voice profiles', () => this._applyVoiceProfiles(segments, named.names),");
    const apply = lms.slice(lms.indexOf('_applyVoiceProfiles(segments, screenNames) {'), lms.indexOf('/** The LIVE relabel payload'));
    expect(apply).toContain('if (screen) {');
    expect(apply).toMatch(/_vm\.keyOf\(m\.name\) !== _vm\.keyOf\(screen\)[\s\S]*not learned[\s\S]*continue;/);
    expect(apply).toContain('vp.learn(screen, print.centroid, print.seconds)');
    expect(apply).toContain('_obs.applySpeakerNames(segments, out.names)');
    // The profile check is measured BEFORE teaching, and a voice far from its own
    // (trusted) profile teaches nothing.
    expect(apply.indexOf('out.profileCheck[screen] = { distance: ownDist, n: own.n };')).toBeLessThan(apply.indexOf('vp.learn(screen, print.centroid, print.seconds)'));
    expect(apply).toContain('if (own && own.n >= PROFILE_TRUST_N && ownDist > PROFILE_FAR) {');
    expect(lms).toContain('profileCheck: voices.profileCheck || {}');
  });

  it('the live view gets voice names for labels the screen left anonymous', () => {
    const live = lms.slice(lms.indexOf('_labelFromRegions(others, regions) {'), lms.indexOf('_startLiveDiarization() {'));
    expect(live).toContain('const { bySource, speakers, rank } = resegmentBySpeaker(others, regions, off);');
    expect(live).toContain('Object.assign(names, this._voiceNamesFor(this._voiceprintsFor(regions, rank), names));');
  });

  it('records matches, teachings and conflicts in the stats — never vectors', () => {
    expect(lms).toContain('voiceProfiles: this._voiceStats,');
    expect(lms).toContain("this._voiceStats = { matched: voices.matched, learned: voices.learned, conflicts: voices.conflicts, known:");
    expect(lms).not.toMatch(/_voiceStats = \{[^\n]*centroid/);
  });

  it('_voiceprintsFor is the duration-weighted mean of the source centroids under each label', () => {
    const { LocalMeetingStream } = require_(path.join(DESKTOP, 'lib', 'localMeetingStream.js'));
    const fake = { _lastCentroids: [[1, 0], [0, 1], [0.6, 0.8]] };
    const fn = LocalMeetingStream.prototype._voiceprintsFor.bind(fake);
    // final cluster 0 ← src 0 (10 s) + src 2 (10 s); final cluster 1 ← src 1 (5 s)
    const regions = [{ start: 0, end: 10, speaker: 0, src: 0 }, { start: 10, end: 20, speaker: 0, src: 2 }, { start: 20, end: 25, speaker: 1, src: 1 }];
    const rank = new Map([[0, 1], [1, 2]]);
    const out = fn(regions, rank);
    expect(out['Speaker 1'].seconds).toBe(20);
    expect(out['Speaker 1'].centroid[0]).toBeCloseTo(0.8, 6);
    expect(out['Speaker 1'].centroid[1]).toBeCloseTo(0.4, 6);
    expect(out['Speaker 2']).toEqual({ centroid: [0, 1], seconds: 5 });
    expect(fn(regions, null)).toEqual({});
  });
});

describe('one store for the app', () => {
  const ipc = read('ipc/meeting.js');
  it('is created in register(), handed to the recorder, listed and deleted over IPC, and emptied by the wipe', () => {
    expect(ipc).toContain("_voiceProfiles = createVoiceProfiles({ userDataDir: require('electron').app.getPath('userData') });");
    expect(ipc).toMatch(/_recorder\.start\(\{[^\n]*voiceProfiles: _voiceProfiles/);
    for (const ch of ['voice-profiles:list', 'voice-profiles:remove', 'voice-profiles:remove-all']) expect(ipc).toContain(`ipcMain.handle('${ch}'`);
    // (recordingInfo / stopMeeting: the menu bar menu, lib/trayController.js.)
    expect(ipc).toContain('module.exports = { register, abortRecording, suppressApp, voiceProfiles, meetingBusy, recordingInfo, stopMeeting };');
    // Through companyFeatures: a company's app has no recorder (ipc/meetingOff.js, 2026-11-08).
    expect(read('ipc/conversations.js')).toContain("const vp = require('../lib/companyFeatures').meetingsIpc().voiceProfiles(); if (vp) vp.removeAll();");
  });

  it('the renderer sees names and counts, never vectors', () => {
    expect(ipc).toContain('people: _voiceProfiles ? _voiceProfiles.list() : []');
    const store = read('lib/voiceProfiles.js');
    const list = store.slice(store.indexOf('list() {'), store.indexOf('hasMe() {'));
    expect(list).not.toContain('centroid:');
    expect(store).toContain("store.encryptString(json)");
    expect(store).toMatch(/if \(!canPersist\(\)\) return false;/);   // no plaintext fallback, ever
  });

  it('Settings → Data & Privacy lists the people with a Remove each and a Remove all', () => {
    const html = read('overlay.html');
    expect(html).toContain('id="qmVoiceProfilesList"');
    expect(html).toContain('id="qmVoiceProfilesRemoveAll"');
    const js = read('src/overlay/settings.js');
    expect(js).toContain('window.electronAPI.voiceProfilesRemove(name)');
    expect(js).toContain('window.electronAPI.voiceProfilesRemoveAll()');
    const pre = read('preload.js');
    for (const k of ['voiceProfilesList', 'voiceProfilesRemove', 'voiceProfilesRemoveAll']) expect(pre).toContain(k);
  });
});
