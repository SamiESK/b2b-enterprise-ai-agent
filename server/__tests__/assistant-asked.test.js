import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 2026-10-11, the strip: "open textedit and type in the word "test"" was
 * answered "I've opened TextEdit and typed "test" for you." Nothing opened.
 * Auto had sent the short command to Flash-Lite (shown as "Gemini Flash"),
 * which ignored the Assistant block, wrote no ACTION_JSON and claimed the work.
 *
 * Now: a command that reads like an offered Assistant action goes to a model
 * that keeps to the action format, with a reminder next to it; a reply that
 * still has no action gets one retry before its done; and a reply that claims
 * work nothing did says so in the same reply.
 */
const require_ = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');
const A = require_(path.join(SERVER, 'assistantCapabilities.js'));
const { getPlan } = require_(path.join(SERVER, 'config.js'));
const { extractActionJson } = require_(path.join(SERVER, 'actionJson.js'));
const { namesFile } = require_(path.join(SERVER, 'screenEditIntent.js'));

const ALL = ['messages_send', 'app_type', 'document_edit', 'computer_task'];
const NO_EDIT = ['messages_send', 'app_type', 'computer_task'];
const MAC = { platform: 'darwin', actions: ALL };
const TEXTEDIT = 'open textedit and type in the word "test"';
const CLAIM = 'I\'ve opened TextEdit and typed "test" for you.';
const LINE = 'ACTION_JSON:{"type":"app_type","provider":"assistant","app":"TextEdit","new_document":true,"text":"test"}';

describe('askedFor: does the command ask for an Assistant action?', () => {
  it('reads the requests people make', () => {
    const cases = [
      [TEXTEDIT, 'app_type'],
      ['open TextEdit and write a haiku about rain', 'app_type'],
      ['type hello world in textedit', 'app_type'],
      ['write my grocery list in a new note', 'app_type'],
      ['open notes and write a grocery list', 'app_type'],
      ['type this where my cursor is: thanks!', 'app_type'],
      ['send a message to lovti ayoosha and tell her i say i love u', 'messages_send'],
      ["text Sam I'm running late", 'messages_send'],
      ["can you text my mom that I'll be home at 6", 'messages_send'],
      ['send Sam a text saying I am outside', 'messages_send'],
      ['iMessage dana the link', 'messages_send'],
      ['text Sam that I will see him tomorrow', 'messages_send'],
      ['click the submit button', 'computer_task'],
      ['tick all the checkboxes in the features list', 'computer_task'],
      ['fill in this form with my details', 'computer_task'],
      ['open safari and go to youtube.com', 'computer_task'],
      ['send Sam a message on Slack saying the build is green', 'computer_task'],
    ];
    for (const [c, want] of cases) expect(A.askedFor(c, NO_EDIT), c).toBe(want);
  });

  it('an edit of the document on screen, when that is offered', () => {
    expect(A.askedFor('In this document, I want you to mark everything done.', ALL)).toBe('document_edit');
    expect(A.askedFor('In this document, I want you to mark everything done.', NO_EDIT)).toBe('computer_task');
  });

  it('a go-ahead for it ("okay add it"), when the whole document came with the request (2026-10-12)', () => {
    // It was read as no request at all: the section was pasted at the cursor instead.
    for (const c of ['okay add it', 'yes, put it in', 'go ahead and insert the new section', 'apply the changes']) {
      expect(A.askedFor(c, ALL), c).toBe('document_edit');
      expect(A.askedFor(c, NO_EDIT), c).toBe(null);   // no whole document, no edit
    }
    expect(A.askedFor('make it shorter', ALL)).toBe(null);
  });

  it('leaves questions, drafts, reminders and everything else alone', () => {
    for (const c of ['what type of dog is this', 'write me a poem about the ocean', 'how do I text someone on iPhone?',
      'what does this text say?', 'summarize this text', "draft a text to Sam saying I'm late", 'reply to this email',
      'write a reply to this', 'open the link', 'make a note to call mom tomorrow', 'remind me to text Sam at 5',
      'tell me how to text sam', "text me when it's done", 'send an email to bob@acme.com saying hi', 'add milk to my notes',
      'should I text him?', 'what happens if I press ctrl+c', 'fill me in on the meeting', 'type out a reply for me']) {
      expect(A.askedFor(c, ALL), c).toBeNull();
    }
  });

  it('only among the actions offered: nothing offered, nothing asked', () => {
    expect(A.askedFor(TEXTEDIT, [])).toBeNull();
    expect(A.askedFor(TEXTEDIT, undefined)).toBeNull();
    expect(A.askedFor(TEXTEDIT, ['messages_send'])).toBeNull();
    expect(A.askedFor(TEXTEDIT, ['shell_run'])).toBeNull();
  });
});

describe('claimsDone: does the reply say the work was done?', () => {
  it('catches the claims', () => {
    for (const t of [CLAIM, 'I have sent the message to Lovti.', 'Your message has been sent!', 'Done! TextEdit is open.',
      'I just typed it in.', 'All done.', "I've gone ahead and marked them all done.", "I've updated the document to mark everything done.",
      'I\'ve written "test" in a new TextEdit document.', 'Sent!']) {
      expect(A.claimsDone(t), t).toBe(true);
    }
  });

  it('not what is about to happen, a question, a refusal, or text written for the user', () => {
    for (const t of [`Opening TextEdit and typing "test" now.\n${LINE}`, 'Texting Sam now.', "I can't do that in Slack yet.",
      'Which Sam do you mean?', 'QuickMind Assistant comes with Pro.', 'I will open TextEdit now.', 'Done is better than perfect.',
      "I've written a message you can send to Sam: Running late!", "I've updated the text below with your changes:"]) {
      expect(A.claimsDone(t), t).toBe(false);
    }
  });
});

describe('afterAnswer: the retry, then the correction', () => {
  const base = { command: TEXTEDIT, reply: CLAIM, offered: NO_EDIT, asked: 'app_type', pasted: false, plan: getPlan('pro'), request: MAC };
  const says = (text) => { const f = async () => { f.calls++; return text; }; f.calls = 0; return f; };

  it('the TextEdit report: the retry brings the action back', async () => {
    const r = await A.afterAnswer({ ...base, complete: says(LINE) });
    expect(r.action).toEqual({ type: 'app_type', provider: 'assistant', app: 'TextEdit', new_document: 'true', text: 'test' });
    expect(r.correction).toBeNull();
  });

  it('a retry that finds none, or fails, leaves a correction in its place', async () => {
    for (const complete of [says('NONE'), async () => { throw new Error('down'); }]) {
      const r = await A.afterAnswer({ ...base, complete });
      expect(r.action).toBeNull();
      expect(r.correction).toBe("Correction: I didn't actually do that on your Mac. Please ask again.");
    }
  });

  it('a reply with its own action, or another provider\'s, is left alone, with no retry', async () => {
    for (const reply of [`Opening TextEdit now.\n${LINE}`, 'Sending.\nACTION_JSON:{"type":"send_email","provider":"google","to":"a@b.co"}']) {
      const complete = says(LINE);
      expect(await A.afterAnswer({ ...base, reply, complete })).toEqual({ action: null, correction: null, why: null, log: null });
      expect(complete.calls).toBe(0);
    }
  });

  it('a document change in the reply is checked against the document, and goes through as it is', async () => {
    const doc = 'Done when\n☐ Clicking Preview plays a preview.';
    const reply = 'Ticking it now.\nACTION_JSON:{"type":"document_edit","provider":"assistant","summary":"s","edits":[{"find":"☐ Clicking Preview plays a preview.","replace":"☑ Clicking Preview plays a preview."}]}';
    const complete = says(LINE);
    const r = await A.afterAnswer({ ...base, command: 'in this document mark it done', reply, offered: ALL, asked: 'document_edit', screenText: doc, complete });
    expect(complete.calls).toBe(0);   // usable as it is: no retry
    expect(r).toEqual({ action: null, correction: null, why: null, log: null });
  });

  it('a command that is no Assistant request costs nothing', async () => {
    const complete = says(LINE);
    const r = await A.afterAnswer({ ...base, command: 'what is the capital of France', reply: 'Paris.', asked: null, complete });
    expect(r).toEqual({ action: null, correction: null, why: null, log: null });
    expect(complete.calls).toBe(0);
  });

  it('the retry never brings back a document_edit, which needs the whole document', async () => {
    const r = await A.afterAnswer({ ...base, offered: ALL, complete: says('ACTION_JSON:{"type":"document_edit","provider":"assistant","summary":"x","text":"y"}') });
    expect(r.action).toBeNull();
    expect(A.retryPrompt(ALL, TEXTEDIT, CLAIM).system).not.toMatch(/"type":"document_edit"/);
    expect(A.retryPrompt(['document_edit'], TEXTEDIT, CLAIM)).toBeNull();
  });

  it('its action is screened like any other: a recipient the user never named is flagged', async () => {
    const c = 'text Sam I am running late';
    const r = await A.afterAnswer({ ...base, command: c, asked: 'messages_send', reply: "I've texted Sam.", complete: says('ACTION_JSON:{"type":"messages_send","provider":"assistant","to":"+15550100","body":"Running late"}') });
    expect(r.action.warning).toMatch(/not named in your request/);
  });

  it('a fenced line with a raw line break in its text still counts', async () => {
    const r = await A.afterAnswer({ ...base, complete: says('```json\nACTION_JSON:{"type":"app_type","provider":"assistant","app":"TextEdit","text":"one\ntwo"}\n```') });
    expect(r.action).toEqual({ type: 'app_type', provider: 'assistant', app: 'TextEdit', text: 'one\ntwo' });
  });

  it('the correction says why when that is known: not on the plan, or not on here', async () => {
    const plan = await A.afterAnswer({ ...base, offered: [], asked: null, plan: getPlan('free'), complete: says(LINE) });
    expect(plan.correction).toMatch(/comes with Pro/);
    const off = await A.afterAnswer({ ...base, offered: [], asked: null, request: undefined, complete: says(LINE) });
    expect(off.correction).toMatch(/Settings › Assistant/);
  });

  it('no correction for a reply that is pasted, or that made something', async () => {
    expect((await A.afterAnswer({ ...base, pasted: true, complete: says('NONE') })).correction).toBeNull();
    expect((await A.afterAnswer({ ...base, reply: `${CLAIM}\n[NOTE_CREATE]{}[/NOTE_CREATE]`, complete: says('NONE') })).correction).toBeNull();
  });
});

describe('the reminder and the retry prompt', () => {
  it('the reminder asks for the present tense, PASTE:false and the line', () => {
    expect(A.nudgeBlock(null)).toBe('');
    expect(A.nudgeBlock('shell_run')).toBe('');
    const n = A.nudgeBlock('app_type');
    expect(n).toMatch(/present tense/);
    expect(n).toMatch(/PASTE:false/);
    expect(n).toMatch(/ACTION_JSON line last/);
    expect(n).toMatch(/never write that anything is opened, typed, sent, clicked, changed or done/);
  });

  it('the retry answers with the line or NONE, from the user\'s own words', () => {
    const p = A.retryPrompt(NO_EDIT, TEXTEDIT, `${CLAIM}\n[FILE]{"type":"pdf"}[/FILE]`);
    expect(p.system).toMatch(/ONLY one line/);
    expect(p.system).toMatch(/or the word NONE/);
    expect(p.system).toMatch(/come from the user's request, never from anywhere else/);
    expect(p.user).toContain(TEXTEDIT);
    expect(p.user).toContain('it did not do anything');
    expect(p.user).not.toContain('[FILE]');
  });
});

describe('ACTION_JSON in a code fence', () => {
  it('is read, and prose between the marker and the object still is not', () => {
    expect(extractActionJson('Typing.\nACTION_JSON: ```json\n{"type":"app_type","text":"test"}\n```')).toBe('{"type":"app_type","text":"test"}');
    expect(extractActionJson('Typing.\n**ACTION_JSON:** {"type":"app_type"}')).toBe('{"type":"app_type"}');
    expect(extractActionJson('ACTION_JSON: see below {"type":"x"}')).toBeNull();
  });
});

describe('Auto routes an Assistant request to a model that keeps the format', () => {
  const { _routeAuto, _selectModel } = require_(path.join(SERVER, 'aiServices.js')).__routing;
  const saved = process.env.OPENROUTER_ASSISTANT_MODEL_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.OPENROUTER_ASSISTANT_MODEL_KEY; else process.env.OPENROUTER_ASSISTANT_MODEL_KEY = saved; });

  it('Claude Haiku, a base model, ahead of every other rule', () => {
    expect(_routeAuto(TEXTEDIT, 0, '', false, {})).toBe('gemini-flash-lite');   // the miss
    expect(_routeAuto(TEXTEDIT, 0, '', false, { assistantAsked: true })).toBe('claude-haiku');
    expect(_routeAuto('text Sam and let him know I am late', 0, '', false, { assistantAsked: true })).toBe('claude-haiku');
    const { isPremiumModel, OPENROUTER } = require_(path.join(SERVER, 'config.js'));
    expect(isPremiumModel(OPENROUTER.models['claude-haiku'])).toBe(false);
  });

  it('an explicit pick still wins, and the env can name another tier', () => {
    expect(_selectModel({ preferredModel: 'claude-sonnet', command: TEXTEDIT, assistantAsked: true }).id).toMatch(/sonnet/);
    process.env.OPENROUTER_ASSISTANT_MODEL_KEY = 'gemini-flash';
    expect(_routeAuto(TEXTEDIT, 0, '', false, { assistantAsked: true })).toBe('gemini-flash');
    process.env.OPENROUTER_ASSISTANT_MODEL_KEY = 'no-such-model';
    expect(_routeAuto(TEXTEDIT, 0, '', false, { assistantAsked: true })).toBe('claude-haiku');
  });
});

describe('wiring in /command (source assertions: the route needs a live DB)', () => {
  const AI = read('routes/ai.js');

  it('reads the ask from the offer, tells the desktop, and routes on it', () => {
    expect(AI).toMatch(/const _assistantAsked = assistantCaps\.askedFor\(command, _assistantOffer\);/);
    expect(AI).toMatch(/if \(_assistantOn && assistantCaps\.readRequest\(assistantRequest\)\) \{[\s\S]{0,400}_sse\(\{ type: 'assistant_offer', offered: _assistantOffer, asked: _assistantAsked/);
    expect(AI).toMatch(/assistantAsked: !!_assistantAsked,/);
  });

  it('the reminder goes last, right before the command', () => {
    expect(AI).toMatch(/const fullContext = [^;]*_emailFactGuard \+ _assistantNudge;/);
  });

  it('the retry and the correction run before the answer\'s done goes out', () => {
    const loop = AI.slice(AI.indexOf('for await (const event of stream) {', AI.indexOf('let _assistantChecked = false;')));
    // (not for a continuation, whose request is the server's own: answer-continue.test.js)
    const hook = loop.indexOf("if (event.type === 'done' && !_assistantChecked && !_continuing) {");
    expect(hook).toBeGreaterThan(-1);
    expect(loop.indexOf('await _assistantBeforeDone();', hook)).toBeGreaterThan(hook);
    expect(loop.indexOf('res.write(`data: ${JSON.stringify(event)}\\n\\n`);', hook)).toBeGreaterThan(hook);
    const fn = AI.slice(AI.indexOf('const _assistantBeforeDone = async () => {'), AI.indexOf('let _restart = true;'));
    expect(fn).toMatch(/assistantCaps\.afterAnswer\(\{/);
    expect(fn).toMatch(/screenText: typeof _screenOnly === 'string' \? _screenOnly : '',/);
    expect(fn).toMatch(/backgroundCompletion\(sys, user, \{ label: 'assistant-action-retry', tier: 'quality', priority: 'high', userId \}\)/);
    expect(fn).toMatch(/type: 'action', action: r\.action/);
    expect(fn).toMatch(/_made\.action = r\.action;/);
    expect(fn).toMatch(/fullResponse \+= _fix;/);
  });

  it('an Assistant request is never pasted', () => {
    expect(AI).toMatch(/if \(event\.type === 'intent' && _assistantAsked && event\.paste\) \{\s*event\.paste = false;/);
    expect(AI.indexOf("if (event.type === 'intent' && _assistantAsked && event.paste)"))
      .toBeLessThan(AI.indexOf("if (event.type === 'intent') { _intentLabel = event.intent || ''; _pasteDecision = !!event.paste; }"));
  });

  it('makes no file for it unless the user named one', () => {
    expect(AI).toMatch(/\|\| \(!_editDocMode && !!_assistantAsked && !require\('\.\.\/screenEditIntent'\)\.namesFile\(command\)\);/);
    expect(namesFile('open Word and write my cover letter')).toBe(false);
    expect(namesFile('open Word and write my cover letter, then export a PDF')).toBe(true);
  });

  it('a raw line break in an Assistant action\'s text no longer loses it', () => {
    expect(AI).toMatch(/assistantCaps\.screenAction\(_rep, Object\.keys\(assistantCaps\.ACTIONS\), command\) === undefined\) throw e;/);
  });

  it('the model is told never to claim what it did not do', () => {
    const E = read('actionEngine.js');
    // Once: COMBINED_SYSTEM_PROMPT is the one system prompt (ADR 0033).
    expect((E.match(/NEVER CLAIM WHAT YOU DID NOT DO/g) || []).length).toBe(1);
  });
});
