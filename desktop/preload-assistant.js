const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("qmAssistant", {
  onEvent: (cb) => ipcRenderer.on("assistant:event", (_e, ev) => cb(ev)),
  ready: () => ipcRenderer.send("assistant:ready"),
});
