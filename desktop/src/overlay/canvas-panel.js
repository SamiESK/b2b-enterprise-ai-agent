import { renderMarkdown, toMarkdown } from '../shared/canvas-doc.js';
import { CANVAS_ICON } from '../shared/canvas-button.js';

const BY_TEXT = { person: 'edited by you', agent: 'changed by the agent', file: 'opened from a file', restore: 'restored' };

export function versionLabel(shown, latest) {
  if (!shown) return 'No document yet';
  const of = latest && latest.version !== shown.version ? ` of ${latest.version}` : '';
  const by = BY_TEXT[shown.by] ? `, ${BY_TEXT[shown.by]}` : '';
  return `Version ${shown.version}${of}${by}`;
}

const enc = (id) => encodeURIComponent(String(id || ''));

export function createCanvasPanel({ api, host, tabBar, doc = document }) {
  const state = { on: false, open: false, conv: null, latest: null, shown: null, versions: [], busy: false, saving: false };

  const panel = doc.createElement('aside');
  panel.className = 'qm-canvas';
  panel.setAttribute('aria-label', 'Canvas');
  panel.hidden = true;

  const head = doc.createElement('div');
  head.className = 'qm-canvas__head';
  const title = doc.createElement('div');
  title.className = 'qm-canvas__title';
  title.textContent = 'Canvas';
  const label = doc.createElement('div');
  label.className = 'qm-canvas__version';
  const titleWrap = doc.createElement('div');
  titleWrap.append(title, label);

  const mk = (text, act, hint) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'qm-canvas__btn';
    b.textContent = text;
    b.dataset.canvasAct = act;
    if (hint) b.title = hint;
    return b;
  };
  const back = mk('Back', 'back', 'Show the version before this one');
  const fwd = mk('Next', 'next', 'Show the version after this one');
  const restore = mk('Use this version', 'restore', 'Make this version the current one again');
  const save = mk('Save', 'save', 'Save your edits as a new version');
  const word = mk('Word', 'docx', 'Export this version as a Word file');
  const pdf = mk('PDF', 'pdf', 'Export this version as a PDF file');
  const close = mk('Close', 'close', 'Close the canvas. The document stays with this chat.');
  const tools = doc.createElement('div');
  tools.className = 'qm-canvas__tools';
  tools.append(back, fwd, restore, save, word, pdf, close);
  head.append(titleWrap, tools);

  const editor = doc.createElement('div');
  editor.className = 'qm-canvas__doc';
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('aria-multiline', 'true');
  editor.setAttribute('aria-label', 'Canvas document');
  editor.spellcheck = true;

  const empty = doc.createElement('div');
  empty.className = 'qm-canvas__empty';
  empty.textContent = 'The canvas is empty. Write here, or ask the agent to write a document.';

  const note = doc.createElement('div');
  note.className = 'qm-canvas__note';
  note.setAttribute('role', 'status');

  panel.append(head, empty, editor, note);
  host.appendChild(panel);

  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'chats-new-btn qm-canvas-toggle';
  toggle.title = 'Canvas';
  toggle.setAttribute('aria-label', 'Canvas');
  toggle.innerHTML = CANVAS_ICON;
  toggle.hidden = true;
  if (tabBar) tabBar.appendChild(toggle);

  const say = (text, kind = '') => { note.textContent = text || ''; note.dataset.kind = kind; };
  const viewingOld = () => !!(state.shown && state.latest && state.shown.version !== state.latest.version);
  const baseText = () => (state.latest ? state.latest.content : '');
  const isDirty = () => !viewingOld() && toMarkdown(editor) !== baseText();

  function paint() {
    label.textContent = versionLabel(state.shown, state.latest);
    editor.replaceChildren(renderMarkdown(state.shown ? state.shown.content : '', doc));
    const old = viewingOld();
    editor.setAttribute('contenteditable', old || state.busy ? 'false' : 'true');
    panel.classList.toggle('is-old', old);
    panel.classList.toggle('is-busy', state.busy);
    empty.hidden = !!state.shown;
    const nums = state.versions.map((v) => v.version);
    const at = state.shown ? state.shown.version : 0;
    back.disabled = !nums.some((n) => n < at);
    fwd.disabled = !old;
    restore.hidden = !old;
    save.hidden = old;
    word.disabled = pdf.disabled = !state.shown;
  }

  function show(open) {
    state.open = open;
    panel.hidden = !open;
    if (host.classList) host.classList.toggle('qm-canvas-open', open);
    toggle.classList.toggle('is-on', open);
  }

  async function call(method, path, body) {
    const r = await api.canvasCall(method, path, body);
    if (r && r.ok === false && r.code === 'feature_off') await setOn(false);
    return r || { ok: false, error: 'No answer from the app.' };
  }

  async function reload() {
    const r = await call('GET', `/api/canvas/${enc(state.conv)}`);
    if (!r.ok) { say(r.error, 'error'); return false; }
    state.latest = r.data.document || null;
    state.shown = state.latest;
    state.versions = Array.isArray(r.data.versions) ? r.data.versions : [];
    paint();
    return true;
  }

  async function setOn(on) {
    state.on = on === true;
    toggle.hidden = !state.on;
    if (doc.body && doc.body.classList) doc.body.classList.toggle('qm-canvas-on', state.on);
    if (!state.on && state.open) show(false);
  }

  async function refreshStatus(opts) {
    let on = false;
    try { on = (await api.canvasOn(opts)) === true; } catch { on = false; }
    await setOn(on);
    return on;
  }

  async function open(conversationId) {
    if (!state.on) return false;
    state.conv = await api.canvasConversation(conversationId || undefined);
    if (!state.conv) { say('The canvas is not available for this chat.', 'error'); return false; }
    show(true);
    say('');
    return reload();
  }

  async function saveEdits() {
    if (!state.open || !isDirty() || state.saving) return true;
    const content = toMarkdown(editor);
    if (!content.trim()) { say('The document is empty, so there is nothing to save.', 'error'); return false; }
    state.saving = true;
    try {
      const r = await call('POST', `/api/canvas/${enc(state.conv)}`, { content, baseVersion: state.latest ? state.latest.version : 0 });
      if (!r.ok) {
        if (r.code === 'canvas_changed') { await reload(); say('The document changed somewhere else. It is shown again; make your edit once more.', 'error'); }
        else say(r.error, 'error');
        return false;
      }
      state.latest = r.data.document;
      state.shown = state.latest;
      state.versions = [{ ...state.latest }, ...state.versions].filter((v, i, a) => a.findIndex((x) => x.version === v.version) === i);
      if (r.data.document.dropped) state.versions = state.versions.slice(0, r.data.document.maxVersions || state.versions.length);
      paint();
      say([`Saved as version ${state.latest.version}.`, r.data.document.droppedNote || ''].filter(Boolean).join(' '));
      return true;
    } finally { state.saving = false; }
  }

  async function step(dir) {
    if (isDirty() && !(await saveEdits())) return;
    const at = state.shown ? state.shown.version : 0;
    const nums = state.versions.map((v) => v.version).sort((a, b) => a - b);
    const target = dir < 0 ? nums.filter((n) => n < at).pop() : nums.find((n) => n > at);
    if (target == null) return;
    if (state.latest && target === state.latest.version) { state.shown = state.latest; paint(); say(''); return; }
    const r = await call('GET', `/api/canvas/${enc(state.conv)}/versions/${target}`);
    if (!r.ok) { say(r.error, 'error'); return; }
    state.shown = r.data.document;
    paint();
    say(`This is version ${target}. Use this version to keep working from it.`);
  }

  async function restoreShown() {
    if (!viewingOld()) return;
    const r = await call('POST', `/api/canvas/${enc(state.conv)}/restore`, { version: state.shown.version });
    if (!r.ok) { say(r.error, 'error'); return; }
    const from = state.shown.version;
    await reload();
    say([`Version ${from} is now the current version (${state.latest.version}).`, r.data.document.droppedNote || ''].filter(Boolean).join(' '));
  }

  async function exportAs(type) {
    if (isDirty() && !(await saveEdits())) return;
    if (!state.shown) return;
    say(type === 'pdf' ? 'Making the PDF file...' : 'Making the Word file...');
    const r = await call('POST', `/api/canvas/${enc(state.conv)}/export`, { type, version: state.shown.version });
    if (!r.ok) { say(r.error, 'error'); return; }
    const f = r.data.file;
    let saved = null;
    try { saved = await api.downloadFile(f.filename, f.base64); } catch { saved = null; }
    say(saved && saved.path ? `Saved ${f.filename} to Downloads.` : `Could not save ${f.filename}.`, saved && saved.path ? '' : 'error');
  }

  async function openFromFile(spec, conversationId) {
    if (!state.on && !(await refreshStatus({ fresh: true }))) return false;
    if (!state.open || conversationId) { if (!(await open(conversationId))) return false; }
    if (isDirty() && !(await saveEdits())) return false;
    const r = await call('POST', `/api/canvas/${enc(state.conv)}/from-file`, { spec });
    if (!r.ok) { say(r.error, 'error'); return false; }
    await reload();
    say([`Opened ${spec.filename || 'the file'} as version ${state.latest.version}.`, r.data.document.droppedNote || ''].filter(Boolean).join(' '));
    return true;
  }

  async function beforeSend() {
    if (!state.on || !state.open || !state.conv) return null;
    if (isDirty()) await saveEdits();
    state.busy = true;
    paint();
    return { open: true, version: state.latest ? state.latest.version : 0 };
  }

  function replyDone() {
    if (!state.busy) return;
    state.busy = false;
    if (state.open) paint();
  }

  function agentChanged(d) {
    const c = d && d.canvas;
    if (!c || !state.open || (d.conversationId && d.conversationId !== state.conv)) return;
    state.latest = { version: c.version, content: c.content, by: c.by || 'agent', note: c.note || '', at: c.at || null };
    state.shown = state.latest;
    state.versions = [{ ...state.latest, chars: (c.content || '').length }, ...state.versions.filter((v) => v.version !== c.version)];
    if (c.dropped) state.versions = state.versions.slice(0, Math.max(1, state.versions.length - c.dropped));
    paint();
    say([`The agent saved version ${c.version}${c.note ? `: ${c.note.replace(/[.\s]+$/, '')}` : ''}.`, c.droppedNote || ''].filter(Boolean).join(' '));
  }

  async function chatChanged() {
    state.busy = false;
    await refreshStatus();
    if (!state.open) return;
    await open();
  }

  toggle.addEventListener('click', () => { if (state.open) { saveEdits(); show(false); } else open(); });
  close.addEventListener('click', async () => { await saveEdits(); show(false); });
  save.addEventListener('click', () => saveEdits());
  back.addEventListener('click', () => step(-1));
  fwd.addEventListener('click', () => step(1));
  restore.addEventListener('click', () => restoreShown());
  word.addEventListener('click', () => exportAs('docx'));
  pdf.addEventListener('click', () => exportAs('pdf'));
  editor.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); saveEdits(); }
  });
  editor.addEventListener('input', () => { if (!state.shown) empty.hidden = true; });

  return { state, panel, editor, toggle, refreshStatus, setOn, open, reload, saveEdits, step, restoreShown, exportAs, openFromFile, beforeSend, replyDone, agentChanged, chatChanged, isDirty, show };
}

export function initCanvasPanel({ win = window, doc = document } = {}) {
  const api = win.electronAPI;
  const host = doc.getElementById('historyView');
  if (!api || typeof api.canvasCall !== 'function' || !host) return null;
  const c = createCanvasPanel({ api, host, tabBar: host.querySelector('.chats-tab-bar'), doc });
  try { api.onCanvasUpdated((d) => c.agentChanged(d)); } catch { }
  try { api.onCanvasChatChanged(() => c.chatChanged()); } catch { }
  try { api.onOverlayChatDone(() => c.replyDone()); } catch { }
  try { api.onOverlayChatError(() => c.replyDone()); } catch { }
  try {
    api.onCanvasOpen(async ({ conversationId, spec } = {}) => {
      if (conversationId && typeof win._qm_openConversation === 'function' && typeof api.getChatHistory === 'function') {
        const all = await api.getChatHistory().catch(() => []);
        const session = (Array.isArray(all) ? all : []).find((s) => s && s.id === conversationId);
        if (session) win._qm_openConversation(session, { conversationId });
      }
      if (spec) await c.openFromFile(spec, conversationId);
      else await c.open(conversationId);
    });
  } catch { }
  c.refreshStatus();
  win._qm_canvas = c;
  return c;
}
