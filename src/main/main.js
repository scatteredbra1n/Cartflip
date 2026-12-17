const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { convert } = require('../convert/convert');
const { describe } = require('../convert/describe');
const { loadProdKeys } = require('../convert/keys');
const { createQueue } = require('./queue');

const isMac = process.platform === 'darwin';

let win = null;
let queue = null;
const earlyPaths = [];

function backgroundColor() {
  return nativeTheme.shouldUseDarkColors ? '#1c1916' : '#f3efe7';
}

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  const settings = { outputMode: 'beside', outputDir: null, action: 'convert', keysPath: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (parsed.outputMode === 'folder') settings.outputMode = 'folder';
    if (typeof parsed.outputDir === 'string') settings.outputDir = parsed.outputDir;
    if (parsed.action === 'extract') settings.action = 'extract';
    if (typeof parsed.keysPath === 'string' && parsed.keysPath) settings.keysPath = parsed.keysPath;
  } catch {
    return settings;
  }
  if (settings.outputMode === 'folder' && (!settings.outputDir || !fs.existsSync(settings.outputDir))) {
    settings.outputMode = 'beside';
    settings.outputDir = null;
  }
  return settings;
}

let settings = { outputMode: 'beside', outputDir: null, action: 'convert', keysPath: null };
let keyStatus = { fileName: null, ready: false, detail: null };
let headerKey = null;
let loadedKeys = null;

function refreshKeys() {
  headerKey = null;
  loadedKeys = null;
  if (!settings.keysPath) {
    keyStatus = { fileName: null, ready: false, detail: null };
    return;
  }
  const fileName = path.basename(settings.keysPath);
  try {
    const loaded = loadProdKeys(settings.keysPath);
    loadedKeys = loaded;
    headerKey = loaded.headerKey;
    keyStatus = {
      fileName,
      ready: Boolean(loaded.headerKey),
      detail: loaded.headerKey ? null : 'No header_key in that file.',
    };
  } catch (err) {
    keyStatus = { fileName, ready: false, detail: err.message || 'Could not read that keys file.' };
  }
}

function saveSettings() {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

function currentState() {
  return {
    platform: process.platform,
    outputMode: settings.outputMode,
    outputDir: settings.outputDir,
    action: settings.action,
    keys: keyStatus,
    jobs: queue ? queue.snapshot() : [],
  };
}

function emitState() {
  if (win && !win.isDestroyed()) win.webContents.send('state', currentState());
}

function emitNotice(rejected) {
  if (win && !win.isDestroyed()) win.webContents.send('notice', { rejected });
}

async function pickOutputDir() {
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose an output folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
}

function buildMenu() {
  const template = [];
  if (isMac) {
    template.push({
      label: 'Cartflip',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  }
  template.push({
    label: 'File',
    submenu: [
      { label: 'Open Files…', accelerator: 'CmdOrCtrl+O', click: () => openFiles() },
      { label: 'Open Dump Folder…', accelerator: 'CmdOrCtrl+Shift+O', click: () => openFolder() },
      { type: 'separator' },
      { label: 'Choose prod.keys…', click: () => pickKeys() },
      { label: 'Forget prod.keys', enabled: Boolean(settings.keysPath), click: () => clearKeys() },
      { type: 'separator' },
      { label: 'Start', accelerator: 'CmdOrCtrl+Return', click: () => queue?.start() },
      { label: 'Cancel Current', accelerator: 'CmdOrCtrl+.', click: () => queue?.cancelRunning() },
      { label: 'Clear Finished', click: () => queue?.clearFinished() },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' },
    ],
  });
  template.push({ role: 'windowMenu' });
  if (!app.isPackaged) {
    template.push({
      label: 'Develop',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
      ],
    });
  }
  return Menu.buildFromTemplate(template);
}

function createWindow() {
  win = new BrowserWindow({
    width: 880,
    height: 640,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'Cartflip',
    backgroundColor: backgroundColor(),
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
    icon: path.join(__dirname, '../icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.webContents.on('did-finish-load', () => emitState());
}

function clearKeys() {
  settings.keysPath = null;
  saveSettings();
  refreshKeys();
  Menu.setApplicationMenu(buildMenu());
  emitState();
  return currentState();
}

async function pickKeys() {
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose prod.keys',
    properties: ['openFile'],
    filters: [
      { name: 'Keys', extensions: ['keys', 'txt'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths[0]) return currentState();
  settings.keysPath = result.filePaths[0];
  saveSettings();
  refreshKeys();
  Menu.setApplicationMenu(buildMenu());
  emitState();
  return currentState();
}

async function openFiles() {
  const result = await dialog.showOpenDialog(win, {
    title: 'Open Switch files',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Switch files', extensions: ['nsp', 'xci'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (!result.canceled && result.filePaths.length) await queue.addPaths(result.filePaths);
}

async function openFolder() {
  const result = await dialog.showOpenDialog(win, {
    title: 'Open a MIG dump folder',
    properties: ['openDirectory', 'multiSelections'],
  });
  if (!result.canceled && result.filePaths.length) await queue.addPaths(result.filePaths);
}

function pathsFromArgv(argv) {
  const appDir = path.resolve(__dirname, '../..');
  return argv.filter((arg) => {
    if (!arg || arg.startsWith('-') || arg === '.') return false;
    const resolved = path.resolve(arg);
    if (resolved === appDir || resolved.startsWith(`${appDir}${path.sep}`)) return false;
    try {
      return fs.existsSync(resolved);
    } catch {
      return false;
    }
  });
}

function boot() {
  queue = createQueue({
    describe,
    convert,
    onChange: emitState,
    onNotice: emitNotice,
    getOptions: () => ({
      outputMode: settings.outputMode,
      outputDir: settings.outputDir,
      action: settings.action,
      headerKey,
      keys: loadedKeys,
    }),
  });

  app.setName('Cartflip');
  app.setAboutPanelOptions({
    applicationName: 'Cartflip',
    applicationVersion: app.getVersion(),
    version: '',
    copyright: 'Repacks NSP and XCI containers. Does not decrypt game data.',
  });

  ipcMain.handle('state:get', () => currentState());
  ipcMain.handle('output:beside', () => {
    settings.outputMode = 'beside';
    saveSettings();
    emitState();
    return currentState();
  });
  ipcMain.handle('action:set', (_event, action) => {
    settings.action = action === 'extract' ? 'extract' : 'convert';
    saveSettings();
    emitState();
    return currentState();
  });
  ipcMain.handle('keys:pick', () => pickKeys());
  ipcMain.handle('keys:clear', () => clearKeys());
  ipcMain.handle('output:pick', async () => {
    const picked = await pickOutputDir();
    if (picked) {
      settings.outputDir = picked;
      settings.outputMode = 'folder';
      saveSettings();
      emitState();
    }
    return currentState();
  });
  ipcMain.handle('dialog:files', () => openFiles());
  ipcMain.handle('dialog:folder', () => openFolder());
  ipcMain.handle('queue:add', (_event, inputs) => queue.addPaths(inputs));
  ipcMain.handle('queue:start', () => queue.start());
  ipcMain.handle('queue:cancel', (_event, id) => { queue.cancel(id); });
  ipcMain.handle('queue:remove', (_event, id) => { queue.remove(id); });
  ipcMain.handle('queue:retry', (_event, id) => { queue.retry(id); });
  ipcMain.handle('queue:clear', () => { queue.clearFinished(); });
  ipcMain.handle('queue:show', (_event, id) => {
    const job = queue.snapshot().find((item) => item.id === id);
    if (job?.outputPath) shell.showItemInFolder(job.outputPath);
  });

  app.on('second-instance', (_event, argv) => {
    const dropped = pathsFromArgv(argv);
    if (dropped.length) queue.addPaths(dropped);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (queue) queue.addPaths([filePath]);
    else earlyPaths.push(filePath);
  });

  nativeTheme.on('updated', () => {
    if (win && !win.isDestroyed()) win.setBackgroundColor(backgroundColor());
  });

  app.whenReady().then(() => {
    settings = loadSettings();
    refreshKeys();
    if (process.argv.includes('--smoke')) {
      app.exit(0);
      return;
    }
    Menu.setApplicationMenu(buildMenu());
    createWindow();
    const startup = earlyPaths.splice(0).concat(pathsFromArgv(process.argv.slice(1)));
    if (startup.length) queue.addPaths(startup);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else boot();
