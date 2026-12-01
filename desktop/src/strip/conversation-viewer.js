/* ══ CONVERSATION VIEWER ══ */
const convoViewerPanel = document.getElementById('convoViewerPanel');
const convoViewerBack  = document.getElementById('convoViewerBack');

convoViewerBack.addEventListener('click', () => {
  convoViewerPanel.classList.remove('open');
});

export function updateActiveConvoBar() {}
