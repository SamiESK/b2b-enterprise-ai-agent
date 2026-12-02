import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const { repairSentenceBoundaries, applyCasualPunctuation } = await import('../sentenceRepair.js');


describe('repairSentenceBoundaries — the boundary the engine dropped', () => {
  it('fixes the reported dictation', () => {
    const dg = "It's literally just a matter of having them open up the link They have to "
             + 'follow the email where they gotta go and download the earn the app, or '
             + 'install the drivers, and then run it as open login. And that\'s pretty much it really.';
    expect(repairSentenceBoundaries(dg)).toContain('open up the link. They have to follow');
  });

  it('replaces a comma sitting where the period belongs', () => {
    expect(repairSentenceBoundaries('install the drivers, And then run it as admin'))
      .toBe('install the drivers. And then run it as admin');
  });

  it('leaves an already-punctuated boundary alone', () => {
    const clean = 'This is fine. That is also fine.';
    expect(repairSentenceBoundaries(clean)).toBe(clean);
    expect(repairSentenceBoundaries('Is it done? It is.')).toBe('Is it done? It is.');
  });

  it('never splits on a proper noun', () => {
    for (const t of [
      'can you please call Waseem I will be there',
      'we use Slack and Notion daily',
      'ask Sarah about the Drive folder',
      'the ticket is with Marcus now',
    ]) {
      expect(repairSentenceBoundaries(t), t).toBe(t);
    }
  });

  it('never splits a title, because the next word is capitalised too', () => {
    expect(repairSentenceBoundaries('I watched the movie It Follows last night'))
      .toBe('I watched the movie It Follows last night');
    expect(repairSentenceBoundaries('he reads This Week In Tech'))
      .toBe('he reads This Week In Tech');
  });

  it('never splits before a bare "I"', () => {
    expect(repairSentenceBoundaries('the file I need is in Drive'))
      .toBe('the file I need is in Drive');
    expect(repairSentenceBoundaries('send the one I mentioned yesterday'))
      .toBe('send the one I mentioned yesterday');
  });

  it('is a no-op on empty and whitespace input', () => {
    expect(repairSentenceBoundaries('')).toBe('');
    expect(repairSentenceBoundaries('   ')).toBe('   ');
    expect(repairSentenceBoundaries(null)).toBe(null);
  });
});

describe('applyCasualPunctuation — a register, not an absence of punctuation', () => {
  it('keeps sentence boundaries in a multi-sentence casual message', () => {
    const modelOutput = 'Hey quick heads up — the staging build is broken. If you need to test '
                      + "anything, use prod-mirror instead. I'll fix it this afternoon.";
    const out = applyCasualPunctuation(modelOutput);
    expect(out).toContain('is broken. If you need');
    expect(out).toContain('prod-mirror instead. I\'ll fix');
  });

  it('still reads as texting on a one-liner', () => {
    expect(applyCasualPunctuation('Hey. How is it going?')).toBe('Hey, how is it going?');
    expect(applyCasualPunctuation('Hey sounds good let me know when you are free.'))
      .toBe('Hey sounds good let me know when you are free');
  });

  it('softens a whole chain of connectors, not just the first', () => {
    expect(applyCasualPunctuation('Okay. Yeah. Sounds good.')).toBe('Okay, yeah, sounds good');
    expect(applyCasualPunctuation('Hey. Yeah. Okay. Sure. Cool.')).toBe('Hey, yeah, okay, sure, cool');
  });

  it('only softens after the curated list, never an arbitrary word', () => {
    const t = 'The deployment finished. Everything looks green.';
    expect(applyCasualPunctuation(t)).toBe('The deployment finished. Everything looks green');
  });

  it('keeps "I" capitalised when it lands after a softened connector', () => {
    expect(applyCasualPunctuation("Yeah. I'll take a look.")).toBe("Yeah, I'll take a look");
  });

  it('drops the trailing period and only the trailing period', () => {
    expect(applyCasualPunctuation('Sure thing.')).toBe('Sure thing');
    expect(applyCasualPunctuation('Done. Sent it over.')).toBe('Done. Sent it over');
    expect(applyCasualPunctuation('Are you around?')).toBe('Are you around?');
  });
});

describe('one copy of each rule, reachable from both paths', () => {
  const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');

  it('no longer carries a second, blunter casual rule on the LLM path', () => {
    expect(SRC).not.toMatch(/cleaned\.replace\(\/\\\.\(\\s\+\|\$\)\/g/);
    expect(SRC.match(/applyCasualPunctuation\(/g)).toHaveLength(2);
  });

  it('no longer inlines the connector list inside cleanDictation', () => {
    expect(SRC).not.toMatch(/const _CASUAL_CONNECTORS =/);
  });

  it('repairs boundaries on the fast path, where nothing else ever looked', () => {
    expect(SRC).toMatch(/let fast = repairSentenceBoundaries\(cleanedFillers\)/);
  });

  it('repairs on the LLM path too, before the casual rule runs', () => {
    const tail = SRC.slice(SRC.indexOf('cleaned = repairSentenceBoundaries(cleaned)'));
    expect(tail.indexOf('applyCasualPunctuation')).toBeGreaterThan(0);
  });
});

describe('an LLM failure no longer ships un-punctuated text', () => {
  const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');

  it('separates what we send from what we fall back to', () => {
    expect(SRC).toMatch(/const fallbackText = repairSentenceBoundaries\(cleanedFillers\)/);
    expect(SRC).toMatch(/content: _perRequest \+ preProcessed/);
  });

  it('routes every failure exit to the punctuated fallback', () => {
    const llm = SRC.slice(SRC.indexOf('const fallbackText'));
    expect(llm).toMatch(/\|\| fallbackText;/);
    expect(llm).toMatch(/parseCleanupResponse\(raw, fallbackText\)/);
    expect(llm).toMatch(/return postProcessDictation\(fallbackText, fieldContext\);/);
    expect(llm).not.toMatch(/return preProcessed;/);
    expect(llm).not.toMatch(/\|\| preProcessed;/);
  });
});

describe('the prompt stopped gating paragraph breaks on "formal"', () => {
  const CFG = readFileSync(new URL('../config.js', import.meta.url), 'utf8');

  it('breaks up any long dictation, not only formal ones', () => {
    expect(CFG).not.toMatch(/For longer formal dictations/);
    expect(CFG).toMatch(/For any longer dictation \(4\+ sentences\)/);
  });

  it('says outright that a run-on is never acceptable output', () => {
    expect(CFG).toMatch(/There is no such thing as a run-on in the output/);
  });

  it('teaches the failure with a casual walkthrough example', () => {
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    const ex = SRC.slice(SRC.indexOf("it's literally just a matter of having them open up the link They"), SRC.indexOf('hey quick heads up the staging build is broken'));
    expect(ex).toContain('C: ');
    expect(ex).toContain('\\n\\n');
  });
});
