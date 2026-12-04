import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const AE = require('../actionEngine');
const EA = require('../emptyAnswer');

const realFetch = globalThis.fetch;
const realKey = process.env.OPENROUTER_API_KEY;
const drain = async (gen) => { const out = []; for await (const x of gen) out.push(x); return out; };

function capture(text) {
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const sse = [{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
      .map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
    return { ok: true, status: 200, body: new Response(sse).body };
  };
  return bodies;
}
const systemOf = (body) => body.messages.find((m) => m.role === 'system').content;
const systemText = (body) => {
  const c = systemOf(body);
  return typeof c === 'string' ? c : c.map((p) => p.text || '').join('');
};

describe('with web search on for the turn', () => {
  afterEach(() => { globalThis.fetch = realFetch; if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey; });

  it('the instruction works for results already in the conversation and for a search tool the model calls itself', () => {
    expect(AE.WEB_SEARCH_INSTRUCTION).toMatch(/web search results already placed in this conversation, or a web search tool you can call yourself/);
    expect(AE.WEB_SEARCH_INSTRUCTION).toMatch(/call the web search tool now, before you answer/);
    expect(AE.WEB_SEARCH_INSTRUCTION).not.toMatch(/have been injected/);
  });

  it('every live figure carries the date it is from, and a figure older than a day is called old', () => {
    const w = AE.WEB_SEARCH_INSTRUCTION;
    expect(w).toMatch(/every live figure you give \(a price, rate, index level, score, count or reading\) carries the date it is from, and the time when the result shows one, taken from the result itself/);
    expect(w).toMatch(/Never call a figure current, latest or today's without that date/);
    expect(w).toMatch(/When the newest figure you found is more than a day older than today's date, say so plainly next to it/);
    expect(w).not.toMatch(/state the current value\/figure directly/);
  });

  it('the header rule says SEARCH:none and never stop after the header line', () => {
    const w = AE.webInstruction({ web: true });
    expect(w.startsWith(AE.WEB_SEARCH_INSTRUCTION)).toBe(true);
    expect(w).toMatch(/the SEARCH field rules above are replaced: write SEARCH:none on the header line/);
    expect(w).toMatch(/Never stop after the header line: no later turn will bring search results/);
    expect(w).not.toContain(EA.WEB_RETRY_NOTE);
    expect(AE.webInstruction({ web: true, webRetry: true }).endsWith(EA.WEB_RETRY_NOTE)).toBe(true);
    expect(AE.webInstruction({ web: false, webRetry: true })).toBe('');
    expect(AE.webInstruction({})).toBe('');
  });

  it('a new question sends the web rules at the end of the system prompt, and none without web', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const bodies = capture('INTENT:general PASTE:false SEARCH:none IMAGES:none\nHere is the news.');
    const evs = await drain(AE.processCommandStream('', 'Can you search the web for the latest AI news?', 'professional', '', { preferredModel: 'claude-sonnet', web: true }));
    expect(evs.filter((e) => e.type === 'chunk').map((e) => e.content).join('')).toBe('Here is the news.');
    expect(systemText(bodies[0]).endsWith(AE.webInstruction({ web: true }))).toBe(true);

    const plain = capture('INTENT:general PASTE:false SEARCH:none IMAGES:none\nHi.');
    await drain(AE.processCommandStream('', 'hello', 'professional', '', { preferredModel: 'claude-sonnet' }));
    expect(systemText(plain[0])).not.toContain(AE.WEB_SEARCH_INSTRUCTION.trim());
  });

  it('a follow-up in a chat sends them too, with the search-now note on the retry', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const bodies = capture('INTENT:general PASTE:false SEARCH:none IMAGES:none\nHere is the news.');
    const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello.' }];
    await drain(AE.processConversationStream('', history, 'and the latest AI news?', '', { preferredModel: 'claude-sonnet', web: true, webRetry: true }));
    expect(systemText(bodies[0]).endsWith(AE.webInstruction({ web: true, webRetry: true }))).toBe(true);
  });
});
