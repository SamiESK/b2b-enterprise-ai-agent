import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const { repairSentenceBoundaries, applyCasualPunctuation } = await import('../sentenceRepair.js');

/**
 * A 45-WORD DICTATION CAME BACK AS ONE RUN-ON SENTENCE.
 *
 * The reported output, verbatim:
 *
 *   "it's literally just a matter of having them open up the link They have to
 *    follow the email where they gotta go and download the earn the app, or
 *    install the drivers, and then run it as open login. And that's pretty much
 *    it really."
 *
 * Note "the link They have to follow" — a capital with no period in front of it.
 * That is Deepgram hearing a boundary and not writing one, and it shipped
 * untouched because at cleanup = Light the fast path returns the engine's text
 * with only fillers removed. Nothing on that path had ever looked at punctuation,
 * even though the setting is labelled "Cleans fillers & grammar instantly".
 *
 * The second defect is independent and bites even WITH the LLM: the casual
 * branch used to run `replace(/\.(\s+|$)/g, '')` over the model's output, which
 * deletes every period in the text. The prompt's own few-shot teaches a
 * three-sentence casual message; the strip turned it straight back into a
 * run-on. Casual is a register, not an absence of sentence boundaries.
 */

describe('repairSentenceBoundaries — the boundary the engine dropped', () => {
  it('fixes the reported dictation', () => {
    const dg = "It's literally just a matter of having them open up the link They have to "
             + 'follow the email where they gotta go and download the earn the app, or '
             + 'install the drivers, and then run it as open login. And that\'s pretty much it really.';
    expect(repairSentenceBoundaries(dg)).toContain('open up the link. They have to follow');
  });

  it('replaces a comma sitting where the period belongs', () => {
    // "the drivers, And then" must not become "the drivers,. And then".
    expect(repairSentenceBoundaries('install the drivers, And then run it as admin'))
      .toBe('install the drivers. And then run it as admin');
  });

  it('leaves an already-punctuated boundary alone', () => {
    const clean = 'This is fine. That is also fine.';
    expect(repairSentenceBoundaries(clean)).toBe(clean);
    expect(repairSentenceBoundaries('Is it done? It is.')).toBe('Is it done? It is.');
  });

  it('never splits on a proper noun', () => {
    // The whole risk of this rule is jamming a period into someone's sentence.
    // Only a curated set of openers fires, so names never do.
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
    // "It" IS an opener — what saves this is the trailing-lowercase guard.
    expect(repairSentenceBoundaries('I watched the movie It Follows last night'))
      .toBe('I watched the movie It Follows last night');
    expect(repairSentenceBoundaries('he reads This Week In Tech'))
      .toBe('he reads This Week In Tech');
  });

  it('never splits before a bare "I"', () => {
    // "I" is capitalised everywhere, so it is evidence of nothing at all.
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
    // Exactly the prompt's own few-shot. The old rule returned this as one
    // 22-word run-on, which is what the user was looking at.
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
    // One global replace resumes past the word it consumed, so the second
    // boundary never got a connector to match on.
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
    // Question and exclamation marks are meaning, not decoration.
    expect(applyCasualPunctuation('Are you around?')).toBe('Are you around?');
  });
});

describe('one copy of each rule, reachable from both paths', () => {
  const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');

  it('no longer carries a second, blunter casual rule on the LLM path', () => {
    // The bug in one line. It deleted every period in the model's output.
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
    // They were one string. De-punctuating is a prompt technique — sending the
    // model text with the periods removed so it re-punctuates from scratch — and
    // it was doubling as the OUTPUT whenever the call did not come back. An
    // overload, a timeout, an empty completion or a safety rejection all handed
    // the user a blob with every period deleted.
    expect(SRC).toMatch(/const fallbackText = repairSentenceBoundaries\(cleanedFillers\)/);
    // preProcessed survives, but only as the thing on the wire.
    expect(SRC).toMatch(/content: _perRequest \+ preProcessed/);
  });

  it('routes every failure exit to the punctuated fallback', () => {
    const llm = SRC.slice(SRC.indexOf('const fallbackText'));
    // empty completion, safety check, and the catch — all three.
    expect(llm).toMatch(/\|\| fallbackText;/);
    expect(llm).toMatch(/parseCleanupResponse\(raw, fallbackText\)/);
    // The catch returns the punctuated fallback — now via postProcessDictation
    // so it also gets the first-word capital (issue 5) the accepted path gets.
    expect(llm).toMatch(/return postProcessDictation\(fallbackText, fieldContext\);/);
    // No failure exit may still hand back the de-punctuated string.
    expect(llm).not.toMatch(/return preProcessed;/);
    expect(llm).not.toMatch(/\|\| preProcessed;/);
  });
});

describe('the prompt stopped gating paragraph breaks on "formal"', () => {
  const CFG = readFileSync(new URL('../config.js', import.meta.url), 'utf8');

  it('breaks up any long dictation, not only formal ones', () => {
    // A 45-word casual walkthrough is a wall of text whichever register it is in.
    expect(CFG).not.toMatch(/For longer formal dictations/);
    expect(CFG).toMatch(/For any longer dictation \(4\+ sentences\)/);
  });

  it('says outright that a run-on is never acceptable output', () => {
    expect(CFG).toMatch(/There is no such thing as a run-on in the output/);
  });

  it('teaches the failure with a casual walkthrough example', () => {
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    const ex = SRC.slice(SRC.indexOf('CASUAL walkthrough'), SRC.indexOf('Casual Slack message'));
    // Casual prefix, but paragraph breaks and full sentence punctuation.
    expect(ex).toContain('C: ');
    expect(ex).toContain('\\n\\n');
  });
});
