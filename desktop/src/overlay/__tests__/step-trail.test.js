import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { applyStep, trailMode, lineLabel, foldedTitle, renderTrail, isWriteStep } from '../../shared/step-trail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const run = (id, label) => ({ id, state: 'run', label });
const done = (id, label, result) => ({ id, state: 'done', label, result });

describe('applyStep / trailMode', () => {
  it('upserts by id and keeps arrival order', () => {
    let s = applyStep([], run('s1', 'Looking through your recent meetings'));
    s = applyStep(s, done('s1', 'Looking through your recent meetings', '3 meetings'));
    s = applyStep(s, run('s2', 'Reading a meeting'));
    s = applyStep(s, done('s2', 'Reading Product sync', '32 min'));
    expect(s.map((x) => `${x.id}:${x.state}:${x.label}:${x.result}`)).toEqual([
      's1:done:Looking through your recent meetings:3 meetings',
      's2:done:Reading Product sync:32 min',
    ]);
  });

  it('ignores a step without an id, and never mutates its input', () => {
    const a = [run('s1', 'x')];
    expect(applyStep(a, { state: 'run', label: 'y' })).toEqual(a);
    applyStep(a, run('s2', 'z'));
    expect(a.length).toBe(1);
  });

  it('none, line, then trail', () => {
    expect(trailMode([])).toBe('none');
    expect(trailMode([run('s1', 'a')])).toBe('line');
    expect(trailMode([run('s1', 'a'), run('s2', 'b')])).toBe('trail');
  });

  it('one running step rewords the status line; nothing else does', () => {
    expect(lineLabel([run('s1', 'Checking your calendar for today')])).toBe('Checking your calendar for today…');
    expect(lineLabel([done('s1', 'x', '2 events')])).toBe(null);
    expect(lineLabel([run('s1', 'a'), run('s2', 'b')])).toBe(null);
  });

  it('counts only steps that happened', () => {
    expect(foldedTitle([done('s1', 'a', '1'), done('s2', 'b', '2')])).toBe('Worked through 2 steps');
  });
});

describe('renderTrail', () => {
  const doc = () => new JSDOM('<!doctype html><body></body>').window.document;
  const steps = [done('s1', 'Looking through your recent meetings', '3 meetings'), { id: 's2', state: 'fail', label: 'Reading a note', result: 'couldn’t read' }, run('s3', 'Checking what you know about “Dana”')];

  it('draws finished steps with their result and the running one without', () => {
    const el = doc().createElement('div');
    renderTrail(el, steps);
    const rows = [...el.querySelectorAll('.qmst-step')];
    expect(rows.map((r) => r.className)).toEqual(['qmst-step qmst-step--done', 'qmst-step qmst-step--fail', 'qmst-step qmst-step--run']);
    expect(rows[0].querySelector('.qmst-res').textContent).toBe('3 meetings');
    expect(rows[1].querySelector('.qmst-res--warn')).toBeTruthy();
    expect(rows[2].querySelector('.qmst-res')).toBe(null);
    expect(el.querySelector('.qmst-head')).toBe(null);
  });

  it('escapes labels', () => {
    const el = doc().createElement('div');
    renderTrail(el, [run('s1', '<img src=x onerror=alert(1)>'), run('s2', 'b')]);
    expect(el.querySelector('img')).toBe(null);
  });

  it('folds to one line that opens and closes on click', () => {
    const el = doc().createElement('div');
    renderTrail(el, steps, { folded: true });
    expect(el.classList.contains('qmst--folded')).toBe(true);
    expect(el.classList.contains('qmst--open')).toBe(false);
    expect(el.querySelector('.qmst-head').textContent).toContain('Worked through 3 steps');
    el.querySelector('.qmst-head').click();
    expect(el.classList.contains('qmst--open')).toBe(true);
    expect(el.querySelector('.qmst-head').getAttribute('aria-expanded')).toBe('true');
    el.querySelector('.qmst-head').click();
    expect(el.classList.contains('qmst--open')).toBe(false);
  });
});

describe('write steps', () => {
  const doc = () => new JSDOM('<!doctype html><body></body>').window.document;

  it('are told apart by id, and keep a waiting state', () => {
    expect(isWriteStep({ id: 'w1' })).toBe(true);
    expect(isWriteStep({ id: 's1' })).toBe(false);
    expect(applyStep([], { id: 'w3', state: 'wait', label: 'Email to a@b.com' })[0].state).toBe('wait');
    expect(applyStep([], { id: 'w3', state: 'bogus', label: 'x' })[0].state).toBe('run');
  });

  it('draw the email as waiting for you', () => {
    const el = doc().createElement('div');
    renderTrail(el, [done('s1', 'Reading Product sync', '32 min'), { id: 'w1', state: 'wait', label: 'Email to ayoub@gmail.com with the PDF', result: 'waiting for you' }], { folded: true, open: true });
    const w = el.querySelector('.qmst-step--wait');
    expect(w.querySelector('.qmst-res--wait').textContent).toBe('waiting for you');
    expect(el.classList.contains('qmst--open')).toBe(true);
  });

});

describe('live progress', () => {
  const doc = () => new JSDOM('<!doctype html><body></body>').window.document;

  it('a finished step never disappears: one done step is already a trail', () => {
    expect(trailMode([run('s1', 'a')])).toBe('line');
    expect(trailMode([done('s1', 'a', '2 meetings')])).toBe('trail');
  });

  it('shows a tail row while nothing runs, and none while a step runs', () => {
    const el = doc().createElement('div');
    renderTrail(el, [done('s1', 'Looking through your meetings', '2 meetings')], { tail: 'Choosing the next step…' });
    expect(el.querySelector('.qmst-step--think').textContent).toBe('Choosing the next step…');
    renderTrail(el, [done('s1', 'a', '1'), run('s2', 'Reading a meeting')], { tail: 'Choosing the next step…' });
    expect(el.querySelector('.qmst-step--think')).toBe(null);
  });

  it('queued writes show no result yet, and always read reminder, note, file, email', () => {
    let s = [done('s1', 'a', '1')];
    s = applyStep(s, { id: 'w4', state: 'queued', label: 'Drafting the email' });
    s = applyStep(s, { id: 'w3', state: 'run', label: 'Making the PDF' });
    s = applyStep(s, { id: 'w1', state: 'done', label: 'Set a reminder', result: 'today 5:00 PM' });
    expect(s.map((x) => x.id)).toEqual(['s1', 'w1', 'w3', 'w4']);
    const el = doc().createElement('div');
    renderTrail(el, s);
    expect(el.querySelector('.qmst-step--queued .qmst-res')).toBe(null);
  });

  it('status lines feed the tail in both windows', () => {
    expect(src('desktop/src/strip/ipc-handlers.js')).toMatch(/_enqueueStatus\(\{ phase, label \}\); try \{ setStepTail\(label\); \} catch \{\}/);
    expect(src('desktop/src/overlay/ipc-handlers.js')).toMatch(/_ovStatusToTail\(label\);/);
  });
});

describe('escaped control markers', () => {
  it('are hidden while streaming and parsed at the end, in both windows', () => {
    for (const f of ['desktop/src/strip/conv-renderer.js', 'desktop/src/overlay/ipc-handlers.js']) {
      expect(src(f), f).toMatch(/const _MARKER_OPEN_RE = \/\\\\\?\\\[/);
      expect(src(f), f).toMatch(/return t\.replace\(\/\\\\\+\$\/, ''\);/);
    }
    expect(src('desktop/src/overlay/ipc-handlers.js')).toMatch(/const full = normalizeControlMarkers\(_currentAiFullText \|\| ''\);/);
  });
});

describe('wiring', () => {
  it('main process forwards steps to both windows, and drops the old-build status copy', () => {
    for (const f of ['desktop/ipc/strip.js', 'desktop/ipc/pill.js']) {
      expect(src(f), f).toMatch(/["']strip-step["']/);
    }
    expect(src('desktop/ipc/conversations.js')).toMatch(/["']overlay-chat:step["']/);
    expect(src('desktop/preload-strip.js')).toMatch(/onStep/);
    expect(src('desktop/preload.js')).toMatch(/onOverlayChatStep/);
  });
});

describe('the step that says a program is kept for review', () => {
  const doc = () => new JSDOM('<!doctype html><body></body>').window.document;
  const kept = { id: 'skill-proposal', state: 'done', label: 'Program kept for an admin to review as a company skill', result: 'values taken out, column names kept' };

  it('is drawn in the trail with its label and result', () => {
    const el = doc().createElement('div');
    renderTrail(el, applyStep([done('a1', 'Ran a calculation', '1 chart')], kept));
    const rows = [...el.querySelectorAll('.qmst-step')];
    expect(rows).toHaveLength(2);
    expect(rows[1].querySelector('.qmst-lbl').textContent).toBe(kept.label);
    expect(rows[1].querySelector('.qmst-res').textContent).toBe(kept.result);
  });

  it('reaches the strip as a step and never as answer text', () => {
    const pill = src('desktop/ipc/pill.js');
    expect(pill).toContain('} else if (event.type === "step") {\n            sendToStrip("strip-step", event.step);');
    expect(src('server/skillProposals.js')).toContain(`label: '${kept.label}',\n  result: '${kept.result}',`);
  });
});
