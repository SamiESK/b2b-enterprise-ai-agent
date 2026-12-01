import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { renderMarkdown, renderReply } from '../../shared/markdown.js';
import { draftPasteResult, expectDraftPaste, setDraftTarget, draftRecipient, pasteTargetLabel, emailLink, plainMessage } from '../../shared/draft-card.js';
import { pasteTextFor } from '../../shared/markers.js';

// ── A DRAFT: ITS OWN CARD, AND THE ONLY THING PASTED ─────────────────────────
//
// ADR 0039, from the user (2026-11-04): a reply said "It seems like the rule
// we created was a bit too specific… If that sounds good, here is the
// corrected draft" and then the email. "I want to copy that email. I don't
// want to copy everything … I should have a separate copy button for that
// email", and "it should have just pasted that email". A paste was the whole
// reply or nothing, so it was nothing.
//
// The model puts the message between [DRAFT] and [/DRAFT] when it says
// anything else; the paste sends the draft alone. The card is the one the
// user put together from the designs ("a combination of 2, 3 and 5"): who it
// is to, the message and Copy; versions in one card with a switch; and a
// green foot once the reply's automatic paste landed (shared/draft-card.js).
// Its own "Paste into Gmail" was taken out the same day ("remove that paste
// to claude button and logic"). Measured on the real strip page by
// scripts/strip-draft-probe.js.

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = path.resolve(SRC, '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const EMAIL = 'Hi ReelHunter,\n\nThis login was indeed authorized, and no further action is required.\n\nRegards,\nSami Eskirjeh';
const MIXED = `Got it. I changed your rule so every email ends with "Regards, Sami Eskirjeh".\n\n[DRAFT]\n${EMAIL}\n[/DRAFT]`;
// Each paste test has its own message: what was pasted is remembered by its
// text for the life of the page, as a strip's is.
const mail = (n) => `Hi Dana,\n\nThursday at ${n} works for me.\n\nRegards,\nSami Eskirjeh`;
const reply = (body) => `Done.\n\n[DRAFT]\n${body}\n[/DRAFT]`;
const FORMAL = (n) => `Hi Dana,\n\nThursday at ${n} suits me well.\n\nRegards,\nSami Eskirjeh`;
const FRIENDLY = (n) => `Hey Dana,\n\nThursday at ${n} works great!\n\nRegards,\nSami Eskirjeh`;
const versions = (n) => `Two ways to say it.\n\n**Formal:**\n\n[DRAFT]\n${FORMAL(n)}\n[/DRAFT]\n\nFriendly:\n\n[DRAFT]\n${FRIENDLY(n)}\n[/DRAFT]`;

const render = (md) => { const div = document.createElement('div'); div.innerHTML = renderMarkdown(md); return div; };

describe('the card', () => {
  it('the draft is a card holding the message, the conversation outside it', () => {
    const div = render(MIXED);
    const card = div.querySelector('.qm-draft');
    expect(card).toBeTruthy();
    expect(card.getAttribute('data-draft')).toBe(EMAIL);
    expect(card.querySelector('.qm-draft-body').textContent).toContain('This login was indeed authorized');
    const outside = div.cloneNode(true);
    outside.querySelector('.qm-draft').remove();
    expect(outside.textContent).toContain('I changed your rule');
    expect(outside.textContent).not.toContain('authorized');
    expect(div.textContent).not.toMatch(/\[\/?DRAFT\]/);
  });

  it('it looks like the message about to go out: who it is to, the message, then Copy', () => {
    const card = render(MIXED).querySelector('.qm-draft');
    expect(card.firstElementChild.className).toBe('qm-draft-head');
    expect(card.querySelector('.qm-draft-to').textContent).toBe('To ReelHunter');
    expect(card.querySelector('.qm-draft-avatar').textContent).toBe('R');
    expect(card.querySelector('.qm-draft-ready .qm-draft-copy').textContent).toBe('Copy');
    // No Paste, and no app named: a card never pastes (2026-11-04).
    expect(card.querySelector('.qm-draft-paste')).toBe(null);
    expect(card.querySelector('.qm-draft-where')).toBe(null);
    // No blank-line <br> above or below the card: its margin spaces it.
    expect(renderMarkdown(MIXED)).not.toMatch(/<br><div class="qm-draft|<\/div><br>$/);
  });

  it('who it is to comes from the greeting; anything else is a "Draft"', () => {
    expect(draftRecipient(EMAIL)).toBe('ReelHunter');
    expect(draftRecipient('Dear Ms. Lee,\n\nThank you.')).toBe('Ms. Lee');
    expect(draftRecipient('Good morning Sarah,\n\nHere it is.')).toBe('Sarah');
    expect(draftRecipient('Hey team,\n\nShipping today.')).toBe('');
    expect(draftRecipient('Hi Sam, thanks for the update.')).toBe('');
    expect(draftRecipient('Sounds good, see you at 3!')).toBe('');
    const card = render('Sure.\n\n[DRAFT]\nSounds good, see you at 3!\n[/DRAFT]').querySelector('.qm-draft');
    expect(card.querySelector('.qm-draft-to').textContent).toBe('Draft');
    expect(card.querySelector('.qm-draft-avatar').classList.contains('anon')).toBe(true);
  });

  it('where a paste went: the app behind the strip, by the name its window gives', () => {
    expect(pasteTargetLabel({ displayName: 'Inbox (3) - sami@example.com - Gmail', name: 'Google Chrome' })).toBe('Gmail');
    expect(pasteTargetLabel({ displayName: 'Inbox (3) - sami@example.com - Gmail - Google Chrome' })).toBe('Gmail');
    expect(pasteTargetLabel({ displayName: '(3) Feed | LinkedIn', name: 'Safari' })).toBe('LinkedIn');
    expect(pasteTargetLabel({ displayName: 'Report - Word' })).toBe('Word');
    expect(pasteTargetLabel({ displayName: 'WhatsApp', name: 'WhatsApp' })).toBe('WhatsApp');
    // A page title alone names a page, not a place: the browser it is in.
    expect(pasteTargetLabel({ displayName: 'ChatGPT', name: 'Google Chrome' })).toBe('Google Chrome');
    expect(pasteTargetLabel(null)).toBe('');
  });

  // "Hi ReelHunter," / gap / paragraph / gap / "Regards," / gap / name: the
  // reply renderer gave every line a paragraph and every blank line a <br>.
  it('spaced as an email: a paragraph per blank line, "Regards," over the name', () => {
    const ps = [...render(MIXED).querySelectorAll('.qm-draft-body > p')];
    expect(ps.map((p) => p.innerHTML)).toEqual([
      'Hi ReelHunter,',
      'This login was indeed authorized, and no further action is required.',
      'Regards,<br>Sami Eskirjeh',
    ]);
  });

  it('inside the email, bold and links still render, a list is still a list, a fence still code', () => {
    let body = render('Here.\n[DRAFT]\nHi Marco,\n\nThe **new** times:\n- Monday 3pm\n- Tuesday 10am\n\nSee [the doc](https://example.com).\n\nThanks,\nSami\n[/DRAFT]').querySelector('.qm-draft-body');
    expect(body.querySelector('strong').textContent).toBe('new');
    expect([...body.querySelectorAll('ul > li')].map((li) => li.textContent)).toEqual(['Monday 3pm', 'Tuesday 10am']);
    expect(body.querySelector('a').getAttribute('href')).toBe('https://example.com');
    expect(body.lastElementChild.innerHTML).toBe('Thanks,<br>Sami');
    body = render('[DRAFT]\nRun this:\n\n```\nnpm ci\n\nnpm test\n```\n[/DRAFT]').querySelector('.qm-draft-body');
    expect(body.querySelector('pre code').textContent).toBe('npm ci\n\nnpm test');
  });

  it('a draft still streaming is a card already', () => {
    const div = render('Here you go.\n\n[DRAFT]\nHi Sam,\n\nThursday at');
    expect(div.querySelectorAll('.qm-draft')).toHaveLength(1);
    expect(div.querySelector('.qm-draft').getAttribute('data-draft')).toBe('Hi Sam,\n\nThursday at');
  });

  it('what the card holds cannot break out of its attribute', () => {
    const div = render('[DRAFT]\nSay "hi" & <b>bye</b>\n[/DRAFT]');
    expect(div.querySelector('.qm-draft').getAttribute('data-draft')).toBe('Say "hi" & <b>bye</b>');
    expect(div.querySelector('.qm-draft-body b')).toBe(null);
  });

  it('a reply with no draft renders as it always did', () => {
    expect(renderMarkdown('Just **text**.')).toBe('<p>Just <strong>text</strong>.</p>');
  });

  it('one listener for every card, and the look in one sheet', () => {
    const card = read('src/shared/draft-card.js');
    expect(card).toMatch(/document\.addEventListener\('click', \(e\) => \{[\s\S]{0,1200}closest\('\.qm-draft-tab, \.qm-draft-copy, \.qm-draft-gmail, \.qm-draft-more'\)/);
    expect(card).not.toMatch(/qm-draft-paste|replaceSelection\(/);
    expect(card).toMatch(/window\.stripAPI\.copyToClipboard\(text\)[\s\S]{0,120}window\.electronAPI\.copyToClipboard\(text\)/);
    expect(read('src/shared/markdown.js')).toMatch(/if \(hasDraft\(raw\)\) return draftCardsHtml\(splitDrafts\(raw\), _renderMarkdown, _draftBody\);/);
    const css = read('css/action-cards.css');
    expect(css).toMatch(/\.qm-draft \{/);
    expect(css).toMatch(/\.qm-draft\.is-pasted \.qm-draft-ready \{ display: none; \}/);
    expect(css).toMatch(/\.qm-draft\.is-pasted \.qm-draft-done \{ display: flex; \}/);
    // Nothing whole to copy, paste or choose while the reply is still being written.
    expect(css).toMatch(/\.streaming \.qm-draft-foot \{ opacity: 0; pointer-events: none; \}/);
  });
});

describe('versions to choose from: one card, a switch', () => {
  afterEach(() => { delete window.stripAPI; document.body.innerHTML = ''; });

  it('drafts with only their labels between them are one card, the labels on the switch', () => {
    const div = render(versions(1));
    const cards = div.querySelectorAll('.qm-draft');
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect([...card.querySelectorAll('.qm-draft-tab')].map((t) => t.textContent)).toEqual(['Formal', 'Friendly']);
    expect(card.querySelector('.qm-draft-tab.on').textContent).toBe('Formal');
    expect(card.querySelector('.qm-draft-note').textContent).toBe('2 versions');
    expect(card.getAttribute('data-draft')).toBe(FORMAL(1));
    const bodies = card.querySelectorAll('.qm-draft-body');
    expect(bodies[0].hidden).toBe(false);
    expect(bodies[1].hidden).toBe(true);
    // The label lines are the switch's now; the sentence before them stays.
    expect(div.textContent).toContain('Two ways to say it.');
    expect(div.textContent).not.toMatch(/Formal:|Friendly:/);
  });

  it('versions with no labels are "Version 1", "Version 2"', () => {
    const card = render('[DRAFT]\nA\n[/DRAFT]\n[DRAFT]\nB\n[/DRAFT]').querySelector('.qm-draft');
    expect([...card.querySelectorAll('.qm-draft-tab')].map((t) => t.textContent)).toEqual(['Version 1', 'Version 2']);
  });

  it('a sentence between two drafts keeps them apart; a lone draft keeps the line before it', () => {
    expect(render('[DRAFT]\nA\n[/DRAFT]\n\nAnd here is the Slack message for Amy:\n\n[DRAFT]\nB\n[/DRAFT]').querySelectorAll('.qm-draft')).toHaveLength(2);
    const lone = render('Here it is:\n\n[DRAFT]\nA\n[/DRAFT]');
    expect(lone.querySelector('.qm-draft-switch')).toBe(null);
    expect(lone.textContent).toContain('Here it is:');
  });

  it('a version still being written is folded in only once it is whole', () => {
    expect(render('Formal:\n[DRAFT]\nA\n[/DRAFT]\nFriendly:\n[DRAFT]\nB').querySelectorAll('.qm-draft')).toHaveLength(2);
  });

  it('the switch shows the other version, and Copy takes the one showing', () => {
    window.stripAPI = { replaceSelection: vi.fn(), copyToClipboard: vi.fn() };
    document.body.innerHTML = renderMarkdown(versions(2));
    const card = document.querySelector('.qm-draft');
    card.querySelectorAll('.qm-draft-tab')[1].click();
    expect(card.getAttribute('data-draft')).toBe(FRIENDLY(2));
    expect(card.querySelectorAll('.qm-draft-body')[0].hidden).toBe(true);
    expect(card.querySelectorAll('.qm-draft-body')[1].hidden).toBe(false);
    expect(card.querySelector('.qm-draft-tab.on').textContent).toBe('Friendly');
    card.querySelector('.qm-draft-ready .qm-draft-copy').click();
    expect(window.stripAPI.copyToClipboard).toHaveBeenCalledWith(FRIENDLY(2));
  });

  it('two versions are never pasted by themselves', () => {
    expect(pasteTextFor(versions(3))).toBe(null);
  });
});

// 2026-11-04, from the user, after a card in the strip offered "Paste into
// Claude" (the app that happened to be behind it): "remove that paste to
// claude button and logic. its gonna cause issues and i dont want it
// anymore." A card has Copy (and a new email's Send via Gmail), and nothing
// on it pastes. The reply's own automatic paste is unchanged, and its card
// still says when that landed.
describe('no Paste on a card; what the automatic paste did', () => {
  afterEach(() => { setDraftTarget(''); delete window.stripAPI; document.body.innerHTML = ''; });
  const mount = (md) => { document.body.innerHTML = renderMarkdown(md); return document.querySelector('.qm-draft'); };
  const strip = () => { window.stripAPI = { replaceSelection: vi.fn(), copyToClipboard: vi.fn() }; };

  it('in the strip with an app behind it: Copy, no Paste, the app named nowhere, and no button pastes', () => {
    strip();
    setDraftTarget('Claude');
    const card = mount(reply(mail(1)));
    expect(card.querySelector('.qm-draft-paste')).toBe(null);
    expect(card.querySelector('.qm-draft-where')).toBe(null);
    expect(card.textContent).not.toMatch(/Claude|Paste into|Paste again|Paste this/);
    expect(card.querySelector('.qm-draft-head').textContent).toBe('DTo Dana');
    expect([...card.querySelectorAll('.qm-draft-ready button')].map((b) => b.textContent)).toEqual(['Copy']);
    card.querySelectorAll('button').forEach((b) => b.click());
    expect(window.stripAPI.replaceSelection).not.toHaveBeenCalled();
    expect(window.stripAPI.copyToClipboard).toHaveBeenCalledWith(mail(1));
  });

  it('versions: the switch and Copy, no Paste', () => {
    strip();
    setDraftTarget('Gmail');
    const card = mount(versions(2));
    expect(card.querySelector('.qm-draft-paste')).toBe(null);
    expect(card.textContent).not.toMatch(/Paste|Gmail/);
    card.querySelectorAll('button').forEach((b) => b.click());
    expect(window.stripAPI.replaceSelection).not.toHaveBeenCalled();
  });

  it('the automatic paste turns its card green, with Copy only; drawn again, it still says so', () => {
    strip();
    const card = mount(reply(mail(7)));
    expectDraftPaste(mail(7), 'Gmail');
    draftPasteResult({ pasted: true });
    expect(card.classList.contains('is-pasted')).toBe(true);
    expect(card.querySelector('.qm-draft-status-text').textContent).toBe('Pasted into Gmail');
    expect(card.querySelector('.qm-draft-when').textContent).toBe('· just now');
    expect([...card.querySelectorAll('.qm-draft-done button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Copy']);
    card.querySelector('.qm-draft-done .qm-draft-copy').click();
    expect(window.stripAPI.copyToClipboard).toHaveBeenCalledWith(mail(7));
    expect(window.stripAPI.replaceSelection).not.toHaveBeenCalled();
    const again = mount(reply(mail(7)));
    expect(again.classList.contains('is-pasted')).toBe(true);
    expect(again.querySelector('.qm-draft-status-text').textContent).toBe('Pasted into Gmail');
  });

  it('an automatic paste that did not land leaves the card ready, and copies nothing itself', () => {
    strip();
    const card = mount(reply(mail(8)));
    expectDraftPaste(mail(8), 'Gmail');
    draftPasteResult({ pasted: false });
    expect(card.classList.contains('is-pasted')).toBe(false);
    expect(window.stripAPI.copyToClipboard).not.toHaveBeenCalled();
  });

  it('an answer from main with no paste expected changes nothing', () => {
    strip();
    const card = mount(reply(mail(10)));
    draftPasteResult({ pasted: true });
    expect(card.classList.contains('is-pasted')).toBe(false);
  });

  it('versions are never pasted, so their card never turns green', () => {
    strip();
    const card = mount(versions(4));
    expectDraftPaste(FORMAL(4), 'Gmail');
    draftPasteResult({ pasted: true });
    expect(card.classList.contains('is-pasted')).toBe(false);
    expect(card.querySelector('.qm-draft-done')).toBe(null);
  });

  it('the main window has no green foot: nothing pastes from it', () => {
    expect(mount(reply(mail(12))).querySelector('.qm-draft-done')).toBe(null);
  });
});

describe('the paste', () => {
  it('sends the draft alone, never the conversation around it', () => {
    expect(pasteTextFor(MIXED)).toBe(EMAIL);
  });

  it('a reply that is only the message pastes whole, as before, and never a control block', () => {
    expect(pasteTextFor(EMAIL)).toBe(EMAIL);
    expect(pasteTextFor('Tell Bob yes.\n[REMINDER]{"title":"Snacks"}[/REMINDER]')).toBe('Tell Bob yes.');
    expect(pasteTextFor('Done.\n[REMINDER]{"title":"x"}[/REMINDER]\n[DRAFT]\nI\'m in!\n[/DRAFT]')).toBe("I'm in!");
  });

  it('two versions to choose from paste nothing', () => {
    expect(pasteTextFor('[DRAFT]\nA\n[/DRAFT]\n[DRAFT]\nB\n[/DRAFT]')).toBe(null);
  });

  it('the strip pastes through it, at the end of a stream and for a prefilled answer, marked as an answer, its card told first', () => {
    const ipc = read('src/strip/ipc-handlers.js');
    expect(ipc).toMatch(/import \{ pasteTextFor \} from '\.\.\/shared\/markers\.js';/);
    expect(ipc).toMatch(/import \{ draftPasteResult, expectDraftPaste, draftTarget \} from '\.\.\/shared\/draft-card\.js';/);
    // A prefilled answer pastes when asked; a streamed one too, unless it was
    // cut at its length limit (it pastes whole once continued: answer-cut.test.js).
    expect(ipc.match(/const _pasteText = paste \? pasteTextFor\(result\) : null;/g) || []).toHaveLength(1);
    expect(ipc.match(/const _pasteText = \(_wantsPaste && !cut\) \? pasteTextFor\(result\) : null;/g) || []).toHaveLength(1);
    expect(ipc.match(/window\.stripAPI\.replaceSelection\(_pasteText, \{ fromAnswer: true \}\);/g) || []).toHaveLength(2);
    // The card is told it is coming before the paste is sent, with where it goes.
    expect(ipc).toMatch(/_turnPasteTo = draftTarget\(\);/);
    expect(ipc).toMatch(/if \(hasDraft\(result\)\) expectDraftPaste\(_pasteText, _turnPasteTo\);\s*window\.stripAPI\.replaceSelection\(_pasteText, \{ fromAnswer: true \}\);/);
    expect(ipc).toMatch(/if \(hasDraft\(result\)\) expectDraftPaste\(_pasteText, draftTarget\(\)\);\s*window\.stripAPI\.replaceSelection\(_pasteText, \{ fromAnswer: true \}\);/);
    // Main's answer goes to the card first, then always to the reply's own label.
    expect(ipc).toMatch(/onPasteResult\?\.\(\(res\) => \{\s*try \{ draftPasteResult\(res \|\| \{\}\); \} catch \{\}\s*try \{ window\._qm_setPasteLabel\?\.\(\(res \|\| \{\}\)\.pasted\); \} catch \{\}/);
    expect(read('preload-strip.js')).toMatch(/replaceSelection: \(text, opts\) => ipcRenderer\.send\("replace-selection", \{ text, fromAnswer: !!\(opts && opts\.fromAnswer\) \}\)/);
  });

  it('the app behind the strip names where the automatic paste went', () => {
    const ctx = read('src/strip/app-context.js');
    expect(ctx).toMatch(/import \{ setDraftTarget, pasteTargetLabel \} from '\.\.\/shared\/draft-card\.js';/);
    expect(ctx).toMatch(/currentFocusedId = newFocusedId;\s*appContextApps = newApps;\s*renderAppContext\(\);[\s\S]{0,200}setDraftTarget\(pasteTargetLabel\(focusedApp\)\)/);
  });

  it('typed into the strip, an answer pastes into the app behind it; anything else still never pastes into the strip', () => {
    const main = read('ipc/strip.js');
    const at = main.indexOf('ipcMain.on("replace-selection"');
    const h = main.slice(at, at + 3200);
    expect(h).toMatch(/const _behind = fromAnswer \? state\.lastFocusedApp : null;/);
    expect(h).toMatch(/if \(!_behind \|\| !\(_behind\.app \|\| _behind\.hwnd\)\) \{[\s\S]{0,260}return;\s*\}/);
    expect(h).toMatch(/state\.cmdOriginTarget = \{\s*hwnd: _behind\.hwnd \|\| null,/);
    // …before the origin is read, so the paste below targets it like a voice command's.
    expect(h.indexOf('state.cmdOriginTarget = {')).toBeLessThan(h.indexOf('const _origin ='));
  });
});

describe('the strip around it', () => {
  const conv = read('src/strip/conv-renderer.js');

  it('a draft still streaming stays whole in the live tail, never split into a card and loose text', () => {
    expect(conv).toMatch(/const _openDraft = stable\.lastIndexOf\('\[DRAFT\]'\);\s*if \(_openDraft !== -1 && stable\.indexOf\('\[\/DRAFT\]', _openDraft\) === -1\) \{\s*stable = stable\.slice\(0, _openDraft\);/);
  });

  it('a half-typed marker is hidden until it is whole', () => {
    expect(conv).toMatch(/'DRAFT', '\/DRAFT',\s*\];/);
  });

  it('no "Email" card around a reply that has a draft card', () => {
    expect(conv).toMatch(/export function detectArtifact\(text\) \{\s*if \(!text \|\| text\.length < 50\) return null;[\s\S]{0,400}if \(hasDraft\(text\) \|\| emailWithoutBlock\(text\)\) return null;/);
  });

  it('the whole-reply Copy, read aloud and the Home feed never carry the markers', () => {
    expect(conv).toMatch(/const getTextFn = \(\) => stripDraftMarkers\(getTextFnRaw\(\) \|\| ''\);/);
    expect(read('src/strip/tts.js')).toMatch(/\.replace\(\/\\\\\?\\\[\\\\\?\\\/\?DRAFT\\\\\?\\\]\/g, ' '\)/);
    expect(read('src/overlay/ipc-handlers.js')).toMatch(/entry\.result = stripDraftMarkers\(result\);/);
  });
});

// ── A NEW EMAIL: ITS SUBJECT, AND SEND VIA GMAIL ─────────────────────────────
//
// 2026-11-04, from the user, with Claude's card as the picture: "instead of a
// paste to gmail, it should be a Send via Gmail, and a drop down as seen to
// Open in Mail. And when i clicked on Send via Gmail, it would open a compose
// email tab like the image i sent you with the subject body etc. left for me to
// add the receipient." A new email's draft starts with "Subject: …"; its card
// shows it as a field and opens the email ready to send. A reply in its thread
// has no subject and keeps Paste. Measured on the real strip page by
// scripts/strip-draft-probe.js.
describe('a new email: Subject, Send via Gmail, and Open in Mail', () => {
  const PAYROLL_BODY = 'Hi Irene,\n\nI would like to switch from a biweekly to a monthly payroll schedule starting in January 2027.\n\nCould you let me know if this is possible?\n\nThank you,\nSami Eskirjeh';
  const PAYROLL = `Here is the email.\n\n[DRAFT]\nSubject: Request to Switch to Monthly Payroll – January 2027\n\n${PAYROLL_BODY}\n[/DRAFT]`;
  const mount = (md) => { document.body.innerHTML = renderMarkdown(md); return document.querySelector('.qm-draft'); };
  const strip = () => { window.stripAPI = { replaceSelection: vi.fn(), copyToClipboard: vi.fn(), openExternalUrl: vi.fn() }; };
  const opened = () => window.stripAPI.openExternalUrl.mock.calls.map((c) => c[0]);
  const query = (url) => Object.fromEntries(new URL(url.replace(/^mailto:/, 'https://x/')).searchParams);
  afterEach(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    setDraftTarget(''); delete window.stripAPI; delete window.electronAPI; document.body.innerHTML = '';
  });

  it('shows the subject as a field and the message below it, never "Subject:" in the message', () => {
    strip();
    const card = mount(PAYROLL);
    expect(card.classList.contains('is-email')).toBe(true);
    expect(card.querySelector('.qm-draft-subject-k').textContent).toBe('Subject:');
    expect(card.querySelector('.qm-draft-subject-v').textContent).toBe('Request to Switch to Monthly Payroll – January 2027');
    expect(card.querySelector('.qm-draft-body').textContent).not.toMatch(/Subject:/);
    expect(card.querySelector('.qm-draft-to').textContent).toBe('To Irene');
    expect(card.getAttribute('data-draft')).toBe(PAYROLL_BODY);
  });

  it('Copy and Send via Gmail with its ▾, and no Paste, even where there is an app behind', () => {
    strip();
    setDraftTarget('Gmail');
    const card = mount(PAYROLL);
    expect(card.querySelector('.qm-draft-ready .qm-draft-copy').textContent).toBe('Copy');
    expect(card.querySelector('.qm-draft-gmail').textContent).toBe('Send via Gmail');
    expect(card.querySelector('.qm-draft-gmail .i-gmail')).toBeTruthy();
    expect(card.querySelector('.qm-draft-more').getAttribute('aria-haspopup')).toBe('menu');
    expect(card.querySelector('.qm-draft-paste')).toBe(null);
    expect(card.querySelector('.qm-draft-done')).toBe(null);
    expect(card.querySelector('.qm-draft-where')).toBe(null);
  });

  it('Send via Gmail opens Gmail\'s compose page with the subject and message, To left empty', () => {
    strip();
    const card = mount(PAYROLL);
    card.querySelector('.qm-draft-gmail').click();
    expect(opened()).toHaveLength(1);
    const url = opened()[0];
    expect(url.startsWith('https://mail.google.com/mail/?view=cm&fs=1&')).toBe(true);
    const q = query(url);
    expect(q.su).toBe('Request to Switch to Monthly Payroll – January 2027');
    expect(q.body).toBe(PAYROLL_BODY);
    expect(q.to).toBe(undefined);
    expect(card.querySelector('.qm-draft-gmail span').textContent).toBe('Opened in Gmail');
  });

  it('the ▾ opens the menu: Send via Gmail and Open in Mail; Open in Mail starts a new message in the mail app', () => {
    strip();
    const card = mount(PAYROLL);
    const more = card.querySelector('.qm-draft-more');
    more.click();
    const menu = document.querySelector('.qm-draft-menu');
    expect(menu).toBeTruthy();
    expect(menu.parentElement).toBe(document.body);       // hangs from the page, not the clipped card
    expect([...menu.querySelectorAll('.qm-draft-menu-item')].map((b) => b.textContent)).toEqual(['Send via Gmail', 'Open in Mail']);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    menu.querySelectorAll('.qm-draft-menu-item')[1].click();
    expect(document.querySelector('.qm-draft-menu')).toBe(null);
    const url = opened()[0];
    expect(url.startsWith('mailto:?subject=')).toBe(true);
    const q = query(url);
    expect(q.subject).toBe('Request to Switch to Monthly Payroll – January 2027');
    expect(q.body).toBe(PAYROLL_BODY.replace(/\n/g, '\r\n'));   // mail apps want CRLF line ends
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });

  it('the menu\'s Send via Gmail is the button\'s; the ▾ again, Escape or a click elsewhere closes it', () => {
    strip();
    const card = mount(PAYROLL);
    const more = card.querySelector('.qm-draft-more');
    more.click();
    document.querySelectorAll('.qm-draft-menu-item')[0].click();
    expect(opened()[0]).toMatch(/^https:\/\/mail\.google\.com\/mail\/\?view=cm&fs=1&su=/);
    more.click();
    more.click();
    expect(document.querySelector('.qm-draft-menu')).toBe(null);
    more.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.qm-draft-menu')).toBe(null);
    more.click();
    document.body.click();
    expect(document.querySelector('.qm-draft-menu')).toBe(null);
    expect(opened()).toHaveLength(1);
  });

  it('the main window too, with nothing behind it to paste into', () => {
    window.electronAPI = { openExternalUrl: vi.fn(), copyToClipboard: vi.fn() };
    const card = mount(PAYROLL);
    expect(card.querySelector('.qm-draft-paste')).toBe(null);
    card.querySelector('.qm-draft-gmail').click();
    expect(window.electronAPI.openExternalUrl).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/mail\.google\.com\/mail\/\?view=cm&fs=1&su=Request/));
  });

  it('Copy takes the message alone, without its subject line', () => {
    strip();
    mount(PAYROLL).querySelector('.qm-draft-ready .qm-draft-copy').click();
    expect(window.stripAPI.copyToClipboard).toHaveBeenCalledWith(PAYROLL_BODY);
  });

  it('versions of a new email: the subject follows the version showing, and so does Send', () => {
    strip();
    const md = 'Two takes.\n\nFormal:\n\n[DRAFT]\nSubject: Payroll schedule change\n\nDear Irene,\n\nI request monthly payroll.\n[/DRAFT]\n\nShort:\n\n[DRAFT]\nSubject: Monthly payroll?\n\nHi Irene, can I move to monthly pay?\n[/DRAFT]';
    const card = mount(md);
    expect(card.querySelector('.qm-draft-subject-v').textContent).toBe('Payroll schedule change');
    card.querySelectorAll('.qm-draft-tab')[1].click();
    expect(card.querySelector('.qm-draft-subject-v').textContent).toBe('Monthly payroll?');
    card.querySelector('.qm-draft-gmail').click();
    expect(query(opened()[0]).su).toBe('Monthly payroll?');
    expect(query(opened()[0]).body).toBe('Hi Irene, can I move to monthly pay?');
  });

  it('a message too long for a link goes on the clipboard; the link carries the subject alone', () => {
    const long = 'word '.repeat(3000).trim();
    const link = emailLink('gmail', 'Long one', long);
    expect(link.messageCopied).toBe(true);
    expect(link.url).toBe('https://mail.google.com/mail/?view=cm&fs=1&su=Long%20one');
    expect(emailLink('mail', 'Long one', long).url).toBe('mailto:?subject=Long%20one');
    expect(emailLink('gmail', 'Short', 'Hi Sam').messageCopied).toBe(false);
    expect(emailLink('gmail', 'S', 'x'.repeat(100), 120).messageCopied).toBe(true);   // Windows' shorter limit, made small
    strip();
    const card = mount(`[DRAFT]\nSubject: Long one\n\n${long}\n[/DRAFT]`);
    card.querySelector('.qm-draft-gmail').click();
    expect(window.stripAPI.copyToClipboard).toHaveBeenCalledWith(long);
    expect(opened()[0]).toBe('https://mail.google.com/mail/?view=cm&fs=1&su=Long%20one');
    expect(card.querySelector('.qm-draft-gmail span').textContent).toBe('Message copied: paste it in');
  });

  it('the message goes as plain text: no markdown asterisks or brackets in Gmail or Mail', () => {
    expect(plainMessage('The **new** times, see [the doc](https://example.com) and *soon*.\n- Monday\n- Tuesday'))
      .toBe('The new times, see the doc (https://example.com) and soon.\n- Monday\n- Tuesday');
    expect(plainMessage('Link: [https://a.co](https://a.co)')).toBe('Link: https://a.co');
    expect(plainMessage('Use 2 * 3 * 4 and snake_case_name.')).toBe('Use 2 * 3 * 4 and snake_case_name.');
  });

  it('a reply in its thread has no subject and no Send via Gmail: Copy alone', () => {
    strip();
    setDraftTarget('Gmail');
    const card = mount(reply(mail(9)));
    expect(card.classList.contains('is-email')).toBe(false);
    expect(card.querySelector('.qm-draft-subject')).toBe(null);
    expect(card.querySelector('.qm-draft-gmail')).toBe(null);
    expect(card.querySelector('.qm-draft-paste')).toBe(null);
    expect([...card.querySelectorAll('.qm-draft-ready button')].map((b) => b.textContent)).toEqual(['Copy']);
  });

  // 2026-11-04 live run: replies in their thread came back with "Subject: Re:
  // …" (Flash-Lite 4 of 4, Flash 1 of 4). The line is the thread's: it goes,
  // and the card is a reply's.
  it('a reply carrying its thread\'s "Subject: Re: …" is a reply\'s card: no subject, no Send via Gmail, Copy without the line', () => {
    strip();
    const REPLY_BODY = 'Hi Sam,\n\nThursday at 3 works for me.\n\nCheers,\nJordan';
    const md = `[DRAFT]\nSubject: Re: Quick sync?\n\n${REPLY_BODY}\n[/DRAFT]`;
    const card = mount(md);
    expect(card.classList.contains('is-email')).toBe(false);
    expect(card.querySelector('.qm-draft-subject')).toBe(null);
    expect(card.querySelector('.qm-draft-gmail')).toBe(null);
    expect(card.querySelector('.qm-draft-to').textContent).toBe('To Sam');
    expect(card.querySelector('.qm-draft-body').textContent).not.toMatch(/Subject|Re:/);
    card.querySelector('.qm-draft-ready .qm-draft-copy').click();
    expect(window.stripAPI.copyToClipboard).toHaveBeenCalledWith(REPLY_BODY);
    expect(pasteTextFor(md)).toBe(REPLY_BODY);
  });

  it('a paste of a new email (the automatic one, with a compose open) leaves the subject out, and its card keeps its buttons', () => {
    strip();
    expect(pasteTextFor(PAYROLL)).toBe(PAYROLL_BODY);
    const card = mount(PAYROLL);
    expectDraftPaste(pasteTextFor(PAYROLL), 'Gmail');
    draftPasteResult({ pasted: true });
    expect(card.classList.contains('is-pasted')).toBe(false);
    expect(card.querySelector('.qm-draft-gmail')).toBeTruthy();
  });

  it('the menu counts as the strip, so the window never lets a click on it fall through', () => {
    // The list is src/strip/takes-mouse.js since 2026-11-07; strip-init asks it
    // on every move (behaviour: enterprise-screen-off.test.js).
    expect(read('src/strip/takes-mouse.js')).toMatch(/'\.qm-draft-menu',/);
    expect(read('src/strip/strip-init.js')).toMatch(/const onStrip = takesMouse\(el\);/);
    const css = read('css/action-cards.css');
    expect(css).toMatch(/\.qm-draft-menu \{\s*position: fixed;/);
    expect(css).toMatch(/\.qm-draft-subject\[hidden\] \{ display: none; \}/);
  });
});

// ── A NEW EMAIL WRITTEN WITHOUT ITS BLOCK ────────────────────────────────────
//
// 2026-11-04, the user's live scorecard run: asked for the payroll email, the
// answering model sometimes wrote it with its Subject line first and no [DRAFT]
// block, so it came out as plain text: no card, no Send via Gmail. A reply that
// is ONLY a new email (drafts.js emailWithoutBlock: Subject line, a blank line,
// the message) is now that email's card all the same, in every reply renderer.
// A saved note shaped like one stays a note: renderMarkdown is unchanged.
describe('a new email the model wrote without its block', () => {
  const BODY = 'Hi Irene,\n\nI would like to switch to a monthly payroll starting January 2027.\n\nThank you,\nSami Eskirjeh';
  const BARE = `Subject: Payroll Schedule Change Request\n\n${BODY}`;
  const mount = (html) => { document.body.innerHTML = html; return document.querySelector('.qm-draft'); };
  afterEach(() => { delete window.stripAPI; document.body.innerHTML = ''; });

  it('is the email\'s card: the subject as its field, the message, Send via Gmail', () => {
    window.stripAPI = { replaceSelection: vi.fn(), copyToClipboard: vi.fn(), openExternalUrl: vi.fn() };
    const card = mount(renderReply(BARE));
    expect(card).toBeTruthy();
    expect(card.classList.contains('is-email')).toBe(true);
    expect(card.querySelector('.qm-draft-subject-v').textContent).toBe('Payroll Schedule Change Request');
    expect(card.getAttribute('data-draft')).toBe(BODY);
    expect(card.querySelector('.qm-draft-body').textContent).not.toMatch(/Subject:/);
    card.querySelector('.qm-draft-gmail').click();
    const url = window.stripAPI.openExternalUrl.mock.calls[0][0];
    expect(new URL(url).searchParams.get('su')).toBe('Payroll Schedule Change Request');
    expect(new URL(url).searchParams.get('body')).toBe(BODY);
  });

  it('anything else renders as it always did', () => {
    expect(renderReply('Just **text**.')).toBe(renderMarkdown('Just **text**.'));
    // a line before it: the conversation and an email, not one email
    expect(mount(renderReply(`Here it is.\n\n${BARE}`))).toBe(null);
    // a subject quoted in an answer, not an email
    expect(mount(renderReply('Subject: Q3 results\nFrom: Bob\nThe numbers are in.'))).toBe(null);
    // with its block, the block's card, once
    const md = `Here it is.\n\n[DRAFT]\n${BARE}\n[/DRAFT]`;
    expect(renderReply(md)).toBe(renderMarkdown(md));
    expect(renderReply('')).toBe('');
  });

  it('a saved note shaped like an email stays a note', () => {
    expect(mount(renderMarkdown(BARE))).toBe(null);
  });

  it('every reply renderer uses it; the notes panel keeps renderMarkdown', () => {
    const conv = read('src/strip/conv-renderer.js');
    expect(conv).toMatch(/const _renderReply = renderReply;/);
    expect(conv).toMatch(/txt\.innerHTML = _renderReply\(_cleanAiText\);/);
    expect(conv).toMatch(/mdDiv\.innerHTML = _renderReply\(snapshotText\);/);
    expect(conv).toMatch(/export const _renderMarkdown = renderMarkdown;/);
    const overlay = read('src/overlay/ipc-handlers.js');
    expect(overlay).toMatch(/_currentAiBubble\.innerHTML = renderReply\(cleanText\);/);
    expect(overlay).toMatch(/bubble\.innerHTML = renderReply\(aiText\);/);
    expect(overlay).not.toMatch(/renderMarkdown\(/);
    expect(read('src/overlay/meetings.js')).toMatch(/el\._text\.innerHTML = renderReply\(text\);/);
    expect(read('src/strip/notes-panel.js')).not.toMatch(/renderReply/);
  });

  it('while it streams, it is one card that grows, never an "Email" card around the reply', () => {
    const conv = read('src/strip/conv-renderer.js');
    expect(conv).toMatch(/if \(stable && emailWithoutBlock\(text\)\) stable = '';\s*if \(stable !== node\._stableSrc\) \{\s*node\._stableEl\.innerHTML = _renderReply\(stable\);/);
    expect(conv).toMatch(/node\._tailEl\.innerHTML = _renderReply\(text\.slice\(stable\.length\)\);/);
    expect(conv).toMatch(/if \(hasDraft\(text\) \|\| emailWithoutBlock\(text\)\) return null;\s*if \(\/\^subject\\s\*:\/im\.test\(text\)\) return \{ type: 'email', label: 'Email' \};/);
  });
});
