// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';

// 2026-10-28, a WhatsApp group chat open in front, the Screen Context chip on.
// "whats this conversation about" was answered from the chat. The follow-up,
// "what did bob last say?", has no screen word in it, so the gate dropped the
// screen and the answer was "I don't have access to … messages from Bob". In
// another thread, "how about now" (asked after an answer that read nothing)
// went out without the screen too, and got the same answer again.
//   · a request that NAMES something the screen shows keeps the screen;
//   · "the conversation", "this chat" and "how about now" / "try again" are
//     screen references, first turn or follow-up;
//   · WhatsApp in front sends the open chat whole, from its own store.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { commandReferencesScreen, namesScreenContent, wantsFreshScreen } = require_(path.join(D, 'lib', 'screenRef.js'));

const CHAT = `[Focused app: WhatsApp]

Launch Crew
Dana, Sam, ~AE, You
Sam
All good so far, we should be ready to move to phase 2 soon to cover more editing styles
~AE
Whats the ETA on the full team that's using the software feedbacks?
Sam
Well its going to be an ongoing process since we'll be adding more features`;

describe('a request that names something on the screen is about the screen', () => {
  it('a name, a word from the page, the app itself', () => {
    expect(namesScreenContent('what did sam last say?', CHAT)).toBe(true);
    expect(namesScreenContent("what's the ETA they asked about", CHAT)).toBe(true);
    expect(namesScreenContent('summarize my whatsapp group', CHAT)).toBe(true);
    expect(namesScreenContent("what did Sam's last message say", CHAT)).toBe(true);
  });

  it('a question\'s own words are not enough', () => {
    expect(namesScreenContent('tell me a story', CHAT)).toBe(false);
    expect(namesScreenContent('what time is it in Tokyo', CHAT)).toBe(false);
    expect(namesScreenContent('how about now', CHAT)).toBe(false);
    expect(namesScreenContent('can you help me write something', CHAT)).toBe(false);
    // no screen text read, or too little to judge
    expect(namesScreenContent('what did sam say', '')).toBe(false);
    expect(namesScreenContent('what did sam say', 'Sam')).toBe(false);
  });
});

describe('a conversation on screen, and looking again, are screen references', () => {
  it('on the first turn and on a follow-up', () => {
    for (const c of ['summarize the conversation', 'read me this chat', 'what are the messages about', 'read to me exactly the whole thread']) {
      expect(commandReferencesScreen(c, { isFollowUp: false })).toBe(true);
      expect(commandReferencesScreen(c, { isFollowUp: true })).toBe(true);
    }
    for (const c of ['how about now', 'try again', 'can you read it now?']) {
      expect(commandReferencesScreen(c, { isFollowUp: true })).toBe(true);
      expect(wantsFreshScreen(c, { isFollowUp: true })).toBe(true);   // a fresh look, not the last turn's text
    }
    expect(commandReferencesScreen('make it shorter', { isFollowUp: true })).toBe(false);
  });
});

describe('wiring', () => {
  it('the typed gate keeps the screen when the request names something on it', () => {
    const C = read('lib/commandContext.js');
    expect(C).toMatch(/if \(!_hasExplicitContext && !require\('\.\/screenRef'\)\.commandReferencesScreen\(command, \{ isFollowUp: _followUpForGate \}\)\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(require\('\.\/screenRef'\)\.namesScreenContent\(command, typeof sc === 'string' \? sc : ''\)\) \{/);
  });

  it('WhatsApp in front: the chat its window shows, whole from its store, and only that chat', () => {
    const M = read('lib/macCapture.js');
    const front = M.slice(M.indexOf('async function captureFrontmostContextMac('), M.indexOf('// ── Screenshot'));
    expect(front).toMatch(/if \(isWhatsAppApp\(appName\)\) \{\s*const whole = await _whatsAppOpenChatMac\(charLimit, text\);\s*if \(whole\) return \{ appName, text: whole, hasBody: true \};\s*\}/);
    expect(front).toMatch(/readChat\(\{ charLimit, visibleText: \(\) => windowText \}\)/);
    expect(front).toMatch(/if \(r && r\.text && r\.chat && r\.chat\.how === 'open'\)/);
    // the hotkey's own capture never asks for a permission
    expect(front.slice(front.indexOf('async function _whatsAppOpenChatMac('))).not.toMatch(/permissionGuard/);
  });
});
