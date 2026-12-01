import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * HTML character references, one table for the server and the desktop
 * (server/htmlEntities.js, desktop/lib/htmlEntities.js). The desktop's copy
 * read only six names, so a selection copied from Word reached the model as
 * "It&rsquo;s here; that&rsquo;s &ldquo;fine&rdquo;" and was pasted back
 * that way.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const E = require_(path.join(ROOT, 'server/htmlEntities.js'));

describe('one file in both places', () => {
  it('the desktop copy is the server copy, byte for byte', () => {
    const server = readFileSync(path.join(ROOT, 'server/htmlEntities.js'), 'utf8');
    const desktop = readFileSync(path.join(ROOT, 'desktop/lib/htmlEntities.js'), 'utf8');
    expect(desktop).toBe(server);
  });
});

describe('what a reference stands for', () => {
  it('word processors\' typography: quotes, dashes, ellipsis', () => {
    expect(E.decodeEntities('It&rsquo;s here; that&rsquo;s &ldquo;fine&rdquo; &ndash; ok&hellip; &lsquo;x&rsquo; &mdash; &bull;'))
      .toBe('It’s here; that’s “fine” – ok… ‘x’ — •');
  });

  it('Latin-1 by name, in order from &nbsp; to &yuml;', () => {
    expect(E.decodeEntities('&nbsp;&copy;&eacute;&Eacute;&times;&divide;&szlig;&yuml;')).toBe('\u00a0©éÉ×÷ßÿ');
  });

  it('decimal and hex; 128–159 as Windows-1252, the way browsers read them', () => {
    expect(E.decodeEntities('&#39;&#x27;&#X27;&#8217;&#x2019;')).toBe("'''’’");
    expect(E.decodeEntities('&#145;&#146;&#147;&#148;&#150;&#151;&#133;&#128;')).toBe('‘’“”–—…€');
  });

  it('HTML5\'s &apos; and the upper-case ones', () => {
    expect(E.decodeEntities('&apos;&AMP;&LT;&GT;&QUOT;&COPY;&REG;&TRADE;')).toBe('\'&<>"©®™');
  });

  it('names are case-sensitive: &Agrave; is À, &agrave; is à', () => {
    expect(E.decodeEntities('&Agrave;&agrave;')).toBe('Àà');
  });

  it('what is not a reference stays as written', () => {
    expect(E.decodeEntities('R&D; AT&T &bogus; &#0; &#xD800; &#1114112; & ;')).toBe('R&D; AT&T &bogus; &#0; &#xD800; &#1114112; & ;');
  });

  it('decodes once: &amp;amp; is &amp;', () => {
    expect(E.decodeEntities('&amp;amp; &amp;#39;')).toBe('&amp; &#39;');
  });
});
