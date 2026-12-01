/* ══ DIALOG — styled replacement for native alert() in the mini strip ══
   (design: alert modal; see css/strip/11-dialogs.css)

   qmAlert({ title, body, checklist, tone }) → Promise<void>
*/

const DLG_ICONS = {
  triangle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  alert:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
};

function _esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Yes/no decision — Cancel is the safe default; danger uses the red commit. */
export function qmConfirm({ title, body, confirmText = 'Confirm', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'qm-dlg-backdrop';
    backdrop.innerHTML = `
      <div class="qm-dlg" role="dialog" aria-modal="true">
        <div class="m-top">
          <div class="m-tile ${danger ? 'red' : 'amber'}">${danger ? DLG_ICONS.alert : DLG_ICONS.triangle}</div>
          <div class="m-head"><div class="m-title">${_esc(title)}</div></div>
        </div>
        ${body ? `<p class="m-body">${_esc(body)}</p>` : ''}
        <div class="m-actions">
          <button class="mbtn ghost" data-val="false">${_esc(cancelText)}</button>
          <button class="mbtn ${danger ? 'danger' : 'blue'}" data-val="true">${_esc(confirmText)}</button>
        </div>
      </div>`;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (!document.querySelector('.qm-dlg-backdrop')) document.querySelector('.strip')?.classList.remove('qm-dlg-blurred');
      resolve(val);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } };
    document.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) finish(false); });
    backdrop.querySelectorAll('.mbtn').forEach(btn => {
      btn.addEventListener('click', () => finish(btn.dataset.val === 'true'));
    });
    document.querySelector('.strip')?.classList.add('qm-dlg-blurred');
    document.body.appendChild(backdrop);
    backdrop.querySelector('.m-actions .mbtn:last-child')?.focus();
  });
}

export function qmAlert({ title, body, checklist, tone = 'amber', cta = 'Got it' }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'qm-dlg-backdrop';
    const checklistHtml = checklist?.length
      ? `<ul class="m-checklist">${checklist.map(li => `<li>${li}</li>`).join('')}</ul>`
      : '';
    backdrop.innerHTML = `
      <div class="qm-dlg" role="alertdialog" aria-modal="true">
        <div class="m-top">
          <div class="m-tile ${tone}">${tone === 'red' ? DLG_ICONS.alert : DLG_ICONS.triangle}</div>
          <div class="m-head"><div class="m-title">${_esc(title)}</div></div>
        </div>
        ${body ? `<p class="m-body">${_esc(body)}</p>` : ''}
        ${checklistHtml}
        <div class="m-actions"><button class="mbtn blue">${_esc(cta)}</button></div>
      </div>`;
    const finish = () => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (!document.querySelector('.qm-dlg-backdrop')) document.querySelector('.strip')?.classList.remove('qm-dlg-blurred');
      resolve();
    };
    const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Enter') { e.stopPropagation(); finish(); } };
    document.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) finish(); });
    backdrop.querySelector('.mbtn').addEventListener('click', finish);
    document.querySelector('.strip')?.classList.add('qm-dlg-blurred');
    document.body.appendChild(backdrop);
    backdrop.querySelector('.mbtn').focus();
  });
}
