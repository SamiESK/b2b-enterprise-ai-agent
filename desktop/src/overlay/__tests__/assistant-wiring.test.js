/**
 * QuickMind Assistant, first slice (ADR 0025): the wiring around the run.
 * Source assertions — the window, the IPC and the streams need a live Electron
 * main process; the run itself is exercised in assistant-controller.test.js.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const require_ = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const IPC = read('ipc/assistant.js');
const PRELOAD = read('preload-assistant.js');

describe('the overlay window', () => {
  it('never takes focus by appearing, floats over every Space, and clicks through', () => {
    const ctor = IPC.slice(IPC.indexOf('new BrowserWindow({'), IPC.indexOf('});', IPC.indexOf('new BrowserWindow({')));
    expect(ctor).toMatch(/focusable: false/);
    expect(ctor).toMatch(/transparent: true/);
    expect(ctor).toMatch(/type: 'panel'/);
    expect(ctor).toMatch(/contextIsolation: true/);
    expect(ctor).toMatch(/nodeIntegration: false/);
    expect(ctor).toMatch(/preload-assistant\.js/);
    // It only draws the hand: nothing on it takes the mouse, not even moves.
    expect(IPC).toMatch(/win\.setIgnoreMouseEvents\(true\);/);
    expect(IPC).not.toMatch(/setIgnoreMouseEvents\(true, \{ forward: true \}\)|setFocusable\(true\)/);
    // setAlwaysOnTop resets the Space behaviour, so all-Spaces goes on both sides.
    const order = IPC.slice(IPC.indexOf("win.setAlwaysOnTop(true, 'screen-saver'") - 200, IPC.indexOf("win.setAlwaysOnTop(true, 'screen-saver'") + 250);
    expect((order.match(/setVisibleOnAllWorkspaces/g) || []).length).toBe(2);
  });

  it('is made only when a run begins (never while the Assistant is off) and destroyed after', () => {
    // The only constructor is inside _open, which only the controller calls —
    // after its setting check (assistant-controller.test.js).
    expect((IPC.match(/new BrowserWindow\(/g) || []).length).toBe(1);
    const open = IPC.slice(IPC.indexOf('function _open()'), IPC.indexOf('function _send('));
    expect(open).toContain('new BrowserWindow(');
    expect(IPC).toMatch(/function _close\(afterMs\)[\s\S]*?win\.destroy\(\)/);
  });

  it('takes answers only from the conversation the run is in: no other window can say yes to a send', () => {
    // The overlay page only says it is ready; it answers nothing.
    expect(IPC.slice(IPC.indexOf("'assistant:ready'"), IPC.indexOf("'assistant:ready'") + 120)).toMatch(/_fromOverlay\(e\)/);
    for (const ch of ['assistant:answer', 'assistant:confirm-result', 'assistant:activity', 'assistant:transcribe', 'assistant:speak']) {
      const at = IPC.indexOf(`'${ch}'`);
      expect(at, ch).toBeGreaterThan(-1);
      expect(IPC.slice(at, at + 120), ch).toMatch(/_fromSurface\(e\)/);
    }
    // Stopping is always safe: the run's conversation, or the pill (the strip window).
    expect(IPC).toMatch(/'assistant:stop', \(e\) => \{ if \(_fromSurface\(e\) \|\| _fromStrip\(e\)\) _controller\.stop\('user'\); \}/);
    expect(IPC).not.toContain("'assistant:set-interactive'");
    // The window that may answer is the live run's, set only when that run is the one that starts.
    expect(IPC).toMatch(/function _fromSurface\(e\) \{[\s\S]*?e\.sender === wc/);
    expect(IPC).toMatch(/const mine = surface && !_controller\.isRunning\(\) \? surface : null;\s*if \(mine\) _runSurface = mine;/);
  });

  it('the bridges and main\'s handlers name the same channels', () => {
    for (const ch of ['assistant:event', 'assistant:ready']) {
      expect(PRELOAD, ch).toContain(`"${ch}"`);
      expect(IPC, ch).toContain(`'${ch}'`);
    }
    expect(PRELOAD).toMatch(/exposeInMainWorld\("qmAssistant"/);
    const STRIP = read('preload-strip.js');
    const MAIN = read('preload.js');
    for (const ch of ['assistant:answer', 'assistant:confirm-result', 'assistant:activity', 'assistant:stop', 'assistant:transcribe', 'assistant:speak']) {
      expect(STRIP, ch).toContain(`"${ch}"`);
      expect(MAIN, ch).toContain(`'${ch}'`);
      expect(IPC, ch).toContain(`'${ch}'`);
    }
    // Each window hears its own run's events.
    expect(STRIP).toMatch(/onAssistantEvent: \(cb\) => ipcRenderer\.on\("strip-assistant-event"/);
    expect(MAIN).toMatch(/onAssistantEvent: \(cb\) => ipcRenderer\.on\('overlay-chat:assistant-event'/);
    expect(IPC).toContain("w.webContents.send('strip-assistant-event', ev)");
    expect(IPC).toContain("w.webContents.send('overlay-chat:assistant-event', ev)");
    // The pill's Stop.
    expect(STRIP).toMatch(/assistantStop: \(\) => ipcRenderer\.send\("assistant:stop"\)/);
  });

  it('ships in the app', () => {
    for (const f of ['assistant-overlay.html', 'assistant-overlay.js', 'preload-assistant.js']) expect(ships(f), f).toBe(true);
    expect(shipsPattern('lib/**/*.js')).toBe(true);
    expect(shipsPattern('ipc/**/*.js')).toBe(true);
    expect(read('main.js')).toMatch(/require\('\.\/ipc\/assistant'\)\.register\(\{ store, transcribeAudioViaAPI, synthesizeSpeechViaAPI, agentStep \}\)/);
    // Each look is counted like any AI request, so an update restart never lands mid-run.
    expect(read('main.js')).toMatch(/const agentStep = _trackAsync\('an Assistant step', require\(path\.join\(serverPath, 'apiClient'\)\)\.agentStep\);/);
  });
});

describe('the three command streams hand an Assistant action to the runner, not to a card', () => {
  const RELAYS = [
    ['ipc/strip.js', 'strip-action-pending', 'strip-assistant-result'],
    ['ipc/pill.js', 'strip-action-pending', 'strip-assistant-result'],
    ['ipc/conversations.js', 'overlay-chat:action-pending', 'overlay-chat:assistant-result'],
  ];
  for (const [file, cardChannel, resultChannel] of RELAYS) {
    it(file, () => {
      const src = read(file);
      const at = src.search(/event\.type === ["']action["']\) \{/);
      expect(at).toBeGreaterThan(-1);
      const branch = src.slice(at, src.indexOf('} else if', at + 40));
      expect(branch).toMatch(/isAssistantAction\(event\.action\)/);
      expect(branch).toMatch(/handleStreamAction\(event\.action,/);
      expect(branch).toContain(resultChannel);
      // The Assistant check comes first: its action never reaches the card.
      expect(branch.indexOf('isAssistantAction')).toBeLessThan(branch.indexOf(cardChannel));
      // …and every request from it says whether the Assistant is on.
      expect(src).toMatch(/\.\.\.require\('\.\/assistant'\)\.requestFields\(\),/);
    });
  }

  it('a reply that proposes one is never pasted into the user\'s app', async () => {
    // The paste decision goes out with stream-done. The reply's own action
    // event arrives after it, so the reply text decides; an action the server
    // recovered by a retry arrives BEFORE it, so that event decides too.
    for (const file of ['ipc/pill.js', 'ipc/strip.js']) {
      const src = read(file);
      expect(src, file).toMatch(/if \(shouldPaste && \(_assistantActed \|\| require\('\.\/assistant'\)\.replyHasAssistantAction\(fullResult\)\)\) shouldPaste = false;/);
      const at = src.indexOf('replyHasAssistantAction(fullResult)');
      expect(src.indexOf('"strip-stream-done"', at), file).toBeGreaterThan(at);
      const branch = src.slice(src.indexOf('if (_assistant.isAssistantAction(event.action)) {'), src.indexOf('handleStreamAction(event.action,'));
      expect(branch, file).toMatch(/_assistantActed = true;/);
      expect(src, file).toMatch(/let _assistantActed = false;/);
    }
  });

  it('every command says in the log what the Assistant was offered and what came back', () => {
    for (const [file, payload, surface] of [['ipc/strip.js', 'textCmdPayload', 'strip'], ['ipc/pill.js', 'aiPayload', 'voice'], ['ipc/conversations.js', 'payload', 'chat']]) {
      const src = read(file);
      expect(src, file).toContain(`require('./assistant').logRequest(${payload});`);
      expect(src, file).toMatch(/event\.type === ["']assistant_offer["']\) \{\s*require\('\.\/assistant'\)\.logOffer\(event\);/);
      expect(src, file).toContain(`_assistant.logAction(event.action, '${surface}');`);
    }
    expect(IPC).toMatch(/function logRequest\(payload\)/);
    expect(IPC).toMatch(/function logOffer\(ev\)/);
    expect(IPC).toMatch(/module\.exports = \{[^}]*logRequest, logOffer, logAction,\s*\}/);
  });

  it('an ACTION_JSON in a code fence, or over several lines, still counts as one', () => {
    const { replyHasAssistantAction } = require_(path.join(D, 'lib/assistant/policy.js'));
    expect(IPC).toMatch(/return policy\.replyHasAssistantAction\(text\);/);
    expect(replyHasAssistantAction('Typing it now.\nACTION_JSON: ```json\n{\n  "type": "app_type",\n  "provider": "assistant",\n  "text": "test"\n}\n```')).toBe(true);
    expect(replyHasAssistantAction('Typing it now.\nACTION_JSON:{"type":"app_type","text":"test"}')).toBe(true);
    expect(replyHasAssistantAction('Sending.\nACTION_JSON:{"type":"send_email","provider":"google"}')).toBe(false);
    expect(replyHasAssistantAction('No action here.')).toBe(false);
  });

  it('the run is a card in the strip thread and the main window\'s chat; a refused one gets a line', () => {
    expect(read('preload-strip.js')).toMatch(/onAssistantResult: \(cb\) => ipcRenderer\.on\("strip-assistant-result"/);
    expect(read('preload.js')).toMatch(/onAssistantResult: \(cb\) => ipcRenderer\.on\('overlay-chat:assistant-result'/);
    const SH = read('src/strip/ipc-handlers.js');
    expect(SH).toMatch(/const hadCard = !!\(result && result\.status !== 'refused' && assistant\.takeShown\(\)\);\s*if \(!hadCard\) appendAssistantNote\(convThread, '\.conv-msg-ai', result\);/);
    const OH = read('src/overlay/ipc-handlers.js');
    expect(OH).toMatch(/const hadCard = !!\(result && result\.status !== 'refused' && _ovAssistant && _ovAssistant\.takeShown\(\)\);\s*if \(!hadCard\) appendAssistantNote\(msgList, '\.chat-msg-ai', result\);/);
    // The strip and the chat each make the card from the run's events.
    const SA = read('src/strip/assistant.js');
    expect(SA).toMatch(/createAssistantSurface\(\{/);
    expect(SA).toMatch(/mount: \(el\) => mountAssistantRun\(el\)/);
    expect(SA).toMatch(/A\.onAssistantEvent\(\(ev\) => assistant\.event\(ev\)\)/);
    expect(SH).toContain("import { assistant } from './assistant.js';");
    expect(OH).toMatch(/_ovAssistant = createAssistantSurface\(\{/);
    expect(OH).toMatch(/E\.onAssistantEvent\(\(ev\) => _ovAssistant\.event\(ev\)\)/);
    // Each stream hands its run its own conversation.
    expect(read('ipc/strip.js')).toContain('_assistant.handleStreamAction(event.action, (r) => sendToStrip("strip-assistant-result", r), _assistant.stripSurface());');
    expect(read('ipc/pill.js')).toContain('_assistant.handleStreamAction(event.action, (r) => sendToStrip("strip-assistant-result", r), _assistant.stripSurface());');
    expect(read('ipc/conversations.js')).toContain("_assistant.handleStreamAction(event.action, (r) => state.sendToWindow(win, 'overlay-chat:assistant-result', r), _assistant.chatSurface(win));");
  });

  it('a question or a confirmation opens the strip, and holds it open until answered', () => {
    expect(IPC).toMatch(/if \(_isPrompt\(ev\)\) \{[\s\S]*?expandStrip\(_store, \{ mode: 'command' \}\)/);
    expect(read('src/strip/fade.js')).toMatch(/if \(window\._qm_assistantWaiting\) return 'QuickMind Assistant is waiting for you';/);
    expect(read('src/strip/assistant.js')).toMatch(/window\._qm_assistantWaiting = !!s\.waiting;/);
  });

  it('the pill follows the run: Buddy, the step and Stop, and it outlives the command\'s own answer', () => {
    const FB = read('floating-btn.js');
    expect(FB).toMatch(/window\.setPillAssistant = setPillAssistant;/);
    expect(FB).toMatch(/b\.addEventListener\('click', \(e\) => \{ e\.stopPropagation\(\); try \{ window\.floatAPI\.assistantStop\(\); \} catch \{[^}]*\} \}\);/);
    // returnToIdle (a stream ending, a dictation ending) gives the pill back to a live run.
    const rti = FB.slice(FB.indexOf('function returnToIdle()'), FB.indexOf('cancelBtn.addEventListener'));
    expect(rti).toMatch(/if \(_assist\) _applyAssist\(\);/);
    // Never over a dictation or a command's own narration.
    expect(FB).toMatch(/if \(cur !== S\.IDLE && cur !== S\.BUSY\) return;/);
    expect(read('src/strip/assistant.js')).toMatch(/window\.setPillAssistant\(\{ \.\.\.s, glyph: buddySvg\(s\.face \|\| 'work', 26\) \}\)/);
  });
});

describe('Escape is shared, not taken', () => {
  const SHORT = read('lib/shortcuts.js');

  it('a run claims it and lets go; every press reaches the holder', () => {
    expect(SHORT).toMatch(/function claimEscape\(owner, onEscape\) \{\n\s*_escClaims\.set\(owner, onEscape\);\n\s*return armEscapeGuard\(\);/);
    expect(SHORT).toMatch(/function releaseEscape\(owner\) \{\n\s*_escClaims\.delete\(owner\);\n\s*if \(!_escClaims\.size && !state\.floatingPillRecording\) disarmEscapeGuard\(\);/);
    const cancel = SHORT.slice(SHORT.indexOf('function cancelViaEscape('), SHORT.indexOf('function armEscapeGuard()'));
    expect(cancel).toMatch(/for \(const onEscape of \[\.\.\._escClaims\.values\(\)\]\)/);
    expect(IPC).toMatch(/claimEscape\(owner, onEscape\)/);
    expect(IPC).toMatch(/releaseEscape\(owner\)/);
  });

  it('dictation ending mid-run does not give Escape back under the run', () => {
    const disarm = SHORT.slice(SHORT.indexOf('function disarmEscapeGuard()'), SHORT.indexOf('function disarmEscapeGuard()') + 200);
    expect(disarm).toMatch(/if \(_escClaims\.size\) return;/);
  });

  it('a settings save that wipes every shortcut re-claims it for a live run', () => {
    const reg = SHORT.slice(SHORT.indexOf('globalShortcut.unregisterAll();'), SHORT.indexOf('globalShortcut.unregisterAll();') + 900);
    expect(reg).toMatch(/if \(_escClaims\.size && !_escGuardArmed\) armEscapeGuard\(\);/);
  });
});

describe('the setting', () => {
  const SET = read('ipc/settings.js');

  it('is off by default, and off again when someone signs out', () => {
    expect(read('main.js')).toMatch(/assistantEnabled: false,/);
    const reset = SET.slice(SET.indexOf('function resetUserSettings('), SET.indexOf('function collectUserSettings('));
    expect(reset).toMatch(/store\.set\("assistantEnabled", false\);/);
  });

  it('is saved, and read back, as exactly true or not (and never while unreleased: assistant-alpha.test.js)', () => {
    expect(SET).toMatch(/if \(settings\.assistantEnabled !== undefined\) store\.set\("assistantEnabled", _assistantAvailable\(\) && settings\.assistantEnabled === true\);/);
    expect(SET).toMatch(/assistantEnabled: _assistantAvailable\(\) && store\.get\("assistantEnabled"\) === true,/);
  });

  it('belongs to this computer: never synced to the account', () => {
    const synced = SET.slice(SET.indexOf('const USER_SETTINGS_DEFAULTS = {'), SET.indexOf('\n};', SET.indexOf('const USER_SETTINGS_DEFAULTS = {')));
    expect(synced).not.toMatch(/assistant/);
  });

  it('Settings › Assistant has the switch, a first-run sheet, and the two macOS consents', () => {
    const html = read('overlay.html');
    expect(html).toMatch(/Enable QuickMind Assistant/);
    expect(html).toMatch(/id="qmToggleAssistant"/);
    const js = read('src/overlay/settings.js');
    expect(js).toMatch(/title: 'Turn on QuickMind Assistant\?'/);
    expect(js).toMatch(/\['messages', 'Use Messages'/);
    expect(js).toMatch(/\['contacts', 'Look up Contacts'/);
    const auto = read('lib/automationPermission.js');
    expect(auto).toMatch(/messages: +\{ bundleId: 'com\.apple\.MobileSMS'/);
    expect(auto).toMatch(/contacts: +\{ bundleId: 'com\.apple\.AddressBook'/);
  });
});
