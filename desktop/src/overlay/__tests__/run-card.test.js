/**
 * The run card (ADR 0018, src/shared/run-card.js): one card per request that
 * does real work, replacing the step trail and the reminder / file / email
 * cards that used to pile into the strip one after another.
 *
 * The screen recording that started this showed four loaders in a row, the
 * model's name as a step, cards popping in mid-answer, every action said three
 * times and the email card covering the conversation. Each rule below pins
 * one of those.
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRunCard, buildConfirmRow, summarize, isShowableLabel, ACTION_ID } from '../../shared/run-card.js';
import { actionCard } from '../../shared/action-cards.js';

const src = (p) => readFileSync(resolve(__dirname, '../../../..', p), 'utf8');

beforeEach(() => { document.body.innerHTML = ''; });

describe('the head line', () => {
  it('never shows the model: "Using Gemini Flash…" is plumbing, not progress', () => {
    expect(isShowableLabel('Using Gemini Flash…')).toBe(false);
    expect(isShowableLabel('Making the PDF…')).toBe(true);
    const run = createRunCard({ label: 'Getting ready…' });
    run.head('Using Claude Sonnet…');
    expect(run.el.querySelector('.qmrun-txt').textContent).toBe('Getting ready…');
  });

  it('says what got done and what still waits when it finishes', () => {
    expect(summarize([{ state: 'done' }, { state: 'done' }, { state: 'wait' }], 2)).toEqual({ text: '2 done · 1 waiting for you', mode: 'needs' });
    expect(summarize([{ state: 'done' }, { state: 'fail' }], 0)).toEqual({ text: '1 done · 1 couldn’t be done', mode: 'done' });
    expect(summarize([], 3).text).toBe('Looked at 3 things');
    expect(summarize([{ state: 'cancel' }], 0).text).toBe('Done');
  });
});

describe('rows', () => {
  it('each thing appears ONCE: the real card replaces its placeholder in the same slot', () => {
    const run = createRunCard();
    run.action('w1', { state: 'run', kind: 'rem', title: 'Setting a reminder' });
    const slot = run.el.querySelector('.qmrun-acts').firstElementChild;
    const real = actionCard({ kind: 'rem', title: 'Talk to Ayub' });
    run.attach('w1', real);
    expect(run.el.querySelectorAll('.qmrun-acts > .qmrun-grow')).toHaveLength(1);
    expect(run.el.querySelector('.qmrun-acts').firstElementChild).toBe(slot);
    expect(slot.textContent).toContain('Talk to Ayub');
    expect(slot.textContent).not.toContain('Setting a reminder');
  });

  it('a late step event never downgrades a row that already holds its real card', () => {
    const run = createRunCard();
    run.attach('w3', actionCard({ kind: 'file', title: 'Meeting Summary.pdf' }));
    run.action('w3', { state: 'run', kind: 'file', title: 'Making the PDF' });
    expect(run.el.textContent).toContain('Meeting Summary.pdf');
    expect(run.el.textContent).not.toContain('Making the PDF');
  });

  it('grows in: every row sits in a zero-height slot that opens, never a swap of the list', () => {
    const run = createRunCard();
    run.read({ id: 's1', state: 'run', label: 'Looking through your meetings' });
    run.read({ id: 's1', state: 'done', label: 'Looking through your meetings', result: '4 meetings' });
    expect(run.el.querySelectorAll('.qmrun-readsin > .qmrun-grow')).toHaveLength(1);
    expect(run.el.querySelector('.qmst-res').textContent).toBe('4 meetings');
  });

  it('a placeholder that never got its card stops spinning when the request ends', () => {
    const run = createRunCard();
    run.action('w2', { state: 'run', kind: 'note', title: 'Saving a note' });
    run.finish();
    expect(run.el.querySelector('.qmac-spin')).toBe(null);
    expect(run.el.textContent).toContain('Not done');
  });

  it('finishing folds the lookups into the head line; the chevron reopens them', () => {
    const run = createRunCard();
    run.read({ id: 's1', state: 'done', label: 'Read a meeting', result: '49 min' });
    run.attach('w1', actionCard({ kind: 'rem', title: 'Talk to Ayub' }));
    run.finish();
    const reads = run.el.querySelector('.qmrun-reads');
    expect(reads.classList.contains('in')).toBe(false);
    const chev = run.el.querySelector('.qmrun-chev');
    expect(chev.hidden).toBe(false);
    chev.click();
    expect(reads.classList.contains('in')).toBe(true);
    expect(run.el.querySelector('.qmrun-txt').textContent).toBe('1 done');
  });

  it('one thing and no lookups is just the row: no head line', () => {
    const run = createRunCard();
    run.attach('w1', actionCard({ kind: 'rem', title: 'Talk to Ayub' }));
    expect(run.el.classList.contains('qmrun--solo')).toBe(true);
  });

  it('uses the server write-step ids, so both sides agree on the order', () => {
    expect(ACTION_ID).toEqual({ reminder: 'w1', note: 'w2', file: 'w3', email: 'w4', event: 'w4' });
    expect(src('server/routes/ai.js')).toMatch(/const _WS_ID = \{ reminder: 'w1', note: 'w2', file: 'w3', email: 'w4', event: 'w4' \};/);
  });
});

describe('the email waits in its own row', () => {
  const ACTION = { type: 'send_email', provider: 'google', to: 'ayoub@gmail.com', subject: 'Summary', body: 'Hi <b>Ayub</b>', attachment: 'Meeting Summary.pdf' };

  it('is one line with Review and Send; Review opens it in place (escaped)', () => {
    const row = buildConfirmRow(ACTION, { execute: vi.fn() });
    document.body.appendChild(row);
    expect(row.querySelector('.qmac-ctitle').textContent).toBe('Email to Ayoub');
    const [review, send] = row.querySelectorAll('.qmac-cact .qmac-btn');
    expect(review.textContent).toBe('Review');
    expect(send.textContent).toBe('Send');
    review.click();
    expect(row.querySelector('.qmrun-more').classList.contains('in')).toBe(true);
    expect(row.querySelector('.qmac-quote').innerHTML).toContain('&lt;b&gt;Ayub&lt;/b&gt;');
    expect(row.textContent).toContain('Meeting Summary.pdf');
  });

  it('Send runs the action with what was edited, then the row says it went', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    const onSettle = vi.fn();
    const row = buildConfirmRow(ACTION, { execute, onSettle });
    document.body.appendChild(row);
    row.querySelector('.qmac-cact .qmac-btn').click();            // Review
    row.querySelector('[data-do="edit"]').click();
    row.querySelector('[data-f="subject"]').value = 'Yesterday';
    row.querySelector('.qmac-btn.qmac-pri').click();              // Send
    await new Promise((r) => setTimeout(r, 0));
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'send_email', to: 'ayoub@gmail.com', subject: 'Yesterday' }));
    expect(onSettle).toHaveBeenCalledWith('done');
    expect(row.querySelector('.qmac-ctitle').textContent).toBe('Sent to Ayoub');
  });

  it('a failed send keeps the row and says why', async () => {
    const row = buildConfirmRow(ACTION, { execute: vi.fn().mockResolvedValue({ ok: false, error: 'Google said no' }) });
    document.body.appendChild(row);
    row.querySelector('.qmac-btn.qmac-pri').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(row.textContent).toContain('Google said no');
    expect(row.querySelector('.qmac-btn.qmac-pri').textContent).toBe('Try again');
  });

  it('Don’t send settles it without running anything', () => {
    const execute = vi.fn();
    const row = buildConfirmRow(ACTION, { execute });
    document.body.appendChild(row);
    row.querySelector('.qmac-cact .qmac-btn').click();
    row.querySelector('[data-do="cancel"]').click();
    expect(execute).not.toHaveBeenCalled();
    expect(row.textContent).toContain('Not sent');
  });
});

describe('wiring, in both windows', () => {
  const strip = src('desktop/src/strip/conv-renderer.js');
  const stripIpc = src('desktop/src/strip/ipc-handlers.js');
  const ov = src('desktop/src/overlay/ipc-handlers.js');

  it('steps feed the run card, not the old trail', () => {
    expect(strip).toMatch(/export function onStreamStep\(step\) \{/);
    expect(strip).toMatch(/run\.read\(step\);/);
    expect(ov).toMatch(/run\.read\(step\);/);
    expect(strip).not.toMatch(/renderTrail\(/);
    expect(ov).not.toMatch(/renderTrail\(/);
  });

  it('what the answer makes is announced as a row while it streams, not a card in the text', () => {
    expect(strip).toMatch(/if \(_streamHasMarker\) _announceFromMarkers\(text\);/);
    expect(ov).toMatch(/if \(_streamHasMarker\) _ovAnnounce\(_currentAiFullText\);/);
    expect(strip).not.toMatch(/qmac-proc-rem|qmac-proc-file|qmac-proc-note/);
    expect(ov).not.toMatch(/qmac-proc-rem|qmac-proc-file|qmac-proc-note/);
  });

  it('a card created after the answer began goes BELOW it, so nothing being read moves', () => {
    expect(strip).toMatch(/if \(_firstChunkReceived\) bubble\.parentNode\.insertBefore\(_run\.el, bubble\.nextSibling\);/);
    expect(ov).toMatch(/else if \(aiDiv && aiDiv\.parentNode\) aiDiv\.parentNode\.insertBefore\(wrap, aiDiv\.nextSibling\);/);
  });

  it('the reminder, note and file land in their rows at the end', () => {
    expect(strip).toMatch(/_place\('w1', _buildReminderCard\(_reminderData, \{ live: true \}\)\);/);
    expect(strip).toMatch(/_place\('w3', buildFileCard\(_ready\)\);/);
    expect(ov).toMatch(/if \(_run\) _run\.attach\('w1', rc\);/);
    expect(ov).toMatch(/if \(_run\) _run\.attach\('w3', card\);/);
  });

  it('the email is a row, not the card docked over the conversation', () => {
    expect(stripIpc).toMatch(/if \(!attachConfirmRow\(action, _executeAction\)\) showActionCard\(action\);/);
    expect(ov).toMatch(/run\.attach\('w4', row, 'wait'\);/);
  });

  it('the strip docks a bar above the input while a waiting row is out of view', () => {
    expect(src('desktop/mini-strip.html')).toMatch(/id="runDock"/);
    expect(strip).toMatch(/convThread\.addEventListener\('scroll', \(\) => \{\n\s*_updateRunDock\(\);/);
  });

  it('blocks are read from the raw text: stripping first hid every live reminder and note card', () => {
    expect(strip).toMatch(/const _raw = normalizeControlMarkers\(String\(streamText \|\| ''\)\);\n[\s\S]{0,900}?\n\s*let snapshotText = stripControlBlocks\(_raw\);/);
    // Cards come from the raw text, all of it or, for a continued answer, the
    // part after the first half (whose cards are already drawn: answer-cut.test.js).
    expect(strip).toMatch(/const _cardsSrc = _cardsFrom \? _raw\.slice\(_cardsFrom\) : _raw;/);
    expect(strip).toMatch(/const _reminderMatch = _cardsSrc\.match\(/);
    expect(strip).toMatch(/const _noteBlocksText = NOTE_BLOCK_RE\.test\(_cardsSrc\) \? _cardsSrc : null;/);
    expect(strip).toMatch(/const _histRaw = normalizeControlMarkers\(String\(aiText \|\| ''\)\);/);
  });

  it('the reminder button in a run card undoes it', () => {
    for (const f of [strip, ov]) expect(f).toMatch(/cardButton\(\{ label: inRun \? 'Undo' : 'Dismiss', variant: 'gh' \}\)/);
  });
});

describe('sending a long message in the strip', () => {
  const strip = src('desktop/src/strip/conv-renderer.js');
  it('draws no skeleton bars: the status line alone says it is working', () => {
    expect(strip).not.toMatch(/conv-skel-line/);
  });
  it('collapses a long message to its first lines, with Show more', () => {
    expect(strip).toMatch(/const USER_CLAMP_LINES = 6;/);
    expect(strip).toMatch(/uBubble\.appendChild\(_userTextEl\(userText\)\);/);
    expect(strip).toMatch(/convThread\.appendChild\(wrap\);\n\s*_clampLongUser\(wrap\.querySelector\('\.conv-user-text'\)\);\n\s*setStreamingBubbleEl\(aBubble\);/);
    expect(src('desktop/css/strip/05-result.css')).toMatch(/\.conv-user-text--clamp \{ display: -webkit-box; -webkit-line-clamp: 6;/);
  });
  it('pins low enough that the reply’s status line is on screen', () => {
    expect(strip).toMatch(/_pinnedTop = Math\.max\(_pinnedTop, Math\.round\(uBottom \+ 72 - convThread\.clientHeight\)\);/);
  });
});
