import { describe, it, expect } from 'vitest';

const {
  collapseDisfluencies, collapseRepeatedPhrases, collapseFillerClusters, applyTermCasing, removeFillers,
  classifyStyleContext, resolveStylePreset, applyVeryCasual,
} = await import('../aiServices.js');

describe('collapseDisfluencies', () => {
  it('collapses immediate stutters of function words', () => {
    expect(collapseDisfluencies('I I want the the file')).toBe('I want the file');
    expect(collapseDisfluencies('to to the the the store')).toBe('to the store');
  });

  it('is case-insensitive but preserves the surviving token', () => {
    expect(collapseDisfluencies('The the report')).toBe('The report');
  });

  it('leaves legitimately doubled content words alone', () => {
    expect(collapseDisfluencies('I had had enough')).toBe('I had had enough');
    expect(collapseDisfluencies('it was very very good')).toBe('it was very very good');
  });

  it('is a no-op on clean text and empty input', () => {
    expect(collapseDisfluencies('the quick brown fox')).toBe('the quick brown fox');
    expect(collapseDisfluencies('')).toBe('');
  });
});

describe('collapseRepeatedPhrases', () => {
  it('collapses a verbatim phrase restart, keeping one copy', () => {
    expect(collapseRepeatedPhrases('so I was thinking I was thinking of going to the movies'))
      .toBe('so I was thinking of going to the movies');
    expect(collapseRepeatedPhrases('can you send the can you send the report'))
      .toBe('can you send the report');
  });

  it('handles a restart after fillers were already stripped', () => {
    // removeFillers turns "...thinking um I was thinking..." into an adjacent repeat
    expect(collapseRepeatedPhrases(removeFillers('I was thinking um I was thinking of it')))
      .toBe('I was thinking of it');
  });

  it('collapses triple restarts down to one copy', () => {
    expect(collapseRepeatedPhrases('we need to we need to we need to ship it'))
      .toBe('we need to ship it');
  });

  it('is case-insensitive and ignores surrounding punctuation', () => {
    expect(collapseRepeatedPhrases('I was thinking, I was thinking of going'))
      .toBe('I was thinking of going');
  });

  it('does NOT collapse across a hard sentence boundary (intentional restatement)', () => {
    expect(collapseRepeatedPhrases('I like it. I like it a lot.'))
      .toBe('I like it. I like it a lot.');
  });

  it('leaves single-word repeats to collapseDisfluencies', () => {
    expect(collapseRepeatedPhrases('it was very very good')).toBe('it was very very good');
    expect(collapseRepeatedPhrases('no no no')).toBe('no no no');
  });

  it('is a no-op on clean text and short input', () => {
    expect(collapseRepeatedPhrases('the quick brown fox')).toBe('the quick brown fox');
    expect(collapseRepeatedPhrases('hello there')).toBe('hello there');
    expect(collapseRepeatedPhrases('')).toBe('');
  });
});

describe('collapseFillerClusters', () => {
  it('collapses repeated filler/hedge words to one copy', () => {
    expect(collapseFillerClusters('like, like, like really good')).toBe('like really good');
    expect(collapseFillerClusters('it was basically basically done')).toBe('it was basically done');
    expect(collapseFillerClusters('so, so what I mean is')).toBe('so what I mean is');
  });

  it('leaves single occurrences and non-filler repeats alone', () => {
    expect(collapseFillerClusters('I like it')).toBe('I like it');
    expect(collapseFillerClusters('no no no')).toBe('no no no');       // emphatic, not a filler
    expect(collapseFillerClusters('it was very very good')).toBe('it was very very good');
  });

  it('is a no-op on empty input', () => {
    expect(collapseFillerClusters('')).toBe('');
  });
});

describe('applyTermCasing', () => {
  it('is a no-op without a dictionary (no built-in acronym list)', () => {
    expect(applyTermCasing('send the api docs to the url')).toBe('send the api docs to the url');
  });

  it('enforces the exact casing of the user dictionary terms', () => {
    expect(applyTermCasing('open quickmind and message waseem', ['QuickMind', 'Waseem']))
      .toBe('open QuickMind and message Waseem');
    expect(applyTermCasing('we use pgvector and hnsw', ['pgvector', 'HNSW']))
      .toBe('we use pgvector and HNSW');
  });

  it('only touches words present in the dictionary — never ordinary prose', () => {
    // "rest" is not in the dictionary, so it is left exactly as spoken.
    expect(applyTermCasing('take a rest and call the api', ['API'])).toBe('take a rest and call the API');
  });

  it('leaves already-correctly-cased tokens untouched', () => {
    expect(applyTermCasing('the QuickMind app', ['QuickMind'])).toBe('the QuickMind app');
  });
});

describe('removeFillers', () => {
  it('strips um/uh/erm/hmm', () => {
    expect(removeFillers('um so uh I think hmm yes')).toBe('so I think yes');
  });
});

describe('classifyStyleContext', () => {
  it('maps app names to Style categories', () => {
    expect(classifyStyleContext('Slack')).toBe('work');
    expect(classifyStyleContext('Microsoft Teams')).toBe('work');
    expect(classifyStyleContext('WhatsApp')).toBe('personal');
    expect(classifyStyleContext('iMessage')).toBe('personal');
    expect(classifyStyleContext('Gmail - Inbox')).toBe('email');
    expect(classifyStyleContext('Outlook')).toBe('email');
    expect(classifyStyleContext('Notion')).toBe('other');
    expect(classifyStyleContext('')).toBe('other');
  });
});

describe('resolveStylePreset', () => {
  const settings = { personal: 'very_casual', work: 'casual', email: 'formal', other: 'excited', cleanup: 'light' };

  it('picks the tone for the app category and the cleanup level', () => {
    expect(resolveStylePreset(settings, 'WhatsApp')).toMatchObject({ tone: 'very_casual', cleanup: 'light' });
    expect(resolveStylePreset(settings, 'Slack')).toMatchObject({ tone: 'casual' });
    expect(resolveStylePreset(settings, 'Gmail')).toMatchObject({ tone: 'formal' });
    expect(resolveStylePreset(settings, 'Notion')).toMatchObject({ tone: 'excited' });
  });

  it('falls back to null tone + medium cleanup on missing/invalid settings', () => {
    expect(resolveStylePreset(null, 'Slack')).toMatchObject({ tone: null, cleanup: 'medium' });
    expect(resolveStylePreset({ work: 'bogus', cleanup: 'extreme' }, 'Slack'))
      .toMatchObject({ tone: null, cleanup: 'medium' });
  });
});

describe('applyVeryCasual', () => {
  it('lowercases sentence starts and drops the trailing period', () => {
    expect(applyVeryCasual('Hey there. Sounds good.')).toBe('hey there. sounds good');
  });

  it('keeps "I" contractions and ALL-CAPS tokens intact', () => {
    expect(applyVeryCasual("I'll check the API. OK then.")).toBe("I'll check the API. OK then");
  });

  it('keeps question marks', () => {
    expect(applyVeryCasual('Are you coming? Maybe later.')).toBe('are you coming? maybe later');
  });
});

describe('postProcessDictation — first-word capital (issue 5) & em dashes (issue 6)', () => {
  const { __dictation } = require_aiServices();
  const { postProcessDictation, _capitalizeFirstAlpha, _fieldStartsFresh } = __dictation;

  it('capitalises the opener when the field starts fresh', () => {
    // Empty field = a new message/sentence.
    expect(postProcessDictation("bro, I think it's good", '')).toBe("Bro, I think it's good");
    // Field that just finished a sentence = a new sentence.
    expect(postProcessDictation('bro, hello', 'All done.')).toBe('Bro, hello');
  });

  it('leaves a genuine mid-sentence continuation lowercase', () => {
    expect(postProcessDictation('and then we left', 'we went to the shop')).toBe('and then we left');
    expect(_fieldStartsFresh('we went to the shop')).toBe(false);
    expect(_fieldStartsFresh('')).toBe(true);
    expect(_fieldStartsFresh('Done!')).toBe(true);
  });

  it('_capitalizeFirstAlpha only ever adds a capital', () => {
    expect(_capitalizeFirstAlpha('42 things')).toBe('42 things');
    expect(_capitalizeFirstAlpha('Already up')).toBe('Already up');
    expect(_capitalizeFirstAlpha('"quoted"')).toBe('"Quoted"');
  });

  it('never ships an em dash — it becomes a comma pause, never a sentence split', () => {
    expect(postProcessDictation("Don't mind what I'm sending — I'm just testing.", ''))
      .toBe("Don't mind what I'm sending, I'm just testing.");
    expect(postProcessDictation('it works for me — mostly', '')).toBe('It works for me, mostly');
    expect(postProcessDictation('good—but not great', '')).toBe('Good, but not great');
    // A proper noun after the dash must NOT split the sentence (was "John. Mary").
    expect(postProcessDictation('I called John — Mary was out', '')).toBe('I called John, Mary was out');
    // Paired parenthetical em dashes both become commas (was a fragment).
    expect(postProcessDictation('the report — Q3 numbers — is ready', ''))
      .toBe('The report, Q3 numbers, is ready');
  });

  it('keeps a number range/score as a hyphen, never a broken split', () => {
    expect(postProcessDictation('scores were 10 – 7 at half', '')).toBe('Scores were 10-7 at half');
    expect(postProcessDictation('the years 2020—2021 were busy', '')).toBe('The years 2020-2021 were busy');
    expect(postProcessDictation('pages 3–5 are done', '')).toBe('Pages 3-5 are done');
  });

  it('leaves hyphens, decimals and ellipses that have NO dash untouched', () => {
    expect(postProcessDictation('my co-worker helped', '')).toBe('My co-worker helped');
    expect(postProcessDictation('cost was 3.5 for it', '')).toBe('Cost was 3.5 for it');
    // The dash-free ellipsis must not lose a dot (the collateral bug).
    expect(postProcessDictation('wait... let me think', '')).toBe('Wait... let me think');
    // With a dash present, the comma the swap creates is dropped before the ellipsis.
    expect(postProcessDictation('wait — ... let me think', '')).toBe('Wait ... let me think');
  });
});

function require_aiServices() {
  // eslint-disable-next-line global-require
  return require('../aiServices.js');
}
