const { contextBridge, ipcRenderer, webUtils } = require('electron');

let depth = 0;

function setDropping(active) {
  document.documentElement.classList.toggle('is-dropping', active);
}

function resetDrop() {
  depth = 0;
  setDropping(false);
}

window.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragenter', (event) => {
    event.preventDefault();
    depth += 1;
    setDropping(true);
  });
  document.addEventListener('dragleave', () => {
    depth -= 1;
    if (depth <= 0) resetDrop();
  });
  document.addEventListener('dragend', resetDrop);
  document.addEventListener('drop', async (event) => {
    event.preventDefault();
    resetDrop();
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    const paths = [];
    for (const file of files) {
      try {
        const filePath = webUtils.getPathForFile(file);
        if (filePath) paths.push(filePath);
      } catch {
        // The renderer shows a notice if nothing usable was dropped.
      }
    }
    if (paths.length) await ipcRenderer.invoke('queue:add', paths);
  });
});

contextBridge.exposeInMainWorld('cartflip', {
  getState: () => ipcRenderer.invoke('state:get'),
  saveBeside: () => ipcRenderer.invoke('output:beside'),
  pickOutputDir: () => ipcRenderer.invoke('output:pick'),
  setAction: (action) => ipcRenderer.invoke('action:set', action),
  pickKeys: () => ipcRenderer.invoke('keys:pick'),
  clearKeys: () => ipcRenderer.invoke('keys:clear'),
  start: () => ipcRenderer.invoke('queue:start'),
  openFiles: () => ipcRenderer.invoke('dialog:files'),
  openFolder: () => ipcRenderer.invoke('dialog:folder'),
  cancel: (id) => ipcRenderer.invoke('queue:cancel', id),
  remove: (id) => ipcRenderer.invoke('queue:remove', id),
  retry: (id) => ipcRenderer.invoke('queue:retry', id),
  clearFinished: () => ipcRenderer.invoke('queue:clear'),
  show: (id) => ipcRenderer.invoke('queue:show', id),
  onState: (fn) => {
    const listener = (_event, state) => fn(state);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  onNotice: (fn) => {
    const listener = (_event, notice) => fn(notice);
    ipcRenderer.on('notice', listener);
    return () => ipcRenderer.removeListener('notice', listener);
  },
});
