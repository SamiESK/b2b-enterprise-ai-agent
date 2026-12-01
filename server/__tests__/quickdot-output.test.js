import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

/**
 * A rewrite is pasted as written (server/quickdotOutput.js).
 *
 * 2026-11-05: "character like ";" or "'" get pasted weirdly its all broken".
 * A model with HTML or JSON habits writes an apostrophe as &#39; or \', and
 * QuickDot pasted "it&#39;s" into the person's email. An escape the model ADDED
 * is undone; one the person's text has, or an answer that is markup or code,
 * is left exactly as written.
 */
const require_ = createRequire(import.meta.url);
const { undoAddedEscapes } = require_('../quickdotOutput');

const sentFor = (text) => `Lightly polish this text.\n\nText:\n${text}\n\n[Output rules: return ONLY the resulting text. If the text above is empty, respond with exactly "CANNOT_FULFILL:" followed by one short sentence saying why.]`;

describe('escapes the model added are undone', () => {
  it('HTML references: &#39; &quot; &amp; &rsquo; &#x27; &#146;', () => {
    const sent = sentFor(`Hey Sam, its been a while & Id love to catch up; "soon".`);
    const r = undoAddedEscapes('Hey Sam, it&#39;s been a while &amp; I&rsquo;d love to catch up; &quot;soon&quot; &#x27;ok&#146;', sent);
    expect(r.text).toBe(`Hey Sam, it's been a while & I’d love to catch up; "soon" 'ok’`);
    expect(r.undone).toBe(7);
  });

  it("a backslash before a quote in prose: it\\'s, \\\"soon\\\"", () => {
    const r = undoAddedEscapes(`it\\'s been a while; \\"soon\\"`, sentFor('its been a while; soon'));
    expect(r.text).toBe(`it's been a while; "soon"`);
  });

  it('semicolons and apostrophes the model wrote plainly are untouched', () => {
    const t = "It's fine; really. Don't worry & call me.";
    expect(undoAddedEscapes(t, sentFor('its fine; really')).text).toBe(t);
  });

  it('an unknown name is not a reference: R&D; stays', () => {
    expect(undoAddedEscapes('R&D; and AT&T;', sentFor('R&D')).text).toBe('R&D; and AT&T;');
  });
});

describe('what the person\'s text has, or markup and code, is left as written', () => {
  it('a reference that was in the text sent stays (an HTML snippet being polished)', () => {
    const r = undoAddedEscapes('Tom &amp; Jerry', sentFor('Tom &amp; Jerry'));
    expect(r).toEqual({ text: 'Tom &amp; Jerry', undone: 0 });
  });

  it('an answer in HTML keeps its references', () => {
    expect(undoAddedEscapes('<p>Tom &amp; Jerry&#39;s</p>', sentFor('Tom & Jerry')).text).toBe('<p>Tom &amp; Jerry&#39;s</p>');
  });

  it('an answer in a code fence, or valid JSON, keeps its escapes', () => {
    expect(undoAddedEscapes("```js\nconst s = 'it\\'s';\n```", sentFor('x')).undone).toBe(0);
    expect(undoAddedEscapes('{"a": "say \\"hi\\""}', sentFor('say hi')).undone).toBe(0);
  });

  it('code with other backslashes (\\n) keeps its quote escapes; so does code whose text had them', () => {
    expect(undoAddedEscapes("print('line\\nnext it\\'s')", sentFor('x')).undone).toBe(0);
    expect(undoAddedEscapes("const s = 'it\\'s';", sentFor("const s = 'it\\'s';")).undone).toBe(0);
  });

  it('nothing to do: empty or nothing escaped', () => {
    expect(undoAddedEscapes('', 'x')).toEqual({ text: '', undone: 0 });
    expect(undoAddedEscapes(null, 'x')).toEqual({ text: '', undone: 0 });
  });
});
