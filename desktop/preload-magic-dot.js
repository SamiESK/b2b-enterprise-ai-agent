const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("magicDotAPI", {
  notifyExpanded:  () => ipcRenderer.send("magic-dot:expanded"),
  notifyCollapsed: () => ipcRenderer.send("magic-dot:collapsed"),

  isCursorInside:  () => ipcRenderer.invoke("magic-dot:cursor-inside"),

  processCommand:  (command) => ipcRenderer.invoke("magic-dot:command", command),

  typeResponse:    (text) => ipcRenderer.send("magic-dot:type", text),
  copyResponse:    (text) => ipcRenderer.send("magic-dot:copy", text),
  openChat:        (highlighted, response) => ipcRenderer.send("magic-dot:open-chat", { highlighted, response }),

  dismiss:         () => ipcRenderer.send("magic-dot:dismiss"),
  dismissAnimated: () => ipcRenderer.send("magic-dot:dismiss-animated"),

  onHighlightedText: (cb) => ipcRenderer.on("magic-dot:text", (_, text) => cb(text)),

  onFlip: (cb) => ipcRenderer.on("magic-dot:flip", () => cb()),
  onFlipX: (cb) => ipcRenderer.on("magic-dot:flipx", () => cb()),
  onReposition: (cb) => ipcRenderer.on("magic-dot:reposition", (_, data) => cb(data)),

  onAutoRun: (cb) => ipcRenderer.on("magic-dot:auto-run", (_, data) => cb(data)),

  setInteractive: (val) => ipcRenderer.send("magic-dot:set-interactive", val),
  onHover: (cb) => ipcRenderer.on("magic-dot:hover", (_, over) => cb(!!over)),

  setRunning: (val) => ipcRenderer.send("magic-dot:set-running", val),

  defocusForRender: () => ipcRenderer.invoke("magic-dot:defocus-for-render"),

  dragStart:   ()    => ipcRenderer.send("magic-dot:drag-start"),
  resizeStart: (dir) => ipcRenderer.send("magic-dot:resize-start", dir),
  setHeight:   (h, flip, instant) => ipcRenderer.send("magic-dot:set-height", { h, flip, instant }),

  transcribeAudio: (audioBuffer, mimeType, opts) =>
    ipcRenderer.invoke("transcribe-audio", { audio: audioBuffer, mimeType, ...(opts || {}) }),

  getQuickDotPrompts: () => ipcRenderer.invoke('quickdot:get-prompts-filtered'),
  runQuickDotPrompt:  (promptId) => ipcRenderer.invoke('quickdot:run-prompt', { promptId }),
  onQuickDotPromptsUpdated: (cb) => ipcRenderer.on('magic-dot:prompts-updated', (_e, data) => cb(data)),
});

/* global document */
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
