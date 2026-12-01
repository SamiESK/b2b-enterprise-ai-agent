/* ══ QUICKDOT — SETTINGS PAGE ══ */
import { qmConfirm } from './dialog.js';
import { $, esc, escA, showOk, showErr, toastName } from './utils.js';
import { SC_CODE_MAP } from './shortcut-recorder.js';

let _prompts = [];
let _editingId = null; // null = creating, string = editing existing

// ── Render grid ──────────────────────────────────────────────────────────

const _isMac = window.electronAPI?.platform === 'darwin';

// Shared modifier \u2192 human label mapping. 'Meta' is the stored accelerator
// token (Electron's cross-platform modifier: Cmd on macOS, the Windows key
// elsewhere) \u2014 it must never show up RAW in the UI, only this translation.
function shortcutPartLabel(p) {
  if (p === 'Alt')   return _isMac ? '\u2325Opt' : 'Alt';
  if (p === 'Ctrl')  return _isMac ? '\u2303' : 'Ctrl';
  if (p === 'Shift') return _isMac ? '\u21E7' : 'Shift';
  if (p === 'Meta')  return _isMac ? '\u2318' : 'Win';
  return p;
}

function formatShortcutBadges(shortcut) {
  if (!shortcut) return '';
  const caps = shortcut.split('+').map(p => `<span class="qd-keycap">${esc(shortcutPartLabel(p))}</span>`);
  return `<div class="qd-card-shortcut-group">${caps.join('')}</div>`;
}

// Plain-text version for the (readonly) shortcut recorder input, which can't
// render the badge HTML. The input's .value is what the user sees; the
// canonical Electron accelerator string ("Meta+3") lives in .dataset.shortcut
// and is what actually gets saved and registered \u2014 see setupShortcutInput().
function formatShortcutPlain(shortcut) {
  if (!shortcut) return '';
  return shortcut.split('+').map(shortcutPartLabel).join('+');
}

function renderGrid() {
  const grid = $('qdGrid');
  if (!grid) return;
  grid.innerHTML = '';

  _prompts.forEach(p => {
    const card = document.createElement('div');
    card.className = 'qd-card g-card';
    const kindLabel = (p.kind || 'replace') === 'read' ? 'READ' : 'REPLACE';
    const kindCls = (p.kind || 'replace') === 'read' ? 'qd-kind-read' : 'qd-kind-replace';
    card.innerHTML =
      `<div class="qd-card-top">` +
        (p.shortcut ? formatShortcutBadges(p.shortcut) : '') +
        `<span class="qd-card-kind ${kindCls}">${kindLabel}</span>` +
      `</div>` +
      `<div class="qd-card-body">` +
        `<span class="qd-card-name">${esc(p.name)}</span>` +
        (p.description ? `<div class="qd-card-desc">${esc(p.description)}</div>` : '') +
      `</div>`;
    card.addEventListener('click', () => {
      if (PRESET_CONFIG[p.id]) openPresetDetail(p);
      else openModal(p);
    });
    grid.appendChild(card);
  });

  // "Create your own" card
  const createCard = document.createElement('div');
  createCard.className = 'qd-card-create';
  createCard.innerHTML =
    `<div class="qd-card-create-icon">` +
      `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>` +
    `</div>` +
    `<span class="qd-card-create-title">Create your own</span>` +
    `<span class="qd-card-create-desc">Write a custom prompt</span>`;
  createCard.addEventListener('click', () => openModal(null));
  grid.appendChild(createCard);
}

// ── Preset config ────────────────────────────────────────────────────────

const PRESET_CONFIG = {
  polish: {
    desc: 'Polish rewrites your text to sound clearer, in your voice.',
    rules: [
      { id: 'concise',     label: 'Make more concise',              default: true },
      { id: 'clarity',     label: 'Reword for clarity',             default: true },
      { id: 'reorder',     label: 'Reorder for readability',        default: true },
      { id: 'structure',   label: 'Add structure for readability',  default: true },
    ],
    example: `<span class="ex-original">hey so about the deck i added some slides but im not sure if they go with your part.</span> <span class="ex-polished">About the deck — I added a few slides, but I'm not sure they fit your section.</span> <span class="ex-original">it seems kinda long maybe we should remove the market trends thing?</span> <span class="ex-polished">It runs a little long; we may want to cut the market-trends section.</span> <span class="ex-original">also the pricing slide might be wrong cuz the data changed. we should check before sending to the board</span> <span class="ex-polished">The pricing slide may be out of date since the numbers changed — let's verify it before sending to the board.</span>`,
  },
  shorten: {
    desc: 'Shorten says the same thing in fewer words — every key point, names and numbers kept, filler cut, in your voice.',
    rules: [
      { id: 'keepPoints', label: 'Keep every key point',             default: true },
      { id: 'voice',      label: 'Keep my voice and tone',           default: true },
      { id: 'half',       label: 'Aim for about half the length',    default: true },
      { id: 'bullets',    label: 'Use bullet points where it helps', default: false },
    ],
    example: `<span class="ex-original">Hi team, I just wanted to quickly reach out and let you all know that, after a lot of back and forth with the client over the past couple of weeks, we have finally agreed that the launch is going to be moved from March 3rd to March 17th, so please make sure you update your timelines accordingly when you get a chance.</span> <span class="ex-polished">Hi team, after a few weeks of talks, the client and we agreed to move the launch from March 3 to March 17. Please update your timelines.</span>`,
  },
  explain: {
    desc: 'Explain tells you what the selected text means, in plain words — contracts, jargon, code, dense articles. It works on text you can\u2019t edit, and never changes the original.',
    exampleLabel: 'EXAMPLE EXPLANATION',
    readOnly: true,
    rules: [
      { id: 'simple',  label: 'Use simple language',     default: true },
      { id: 'jargon',  label: 'Define any jargon',       default: true },
      { id: 'example', label: 'Include a short example', default: false },
      { id: 'brief',   label: 'Keep it brief',           default: true },
    ],
    example: `<span class="ex-source">\u201CThe Licensee shall indemnify and hold harmless the Licensor against any claims arising from the Licensee\u2019s use of the Software, save where such claims result from the Licensor\u2019s gross negligence.\u201D</span><span class="ex-answer">If someone sues because of how <b>you</b> used the software, you cover the cost, not the company that licensed it to you. The one exception: if the problem came from the company being seriously careless, that\u2019s on them.</span>`,
  },
  'prompt-engineer': {
    desc: 'Prompt Engineer takes messy, spoken, unstructured thoughts and converts them into a clean, optimized AI prompt.',
    customPrompt: true,
    customPromptLabel: 'Customize prompt \u2014 this is the shape of the final output',
    defaultPrompt: `**Title**\n(1 concise line)\n\n**Role & stance**\n(who the model is and how it should behave)\n\n**Task**\n(what the model must do)\n\n**Context**\n(only what the model needs to know)\n\n**Inputs available**\n(explicit list)\n\n**Output format**\n(exact shape of the response)`,
    example: `<span class="ex-original">I need help writing product descriptions for a skincare brand. The AI should be warm, aspirational, and concise.</span>\n\n<span class="ex-polished">**Title**\nSkincare product descriptions \u2014 warm, aspirational, concise</span>\n\n<span class="ex-polished">**Role & stance**\nYou are a branding-focused copywriter for skincare, delivering warm, aspirational, and concise product descriptions that align with the brand voice.</span>\n\n<span class="ex-polished">**Task**\nWrite compelling product descriptions. For each product provide a one-line hook and a 2\u20134 sentence body highlighting benefits.</span>`,
  },
  improve: {
    desc: 'Improve rewrites the text in a clear and correct way.',
    customPrompt: true,
    example: `<span class="ex-original">the meeting is moved to tuesday pls let everyone no asap thx</span> <span class="ex-polished">The meeting has been moved to Tuesday. Please let everyone know as soon as possible. Thanks!</span>`,
  },
};

let _presetPrompt = null;
let _presetRules = {};

function openPresetDetail(prompt) {
  const config = PRESET_CONFIG[prompt.id];
  if (!config) { openModal(prompt); return; }
  _presetPrompt = prompt;

  // Load saved rules from prompt.settings or defaults
  _presetRules = {};
  if (config.rules) {
    const savedRules = prompt.settings?.rules || null;
    config.rules.forEach(r => {
      _presetRules[r.id] = savedRules ? (savedRules[r.id] ?? r.default) : r.default;
    });
  }

  // Fill UI
  $('qdPresetTitle').textContent = prompt.name;
  $('qdPresetDesc').textContent = config.desc;
  $('qdPresetBadges').innerHTML = prompt.shortcut ? formatShortcutBadges(prompt.shortcut) : '';
  $('qdPresetExample').innerHTML = config.example
    .replace(/\\n/g, '\n')
    .replace(/\n/g, '<br>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  $('qdPresetRulesLabel').textContent = `Select rules for ${prompt.name}`;
  { const el = $('qdPresetExampleLabel'); if (el) el.textContent = config.exampleLabel || 'EXAMPLE OF TRANSFORMED TEXT'; }

  // Shortcut display
  $('qdPresetShortcutDisplay').innerHTML = prompt.shortcut ? formatShortcutBadges(prompt.shortcut) : '<span style="color:rgba(255,255,255,0.3)">None</span>';
  $('qdPresetShortcutInput').value = prompt.shortcut || '';

  // Show rules OR custom prompt textarea
  const rulesSection = $('qdPresetRulesSection');
  const promptSection = $('qdPresetPromptSection');

  if (config.customPrompt) {
    // Improve / Prompt Engineer style: show editable prompt textarea
    if (rulesSection) rulesSection.style.display = 'none';
    if (promptSection) promptSection.style.display = '';
    // Custom label
    const promptLabel = promptSection?.querySelector('.qd-preset-field-label');
    if (promptLabel) promptLabel.textContent = config.customPromptLabel || 'Customize prompt';
    const textarea = $('qdPresetPromptTextarea');
    if (textarea) {
      textarea.value = config.defaultPrompt || prompt.prompt || '';
      textarea.oninput = () => {
        const val = textarea.value.trim();
        if (val && _presetPrompt) {
          _presetPrompt.prompt = val;
          window.electronAPI.saveQuickDotPrompt(_presetPrompt).then(list => {
            _prompts = list;
          }).catch(() => {});
        }
      };
    }
  } else {
    // Polish-style: show toggle rules
    if (rulesSection) rulesSection.style.display = '';
    if (promptSection) promptSection.style.display = 'none';

    const rulesEl = $('qdPresetRules');
    rulesEl.innerHTML = '';
    config.rules.forEach(r => {
      const row = document.createElement('div');
      row.className = 'qd-preset-rule';
      row.innerHTML =
        `<span class="qd-preset-rule-label">${esc(r.label)}</span>` +
        `<label class="qd-toggle">` +
          `<input type="checkbox" data-rule="${r.id}" ${_presetRules[r.id] ? 'checked' : ''}>` +
          `<span class="qd-toggle-track"></span>` +
        `</label>`;
      row.querySelector('input').addEventListener('change', e => {
        _presetRules[r.id] = e.target.checked;
        savePresetRules();
      });
      rulesEl.appendChild(row);
    });
  }

  $('qdPresetBackdrop').style.display = 'flex';
  document.querySelector('.main')?.classList.add('qd-blurred'); document.querySelector('.sidebar')?.classList.add('qd-blurred');
}

function savePresetRules() {
  if (!_presetPrompt) return;
  // Save rules into the prompt's settings object
  _presetPrompt.settings = { ...(_presetPrompt.settings || {}), rules: { ..._presetRules } };
  // Rebuild prompt text from active rules
  rebuildPresetPrompt();
}

function rebuildPresetPrompt() {
  if (!_presetPrompt) return;
  const config = PRESET_CONFIG[_presetPrompt.id];
  if (!config) return;
  const activeRules = config.rules.filter(r => _presetRules[r.id]).map(r => r.label.toLowerCase());
  const base = {
    polish: 'Lightly polish this text — fix awkward phrasing, tighten it up, and correct any errors. Keep the vocabulary, tone, and phrasing natural and casual, exactly how the writer would actually say it. Don\'t make it sound more formal, sophisticated, or "written by AI."',
    shorten: 'Shorten this text so it says the same thing in fewer words. Keep any names, numbers and dates. Cut filler, repetition and hedging.',
    explain: 'Explain what this text means in plain words, as if to a smart friend who is not an expert in it. Say what it is about and point out anything important or easy to miss.',
    'prompt-engineer': 'Convert this text into a well-structured AI prompt.',
    improve: 'Rewrite this text to be clear, correct, and professional.',
  };
  let promptText = base[_presetPrompt.id] || '';
  if (activeRules.length) promptText += ' ' + activeRules.join('. ') + '.';
  // A read action answers about the text; it does not rewrite it.
  promptText += config.readOnly ? ' No preamble.' : ' Output only the rewritten text, no preamble.';

  // Save to backend
  const updated = { ..._presetPrompt, prompt: promptText };
  window.electronAPI.saveQuickDotPrompt(updated).then(list => {
    _prompts = list;
    _presetPrompt = list.find(p => p.id === _presetPrompt.id) || _presetPrompt;
  }).catch(() => {});
}

function closePresetDetail() {
  $('qdPresetBackdrop').style.display = 'none';
  document.querySelector('.main')?.classList.remove('qd-blurred'); document.querySelector('.sidebar')?.classList.remove('qd-blurred');
  _presetPrompt = null;
  renderGrid();
}

// ── Modal ────────────────────────────────────────────────────────────────

function openModal(prompt) {
  _editingId = prompt ? prompt.id : null;

  const title    = $('qdModalTitle');
  const nameInp  = $('qdInputName');
  const descInp  = $('qdInputDesc');
  const promptInp = $('qdInputPrompt');
  const scInp    = $('qdInputShortcut');
  const delBtn   = $('qdModalDelete');

  const subtitle = $('qdModalSubtitle');
  const saveBtn  = $('qdModalSave');
  if (title)     title.textContent = prompt ? 'Edit QuickDot' : 'Create your own';
  if (subtitle)  subtitle.textContent = prompt
    ? 'Update the name, shortcut, or prompt for this QuickDot.'
    : 'Set up a keyboard shortcut and prompt to apply this QuickDot to highlighted text.';
  if (saveBtn)   saveBtn.textContent = prompt ? 'Save changes' : 'Create QuickDot';
  if (nameInp)   nameInp.value     = prompt?.name        || '';
  if (descInp)   descInp.value     = prompt?.description || '';
  if (promptInp) promptInp.value   = prompt?.prompt      || '';
  if (scInp)     { scInp.dataset.shortcut = prompt?.shortcut || ''; scInp.value = formatShortcutPlain(prompt?.shortcut || ''); }
  if (delBtn)    delBtn.style.display = prompt ? '' : 'none';
  // Kind selector
  const kindSel = $('qdInputKind');
  if (kindSel)   kindSel.value     = prompt?.kind        || 'replace';

  const backdrop = $('qdModalBackdrop');
  if (backdrop) backdrop.style.display = 'flex';
  document.querySelector('.main')?.classList.add('qd-blurred'); document.querySelector('.sidebar')?.classList.add('qd-blurred');
  setTimeout(() => nameInp?.focus(), 60);
  // Suspend every registered global shortcut for as long as this modal is
  // open — otherwise recording, say, Option+1 ALSO fires the live "Alt+1"
  // global hotkey (the built-in Polish preset). That handler's own
  // read-selection fallback simulates a Cmd+C keystroke via AppleScript,
  // which is a REAL synthetic key event and lands right back in this
  // input's keydown listener — captured as an extra "+Meta+C" tacked onto
  // whatever the user actually pressed. Same mechanism shortcut-recorder.js
  // already uses for the main/dictation/strip-toggle recorder.
  try { window.electronAPI.beginShortcutCapture(); } catch {}
}

function closeModal() {
  const backdrop = $('qdModalBackdrop');
  if (backdrop) backdrop.style.display = 'none';
  document.querySelector('.main')?.classList.remove('qd-blurred'); document.querySelector('.sidebar')?.classList.remove('qd-blurred');
  _editingId = null;
  try { window.electronAPI.endShortcutCapture(); } catch {}
}

async function saveModal() {
  const saveBtn  = $('qdModalSave');
  if (saveBtn?.disabled) return;

  const name     = ($('qdInputName')?.value   || '').trim();
  const desc     = ($('qdInputDesc')?.value   || '').trim();
  const promptTx = ($('qdInputPrompt')?.value || '').trim();
  const sc       = ($('qdInputShortcut')?.dataset.shortcut || '').trim();

  if (!name || !promptTx) {
    $('qdInputName')?.classList.toggle('qd-input-error', !name);
    $('qdInputPrompt')?.classList.toggle('qd-input-error', !promptTx);
    return;
  }

  if (saveBtn) saveBtn.disabled = true;
  try {
    const existing = _prompts.find(p => p.id === _editingId);
    const kind = ($('qdInputKind')?.value || 'replace');
    const prompt = {
      id:          _editingId || ('p-' + Date.now()),
      name,
      description: desc,
      prompt:      promptTx,
      shortcut:    sc || undefined,
      isBuiltin:   existing?.isBuiltin || false,
      kind,
    };
    // The checked save says why the server refused (Free's cap on prompts of
    // your own): the modal stays open with the reason, where the plain save
    // used to keep the prompt until the next sync and then lose it silently.
    const r = await window.electronAPI.saveQuickDotPromptChecked(prompt);
    if (r && r.ok === false) {
      if (Array.isArray(r.prompts)) { _prompts = r.prompts; renderGrid(); }
      showErr('Couldn\u2019t save it', r.error || 'Try again in a moment.');
      return;
    }
    _prompts = (r && Array.isArray(r.prompts)) ? r.prompts : _prompts;
    renderGrid();
    closeModal();
  } catch (e) {
    console.error('[quickdot] save error:', e);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function deletePrompt() {
  if (!_editingId) return;
  const delBtn = $('qdModalDelete');
  if (delBtn?.disabled) return;
  if (delBtn) delBtn.disabled = true;
  try {
    const name = (_prompts || []).find(p => p.id === _editingId)?.name || '';
    const updated = await window.electronAPI.deleteQuickDotPrompt(_editingId);
    _prompts = updated;
    renderGrid();
    closeModal();
    showOk(name ? `Deleted "${toastName(name)}"` : 'Prompt deleted');
  } catch (e) {
    console.error('[quickdot] delete error:', e);
  } finally {
    if (delBtn) delBtn.disabled = false;
  }
}

// ── Shortcut input ────────────────────────────────────────────────────────
// Accept Alt+1, Alt+2, Alt+3 etc. via keydown on the field

function setupShortcutInput() {
  const scInp = $('qdInputShortcut');
  if (!scInp) return;

  scInp.addEventListener('keydown', e => {
    e.preventDefault();
    if (e.key === 'Escape') { scInp.blur(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { scInp.dataset.shortcut = ''; scInp.value = ''; return; }
    // Build shortcut string
    const mods = [];
    if (e.ctrlKey)  mods.push('Ctrl');
    if (e.altKey)   mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey)  mods.push('Meta');
    if (['Control','Alt','Shift','Meta'].includes(e.key)) {
      // Live feedback while only holding modifiers, before a real key
      // completes the combo — shortcut-recorder.js's shared recorder (used
      // for the main/dictation/strip-toggle shortcuts) already shows this,
      // and without it here, holding Ctrl/Alt/Win alone shows nothing at
      // all, reading as "the key isn't being detected" even though it is.
      // .dataset.shortcut (the stored accelerator) is untouched — a partial,
      // modifiers-only state should never be what gets saved.
      scInp.value = mods.length ? formatShortcutPlain(mods.join('+')) : '';
      return;
    }
    // e.key is the OS-COMPOSED character, not the physical key — on macOS,
    // Option remaps digits/letters to symbols (Option+4 reports e.key='¢',
    // not '4'), which is exactly what made a captured "Option+4" render as
    // "⌥Opt+¢", unreadable garbage. e.code is the physical key position,
    // unaffected by that composition — same table shortcut-recorder.js
    // already uses for its own (separate) recorder, reused here rather than
    // duplicated.
    const key = SC_CODE_MAP[e.code] || e.key;
    const shortcut = [...mods, key].join('+');
    // .value shows a human label (⌘ on macOS, not the raw "Meta" accelerator
    // token); .dataset.shortcut keeps the real accelerator string, which is
    // what saveModal() reads and what _registerQuickDotShortcuts actually
    // registers — "Meta" has to stay the STORED value since it's Electron's
    // cross-platform modifier (Cmd on macOS, Win key elsewhere); "Command"
    // (unlike "Meta") is Mac-only and would silently fail to register on
    // Windows.
    scInp.dataset.shortcut = shortcut;
    scInp.value = formatShortcutPlain(shortcut);
  });

  $('qdShortcutClear')?.addEventListener('click', () => {
    scInp.dataset.shortcut = '';
    scInp.value = '';
  });
}

// ── Wire modal buttons ────────────────────────────────────────────────────

function setupModalEvents() {
  $('qdAddBtn')?.addEventListener('click', () => openModal(null));
  $('qdTryLive')?.addEventListener('click', () => openModal(null));
  $('qdModalClose')?.addEventListener('click', closeModal);
  $('qdModalCancel')?.addEventListener('click', closeModal);
  $('qdModalSave')?.addEventListener('click', saveModal);
  $('qdModalDelete')?.addEventListener('click', deletePrompt);

  $('qdModalBackdrop')?.addEventListener('click', e => {
    if (e.target === $('qdModalBackdrop')) closeModal();
  });

  $('qdResetBtn')?.addEventListener('click', async () => {
    const btn = $('qdResetBtn');
    if (btn) btn.disabled = true;
    try {
      _prompts = await window.electronAPI.resetQuickDotPrompts();
      renderGrid();
    } catch {}
    finally { if (btn) btn.disabled = false; }
  });

  // Enter to save
  $('qdModalBackdrop')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.target.tagName !== 'TEXTAREA')) {
      e.preventDefault();
      saveModal();
    }
    if (e.key === 'Escape') closeModal();
  });

  setupShortcutInput();

  // Preset detail events
  $('qdPresetClose')?.addEventListener('click', closePresetDetail);
  $('qdPresetBackdrop')?.addEventListener('click', e => {
    if (e.target === $('qdPresetBackdrop')) closePresetDetail();
  });
  $('qdPresetReset')?.addEventListener('click', () => {
    if (!_presetPrompt) return;
    const config = PRESET_CONFIG[_presetPrompt.id];
    if (!config) return;

    if (config.customPrompt) {
      // Reset textarea to default prompt
      const textarea = $('qdPresetPromptTextarea');
      const defaultText = config.defaultPrompt || '';
      if (textarea) textarea.value = defaultText;
      _presetPrompt.prompt = defaultText;
      window.electronAPI.saveQuickDotPrompt(_presetPrompt).then(list => {
        _prompts = list;
      }).catch(() => {});
    } else if (config.rules) {
      // Reset rules to defaults
      config.rules.forEach(r => { _presetRules[r.id] = r.default; });
      _presetPrompt.settings = { ...(_presetPrompt.settings || {}), rules: { ..._presetRules } };
      document.querySelectorAll('#qdPresetRules input[data-rule]').forEach(inp => {
        const rule = config.rules.find(r => r.id === inp.dataset.rule);
        inp.checked = rule ? rule.default : true;
      });
      rebuildPresetPrompt();
    }
  });

  // Preset delete
  $('qdPresetDelete')?.addEventListener('click', async () => {
    if (!_presetPrompt) return;
    if (!await qmConfirm({
      title: `Delete “${_presetPrompt.name}”?`,
      body: 'This preset will be removed. This cannot be undone.',
      confirmText: 'Delete preset',
      danger: true,
    })) return;
    try {
      const name = _presetPrompt.name;
      const updated = await window.electronAPI.deleteQuickDotPrompt(_presetPrompt.id);
      _prompts = updated;
      renderGrid();
      closePresetDetail();
      showOk(`Deleted "${toastName(name)}"`);
    } catch (e) {
      console.error('[quickdot] preset delete error:', e);
    }
  });

  // Preset shortcut edit — clicking the row or pencil opens the shortcut recorder modal
  const presetScRow = document.querySelector('.qd-preset-shortcut-input-row');
  const presetScEdit = $('qdPresetShortcutEdit');
  function startPresetShortcutCapture() {
    if (typeof window._qm_openSCModal !== 'function') return;
    window._qm_openSCModal('preset', _presetPrompt?.name || 'Preset', _presetPrompt?.shortcut || '');
  }
  presetScRow?.addEventListener('click', startPresetShortcutCapture);
  presetScEdit?.addEventListener('click', e => { e.stopPropagation(); startPresetShortcutCapture(); });
}

function updatePresetShortcut(sc) {
  if (!_presetPrompt) return;
  _presetPrompt.shortcut = sc || undefined;
  $('qdPresetShortcutDisplay').innerHTML = sc ? formatShortcutBadges(sc) : '<span style="color:rgba(255,255,255,0.3)">None</span>';
  $('qdPresetBadges').innerHTML = sc ? formatShortcutBadges(sc) : '';
  window.electronAPI.saveQuickDotPrompt(_presetPrompt).then(list => {
    _prompts = list;
    renderGrid();
  }).catch(() => {});
}
// Expose for shortcut recorder modal
window._qm_updatePresetShortcut = updatePresetShortcut;

// ── Load view ─────────────────────────────────────────────────────────────

function renderSkeletons() {
  const grid = $('qdGrid');
  if (!grid) return;
  grid.innerHTML = '';
  for (let i = 0; i < 3; i++) {
    const card = document.createElement('div');
    card.className = 'qd-card qd-skeleton';
    card.innerHTML =
      `<div class="qd-sk-shortcut"></div>` +
      `<div class="qd-sk-name"></div>` +
      `<div class="qd-sk-desc"></div>`;
    grid.appendChild(card);
  }
}

export async function loadQuickDotView() {
  renderSkeletons();
  try {
    _prompts = await window.electronAPI.getQuickDotPrompts();
  } catch {
    _prompts = [];
  }
  renderGrid();
}

// ── Init ──────────────────────────────────────────────────────────────────

setupModalEvents();

window._qm_loadQuickDotView = loadQuickDotView;
