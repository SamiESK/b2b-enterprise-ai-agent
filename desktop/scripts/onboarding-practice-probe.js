#!/usr/bin/env node
'use strict';

/**
 * onboarding-practice-probe.js — the setup tour's two practice screens
 * (onboarding.js CmdAI / DictDemo), driven in a real Chromium with a fake
 * microphone: hold to talk, double-tap for hands-free, one tap does nothing,
 * and no microphone left on by a key let go before the mic opened. Also the
 * hold / double-tap cards lighting with the take, Fn (whose press and release
 * main forwards), and changing the key in place ("Change key", "No Fn key?").
 *
 *   node scripts/onboarding-practice-probe.js
 *
 * The page is the real onboarding.html with its real scripts; only
 * window.electronAPI is a stand-in (main forwards the hotkey's press through
 * onOnboardingHotkey; this window sees the release as a keyup). Prints one
 * line per check and exits 1 if any failed.
 */

/* global window, document, KeyboardEvent, goToStep, step, shortcuts, session */

const path = require('path');
const { chromium } = require('playwright');

const PAGE = 'file://' + path.join(__dirname, '..', 'onboarding.html');

async function main() {
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1320, height: 920 } });
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
  await page.addInitScript(() => {
    window.__transcript = 'Most people overcomplicate things';
    window.__micDelayMs = 0;
    window.__streams = [];
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (window.__micDelayMs) await new Promise((r) => setTimeout(r, window.__micDelayMs));
      const s = await gum(c);
      window.__streams.push(s);
      return s;
    };
    window.__saved = [];
    window.electronAPI = {
      platform: 'darwin',
      getSettings: async () => ({ shortcut: 'Alt+Z', dictationShortcut: 'Alt+Space', hotkeyAlternatives: { main: ['RightControl', 'Alt+Z'], dictation: ['RightOption', 'Alt+Space'] } }),
      getStripSettings: async () => ({}),
      onOnboardingHotkey: (cb) => { window.__hotkey = cb; },
      onOnboardingHotkeyRelease: (cb) => { window.__hotkeyUp = cb; },
      onShortcutFnCapture: (cb) => { window.__fnCapture = cb; },
      beginShortcutCapture: () => { window.__capturing = true; },
      endShortcutCapture: () => { window.__capturing = false; },
      // main's check: one combination is taken by another app
      validateShortcut: async (t, v) => (v === 'Alt+Q' ? { ok: false, message: 'That combination is taken.' } : { ok: true }),
      saveSettings: async (x) => { window.__saved.push(x); return true; },
      transcribeAudio: async () => ({ transcript: window.__transcript }),
      micPermissionDenied: () => {},
    };
  });
  await page.goto(PAGE);
  await page.waitForFunction(() => typeof window.__hotkey === 'function' && typeof goToStep === 'function');
  await page.evaluate(() => { session.name = 'Sam Lee'; });

  const sleep = (ms) => page.waitForTimeout(ms);
  const text = () => page.evaluate(() => document.body.innerText);
  const stepNow = () => page.evaluate(() => step());
  const press = (which) => page.evaluate((w) => window.__hotkey(w), which);
  const letGo = () => page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', code: 'AltLeft' })));
  const liveMics = () => page.evaluate(() => window.__streams.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length);
  const fresh = async (s) => { await page.evaluate((x) => { goToStep('final'); goToStep(x); window.__micDelayMs = 0; }, s); await sleep(50); };
  // which of the two cards is lit ('hold' | 'hands-free' | null)
  const lit = (which) => page.evaluate((w) => { const c = document.querySelector(`[data-gestures="${w}"] .ob-gesture.is-lit`); return c ? c.getAttribute('data-gesture') : null; }, which);

  let failed = 0;
  const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const waitText = async (re, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(await text())) return true; await sleep(50); } return false; };

  // ── Dictation ──────────────────────────────────────────────────────────────
  await fresh('dict-intro');
  check('dictation intro teaches the hold', /Hold your Dictation hotkey/.test(await text()));
  await press('dictation');
  check('the press opens the practice and listens at once', (await stepNow()) === 'dict-demo' && await waitText(/Let go of ⌥ Space to finish/, 1500));
  check('…and lights "Hold to talk"', await lit('dictation') === 'hold');
  await sleep(700);
  check('while held, the mic is live', (await liveMics()) === 1);
  await letGo();
  check('let go: the words come back', await waitText(/Your words, dictated instantly/, 5000));
  check('…and no mic is left on', (await liveMics()) === 0);

  await fresh('dict-intro');
  await press('dictation');
  await sleep(100); await letGo();
  await sleep(700);
  const t1 = await text();
  check('one tap: nothing is kept, the screen says how', /Hold ⌥ Space to talk · double-tap for hands-free/.test(t1) && !/Your words, dictated instantly/.test(t1));
  check('…and no mic is left on', (await liveMics()) === 0);

  await fresh('dict-intro');
  await press('dictation'); await sleep(80); await letGo();
  await sleep(120);
  await press('dictation'); await sleep(80); await letGo();
  check('double-tap: hands-free', await waitText(/Hands-free · press ⌥ Space once more to finish/, 1500));
  check('…and lights "Double-tap for hands-free"', await lit('dictation') === 'hands-free');
  await sleep(900);
  check('…still listening after the key is let go', /Hands-free/.test(await text()) && (await liveMics()) === 1);
  await press('dictation'); await sleep(60); await letGo();
  check('…and the next press finishes it', await waitText(/Your words, dictated instantly/, 5000));
  check('…and no mic is left on', (await liveMics()) === 0);

  // Any words, not the quote, are typed out (a mic test)
  await page.evaluate(() => { window.__transcript = 'just checking my microphone'; });
  await fresh('dict-intro');
  check('dictation asks for anything', /say anything/.test(await text()));
  await press('dictation'); await sleep(600); await letGo();
  check('…and types out whatever was said', await waitText(/Your words, dictated instantly/, 5000) && await waitText(/just checking my microphone/, 3000));
  await page.evaluate(() => { window.__transcript = 'Most people overcomplicate things'; });

  // A key let go before the mic opened (a slow first getUserMedia)
  await fresh('dict-intro');
  await page.evaluate(() => { window.__micDelayMs = 600; });
  await press('dictation'); await sleep(100); await letGo();
  await sleep(1400);
  check('one tap while the mic is still opening: no mic is left on', (await liveMics()) === 0, `live=${await liveMics()}`);
  await fresh('dict-intro');
  await page.evaluate(() => { window.__micDelayMs = 600; });
  await press('dictation'); await sleep(400); await letGo();
  check('a short hold while the mic is still opening finishes', await waitText(/Your words, dictated instantly|QuickMind can hear you|Didn’t hear anything/, 5000));
  check('…and no mic is left on', (await liveMics()) === 0);

  // ── Command ────────────────────────────────────────────────────────────────
  await page.evaluate(() => { window.__transcript = 'Write a thank you note to my team.'; });
  await fresh('cmd-press');
  check('command intro teaches the hold', /Hold your AI hotkey/.test(await text()));
  await press('command');
  check('the press opens the practice and listens at once', (await stepNow()) === 'cmd-ai' && await waitText(/Let go of ⌥ Z to finish/, 1500));
  check('…and lights "Hold to talk"', await lit('command') === 'hold');
  await sleep(700);
  await letGo();
  check('let go: the line is heard', await waitText(/Heard you, loud and clear/, 5000));
  check('…and the panel answers it: a note, signed by them', await waitText(/Here’s a note you can send:[\s\S]*Hi team,[\s\S]*Best,\s*Sam/, 4000));
  check('…and no mic is left on', (await liveMics()) === 0);

  // A mic test, not a reading test (2026-11-05): whatever they say passes.
  await page.evaluate(() => { window.__transcript = 'hello hello, testing one two'; });
  await fresh('cmd-ai');
  check('the practice asks for anything, the line only an idea', /Say anything/.test(await text()) && /Need an idea\?/.test(await text()) && !/Say this out loud/.test(await text()));
  await press('command'); await sleep(700); await letGo();
  check('words that are not the line pass too', await waitText(/Heard you, loud and clear/, 5000) && /hello hello, testing one two/.test(await text()));
  await page.evaluate(() => { window.__transcript = 'Write a thank you note to my team.'; });

  await fresh('cmd-ai');
  check('idle hint: hold to talk, double-tap for hands-free', /Hold ⌥ Z to talk · double-tap for hands-free/.test(await text()));
  await press('command'); await sleep(90); await letGo();
  await sleep(700);
  check('one tap: back to the hint, nothing heard', /Hold ⌥ Z to talk · double-tap for hands-free/.test(await text()) && !/Heard you/.test(await text()));
  check('…and no mic is left on', (await liveMics()) === 0);

  // ── Fn: main forwards its press and its release ───────────────────────────
  await page.evaluate(() => { shortcuts.dictation = 'Fn'; window.__transcript = 'Most people overcomplicate things'; });
  await fresh('dict-intro');
  check('Fn is shown as the Dictation key', /Hold Fn — or click the dark side/.test(await text()));
  await press('dictation');
  check('Fn held: listening', (await stepNow()) === 'dict-demo' && await waitText(/Let go of Fn to finish/, 1500));
  await sleep(600);
  await page.evaluate(() => window.__hotkeyUp('dictation'));
  check('Fn let go (main\'s forward): the words come back', await waitText(/Your words, dictated instantly/, 5000));
  check('…and no mic is left on', (await liveMics()) === 0);

  // ── Change the key in place ────────────────────────────────────────────────
  await page.evaluate(() => { shortcuts.command = 'RightCommand'; shortcuts.dictation = 'Fn'; });
  await fresh('cmd-ai');
  await page.click('[data-keyctl="command"] button:has-text("Change key")');
  check('Change key records (main told to stop the hotkeys)', await page.evaluate(() => window.__capturing === true) && /Press a key…/.test(await text()));
  await press('command');
  check('…a press of the old key while recording is not a take', !/Let go of/.test(await text()));
  await page.keyboard.down('Alt'); await page.keyboard.press('KeyQ'); await page.keyboard.up('Alt');
  check('…a key main refuses says why and keeps recording', await waitText(/That combination is taken\./, 1500) && await page.evaluate(() => window.__capturing === true));
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', code: 'AltRight', altKey: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', code: 'AltRight', bubbles: true }));
  });
  check('…Right Option on its own is taken and saved', await waitText(/Your AI key is now Right Option\./, 1500)
    && await page.evaluate(() => window.__capturing === false && shortcuts.command === 'RightOption' && window.__saved.some((x) => x.shortcut === 'RightOption')));
  check('…and the cards and hints name it', /Hold Right Option and talk/.test(await text()) && /Hold Right Option to talk · double-tap for hands-free/.test(await text()));
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', code: 'AltRight', altKey: true, bubbles: true })));
  check('…and the new key practises at once', await waitText(/Let go of Right Option to finish/, 1500));
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', code: 'AltRight', bubbles: true })));
  await sleep(900);

  await fresh('dict-intro');
  await page.click('[data-keyctl="dictation"] button:has-text("No Fn key?")');
  check('"No Fn key?" skips the key Command now uses and takes the next', await waitText(/No Fn key\? Use ⌥ \+ Space instead\./, 1500)
    || await page.evaluate(() => shortcuts.dictation === 'Alt+Space'));
  check('…saved', await page.evaluate(() => window.__saved.some((x) => x.dictationShortcut === 'Alt+Space')));

  // ── One key, or a combination like ⌥ 1 or ⌘ 1 ─────────────────────────────
  // "allow the ability to either add single hotkeys, or double combos like
  // alt+1 or cmd+1" (2026-11-05): the recorder always took both; now it says so.
  await fresh('cmd-ai');
  await page.click('[data-keyctl="command"] button:has-text("Change key")');
  check('Change key names a combination', /Press a combination like ⌥ 1, or hold one key on its own and let go\./.test(await text()));
  await page.keyboard.down('Alt'); await page.keyboard.press('Digit1'); await page.keyboard.up('Alt');
  check('…⌥ 1 is taken and saved', await waitText(/Your AI key is now ⌥ 1\./, 1500)
    && await page.evaluate(() => shortcuts.command === 'Alt+1' && window.__saved.some((x) => x.shortcut === 'Alt+1')));
  await fresh('dict-intro');
  await page.click('[data-keyctl="dictation"] button:has-text("Change key")');
  await page.keyboard.down('Meta'); await page.keyboard.press('Digit2'); await page.keyboard.up('Meta');
  check('…⌘ 2 for Dictation too', await waitText(/Your Dictation key is now ⌘ 2\./, 1500)
    && await page.evaluate(() => shortcuts.dictation === 'Command+2' && window.__saved.some((x) => x.dictationShortcut === 'Command+2')));
  await fresh('cmd-ai');
  await page.click('[data-keyctl="command"] button:has-text("Change key")');
  await page.keyboard.down('Alt'); await page.keyboard.up('Alt');
  check('…Left ⌥ alone is refused with the way to a combination', await waitText(/Or press it with another key, like ⌥ 1\./, 1500)
    && await page.evaluate(() => window.__capturing === true));
  await page.keyboard.press('Escape');
  await fresh('hotkeys');
  await page.click('.hotkey-col .ob-chip--editable >> nth=0');
  check('the Hotkeys screen says a combination works while it records', /A combination like ⌥ 1, or one key on its own\./.test(await text()));
  await page.keyboard.down('Alt'); await page.keyboard.press('Digit3'); await page.keyboard.up('Alt');
  await sleep(200);
  check('…⌥ 3 is saved there, and the line goes once it is', await page.evaluate(() => window.__saved.some((x) => x.shortcut === 'Alt+3'))
    && !/A combination like/.test(await text()));

  await browser.close();
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
