const { contextBridge, ipcRenderer } = require('electron');

const SEND = new Set([
  'control', 'program', 'program-to', 'to-operator', 'settings-set', 'output-close-request',
  'thumb-delete', 'thumbs-prune', 'media-reveal',
]);
const INVOKE = new Set([
  'get-displays', 'pick-media-folder', 'scan-media', 'settings-get', 'output-start', 'output-stop',
  'obs-start', 'obs-stop', 'obs-status', 'copy-text',
  'thumb-save', 'thumb-copy', 'clip-menu', 'media-rename', 'media-trash',
]);
const ON = new Set(['control', 'to-operator', 'output-status', 'obs-status', 'displays-changed']);

contextBridge.exposeInMainWorld('api', {
  send: (channel, data) => {
    if (SEND.has(channel)) ipcRenderer.send(channel, data);
  },
  invoke: (channel, data) => {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`Blocked channel: ${channel}`));
    return ipcRenderer.invoke(channel, data);
  },
  on: (channel, fn) => {
    if (!ON.has(channel)) return () => {};
    const listener = (e, ...args) => fn(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
