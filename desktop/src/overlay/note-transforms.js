/* ══ NOTES — TRANSFORMS: the built-ins, the user's own, the menu, the dialog ══
 *
 * 2026-11-05: "can we add transforms? like custom ones?" … "share them with
 * quickdot". A transform of the user's own IS a QuickDot prompt: one list,
 * stored on the server (quickdot_prompts), the same Free cap, the same edits.
 * One made here is in QuickDot for text selected in any app; one made in
 * QuickDot is here for notes. Notes lists only the ones that CHANGE text
 * (kind 'replace'): a 'read' prompt such as Explain answers about the text and
 * has nothing to put back in a note.
 *
 * The three built-ins stay Notes' own (Polish, More professional, More
 * concise): they are not QuickDot prompts and are not counted.
 *
 * A company's own app has no QuickDot (2026-11-08, lib/companyFeatures.js):
 * the transforms work the same and are stored the same way, and nothing here
 * mentions QuickDot there (every such word is marked data-qm-feature).
 *
 * The menu is drawn here and shown in the native Transforms window
 * (transforms-window.html), which only relays the row picked. Every string
 * from the user (a name, an instruction) is escaped: the window sets the HTML.
 */

/** Notes' own three. `instruction` is what the model is asked to do; the
 *  output rules are added in main (lib/transformCommand.js). */
export const BUILT_IN_TRANSFORMS = [
  { id: 'polish',       label: 'Polish',            desc: 'Tighten wording and flow.',     instruction: 'Polish this text: tighten the wording and improve the flow. Keep its meaning and its voice.' },
  { id: 'professional', label: 'More professional', desc: 'Formal tone, clear structure.', instruction: 'Rewrite this text in a more professional tone with a clear structure.' },
  { id: 'concise',      label: 'More concise',      desc: 'Trim to the essentials.',       instruction: 'Make this text more concise: trim it to the essentials and keep every key point.' },
];

/** Starting points in the New transform dialog. */
export const TRANSFORM_IDEAS = [
  { label: 'Action items',         name: 'Action items',         instruction: 'Turn this into a checklist of next steps. One per line, each starting with a verb, with the person’s name when the note says who.' },
  { label: 'Summary for my manager', name: 'For my manager',     instruction: 'Summarize this for my manager in three short bullet points: what happened, what is decided, and what I need from them.' },
  { label: 'Friendlier',           name: 'Friendlier',           instruction: 'Make this warmer and friendlier. Keep every fact; add nothing new.' },
  { label: 'Translate to Spanish', name: 'Translate to Spanish', instruction: 'Translate this into Spanish. Keep names, numbers and the layout as they are.' },
  { label: 'Fix grammar only',     name: 'Fix grammar only',     instruction: 'Fix spelling and grammar only. Change nothing else.' },
];

export const NAME_MAX = 40;
export const INSTRUCTION_MAX = 2000;

/** Is this QuickDot prompt one of the user's own that changes text? */
export function isNoteTransform(p) {
  if (!p || typeof p !== 'object' || p.id == null) return false;
  if (p.isBuiltin === true || p.is_builtin === true) return false;
  const kind = p.kind || (p.settings && p.settings.kind) || 'replace';
  if (kind !== 'replace') return false;
  return typeof p.prompt === 'string' && !!p.prompt.trim() && typeof p.name === 'string' && !!p.name.trim();
}

/** The user's own transforms, in their QuickDot order. */
export function noteTransformsFrom(prompts) {
  return (Array.isArray(prompts) ? prompts : []).filter(isNoteTransform);
}

/** The second line of a row of the user's own: what it does, in a line. */
export function transformSummary(p) {
  const d = String((p && p.description) || '').trim();
  if (d) return d;
  const t = String((p && p.prompt) || '').replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 79).trimEnd() + '…' : t;
}

const _esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const PENCIL = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const PLUS = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';

/**
 * The menu's markup, for the native Transforms window.
 * @param {{ mine?: object[], hasSelection?: boolean }} o
 * @returns {string}
 */
export function transformsMenuHtml({ mine = [], hasSelection = false } = {}) {
  const own = noteTransformsFrom(mine);
  const hint = hasSelection
    ? 'Changes the text you’ve selected.'
    : 'Changes the whole note. To change part of it, select that text first.';
  const out = [`<p class="xf-hint">${_esc(hint)}</p>`, '<div class="xf-label"><span>Built in</span></div>'];
  for (const t of BUILT_IN_TRANSFORMS) {
    out.push(
      `<button class="nt-transform-item" data-transform="${_esc(t.id)}">` +
        `<span class="nt-transform-name">${_esc(t.label)}</span>` +
        `<span class="nt-transform-desc">${_esc(t.desc)}</span>` +
      '</button>');
  }
  out.push('<div class="xf-sep"></div>');
  // A company's app has no QuickDot (lib/companyFeatures.js): its people's
  // transforms are Notes' alone, and every word about QuickDot goes there
  // (brand-preload.js hides data-qm-feature="quickDot").
  out.push('<div class="xf-label"><span>Yours</span><span class="xf-pill" data-qm-feature="quickDot">Also in QuickDot</span></div>');
  if (!own.length) {
    out.push('<p class="xf-empty">Make your own<span data-qm-feature="quickDot">, and it works on text you select in any app too</span>.</p>');
  }
  for (const p of own) {
    out.push(
      '<div class="xf-row">' +
        `<button class="nt-transform-item" data-mine="${_esc(p.id)}">` +
          `<span class="nt-transform-name">${_esc(p.name)}</span>` +
          `<span class="nt-transform-desc">${_esc(transformSummary(p))}</span>` +
        '</button>' +
        `<button class="xf-edit" data-edit="${_esc(p.id)}" title="Edit" aria-label="Edit ${_esc(p.name)}">${PENCIL}</button>` +
      '</div>');
  }
  out.push('<div class="xf-sep"></div>');
  out.push(`<button class="xf-new" data-new="1">${PLUS}New transform</button>`);
  return out.join('');
}

/* ── The New / Edit transform dialog ─────────────────────────────────────────
 * An in-app dialog (the shared .qm-dlg material, css/overlay/29-dialogs.css
 * and 04-glass.css), appended to <body> like every other dialog.
 *
 * openTransformDialog({ existing, save, remove, confirmRemove, seePlans })
 *   existing       the prompt being edited, or null for a new one
 *   save(prompt)   → { ok, prompts } | { ok:false, error, code }
 *   remove(id)     → the list after the delete
 *   confirmRemove(name) → Promise<boolean>
 *   seePlans()     opens the plans (Free's cap)
 * Resolves { action: 'saved'|'deleted'|'cancel', prompts?, prompt? }.
 */
export function openTransformDialog({ existing = null, save, remove, confirmRemove, seePlans } = {}) {
  return new Promise((resolve) => {
    const editing = !!existing;
    const backdrop = document.createElement('div');
    backdrop.className = 'qm-dlg-backdrop';
    backdrop.innerHTML = `
      <div class="qm-dlg nt-xf-dlg" role="dialog" aria-modal="true" aria-labelledby="ntXfTitle">
        <div>
          <div class="m-title" id="ntXfTitle">${editing ? 'Edit transform' : 'New transform'}</div>
          <p class="nt-xf-sub">Name it and say what it should do. It changes the text you’ve selected, or the whole note.</p>
        </div>
        <label class="nt-xf-field">
          <span>Name</span>
          <input class="nt-xf-input" id="ntXfName" type="text" maxlength="${NAME_MAX}" placeholder="Action items" autocomplete="off">
        </label>
        <label class="nt-xf-field">
          <span>What should it do?</span>
          <textarea class="nt-xf-input" id="ntXfWhat" rows="4" maxlength="${INSTRUCTION_MAX}" placeholder="Turn this into a checklist of next steps."></textarea>
        </label>
        ${editing ? '' : `<div class="nt-xf-ideas">
          <span>Or start from one of these</span>
          <div class="nt-xf-chips">${TRANSFORM_IDEAS.map((i, n) => `<button type="button" class="nt-xf-chip" data-idea="${n}">${_esc(i.label)}</button>`).join('')}</div>
        </div>`}
        <div class="nt-xf-shared" data-qm-feature="quickDot">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>
          <span>${editing ? 'This one is in QuickDot too: a change here changes it there.' : 'It’s in QuickDot too, for text you select in any app.'}</span>
        </div>
        <div class="nt-xf-error" id="ntXfError" role="alert"></div>
        <div class="m-actions">
          ${editing ? '<button class="mbtn ghost nt-xf-del" data-act="delete" type="button">Delete</button>' : ''}
          <button class="mbtn ghost" data-act="cancel" type="button">Cancel</button>
          <button class="mbtn blue" data-act="save" type="button">${editing ? 'Save changes' : 'Save transform'}</button>
        </div>
      </div>`;

    const $d = (sel) => backdrop.querySelector(sel);
    const nameEl = $d('#ntXfName');
    const whatEl = $d('#ntXfWhat');
    const errEl = $d('#ntXfError');
    const saveBtn = $d('[data-act="save"]');
    if (editing) { nameEl.value = existing.name || ''; whatEl.value = existing.prompt || ''; }

    const blurTargets = () => document.querySelectorAll('.main, .sidebar');
    blurTargets().forEach((el) => el.classList.add('qm-dlg-blurred'));

    let done = false;
    let busy = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (!document.querySelector('.qm-dlg-backdrop')) blurTargets().forEach((el) => el.classList.remove('qm-dlg-blurred'));
      resolve(val);
    };
    const showError = (msg, code) => {
      errEl.textContent = msg || '';
      if (code === 'plan_limit_quickdot' && typeof seePlans === 'function') {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'nt-xf-plans';
        b.textContent = 'See plans';
        b.addEventListener('click', () => { finish({ action: 'cancel' }); seePlans(); });
        errEl.append(' ', b);
      }
    };

    async function doSave() {
      if (busy) return;
      const name = nameEl.value.trim().slice(0, NAME_MAX);
      const instruction = whatEl.value.trim().slice(0, INSTRUCTION_MAX);
      nameEl.classList.toggle('is-error', !name);
      whatEl.classList.toggle('is-error', !instruction);
      if (!name || !instruction) { showError(!name ? 'Give it a name.' : 'Say what it should do.'); (name ? whatEl : nameEl).focus(); return; }
      const prompt = editing
        ? { ...existing, name, prompt: instruction, kind: existing.kind || 'replace' }
        : { id: 'p-' + Date.now(), name, description: '', prompt: instruction, kind: 'replace' };
      busy = true;
      saveBtn.disabled = true;
      showError('');
      try {
        const r = await save(prompt);
        if (r && r.ok) { finish({ action: 'saved', prompts: r.prompts, prompt }); return; }
        showError((r && r.error) || 'Couldn’t save it. Try again in a moment.', r && r.code);
      } catch {
        showError('Couldn’t save it. Try again in a moment.');
      } finally {
        busy = false;
        saveBtn.disabled = false;
      }
    }

    async function doDelete() {
      if (busy || !editing) return;
      const ok = typeof confirmRemove === 'function' ? await confirmRemove(existing.name || '') : true;
      if (!ok) return;
      busy = true;
      try {
        const prompts = await remove(existing.id);
        finish({ action: 'deleted', prompts, prompt: existing });
      } catch {
        busy = false;
        showError('Couldn’t delete it. Try again in a moment.');
      }
    }

    function onKey(e) {
      // A confirm opened over this one handles its own keys.
      if (backdrop.nextElementSibling && backdrop.nextElementSibling.classList.contains('qm-dlg-backdrop')) return;
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); finish({ action: 'cancel' }); return; }
      if (e.key === 'Enter' && (e.target === nameEl || ((e.metaKey || e.ctrlKey) && e.target === whatEl))) {
        e.preventDefault();
        doSave();
      }
    }
    document.addEventListener('keydown', onKey, true);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) { finish({ action: 'cancel' }); return; }
      const idea = e.target.closest('[data-idea]');
      if (idea) {
        const i = TRANSFORM_IDEAS[Number(idea.dataset.idea)];
        if (i) {
          nameEl.value = i.name; whatEl.value = i.instruction;
          nameEl.classList.remove('is-error'); whatEl.classList.remove('is-error'); showError('');
        }
        return;
      }
      const act = e.target.closest('[data-act]');
      if (!act) return;
      if (act.dataset.act === 'cancel') finish({ action: 'cancel' });
      else if (act.dataset.act === 'save') doSave();
      else if (act.dataset.act === 'delete') doDelete();
    });
    for (const el of [nameEl, whatEl]) el.addEventListener('input', () => { el.classList.remove('is-error'); if (errEl.textContent) showError(''); });

    document.body.appendChild(backdrop);
    setTimeout(() => { try { nameEl.focus(); } catch { /* gone */ } }, 40);
  });
}
