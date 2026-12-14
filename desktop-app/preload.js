// The only line between the page and the app: which Bluetooth request is under way (see page-ble.js).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('simShell', {
  request: ({ seq, slot, kind, held }) => ipcRenderer.send('ble:request', { seq: Number(seq), slot: String(slot), kind: String(kind), held: held.map(String) }),
  cancel: (seq) => ipcRenderer.send('ble:cancel', Number(seq)),
  done: (seq, result) => ipcRenderer.send('ble:done', Number(seq), String(result)),
});
