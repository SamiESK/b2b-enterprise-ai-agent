import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

/**
 * THE AUDIT RUNS LAST ON BOTH ENGINES, AND A CORRECTION GOES ALL THE WAY DOWN.
 *
 * transcriptAudit is pure and tested alone. Pinned here: it runs after the
 * names (screen, then voice) and before the fragments merge (which carries the
 * minimum confidence); the local engine hands it the profile check; the
 * meeting view marks low lines and opens the fix; the fix reaches the server
 * route and teaches the profiles for a meeting recorded this session.
 */

describe('the recorders', () => {
  const lms = read('lib/localMeetingStream.js');
  const ms = read('lib/meetingStream.js');

  it('on-device: after voice profiles, with the profile check, before the merge', () => {
    const a = lms.indexOf("const voices = this._step('voice profiles', () => this._applyVoiceProfiles(segments, named.names),");
    const b = lms.indexOf("const audit = this._step('transcript audit', () => auditTranscript(segments, { intervals: this._observationIntervals(), profileCheck: voices.profileCheck || {} }),");
    const c = lms.indexOf("segments = this._step('merge', () => _mergeFragments(segments), segments);");
    expect(a).toBeGreaterThan(-1); expect(b).toBeGreaterThan(a); expect(c).toBeGreaterThan(b);
    // the check is measured inside _applyVoiceProfiles, BEFORE any teaching
    expect(lms).toContain("out.profileCheck[screen] = { distance: ownDist, n: own.n };");
    expect(lms).toContain('audit: this._auditSummary || null,');
  });

  it('the merge carries the lower confidence of two joined lines', () => {
    const fn = lms.slice(lms.indexOf('function _mergeFragments('), lms.indexOf('/** Pick the local engine'));
    expect(fn).toContain('last.confidence = Math.min(last.confidence, s.confidence);');
  });

  it('cloud: both stream modes audit after the screen names', () => {
    expect(ms.split('const audit = this._audit(named.segments);').length - 1).toBe(2);
    expect(ms).toContain('_audit(segments) {');
    expect(ms).toContain('audit: audit.summary');
  });

  it('keeps the session\'s voiceprints by final speaker on the recorder, never in the result', () => {
    expect(lms).toContain('this.lastVoiceprints[final] = print;');
    expect(lms).not.toMatch(/lastVoiceprints[^\n]*\n[^\n]*return \{/);
  });
});

describe('the meeting view', () => {
  const js = read('src/overlay/meetings.js');
  it('marks low-confidence lines and makes the speaker name the fix button', () => {
    expect(js).toContain("const low = Number.isFinite(seg.confidence) && seg.confidence < 0.5 && label !== 'Me';");
    expect(js).toContain('class="mtg-seg-name mtg-seg-name--fix"');
    expect(js).toContain('mtg-seg-doubt');
    expect(js).toContain("window.electronAPI.meetingFixSpeaker({ id: m.id, index: idx, from, speaker, all })");
    expect(js).toContain('…and every other line by');
  });

  // "When we change Speaker 1's name, it should change all of the Speaker 1
  // transcription to that name." A rename is every line, always; picking
  // another speaker for one misheard line stays a one-line fix.
  // "It does not update the attendees list in real time as I updated it."
  it('a rename redraws the attendees too: the header and the meeting\'s row in the list', () => {
    const fix = js.slice(js.indexOf('async function _applySpeakerFix('), js.indexOf("$('mtgDetailBody')?.addEventListener('click'"));
    expect(fix).toContain('_renderDetailMeta(m);');
    expect(fix).toContain('_refreshListRow(m);');
    expect(fix).toContain('if (row && row !== m) row.speaker_names = m.speaker_names;');
    // One renderer each, so the open view, the rename and the list cannot drift.
    expect(js).toMatch(/function _renderDetailMeta\(m\) \{/);
    expect(js).toContain('<div class="mtg-item-meta">${_listMetaHtml(m)}</div>');
    expect(js).toContain("if (el) el.innerHTML = _listMetaHtml(row);");
  });

  it('renaming a speaker renames every line they spoke', () => {
    expect(js).toContain('<div class="mtg-fix-title">Rename ${_esc(current)}</div>');
    const rename = js.slice(js.indexOf('const rename = async () => {'), js.indexOf("menu.querySelector('.mtg-fix-add').addEventListener('click', rename);"));
    expect(rename).toContain('await _applySpeakerFix(idx, from, v, true);');
    expect(js).toContain("Changes all ${lines} line${lines === 1 ? '' : 's'} by ${_esc(current)}");
    expect(js).toMatch(/const all = !!menu\.querySelector\('\.mtg-fix-all-cb'\)\?\.checked;\s+_closeFixMenu\(\);\s+await _applySpeakerFix\(idx, from, b\.dataset\.name, all\);/);
  });
});

describe('main process + server', () => {
  it('the fix handler calls the server, then teaches the profile from this session\'s voiceprints', () => {
    const ipc = read('ipc/meeting.js');
    expect(ipc).toContain("ipcMain.handle('meeting:fix-speaker'");
    expect(ipc).toContain('fixMeetingSegments(id, [{ index, speaker, all: all === true }])');
    expect(ipc).toContain("_voiceProfiles.learn(speaker, print.centroid, print.seconds, { source: 'user' })");
    // …but only for a WHOLE-speaker fix: one line moved out of a cluster is not that cluster's voice.
    expect(ipc).toContain("const prints = all === true ? _sessionVoiceprints.get(String(id)) : null;");
    expect(ipc).toContain('_sessionVoiceprints.set(String(summaryResult.id), _lastVoiceprints)');
    expect(ipc.split('await _stopRecorder()').length - 1).toBe(4);
    expect(read('preload.js')).toContain("meetingFixSpeaker:         (p)     => ipcRenderer.invoke('meeting:fix-speaker', p)");
    expect(read('../server/apiClient.js')).toContain("return request('PATCH', `/api/meetings/${id}/segments`, { changes });");
  });
});
