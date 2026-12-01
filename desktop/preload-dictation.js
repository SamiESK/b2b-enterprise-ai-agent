const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dictAPI", {
  transcribeAudio: (audioBuffer, mimeType) =>
    ipcRenderer.invoke("transcribe-audio", { audio: audioBuffer, mimeType }),

  pasteText: (text) =>
    ipcRenderer.send("dictation-paste", { text }),

  closeDictation: () =>
    ipcRenderer.send("close-dictation"),
});
