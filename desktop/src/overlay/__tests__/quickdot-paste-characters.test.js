import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

/**
 * QuickDot pastes every character it was meant to (2026-11-05).
 *
 * "when it polishes text and pastes it, it does not paste it properly. meaning
 * character like ";" or "'" get pasted weirdly its all broken".
 *
 * This runs the code QuickDot runs from the selection to the clipboard:
 * magicDot.js's _selectionForModel and _writeResultToClipboard (taken from the
 * source as they are), lib/transformCommand.js, lib/richText.js, and between
 * the model and the app the server's server/quickdotOutput.js, as production
 * does. The model is a stand-in that keeps every character, or writes the same
 * answer the ways models are known to (HTML entities, &rsquo;, \'). What lands
 * on the clipboard, read the way an editor shows it, must be the characters the
 * answer meant: no &rsquo;, no &#39;, no stray "![if !supportLists]>", and the
 * selection the person made, not the one before it.
 *
 * Red before the fix, 29 of 40 cases in the Chromium version of this loop
 * (scripts/quickdot-paste-probe.js): Word's &rsquo; went to the model and came
 * back as written; a model's &#39; was pasted as is; on Windows the HTML of an
 * earlier copy was sent in place of a selection read through UIAutomation.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const tc = require_(path.join(D, 'lib/transformCommand.js'));
const rt = require_(path.join(D, 'lib/richText.js'));
const { undoAddedEscapes } = require_(path.join(D, '..', 'server/quickdotOutput.js'));

const SRC = readFileSync(path.join(D, 'ipc/magicDot.js'), 'utf8');
function fnSource(name) {
  const at = SRC.indexOf(`function ${name}(`);
  let i = SRC.indexOf('{', at), depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) break;
  }
  return SRC.slice(at, i + 1);
}
function quickDot() {
  const writes = [];
  const box = {
    _activeSelectionText: '', _activeSelectionHtml: '', _activeSelectionHtmlText: null, _lastResultRich: false,
    clipboard: { write: (o) => writes.push({ text: o.text, html: o.html }), writeText: (t) => writes.push({ text: t }) },
    require: (p) => require_(path.join(D, 'ipc', p)),
  };
  vm.createContext(box);
  vm.runInContext(`${fnSource('_selectionForModel')}\n${fnSource('_writeResultToClipboard')}\nthis.select = _selectionForModel; this.write = _writeResultToClipboard;`, box);
  return { box, writes };
}

// The selections, as the app reads them (text: the plain read; html: readHTML).
const SEL = {
  plain: { text: `Hey Sam, I wanted to check in; it's been a while & I'd love to catch up. "Soon," I said.`, html: '' },
  gmail: {
    text: `Agenda for today; it's short:\nBudget & hires\nSam's "launch" plan`,
    html: `<meta charset='utf-8'><div>Agenda for today; it's short:</div><ul><li>Budget &amp; hires</li><li>Sam's "launch" plan</li></ul>`,
  },
  googleDocs: {
    text: `I'm here; it's "fine" & good.\nBold: Sam's item; ok`,
    html: `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:400">I&#39;m here; it&#39;s &quot;fine&quot; &amp; good.</span></p><ul><li dir="ltr"><p dir="ltr"><span style="font-weight:700">Bold</span><span style="font-weight:400">: Sam&#39;s item; ok</span></p></li></ul></b>`,
  },
  word: {
    text: `It’s here; that’s “fine” – ok…\n· Sam’s item; ok`,
    html: `<p class=MsoNormal>It&rsquo;s here; that&rsquo;s &ldquo;fine&rdquo; &ndash; ok&hellip;<o:p></o:p></p><p class=MsoListParagraph style='text-indent:-.25in;mso-list:l0 level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'>·<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span><![endif]><b>Sam&rsquo;s</b> item; ok<o:p></o:p></p>`,
  },
  macPlainOnly: { text: `- R&D budget; it's 5 < 6\n- Sam's "plan"; ok`, html: `- R&D budget; it's 5 < 6\n- Sam's "plan"; ok` },
};

const MODELS = {
  faithful: (t) => t,
  'HTML-escaped': (t) => t.replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;'),
  '&rsquo;': (t) => t.replace(/[’']/g, '&rsquo;'),
  "\\'": (t) => t.replace(/'/g, "\\'"),
};

const shown = (w) => {
  if (!w.html) return w.text;
  const doc = new DOMParser().parseFromString(w.html, 'text/html');
  return doc.body.textContent;
};
const count = (s, re) => (String(s).match(re) || []).length;
const ARTEFACT = /&#\d+;|&#x[0-9a-f]+;|&(amp|quot|apos|rsquo|lsquo|ldquo|rdquo|ndash|mdash|hellip|nbsp);|\\['"]|!\[(if|endif)/i;

describe('from the selection to the clipboard, every character comes through', () => {
  for (const [selName, sel] of Object.entries(SEL)) {
    for (const [modelName, model] of Object.entries(MODELS)) {
      it(`${selName} × a model that answers ${modelName}`, () => {
        const { box, writes } = quickDot();
        box._activeSelectionText = sel.text;
        box._activeSelectionHtml = sel.html;
        box._activeSelectionHtmlText = sel.text;
        const forModel = box.select();
        box._lastResultRich = forModel.rich;
        const command = tc.buildTransformCommand({ instruction: 'Lightly polish this text.', text: forModel.text, rich: forModel.rich });
        // What the model is sent has the selection's characters, decoded.
        expect(forModel.text).not.toMatch(ARTEFACT);
        expect(count(forModel.text, /['’]/g)).toBe(count(sel.text, /['’]/g));
        expect(count(forModel.text, /;/g)).toBe(count(sel.text, /;/g));
        expect(count(forModel.text, /</g)).toBe(count(sel.text, /</g));
        // The model answers; the server undoes what it escaped; the app reads it.
        const answer = undoAddedEscapes(model(forModel.text), command).text;
        const read = tc.readTransformResult(answer);
        box.write(read.text);
        const w = writes.at(-1);
        for (const flavour of [w.text, shown(w)]) {
          expect(flavour).not.toMatch(ARTEFACT);
          expect(count(flavour, /['’]/g)).toBe(count(sel.text, /['’]/g));
          expect(count(flavour, /;/g)).toBe(count(sel.text, /;/g));
        }
      });
    }
  }

  it('the HTML of an earlier copy is never sent for a selection read another way (Windows UIAutomation)', () => {
    const { box } = quickDot();
    box._activeSelectionHtml = SEL.gmail.html;          // left by an earlier copy
    box._activeSelectionHtmlText = SEL.gmail.text;
    box._activeSelectionText = `New text; it's what I selected.`;  // read through UIAutomation
    expect(box.select()).toEqual({ text: `New text; it's what I selected.`, rich: false });
  });
});

describe('reading an app\'s copied HTML (lib/richText.js)', () => {
  it('Word: named references decoded, its list marker a bullet, no conditional text', () => {
    const md = rt.htmlToMarkdown(SEL.word.html);
    expect(md).toBe('It’s here; that’s “fine” – ok…\n\n• **Sam’s** item; ok');
    expect(rt.hasStructure(md)).toBe(true);
  });

  it('Word: a numbered marker stays its number', () => {
    const html = `<p class=MsoListParagraph><![if !supportLists]><span>1.<span>&nbsp;&nbsp; </span></span><![endif]>First; it&#8217;s</p><p class=MsoListParagraph><![if !supportLists]><span>2.<span>&nbsp; </span></span><![endif]>Second</p>`;
    expect(rt.htmlToMarkdown(html)).toBe('1. First; it’s\n\n2. Second');
  });

  it('a "<" that opens no tag is kept; declarations and Word\'s <?xml …?> are dropped', () => {
    expect(rt.htmlToMarkdown('<!DOCTYPE html><?xml:namespace prefix = o ?><p>5 < 6; a <b>bold</b> one</p>')).toBe('5 < 6; a **bold** one');
  });

  it('a Mac copy with no HTML (readHTML hands back the text) is plain, lines and "<" intact', () => {
    expect(rt.selectionForModel(SEL.macPlainOnly.text, SEL.macPlainOnly.html)).toEqual({ text: SEL.macPlainOnly.text, rich: false });
    expect(rt.selectionForModel('a b', '')).toEqual({ text: 'a b', rich: false });
  });

  it('Windows-1252 numbers (&#146;) are the characters browsers show', () => {
    expect(rt.htmlToMarkdown('<p>It&#146;s &#147;ok&#148;</p>')).toBe('It’s “ok”');
  });
});

describe('pasting a formatted answer', () => {
  it('a backslash escape is the character, never a pasted backslash', () => {
    const f = rt.clipboardFlavours('**Note**: 5 \\* 3 \\_x\\_ and `a\\*b`', { rich: true });
    expect(f.text).toBe('Note: 5 * 3 _x_ and a\\*b');
    expect(f.html).toBe('<meta charset="utf-8"><p><b>Note</b>: 5 * 3 _x_ and <code>a\\*b</code></p>');
  });

  it('apostrophes, semicolons and ampersands come through as themselves', () => {
    const f = rt.clipboardFlavours("- It's here; ok\n- R&D's **plan**", { rich: true });
    expect(f.text).toBe("• It's here; ok\n• R&D's plan");
    expect(shown(f)).toBe("It's here; okR&D's plan");
  });
});
