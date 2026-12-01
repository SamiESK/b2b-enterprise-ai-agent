import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { topbarUpdateView, paintTopbarUpdate } from '../update-button.js';

// An update, beside the account's photo (2026-10-23): the Settings footer's
// button, shown only while a newer version exists — found, downloading, ready
// to restart, or a restart waiting on a meeting — and gone otherwise. Settings
// keeps its own button, with "Up to date" and the rest. It sat over the photo
// in the sidebar until the photo moved to the top bar, as Wispr Flow has it;
// it moved with the photo, as a pill left of the bell.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const html = read('overlay.html');
const TOPBAR = html.slice(html.indexOf('<div class="topbar">'), html.indexOf('<!-- ══════ HOME ══════ -->'));
const ICONS = { down: '<svg class="down-icon"></svg>', refresh: '<svg class="refresh-icon"></svg>' };

describe('what the top bar shows', () => {
  it('nothing unless there is a newer version', () => {
    for (const state of [undefined, 'idle', 'checking', 'none', 'error', 'manual', 'unavailable']) {
      expect(topbarUpdateView({ state })).toBe(null);
    }
    expect(topbarUpdateView()).toBe(null);
  });

  it('found, downloading, ready, and waiting on a meeting, in a few words', () => {
    expect(topbarUpdateView({ state: 'available', version: '1.0.1041' })).toMatchObject({ cls: 'is-available', icon: 'down', label: 'Update available', title: 'Download version 1.0.1041' });
    expect(topbarUpdateView({ state: 'downloading', percent: 10 })).toMatchObject({ downloading: true });
    expect(topbarUpdateView({ state: 'downloaded', version: '1.0.1041' })).toMatchObject({ cls: 'is-available', icon: 'refresh', label: 'Restart to update' });
    expect(topbarUpdateView({ state: 'deferred', why: 'A meeting is recording' }).label).toBe('Restarts after meeting');
    expect(topbarUpdateView({ state: 'deferred', why: 'A command is running' }).label).toBe('Restarts when done');
  });
});

describe('the pill beside the photo', () => {
  let wrap, btn;
  beforeEach(() => {
    document.body.innerHTML = `<main class="main">${TOPBAR}</main>`;
    wrap = document.getElementById('topbarUpdateWrap');
    btn = document.getElementById('topbarUpdateBtn');
  });

  it('starts hidden, and stays hidden while there is nothing newer', () => {
    expect(wrap.hidden).toBe(true);
    expect(paintTopbarUpdate(wrap, btn, { state: 'none' }, ICONS)).toBe(null);
    expect(wrap.hidden).toBe(true);
  });

  it('walks an update through: found, downloading, ready, then gone', () => {
    paintTopbarUpdate(wrap, btn, { state: 'available', version: '1.0.1041' }, ICONS);
    expect(wrap.hidden).toBe(false);
    expect(btn.className).toBe('qm-update-btn is-available');
    expect(btn.textContent).toBe('Update available');
    expect(btn.querySelector('.down-icon')).not.toBe(null);
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('aria-label')).toBe('Update available');

    // The same fill as Settings (update-button-fills.test.js), nothing to press
    paintTopbarUpdate(wrap, btn, { state: 'downloading', percent: 42 }, ICONS);
    expect(btn.className).toBe('qm-update-btn is-downloading');
    expect(btn.querySelector('.qm-update-btn__fill').style.width).toBe('42%');
    expect(btn.textContent).toBe('Downloading 42%');
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('Downloading 42%');

    paintTopbarUpdate(wrap, btn, { state: 'downloaded', version: '1.0.1041' }, ICONS);
    expect(btn.textContent).toBe('Restart to update');
    expect(btn.querySelector('.refresh-icon')).not.toBe(null);
    expect(btn.disabled).toBe(false);
    expect(btn.title).toMatch(/^Version 1\.0\.1041 is ready\./);

    paintTopbarUpdate(wrap, btn, { state: 'deferred', why: 'A meeting is recording' }, ICONS);
    expect(btn.textContent).toBe('Restarts after meeting');
    expect(btn.disabled).toBe(true);

    paintTopbarUpdate(wrap, btn, { state: 'none' }, ICONS);
    expect(wrap.hidden).toBe(true);
  });
});

describe('wired into the top bar and the updater', () => {
  it('sits left of the bell, then the photo, hidden until painted', () => {
    expect(TOPBAR).toMatch(/<div class="topbar-update" id="topbarUpdateWrap" hidden>\s*<button type="button" class="qm-update-btn" id="topbarUpdateBtn"><\/button>\s*<\/div>\s*<button class="notif-bell" id="notifBtn"/);
    expect(TOPBAR.indexOf('id="topbarUpdateWrap"')).toBeLessThan(TOPBAR.indexOf('id="topbarProfile"'));
  });

  it('Settings paints it from the same state, first, and both buttons press the same way', () => {
    const s = read('src/overlay/settings.js');
    const render = s.slice(s.indexOf('function _renderUpdate() {'), s.indexOf("const btn = $('qmUpdateBtn');"));
    expect(render).toContain('_renderTopbarUpdate();');   // before Settings' own early return
    expect(s).toMatch(/if \(wrap && btn\) paintTopbarUpdate\(wrap, btn, _upd, _UPD_ICON\);/);
    expect(s).toContain("$('qmUpdateBtn')?.addEventListener('click', _onUpdatePress);");
    expect(s).toContain("$('topbarUpdateBtn')?.addEventListener('click', _onUpdatePress);");
  });

  it('a pill in the top bar, carrying Settings’ accent (it lives on .qm-settings)', () => {
    const css = read('css/overlay/02-layout.css');
    expect(css).toMatch(/\.topbar-update\{\s*display:flex;align-items:center;margin-right:6px;\s*--qm-accent:#2563EB;--qm-accent-hover:#1d4ed8;/);
    expect(css).toContain('.topbar-update[hidden]{display:none;}');
    expect(css).toMatch(/\.topbar-update \.qm-update-btn\{height:30px;box-sizing:border-box;padding:0 12px;border-radius:999px;white-space:nowrap;\}/);
  });
});
