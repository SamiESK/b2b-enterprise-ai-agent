import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HTML = readFileSync(path.join(DESKTOP, 'mini-strip.html'), 'utf8');
const BODY = HTML.slice(HTML.indexOf('<body'), HTML.lastIndexOf('</body>')).replace(/^<body[^>]*>/, '').replace(/<script[\s\S]*?<\/script>/g, '');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PHOTO = { type: 'image', name: 'id-front.jpg', mimeType: 'image/jpeg', base64: PNG, preview: null };
const PHOTO_2 = { type: 'image', name: 'id-back.jpg', mimeType: 'image/jpeg', base64: PNG, preview: null };
const SCAN = {
  type: 'image', name: 'scan.pdf', mimeType: 'image/jpeg', base64: PNG, _scanned: true, preview: null,
  _allImages: [
    { type: 'image', name: 'scan.pdf — page 1', mimeType: 'image/jpeg', base64: PNG },
    { type: 'image', name: 'scan.pdf — page 2', mimeType: 'image/jpeg', base64: PNG },
  ],
};
const DOC = { type: 'text', name: 'report.pdf', content: 'Quarterly numbers', preview: 'Quarterly numbers' };

let api, on, sent, errors, picks, parsed;

function fakeStripApi() {
  on = {};
  sent = [];
  errors = [];
  const fixed = {
    openFilePicker: async () => { const p = picks.shift(); if (p instanceof Error) throw p; return p; },
    parseFile: async (p) => { const r = parsed[p]; if (r instanceof Error) throw r; return r; },
    textCommand: (payload) => { sent.push(payload); },
    getViewMode: async () => 'expanded',
    getSettings: async () => ({}),
    getStripSettings: async () => ({}),
    getGlass: async () => false,
    getConvActive: async () => null,
    platform: 'win32',
  };
  return new Proxy({}, {
    get: (_t, n) => {
      if (typeof n !== 'string') return undefined;
      if (Object.prototype.hasOwnProperty.call(fixed, n)) return fixed[n];
      if (n.startsWith('on')) return (cb) => { on[n] = cb; return () => {}; };
      return () => undefined;
    },
  });
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function loadStrip() {
  vi.resetModules();
  document.body.innerHTML = BODY;
  api = fakeStripApi();
  window.stripAPI = api;
  window.electronAPI = api;
  window.floatAPI = api;
  window.QMSound = { play() {} };
  const rc = await import('../../strip/run-command.js');
  await import('../../strip/app-context.js');
  window._qm_showError = (m) => { errors.push(m); };
  return rc;
}

const chips = () => [...document.querySelectorAll('#appContextScroll .file-chip')];

async function pickFromPlusMenu(file) {
  picks.push(`C:\\Users\\me\\Documents\\${file.name}`);
  parsed[`C:\\Users\\me\\Documents\\${file.name}`] = file;
  on.onContextPickerUploadFile();
  await settle();
}

describe('the strip\'s + menu, Upload File', () => {
  let rc;
  beforeEach(async () => {
    picks = [];
    parsed = {};
    rc = await loadStrip();
  });

  it('shows a picked document as a chip and sends it with the command', async () => {
    await pickFromPlusMenu(DOC);
    expect(chips()).toHaveLength(1);
    rc.runCommand('summarize this');
    expect(sent).toHaveLength(1);
    expect(sent[0].attachFiles).toEqual([{ type: 'text', name: 'report.pdf', content: 'Quarterly numbers' }]);
  });

  it('shows a picked photo as a chip and sends it with the command', async () => {
    await pickFromPlusMenu(PHOTO);
    expect(chips()).toHaveLength(1);
    expect(errors).toEqual([]);
    rc.runCommand('make a PDF from this');
    expect(sent).toHaveLength(1);
    expect(sent[0].attachImages).toEqual([{ base64: PNG, mimeType: 'image/jpeg', name: 'id-front.jpg' }]);
  });

  it('keeps every picked photo, one chip each', async () => {
    await pickFromPlusMenu(PHOTO);
    await pickFromPlusMenu(PHOTO_2);
    expect(chips()).toHaveLength(2);
    rc.runCommand('both sides of my ID in one PDF');
    expect((sent[0].attachImages || []).map((i) => i.name)).toEqual(['id-front.jpg', 'id-back.jpg']);
  });

  it('sends a photo on its own, with nothing typed', async () => {
    await pickFromPlusMenu(PHOTO);
    rc.runCommand();
    expect(sent).toHaveLength(1);
    expect(sent[0].attachImages).toHaveLength(1);
  });

  it('says so when the same file is picked twice', async () => {
    await pickFromPlusMenu(PHOTO);
    await pickFromPlusMenu(PHOTO);
    expect(chips()).toHaveLength(1);
    expect(errors).toEqual(['id-front.jpg is already attached']);
  });

  it('sends every page of a scanned PDF under one chip', async () => {
    await pickFromPlusMenu(SCAN);
    expect(chips()).toHaveLength(1);
    rc.runCommand('read this');
    expect(sent[0].attachImages.map((i) => i.name)).toEqual(['scan.pdf — page 1', 'scan.pdf — page 2']);
  });

  it('counts photos and documents together against the limit of 5', async () => {
    for (let i = 0; i < 5; i++) await pickFromPlusMenu({ ...PHOTO, name: `p${i}.jpg` });
    await pickFromPlusMenu(DOC);
    expect(chips()).toHaveLength(5);
    expect(errors).toEqual(['You can attach up to 5 files']);
  });

  it('says why when the file cannot be read, never nothing', async () => {
    picks.push('C:\\Users\\me\\Documents\\bad.pdf');
    parsed['C:\\Users\\me\\Documents\\bad.pdf'] = new Error("Error invoking remote method 'parse-file': Error: Access denied: file is outside allowed directories.");
    on.onContextPickerUploadFile();
    await settle();
    expect(chips()).toHaveLength(0);
    expect(errors).toEqual(["Couldn't attach bad.pdf: the app is not allowed to read that folder."]);
  });

  it('says so when the reader hands back nothing', async () => {
    picks.push('C:\\Users\\me\\Documents\\empty.pdf');
    parsed['C:\\Users\\me\\Documents\\empty.pdf'] = null;
    on.onContextPickerUploadFile();
    await settle();
    expect(errors).toEqual(["Couldn't attach empty.pdf: the file could not be read."]);
  });

  it('says so when the file dialog cannot open', async () => {
    picks.push(new Error('dialog failed'));
    on.onContextPickerUploadFile();
    await settle();
    expect(errors).toEqual(["Couldn't open the file picker"]);
  });
});
