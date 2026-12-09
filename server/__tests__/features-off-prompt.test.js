import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../companyFeatures');
const AE = require('../actionEngine');

const all = (on) => Object.fromEntries(F.KEYS.map((k) => [k, { on, since: null }]));

describe('the prompt knows what the organization turned off', () => {
  it('voice off: said plainly as the organization\'s choice, never offered, not even in passing', () => {
    const note = F.offNote({ ...all(true), voice: { on: false, since: null } }, { assistant: true });
    expect(note).toMatch(/^\n\nTURNED OFF BY THE ORGANIZATION: Voice \(dictation, spoken commands, read aloud and AI Voice\)\. /);
    expect(note).toContain('say plainly that it is turned off by their organization and that an admin can ask for it to be turned on');
    expect(note).toContain('Never suggest using any of these, never offer to start one, and never mention them in passing');
    expect(note).toContain('do not say it helps when they dictate');
  });

  it('only switches the organization can change are called turned off by it, or said to be turned on by an admin', () => {
    for (const assistant of [true, false]) {
      const note = F.offNote(all(false), { assistant });
      const offLine = note.slice(note.indexOf('TURNED OFF BY THE ORGANIZATION:'), note.indexOf('NOT IN THIS APP:'));
      expect(offLine).toBe('TURNED OFF BY THE ORGANIZATION: Voice (dictation, spoken commands, read aloud and AI Voice); the daily brief; data analysis (calculations and charts run on attached data). When the user asks for one of these, or how to use or turn it on, say plainly that it is turned off by their organization and that an admin can ask for it to be turned on. ');
      expect(offLine).not.toMatch(/meeting|QuickDot|assistant actions/);
    }
  });

  it('data analysis off never stops a chart or calculation request from looking up the figures in the user\'s data', () => {
    const note = F.offNote({ ...all(true), dataAnalysis: { on: false, since: null } }, { assistant: true });
    const tail = note.slice(note.indexOf('never mention them in passing'));
    expect(tail).toContain('Data analysis being off never stops reading the user\'s data');
    expect(tail).toContain('look the figures up first, exactly as for the same question without the chart');
    expect(tail).toContain('give the figures the source returned as a table, or in a chart inside a PowerPoint or Excel file when they ask for a file');
    expect(tail).toContain('Add up or group figures only when it is a few numbers you can do exactly; otherwise give the figures and say the calculation needs data analysis');
    expect(tail).toContain('Never invent or estimate a figure');
    expect(tail).toContain('Never answer that there is no data without looking');
    expect(F.offNote(all(true), { assistant: true })).not.toContain('Data analysis being off');
    expect(F.offNote({ ...all(true), voice: { on: false, since: null } }, { assistant: true })).not.toContain('Data analysis being off');
  });

  it('the line that charts in the chat are off is said only when a chart was asked for', () => {
    const note = F.offNote({ ...all(true), dataAnalysis: { on: false, since: null } }, { assistant: true });
    const lines = note.split(/(?<=\.) /).filter((l) => /charts in the chat are turned off/.test(l));
    expect(lines).toEqual(['When they asked for a chart, say in one short line that charts in the chat are turned off by their organization.']);
    expect(note.match(/charts in the chat are turned off/g)).toHaveLength(1);
  });

  it('meetings and QuickDot, left out of company apps, are never said to be something an admin can turn on', () => {
    const note = F.offNote(all(true), { assistant: true });
    expect(note).not.toContain('TURNED OFF BY THE ORGANIZATION');
    expect(note).not.toContain('admin');
    expect(note).toContain('NOT IN THIS APP: meeting recording and meeting notes; QuickDot. This app does not include them and nobody can turn them on: when the user asks for one, say plainly that this app does not have it.');
    expect(F.offNote(null)).toContain('NOT IN THIS APP: meeting recording and meeting notes; QuickDot; assistant actions (doing things in the user\'s other apps on their computer).');
    expect(F.offNote(null)).not.toContain('admin');
  });

  it('only a company\'s requests carry it, in the live prompt', () => {
    const note = F.offNote(all(false));
    expect(AE.featuresNote({ companyName: 'Acme', featuresNote: note })).toBe(note);
    expect(AE.featuresNote({ featuresNote: note })).toBe('');
    expect(AE.featuresNote({ companyName: 'Acme' })).toBe('');
    expect(AE.__prompt.livePrompt({ companyName: 'Acme', featuresNote: note }).endsWith(note)).toBe(true);
    expect(AE.__prompt.livePrompt({})).toBe(AE.__prompt.COMBINED_SYSTEM_PROMPT);
  });

  it('the answer route reads the company\'s switches for it', () => {
    const ai = readFileSync(require.resolve('../routes/ai.js'), 'utf8');
    expect(ai).toContain("featuresNote: req.company ? offNote(await companyFeatures.current(req.company.id).catch(() => null), { assistant: _assistantOn }) : '',");
  });
});

describe('a company request sends the note in its system prompt', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  afterEach(() => { globalThis.fetch = realFetch; if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey; });

  it('with the company\'s own name for the dot', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const sse = [{ choices: [{ delta: { content: 'INTENT:general PASTE:false SEARCH:none IMAGES:none\nVoice is turned off by your organization.' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
        .map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
      return { ok: true, status: 200, body: new Response(sse).body };
    };
    const note = F.offNote({ ...all(true), voice: { on: false, since: null } });
    for await (const _ of AE.processCommandStream('', 'Turn on voice for me', 'professional', '', { preferredModel: 'claude-sonnet', companyName: 'Acme', featuresNote: note })) { void _; }
    const sys = bodies[0].messages.find((m) => m.role === 'system').content;
    const text = typeof sys === 'string' ? sys : sys.map((p) => p.text || '').join('');
    expect(text).toContain('TURNED OFF BY THE ORGANIZATION: Voice (dictation, spoken commands, read aloud and AI Voice). ');
    expect(text).toContain('NOT IN THIS APP: meeting recording and meeting notes; MagicDot; assistant actions');
  });
});
