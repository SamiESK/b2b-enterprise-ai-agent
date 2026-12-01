import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 2026-10-11, a Google Doc open in Safari, QuickMind Assistant on:
//   "In this document, I want you to mark everything done."  → a PDF copy.
//   "I'm talking about in this document … actually change the text over here."
//      → "I can't directly edit the text in your Google Docs document, but I can
//         create a new version of the document, like a PDF…" — and a PDF.
// Nobody asked for a file. The second one was forced: the file-promise
// detector read that OFFER as a promise it had to keep.
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { editsWhatsOnScreen } = require_(path.resolve(SERVER, 'screenEditIntent.js'));
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');
const ENGINE = readFileSync(path.resolve(SERVER, 'actionEngine.js'), 'utf8');

const TURN4 = "In this document, I want you to mark everything done. I've pretty much done all the features.";
const TURN5 = "I'm talking about in this document. Use the buddy and, you know, I want you to actually change the text over here.";
const OFFER = "I can't directly edit the text in your Google Docs document, but I can create a new version of the document, like a PDF or Word file, with the changes you'd like.";

describe('changing what is on screen is not a file request', () => {
  it('the two commands from that conversation', () => {
    expect(editsWhatsOnScreen(TURN4)).toBe(true);
    expect(editsWhatsOnScreen(TURN5)).toBe(true);
  });

  it('other ways of saying it', () => {
    for (const c of ['fix the typos on this page', 'update the doc I have open with the new dates',
      'check off everything in this checklist', 'change the title here', 'delete the last paragraph of this email draft']) {
      expect(editsWhatsOnScreen(c), c).toBe(true);
    }
  });

  it('a file the user names is still made', () => {
    for (const c of ['make a PDF of this document', 'export this doc as a word document', 'save this as a pdf',
      'turn this page into a spreadsheet file', 'create a new document with these changes', 'give me a downloadable copy of this page']) {
      expect(editsWhatsOnScreen(c), c).toBe(false);
    }
  });

  it('questions, follow-ups to a generated file, and other asks are left alone', () => {
    for (const c of ['what does this document say?', 'summarize this page', 'add a grid and color code it',
      'write me a cover letter', 'Open my text edit and type in the word test.', 'send a message to Sam']) {
      expect(editsWhatsOnScreen(c), c).toBe(false);
    }
  });
});

describe('the route makes no file for it', () => {
  it('neither the reply\'s own [FILE] block nor a forced one', () => {
    const at = AI.indexOf('const _screenEdit = ');
    expect(at).toBeGreaterThan(-1);
    expect(AI.slice(at, at + 200)).toMatch(/!_editDocMode && require\('\.\.\/screenEditIntent'\)\.editsWhatsOnScreen\(command\)/);
    expect(AI).toMatch(/const _rawFileJson = _screenEdit \? null : _extractFileJson\(fullResponse\);/);
    expect(AI).toMatch(/if \(!_fileSpec && !_screenEdit && !_continuing\) \{/);
    // An attached document the user asked to edit still comes back as a file.
    expect(AI).toMatch(/const _editDocMode = /);
  });

  it('an offer is not a promise: "I can create…" forces nothing', () => {
    expect(AI).toMatch(/new RegExp\(`\\\\bi\(\?:'m\| am\|'ll\| will\|'ve\| have\)\\\\b/);
    expect(AI).not.toMatch(/'ve\| have\| can\| could\| would\)/);
    // The route's promise test, as it reads now, against that reply.
    const nouns = 'pdf|docx?|word|spreadsheet|excel|sheet|workbook|xlsx?|csv|document|report|resume|letter|file';
    const promise = new RegExp(`\\bi(?:'m| am|'ll| will|'ve| have)\\b[^.?!\\n]{0,60}\\b(?:re-?generat|regenerat|recreat|re-?creat|generat|creat|rebuild|re-?build|remak|re-?mak|updat|produc|export|add)\\w*[^.?!\\n]{0,40}\\b(?:${nouns})\\b`, 'i');
    expect(promise.test(OFFER)).toBe(false);
    expect(promise.test("I'm regenerating the PDF now.")).toBe(true);
    expect(promise.test("I'll create the Word document with those changes.")).toBe(true);
  });

  it('the model is told so, in the live prompt', () => {
    expect((ENGINE.match(/A FILE ONLY WHEN ONE IS ASKED FOR/g) || []).length).toBe(1);
    expect(ENGINE).toMatch(/OPEN ON THEIR SCREEN \(a Google Doc or Sheet, a page, an email, any app\) is NOT a request for a file/);
    // A CSV is a file too: "add a total row to this sheet" came back as one
    // (the full live scorecard, 2026-11-03). So is a Markdown file (2026-11-08).
    expect(ENGINE).toMatch(/never answer it with a file of any kind \(CSV, Excel, PDF, Word, Markdown\)/);
    expect(ENGINE).toMatch(/When the user ATTACHES a file to edit \(not one open on their screen\)/);
  });
});
