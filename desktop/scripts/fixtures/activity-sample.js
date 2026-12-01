'use strict';

/**
 * activity-sample.js — what the activity console's routes answer
 * (server/companyActivity.js, ADR 0037 addendum 2026-11-06, phase 3) for a
 * made-up 30-seat company, "Acme". Not real people or real numbers.
 *
 * Two scripts draw on it: admin-activity-probe.js (checks on the real page)
 * and admin-activity-preview.js (the real page in a browser, to click
 * through). `overview('month')` is what the probe's checks were written
 * against; the other ranges are drawn from the same days.
 */

const RAW = [48, 231, 254, 262, 248, 219, 61, 44, 238, 259, 266, 251, 214, 57, 39, 242, 263, 271, 255, 222, 66, 52, 249, 131];
const ERR = [0, 1, 2, 1, 2, 1, 0, 0, 1, 2, 3, 1, 1, 0, 0, 2, 1, 3, 2, 1, 0, 0, 2, 1];
// A working day by the hour: quiet at night, busy from nine.
const HOURLY = [0, 0, 0, 0, 0, 1, 2, 8, 24, 31, 29, 27, 22, 25, 30, 28, 24, 15, 8, 4, 2, 1, 1, 0];

const ids = {
  priya: '11111111-0000-4000-8000-000000000001', john: '11111111-0000-4000-8000-000000000002', sarah: '11111111-0000-4000-8000-000000000003',
  mike: '11111111-0000-4000-8000-000000000004', dana: '11111111-0000-4000-8000-000000000005', omar: '11111111-0000-4000-8000-000000000006',
  lena: '11111111-0000-4000-8000-000000000007',
};

const BRAND = { enterprise: true, companyId: '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c', name: 'Acme', dotName: 'MagicDot', logoDataUrl: null, needsActivation: false };
const ME = { ok: true, role: 'admin', email: 'dana@acme.com', seats: { total: 30, members: 26, invited: 1 } };

function sampleActivity(now = new Date()) {
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const at = (minsAgo) => new Date(now.getTime() - minsAgo * 60000).toISOString();
  const todayAt = (h, m) => { const d = new Date(now); d.setHours(h, m, 0, 0); return d.toISOString(); };
  // The last `days` days, today last; a day's numbers depend only on how long ago it was.
  const lastDays = (days) => Array.from({ length: days }, (_, i) => {
    const back = days - 1 - i;
    const k = ((RAW.length - 1 - back) % RAW.length + RAW.length) % RAW.length;
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    return { day: ymd(d), requests: RAW[k], errors: ERR[k] };
  });

  const MONTH = {
    ok: true, range: 'month', tz: 'UTC', people: { active: 23, seats: 30, members: 26 },
    requests: { count: 4442, previous: 3966 },
    tokens: { input: 14_900_000, output: 3_300_000 },
    spend: { companyUsd: 412.3, budgetUsd: 1000, budgetPct: 41, monthUsd: 412.3 },
    errors: { count: 27 },
    latency: { medianMs: 1900, p95Ms: 6400 },
    byFeature: [
      { feature: 'command', label: 'Commands', requests: 1811 }, { feature: 'chat', label: 'Chat', requests: 1019 },
      { feature: 'dictation', label: 'Dictation', requests: 781 }, { feature: 'quickdot', label: 'Note transforms', requests: 473 },
      { feature: 'meeting', label: 'Meetings', requests: 198 }, { feature: 'dictation_cleanup', label: 'Dictation clean-up', requests: 160 },
    ],
    byModel: [
      { model: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', requests: 2600, companyUsd: 251.1 },
      { model: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', requests: 410, companyUsd: 132.4 },
      { model: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5', requests: 633, companyUsd: 28.8 },
    ],
    topPeople: [
      { userId: ids.priya, name: 'Priya Nair', email: 'priya@acme.com', requests: 598, companyUsd: 54.1 },
      { userId: ids.john, name: 'John Park', email: 'john@acme.com', requests: 472, companyUsd: 46.2 },
      { userId: ids.sarah, name: 'Sarah Kim', email: 'sarah@acme.com', requests: 451, companyUsd: 38.4 },
      { userId: ids.mike, name: 'Mike Chen', email: 'mike@acme.com', requests: 397, companyUsd: 35.6 },
      { userId: ids.dana, name: 'Dana Ruiz', email: 'dana@acme.com', requests: 349, companyUsd: 31.15 },
    ],
    attention: [
      { kind: 'source', tone: 'bad', page: 'sources', title: 'The Compass data source failed 3 times today', detail: 'HTTP 403 Forbidden. Check it under Data sources.', at: at(48) },
      { kind: 'update', tone: 'warn', page: 'people', title: "2 people's apps can't update", detail: 'Their update keeps failing to install. Send them the installer link: one install by hand fixes it. The newest is 1.0.15.' },
      { kind: 'budget', tone: 'info', page: 'keys', title: 'Budget: 41% used', detail: 'On pace for about 52% by the end of the month.' },
    ],
  };

  /** The Overview for a range: this month as the probe knows it; the others scaled from the same days. */
  function overview(range = 'month') {
    const perDay = range === 'today' ? lastDays(1) : range === '7d' ? lastDays(7) : range === '90d' ? lastDays(90) : lastDays(now.getDate());
    const perHour = range === 'today' ? HOURLY.slice(0, now.getHours() + 1).map((v, hour) => ({ hour, requests: v, errors: hour === 10 && v ? 1 : 0 })) : [];
    if (range === 'month' || !['today', '7d', '90d'].includes(range)) {
      return { ...MONTH, from: `${perDay[0].day}T00:00:00.000Z`, to: now.toISOString(), perDay, perHour: [] };
    }
    const count = range === 'today' ? perHour.reduce((a, h) => a + h.requests, 0) : perDay.reduce((a, d) => a + d.requests, 0);
    const errors = range === 'today' ? perHour.reduce((a, h) => a + h.errors, 0) : perDay.reduce((a, d) => a + d.errors, 0);
    const f = count / MONTH.requests.count;
    const scale = (n) => Math.round(n * f);
    const usd = (n) => Math.round(n * f * 100) / 100;
    return {
      ...MONTH, range, from: `${perDay[0].day}T00:00:00.000Z`, to: now.toISOString(), perDay, perHour,
      people: { ...MONTH.people, active: Math.max(1, Math.min(23, Math.round(23 * Math.sqrt(f * 1.4)))) },
      requests: { count, previous: Math.round(count * 0.91) },
      tokens: { input: scale(MONTH.tokens.input), output: scale(MONTH.tokens.output) },
      spend: { ...MONTH.spend, companyUsd: usd(MONTH.spend.companyUsd) },
      errors: { count: errors },
      byFeature: MONTH.byFeature.map((x) => ({ ...x, requests: scale(x.requests) })).filter((x) => x.requests > 0),
      byModel: MONTH.byModel.map((x) => ({ ...x, requests: scale(x.requests), companyUsd: usd(x.companyUsd) })),
      topPeople: MONTH.topPeople.map((x) => ({ ...x, requests: scale(x.requests), companyUsd: usd(x.companyUsd) })),
    };
  }

  const app = (version, platform, status) => ({
    version, platform, update: status === 'cant_update' ? 'failed' : status === 'update_ready' ? 'downloaded' : 'none',
    updateVersion: status === 'cant_update' || status === 'update_ready' ? '1.0.15' : null, status,
  });
  const people = {
    ok: true, range: 'month', tz: 'UTC', latestVersion: '1.0.15',
    people: [
      { userId: ids.priya, name: 'Priya Nair', email: 'priya@acme.com', role: 'member', joinedAt: '2026-10-12T09:00:00Z', lastSeenAt: at(2), requests: 598, companyUsd: 54.1, errors: 2, medianMs: 1700, byFeature: { command: 262, chat: 131, dictation: 98, quickdot: 71, meeting: 22, dictation_cleanup: 14 }, app: app('1.0.15', 'windows', 'up_to_date') },
      { userId: ids.john, name: 'John Park', email: 'john@acme.com', role: 'member', joinedAt: '2026-10-12T09:00:00Z', lastSeenAt: at(18), requests: 472, companyUsd: 46.2, errors: 1, medianMs: 1800, byFeature: { command: 215, chat: 120, dictation: 61, quickdot: 33, meeting: 25, dictation_cleanup: 18 }, app: app('1.0.15', 'mac', 'up_to_date') },
      { userId: ids.sarah, name: 'Sarah Kim', email: 'sarah@acme.com', role: 'member', joinedAt: '2026-10-14T09:00:00Z', lastSeenAt: at(65), requests: 451, companyUsd: 38.4, errors: 3, medianMs: 2100, byFeature: { command: 201, chat: 98, dictation: 87, quickdot: 44, meeting: 12, dictation_cleanup: 9 }, app: app('1.0.13', 'windows', 'cant_update') },
      { userId: ids.mike, name: 'Mike Chen', email: 'mike@acme.com', role: 'member', joinedAt: '2026-10-12T09:00:00Z', lastSeenAt: todayAt(9, 12), requests: 397, companyUsd: 35.6, errors: 0, medianMs: 1900, byFeature: { command: 170, chat: 96, dictation: 70, quickdot: 39 }, app: app('1.0.15', 'windows', 'up_to_date') },
      { userId: ids.dana, name: 'Dana Ruiz', email: 'dana@acme.com', role: 'admin', joinedAt: '2026-10-10T09:00:00Z', lastSeenAt: at(0.2), requests: 349, companyUsd: 31.15, errors: 1, medianMs: 1600, byFeature: { command: 150, chat: 82, dictation: 60, quickdot: 31 }, app: app('1.0.15', 'mac', 'up_to_date') },
      { userId: ids.omar, name: 'Omar Haddad', email: 'omar@acme.com', role: 'member', joinedAt: '2026-10-20T09:00:00Z', lastSeenAt: at(26 * 60), requests: 288, companyUsd: 24.9, errors: 4, medianMs: 2400, byFeature: { command: 131, chat: 61, dictation: 52 }, app: app('1.0.13', 'windows', 'cant_update') },
      { userId: ids.lena, name: 'Lena Fischer', email: 'lena@acme.com', role: 'member', joinedAt: '2026-11-02T09:00:00Z', lastSeenAt: at(3 * 24 * 60), requests: 112, companyUsd: 9.8, errors: 0, medianMs: 2000, byFeature: { command: 50, chat: 25, dictation: 20 }, app: app('1.0.14', 'windows', 'update_ready') },
    ],
    invites: [{ email: 'tom@acme.com', role: 'member', sentAt: '2026-11-20T09:00:00Z' }],
  };

  let n = 0;
  const rid = () => `7c9e6679-7425-40de-944b-e07fc1f9${String(++n).padStart(4, '0')}`;
  const R = (o) => ({
    id: rid(), at: at(1), userId: ids.priya, name: 'Priya Nair', email: 'priya@acme.com', feature: 'command', featureLabel: 'Commands',
    model: 'anthropic/claude-sonnet-5.5', modelLabel: 'Claude Sonnet 5.5', provider: 'anthropic', paidBy: 'company', inputTokens: 3210, outputTokens: 412,
    companyUsd: 0.016, durationMs: 2100, firstMs: 800, status: 'ok', errorCode: null, errorText: null, appVersion: '1.0.15', platform: 'windows', sources: [], ...o,
  });
  const requests = {
    ok: true, next: null,
    requests: [
      R({ at: at(0.5) }),
      R({ at: at(1), userId: ids.mike, name: 'Mike Chen', email: 'mike@acme.com', feature: 'quickdot', featureLabel: 'Note transforms', model: 'anthropic/claude-haiku-5.5', modelLabel: 'Claude Haiku 5.5', inputTokens: 512, outputTokens: 140, companyUsd: 0.0001, durationMs: 800, firstMs: 300 }),
      R({ at: at(2), userId: ids.dana, name: 'Dana Ruiz', email: 'dana@acme.com', status: 'warn', errorCode: 'data_source', inputTokens: 6120, outputTokens: 820, companyUsd: 0.031, durationMs: 4400, firstMs: 1100, appVersion: '1.0.15', platform: 'mac',
        sources: [{ name: 'Compass', tool: 'find', ms: 1400, ok: false, error: 'HTTP 403 Forbidden' }] }),
      R({ at: at(2.5), userId: ids.john, name: 'John Park', email: 'john@acme.com', feature: 'meeting', featureLabel: 'Meetings', model: 'anthropic/claude-opus-5.5', modelLabel: 'Claude Opus 5.5', inputTokens: 18400, outputTokens: 1210, companyUsd: 0.098, durationMs: 9800, firstMs: null, platform: 'mac' }),
      R({ at: at(4), userId: ids.sarah, name: 'Sarah Kim', email: 'sarah@acme.com', feature: 'chat', featureLabel: 'Chat', inputTokens: 2880, outputTokens: 655, companyUsd: 0.018, durationMs: 2600, firstMs: 900, appVersion: '1.0.13' }),
      R({ at: at(5), userId: ids.omar, name: 'Omar Haddad', email: 'omar@acme.com', status: 'error', errorCode: 'byok_no_credit', errorText: 'Your organization’s AI account is out of credit. Let your admin know.', model: null, modelLabel: null, inputTokens: 0, outputTokens: 0, companyUsd: 0, durationMs: 320, firstMs: null, appVersion: '1.0.13' }),
      R({ at: at(8), userId: ids.lena, name: 'Lena Fischer', email: 'lena@acme.com', feature: 'dictation_cleanup', featureLabel: 'Dictation clean-up', model: 'anthropic/claude-haiku-5.5', modelLabel: 'Claude Haiku 5.5', paidBy: 'quickmind', provider: null, inputTokens: 640, outputTokens: 410, companyUsd: 0, durationMs: 900, firstMs: null, appVersion: '1.0.14' }),
      R({ at: at(9), feature: 'command', inputTokens: 6120, outputTokens: 820, companyUsd: 0.031, durationMs: 4400, firstMs: 1100, sources: [{ name: 'Compass', tool: 'search', ms: 1200, ok: true }] }),
      R({ at: at(10), userId: ids.john, name: 'John Park', email: 'john@acme.com', feature: 'dictation', featureLabel: 'Dictation', model: null, modelLabel: null, paidBy: 'quickmind', provider: null, inputTokens: 0, outputTokens: 0, companyUsd: 0, durationMs: 14200, firstMs: null, platform: 'mac' }),
      R({ at: at(11), userId: ids.sarah, name: 'Sarah Kim', email: 'sarah@acme.com', status: 'stopped', inputTokens: 420, outputTokens: 96, companyUsd: 0.0021, durationMs: 1700, firstMs: 300, appVersion: '1.0.13' }),
    ],
  };

  const changes = {
    ok: true, next: null,
    changes: [
      { id: 'c1', at: at(12), action: 'policy.set', summary: 'Screen context: Off for everyone (was off, each person can turn it on)', by: { name: 'Dana Ruiz', email: 'dana@acme.com' } },
      { id: 'c2', at: at(3 * 60), action: 'models.set', summary: 'Models: chosen per task (commands and chat: Claude Sonnet 5.5; quick actions: Claude Haiku 5.5; long documents and meetings: Claude Opus 5.5; web answers: Claude Sonnet 5.5)', by: { name: 'Dana Ruiz', email: 'dana@acme.com' } },
      { id: 'c3', at: at(27 * 60), action: 'key.add', summary: 'Added the Anthropic key …7f2c', by: { name: 'Jordan Lee', email: 'jordan@acme.com' } },
      { id: 'c4', at: at(4 * 24 * 60), action: 'invite.send', summary: 'Invited tom@acme.com as a member', by: { name: 'Jordan Lee', email: 'jordan@acme.com' } },
      { id: 'c5', at: at(9 * 24 * 60), action: 'budget.set', summary: 'Monthly budget: $1,000, admins emailed at 80% (was none)', by: null },
    ],
  };

  return { ids, brand: BRAND, me: ME, overview, people, requests, changes };
}

module.exports = { sampleActivity, BRAND, ME };
