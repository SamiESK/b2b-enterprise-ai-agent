/**
 * The sidebar's counts. Chats and Tasks had a number beside them; Dictionary,
 * Snippets, Meetings and Rules asked for the same. Meetings had a slot that
 * nothing wrote, and Styles & Rules had no slot at all.
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p) => readFileSync(resolve(__dirname, '../../..', p), 'utf8');
const flush = () => new Promise((r) => setTimeout(r, 0));

const SLOTS = { historyView: 'navCountChats', meetingsView: 'navCountMeetings', tasksView: 'navCountTasks',
  dictionaryView: 'navCountDictionary', snippetsView: 'navCountSnippets', styleView: 'navCountRules' };

describe('every page asked for has a count slot in its sidebar button', () => {
  it.each(Object.entries(SLOTS))('%s → #%s', (view, id) => {
    const html = read('overlay.html');
    // (a page a company's app leaves out carries data-qm-feature after its view)
    const start = html.search(new RegExp(`<button class="nav-btn" data-view="${view}"(?: data-qm-feature="[a-zA-Z ]+")?>`));
    expect(start, view).toBeGreaterThan(-1);
    const btn = html.slice(start, html.indexOf('</button>', start));
    expect(btn).toContain(`<span class="nav-count" id="${id}"></span>`);
  });

  it('they all wear the one style: shown on hover and on the open page', () => {
    const css = read('css/overlay/03-sidebar.css');
    expect(css).toMatch(/\.nav-btn:hover \.nav-count,\s*\.nav-btn\.active \.nav-count\{opacity:1;\}/);
  });
});

describe('nav-counts.js', () => {
  let rulesChanged, settingsUpdated, settings, count;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = Object.values(SLOTS).map((id) => `<span class="nav-count" id="${id}"></span>`).join('');
    settings = { writingRules: [
      { name: 'No emoji', instructions: 'Never use emoji.' },
      { name: 'Sign off', instructions: 'End with "Thanks".' },
      { name: '', instructions: 'half a rule' },   // the Rules page drops this one
    ] };
    count = 7;
    window.electronAPI = {
      meetingGetCount: vi.fn(async () => count),
      getSettings: vi.fn(async () => settings),
      onWritingRulesChanged: (cb) => { rulesChanged = cb; },
      onSettingsUpdated: (cb) => { settingsUpdated = cb; },
    };
  });

  it('fills Meetings and Rules at start, before either page is opened', async () => {
    await import('../nav-counts.js');
    await flush();
    expect(document.getElementById('navCountMeetings').textContent).toBe('7');
    expect(document.getElementById('navCountRules').textContent).toBe('2');
  });

  it('follows a rule saved anywhere, and rules restored at sign-in', async () => {
    await import('../nav-counts.js');
    await flush();
    settings = { writingRules: [...settings.writingRules, { name: 'Short', instructions: 'Keep it short.' }] };
    rulesChanged();
    await flush();
    expect(document.getElementById('navCountRules').textContent).toBe('3');
    settings = { writingRules: [] };
    settingsUpdated();
    await flush();
    expect(document.getElementById('navCountRules').textContent).toBe('');
  });

  it('an unknown meeting count leaves the slot alone; zero empties it', async () => {
    const { refreshMeetingsCount, setNavCount } = await import('../nav-counts.js');
    await flush();
    count = null;                      // offline, or a server that does not count
    await refreshMeetingsCount();
    expect(document.getElementById('navCountMeetings').textContent).toBe('7');
    count = 0;
    await refreshMeetingsCount();
    expect(document.getElementById('navCountMeetings').textContent).toBe('');
    setNavCount('navCountSnippets', 12);
    expect(document.getElementById('navCountSnippets').textContent).toBe('12');
  });

  it('counts rules the way the Rules page lists them', async () => {
    const { countRules } = await import('../nav-counts.js');
    expect(countRules(null)).toBe(0);
    expect(countRules([{ name: 'a', instructions: 'b' }, null, { name: 'c' }, { instructions: 'd' }])).toBe(1);
    expect(read('src/overlay/style.js')).toMatch(/\.filter\(r => r && r\.name && r\.instructions\)/);
  });
});

describe('the wiring', () => {
  it('the overlay loads it, and every page writes its count through the one function', () => {
    expect(read('src/overlay/main.js')).toContain("import './nav-counts.js';");
    expect(read('src/overlay/home.js')).toContain("setNavCount('navCountChats', aiHistory.length);");
    expect(read('src/overlay/meetings.js')).toContain("if (total !== null) setNavCount('navCountMeetings', total);");
    expect(read('src/overlay/style.js')).toContain("setNavCount('navCountRules', _rules.length);");
  });

  it('the Meetings page counts every meeting, not the 50 it lists', () => {
    const m = read('src/overlay/meetings.js');
    expect(m).toContain("total = typeof data?.total === 'number' ? data.total : (_meetings.length || null);");
    expect(m).toContain('subtitle.textContent = `${total ?? _meetings.length} captured`;');
  });

  it('main tells the overlay when rules are saved, from any window', () => {
    expect(read('ipc/settings.js')).toMatch(/store\.set\("writingRules", settings\.writingRules\);\s*\/\/[^\n]*\n[^\n]*\n\s*state\.sendToWindow\(state\.mainWindow, 'writing-rules-changed'\);/);
    expect(read('preload.js')).toContain('onWritingRulesChanged: (cb) => ipcRenderer.on("writing-rules-changed", () => cb()),');
  });

  it('the meeting count is one small call: main asks the API, which counts on the server', () => {
    expect(read('preload.js')).toContain("meetingGetCount:           ()      => ipcRenderer.invoke('meeting:get-count'),");
    expect(read('ipc/meeting.js')).toMatch(/ipcMain\.handle\('meeting:get-count'[\s\S]{0,400}return await getMeetingCount\(\);/);
    const api = readFileSync(resolve(__dirname, '../../../../server/apiClient.js'), 'utf8');
    expect(api).toContain("const data = await request('GET', '/api/meetings?brief=1&limit=1');");
    expect(api).toContain('\n  getMeetingCount,\n');
  });
});
