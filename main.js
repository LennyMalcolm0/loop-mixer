// VS Code and other Electron-based hosts inject ELECTRON_RUN_AS_NODE=1 into
// child shells, which makes `electron .` run as plain Node (require('electron')
// then returns the binary path string). Respawn cleanly in that case.
const electronApi = require('electron');
if (typeof electronApi === 'string') {
  const { spawnSync } = require('child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(electronApi, [__dirname, ...process.argv.slice(2)], { stdio: 'inherit', env });
  process.exit(r.status === null ? 1 : r.status);
}

const { app, BrowserWindow, ipcMain, dialog, screen, powerSaveBlocker } = electronApi;
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const SMOKE = process.argv.includes('--smoke');
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v']);

let operatorWin = null;
let outputWin = null;
let psbId = null;

// ---------- settings ----------

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}

let saveTimer = null;
let pendingSettings = null;
function flushSettings() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!pendingSettings) return;
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(pendingSettings, null, 2));
    pendingSettings = null;
  } catch (err) {
    console.error('Failed to save settings:', err);
  }
}
function saveSettings(patch) {
  pendingSettings = Object.assign(loadSettings(), pendingSettings || {}, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSettings, 300);
}

// ---------- media scanning ----------

function scanDir(dir, depth = 0, out = []) {
  if (depth > 3 || out.length > 2000) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      scanDir(full, depth + 1, out);
    } else if (VIDEO_EXTS.has(path.extname(e.name).toLowerCase())) {
      out.push({
        name: path.basename(e.name, path.extname(e.name)),
        url: pathToFileURL(full).href,
      });
    }
  }
  return out;
}

function scanMedia(folder) {
  return scanDir(folder).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

// ---------- windows ----------

function createOperator() {
  operatorWin = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#14161a',
    title: 'Projection Loop Mixer',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  operatorWin.loadFile('operator.html');
  // A dropped file (or anything else) must never navigate the console away.
  operatorWin.webContents.on('will-navigate', (e) => e.preventDefault());
  // On reload (Ctrl+R) the fresh page must learn whether the output is live;
  // the operator itself re-requests the preview/state via a 'resync' message.
  operatorWin.webContents.on('did-finish-load', () => {
    if (operatorWin) operatorWin.webContents.send('output-status', { running: !!outputWin });
  });
  operatorWin.on('closed', () => {
    operatorWin = null;
    stopOutput();
  });
}

function stopOutput() {
  if (!outputWin) return;
  const w = outputWin;
  outputWin = null;
  w.close();
  if (psbId !== null) {
    powerSaveBlocker.stop(psbId);
    psbId = null;
  }
  if (operatorWin) operatorWin.webContents.send('output-status', { running: false });
}

function createOutput({ displayId, mode }) {
  stopOutput();
  const displays = screen.getAllDisplays();
  const disp = displays.find((d) => d.id === displayId) || screen.getPrimaryDisplay();

  const opts = {
    backgroundColor: '#000000',
    title: 'Projection Output',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false,
    },
  };
  if (mode === 'windowed') {
    Object.assign(opts, {
      frame: true,
      x: disp.bounds.x + 60,
      y: disp.bounds.y + 60,
      width: 1296,
      height: 768,
    });
  } else {
    Object.assign(opts, {
      frame: false,
      x: disp.bounds.x,
      y: disp.bounds.y,
      width: disp.bounds.width,
      height: disp.bounds.height,
    });
  }

  const win = new BrowserWindow(opts);
  outputWin = win;
  if (mode === 'windowed') {
    win.setContentSize(1280, 720);
  } else {
    win.setFullScreen(true);
  }
  win.loadFile('output.html');
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (outputWin !== win) return; // an old window closing after a restart
    outputWin = null;
    if (psbId !== null) {
      powerSaveBlocker.stop(psbId);
      psbId = null;
    }
    if (operatorWin) operatorWin.webContents.send('output-status', { running: false });
  });
  win.webContents.on('did-finish-load', () => {
    if (operatorWin) operatorWin.webContents.send('output-status', { running: true, mode });
  });
  if (psbId === null) psbId = powerSaveBlocker.start('prevent-display-sleep');
}

// ---------- IPC ----------

ipcMain.handle('get-displays', () => {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d) => ({
    id: d.id,
    label: d.label || `Display ${d.id}`,
    width: d.bounds.width,
    height: d.bounds.height,
    primary: d.id === primary.id,
  }));
});

ipcMain.handle('pick-media-folder', async () => {
  const r = await dialog.showOpenDialog(operatorWin, {
    title: 'Choose your motion loops folder',
    properties: ['openDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const folder = r.filePaths[0];
  return { folder, files: scanMedia(folder) };
});

ipcMain.handle('scan-media', (e, folder) => {
  if (typeof folder !== 'string') return [];
  return scanMedia(folder);
});

// Overlay pendingSettings so a read during the debounce window isn't stale.
ipcMain.handle('settings-get', () => Object.assign(loadSettings(), pendingSettings || {}));

ipcMain.on('settings-set', (e, patch) => {
  if (patch && typeof patch === 'object') saveSettings(patch);
});

ipcMain.handle('output-start', (e, cfg) => {
  createOutput(cfg || {});
  return true;
});

ipcMain.handle('output-stop', () => {
  stopOutput();
  return true;
});

ipcMain.on('output-close-request', () => stopOutput());

// Message relays between the two windows.
ipcMain.on('control', (e, msg) => {
  if (outputWin) outputWin.webContents.send('control', msg);
});
ipcMain.on('to-operator', (e, msg) => {
  if (operatorWin) operatorWin.webContents.send('to-operator', msg);
});

// ---------- smoke test (npm run smoke) ----------

function watchRenderer(name, wc, state) {
  wc.on('console-message', (...args) => {
    const ev = args[0];
    let level, message;
    if (ev && typeof ev === 'object' && 'message' in ev) {
      level = ev.level;
      message = ev.message;
    } else {
      level = args[1];
      message = args[2];
    }
    console.log(`[${name}:${level}] ${message}`);
    // Uncaught renderer exceptions (dead compositor, shader failure) surface
    // only as error-level console messages — treat them as smoke failures.
    if (level === 'error' || level === 3) state.failed = true;
  });
  wc.on('render-process-gone', (e, details) => {
    console.error(`[${name}] renderer gone: ${details.reason}`);
    state.failed = true;
  });
  wc.on('did-fail-load', (e, code, desc) => {
    console.error(`[${name}] load failed: ${code} ${desc}`);
    state.failed = true;
  });
}

function runSmoke() {
  const state = { failed: false };
  watchRenderer('operator', operatorWin.webContents, state);
  setTimeout(() => {
    createOutput({ displayId: screen.getPrimaryDisplay().id, mode: 'windowed' });
    watchRenderer('output', outputWin.webContents, state);
  }, 1500);
  setTimeout(() => {
    console.log(state.failed ? 'SMOKE FAIL' : 'SMOKE OK');
    app.exit(state.failed ? 1 : 0);
  }, 8000);
}

// ---------- app lifecycle ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (operatorWin) {
      if (operatorWin.isMinimized()) operatorWin.restore();
      operatorWin.focus();
    }
  });

  app.whenReady().then(() => {
    createOperator();
    screen.on('display-added', () => operatorWin && operatorWin.webContents.send('displays-changed'));
    screen.on('display-removed', () => operatorWin && operatorWin.webContents.send('displays-changed'));
    if (SMOKE) runSmoke();
  });

  app.on('before-quit', flushSettings);
  app.on('window-all-closed', () => app.quit());
}
