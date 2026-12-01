// preload-assistant.js — the QuickMind Assistant overlay's bridge (ADR 0025).
// The page only draws the hand where main says it is acting; it answers
// nothing. The user answers in the conversation the run came from (the strip,
// or the main window's chat), and main takes answers only from there
// (ipc/assistant.js).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("qmAssistant", {
  // main → page: begin · status · point · press · yield · finish
  onEvent: (cb) => ipcRenderer.on("assistant:event", (_e, ev) => cb(ev)),
  ready: () => ipcRenderer.send("assistant:ready"),
});
