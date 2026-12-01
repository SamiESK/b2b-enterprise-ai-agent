/* ══ DIALOGS — styled replacements for native alert() / confirm() ══
   (design: alert + confirm modals; see css/overlay/29-dialogs.css)

   qmAlert({ title, body, checklist, tone })            → Promise<void>
   qmConfirm({ title, body, confirmText, danger, icon, badge, tone, checklist }) → Promise<boolean>
*/
import { esc } from './utils.js';

const DLG_ICONS = {
  triangle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  alert:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  trash:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>',
  logout:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
  plug:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/></svg>',
  // Buddy, QuickMind Assistant's helper (ADR 0025).
  buddy:    '<svg viewBox="0 0 64 64" style="width:26px;height:26px"><path d="M32 8 C50 8 56 14 56 32 C56 50 50 56 32 56 C14 56 8 50 8 32 C8 14 14 8 32 8 Z" fill="#3B82F6" stroke="rgba(255,255,255,0.55)" stroke-width="2"/><rect x="20" y="22" width="9" height="17" rx="4.5" fill="#fff"/><rect x="35" y="22" width="9" height="17" rx="4.5" fill="#fff"/></svg>',
};

function _buildDialog({ title, body, checklist, badge, tone, icon, buttons }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'qm-dlg-backdrop';

    const checklistHtml = checklist?.length
      ? `<ul class="m-checklist">${checklist.map(li => `<li>${esc(li)}</li>`).join('')}</ul>`
      : '';
    const badgeHtml = badge ? `<span class="dbl">${esc(badge)}</span>` : '';
    const btnsHtml = buttons.map(b =>
      `<button class="mbtn ${b.style}" data-val="${b.value}">${esc(b.label)}</button>`
    ).join('');

    backdrop.innerHTML = `
      <div class="qm-dlg" role="dialog" aria-modal="true">
        <div class="m-top">
          <div class="m-tile ${tone}">${DLG_ICONS[icon] || DLG_ICONS.alert}</div>
          <div class="m-head"><div class="m-title">${esc(title)}</div></div>
        </div>
        ${body ? `<p class="m-body">${esc(body)}</p>` : ''}
        ${checklistHtml}${badgeHtml}
        <div class="m-actions">${btnsHtml}</div>
      </div>`;

    // Blur the app content behind the dialog — same technique as the QuickDot
    // create modal (backdrop-filter can't blur through the transparent window).
    const _blurTargets = () => document.querySelectorAll('.main, .sidebar');
    _blurTargets().forEach(el => el.classList.add('qm-dlg-blurred'));

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      // Keep the blur if another dialog is still open (two-step confirms)
      if (!document.querySelector('.qm-dlg-backdrop')) {
        _blurTargets().forEach(el => el.classList.remove('qm-dlg-blurred'));
      }
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
    };
    document.addEventListener('keydown', onKey, true);

    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) finish(false); });
    backdrop.querySelectorAll('.mbtn').forEach(btn => {
      btn.addEventListener('click', () => finish(btn.dataset.val === 'true'));
    });

    document.body.appendChild(backdrop);
    // Focus the primary (last) button so Enter confirms an alert / commits a confirm
    backdrop.querySelector('.m-actions .mbtn:last-child')?.focus();
  });
}

/** Informational failure — single acknowledge button. */
export function qmAlert({ title, body, checklist, tone = 'amber', icon, cta = 'Got it' }) {
  return _buildDialog({
    title, body, checklist,
    tone, icon: icon || (tone === 'red' ? 'alert' : 'triangle'),
    buttons: [{ label: cta, style: 'blue', value: true }],
  });
}

/** Live progress dialog — stays open while work runs, updated via the returned
 *  handle. Used for the on-device speech-model download at meeting start.
 *    const dlg = qmProgress({ title, body });
 *    dlg.update('Downloading… (42/147 MB)', 28);   // pct null → indeterminate
 *    dlg.ready({ cta, onCta });                     // success state + action
 *    dlg.fail(errorText);                           // error state
 *    dlg.close();
 *  The Hide button closes the dialog without cancelling the work. */
export function qmProgress({ title, body }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'qm-dlg-backdrop';
  backdrop.innerHTML = `
    <div class="qm-dlg" role="dialog" aria-modal="true">
      <div class="m-top">
        <div class="m-tile amber">${DLG_ICONS.triangle}</div>
        <div class="m-head"><div class="m-title">${esc(title)}</div></div>
      </div>
      ${body ? `<p class="m-body">${esc(body)}</p>` : ''}
      <div class="m-progress"><div class="m-progress__bar is-indeterminate" style="width:30%"></div></div>
      <p class="m-progress__label">Starting…</p>
      <div class="m-actions"><button class="mbtn ghost" data-act="hide">Hide</button></div>
    </div>`;
  const _blurTargets = () => document.querySelectorAll('.main, .sidebar');
  _blurTargets().forEach(el => el.classList.add('qm-dlg-blurred'));

  const dlgEl = backdrop.querySelector('.qm-dlg');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    if (!document.querySelector('.qm-dlg-backdrop')) {
      _blurTargets().forEach(el => el.classList.remove('qm-dlg-blurred'));
    }
  };
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop || e.target.dataset?.act === 'hide') close();
  });
  document.body.appendChild(backdrop);

  return {
    get closed() { return closed; },
    close,
    update(label, pct) {
      if (closed) return;
      const bar = dlgEl.querySelector('.m-progress__bar');
      const lbl = dlgEl.querySelector('.m-progress__label');
      if (lbl) lbl.textContent = label || '';
      if (bar) {
        bar.classList.toggle('is-indeterminate', pct == null);
        bar.style.width = pct != null ? `${Math.max(0, Math.min(100, pct))}%` : '30%';
      }
    },
    ready({ title: rTitle, body: rBody, cta, onCta } = {}) {
      if (closed) return;
      const tile = dlgEl.querySelector('.m-tile');
      if (tile) { tile.classList.remove('amber'); tile.classList.add('green'); }
      const t = dlgEl.querySelector('.m-title');
      if (t) t.textContent = rTitle || 'Ready';
      const b = dlgEl.querySelector('.m-body');
      if (b) b.textContent = rBody || '';
      this.update('Done', 100);
      const actions = dlgEl.querySelector('.m-actions');
      if (actions) {
        actions.innerHTML = `<button class="mbtn ghost" data-act="hide">Not now</button><button class="mbtn blue" data-act="cta">${esc(cta || 'Continue')}</button>`;
        actions.querySelector('[data-act="cta"]').addEventListener('click', () => { close(); try { onCta && onCta(); } catch {} });
      }
    },
    fail(errorText) {
      if (closed) return;
      const tile = dlgEl.querySelector('.m-tile');
      if (tile) { tile.classList.remove('amber'); tile.classList.add('red'); tile.innerHTML = DLG_ICONS.alert; }
      const t = dlgEl.querySelector('.m-title');
      if (t) t.textContent = 'Setup failed';
      const b = dlgEl.querySelector('.m-body');
      if (b) b.textContent = errorText || 'Something went wrong — check the app log.';
      dlgEl.querySelector('.m-progress')?.remove();
      dlgEl.querySelector('.m-progress__label')?.remove();
      const actions = dlgEl.querySelector('.m-actions');
      if (actions) actions.innerHTML = `<button class="mbtn blue" data-act="hide">Got it</button>`;
    },
  };
}

/** Yes/no decision — Cancel is the safe default; danger uses the red commit. */
export function qmConfirm({ title, body, confirmText = 'Confirm', cancelText = 'Cancel', danger = false, icon, badge, tone, checklist }) {
  return _buildDialog({
    title, body, badge, checklist,
    tone: tone || (danger ? 'red' : 'amber'),
    icon: icon || (danger ? 'trash' : 'alert'),
    buttons: [
      { label: cancelText,  style: 'ghost', value: false },
      { label: confirmText, style: danger ? 'danger' : 'blue', value: true },
    ],
  });
}
