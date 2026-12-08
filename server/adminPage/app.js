'use strict';

(function () {
  const API = '/api/enterprise';
  const KEY = 'qmAdminPage';
  const $ = (id) => document.getElementById(id);
  const state = { company: null, email: '', token: null, sections: null, tab: null };

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k instanceof Node ? k : String(k));
    return e;
  }

  function show(id) {
    for (const s of ['signin', 'none', 'app']) $(s).hidden = s !== id;
  }

  function save() {
    sessionStorage.setItem(KEY, JSON.stringify({ company: state.company, email: state.email, token: state.token }));
  }

  function load() {
    try { Object.assign(state, JSON.parse(sessionStorage.getItem(KEY) || '{}')); } catch { }
  }

  function signOut(message) {
    if (state.token) call('POST', '/admin-page/sign-out').catch(() => {});
    state.token = null; state.sections = null; state.tab = null;
    save();
    $('signout').hidden = true;
    $('who').textContent = '';
    startSignIn();
    if (message) $('signin-msg').textContent = message;
  }

  async function call(method, path, body) {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (state.company) headers['x-company-id'] = state.company.id;
    const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'omit', cache: 'no-store' });
    let data = null;
    try { data = await r.json(); } catch { }
    if (!r.ok) {
      const err = new Error((data && data.error) || `The server answered ${r.status}.`);
      err.status = r.status; err.code = data && data.code;
      throw err;
    }
    return data;
  }

  const fmtDate = (s) => (s ? new Date(s).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '-');
  const fmtTime = (s) => (s ? new Date(s).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never');
  const fmtUsd = (n) => (n == null ? '-' : `$${Number(n).toFixed(2)}`);
  const fmtNum = (n) => (n == null ? '-' : Number(n).toLocaleString());
  const yesNo = (b, yes = 'On', no = 'Off') => el('span', { class: `pill ${b ? 'on' : 'off'}`, text: b ? yes : no });
  const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } };

  function stat(n, label) {
    return el('div', { class: 'stat' }, el('div', { class: 'n', text: n }), el('div', { class: 'l', text: label }));
  }

  function table(head, rows, numeric = []) {
    const t = el('table');
    const tr = el('tr');
    head.forEach((h, i) => tr.append(el('th', { class: numeric.includes(i) ? 'num' : '', text: h })));
    t.append(el('thead', {}, tr));
    const tb = el('tbody');
    if (!rows.length) tb.append(el('tr', {}, el('td', { colspan: String(head.length), class: 'muted', text: 'Nothing yet.' })));
    for (const r of rows) {
      const row = el('tr');
      r.forEach((c, i) => row.append(el('td', { class: numeric.includes(i) ? 'num' : '' }, c instanceof Node ? c : String(c == null ? '-' : c))));
      tb.append(row);
    }
    t.append(tb);
    return t;
  }

  function card(title, ...kids) {
    return el('div', { class: 'card' }, el('h2', { text: title }), ...kids);
  }

  const UNMET = {
    image: 'Make or edit an image', map_or_drawing: 'Map or drawing', diagram: 'Diagram', file_conversion: 'Convert a file',
    file_edit: 'Edit a file', web_file: 'File from the web', audio_video: 'Audio or video', app_action: 'Do something in another app',
    data_source: 'Data it has no access to', calculation: 'Calculation', other: 'Other',
  };
  const TOOLS = { data_source: 'Data source', tool: 'Tool', web_search: 'Web search', sandbox: 'Calculation sandbox', file: 'File made' };

  const VIEWS = {
    async people() {
      const d = await call('GET', `/admin-page/people?tz=${encodeURIComponent(tz())}`);
      return [
        el('div', { class: 'grid' },
          stat(`${d.seats.members} of ${d.seats.total}`, 'Seats used'),
          stat(fmtNum(d.seats.invited), 'Invites waiting'),
          stat(d.domainJoin ? 'On' : 'Off', 'Join with a company email'),
          stat(fmtDate(d.licenseEndsAt), 'Licence ends')),
        card('Members', table(['Name', 'Email', 'Role', 'Joined', 'Last active'],
          d.members.map((m) => [m.name || '-', m.email, m.role === 'admin' ? 'Admin' : 'Member', fmtDate(m.joinedAt), fmtTime(m.lastActiveAt)]))),
        card('Invites waiting', table(['Email', 'Role', 'Invited', 'Email sent'],
          d.invites.map((i) => [i.email, i.role === 'admin' ? 'Admin' : 'Member', fmtDate(i.invitedAt), i.sentAt ? fmtDate(i.sentAt) : 'not sent']))),
      ];
    },

    async usage() {
      const range = state.range || 'month';
      const d = await call('GET', `/admin-page/usage?range=${encodeURIComponent(range)}&tz=${encodeURIComponent(tz())}`);
      const pick = el('select', { id: 'range', 'aria-label': 'Period' });
      for (const [v, l] of [['7d', 'Last 7 days'], ['month', 'This month'], ['90d', 'Last 90 days']]) {
        const o = el('option', { value: v, text: l });
        if (v === d.range) o.selected = true;
        pick.append(o);
      }
      pick.addEventListener('change', () => { state.range = pick.value; render(); });
      const max = Math.max(1, ...d.perDay.map((p) => p.requests));
      const bars = el('div', { class: 'bars', role: 'img', 'aria-label': 'Requests per day' });
      for (const p of d.perDay) {
        const b = el('div', { title: `${p.day}: ${p.requests} requests, ${p.errors} errors` });
        b.style.height = `${Math.round((p.requests / max) * 100)}%`;
        bars.append(b);
      }
      const first = d.perDay[0], last = d.perDay[d.perDay.length - 1];
      return [
        el('div', { class: 'row' }, el('label', { for: 'range', text: 'Period' }), pick),
        el('div', { class: 'grid' },
          stat(fmtNum(d.requests.count), 'Requests'),
          stat(fmtNum(d.people.active), 'People who used it'),
          stat(fmtNum(d.errors.count), 'Errors'),
          stat(d.spend.budgetUsd ? `${fmtUsd(d.spend.companyUsd)} of ${fmtUsd(d.spend.budgetUsd)}` : fmtUsd(d.spend.companyUsd), d.spend.budgetUsd ? 'AI cost against the monthly budget' : 'AI cost (no budget set)'),
          stat(d.latency.medianMs == null ? '-' : `${(d.latency.medianMs / 1000).toFixed(1)} s`, 'Typical answer time')),
        card('Requests per day', bars, el('div', { class: 'axis' }, el('span', { text: first ? first.day : '' }), el('span', { text: last ? last.day : '' }))),
        card('Most active people', table(['Name', 'Email', 'Requests', 'AI cost'], d.topPeople.map((p) => [p.name || '-', p.email || '-', fmtNum(p.requests), fmtUsd(p.companyUsd)]), [2, 3])),
        card('What people used', table(['Feature', 'Requests'], d.byFeature.map((f) => [f.label, fmtNum(f.requests)]), [1])),
        card('Data source calls', table(['Data source', 'Calls', 'Failed'], d.dataSourceCalls.map((s) => [s.name, fmtNum(s.calls), fmtNum(s.failures)]), [1, 2])),
        card('Requests the agent could not do', table(['Kind of request', 'Times', 'Tools used in those answers'],
          (d.unmetRequests || []).map((u) => [UNMET[u.kind] || u.kind, fmtNum(u.count), (u.tools || []).map((t) => `${TOOLS[t.tool] || t.tool} ${fmtNum(t.count)}`).join(', ') || '-']), [1])),
        card('AI models', table(['Model', 'Requests', 'AI cost'], d.byModel.map((m) => [m.label, fmtNum(m.requests), fmtUsd(m.companyUsd)]), [1, 2])),
      ];
    },

    async sources() {
      const d = await call('GET', '/admin-page/sources');
      const SIGN = { each: 'Each person signs in', shared: 'One shared sign-in', none: 'No sign-in' };
      const polRows = (d.policies || []).map((p) => [p.name, p.setting, p.since ? fmtDate(p.since) : 'default']);
      return [
        card('Data sources', table(['Name', 'Sign-in', 'Status', 'Tools on'],
          d.dataSources.map((s) => [s.name, SIGN[s.signIn] || s.signIn, el('span', { class: `pill ${s.status === 'connected' ? 'on' : s.status === 'error' ? 'bad' : 'off'}`, text: s.status }), `${s.tools.on} of ${s.tools.total}`]), [3])),
        card('Policies', table(['Policy', 'Setting', 'Set on'], polRows)),
      ];
    },

    async server() {
      const d = await call('GET', '/admin-page/server');
      const feats = d.features ? Object.values(d.features).map((f) => [f.title, yesNo(f.on)]) : [];
      return [
        el('div', { class: 'grid' },
          stat(d.server.database === 'ok' ? 'Healthy' : 'Problem', 'Server'),
          stat(d.server.commit || '-', 'Server version'),
          stat(d.license.ok ? 'Active' : 'Not active', 'Licence'),
          stat(fmtDate(d.license.validUntil), d.license.kind === 'server' ? 'Licence confirmed until' : 'Licence ends'),
          stat(d.sandbox.configured ? 'Set up' : 'Not set up', 'Calculation sandbox')),
        card('Features', table(['Feature', 'State'], feats)),
        card('AI keys', el('p', { class: 'muted', text: 'Only whether a key is there is shown. Keys are never shown on this page.' }),
          table(['Provider', 'Key', 'Status'], d.aiKeys.map((k) => [k.label, yesNo(k.present, 'Present', 'Absent'), k.status || '-']))),
        el('p', { class: 'muted', text: `Checked ${fmtTime(d.server.checkedAt)}. Your provider changes these settings.` }),
      ];
    },
  };

  function tabs() {
    const nav = $('tabs');
    nav.replaceChildren();
    nav.setAttribute('role', 'tablist');
    for (const [name, s] of Object.entries(state.sections)) {
      if (!s.on) continue;
      const b = el('button', { type: 'button', role: 'tab', 'aria-selected': String(state.tab === name), text: s.title });
      b.addEventListener('click', () => { state.tab = name; tabs(); render(); });
      nav.append(b);
    }
  }

  async function render() {
    const view = $('view');
    $('app-msg').textContent = '';
    view.replaceChildren(el('p', { class: 'muted', text: 'Loading...' }));
    try {
      const parts = await VIEWS[state.tab]();
      view.replaceChildren(...parts);
    } catch (e) {
      view.replaceChildren();
      if (e.status === 401) return signOut('Your sign-in ended. Sign in again.');
      $('app-msg').textContent = e.message;
    }
  }

  async function openApp() {
    try {
      const d = await call('GET', '/admin-page/sections');
      state.sections = d.sections;
      $('org').textContent = d.company.name;
      document.title = `${d.company.name} admin`;
      $('who').textContent = state.email;
      $('signout').hidden = false;
      const on = Object.keys(d.sections).filter((n) => d.sections[n].on);
      if (!on.length) {
        $('none-msg').textContent = 'Your provider has not turned on any part of this page for your organization yet.';
        return show('none');
      }
      if (!on.includes(state.tab)) state.tab = on[0];
      show('app');
      tabs();
      render();
    } catch (e) {
      if (e.status === 401) return signOut('Your sign-in ended. Sign in again.');
      if (e.code === 'not_admin' || e.code === 'not_a_member') return signOut(e.message);
      show('none');
      $('none-msg').textContent = e.message;
    }
  }

  function startSignIn() {
    show('signin');
    $('email-form').hidden = false;
    $('code-form').hidden = true;
    $('signin-msg').textContent = '';
    if (state.email) $('email').value = state.email;
  }

  $('email-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const email = $('email').value.trim();
    $('signin-msg').textContent = '';
    try {
      await call('POST', '/admin-page/sign-in/start', { email });
      state.email = email; save();
      $('email-form').hidden = true;
      $('code-form').hidden = false;
      $('code').value = '';
      $('code').focus();
      $('signin-msg').textContent = "If this email belongs to an admin, a code is on its way.";
    } catch (e) { $('signin-msg').textContent = e.message; }
  });

  $('code-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('signin-msg').textContent = '';
    try {
      const r = await call('POST', '/admin-page/sign-in/verify', { email: state.email, code: $('code').value.trim() });
      state.token = r.token; state.company = r.company; save();
      $('org').textContent = r.company.name;
      openApp();
    } catch (e) { $('signin-msg').textContent = e.message; }
  });

  $('back').addEventListener('click', startSignIn);
  $('signout').addEventListener('click', () => signOut(''));

  async function start() {
    load();
    if (state.company && state.token) return openApp();
    try {
      const d = await call('GET', '/admin-page/companies');
      const list = d.companies || [];
      if (!list.length && !d.askEmail) {
        show('none');
        $('none-msg').textContent = 'The admin page is not turned on on this server.';
        return;
      }
      if (list.length === 1) {
        state.company = list[0]; save();
        $('org').textContent = list[0].name;
      }
      startSignIn();
    } catch (e) {
      show('none');
      $('none-msg').textContent = e.message;
    }
  }

  start();
})();
