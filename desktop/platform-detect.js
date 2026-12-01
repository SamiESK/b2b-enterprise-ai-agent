// platform-detect.js — runs in <head> before paint to tag the platform.
// Combines the overlay (CSS class) and strip (data-attribute) conventions so a
// single classic script can be shared by every window. Externalized so the CSP
// can drop script-src 'unsafe-inline'.
(function () {
  var p = navigator.platform || '';
  var root = document.documentElement;
  if (p.startsWith('Mac')) {
    root.classList.add('platform-mac');
    root.setAttribute('data-platform', 'darwin');
    // Liquid Glass trial (macOS 26): the window was created with the new
    // material, so the page wears a lighter tint over it from the first frame.
    try { if (window.electronAPI && window.electronAPI.liquidGlass) root.classList.add('qm-liquid-glass'); } catch (e) {}
  } else if (p.startsWith('Win')) {
    root.classList.add('platform-win');
    root.setAttribute('data-platform', 'win32');
    // The main window on the strip's glass engine: no ground of the page's own.
    try { if (window.electronAPI && window.electronAPI.winGlass) root.classList.add('qm-win-glass'); } catch { /* no flag: the page keeps its ground */ }
  }
})();
