import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// An answer at its length limit, 2026-11-09: "say when one was cut, with a way
// to continue it". An answer is at most 8,192 tokens; one that got there
// stopped mid-sentence with no error and no notice (nothing read the
// provider's "stopped for length").
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');
const AC = require('../answerContinue');

describe('what goes back to the model: the whole answer, which it goes on from', () => {
  // Every earlier message goes back whole since 2026-11-09 (history-whole.test.js);
  // the answer being continued needs no start-and-end of its own any more, and
  // past what the model reads historyFit keeps its END.
  it('the answer being continued goes whole, as every message does', () => {
    const { sanitizeHistory } = require('../conversationHistory');
    const long = `START${'a'.repeat(40_000)}THE END`;
    const out = sanitizeHistory([{ role: 'user', content: 'write it all' }, { role: 'assistant', content: long }]);
    expect(out[1].content).toBe(long);
    const src = read('routes/ai.js');
    expect(src).toContain('let conversationHistory = sanitizeHistory(rawHistory);');
    expect(src).not.toMatch(/forModel/);
    expect(AC.forModel).toBeUndefined();
  });

  it('past the model\'s window, its END is what stays', () => {
    const H = require('../historyFit');
    const huge = `START${'a'.repeat(600_000)}THE END`;
    const fit = H.fitHistory('sys', [{ role: 'user', content: 'go' }, { role: 'assistant', content: huge }, { role: 'user', content: 'Your last answer was cut off' }], 'openai/gpt-4o');
    const kept = fit.messages.find((m) => m.role === 'assistant').content;
    expect(kept.endsWith('THE END')).toBe(true);
  });
});

describe('where an answer stopped', () => {
  it('in text, a list, code or a draft: it can go on', () => {
    expect(AC.cutWhere('Here is the long story. Once upon a ti')).toBe('text');
    expect(AC.cutWhere('```js\nconst a = 1;\nfunction f(')).toBe('text');
    expect(AC.cutWhere('Sure.\n[DRAFT]\nHi Dana,\n\nThe numbers for Q3 are')).toBe('text');
    expect(AC.cutWhere('Saved.\n[NOTE_CREATE]{"title":"a","body":"b"}[/NOTE_CREATE]\nAnd the rest of the ess')).toBe('text');
  });
  it('in a file block: finished in rounds already (fileInPieces), not marked', () => {
    expect(AC.cutWhere('Here it is.\n[FILE]{"type":"pdf","sections":[{"heading":"A","body":"tex')).toBe('file');
  });
  it('in an action block or line: going on would write it out without doing it', () => {
    expect(AC.cutWhere('Saved.\n[NOTE_CREATE]{"title":"a","body":"long bo')).toBe('block');
    expect(AC.cutWhere('Set.\n[REMINDER]{"title":"x","remind_at":"2026-')).toBe('block');
    expect(AC.cutWhere('Drafted.\nACTION_JSON:{"type":"send_email","to":"a@b.c","body":"Hi')).toBe('block');
    // A block whose JSON is whole but whose closer never came is complete.
    expect(AC.cutWhere('Saved.\n[NOTE_CREATE]{"title":"a","body":"b"}')).toBe('text');
  });
});

describe('the thread\'s last answer, and the request it answered', () => {
  it('found from either end of a thread; null when the thread does not end with an answer', () => {
    expect(AC.lastExchange([{ role: 'user', content: 'write a long story' }, { role: 'assistant', content: 'Once upon' }]))
      .toEqual({ answer: 'Once upon', request: 'write a long story' });
    expect(AC.lastExchange([{ role: 'user', content: [{ type: 'text', text: 'about this' }, { type: 'image_url', image_url: { url: 'x' } }] }, { role: 'assistant', content: 'It shows' }]))
      .toEqual({ answer: 'It shows', request: 'about this' });
    expect(AC.lastExchange([{ role: 'user', content: 'hi' }])).toBe(null);
    expect(AC.lastExchange([])).toBe(null);
    expect(AC.lastExchange(null)).toBe(null);
  });
});

describe('the two halves meet: the model\'s repeat of the last words is taken out', () => {
  const CUT = 'The rollout has three phases, and the second one is the most impor';

  it('a word cut in half: the rest of the word, then on', () => {
    expect(AC.joinAt(CUT, 'the second one is the most important, because it touches billing.')).toBe('tant, because it touches billing.');
  });
  it('a whole last word: the space after it comes with the rest', () => {
    expect(AC.joinAt('We met on Monday and agreed on the', 'agreed on the plan for March.')).toBe(' plan for March.');
  });
  it('the repeat broken across lines differently from the answer still matches', () => {
    expect(AC.joinAt('- item one\n- item two is long and', 'item two is long and\nwraps here.\n- item three')).toBe('\nwraps here.\n- item three');
  });
  it('an answer that ended in a space or line break: nothing doubled', () => {
    expect(AC.joinAt('First paragraph ends here.\n\n', 'First paragraph ends here. Second one starts.')).toBe('Second one starts.');
  });
  it('no repeat at all: a space between words, a line break before a list item, nothing before punctuation', () => {
    expect(AC.joinAt('It was a long day', 'and then it rained.')).toBe(' and then it rained.');
    expect(AC.joinAt('Things to bring:\n- tent', '- stove\n- water')).toBe('\n- stove\n- water');
    expect(AC.joinAt('It was a long day', ', and then it rained.')).toBe(', and then it rained.');
  });
  it('a repeat too far in is not taken for one', () => {
    expect(AC.joinAt('ends with these exact words here', `${'x '.repeat(200)}ends with these exact words here and more`))
      .toBe(` ${'x '.repeat(200)}ends with these exact words here and more`);
  });

  it('streamed: held until the repeat can be found, then everything else straight through', () => {
    const j = AC.createJoiner(CUT, { holdChars: 40 });
    expect(j.push('the second one is ')).toBe('');
    expect(j.push('the most important, because')).toBe('tant, because');
    expect(j.push(' it touches billing.')).toBe(' it touches billing.');
    expect(j.end()).toBe('');
  });
  it('a continuation shorter than the hold is joined at the end', () => {
    const j = AC.createJoiner(CUT);
    expect(j.push('most important.')).toBe('');
    expect(j.end()).toBe('tant.');
  });
});

describe('the instruction is the server\'s, and no word list in the route reads it as anything else', () => {
  const I = AC.CONTINUE_INSTRUCTION;
  const { AI_JS } = require('../scorecard/todayRouting');

  it('every list the route runs on a request\'s words finds nothing in it', () => {
    for (const [name, re] of Object.entries(AI_JS)) {
      if (name === 'FILE_VERB_RE') continue;   // a verb alone forces nothing: FILE_NOUN_RE must match too
      expect(re.test(I), name).toBe(false);
    }
    expect(require('../ownDataIntent').asksAboutOwnData(I)).toBe(false);
    expect(require('../noteIntent').writesNote(I, [])).toBe(false);
    expect(require('../noteIntent').needsForcedNote(I, '', { isQuestion: false, history: [] })).toBe(false);
    expect(require('../scheduledTaskRules').looksLikeStandingTask(I)).toBe(false);
    expect(require('../screenEditIntent').editsWhatsOnScreen(I)).toBe(false);
    expect(require('../productGuide').isAboutQuickMind(I)).toBe(false);
    // The reply router (Auto's reply-drafting pick) never sees it: routing uses the original request.
    expect(/\brepl(?:y|ies)\b|\brespon/i.test(I)).toBe(false);
  });

  it('the client\'s words are never the request when continuing', () => {
    const src = read('routes/ai.js');
    expect(src).toContain("const _continuing = req.body?.continueAnswer === true;");
    expect(src).toContain("const command = _continuing ? require('../answerContinue').CONTINUE_INSTRUCTION : _askedCommand;");
  });
});

describe('"ran out of room" on the answer stream, only for a caller that asks', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  afterEach(() => { globalThis.fetch = realFetch; if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey; });

  // An OpenRouter SSE body: two deltas, then the finish reason, usage and [DONE].
  const sse = (finish) => {
    const lines = [
      { choices: [{ delta: { content: 'Once upon ' } }] },
      { choices: [{ delta: { content: 'a ti' } }] },
      { choices: [{ delta: {}, finish_reason: finish.finish_reason, native_finish_reason: finish.native_finish_reason }], usage: { prompt_tokens: 3, completion_tokens: 8192 } },
    ].map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
    return async () => ({ ok: true, status: 200, body: new Response(lines).body });
  };
  const drain = async (gen) => { const out = []; for await (const x of gen) out.push(x); return out; };

  it('at its limit, a caller that asks hears { __cut: true } after the text', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const OR = require('../openrouterClient');
    globalThis.fetch = sse({ finish_reason: 'length', native_finish_reason: 'max_tokens' });
    const got = await drain(OR.openrouterStream('sys', 'tell me a long story', 'anthropic/claude-sonnet-4-6', { reportCut: true }));
    expect(got.filter((x) => typeof x === 'string').join('')).toBe('Once upon a ti');
    expect(got.some((x) => x && x.__cut)).toBe(true);
    expect(got.findIndex((x) => x && x.__cut)).toBeGreaterThan(got.lastIndexOf('a ti'));
  });

  it('a caller that does not ask never sees it (they take an object for text)', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const OR = require('../openrouterClient');
    globalThis.fetch = sse({ finish_reason: 'length' });
    const got = await drain(OR.openrouterStream('sys', 'x', 'anthropic/claude-sonnet-4-6', {}));
    expect(got.some((x) => x && x.__cut)).toBe(false);
  });

  it('an answer that ended on its own is not cut', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const OR = require('../openrouterClient');
    globalThis.fetch = sse({ finish_reason: 'stop', native_finish_reason: 'end_turn' });
    const got = await drain(OR.openrouterStream('sys', 'x', 'anthropic/claude-sonnet-4-6', { reportCut: true }));
    expect(got.some((x) => x && x.__cut)).toBe(false);
  });

  it('the command stream turns it into a cut event, and only the route\'s routing asks', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    globalThis.fetch = async () => {
      const body = [
        { choices: [{ delta: { content: 'INTENT: general | PASTE: false\nOnce upon a ti' } }] },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
      ].map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
      return { ok: true, status: 200, body: new Response(body).body };
    };
    const { processCommandStream } = require('../actionEngine');
    const evs = await drain(processCommandStream('', 'tell me a long story', 'professional', '', { preferredModel: 'claude-sonnet', reportCut: true }));
    const types = evs.map((e) => e.type);
    expect(types).toContain('cut');
    expect(types.indexOf('cut')).toBeLessThan(types.indexOf('done'));
    expect(evs.filter((e) => e.type === 'chunk').map((e) => e.content).join('')).toBe('Once upon a ti');
  });

  it('the providers of a person\'s own key say it the same way', () => {
    expect(read('llmProviders/anthropic.js')).toContain("if (reportCut && final.stop_reason === 'max_tokens') yield { __cut: true };");
    expect(read('llmProviders/openai.js')).toContain("if (reportCut && finish === 'length') yield { __cut: true };");
    expect(read('llmProviders/openai.js')).toContain("ev.response.incomplete_details.reason === 'max_output_tokens') onFinish('length');");
    expect(read('llmGateway.js')).toContain('reportCut: !!opts.reportCut');
    expect(read('aiServices.js')).toContain('{ web: !!routingOpts.web, reportCut: !!routingOpts.reportCut }');
  });
});

describe('the command route', () => {
  const src = read('routes/ai.js');
  const route = src.slice(src.indexOf("router.post('/command'"), src.indexOf("router.post('/quickdot'"));

  it('asks to hear a cut, and says it on the answer\'s done, with whether going on can finish it', () => {
    expect(route).toContain('reportCut: true,');
    expect(route).toContain("if (event.type === 'cut') { _answerCut = true; continue; }");
    expect(route).toContain("if (_where !== 'file') { event.cut = true; event.continuable = _where === 'text'; }");
  });

  it('a continuation: the answer from the client\'s thread or the saved one, nothing continued that cannot be', () => {
    expect(route).toContain('let _ex = AC.lastExchange(rawHistory);');
    // The chat's LATEST messages (a long chat's first 200 are its oldest; conversation-latest-db.test.js).
    expect(route).toContain('const _thread = (await getConversationMessages(activeConvId, 200, { latest: true }))');
    expect(route).toContain("if (!_ex || AC.cutWhere(_ex.answer) !== 'text') {");
    expect(route).toContain('_joiner = AC.createJoiner(_ex.answer);');
  });

  it('routed as the request it continues; nothing below acts on the instruction\'s words', () => {
    expect(route).toContain('command: _continueFrom ? (_continueFrom.request || command) : command,');
    for (const guard of [
      'const _editDocMode = !!(!_continuing && ',
      'const _assistantOffer = (_assistantOn && !_continuing)',
      'if (!_continuing && !_leanContext && !EXPLICIT_SEARCH_RE.test(command)',
      'const useOpenRouterWeb = !_continuing && (_wantsWeb || _explicitSearch);',
      'const _offer = _modelLookups && !_lookupDone && !webOn && !_continuing;',
      "if (!_continuing && !_webActive && !_searchRetried && event.query) {",
      'if (_continuing) return;   // its request is the server\'s instruction, never a note',
      'if (!_fileSpec && !_screenEdit && !_continuing) {',
      "if (event.type === 'done' && !_assistantChecked && !_continuing) {",
      '(_leanContext || isEmailSearchIntent || !_plan.memory || _continuing)',
    ]) expect(route, guard).toContain(guard);
  });

  it('the repeat is taken out before the text is sent; what was held goes before done', () => {
    expect(route).toContain('event.content = _joiner.push(sanitizeOutput(event.content));');
    expect(route).toContain('const _rest = sanitizeOutput(_joiner.end());');
  });

  it('the rest joins the saved answer, and is not saved as an exchange of its own', () => {
    expect(route).toContain("await require('../conversationSync').appendToLastAnswer(activeConvId, userId, _restSaved, { expectTail: _continueTail });");
    expect(route).toContain('if (command && fullResponse && userId && !skipSave && !_continuing) {');
  });
});
