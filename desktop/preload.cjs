const { contextBridge, ipcRenderer, webUtils } = require('electron');

const actions = [
  'state', 'models', 'pick-media', 'drop-media', 'pick-output', 'choose-python', 'save-options',
  'model-root', 'open-model-root', 'model-download', 'model-delete', 'transcribe', 'export',
  'open-export', 'cancel', 'copy-text', 'check-update', 'apply-update', 'release-page',
];
const events = ['status', 'log', 'file-state', 'result', 'update'];
contextBridge.exposeInMainWorld('asr', {
  invoke: async (name, ...args) => {
    if (!actions.includes(name)) throw new Error('未知操作。');
    const result = await ipcRenderer.invoke(name, ...args);
    if (result.error) throw new Error(result.error);
    return result.value;
  },
  on: (name, callback) => {
    if (!events.includes(name)) return;
    ipcRenderer.on(name, (_event, data) => callback(data));
  },
  pathFor: file => webUtils.getPathForFile(file),
});
