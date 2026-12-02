import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';


const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const aiSrc = readFileSync(path.join(__dirname, '..', 'routes', 'ai.js'), 'utf8');
const contractSrc = readFileSync(path.join(__dirname, '..', 'replyContract.js'), 'utf8');
const { userContext } = require('../replyContract');

function userCtxText() {
  const start = contractSrc.indexOf('const _identityCtx');
  const end = contractSrc.indexOf('module.exports');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const region = contractSrc.slice(start, end);
  expect(region).toContain('REPLY CONTRACT');
  return region;
}

describe('the route sends it, first, on every command', () => {
  it('routes/ai.js builds userCtx from replyContract.js and puts it at the top of the context', () => {
    expect(aiSrc).toMatch(/const \{ userContext \} = require\('\.\.\/replyContract'\);/);
    expect(aiSrc).toMatch(/const userName = req\.user\.name \|\| null;\n\s*const userCtx = userContext\(userName\);/);
    expect(aiSrc).toMatch(/const fullContext = userCtx \+ timeCtx \+/);
    expect(aiSrc).not.toMatch(/REPLY CONTRACT — when drafting/);
  });

  it('a named user is signed as by name; an unnamed one is never given one', () => {
    const named = userContext('Jordan Ellis');
    expect(named.startsWith("The user's name is Jordan Ellis")).toBe(true);
    expect(named).toContain('(5) SIGNATURE: sign as the user (Jordan Ellis)');
    const unnamed = userContext(null);
    expect(unnamed.startsWith('Speak to the user only as "you"')).toBe(true);
    expect(unnamed).toContain("the user's own name is unknown, so never invent one");
    for (const ctx of [named, unnamed]) {
      expect(ctx).toContain('REPLY CONTRACT — when drafting a reply/email/message');
      expect(ctx.endsWith('\n\n')).toBe(true);
    }
  });
});

describe('userCtx REPLY CONTRACT (name extraction in drafted replies)', () => {
  it('ships an explicit ordered contract, not adjectives', () => {
    const ctx = userCtxText();
    expect(ctx).toContain('REPLY CONTRACT');
    const steps = ['(1) RECIPIENT', '(2) GREETING NAME', '(3) SPELLING', '(4)', '(5) SIGNATURE'];
    let last = -1;
    for (const s of steps) {
      const at = ctx.indexOf(s);
      expect(at, `step "${s}" missing`).toBeGreaterThan(-1);
      expect(at, `step "${s}" out of order`).toBeGreaterThan(last);
      last = at;
    }
  });

  it('recipient comes from the To line / From sender, never memory or a previous conversation', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/RECIPIENT: the addressee is the compose "To" line \/ the From sender of the message being answered — never someone from memory or a previous conversation/);
  });

  it('parses "Last, First" comma display names (Hill, Jazmine => first name Jazmine)', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/parse "Last, First" comma format — "Hill, Jazmine" means first name Jazmine/);
    expect(ctx).toMatch(/how the person signed their own messages in the thread/);
    expect(ctx).toMatch(/how they were greeted earlier in the thread \("Hi Jazmine,"\)/);
    expect(ctx).toMatch(/Only when none of these exist anywhere in the thread or command, use a neutral greeting/);
  });

  it('mandates the greeting line itself, not just which name wins', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/an email draft ALWAYS opens with a greeting line/);
    expect(ctx).toMatch(/a bare "Hi," or a missing greeting while a name is available is wrong/);
  });

  it('composing fresh (no thread) has its own name sources — command, To name, address', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/COMPOSING FRESH \(no thread being answered\), first source that exists wins/);
    expect(ctx).toMatch(/the name the command calls the recipient \("email Sarah that…" → greet Sarah\)/);
    expect(ctx).toMatch(/the readable name part of the To address \(jazmine\.hill@… → Jazmine\)/);
  });

  it('thread spelling beats dictated spelling for close-match names and garbled words', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/voice-transcribed and unreliable for proper nouns/);
    expect(ctx).toMatch(/closely matches \(a few letters off, sound-alike\) a name visible in the thread, write the THREAD spelling exactly/);
    expect(ctx).toMatch(/command "Zaynab" \+ thread "Zainab": write Zainab/);
    expect(ctx).toMatch(/command "superviruses" when the thread says "supervisors": write supervisors/);
  });

  it('a command name matching nobody in the thread is content, not the addressee', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/matches NOBODY in the thread is message content \(a third party\), not the addressee/);
    expect(ctx).toMatch(/\(4\) When REPLYING, a command name/);
    expect(ctx).toMatch(/Composing fresh has no thread, so there the command's name for the recipient IS the greeting source/);
  });

  it('signature is the user, never a name from memory, history, or the thread', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/sign as the user \(\$\{userName\}\) — NEVER with a name recalled from memory, conversation history, or the thread/);
    expect(ctx).toMatch(/the user's own name is unknown, so never invent one/);
  });

  it('keeps the name-twin allowance and the writing-rules override', () => {
    const ctx = userCtxText();
    expect(ctx).toMatch(/legitimately shares the user's name \(per the thread\) may still be greeted by it/);
    expect(ctx).toMatch(/a rule like "always greet Hi \[Name\]" makes name extraction per \(2\) MANDATORY/);
    expect(ctx).toMatch(/a rule like "sign off with Best regards only" is followed EXACTLY as written/);
  });
});

describe('_REPLY_RE routes email drafting to the reply model', () => {
  const aiSvcSrc = readFileSync(path.join(__dirname, '..', 'aiServices.js'), 'utf8');

  function replyRe() {
    const m = aiSvcSrc.match(/const _REPLY_RE = (\/[^\n]+\/i);/);
    expect(m, '_REPLY_RE literal not found in aiServices.js').toBeTruthy();
    // eslint-disable-next-line no-new-func
    return new Function(`return ${m[1]}`)();
  }

  it('still matches the original reply phrasings', () => {
    const re = replyRe();
    for (const cmd of [
      'reply to this email',
      'summarize and write a reply',
      'respond to this message',
      'write back and tell him yes',
      'answer his question in the thread',
      'draft a response to this',
    ]) expect(re.test(cmd), `should match: "${cmd}"`).toBe(true);
  });

  it('matches send/compose-an-email phrasings that used to fall through', () => {
    const re = replyRe();
    for (const cmd of [
      'send an email to Bob about the invoice',
      'send Sarah a quick email saying the meeting moved',
      'shoot him an email',
      'fire off an email to the team',
      'compose an email to the landlord',
      'email her back',
      'email John about the contract',
      'email Sarah and tell her thanks',
      'follow up with Sarah',
      'let him know the deadline moved',
      'get back to Jazmine about Friday',
    ]) expect(re.test(cmd), `should match: "${cmd}"`).toBe(true);
  });

  it('does not match non-drafting email mentions', () => {
    const re = replyRe();
    for (const cmd of [
      "what's his email address",
      'summarize my emails from today',
      'read the email from Sarah to me',
      'how many unread emails do I have',
    ]) expect(re.test(cmd), `should NOT match: "${cmd}"`).toBe(false);
  });

  it('both routers gate on the SAME regex (they must agree)', () => {
    expect((aiSvcSrc.match(/_REPLY_RE\.test\(/g) || []).length).toBeGreaterThanOrEqual(2);
    expect((aiSvcSrc.match(/const _REPLY_RE =/g) || []).length).toBe(1);
  });
});
