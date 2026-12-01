/* ══ INSIGHTS: the view ══
 * The three tabs' HTML from the model (insights-model.js). Everything taken
 * from what the user said or typed (commands, phrases, app names, words) goes
 * through esc()/escA(). Cards whose data is not there yet draw their lock: what
 * unlocks them and how close it is.
 */
import { esc, escA } from './utils.js';
import { fmt } from './insights-model.js';
import { featureOff } from '../shared/company-features.js';

const svgIcon = (paths, size = 16, sw = 1.8) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.map((d) => `<path d="${d}"/>`).join('')}</svg>`;

const eyebrow = (text, extra = '') => `<span class="qi-eyebrow${extra}">${text}</span>`;

function bigTime(h) {
  if (h < 1) return { num: String(Math.max(1, Math.round(h * 60))), unit: 'minutes' };
  return { num: h < 10 ? h.toFixed(1) : String(Math.round(h)), unit: 'hours' };
}
const shortTime = (h) => (h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${h < 10 ? h.toFixed(1) : Math.round(h)} h`);

function lockCard(label, title, have, need, unit) {
  const pct = Math.min(100, Math.round(have / need * 100));
  return `<section class="qi-card qi-lock">
    ${eyebrow(label)}
    <span class="qi-lock__title">${title}</span>
    <div class="qi-meter" role="progressbar" aria-valuemin="0" aria-valuemax="${need}" aria-valuenow="${Math.min(have, need)}"><i style="width:${pct}%"></i></div>
    <span class="qi-lock__sub">${fmt(Math.min(have, need))} of ${fmt(need)} ${unit}</span>
  </section>`;
}

function barRow(label, value, pct, color, strong = false) {
  return `<div class="qi-barrow${strong ? ' qi-barrow--strong' : ''}">
    <div class="qi-barrow__top"><span>${label}</span><b>${value}</b></div>
    <div class="qi-bar"><i style="width:${pct}%;background:${color}"></i></div>
  </div>`;
}

// ── Your Usage ────────────────────────────────────────────────────────────────

function firstsSection(m) {
  const rows = m.firsts.map((f) => `<li class="qi-first${f.done ? ' is-done' : ''}">
      <span class="qi-first__mark" aria-hidden="true">${f.done ? svgIcon(['M5 12l5 5L20 7'], 14, 2.6) : ''}</span>
      <span class="qi-first__text"><b>${esc(f.title)}</b><small>${esc(f.hint)}</small></span>
      <span class="qi-first__tag">${esc(f.unlocks)}</span>
    </li>`).join('');
  return `<section class="qi-dayone">
    <div class="qi-dayone__hero">
      ${eyebrow(`Started ${esc(m.started.label)}`, ' qi-eyebrow--blue')}
      <span class="qi-dayone__day">${esc(m.started.dayLabel)}</span>
      <p>This page fills in as you use QuickMind. Each first below turns on a part of it: your speaking speed, the time you get back, your conversations, your meetings.</p>
    </div>
    <div class="qi-card qi-firsts">
      <div class="qi-firsts__head"><span class="qi-h3">Your firsts</span><span class="qi-muted">${m.firstsDone} of ${m.firsts.length}</span></div>
      <div class="qi-meter"><i style="width:${Math.round(m.firstsDone / m.firsts.length * 100)}%"></i></div>
      <ul class="qi-firsts__list">${rows}</ul>
    </div>
  </section>`;
}

function timeBackSection(m) {
  if (!m.timeBack) return lockCard('Time back', 'Dictate 100 words to see the time QuickMind gives you back.', m.timeBackLock.have, m.timeBackLock.need, 'words');
  const t = m.timeBack;
  const big = bigTime(t.backH);
  const speed = t.ownWpm ? `at your ${t.wpm} wpm` : `at about ${t.wpm} wpm`;
  return `<section class="qi-hero">
    <div class="qi-hero__main">
      ${eyebrow('Time back · estimated', ' qi-eyebrow--green')}
      <div class="qi-hero__num"><span>${big.num}</span><small>${big.unit}</small></div>
      <p>You dictated <strong>${fmt(t.spoken)} words</strong>. Typing them at 40 words a minute would take ${shortTime(t.typingH)}; saying them took ${shortTime(t.speakingH)}.</p>
    </div>
    <div class="qi-hero__bars">
      ${barRow('Typing it, at 40 wpm', shortTime(t.typingH), 100, 'rgba(255,255,255,0.4)')}
      ${barRow(`Saying it, ${speed}`, shortTime(t.speakingH), t.speakingPct, 'rgba(110,231,183,0.55)')}
      ${barRow('Back to you', shortTime(t.backH), t.backPct, '#34D399', true)}
    </div>
  </section>`;
}

const CHANGE_TIP = 'The last 4 complete weeks against the 4 before';

// Where each month begins, marked under a line or a row of bars.
const monthTicks = (ticks) => `<div class="qi-ticks" aria-hidden="true">${ticks.map((t) => `<span style="left:${t.x}%"${t.x > 88 ? ' class="is-end"' : ''}>${esc(t.label)}</span>`).join('')}</div>`;

// The 12 weeks as a line, months marked under it, and over it one hover column
// per week: its date and amount, and a dot on the line. The busiest week keeps
// its dot and is named under the line, so a peak has a when.
function kpiTile(k) {
  const right = k.note ? `<span class="qi-kpi__note">${esc(k.note)}</span>`
    : k.change ? `<span class="qi-kpi__delta${k.change.pct < 0 ? ' is-down' : ''}" data-tip="${CHANGE_TIP}">${k.change.text}</span>` : '';
  let chart;
  if (k.spark) {
    const hits = k.weeks.map((w) => `<span class="qi-spark__hit${w.peak ? ' is-peak' : ''}" style="left:${w.x}%" data-tip="${escA(`${w.now ? 'This week' : `Week of ${w.label}`} · ${w.text}`)}"><i style="bottom:${w.y}%;background:${k.color}"></i></span>`).join('');
    chart = `<div class="qi-spark__wrap">
        <svg class="qi-spark" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true"><polygon points="${k.spark.area}" fill="${k.color}" fill-opacity="0.14"/><polyline points="${k.spark.line}" fill="none" stroke="${k.color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>
        <div class="qi-spark__hits">${hits}</div>
      </div>
      ${monthTicks(k.ticks)}`;
  } else {
    chart = `<svg class="qi-spark qi-spark--empty" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,28 20,24 40,26 60,18 80,20 100,12 120,14" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="1.6" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/></svg>`;
  }
  const cap = k.spark ? (k.peak ? `Busiest week: ${k.peak.now ? 'this one' : esc(k.peak.label)}` : '') : esc(k.lockText);
  return `<div class="qi-card qi-kpi">
    <div class="qi-kpi__head">${eyebrow(k.label)}${right}</div>
    <div class="qi-kpi__num">${esc(k.value)}</div>
    ${chart}
    <span class="qi-cap">${cap}</span>
  </div>`;
}

function conversationsCard(c) {
  if (!c.total) {
    return `<section class="qi-card qi-conv qi-conv--empty">
      ${eyebrow('Conversations')}
      <span class="qi-h2">Your first conversation</span>
      <p class="qi-p">Ask QuickMind anything from the strip or the chat here. Each conversation is kept, so you can pick it up later, and this card fills in as you go.</p>
    </section>`;
  }
  const bars = c.weeks.map((w, i) => `<i data-tip="${escA(w.tip)}" style="height:${Math.max(w.h, w.n ? 4 : 2)}%;${i === c.weeks.length - 1 ? 'background:#A78BFA' : ''}"></i>`).join('');
  return `<section class="qi-card qi-conv">
    <div class="qi-kpi__head">${eyebrow('Conversations')}${c.change ? `<span class="qi-pill" data-tip="${CHANGE_TIP}">${c.change.text} · last 4 weeks</span>` : ''}</div>
    <div class="qi-conv__num"><span>${fmt(c.total)}</span><small>in all</small></div>
    <div class="qi-conv__bars" aria-label="Conversations a week, the last 12 weeks">${bars}</div>
    ${monthTicks(c.ticks)}
    <div class="qi-conv__foot"><span><b>${fmt(c.thisMonth)}</b> in ${esc(c.month)}</span>${c.perActiveDay ? `<span>${c.perActiveDay} a day you used it</span>` : ''}${c.longest ? `<span>longest ${fmt(c.longest)} messages</span>` : ''}</div>
  </section>`;
}

// Your time with QuickMind as a clock: the ring on the left, "Started" and
// "Today" outside it at either side of the gap at the top; what it says, and
// how to read it, on the right. Hover a line for its day.
function yearClockCard(m) {
  const c = m.yearClock;
  const svg = `<svg viewBox="0 0 460 460" role="img" aria-label="${escA(c.headline)}">
      ${c.track ? `<path d="${c.track}" fill="none" stroke="rgba(255,255,255,0.1)" stroke-width="1.2"/>` : ''}
      ${c.months.map((mo) => `<line x1="${mo.x1}" y1="${mo.y1}" x2="${mo.x2}" y2="${mo.y2}" stroke="rgba(255,255,255,0.35)" stroke-width="1.4"/>${mo.label ? `<text x="${mo.x}" y="${mo.y}" text-anchor="middle" dominant-baseline="middle" font-size="14" font-weight="500" fill="rgba(255,255,255,0.75)">${mo.label}</text>` : ''}`).join('')}
      ${c.dots.map((d) => `<circle cx="${d.x}" cy="${d.y}" r="1.8" fill="rgba(255,255,255,0.4)"/>`).join('')}
      ${c.spokes.map((s) => `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" stroke="${s.color}" stroke-width="${c.width}" stroke-linecap="round"/>`).join('')}
      ${c.busy ? `<circle cx="${c.busy.x}" cy="${c.busy.y}" r="5" fill="#fff" stroke="#16181f" stroke-width="2"/>` : ''}
      <circle cx="${c.today.x}" cy="${c.today.y}" r="5" fill="#fff"/>
      <text x="230" y="222" text-anchor="middle" font-size="56" font-weight="600" fill="#fff">${fmt(c.active)}</text>
      <text x="230" y="250" text-anchor="middle" font-size="16" fill="rgba(255,255,255,0.8)">day${c.active === 1 ? '' : 's'} used</text>
      <text x="230" y="272" text-anchor="middle" font-size="14" fill="rgba(255,255,255,0.58)">of ${fmt(c.since)} ${c.sinceStart ? 'since you started' : 'in the last year'}</text>
    </svg>`;
  const marks = [
    c.startTag ? `<span class="qi-clock__tag is-start" style="left:${c.startTag.left}%;top:${c.startTag.top}%">${esc(c.startTag.label)}</span>` : '',
    `<span class="qi-clock__tag is-today" style="left:${c.startTag ? `${c.todayTag.left}%` : '50%'};top:${c.todayTag.top}%">Today</span>`,
    ...c.spokes.map((s) => `<span class="qi-clock__hit" style="left:${s.left}%;top:${s.top}%" data-tip="${escA(s.tip)}"></span>`),
  ].join('');
  const said = [
    c.busiest && c.active > 1 ? `Your busiest was ${esc(c.busiest.label)}, with ${fmt(c.busiest.n)} commands.` : '',
    c.doing ? `Most days, you were ${esc(c.doing)}.` : '',
  ].filter(Boolean).join(' ');
  return `<section class="qi-card qi-clock">
    <div class="qi-clock__ring${c.startTag ? '' : ' is-first'}">${svg}${marks}</div>
    <div class="qi-clock__side">
      ${eyebrow(esc(c.eyebrow))}
      <span class="qi-h2">${esc(c.headline)}</span>
      ${said ? `<p class="qi-p qi-p--lg">${said}</p>` : ''}
      <div class="qi-clock__key">
        ${eyebrow('How to read it')}
        <div><svg width="40" height="16" viewBox="0 0 40 16" aria-hidden="true"><line x1="3" y1="8" x2="12" y2="8" stroke="#60A5FA" stroke-width="4" stroke-linecap="round"/><line x1="19" y1="8" x2="37" y2="8" stroke="#60A5FA" stroke-width="4" stroke-linecap="round"/></svg><span>A line for each day you used it: longer is busier</span></div>
        <div><svg width="40" height="16" viewBox="0 0 40 16" aria-hidden="true"><circle cx="8" cy="8" r="2.2" fill="rgba(255,255,255,0.5)"/></svg><span>A dot: a day you didn't</span></div>
        ${c.busy ? '<div><svg width="40" height="16" viewBox="0 0 40 16" aria-hidden="true"><circle cx="8" cy="8" r="5" fill="#fff" stroke="#16181f" stroke-width="2"/></svg><span>Your busiest day, at the tip of its line</span></div>' : ''}
        <div><svg width="40" height="16" viewBox="0 0 40 16" aria-hidden="true"><path d="M4 12 A 9 9 0 1 1 30 12" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1.6"/><path d="M27 8 L30 12 L33 8" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1.6"/></svg><span>It starts at the top and runs clockwise to today</span></div>
      </div>
      ${c.kinds.length ? `<div class="qi-clock__legend"><span class="qi-cap">The colour is what you did most that day:</span>${c.kinds.map((k) => `<span><i style="background:${k.color}"></i>${esc(k.label)}</span>`).join('')}</div>` : ''}
    </div>
  </section>`;
}

// How your mix has changed: the weeks stacked by kind, a scale on the left,
// each band named on the right, and a sentence on what changed. Hover a week.
function mixCard(m) {
  const x = m.mixWeeks;
  if (!x) {
    return `<section class="qi-card">${eyebrow('How your mix has changed')}<span class="qi-h3">Week by week, from your second week</span>
      <p class="qi-p">Each week, what you asked QuickMind for, stacked by kind, so you can see what grows and what fades.</p></section>`;
  }
  return `<section class="qi-card qi-mix">
    <div class="qi-mix__head">${eyebrow('How your mix has changed · week by week')}<span class="qi-h2">${esc(x.headline)}</span><p class="qi-p qi-p--lg">${esc(x.subline)}</p></div>
    <div class="qi-mix__plot">
      <div class="qi-mix__axis" aria-hidden="true">${x.grid.map((g) => `<span style="top:${g.top}%">${g.label}</span>`).join('')}</div>
      <div class="qi-mix__chart">
        <svg viewBox="0 0 1000 240" preserveAspectRatio="none" role="img" aria-label="Commands each week, stacked by kind">
          ${x.grid.map((g) => `<line x1="0" y1="${g.y}" x2="1000" y2="${g.y}" stroke="rgba(255,255,255,0.08)" stroke-width="1" vector-effect="non-scaling-stroke"/>`).join('')}
          ${x.layers.map((l) => `<path d="${l.d}" fill="${l.color}" fill-opacity="0.85"/>`).join('')}
        </svg>
        ${x.weeks.map((w) => `<span class="qi-mix__week" style="left:${w.left}%;width:${x.colW}%" data-tip="${escA(w.tip)}"></span>`).join('')}
      </div>
      <div class="qi-mix__tags">${x.tags.map((t) => `<span style="top:${t.top}%"><i style="background:${t.color}"></i>${esc(t.label)} <b>${t.pct}%</b></span>`).join('')}</div>
      <span></span>${monthTicks(x.ticks)}<span></span>
    </div>
    <span class="qi-cap">The top edge is how many commands you gave each week; each band is one kind, its share of the last four weeks beside it.</span>
  </section>`;
}

function calendarCard(m) {
  const months = m.calendar.map((w) => `<span>${w.month}</span>`).join('');
  const cols = m.calendar.map((w) => `<div class="qi-cal__w">${w.days.map((d) =>
    `<i class="qi-cal__d qi-l-${d.level}${d.today ? ' is-today' : ''}"${d.level === 'future' ? '' : ` title="${escA(d.key)}${d.n ? `: ${d.n} command${d.n === 1 ? '' : 's'}` : ''}"`}></i>`).join('')}</div>`).join('');
  return `<section class="qi-card qi-cal">
    <div class="qi-cal__head">
      <div>${eyebrow('Activity')}<span class="qi-h3">${fmt(m.activeDays)} active day${m.activeDays === 1 ? '' : 's'} since ${esc(m.started.label.replace(/, \d{4}$/, ''))}</span></div>
      <div class="qi-cal__stats">
        <div><b><i class="qi-dot qi-dot--amber"></i>${fmt(m.streak)} day${m.streak === 1 ? '' : 's'}</b><small>Current streak</small></div>
        <div><b>${fmt(m.longest)} day${m.longest === 1 ? '' : 's'}</b><small>Longest streak</small></div>
        ${m.busiestDay ? `<div><b>${esc(m.busiestDay)}s</b><small>Busiest day</small></div>` : ''}
      </div>
    </div>
    <div class="qi-cal__scroll"><div class="qi-cal__grid">
      <div class="qi-cal__days"><span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span><span></span><span></span></div>
      <div><div class="qi-cal__months">${months}</div><div class="qi-cal__weeks">${cols}</div></div>
    </div></div>
    <div class="qi-cal__legend"><span>${featureOff('meetings') ? 'A day counts when you dictate or ask.' : 'A day counts when you dictate, ask or capture a meeting.'}</span><span class="qi-cal__scale">Less <i class="qi-cal__d qi-l-0"></i><i class="qi-cal__d qi-l-1"></i><i class="qi-cal__d qi-l-2"></i><i class="qi-cal__d qi-l-3"></i><i class="qi-cal__d qi-l-4"></i> More</span></div>
  </section>`;
}

function rhythmCard(m) {
  if (!m.rhythm) return lockCard('When you use it', `Your week's rhythm shows after ${m.rhythmLock.need} commands.`, m.rhythmLock.have, m.rhythmLock.need, 'commands');
  const r = m.rhythm;
  const rows = r.rows.map((row) => `<div class="qi-rhythm__row"><span>${row.day}</span>${row.cells.map((c) =>
    `<span class="qi-rhythm__c"><i style="width:${c.size}px;height:${c.size}px;opacity:${c.alpha}"></i></span>`).join('')}</div>`).join('');
  return `<section class="qi-card qi-rhythm">
    ${eyebrow('When you use it')}
    <span class="qi-h3">${esc(r.peakDay)}s, around ${esc(r.peakHour)}</span>
    <span class="qi-muted">Your busiest hour, across ${fmt(r.total)} commands.</span>
    <div class="qi-rhythm__grid">${rows}<div class="qi-rhythm__axis"><span></span><span>12 a.m.</span><span>6 a.m.</span><span>12 p.m.</span><span>6 p.m.</span></div></div>
  </section>`;
}

const monogram = (name) => esc((name.trim()[0] || '?').toUpperCase());
/** An app's tile: its monogram until insights.js fills in the icon main has
 *  for that name (`data-app`, _fillAppIcons) — the icon its chip wears. */
const appTile = (name) => `<span class="qi-app__tile" data-app="${escA(name)}" aria-hidden="true">${monogram(name)}</span>`;

function appsCard(m) {
  if (!m.apps.length) {
    return `<section class="qi-card qi-apps">${eyebrow('Where your words go')}<span class="qi-h3">Nothing yet</span><p class="qi-p">Dictate into an app, and it shows here with how much you said there.</p></section>`;
  }
  const rows = m.apps.map((a) => `<div class="qi-app">
      ${appTile(a.name)}
      <div class="qi-app__mid"><span>${esc(a.name)}</span><div class="qi-bar"><i style="width:${a.pct}%"></i></div></div>
      <b>${fmt(a.words)}</b>
    </div>`).join('');
  return `<section class="qi-card qi-apps">
    ${eyebrow('Where your words go')}
    <span class="qi-h3">${esc(m.apps[0].name)} gets the most</span>
    <span class="qi-muted">Words, by the app you were in.</span>
    <div class="qi-apps__rows">${rows}</div>
  </section>`;
}

function factsRow(m) {
  const f = m.facts;
  const cards = [];
  cards.push(f.fixes.total
    ? `<div class="qi-card qi-fact">${eyebrow('Fixed for you')}<span class="qi-fact__num">${fmt(f.fixes.total)} words</span>
        <div class="qi-split"><i style="width:${Math.round(f.fixes.corrected / f.fixes.total * 100)}%;background:#60A5FA"></i><i style="flex:1;background:#F59E0B"></i></div>
        <span class="qi-muted">${fmt(f.fixes.corrected)} corrections · ${fmt(f.fixes.dictionary)} from your dictionary</span></div>`
    : `<div class="qi-card qi-fact">${eyebrow('Fixed for you')}<span class="qi-fact__num">None yet</span><span class="qi-muted">Words QuickMind corrects in your dictation are counted here.</span></div>`);
  // Only with something in it: Memory is a Pro feature, and an empty count says nothing.
  if (f.memory && f.memory.count) {
    cards.push(`<div class="qi-card qi-fact">${eyebrow('Remembered')}<span class="qi-fact__num">${fmt(f.memory.count)} thing${f.memory.count === 1 ? '' : 's'}</span><span class="qi-muted">${fmt(f.memory.week)} learned this week.</span></div>`);
  }
  // Not in a company's app, which has no meetings (src/shared/company-features.js).
  if (f.meetings && !featureOff('meetings')) {
    cards.push(f.meetings.count
      ? `<div class="qi-card qi-fact">${eyebrow('From your meetings')}<span class="qi-fact__num">${fmt(f.meetings.actionItems)} action item${f.meetings.actionItems === 1 ? '' : 's'}</span><span class="qi-muted">From ${fmt(f.meetings.count)} meeting${f.meetings.count === 1 ? '' : 's'} (${shortTime(f.meetings.hours)}), with ${fmt(f.meetings.decisions)} decision${f.meetings.decisions === 1 ? '' : 's'} written down.</span></div>`
      : `<div class="qi-card qi-fact">${eyebrow('From your meetings')}<span class="qi-fact__num">None yet</span><span class="qi-muted">Record a meeting and its action items and decisions are counted here.</span></div>`);
  }
  return `<section class="qi-row qi-row--3">${cards.join('')}</section>`;
}

export function usageHtml(m) {
  return `<div class="qi">
    ${m.showFirsts ? firstsSection(m) : ''}
    ${timeBackSection(m)}
    <section class="qi-row qi-row--4">${m.kpis.map(kpiTile).join('')}</section>
    ${yearClockCard(m)}
    <section class="qi-row qi-row--2">${conversationsCard(m.conversations)}${rhythmCard(m)}</section>
    ${calendarCard(m)}
    ${appsCard(m)}
    ${factsRow(m)}
  </div>`;
}

// ── Your Voice ────────────────────────────────────────────────────────────────

function milestoneStrip(v) {
  if (!v.spoken) {
    return lockCard('Words dictated', 'Your first dictation starts the count.', 0, v.next, 'words');
  }
  return `<section class="qi-card qi-milestone">
    <div class="qi-milestone__head"><span class="qi-h3">${fmt(v.spoken)} words dictated</span><span class="qi-muted">${fmt(v.toGo)} to go to <b>${fmt(v.next)}</b></span></div>
    <div class="qi-meter qi-meter--big"><i style="width:${v.progress}%"></i></div>
    ${v.passed.length ? `<div class="qi-milestone__marks">${v.passed.map((p) => `<span>${fmt(p)} ✓</span>`).join('')}</div>` : ''}
  </section>`;
}

function profileSection(m) {
  if (!m.profile) {
    return lockCard('Voice profile', `Your voice profile, and the research behind it, appears after ${m.profileLock.need} commands.`, m.profileLock.have, m.profileLock.need, 'commands');
  }
  const p = m.profile;
  const rows = p.spectrum.map((s) => `<div class="qi-spec${s.mine ? ' is-mine' : ''}">
      <span class="qi-spec__ic" style="background:${s.soft};color:${s.fg}">${svgIcon(s.icon)}</span>
      <div class="qi-spec__mid"><div class="qi-spec__top"><b>${esc(s.name)}</b><small>${esc(s.noun)}</small></div><div class="qi-bar"><i style="width:${Math.min(100, s.pct * 2)}%;background:${s.color}"></i></div></div>
      <b class="qi-spec__pct">${s.pct}%</b>
    </div>`).join('');
  // The profile in the middle of its half, its mark ringed by the share of
  // your commands it rests on (the Power User has no one kind, so no ring).
  const ring = p.intent === 'general' ? '' : `<svg class="qi-profile__ring" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="46" pathLength="100" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="3"/>
      <circle cx="50" cy="50" r="46" pathLength="100" fill="none" stroke="${p.fg}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${p.leadShare} 100" transform="rotate(-90 50 50)"/>
    </svg>`;
  return `<section class="qi-card qi-profile">
    <div class="qi-profile__main">
      <div class="qi-profile__mark"${ring ? ` title="${p.leadShare}% of your commands"` : ''}>${ring}<span class="qi-profile__badge" style="background:${p.soft};color:${p.fg}">${svgIcon(p.icon, 30, 1.7)}</span></div>
      ${eyebrow('Voice profile', ' qi-eyebrow--blue')}
      <h3>${esc(p.name)}</h3>
      <p class="qi-p qi-p--lg">${esc(p.desc)}</p>
      <span class="qi-muted">Worked out from ${fmt(p.basedOn)} commands, and updated as you go.</span>
    </div>
    <div class="qi-profile__research">
      ${eyebrow('The research')}
      ${rows}
      <span class="qi-cap">Each profile is the share of your commands of its kind. The Power User is the profile when no one kind leads.</span>
    </div>
  </section>`;
}

function howWeKnow(m) {
  const p = m.profile;
  if (!p) return '';
  const examples = p.examples.length
    ? p.examples.map((e) => `<div class="qi-quote"><span>“${esc(e.text)}”</span><b>× ${fmt(e.n)}</b></div>`).join('')
    : '<p class="qi-p">The commands you give most often of this kind will show here.</p>';
  const timeline = p.timeline
    ? `<div class="qi-months">${p.timeline.map((t) => `<div class="qi-month"><small>${esc(t.month)}</small><span class="qi-spec__ic" style="background:${t.soft};color:${t.fg}">${svgIcon(t.icon, 15)}</span><b>${esc(t.name)}</b><small>${esc(t.sub)}</small></div>`).join('')}</div>`
    : '<p class="qi-p">Your profile month by month appears after two months of use.</p>';
  return `<section class="qi-row qi-row--2">
    <div class="qi-card">${eyebrow('In your words')}<span class="qi-h3">What made you ${esc(p.name.replace(/^The /, /^The [AEIOU]/.test(p.name) ? 'an ' : 'a '))}</span><div class="qi-quotes">${examples}</div></div>
    <div class="qi-card">${eyebrow('How it has changed')}<span class="qi-h3">Your profile, month by month</span>${timeline}</div>
  </section>`;
}

function speedAndFixes(m) {
  const s = m.voice.speaking;
  const speed = s
    ? `<div class="qi-card">${eyebrow('Speaking speed')}<div class="qi-num-line"><span class="qi-num">${s.wpm}</span><small>words a minute</small></div>
        <span class="qi-muted">${s.vsTyping} times typing speed, ${s.vsSpeech >= 0 ? 'above' : 'below'} everyday speech.</span>
        <div class="qi-bars">${barRow('You, speaking', String(s.wpm), Math.min(100, Math.round(s.wpm / 1.8)), '#34D399')}${barRow('Everyday speech', '130', 72, 'rgba(255,255,255,0.4)')}${barRow('Typing', '40', 22, 'rgba(255,255,255,0.25)')}</div></div>`
    : lockCard('Speaking speed', 'Your speaking speed shows after your first dictation.', 0, 1, 'dictations');
  const f = m.facts.fixes;
  const fixes = f.total
    ? `<div class="qi-card">${eyebrow('Fixed for you')}<div class="qi-num-line"><span class="qi-num">${fmt(f.total)}</span><small>words</small></div>
        <span class="qi-muted">Corrected in your dictation, or spelled from your dictionary.</span>
        <div class="qi-bars">${barRow('Corrections', fmt(f.corrected), 100, '#60A5FA')}${barRow('From dictionary', fmt(f.dictionary), Math.round(f.dictionary / Math.max(f.corrected, 1) * 100), '#F59E0B')}</div></div>`
    : `<div class="qi-card">${eyebrow('Fixed for you')}<span class="qi-h3">None yet</span><p class="qi-p">Words QuickMind corrects as you dictate are counted here.</p></div>`;
  return `<section class="qi-row qi-row--2">${speed}${fixes}</section>`;
}

function wordsSection(m) {
  const v = m.voice;
  const words = v.words
    ? `<div class="qi-card">${eyebrow('Your words')}<span class="qi-h3">${v.words.top.length ? `“${esc(v.words.top[0].word)}” leads, ${fmt(v.words.top[0].n)} times` : 'Your words'}</span>
        <span class="qi-muted">Your most-used words, skipping the small ones.</span>
        <div class="qi-words">${v.words.top.map((w) => `<div class="qi-word"><small>${w.rank}</small><span>${esc(w.word)}</span><div class="qi-bar"><i style="width:${w.pct}%;background:#34D399"></i></div><b>${fmt(w.n)}</b></div>`).join('')}</div></div>`
    : lockCard('Your words', `Your most-used words show after ${fmt(v.wordsLock.need)} words.`, v.wordsLock.have, v.wordsLock.need, 'words');
  const side = [];
  if (v.signature) side.push(`<div class="qi-card qi-fact">${eyebrow('Your phrase')}<span class="qi-h3">“${esc(v.signature.text)}”</span><span class="qi-muted">${fmt(v.signature.n)} times</span></div>`);
  if (v.words) {
    side.push(`<div class="qi-row qi-row--2 qi-row--tight">
      <div class="qi-card qi-fact">${eyebrow('Longest word')}<b class="qi-break">${esc(v.words.longest || '—')}</b>${v.words.longest ? `<span class="qi-muted">${v.words.longest.length} letters</span>` : ''}</div>
      <div class="qi-card qi-fact">${eyebrow('Vocabulary')}<b>${fmt(v.words.unique)} words</b><span class="qi-muted">different words used</span></div>
    </div>`);
  }
  if (v.lastSaid) {
    const when = new Date(v.lastSaid.at).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    side.push(`<div class="qi-card qi-fact">${eyebrow('Last thing you said')}<span class="qi-said">“${esc(v.lastSaid.text)}”</span><span class="qi-muted">${esc(when)}${v.lastSaid.app ? ` · into ${esc(v.lastSaid.app)}` : ''}</span></div>`);
  }
  return `<section class="qi-row qi-row--2">${words}<div class="qi-stack">${side.join('')}</div></section>`;
}

export function voiceHtml(m) {
  return `<div class="qi">${milestoneStrip(m.voice)}${profileSection(m)}${howWeKnow(m)}${speedAndFixes(m)}${wordsSection(m)}</div>`;
}

// ── Your Commands ─────────────────────────────────────────────────────────────

export function commandsHtml(m) {
  const c = m.commands;
  if (!c.total) {
    return `<div class="qi">${lockCard('Commands', 'Give QuickMind its first command, and what you ask for shows here.', 0, 1, 'commands')}</div>`;
  }
  const split = c.workPct === null ? '' : `<div class="qi-split qi-split--big"><i style="width:${c.workPct}%;background:#60A5FA"></i><i style="flex:1;background:#FDBA74"></i></div>
      <div class="qi-legend"><span><i style="background:#60A5FA"></i>Work · ${c.workPct}%</span><span><i style="background:#FDBA74"></i>Personal · ${100 - c.workPct}%</span></div>`;
  const lead = c.mix[0];
  const count = `<div class="qi-card qi-count">${eyebrow('Commands')}<span class="qi-count__num">${fmt(c.total)}</span>
      <p class="qi-p qi-p--lg">${lead ? `Mostly ${esc(lead.label.toLowerCase())}: ${lead.pct}% of everything you ask.` : ''}</p>${split}</div>`;
  const donut = `<div class="qi-card qi-donut">
      <div class="qi-donut__ring"><svg viewBox="0 0 168 168" role="img" aria-label="What you ask for">${c.mix.map((s) => `<circle cx="84" cy="84" r="64" fill="none" stroke="${s.color}" stroke-width="20" pathLength="100" stroke-dasharray="${s.dash}" stroke-dashoffset="${s.offset}"/>`).join('')}</svg><div><b>${c.kinds}</b><small>kind${c.kinds === 1 ? '' : 's'}</small></div></div>
      <div class="qi-donut__legend">${eyebrow('What you ask for')}${c.mix.map((s) => `<div class="qi-donut__row"><i style="background:${s.color}"></i><span>${esc(s.label)}</span><small>${fmt(s.n)}</small><b>${s.pct}%</b></div>`).join('')}</div>
    </div>`;
  const topics = c.topics.length
    ? `<div class="qi-card">${eyebrow("What it's about")}<span class="qi-h3">${esc(c.topics[0].label)}, most of all</span><span class="qi-muted">In your last ${fmt(c.topicsFrom)} commands.</span>
        <div class="qi-topics">${c.topics.map((t) => `<div class="qi-topic" style="flex:${t.pct};border-color:${t.color}55;background:${t.color}22"><small style="color:${t.color}">${esc(t.label)}</small><b>${t.pct}%</b></div>`).join('')}</div></div>`
    : `<div class="qi-card">${eyebrow("What it's about")}<span class="qi-h3">Not sorted yet</span><p class="qi-p">Topics show once your commands mention work like code, email, planning or writing.</p></div>`;
  const apps = c.apps.length
    ? `<div class="qi-card qi-apps">${eyebrow('Where you ask')}<span class="qi-h3">From ${esc(c.apps[0].name)}, more than anywhere</span><div class="qi-apps__rows">${c.apps.map((a) => `<div class="qi-app">${appTile(a.name)}<div class="qi-app__mid"><span>${esc(a.name)}</span><div class="qi-bar"><i style="width:${a.pct}%"></i></div></div><b>${fmt(a.n)}</b></div>`).join('')}</div></div>`
    : `<div class="qi-card">${eyebrow('Where you ask')}<span class="qi-h3">Nothing yet</span><p class="qi-p">The apps you give commands from show here.</p></div>`;
  const repeats = c.repeats.length
    ? `<section class="qi-card">${eyebrow('Said 5 times or more')}<span class="qi-h3">Your repeat requests</span><div class="qi-quotes">${c.repeats.map((r) => `<div class="qi-quote"><span>“${esc(r.text)}”</span><b>× ${fmt(r.n)}</b></div>`).join('')}</div></section>`
    : '';
  return `<div class="qi">
    <section class="qi-row qi-row--2">${count}${donut}</section>
    ${mixCard(m)}
    <section class="qi-row qi-row--2">${topics}${apps}</section>
    ${repeats}
  </div>`;
}
