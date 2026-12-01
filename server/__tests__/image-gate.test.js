import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const { shouldShowImages } = await import('../imageGate.js');

/**
 * ASKED FOR A PARAGRAPH TO PASTE INTO A JOB APPLICATION, THE USER GOT STOCK
 * PHOTOS OF A BUDWEISER SIGN.
 *
 * The command was "Give me something nice to put over here for my OpenAI app
 * application", with the application page in Screen Context and a focused text
 * field. The model answered IMAGES:openai logo neon sign and the server obeyed.
 *
 * It obeyed because the only veto that existed covered ONE family of bad calls —
 * questions about the user's own calendar, inbox, notes and files. A writing
 * request is not on that list, so nothing stopped it. A denylist of one topic
 * cannot hold back a model that will volunteer images for anything.
 *
 * Two more holes sat behind it:
 *
 *  - The code carried the rule "never with a screenshot in play" as a comment,
 *    but applied it only to the off-format fallback branch. The branch the model
 *    actually takes — its own IMAGES header — was never covered.
 *
 *  - Every `!screenCapture` guard checked the SINGULAR field, while
 *    desktop/ipc/pill.js moves the images to `screenCaptures` and deletes the
 *    singular one as soon as there is more than one window in context. Pick a
 *    second window and the guards quietly stopped guarding.
 */

const BUG = {
  terms:   'openai logo neon sign',
  command: 'Give me something nice to put over here for my OpenAI app application.',
  intent:  'general',
};

describe('the reported failure', () => {
  it('is vetoed', () => {
    expect(shouldShowImages({ ...BUG, paste: true, hasScreenContext: true }).show).toBe(false);
  });

  it('is vetoed three separate ways, so one bad header field cannot get through', () => {
    // The model produces PASTE, INTENT and IMAGES together. If a wrong IMAGES
    // call travelled with an equally wrong PASTE:false, one veto would be the
    // whole defence — so each of these has to stand on its own.
    expect(shouldShowImages({ ...BUG, paste: true,  hasScreenContext: false }).reason).toMatch(/PASTE/);
    expect(shouldShowImages({ ...BUG, paste: false, hasScreenContext: false }).reason).toMatch(/composition/);
    expect(shouldShowImages({ terms: 'openai logo', command: 'anything at all', hasScreenContext: true }).reason)
      .toMatch(/screen context/);
  });
});

describe('a photo grid is never the answer to a writing request', () => {
  it('vetoes on the PASTE flag alone', () => {
    // PASTE:true means the text is typed into the user's app. Nothing about
    // that has room for a photo grid.
    expect(shouldShowImages({ terms: 'kyoto temples', command: 'anything', paste: true }).show).toBe(false);
  });

  it('vetoes on a composing INTENT', () => {
    for (const intent of ['rewrite', 'reply', 'summarize', 'extract_tasks']) {
      expect(shouldShowImages({ terms: 'kyoto temples', command: 'x', intent }).show, intent).toBe(false);
    }
  });

  it('vetoes on the words the user used, when the header is no help', () => {
    for (const command of [
      'write me a paragraph about Japan',
      'draft a reply to this about the Tokyo office',
      'give me something to put in this field about our product',
      'reword this to sound more formal',
      'fill in the additional information box',
      'make this sound less casual',
    ]) {
      expect(shouldShowImages({ terms: 'tokyo skyline', command }).show, command).toBe(false);
    }
  });
});

describe('what must keep working', () => {
  it('still enriches a genuine visual topic', () => {
    // The feature's actual purpose. No veto applies, so the model's call stands.
    expect(shouldShowImages({ terms: 'kyoto temples', command: 'tell me about Kyoto' }).show).toBe(true);
    expect(shouldShowImages({ terms: 'pad thai dish', command: 'what is pad thai' }).show).toBe(true);
  });

  it('always obeys the user asking to see something', () => {
    // The override. Every veto above is the server second-guessing the model on
    // the user's behalf; when the user said it themselves there is nothing to
    // second-guess, and vetoing would be the more infuriating failure.
    for (const command of [
      'show me pictures of pad thai',
      'what does an axolotl look like',
      'i want to see photos of the Eiffel tower',
      'find me some images of brutalist architecture',
    ]) {
      const v = shouldShowImages({ terms: 'x y', command, paste: true, hasScreenContext: true, intent: 'rewrite' });
      expect(v.show, command).toBe(true);
      expect(v.reason).toBe('explicit photo request');
    }
  });

  it('keeps the original personal-data veto', () => {
    expect(shouldShowImages({ terms: 'calendar', command: 'what events are on my Google Calendar' }).show).toBe(false);
    expect(shouldShowImages({ terms: 'inbox', command: 'summarise my unread emails' }).show).toBe(false);
  });

  it('keeps the local-lookup veto', () => {
    expect(shouldShowImages({ terms: 'x-ray facilities', command: 'x-ray near me', isLocalLookup: true }).show).toBe(false);
  });

  it('respects the model declining', () => {
    expect(shouldShowImages({ terms: 'none', command: 'tell me about Kyoto' }).show).toBe(false);
    expect(shouldShowImages({ terms: '',     command: 'tell me about Kyoto' }).show).toBe(false);
    expect(shouldShowImages({}).show).toBe(false);
  });
});

describe('the gate is the only door', () => {
  const SRC = readFileSync(new URL('../routes/ai.js', import.meta.url), 'utf8');

  it('guards the model header branch, which is the one that fired', () => {
    const block = SRC.slice(SRC.indexOf('// ── Image showcase'), SRC.indexOf('if (imgQuery) {\n        try {'));
    expect(block).toMatch(/shouldShowImages\(\{/);
    // The old inline denylist was the entire defence. It must not be the gate now.
    expect(block).not.toMatch(/const _personalData = /);
  });

  it('guards the heuristic fallback branch too', () => {
    const block = SRC.slice(SRC.indexOf('// ── Image showcase'), SRC.indexOf('if (imgQuery) {\n        try {'));
    expect(block.match(/shouldShowImages\(/g), 'both branches').toHaveLength(2);
  });

  it('detects a screenshot through the plural field the desktop actually sends', () => {
    // pill.js: `aiPayload.screenCaptures = imgs; delete aiPayload.screenCapture`
    // as soon as there are two windows. `!screenCapture` was then always true.
    expect(SRC).toMatch(/const _hasShot = imageList\.length > 0;/);
    expect(SRC).toMatch(/const _wantsWeb = !_hasShot &&/);
    // No guard may go back to reading the singular field.
    const showcase = SRC.slice(SRC.indexOf('// ── Image showcase'));
    expect(showcase).not.toMatch(/!screenCapture\b/);
  });
});

describe('the prompt no longer licenses the combination', () => {
  const AE = readFileSync(new URL('../actionEngine.js', import.meta.url), 'utf8');

  it('dropped the line that said IMAGES and PASTE are independent', () => {
    // "This is independent of PASTE" gave the model explicit permission for the
    // exact pairing that produced neon signs over a job application.
    expect(AE).not.toMatch(/This is independent of PASTE/);
  });

  it('says outright that the two are mutually exclusive', () => {
    expect(AE).toMatch(/NEVER set IMAGES together with PASTE:true/);
  });
});
