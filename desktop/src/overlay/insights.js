import { getStats, saveStats, upgradeStats } from './stats.js';
import { buildInsightsModel } from './insights-model.js';
import { usageHtml, voiceHtml, commandsHtml } from './insights-view.js';
import { openShare } from './insights-share.js';

const PANELS = [['qmInsUsage', usageHtml], ['qmInsVoice', voiceHtml], ['qmInsCommands', commandsHtml]];

let _model = null;

function _draw(model) {
  _model = model;
  for (const [id, view] of PANELS) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = view(model);
  }
  _fillAppIcons();
}

let _iconSeq = 0;
async function _fillAppIcons() {
  const seq = ++_iconSeq;
  const names = [...new Set([...document.querySelectorAll('.qi-app__tile[data-app]')].map((t) => t.dataset.app).filter(Boolean))];
  if (!names.length) return;
  let icons = null;
  try { icons = await window.electronAPI.insightsAppIcons?.(names); } catch { icons = null; }
  if (seq !== _iconSeq || !icons || typeof icons !== 'object') return;
  for (const t of document.querySelectorAll('.qi-app__tile[data-app]')) {
    const src = icons[t.dataset.app];
    if (typeof src !== 'string' || !/^data:image\//.test(src)) continue;
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    t.replaceChildren(img);
    t.classList.add('qi-app__tile--icon');
  }
}

async function _dictWords() {
  try {
    const d = await window.electronAPI.getDictionary?.();
    if (Array.isArray(d)) return d.map((e) => (e && e.word) || e).filter((w) => typeof w === 'string' && w);
  } catch { }
  try { return JSON.parse(localStorage.getItem('qm_dict_words') || '[]'); } catch { return []; }
}

let _loadSeq = 0;

export async function loadInsights() {
  const seq = ++_loadSeq;
  const stats = getStats();
  if (upgradeStats(stats)) saveStats(stats);
  let conversations = [];
  try { conversations = (await window.electronAPI.getChatHistory()) || []; } catch { }
  const base = { stats, conversations, dictWords: await _dictWords(), now: new Date() };
  if (seq !== _loadSeq) return;
  _draw(buildInsightsModel(base));

  const [mt, mem] = await Promise.allSettled([
    window.electronAPI.meetingGetList?.(),
    window.electronAPI.getMemories?.(),
  ]);
  if (seq !== _loadSeq) return;
  const meetings = mt.status === 'fulfilled' && mt.value && Array.isArray(mt.value.meetings) ? mt.value.meetings : null;
  const memories = mem.status === 'fulfilled' && Array.isArray(mem.value) ? mem.value : null;
  if (meetings || memories) _draw(buildInsightsModel({ ...base, meetings, memories }));
}


document.querySelectorAll('[data-ins-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.insTab;
    document.querySelectorAll('[data-ins-tab]').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    document.querySelectorAll('.qm-ins__panel').forEach(p => p.classList.remove('is-active'));
    const panelId = 'qmIns' + tab.charAt(0).toUpperCase() + tab.slice(1);
    const panel = document.getElementById(panelId);
    if (panel) panel.classList.add('is-active');
  });
});

export function shareYear() {
  openShare(_model || buildInsightsModel({ stats: getStats(), now: new Date() }));
}
document.querySelector('.qm-ins__share')?.addEventListener('click', shareYear);

window._qm_loadInsights = loadInsights;
window._qm_shareYear = shareYear;
