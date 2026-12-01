import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { recCmd, getStats, saveStats, upgradeStats, reclassifyCmd, phraseKey } from '../stats.js';
import {
  buildInsightsModel, weeklySeries, weeklyBuckets, monthTicks, change, streaks, yearCalendar, yearClock, mixOverTime, dayKey, dayLabel, UNLOCK,
} from '../insights-model.js';
import { usageHtml, voiceHtml, commandsHtml } from '../insights-view.js';

// The Insights page, rebuilt to grow with use (2026-10-22). Day one shows the
// firsts; cards whose data is not there yet say what unlocks them; the
// year's clock gains a line for every day QuickMind is used; the profile
// comes with the research behind it. These pin the recording (stats.js), the
// model (insights-model.js) and the escaping in the view (insights-view.js).

const TUE = new Date(2026, 9, 20, 10, 30);   // Tuesday October 20, 2026, 10:30

describe('recording the running totals (stats.js)', () => {
  beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(TUE); });
  afterEach(() => vi.useRealTimers());

  it('counts spoken words, the hour of the week, the kind of command per day, and words per app', () => {
    recCmd('dictation', 'Ship the strip fix today', 5, undefined, 'notes.md - QuickMind - Visual Studio Code', { spoken: true });
    recCmd('rewrite', 'make this shorter', 3, undefined, 'Slack');
    const s = getStats();
    expect(s.spokenWords).toBe(5);                       // only the spoken one
    expect(s.dailySpoken[dayKey(TUE)]).toBe(5);
    expect(s.hours[1 * 24 + 10]).toBe(2);                // Tuesday (Monday-first), 10 a.m.
    expect(s.dailyKinds[dayKey(TUE)]).toEqual({ dictation: 1, rewrite: 1 });
    expect(s.appWords).toEqual({ 'Visual Studio Code': 5, Slack: 3 });
    expect(s.appCmds).toEqual({ 'Visual Studio Code': 1, Slack: 1 });
  });

  it('short commands count as phrases; dictated prose does not; small words are not "your words"', () => {
    recCmd('rewrite', 'Make this shorter.', 3);
    recCmd('rewrite', 'make  this shorter', 3);
    recCmd('dictation', 'make this shorter', 3, undefined, undefined, { spoken: true });
    const s = getStats();
    expect(s.phrases[phraseKey('make this shorter')]).toEqual({ n: 2, intent: 'rewrite', text: 'Make this shorter' });
    expect(Object.keys(s.wordCounts)).toEqual(['shorter']);   // "make", "this" are stop words
  });

  it('older stats get the totals once, from their history, before a new command is counted', () => {
    const old = {
      allTime: 2, history: [
        { command: 'summarize this thread', intent: 'summarize', timestamp: TUE.getTime() - 3600e3, app: 'Gmail' },
        { command: 'hello there friend', intent: 'dictation', timestamp: TUE.getTime() - 7200e3 },
      ],
    };
    saveStats(old);
    recCmd('rewrite', 'tighten this up', 3);
    const s = getStats();
    expect(s.insightsV).toBe(1);
    expect(s.dailyKinds[dayKey(TUE)]).toEqual({ dictation: 1, summarize: 1, rewrite: 1 });
    expect(s.spokenWords).toBe(3);                       // the dictated history entry
    expect(upgradeStats(s)).toBe(false);                 // only once
  });

  it('a voice command classified later moves in the totals too', () => {
    recCmd('ai', 'reply that I will be late', 6, undefined, undefined, { spoken: true });
    const s = getStats();
    reclassifyCmd(s, s.history[0], 'reply');
    expect(s.dailyKinds[dayKey(TUE)]).toEqual({ reply: 1 });
    expect(s.phrases[phraseKey('reply that I will be late')].intent).toBe('reply');
  });
});

describe('the model (insights-model.js)', () => {
  it('day one: the firsts, Day one, and every card with its lock', () => {
    const m = buildInsightsModel({ stats: {}, now: TUE });
    expect(m.showFirsts).toBe(true);
    expect(m.started.dayLabel).toBe('Day one');
    expect(m.firstsDone).toBe(1);                         // signed in
    expect(m.timeBackLock).toEqual({ need: UNLOCK.timeBack, have: 0 });
    expect(m.profile).toBeNull();
    expect(m.rhythm).toBeNull();
    expect(m.yearClock).toMatchObject({ active: 0, since: 1, headline: 'Your clock starts with your first command.' });
    expect(m.mixWeeks).toBeNull();
    expect(m.kpis.every((k) => k.spark === null)).toBe(true);
    expect(m.kpis.find((k) => k.key === 'meetings').value).toBe('—');   // unknown, not 0
    expect(m.facts.memory).toBeNull();
    expect(dayLabel(9)).toBe('Day ten');
    expect(dayLabel(10)).toBe('Day 11');
  });

  it('weekly totals are calendar weeks (Monday first) with dates; the change uses complete weeks', () => {
    const perDay = { [dayKey(TUE)]: 2, [dayKey(new Date(2026, 9, 14, 12))]: 3, [dayKey(new Date(2026, 9, 13, 12))]: 4 };
    const b = weeklyBuckets(perDay, TUE);
    expect(b).toHaveLength(12);
    expect(b[11]).toMatchObject({ label: 'Oct 19', n: 2 });   // this week so far: Mon 19, Tue 20
    expect(b[10]).toMatchObject({ label: 'Oct 12', n: 7 });   // Tue 13 + Wed 14
    expect(weeklySeries(perDay, TUE)).toEqual(b.map((x) => x.n));
    // This week is not over, so it is left out of the change.
    expect(change([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 9])).toBeNull();
    expect(change([0, 0, 0, 2, 2, 2, 2, 4, 4, 4, 4, 1])).toEqual({ pct: 100, text: '↗ 2.0×' });
    expect(change([0, 0, 0, 4, 4, 4, 4, 3, 3, 3, 3, 0])).toEqual({ pct: -25, text: '↘ 25%' });
  });

  it('each total names its weeks and its busiest one, so a peak has a when', () => {
    const daily = { [dayKey(new Date(2026, 9, 6, 12))]: 58, [dayKey(TUE)]: 3 };
    const m = buildInsightsModel({ stats: { allTime: 61, dailyCounts: daily }, now: TUE });
    const k = m.kpis.find((x) => x.key === 'commands');
    expect(k.weeks).toHaveLength(12);
    expect(k.weeks[9]).toMatchObject({ label: 'Oct 5', n: 58, text: '58 commands' });
    expect(k.weeks[11].now).toBe(true);
    expect(k.weeks[9].peak).toBe(true);
    expect(k.weeks.filter((w) => w.peak)).toHaveLength(1);
    expect(k.peak).toEqual({ label: 'Oct 5', text: '58 commands', now: false });
    // Months marked where they begin: Aug 3, Sep 7, Oct 5 (points on the line).
    expect(k.ticks).toEqual([{ x: 0, label: 'Aug' }, { x: 45.45, label: 'Sep' }, { x: 81.82, label: 'Oct' }]);
    // The bars: each tick at its bar's left edge.
    expect(m.conversations.ticks).toEqual([{ x: 0, label: 'Aug' }, { x: 41.67, label: 'Sep' }, { x: 75, label: 'Oct' }]);
  });

  it('month marks: the first week is named only when its month has room', () => {
    const at = (i, n) => i * 100 / (n - 1);
    // From Sep 14: Sep gets three weeks before Oct, so it stays.
    const roomy = monthTicks(weeklyBuckets({}, new Date(2026, 11, 1, 12)), at);
    expect(roomy.map((t) => t.label)).toEqual(['Sep', 'Oct', 'Nov']);
    // From Sep 21: Oct begins two weeks in, so the stub of September goes.
    const cramped = monthTicks(weeklyBuckets({}, new Date(2026, 11, 8, 12)), at);
    expect(cramped.map((t) => t.label)).toEqual(['Oct', 'Nov', 'Dec']);
  });

  it('streaks: today not used yet keeps the run; the longest is found anywhere', () => {
    const daily = {};
    for (let d = 1; d <= 5; d++) daily[dayKey(new Date(2026, 9, 19 - d, 12))] = 1;   // Oct 14..18
    daily[dayKey(new Date(2026, 9, 19, 12))] = 2;                                      // Oct 19
    for (let d = 1; d <= 7; d++) daily[dayKey(new Date(2026, 8, d, 12))] = 1;         // Sep 1..7
    expect(streaks(daily, TUE)).toEqual({ current: 6, longest: 7 });
  });

  it('the year: 52 weeks, today marked, the future blank, days before you started dim', () => {
    const weeks = yearCalendar({ [dayKey(TUE)]: 4, [dayKey(new Date(2026, 9, 19, 12))]: 1 }, dayKey(new Date(2026, 9, 19, 12)), TUE);
    expect(weeks).toHaveLength(52);
    const days = weeks.flatMap((w) => w.days);
    const today = days.find((d) => d.today);
    expect(today.key).toBe(dayKey(TUE));
    expect(today.level).toBe(4);
    expect(days.filter((d) => d.level === 'future')).toHaveLength(5);   // Wed..Sun of this week
    expect(days.find((d) => d.key === dayKey(new Date(2026, 9, 18, 12))).level).toBe('before');
  });

  it('your time as a clock: since you started, from the top clockwise to today, a line for each day used', () => {
    const daily = { [dayKey(new Date(2026, 6, 14, 12))]: 4, [dayKey(new Date(2026, 9, 6, 12))]: 58, [dayKey(TUE)]: 10 };
    const kinds = { [dayKey(new Date(2026, 9, 6, 12))]: { rewrite: 40, reply: 18 }, [dayKey(TUE)]: { reply: 7, rewrite: 3 } };
    const c = yearClock(daily, kinds, dayKey(new Date(2026, 6, 14, 12)), TUE);
    expect(c).toMatchObject({ n: 99, active: 3, since: 99, sinceStart: true, eyebrow: 'Since you started' });
    expect(c.headline).toBe('You used QuickMind on 3 of the 99 days since you started.');
    expect(c.busiest).toMatchObject({ n: 58, label: 'Tuesday, October 6' });
    expect(c.startTag.label).toBe('Started Jul 14');
    expect(c.dots).toHaveLength(99 - 3);                       // the days in between, not used
    // the first day just right of the top, today just left of it, the gap between
    const [first, busiest, today] = c.spokes;
    expect(first.x1).toBeGreaterThan(230);
    expect(today.x1).toBeLessThan(230);
    expect(Math.max(first.y1, today.y1)).toBeLessThan(140);
    expect(c.startTag.left).toBeGreaterThan(50);              // "Started" right of the gap,
    expect(c.todayTag.left).toBeLessThan(50);                 // "Today" left of it, outside the ring
    expect(c.startTag.top).toBeLessThan(15);
    // the busiest day's line is the longest, tipped in white; a day's colour is what led it
    const len = (s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    expect(len(busiest)).toBeGreaterThan(len(today));
    expect(len(today)).toBeGreaterThan(len(first));
    expect(c.busy).toEqual({ x: busiest.x2, y: busiest.y2 });
    expect(busiest).toMatchObject({ color: '#60A5FA', busiest: true });
    expect(busiest.tip).toBe('Tue, Oct 6 · 58 commands · mostly rewriting · your busiest');
    expect(today).toMatchObject({ color: '#F59E0B', tip: 'Today · 10 commands · mostly replies' });
    // a tick at each month's first day, named where it clears the gap
    expect(c.months.map((mo) => mo.label)).toEqual(['Aug', 'Sep', 'Oct']);
    // few days get wide lines, a year fine ones
    expect(c.width).toBeGreaterThan(yearClock({}, {}, '2025-01-01', TUE).width);
    // longer than a year: the last twelve months
    const old = yearClock({ [dayKey(TUE)]: 3 }, {}, '2024-03-01', TUE);
    expect(old).toMatchObject({ sinceStart: false, eyebrow: 'The last 12 months', n: 365 });
    expect(old.headline).toBe('You used QuickMind on 1 of the last 365 days.');
    expect(old.startTag.label).toBe('Oct 21, 2025');
    // day one: one line, no "Started" beside "Today"
    const one = yearClock({ [dayKey(TUE)]: 1 }, {}, dayKey(TUE), TUE);
    expect(one).toMatchObject({ n: 1, startTag: null, headline: 'Your first day: the first line on your clock.' });
  });

  it('the mix over time: weeks stacked by kind, named beside them, and what grew', () => {
    const kinds = {};
    for (let w = 0; w < 10; w++) {
      for (let d = 0; d < 5; d++) {
        const date = new Date(2026, 7, 10 + w * 7 + d, 12);   // weekdays from Monday, August 10
        if (date > TUE) continue;
        kinds[dayKey(date)] = { rewrite: 6, reply: 1 + Math.floor(w / 2), dictation: Math.max(0, 4 - Math.floor(w / 2)) };
      }
    }
    const x = mixOverTime(kinds, TUE);
    expect(x.weeks).toHaveLength(11);                          // Aug 10 to this week
    expect(x.headline).toBe('Rewriting leads, and replies are growing');
    expect(x.subline).toMatch(/^Replies went from \d+% of your commands in August to \d+% in October; dictation fell from \d+% to \d+%\.$/);
    expect(x.layers.map((l) => l.key)).toEqual(['rewrite', 'reply', 'dictation']);   // the most used lowest
    expect(x.tags.map((t) => t.label)).toEqual(['Rewriting', 'Replies', 'Dictation']);
    expect(x.weeks[0].tip).toBe('Week of Aug 10 · 55 commands: 30 rewrites, 20 dictations, 5 replies');
    expect(x.grid[0].label).toBe('0');
    expect(x.ticks.map((t) => t.label)).toEqual(['Aug', 'Sep', 'Oct']);
    // below two weeks there is nothing to compare yet
    expect(mixOverTime({ [dayKey(TUE)]: { rewrite: 2 } }, TUE)).toBeNull();
    expect(mixOverTime({}, TUE)).toBeNull();
  });

  const busy = (intentCounts, extra = {}) => ({
    firstUseDate: new Date(2026, 6, 14).getTime(),
    allTime: Object.values(intentCounts).reduce((a, b) => a + b, 0),
    intentCounts, spokenWords: 3000, avgWpm: 150, wordsProcessed: 5000,
    dailyCounts: { [dayKey(TUE)]: 5 },
    phrases: { 'make this shorter': { n: 6, intent: 'rewrite' }, 'reply yes': { n: 3, intent: 'reply' }, 'fix grammar': { n: 1, intent: 'rewrite' } },
    dailyKinds: {
      '2026-08-04': { dictation: 12, rewrite: 2 },
      '2026-09-08': { rewrite: 11, reply: 1 },
      '2026-10-20': { rewrite: 4 },
    },
    ...extra,
  });

  it('time back: typing at 40 wpm against your own speaking speed', () => {
    const m = buildInsightsModel({ stats: busy({ rewrite: 30 }), now: TUE });
    expect(m.timeBack.typingH).toBeCloseTo(1.25, 5);      // 3,000 / 40 / 60
    expect(m.timeBack.speakingH).toBeCloseTo(1 / 3, 5);   // 3,000 / 150 / 60
    expect(m.timeBack.backH).toBeCloseTo(1.25 - 1 / 3, 5);
    expect(m.timeBack.ownWpm).toBe(true);
  });

  it('the profile names the kind with at least a quarter of commands, with its research', () => {
    const m = buildInsightsModel({ stats: busy({ rewrite: 34, reply: 22, dictation: 18, explain: 14, summarize: 8, extract_tasks: 4 }), now: TUE });
    expect(m.profile.name).toBe('The Refiner');
    expect(m.profile.spectrum.map((s) => s.pct)).toEqual([34, 22, 18, 14, 8, 4]);
    expect(m.profile.spectrum[0].mine).toBe(true);
    expect(m.profile.examples).toEqual([{ text: 'make this shorter', n: 6 }]);   // its kind, said twice or more
    expect(m.profile.timeline.map((t) => t.name)).toEqual(['The Voice Thinker', 'The Refiner']);   // October has under 10
    expect(m.commands.repeats).toEqual([{ text: 'make this shorter', n: 6 }]);
  });

  it('no kind in the lead: the Power User', () => {
    const m = buildInsightsModel({ stats: busy({ rewrite: 6, reply: 6, dictation: 6, explain: 6, summarize: 6, general: 6 }), now: TUE });
    expect(m.profile.name).toBe('The Power User');
  });
});

describe('the view (insights-view.js)', () => {
  it('day one draws the firsts and the locks, never undefined or NaN', () => {
    const m = buildInsightsModel({ stats: {}, now: TUE });
    const html = usageHtml(m) + voiceHtml(m) + commandsHtml(m);
    expect(html).toContain('Day one');
    expect(html).toContain('Your firsts');
    expect(html).toContain('Dictate 100 words to see the time QuickMind gives you back.');
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('a full account draws the profile research, the weekly conversations, the year clock and the mix', () => {
    const stats = {
      firstUseDate: new Date(2026, 6, 14).getTime(), allTime: 40, intentCounts: { rewrite: 30, reply: 10 },
      spokenWords: 900, avgWpm: 140, wordsProcessed: 2000, hours: Array.from({ length: 168 }, (_, i) => (i % 24 === 10 ? 2 : 0)),
      dailyCounts: { '2026-10-19': 20, '2026-10-20': 20 },
    };
    const conversations = [{ timestamp: TUE.getTime(), messageCount: 7 }, { timestamp: TUE.getTime() - 86400e3 * 9, messageCount: 3 }];
    const m = buildInsightsModel({ stats, conversations, meetings: [], memories: [], now: TUE });
    const usage = usageHtml(m);
    expect((usage.match(/class="qi-conv__bars"/g) || []).length).toBe(1);
    expect((usage.match(/<i data-tip="(This week|Week of [A-Z][a-z]{2} \d+) · \d+ conversations?"/g) || []).length).toBe(12);
    expect(usage).toMatch(/class="qi-spark__hit" style="left:0%" data-tip="Week of [A-Z][a-z]{2} \d+ · /);
    expect(usage).not.toContain('qi-stars');
    expect((usage.match(/class="qi-clock__hit"/g) || []).length).toBe(2);   // a line for each day used
    expect(usage).toContain('You used QuickMind on 2 of the 99 days since you started.');
    expect(usage).toContain('class="qi-clock__tag is-start"');
    expect(usage).toContain('Today');
    const voice = voiceHtml(m);
    expect(voice).toContain('The research');
    expect((voice.match(/class="qi-spec( is-mine)?"/g) || []).length).toBe(6);
    expect(voice).not.toMatch(/<img/);                    // the portrait is gone
  });

  it('what you said is escaped everywhere it is drawn', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const stats = {
      firstUseDate: TUE.getTime(), allTime: 30, intentCounts: { rewrite: 30 }, wordsProcessed: 500,
      phrases: { [evil]: { n: 9, intent: 'rewrite' } }, appWords: { [evil]: 50 }, appCmds: { [evil]: 9 },
      history: [{ command: evil, intent: 'dictation', timestamp: TUE.getTime(), app: evil }],
    };
    const m = buildInsightsModel({ stats, now: TUE });
    const html = usageHtml(m) + voiceHtml(m) + commandsHtml(m);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});
