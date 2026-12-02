import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const MEETINGS = read('server/routes/meetings.js');
const BRIEF    = read('server/routes/dailyBrief.js');
const WIPE     = read('desktop/ipc/conversations.js');


const clearAll = MEETINGS.slice(
  MEETINGS.indexOf("router.delete('/', async"),
  MEETINGS.indexOf("router.delete('/:id'"),
);

describe('clearing the sources clears what was derived from them', () => {
  it('deletes the cached briefs alongside the meetings and dictations', () => {
    expect(clearAll).toMatch(/DELETE FROM meetings WHERE user_id = \$1/);
    expect(clearAll).toMatch(/DELETE FROM dictation_pairs WHERE user_id = \$1/);
    expect(clearAll, 'the cache outlived its sources').toMatch(/DELETE FROM daily_briefs WHERE user_id = \$1/);
  });

  it('scopes every delete to the caller', () => {
    const deletes = clearAll.match(/DELETE FROM \w+[^']*/g) || [];
    expect(deletes.length).toBe(3);
    for (const d of deletes) expect(d, d).toMatch(/WHERE user_id = \$1/);
    expect(clearAll).toMatch(/const userId = await resolveUserId\(req\)/);
  });

  it('lives on the route, not in one caller of it', () => {
    const start = WIPE.indexOf('ipcMain.handle("wipe-all-data"');
    const end = WIPE.indexOf('ipcMain.handle("conversation:get-active"', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const wipe = WIPE.slice(start, end);
    expect(wipe, 'the wipe reaches it through clearMeetings').toMatch(/clearMeetings\(\)/);
    expect(wipe, 'and must NOT need its own brief-specific step').not.toMatch(/daily_?[Bb]rief/);
  });
});

describe('why leaving it behind was unrecoverable', () => {
  it('the cache is served BEFORE any source data is read', () => {
    const get = BRIEF.slice(BRIEF.indexOf("router.get('/'"), BRIEF.indexOf("router.get('/history'"));
    const cacheRead = get.indexOf('FROM daily_briefs');
    const cacheReturn = get.indexOf('cached: true');
    const sourceRead = get.indexOf('FROM meetings');
    expect(cacheRead).toBeGreaterThan(-1);
    expect(cacheReturn).toBeGreaterThan(cacheRead);
    expect(cacheReturn, 'it returns before it would ever look at meetings').toBeLessThan(sourceRead);
  });

  it('is keyed per user and day, so clearing by user is the right granularity', () => {
    expect(BRIEF).toMatch(/WHERE user_id = \$1 AND brief_date = \$2/);
  });
});
