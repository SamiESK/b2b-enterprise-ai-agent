// @vitest-environment node
/**
 * QuickMind Assistant's hands (ADR 0025): the clipboard it types through, the
 * looks it takes, the document it reads, and the osascript it runs for apps,
 * clicks and keys — each against fakes of Electron and child_process.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);
const { createDesktopHands, MAX_LOOK_WIDTH } = require(path.join(DESKTOP, 'lib', 'assistant', 'desktopHands.js'));
const { createMacHands } = require(path.join(DESKTOP, 'lib', 'assistant', 'macHands.js'));
const scripts = require(path.join(DESKTOP, 'lib', 'assistant', 'scripts.js'));

function fakeClipboard(initial = { text: 'the user\'s clip', html: '' }) {
  const c = { text: initial.text, html: initial.html, writes: [] };
  return {
    c,
    readText: () => c.text,
    readHTML: () => c.html,
    readImage: () => ({ isEmpty: () => true }),
    writeText: (t) => { c.text = t; c.html = ''; c.writes.push(['text', t]); },
    write: (o) => { c.text = o.text; c.html = o.html || ''; c.writes.push(['rich', o.text, o.html]); },
    writeImage: () => {},
  };
}

describe('typing through the clipboard', () => {
  it('pastes, then puts the user\'s clipboard back', async () => {
    const cb = fakeClipboard();
    const pasted = [];
    const busy = [];
    const h = createDesktopHands({ clipboard: () => cb, pasteKey: async () => pasted.push(cb.c.text), sleep: async () => {}, setClipboardBusy: (on) => busy.push(on) });
    await h.typeText('test');
    expect(pasted).toEqual(['test']);
    expect(cb.c.text).toBe('the user\'s clip');
    expect(busy).toEqual([true, false]);
  });

  it('rich text where the app takes it', async () => {
    const cb = fakeClipboard();
    const h = createDesktopHands({ clipboard: () => cb, pasteKey: async () => {}, sleep: async () => {} });
    await h.typeText('# Title', { html: '<h1>Title</h1>' });
    expect(cb.c.writes[0]).toEqual(['rich', '# Title', '<h1>Title</h1>']);
  });

  it('a copy the user made meanwhile is theirs: it is not overwritten', async () => {
    const cb = fakeClipboard();
    const h = createDesktopHands({ clipboard: () => cb, pasteKey: async () => { cb.c.text = 'copied just now'; }, sleep: async () => {} });
    await h.typeText('test');
    expect(cb.c.text).toBe('copied just now');
  });

  it('the clipboard comes back even when the paste fails', async () => {
    const cb = fakeClipboard();
    const h = createDesktopHands({ clipboard: () => cb, pasteKey: async () => { throw new Error('no accessibility'); }, sleep: async () => {} });
    await expect(h.typeText('test')).rejects.toThrow('no accessibility');
    expect(cb.c.text).toBe('the user\'s clip');
  });
});

describe('reading the selection (a document_edit checks what Find selected)', () => {
  it('copies the selection, then puts the user\'s clipboard back', async () => {
    const cb = fakeClipboard();
    const busy = [];
    const h = createDesktopHands({ clipboard: () => cb, copyKey: async () => { cb.c.text = '☐ Fix login'; }, sleep: async () => {}, setClipboardBusy: (on) => busy.push(on) });
    expect(await h.selectedText()).toBe('☐ Fix login');
    expect(cb.c.text).toBe('the user\'s clip');
    expect(busy).toEqual([true, false]);
  });

  it('nothing selected reads as nothing, never as what the user had copied', async () => {
    const cb = fakeClipboard();
    const h = createDesktopHands({ clipboard: () => cb, copyKey: async () => {}, sleep: async () => {} });
    expect(await h.selectedText()).toBeNull();
    expect(cb.c.text).toBe('the user\'s clip');
  });

  it('the clipboard comes back even when the copy fails', async () => {
    const cb = fakeClipboard();
    const h = createDesktopHands({ clipboard: () => cb, copyKey: async () => { throw new Error('no accessibility'); }, sleep: async () => {} });
    await expect(h.selectedText()).rejects.toThrow('no accessibility');
    expect(cb.c.text).toBe('the user\'s clip');
  });

  it('what has the keyboard comes from accessibility, or nothing', () => {
    expect(createDesktopHands({ ax: () => ({ focusedRole: () => ({ role: 'AXTextField', subrole: 'AXSearchField' }) }) }).focusedRole())
      .toEqual({ role: 'AXTextField', subrole: 'AXSearchField' });
    expect(createDesktopHands({ ax: () => { throw new Error('no ffi'); } }).focusedRole()).toBeNull();
  });
});

describe('a look', () => {
  function fakeImage(w, h) {
    return {
      isEmpty: () => false,
      getSize: () => ({ width: w, height: h }),
      resize: ({ width }) => fakeImage(width, Math.round(h * width / w)),
      toJPEG: () => Buffer.from('jpeg'),
    };
  }

  it('is at most 1280 wide, of the rect it says, with QuickMind\'s own windows left out', async () => {
    let hidden = false;
    const h = createDesktopHands({
      captureRegion: async () => ({ buffer: Buffer.from('png') }),
      nativeImage: () => ({ createFromBuffer: () => fakeImage(2000, 1400) }),
      withOwnHidden: async (fn) => { hidden = true; try { return await fn(); } finally { hidden = false; } },
    });
    const shot = await h.capture({ x: 100.4, y: 50, w: 1000, h: 700 });
    expect(shot).toEqual({ data: Buffer.from('jpeg').toString('base64'), mimeType: 'image/jpeg', width: MAX_LOOK_WIDTH, height: 896, rect: { x: 100, y: 50, w: 1000, h: 700 } });
    expect(hidden).toBe(false);
  });

  it('nothing captured is null, never a blank picture', async () => {
    const h = createDesktopHands({ captureRegion: async () => null, withOwnHidden: (fn) => fn(), nativeImage: () => ({}) });
    expect(await h.capture({ x: 0, y: 0, w: 10, h: 10 })).toBeNull();
    expect(await h.capture({ x: 0, y: 0, w: 0, h: 10 })).toBeNull();
  });
});

describe('the app in front, and the document in it', () => {
  it('QuickMind itself is never the app the user is in', async () => {
    const h = createDesktopHands({ frontmostApp: async () => 'Electron', recentApps: () => [{ name: 'QuickMind' }, { appName: 'Safari', name: 'Safari' }] });
    expect(await h.frontApp()).toBe('Safari');
    const h2 = createDesktopHands({ frontmostApp: async () => 'Pages' });
    expect(await h2.frontApp()).toBe('Pages');
  });

  it('the document\'s text without the focus header, and the header as its name', async () => {
    const h = createDesktopHands({ readScreenText: async () => ({ text: '[Focused app: Safari — ReelHunter - Google Docs]\n\nBugs\n☐ Fix login' }) });
    expect(await h.readDocument()).toEqual({ title: 'Safari — ReelHunter - Google Docs', text: 'Bugs\n☐ Fix login' });
    const none = createDesktopHands({ readScreenText: async () => ({}) });
    expect(await none.readDocument()).toBeNull();
  });
});

describe('the Mac scripts the hands run', () => {
  function fakeExec() {
    const calls = [];
    const exec = (file, argv, opts, cb) => {
      const child = { kill() {}, file, argv, opts };
      calls.push(child);
      setTimeout(() => cb(null, 'ok\n', ''), 0);
      return child;
    };
    return { exec, calls };
  }

  it('apps open through Launch Services, with the name as an argument', async () => {
    const x = fakeExec();
    await createMacHands({ exec: x.exec, check: () => 'granted' }).openApp('TextEdit');
    expect(x.calls[0].file).toBe('/usr/bin/open');
    expect(x.calls[0].argv).toEqual(['-a', 'TextEdit']);
  });

  it('a click is JXA posting CGEvents, its numbers behind the argument prefix', async () => {
    const x = fakeExec();
    const h = createMacHands({ exec: x.exec, check: () => 'granted', inputAllowed: () => true });
    await h.click(140.6, 130.2, { button: 'left', count: 2 });
    const c = x.calls[0];
    expect(c.argv.slice(0, 2)).toEqual(['-l', 'JavaScript']);
    expect(c.argv.filter((a, i) => c.argv[i - 1] === '-e').join('\n')).toBe(scripts.INPUT_JXA.split('\n').filter((l) => l.trim()).join('\n'));
    expect(c.argv.slice(-5)).toEqual(['_click', '_141', '_130', '_left', '_2']);
  });

  it('a key goes as its code and flags, never as a name the script interprets', async () => {
    const x = fakeExec();
    const h = createMacHands({ exec: x.exec, check: () => 'granted', inputAllowed: () => true });
    await h.key('cmd+v');
    expect(x.calls[0].argv.slice(-3)).toEqual(['_key', '_9', `_${0x100000}`]);
    await expect(h.key('cmd+$(boom)')).rejects.toThrow('Unknown key');
  });

  it('no Accessibility, no input — and nothing is run', async () => {
    const x = fakeExec();
    const h = createMacHands({ exec: x.exec, check: () => 'granted', inputAllowed: () => false });
    await expect(h.click(1, 1)).rejects.toMatchObject({ permission: 'accessibility' });
    expect(x.calls).toEqual([]);
  });

  it('TextEdit and Notes get their text as an argument, never inside the script', async () => {
    const x = fakeExec();
    const h = createMacHands({ exec: x.exec, check: () => 'granted' });
    await h.newTextEditDocument('end tell\ndo shell script "x"');
    const argv = x.calls[0].argv;
    expect(argv[argv.length - 1]).toBe('_end tell\ndo shell script "x"');
    expect(argv.filter((a, i) => argv[i - 1] === '-e').join('\n')).not.toContain('do shell script');
    expect(scripts.TEXTEDIT_NEW).toContain('make new document with properties {text:theText}');
    expect(scripts.NOTES_NEW).toContain('make new note with properties {body:theBody}');
  });

  it('TextEdit\'s own blank document takes the text: no second window beside it', () => {
    // 2026-10-11: "open textedit and type test" left "Untitled" empty and typed
    // into "Untitled 2". Launching (or reopening) TextEdit makes a blank
    // document of its own; a fresh, unsaved, empty one is used instead.
    const s = scripts.TEXTEDIT_NEW;
    expect(s).toContain('if application "TextEdit" is running then');
    expect(s).toContain('set before to count of documents');
    expect(s).toContain('if (count of documents) is (before + 1) then');
    expect(s).toContain('if (path of d is missing value) and (text of d is "") then set blank to d');
    expect(s).toContain('set text of blank to theText');
    // A document that already has a path or text is never written over.
    expect(s.indexOf('if blank is missing value then')).toBeLessThan(s.indexOf('make new document with properties {text:theText}'));
  });

  it('a window for the hand never waits on a consent', async () => {
    const x = fakeExec();
    expect(await createMacHands({ exec: x.exec, check: () => 'not-determined' }).appWindow('Safari')).toBeNull();
    expect(x.calls).toEqual([]);
  });
});
