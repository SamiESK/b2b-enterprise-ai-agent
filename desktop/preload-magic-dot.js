const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("magicDotAPI", {
  // Notify main that the dot was expanded/collapsed
  notifyExpanded:  () => ipcRenderer.send("magic-dot:expanded"),
  notifyCollapsed: () => ipcRenderer.send("magic-dot:collapsed"),

  // True OS-level "is the cursor over this window" test (stationary-safe)
  isCursorInside:  () => ipcRenderer.invoke("magic-dot:cursor-inside"),

  // Process a command with the highlighted text as context
  processCommand:  (command) => ipcRenderer.invoke("magic-dot:command", command),

  // Actions on the AI response
  typeResponse:    (text) => ipcRenderer.send("magic-dot:type", text),
  copyResponse:    (text) => ipcRenderer.send("magic-dot:copy", text),
  openChat:        (highlighted, response) => ipcRenderer.send("magic-dot:open-chat", { highlighted, response }),

  // Dismiss the dot
  dismiss:         () => ipcRenderer.send("magic-dot:dismiss"),
  // Dismiss with a fade-out animation (used when the cursor leaves the picker)
  dismissAnimated: () => ipcRenderer.send("magic-dot:dismiss-animated"),

  // Receive the highlighted text from main
  onHighlightedText: (cb) => ipcRenderer.on("magic-dot:text", (_, text) => cb(text)),

  // Flip layout: picker opens upward, dot anchors at bottom of window
  onFlip: (cb) => ipcRenderer.on("magic-dot:flip", () => cb()),
  // Flip-X layout: picker opens leftward, dot anchors at right of window
  onFlipX: (cb) => ipcRenderer.on("magic-dot:flipx", () => cb()),
  // Scroll re-anchor reused this SAME window (see ipc/magicDot.js) — flip/flipx
  // may have changed now that the text sits somewhere else on screen, so this
  // carries the CURRENT state (onFlip/onFlipX above only ever turn a flip ON).
  onReposition: (cb) => ipcRenderer.on("magic-dot:reposition", (_, data) => cb(data)),

  // Auto-run a prompt (triggered by global hotkey)
  onAutoRun: (cb) => ipcRenderer.on("magic-dot:auto-run", (_, data) => cb(data)),

  // Mouse interactivity — toggle click-through for transparent areas
  setInteractive: (val) => ipcRenderer.send("magic-dot:set-interactive", val),
  // Windows: main says when the real cursor is on the collapsed dot
  // (lib/quickDotHover.js); the page's own mouseenter cannot be trusted there.
  onHover: (cb) => ipcRenderer.on("magic-dot:hover", (_, over) => cb(!!over)),

  // Signal that a prompt is running — blocks dismiss on click-away
  setRunning: (val) => ipcRenderer.send("magic-dot:set-running", val),

  // Put the window back into the HOTKEY state (non-key, source app active) before
  // rendering a result. A mouse click keys this window, and a keyed transparent
  // window paints its web content blank; the hotkey path never keys it and never
  // blanks. Awaited so the defocus completes before runPrompt renders anything.
  defocusForRender: () => ipcRenderer.invoke("magic-dot:defocus-for-render"),

  // Manual drag — transparent windows don't support -webkit-app-region: drag
  dragStart:   ()    => ipcRenderer.send("magic-dot:drag-start"),
  resizeStart: (dir) => ipcRenderer.send("magic-dot:resize-start", dir),
  setHeight:   (h, flip, instant) => ipcRenderer.send("magic-dot:set-height", { h, flip, instant }),

  // Voice input — transcription
  transcribeAudio: (audioBuffer, mimeType, opts) =>
    ipcRenderer.invoke("transcribe-audio", { audio: audioBuffer, mimeType, ...(opts || {}) }),

  // QuickDot — prompts + run
  getQuickDotPrompts: () => ipcRenderer.invoke('quickdot:get-prompts-filtered'),
  runQuickDotPrompt:  (promptId) => ipcRenderer.invoke('quickdot:run-prompt', { promptId }),
  // The picker renders from cache immediately; this fires if a background
  // server refresh found newer prompts, so the open list updates in place.
  onQuickDotPromptsUpdated: (cb) => ipcRenderer.on('magic-dot:prompts-updated', (_e, data) => cb(data)),
});

/* global document */
// Native glass tint → CSS var, so the picker paints transparent when the native
// acrylic is live (and falls back to a CSS shade on an older binary). Same
// bridge the mini strip and context picker use.
ipcRenderer.on('glass:tint-css', (_e, payload) => {
  const vars = payload && payload.vars;
  if (!vars) return;
  const apply = () => {
    try {
      for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, String(v));
    } catch {}
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
});
