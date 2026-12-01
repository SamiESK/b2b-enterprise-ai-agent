// @vitest-environment node
/**
 * QuickMind Assistant is in alpha (2026-10-13): built, and off for everyone.
 * Nobody may see it, and nobody may turn it on by accident: not the Settings
 * switch, not an "on" saved on this Mac before, not a command, not a reply
 * that carries an action anyway. The server has its own switch
 * (server/__tests__/assistant-alpha.test.js); both must be on.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { assistantAvailable, ASSISTANT_RELEASED } = require(path.join(D, 'lib', 'assistant', 'availability.js'));
const { createController } = require(path.join(D, 'lib', 'assistant', 'controller.js'));

describe('the switch', () => {
  it('is off: the Assistant is not released', () => {
    expect(ASSISTANT_RELEASED).toBe(false);
    expect(assistantAvailable({ env: {}, packaged: true })).toBe(false);
    expect(assistantAvailable({ env: {}, packaged: false })).toBe(false);
  });

  it('a developer turns it on only in an unpackaged build (npm start), with QM_ASSISTANT=1', () => {
    expect(assistantAvailable({ env: { QM_ASSISTANT: '1' }, packaged: false })).toBe(true);
    // An installed copy cannot be switched on from outside.
    expect(assistantAvailable({ env: { QM_ASSISTANT: '1' }, packaged: true })).toBe(false);
    expect(assistantAvailable({ env: { QM_ASSISTANT: 'true' }, packaged: false })).toBe(false);
  });

  it('when it cannot tell whether the build is packaged, it stays off', () => {
    // Outside Electron, require('electron') is not the app: unknown counts as packaged.
    expect(assistantAvailable({ env: { QM_ASSISTANT: '1' } })).toBe(false);
  });
});

describe('nobody sees it', () => {
  const SETTINGS = read('ipc/settings.js');

  it('Settings reports it unsupported and off, so its section stays hidden whatever was saved', () => {
    expect(SETTINGS).toMatch(/assistantEnabled: _assistantAvailable\(\) && store\.get\("assistantEnabled"\) === true,/);
    expect(SETTINGS).toMatch(/assistantSupported: _assistantAvailable\(\) && process\.platform === "darwin",/);
    // The page hides the whole section when it is unsupported.
    expect(read('src/overlay/settings.js')).toMatch(/const supported = !!s\.assistantSupported;\s*section\.style\.display = supported \? '' : 'none';/);
    expect(read('overlay.html')).toMatch(/<div id="qmAssistantSection" style="display:none">/);
  });

  it('saving it on does nothing', () => {
    expect(SETTINGS).toMatch(/store\.set\("assistantEnabled", _assistantAvailable\(\) && settings\.assistantEnabled === true\)/);
  });
});

describe('nothing turns it on by accident', () => {
  const IPC = read('ipc/assistant.js');

  it('a command never tells the server it is there', () => {
    expect(IPC).toMatch(/return policy\.requestFields\(_store, process\.platform, assistantAvailable\(\)\);/);
    expect(IPC).toMatch(/enabled: assistantAvailable\(\) && get\('assistantEnabled'\) === true,/);
  });

  it('nothing listens for the user\'s input on its behalf', () => {
    expect(IPC).toMatch(/if \(assistantAvailable\(\)\) _listenForUser\(\);/);
    expect(IPC).toMatch(/available: assistantAvailable,/);
  });

  it('an action that arrives anyway is refused without a word, before anything opens', async () => {
    let opened = false;
    const lines = [];
    const c = createController({
      overlay: { open: async () => { opened = true; return true; }, send() {}, close() {} },
      escape: { claim() {}, release() {} },
      hands: () => ({}),
      settings: () => ({ enabled: true }),   // even saved on
      available: () => false,
      platform: 'darwin',
      log: (l) => lines.push(l),
    });
    const sent = [];
    const r = await c.run({ type: 'messages_send', provider: 'assistant', to: 'Sam', body: 'hi' }, { surface: { send: (e) => sent.push(e) } });
    expect(r).toEqual({ status: 'refused', message: '' });   // an empty message leaves no note (assistant-note.js)
    expect(opened).toBe(false);
    expect(sent).toEqual([]);
    expect(lines.join('\n')).toContain('not released in this build');
  });
});
