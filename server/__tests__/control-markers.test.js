import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const server = require_(path.join(ROOT, 'server/controlMarkers.js')).normalizeControlMarkers;
const desktopMod = await import(path.join(ROOT, 'desktop/src/shared/control-blocks.js'));
const IMPLS = { server, desktop: desktopMod.normalizeControlMarkers };

const B = '\\';
const CASES = [
  [`Done.\n${B}[REMINDER${B}]{"title":"Talk to Ayub","remind${B}_at":"2026-09-29T21:00:00Z"}${B}[/REMINDER${B}]`,
   'Done.\n[REMINDER]{"title":"Talk to Ayub","remind_at":"2026-09-29T21:00:00Z"}[/REMINDER]'],
  [`[NOTE${B}_CREATE]{"title":"x"}[/NOTE${B}_CREATE]`, '[NOTE_CREATE]{"title":"x"}[/NOTE_CREATE]'],
  [`ACTION${B}_JSON:{"type":"send${B}_email"}`, 'ACTION_JSON:{"type":"send_email"}'],
  [`[FILE]{"p":"C:${B}${B}_d"}[/FILE]`, `[FILE]{"p":"C:${B}${B}_d"}[/FILE]`],
  [`snake${B}_case and ${B}[1${B}]`, `snake${B}_case and ${B}[1${B}]`],
  ['[REMINDER]{"a":1}[/REMINDER]', '[REMINDER]{"a":1}[/REMINDER]'],
  [`${B}[TASK${B}]{"title":"Garage sales","time":"08:00","prompt":"near 7716 Pine${B}_Fork"}${B}[/TASK${B}]`,
   '[TASK]{"title":"Garage sales","time":"08:00","prompt":"near 7716 Pine_Fork"}[/TASK]'],
  [`[TASK${B}_STOP]{"id":"x"}[/TASK${B}_STOP]`, '[TASK_STOP]{"id":"x"}[/TASK_STOP]'],
  [`${B}[TASK${B}_UPDATE${B}]{"id":"x","time":"07:00"}${B}[/TASK${B}_UPDATE${B}]`, '[TASK_UPDATE]{"id":"x","time":"07:00"}[/TASK_UPDATE]'],
];

const TODO = '[NOTE_CREATE]{"title":"Morning To-Do List","body":"- [ ] Check the 1st PR that came in this morning\\n- [ ] Take a shower\\n- [ ] Take a shit"}';
const UNCLOSED = [
  [`I've created a new note with your to-do list.\n${TODO}`, `I've created a new note with your to-do list.\n${TODO}[/NOTE_CREATE]`],
  [`${TODO}\nAnything else?`, `${TODO}[/NOTE_CREATE]\nAnything else?`],
  ['[TASK]{"title":"x","cfg":{"a":{"b":1}}} ok', '[TASK]{"title":"x","cfg":{"a":{"b":1}}}[/TASK] ok'],
  ['[NOTE_CREATE]{"body":"use } here"} done', '[NOTE_CREATE]{"body":"use } here"}[/NOTE_CREATE] done'],
  ['[NOTE_CREATE]{"a":1}\n[NOTE_CREATE]{"b":2}', '[NOTE_CREATE]{"a":1}[/NOTE_CREATE]\n[NOTE_CREATE]{"b":2}[/NOTE_CREATE]'],
  ['[REMINDER]{"a":1}[/REMINDER] and [REMINDER]{"b":2}', '[REMINDER]{"a":1}[/REMINDER] and [REMINDER]{"b":2}[/REMINDER]'],
  ['[NOTE_CREATE]{"a":1}\n[NOTE_CREATE]{"b":2}[/NOTE_CREATE]', '[NOTE_CREATE]{"a":1}[/NOTE_CREATE]\n[NOTE_CREATE]{"b":2}[/NOTE_CREATE]'],
  ['[NOTE_CREATE]{"a":1}\n[/NOTE_CREATE]', '[NOTE_CREATE]{"a":1}\n[/NOTE_CREATE]'],
  ['[NOTE_CREATE]{"a":1} ok [/NOTE_CREATE]', '[NOTE_CREATE]{"a":1} ok [/NOTE_CREATE]'],
  ['[NOTE_CREATE]{"title":"x","body":"abc', '[NOTE_CREATE]{"title":"x","body":"abc'],
  ['[FILE] see the attachment', '[FILE] see the attachment'],
  [`${B}[NOTE${B}_CREATE${B}]{"title":"x","remind${B}_at":"y"}`, '[NOTE_CREATE]{"title":"x","remind_at":"y"}[/NOTE_CREATE]'],
  ['see [1] and arr[0] and [Note] this', 'see [1] and arr[0] and [Note] this'],
];

describe('normalizeControlMarkers', () => {
  for (const [name, fn] of Object.entries(IMPLS)) {
    it(`${name}: turns escaped markers back into plain ones, and nothing else`, () => {
      for (const [input, want] of CASES) expect(fn(input), input).toBe(want);
    });
    it(`${name}: puts back a closer the model forgot, right after the JSON object`, () => {
      for (const [input, want] of UNCLOSED) expect(fn(input), input).toBe(want);
    });
  }

  it('the note the user asked for then parses the way the command route reads it', () => {
    const t = server(`I've created a new note with your to-do list.\n${TODO}`);
    const noteBlockRe = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/g;
    const m = noteBlockRe.exec(t);
    expect(m && m[1]).toBe('CREATE');
    const data = JSON.parse(m[2]);
    expect(data.title).toBe('Morning To-Do List');
    expect(data.body.split('\n')).toHaveLength(3);
  });

  it('the escaped reminder then parses', () => {
    const t = server(CASES[0][0]);
    expect(JSON.parse(t.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/)[1]).remind_at).toBe('2026-09-29T21:00:00Z');
  });

  it('the command route normalizes before it parses anything', () => {
    const ai = readFileSync(path.join(ROOT, 'server/routes/ai.js'), 'utf8');
    const at = ai.indexOf("fullResponse = require('../controlMarkers').normalizeControlMarkers(fullResponse);");
    expect(at).toBeGreaterThan(-1);
    for (const parse of [
      'const reminderMatch = fullResponse.match(/\\[REMINDER\\]',
      "const _actionJsonText = require('../actionJson').extractActionJson(fullResponse);",
      'if (/\\[TASK(?:_STOP|_UPDATE)?\\]/.test(fullResponse)) {',
    ]) {
      const p = ai.indexOf(parse);
      expect(p, parse).toBeGreaterThan(-1);
      expect(at).toBeLessThan(p);
    }
  });

  it('every display strip goes through it', () => {
    expect(readFileSync(path.join(ROOT, 'desktop/src/shared/control-blocks.js'), 'utf8')).toMatch(/let t = normalizeControlMarkers\(String\(text\)\);/);
    expect(readFileSync(path.join(ROOT, 'desktop/src/shared/control-blocks.js'), 'utf8')).toMatch(/t = closeUnclosedBlocks\(t\);/);
  });
});
