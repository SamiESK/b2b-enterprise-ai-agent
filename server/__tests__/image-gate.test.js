import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const { shouldShowImages } = await import('../imageGate.js');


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
    expect(shouldShowImages({ ...BUG, paste: true,  hasScreenContext: false }).reason).toMatch(/PASTE/);
    expect(shouldShowImages({ ...BUG, paste: false, hasScreenContext: false }).reason).toMatch(/composition/);
    expect(shouldShowImages({ terms: 'openai logo', command: 'anything at all', hasScreenContext: true }).reason)
      .toMatch(/screen context/);
  });
});

describe('a photo grid is never the answer to a writing request', () => {
  it('vetoes on the PASTE flag alone', () => {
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
    expect(shouldShowImages({ terms: 'kyoto temples', command: 'tell me about Kyoto' }).show).toBe(true);
    expect(shouldShowImages({ terms: 'pad thai dish', command: 'what is pad thai' }).show).toBe(true);
  });

  it('always obeys the user asking to see something', () => {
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
  const SHOWCASE = SRC.indexOf("let imgMode = 'gallery';");
  const SHOWCASE_END = SRC.indexOf('if (imgQuery) {\n        try {', SHOWCASE);

  it('finds the image showcase', () => {
    expect(SHOWCASE).toBeGreaterThan(-1);
    expect(SHOWCASE_END).toBeGreaterThan(SHOWCASE);
  });

  it('guards the model header branch, which is the one that fired', () => {
    const block = SRC.slice(SHOWCASE, SHOWCASE_END);
    expect(block).toMatch(/shouldShowImages\(\{/);
    expect(block).not.toMatch(/const _personalData = /);
  });

  it('guards the heuristic fallback branch too', () => {
    const block = SRC.slice(SHOWCASE, SHOWCASE_END);
    expect(block.match(/shouldShowImages\(/g), 'both branches').toHaveLength(2);
  });

  it('detects a screenshot through the plural field the desktop actually sends', async () => {
    expect(SRC).toMatch(/const _hasShot = imageList\.length > 0;/);
    expect(SRC).toContain('screenshot: _hasShot, fileThisTurn: _freshAttachment, dataSources: !!_orgTools,');
    expect((await import('../webGate.js')).default.searchFirst({ screenshot: true, place: true, looksCurrent: true })).toBe(false);
    const showcase = SRC.slice(SHOWCASE);
    expect(showcase).not.toMatch(/!screenCapture\b/);
  });
});

describe('the prompt no longer licenses the combination', () => {
  const AE = readFileSync(new URL('../actionEngine.js', import.meta.url), 'utf8');

  it('dropped the line that said IMAGES and PASTE are independent', () => {
    expect(AE).not.toMatch(/This is independent of PASTE/);
  });

  it('says outright that the two are mutually exclusive', () => {
    expect(AE).toMatch(/NEVER set IMAGES together with PASTE:true/);
  });
});

describe('an answer that made its own chart, file or calculation gets no stock photos', () => {
  const SALES = {
    terms: 'monthly sales chart',
    command: 'Using data analysis, calculate the total and the monthly average, then make a bar chart of monthly sales with the trend line.',
    intent: 'general',
  };

  it('vetoes the photos when the answer made its own visual', () => {
    const v = shouldShowImages({ ...SALES, madeOwnVisual: true });
    expect(v.show).toBe(false);
    expect(v.reason).toMatch(/own chart/);
  });

  it('vetoes even an explicit "show me" when the answer made its own chart', () => {
    expect(shouldShowImages({ terms: 'sales chart', command: 'show me a chart of these sales', madeOwnVisual: true }).show).toBe(false);
  });

  it('still shows photos for a visual subject when nothing was made', () => {
    expect(shouldShowImages({ terms: 'kyoto temples', command: 'what is kyoto like?', intent: 'general' }).show).toBe(true);
  });

  it('the command route passes what the answer made to the gate', () => {
    const src = readFileSync(new URL('../routes/ai.js', import.meta.url), 'utf8');
    expect(src).toMatch(/_madeOwnVisual = _analysisDone \|\| _analysisCharts\.length > 0 \|\| !!_made\.file/);
    expect((src.match(/madeOwnVisual:\s+_madeOwnVisual/g) || []).length).toBe(2);
  });

  it('the prompt tells the model data and charts are not photo subjects', () => {
    const src = readFileSync(new URL('../actionEngine.js', import.meta.url), 'utf8');
    expect(src).toMatch(/IMAGES:none for everything else — code, math, numbers, data, calculations, charts or graphs/);
  });
});
