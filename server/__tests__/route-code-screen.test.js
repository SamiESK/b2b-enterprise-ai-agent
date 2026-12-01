import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * An email on screen is not code (2026-11-04).
 *
 * Auto routing sends a request to the code model (GPT-4o) when the screen
 * "looks like code" (aiServices.js _looksLikeCode). It scored keywords as
 * words, so ordinary email read as code: "From: Stackwell Security
 * <security@stackwell.io>" was an HTML tag, "let us know" a declaration, "the
 * export launch" an export statement. The user's "always sign off my emails
 * with Regards and my full name, and fix this one" went to GPT-4o, which fixed
 * the email and never saved the rule: 4 runs of 4 in the live scorecard. The
 * check now reads code by its shape.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const { __routing: R } = require_(path.join(ROOT, 'server/aiServices.js'));
const F = require_(path.join(ROOT, 'server/scorecard/fixtures.js'));
const C = require_(path.join(ROOT, 'server/scorecard/cases.js'));
const CASES = Array.isArray(C) ? C : (C.CASES || Object.values(C));

const PROSE = {
  team: "Hi team,\n\nPlease review the attached doc and let me know your thoughts by Friday; I'd like to finalize.\n\nThanks,\nSam",
  notes: 'Meeting notes:\n  - Discussed export plan\n  - Return policy update\n  - Class schedule for Q1\n  - Public launch in March',
  newsletter: 'From: The Weekly <news@weekly.co>\nTo: you <jordan@northwind.co>\n\nThis week: how to import your contacts, export reports and return items.\nUnsubscribe <https://weekly.co/u>\nLet us know what you think!',
  slack: "#general\nAva: let's sync at 3?\nBen: sure -> I'll bring the deck\nAva: if (and only if) the room is free: yes",
  select: 'Please select one from the list below and return it to me by Friday.',
};
const CODE = {
  js: "import React, { useState } from 'react';\n\nexport default function App() {\n  const [n, setN] = useState(0);\n  return <button onClick={() => setN(n + 1)}>{n}</button>;\n}",
  py: 'import os\nfrom pathlib import Path\n\ndef load(p):\n    with open(p) as f:\n        return f.read()\n\nclass Store:\n    pass',
  html: '<div class="card">\n  <h1>Title</h1>\n  <p>Hello <a href="/x">there</a></p>\n</div>',
  sql: "SELECT id, name\nFROM users\nWHERE created_at >= now() - interval '7 days'\nORDER BY name;",
  java: 'public class Main {\n  public static void main(String[] args) {\n    System.out.println("hi");\n  }\n}',
  ts: "interface User {\n  id: string;\n  name: string;\n}\nconst u: User = { id: '1', name: 'x' };",
  go: 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hi")\n}',
};

describe('what looks like code on screen', () => {
  it('no email, note, chat or page in the scorecard reads as code; the code editor does', () => {
    const asCode = Object.entries(F.SCREENS).filter(([, s]) => R._looksLikeCode(s.text)).map(([id]) => id);
    expect(asCode).toEqual(['vscodeError']);
  });

  it('prose with code words in it is prose: "let us know", "export plan", an address in <…>', () => {
    for (const [id, text] of Object.entries(PROSE)) expect(R._looksLikeCode(text), id).toBe(false);
  });

  it('code still is: JS, Python, HTML, SQL, Java, TypeScript, Go', () => {
    for (const [id, text] of Object.entries(CODE)) expect(R._looksLikeCode(text), id).toBe(true);
  });
});

describe('who answers an email on screen', () => {
  const route = (id) => {
    const c = CASES.find((x) => x.id === id);
    return R._routeAuto(c.say, (c.history || []).length, F.SCREENS[c.screen].text, false, { allowPremium: true, modelLookups: true });
  };

  it('the user\'s sign-off request, and a reply to an invite, go to Gemini Flash, not the code model', () => {
    expect(route('paste-fix-signoff')).toBe('gemini-flash');
    expect(route('paste-reply-on-screen')).toBe('gemini-flash');
  });

  it('code on screen, or a code editor in front, still goes to the code model', () => {
    expect(R._routeAuto('what is wrong here?', 0, CODE.js, false, { allowPremium: true })).toBe('gpt-4o');
    expect(R._routeAuto('explain this', 0, 'app.js — QuickMind — Visual Studio Code\nconst x = 1;', false, { allowPremium: true })).toBe('gpt-4o');
  });
});

describe('the scorecard can compare the fix with the model it took away', () => {
  const { VARIANTS } = require_(path.join(ROOT, 'server/scorecard/variants.js'));
  const { OPENROUTER } = require_(path.join(ROOT, 'server/config.js'));

  it('on-gpt-4o answers every request on GPT-4o, as email replies were', () => {
    expect(VARIANTS['on-gpt-4o'].model).toBe('gpt-4o');
    expect(OPENROUTER.models['gpt-4o']).toBeTruthy();
    const live = readFileSync(path.join(ROOT, 'server/scorecard/live.js'), 'utf8');
    expect(live).toMatch(/if \(v\.model && preferredModel === 'auto'\) floor = v\.model;/);
  });

  it('rule-and-now says to do both, and its examples are not the scorecard\'s requests', () => {
    const v = VARIANTS['rule-and-now'];
    expect(v.plainPrompt).toMatch(/A request can set a standing rule AND ask for something now/);
    expect(v.prompt).toMatch(/A request can set a standing rule AND ask for something now/);
    const said = CASES.map((c) => c.say.toLowerCase());
    for (const ex of ['from now on keep my emails under five lines, and shorten this one', 'always call me sam, and redo that reply']) {
      expect(said.some((s) => s.includes(ex) || ex.includes(s)), ex).toBe(false);
    }
  });

  it('reply-here drafts a reply to the open email there, in DRAFTS, on both passes; production is unchanged', () => {
    const v = VARIANTS['reply-here'];
    const P = require_(path.join(ROOT, 'server/actionEngine.js')).__prompt;
    const line = /- A reply to the email, chat or thread open on screen is a draft for them to send from there/;
    expect(v.plainPrompt).toMatch(line);
    expect(v.prompt).toMatch(line);
    expect(v.plainPrompt.indexOf('open on screen is a draft')).toBeGreaterThan(v.plainPrompt.indexOf('DRAFTS —'));
    expect(v.plainPrompt.indexOf('open on screen is a draft')).toBeLessThan(v.plainPrompt.indexOf('HOW YOU WRITE'));
    expect(P.COMBINED_SYSTEM_PROMPT).not.toMatch(line);
    const said = CASES.map((c) => c.say.toLowerCase());
    for (const ex of ['let her know we accept', 'say no thanks']) {
      expect(said.some((s) => s.includes(ex) || ex.includes(s)), ex).toBe(false);
    }
  });
});
