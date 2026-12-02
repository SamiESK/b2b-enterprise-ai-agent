(function () {
  var p = navigator.platform || '';
  var root = document.documentElement;
  if (p.startsWith('Mac')) {
    root.classList.add('platform-mac');
    root.setAttribute('data-platform', 'darwin');
    try { if (window.electronAPI && window.electronAPI.liquidGlass) root.classList.add('qm-liquid-glass'); } catch (e) {}
  } else if (p.startsWith('Win')) {
    root.classList.add('platform-win');
    root.setAttribute('data-platform', 'win32');
    try { if (window.electronAPI && window.electronAPI.winGlass) root.classList.add('qm-win-glass'); } catch { }
  }
})();
