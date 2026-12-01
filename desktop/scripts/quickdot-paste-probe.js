#!/usr/bin/env node
'use strict';

/**
 * quickdot-paste-probe.js — does a QuickDot rewrite paste back with every
 * ' ’ ; & " intact? (2026-11-05: "when it polishes text and pastes it, it does
 * not paste it properly. meaning character like ";" or "'" get pasted weirdly
 * its all broken".)
 *
 *   node scripts/quickdot-paste-probe.js [filter]
 *
 * Runs the app's REAL code for every step it owns, from the selection to the
 * paste: ipc/magicDot.js _selectionForModel and _writeResultToClipboard (taken
 * from the source as they are), lib/transformCommand.js, lib/richText.js, and
 * between the model and the app the server's server/quickdotOutput.js, as
 * production does. The model is a stand-in with a named behaviour: one that
 * keeps every character, and the ways models are known to write the same
 * answer (curly quotes, HTML entities, &rsquo;, \'). The paste is a real
 * Ctrl+V in Chromium, into a rich editor (Gmail-like) and a plain field, from
 * the clipboard flavours the app writes. The selections are the shapes the
 * app reads: an Accessibility read, Gmail in Chrome, Google Docs, Word (named
 * entities, its list markers), Notes/TextEdit (RTF as Cocoa HTML), a Mac copy
 * with no HTML (readHTML hands back the text), and a Windows UIAutomation read
 * after an earlier copy left its HTML behind.
 *
 * Before the fix 29 of 40 were red (QD_PROBE_NO_SERVER_UNDO=1 on the old
 * tree); after it, 0. One line per case; exits 1 if any is red.
 */

/* global ClipboardItem, document */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { chromium } = require('playwright');

const D = process.env.QM_DESKTOP || path.resolve(__dirname, '..');
const tc = require(path.join(D, 'lib/transformCommand'));

// ── The two magicDot.js functions, as they are in the source now ─────────────
const SRC = fs.readFileSync(path.join(D, 'ipc/magicDot.js'), 'utf8');
function fnSource(name) {
  const at = SRC.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`no function ${name} in magicDot.js`);
  let i = SRC.indexOf('{', at), depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) break;
  }
  return SRC.slice(at, i + 1);
}
const writes = [];
const sandbox = {
  _activeSelectionText: '', _activeSelectionHtml: '', _activeSelectionHtmlText: null, _lastResultRich: false,
  clipboard: {
    write: (o) => writes.push({ text: o.text, html: o.html }),
    writeText: (t) => writes.push({ text: t }),
  },
  require: (p) => require(path.join(D, 'ipc', p)),
  console,
};
vm.createContext(sandbox);
vm.runInContext(`${fnSource('_selectionForModel')}\n${fnSource('_writeResultToClipboard')}\n` +
  (SRC.includes('function _modelTextFor(') ? fnSource('_modelTextFor') : '') +
  'this.selectionForModel = _selectionForModel; this.writeResult = _writeResultToClipboard;' +
  (SRC.includes('function _modelTextFor(') ? 'this.modelTextFor = _modelTextFor;' : ''), sandbox);

// ── Selections, as the app reads them ────────────────────────────────────────
// text: what readText()/AX gives; html: what readHTML() gives ('' = none read).
const SEL = {
  'plain (AX read)': {
    text: `Hey Sam, I wanted to check in; it's been a while & I'd love to catch up. "Soon," I said.`, html: '',
  },
  'Gmail in Chrome (no structure)': {
    text: `Hey Sam,\n\nI wanted to check in; it's been a while & I'd love to catch up. "Soon," I said.`,
    html: `<meta charset='utf-8'><div dir="ltr"><div>Hey Sam,</div><div><br></div><div>I wanted to check in; it's been a while &amp; I'd love to catch up. "Soon," I said.</div></div>`,
  },
  'Gmail in Chrome (a list)': {
    text: `Agenda for today; it's short:\nBudget & hires\nSam's "launch" plan`,
    html: `<meta charset='utf-8'><div>Agenda for today; it's short:</div><ul><li>Budget &amp; hires</li><li>Sam's "launch" plan</li></ul>`,
  },
  'Google Docs (escaped quotes, bold)': {
    text: `I'm here; it's "fine" & good.\nBold: Sam's item; ok`,
    html: `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:400">I&#39;m here; it&#39;s &quot;fine&quot; &amp; good.</span></p><ul><li dir="ltr"><p dir="ltr"><span style="font-weight:700">Bold</span><span style="font-weight:400">: Sam&#39;s item; ok</span></p></li></ul></b>`,
  },
  'Word (named entities, a list)': {
    text: `It’s here; that’s “fine” – ok…\n· Sam’s item; ok`,
    html: `<p class=MsoNormal>It&rsquo;s here; that&rsquo;s &ldquo;fine&rdquo; &ndash; ok&hellip;<o:p></o:p></p><p class=MsoListParagraph style='text-indent:-.25in;mso-list:l0 level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'>·<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span><![endif]><b>Sam&rsquo;s</b> item; ok<o:p></o:p></p>`,
  },
  'Notes/TextEdit (RTF → Cocoa HTML)': {
    text: `It’s here; that’s fine & good\nSam’s item; ok`,
    html: `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">\n<html>\n<head>\n<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">\n<title></title>\n<meta name="Generator" content="Cocoa HTML Writer">\n<style type="text/css">\np.p1 {margin: 0.0px; font: 13.0px 'Helvetica Neue'}\n</style>\n</head>\n<body>\n<p class="p1">It’s here; that’s fine &amp; good</p>\n<ul class="ul1">\n<li class="li1"><b>Sam’s</b> item; ok</li>\n</ul>\n</body>\n</html>\n`,
  },
  'Windows UIA read after an earlier copy (stale HTML)': {
    text: `New text; it's what I selected.`,
    html: `<meta charset='utf-8'><ul><li>An OLD list; from another app</li><li>Not this selection</li></ul>`,
    htmlText: 'An OLD list; from another app\nNot this selection',
  },
  'Mac plain-only copy (readHTML gives the text)': {
    text: `- R&D budget; it's 5 < 6\n- Sam's "plan"; ok`,
    html: `- R&D budget; it's 5 < 6\n- Sam's "plan"; ok`,
  },
};

// ── Model stand-ins ──────────────────────────────────────────────────────────
// Each gets what QuickDot sends (the text between "Text:" and the output rules)
// and answers with the same words. `faithful` is a model that keeps every
// character; the others write the same answer the ways models are known to.
const sentText = (cmd) => cmd.slice(cmd.indexOf('Text:\n') + 6, cmd.lastIndexOf('\n\n[Output rules'));
const MODELS = {
  faithful: (t) => t,
  'curly quotes': (t) => t.replace(/'/g, '’'),
  'HTML-escaped (&#39; &quot; &amp;)': (t) => t.replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;'),
  'named entities (&rsquo;)': (t) => t.replace(/[’']/g, '&rsquo;'),
  "backslash quotes (\\')": (t) => t.replace(/'/g, "\\'").replace(/"/g, '\\"'),
};

// What the person should see: the model's words with every escape undone.
const visible = (t) => t.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&rsquo;/g, '’').replace(/&amp;/g, '&').replace(/\\(['"])/g, '$1');
const sig = (s) => {
  const c = (re) => (String(s).match(re) || []).length;
  return { apos: c(/['’]/g), semi: c(/;/g), amp: c(/&/g), dq: c(/["“”]/g), lt: c(/</g) };
};
const ARTEFACT = /&#\d+;|&#x[0-9a-f]+;|&(amp|quot|apos|rsquo|lsquo|ldquo|rdquo|ndash|mdash|hellip|nbsp);|\\['"]|!\[(if|endif)/i;

(async () => {
  const filter = process.argv[2] ? new RegExp(process.argv[2], 'i') : null;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  await page.route('https://qm.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<div id=rich contenteditable></div><textarea id=plain></textarea>' }));
  await page.goto('https://qm.test/');
  let red = 0, total = 0;
  for (const [selName, sel] of Object.entries(SEL)) {
    for (const [modelName, model] of Object.entries(MODELS)) {
      const name = `${selName} × ${modelName}`;
      if (filter && !filter.test(name)) continue;
      total++;
      // 1. the selection → what the model is sent (real code)
      sandbox._activeSelectionText = sel.text; sandbox._activeSelectionHtml = sel.html; sandbox._activeSelectionHtmlText = sel.htmlText !== undefined ? sel.htmlText : sel.text;
      const forModel = sandbox.selectionForModel();
      sandbox._lastResultRich = forModel.rich;
      const command = tc.buildTransformCommand({ instruction: 'Lightly polish this text.', text: forModel.text, rich: forModel.rich });
      const sent = sentText(command);
      // 2. the model answers (stand-in) → read the answer (real code)
      const answer = process.env.QD_PROBE_NO_SERVER_UNDO ? model(sent) : require(path.join(D, '..', 'server/quickdotOutput')).undoAddedEscapes(model(sent), command).text;
      const read = tc.readTransformResult(answer);
      const result = sandbox.modelTextFor ? sandbox.modelTextFor(read.text, forModel.text) : read.text;
      // 3. the clipboard flavours (real code) → a real paste
      writes.length = 0;
      sandbox.writeResult(result);
      const w = writes[writes.length - 1];
      await page.evaluate(async ({ text, html }) => {
        const items = { 'text/plain': new Blob([text], { type: 'text/plain' }) };
        if (html) items['text/html'] = new Blob([html], { type: 'text/html' });
        await navigator.clipboard.write([new ClipboardItem(items)]);
        document.getElementById('rich').innerHTML = ''; document.getElementById('plain').value = '';
      }, w);
      await page.focus('#rich'); await page.keyboard.press('Control+V');
      await page.focus('#plain'); await page.keyboard.press('Control+V');
      const pasted = await page.evaluate(() => ({ rich: document.getElementById('rich').innerText, plain: document.getElementById('plain').value }));
      // 4. judge: the characters the person meant, no escape artefacts, nothing the source lacked
      const want = sig(visible(model(sentText(tc.buildTransformCommand({ instruction: '', text: forModel.text, rich: forModel.rich })))));
      const problems = [];
      for (const where of ['rich', 'plain']) {
        const got = sig(pasted[where]);
        for (const k of Object.keys(want)) if (got[k] !== want[k]) problems.push(`${where}: ${k} ${got[k]}≠${want[k]}`);
        const art = ARTEFACT.exec(pasted[where]);
        if (art) problems.push(`${where}: shows "${art[0]}"`);
      }
      // the model must also have been SENT the selection's characters
      const sentSig = sig(sent), selSig = sig(sel.text);
      if (sentSig.apos !== selSig.apos || sentSig.semi !== selSig.semi || sentSig.lt !== selSig.lt) problems.push(`sent: apos ${sentSig.apos}≠${selSig.apos}, semi ${sentSig.semi}≠${selSig.semi}, < ${sentSig.lt}≠${selSig.lt}`);
      const firstWord = (sel.text.match(/[A-Za-z]{3,}/) || [''])[0];
      if (firstWord && !sent.includes(firstWord)) problems.push(`sent: not this selection (no "${firstWord}")`);
      const sentArt = ARTEFACT.exec(sent);
      if (sentArt && !ARTEFACT.test(sel.text)) problems.push(`sent: "${sentArt[0]}"`);
      if (problems.length) {
        red++;
        console.log(`RED   ${name} [${forModel.rich ? 'rich' : 'plain'} paste]\n      ${problems.slice(0, 4).join(' | ')}\n      sent : ${JSON.stringify(sent.slice(0, 90))}\n      plain: ${JSON.stringify(pasted.plain.slice(0, 90))}`);
      } else {
        console.log(`green ${name} [${forModel.rich ? 'rich' : 'plain'} paste]`);
      }
    }
  }
  await browser.close();
  console.log(`\n${red} red of ${total}`);
  process.exit(red ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
