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

const { app, BrowserWindow, ipcMain, dialog, screen, powerSaveBlocker, clipboard, Menu, shell } = electronApi;
const path = require('path');
const fs = require('fs');
const http = require('http');
const { pathToFileURL, fileURLToPath } = require('url');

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

// Capture tools want the windowed output at exactly 1280x720. Across screens
// with different scaling Windows can size the shown window a few pixels off,
// so measure what the page actually got and correct by the difference.
function fitWindowedOutput(win, attempts) {
  setTimeout(() => {
    if (win.isDestroyed()) return;
    win.webContents.executeJavaScript('[innerWidth, innerHeight]').then(([w, h]) => {
      if (win.isDestroyed() || (w === 1280 && h === 720)) return;
      // Resize the outer window (setContentSize is ignored on a screen whose
      // scaling differs from the primary one).
      const b = win.getBounds();
      win.setBounds({ x: b.x, y: b.y, width: b.width + 1280 - w, height: b.height + 720 - h });
      if (attempts > 1) fitWindowedOutput(win, attempts - 1);
    }).catch(() => {});
  }, 200);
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
      resizable: false,
      roundedCorners: false, // Windows 11 would otherwise notch the corners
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
    // A borderless window covering the display rather than setFullScreen —
    // the configuration measured smooth together with the GPU switches at the
    // bottom of this file. Keep it above the taskbar, unless it is on the
    // operator's own screen, where it must not trap the console underneath.
    const opDisp = operatorWin ? screen.getDisplayMatching(operatorWin.getBounds()) : null;
    if (!opDisp || opDisp.id !== disp.id) win.setAlwaysOnTop(true, 'screen-saver');
    // When the screens use different scaling (e.g. 150% vs 200%), Windows
    // sizes a new window by the wrong screen's scale. Re-applying the bounds
    // once the window sits on its own screen gives an exact fit.
    win.setBounds(disp.bounds);
  }
  win.loadFile('output.html');
  win.once('ready-to-show', () => {
    if (mode !== 'windowed' && !win.isDestroyed()) {
      win.setBounds(disp.bounds); // exact fit now it's on its own screen
    }
    win.show();
    if (mode === 'windowed') fitWindowedOutput(win, 3);
  });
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

// Screen-window-only messages.
ipcMain.on('control', (e, msg) => {
  if (msg && msg.type === 'resync') {
    // A reloaded operator asks every live output to re-announce itself so it
    // can push them the authoritative program state again.
    obsClients.forEach((res, id) => announceObsClient(id));
  }
  if (outputWin) outputWin.webContents.send('control', msg);
});
// Program mix commands go to every live output: the screen window and all
// connected OBS browser sources.
ipcMain.on('program', (e, msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (outputWin) outputWin.webContents.send('control', msg);
  if (obsClients.size) {
    const obsMsg = toObsMsg(msg);
    obsClients.forEach((res) => sseSend(res, obsMsg));
  }
});
// A full-state sync addressed to the one output that just came up.
ipcMain.on('program-to', (e, data) => {
  if (!data || typeof data !== 'object' || !data.msg || typeof data.msg !== 'object') return;
  if (data.sink === 'screen') {
    if (outputWin) outputWin.webContents.send('control', data.msg);
  } else if (typeof data.sink === 'string' && data.sink.startsWith('obs:')) {
    const res = obsClients.get(Number(data.sink.slice(4)));
    if (res) sseSend(res, toObsMsg(data.msg));
  }
});
ipcMain.on('to-operator', (e, msg) => {
  if (operatorWin) operatorWin.webContents.send('to-operator', msg);
});

// ---------- look thumbnails (small JPEGs beside the settings file) ----------
// Kept out of settings.json so saving a slider move never rewrites a
// megabyte of pictures.

const thumbsDir = () => path.join(app.getPath('userData'), 'thumbs');
const THUMB_ID = /^[a-z0-9]{6,40}$/;
const thumbPath = (id) => path.join(thumbsDir(), `${id}.jpg`);
const thumbUrl = (id) => `${pathToFileURL(thumbPath(id)).href}?v=${Date.now()}`;

ipcMain.handle('thumb-save', (e, { id, dataUrl } = {}) => {
  if (!THUMB_ID.test(String(id)) || typeof dataUrl !== 'string') return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m || m[1].length > 2_000_000) return null;
  try {
    fs.mkdirSync(thumbsDir(), { recursive: true });
    fs.writeFileSync(thumbPath(id), Buffer.from(m[1], 'base64'));
    return thumbUrl(id);
  } catch (err) {
    console.error('thumb-save failed:', err);
    return null;
  }
});

ipcMain.handle('thumb-copy', (e, { from, to } = {}) => {
  if (!THUMB_ID.test(String(from)) || !THUMB_ID.test(String(to))) return null;
  try {
    fs.copyFileSync(thumbPath(from), thumbPath(to));
    return thumbUrl(to);
  } catch {
    return null;
  }
});

ipcMain.on('thumb-delete', (e, id) => {
  if (!THUMB_ID.test(String(id))) return;
  fs.rm(thumbPath(id), { force: true }, () => {});
});

// Remove thumbnails that no scene or history entry refers to any more.
ipcMain.on('thumbs-prune', (e, ids) => {
  if (!Array.isArray(ids)) return;
  const keep = new Set(ids.map(String));
  fs.readdir(thumbsDir(), (err, names) => {
    if (err) return;
    for (const n of names) {
      const id = n.replace(/\.jpg$/, '');
      if (!keep.has(id)) fs.rm(path.join(thumbsDir(), n), { force: true }, () => {});
    }
  });
});

// ---------- loop files: right-click menu, rename, Recycle Bin ----------

function mediaPathFromUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null;
  try {
    const p = fileURLToPath(url);
    return VIDEO_EXTS.has(path.extname(p).toLowerCase()) ? p : null;
  } catch {
    return null;
  }
}

// Native context menu (loop tiles, colour swatches, the Scheduled button).
// items: [{ id, label }, { sep: true }, ...]. Resolves with the chosen item's
// id, or null when the menu is dismissed.
ipcMain.handle('popup-menu', (e, { items } = {}) => new Promise((resolve) => {
  let settled = false;
  const done = (v) => {
    if (settled) return;
    settled = true;
    resolve(v);
  };
  const template = [];
  for (const it of Array.isArray(items) ? items.slice(0, 20) : []) {
    if (!it || typeof it !== 'object') continue;
    if (it.sep) {
      template.push({ type: 'separator' });
    } else if (typeof it.id === 'string' && it.id.length <= 40 && typeof it.label === 'string') {
      const id = it.id;
      template.push({ label: it.label.slice(0, 120), enabled: it.enabled !== false, click: () => done(id) });
    }
  }
  if (!template.length) {
    done(null);
    return;
  }
  const menu = Menu.buildFromTemplate(template);
  // On Windows the close callback can run before the item's click handler,
  // so give the click a moment before treating the close as a dismissal.
  menu.popup({ window: operatorWin, callback: () => setTimeout(() => done(null), 150) });
}));

ipcMain.handle('media-rename', (e, { url, name } = {}) => {
  const p = mediaPathFromUrl(url);
  if (!p) return { error: 'Not a loop file.' };
  const clean = String(name || '').trim();
  if (!clean || /[\\/:*?"<>|]/.test(clean) || /[. ]$/.test(clean)) {
    return { error: 'That name can’t be used for a file (no \\ / : * ? " < > | and no trailing dot).' };
  }
  const ext = path.extname(p);
  const np = path.join(path.dirname(p), clean + ext);
  if (np.toLowerCase() !== p.toLowerCase() && fs.existsSync(np)) {
    return { error: `A file called “${clean}${ext}” already exists in that folder.` };
  }
  try {
    fs.renameSync(p, np);
    return { url: pathToFileURL(np).href, name: clean };
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
      return { error: 'Windows wouldn’t let the file be renamed — it may be open in another program.' };
    }
    return { error: err.message };
  }
});

ipcMain.handle('media-trash', async (e, { url, detail } = {}) => {
  const p = mediaPathFromUrl(url);
  if (!p) return { error: 'Not a loop file.' };
  const r = await dialog.showMessageBox(operatorWin, {
    type: 'warning',
    buttons: ['Move to Recycle Bin', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Delete loop',
    message: `Move “${path.basename(p)}” to the Recycle Bin?`,
    detail: typeof detail === 'string' ? detail : '',
  });
  if (r.response !== 0) return { canceled: true };
  try {
    await shell.trashItem(p);
    return { done: true };
  } catch (err) {
    return { error: `Windows wouldn’t let the file be deleted (${err.message}). It may be open in another program.` };
  }
});

// Copy video files dropped from Explorer into the loop folder. Copies, never
// moves. Same name + same size as an existing file: skipped (it's the same
// loop); same name but different content: saved as "name (2).ext".
ipcMain.handle('media-import', async (e, { folder, paths } = {}) => {
  const result = { copied: [], skipped: [], failed: [] };
  if (typeof folder !== 'string' || !Array.isArray(paths)) return { ...result, error: 'Nothing to import.' };
  let st;
  try {
    st = fs.statSync(folder);
  } catch {
    return { ...result, error: 'The loop folder can’t be found.' };
  }
  if (!st.isDirectory()) return { ...result, error: 'The loop folder can’t be found.' };
  const files = paths.filter((p) => typeof p === 'string' && p);
  let done = 0;
  const progress = () => {
    if (operatorWin) operatorWin.webContents.send('media-import-progress', { done, total: files.length });
  };
  for (const src of files) {
    const name = path.basename(src);
    try {
      const sst = fs.statSync(src);
      if (sst.isDirectory()) {
        result.skipped.push({ name, why: 'folder' });
      } else if (!VIDEO_EXTS.has(path.extname(src).toLowerCase())) {
        result.skipped.push({ name, why: 'not a video' });
      } else if (path.resolve(path.dirname(src)).toLowerCase() === path.resolve(folder).toLowerCase()) {
        result.skipped.push({ name, why: 'already in the folder' });
      } else {
        const ext = path.extname(name);
        const base = path.basename(name, ext);
        let dest = path.join(folder, name);
        let n = 2;
        let same = false;
        while (fs.existsSync(dest)) {
          if (fs.statSync(dest).size === sst.size) {
            same = true;
            break;
          }
          dest = path.join(folder, `${base} (${n++})${ext}`);
        }
        if (same) {
          result.skipped.push({ name, why: 'already there' });
        } else {
          await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
          result.copied.push(path.basename(dest));
        }
      }
    } catch (err) {
      result.failed.push({ name, why: err.code === 'ENOENT' ? 'not found' : err.message });
    }
    done++;
    progress();
  }
  return result;
});

ipcMain.on('media-reveal', (e, url) => {
  const p = mediaPathFromUrl(url);
  if (p) shell.showItemInFolder(p);
});

ipcMain.handle('obs-start', () => startObsFeed());
ipcMain.handle('obs-stop', () => {
  stopObsFeed();
  return obsStatus();
});
ipcMain.handle('obs-status', () => obsStatus());
ipcMain.handle('copy-text', (e, text) => {
  if (typeof text !== 'string') return false;
  clipboard.writeText(text);
  return true;
});

// ---------- OBS feed (Browser Source over localhost HTTP) ----------
// OBS loads http://127.0.0.1:<port>/ as a Browser Source. That page runs its
// own copy of the compositor at full quality (no window capture, no
// re-encoding) and receives the same program commands as the screen output
// via Server-Sent Events. Clips are streamed to it with HTTP range support.

const OBS_DEFAULT_PORT = 47290;
const OBS_PAGES = {
  '/': { file: 'obs.html', type: 'text/html; charset=utf-8' },
  '/compositor.js': { file: 'compositor.js', type: 'text/javascript; charset=utf-8' },
  '/obs.js': { file: 'obs.js', type: 'text/javascript; charset=utf-8' },
};
const VIDEO_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };

let obsServer = null;
let obsPort = null;
let obsStarting = null;
const obsClients = new Map(); // client id -> open SSE response
let nextObsClientId = 1;
let obsHeartbeat = null;

// Only clips the operator has actually sent to the program are served, each
// under an opaque id — the server never exposes arbitrary paths.
const mediaPathById = new Map();
const mediaIdByPath = new Map();

function obsStatus() {
  return {
    running: !!obsServer,
    url: obsServer ? `http://127.0.0.1:${obsPort}/` : null,
    clients: obsClients.size,
  };
}

function sendObsStatus() {
  if (operatorWin) operatorWin.webContents.send('obs-status', obsStatus());
}

function sseSend(res, msg) {
  try {
    res.write(`data: ${JSON.stringify(msg)}\n\n`);
  } catch { /* client is going away; its close handler cleans up */ }
}

function obsMediaUrl(fileUrl) {
  if (typeof fileUrl !== 'string' || !fileUrl.startsWith('file:')) return null;
  let p;
  try {
    p = fileURLToPath(fileUrl);
  } catch {
    return null;
  }
  const ext = path.extname(p).toLowerCase();
  if (!VIDEO_TYPES[ext]) return null;
  let id = mediaIdByPath.get(p);
  if (!id) {
    id = String(mediaPathById.size + 1);
    mediaIdByPath.set(p, id);
    mediaPathById.set(id, p);
  }
  return `/media/${id}${ext}`;
}

// Rewrite file:// clip URLs (which a web page cannot load) to served URLs.
// Colour sources (colour:… urls, spec carried in the message) pass through.
const isFileUrl = (url) => typeof url === 'string' && url.startsWith('file:');

function toObsMsg(msg) {
  if (msg.type === 'setClip' && isFileUrl(msg.url)) {
    return { ...msg, url: obsMediaUrl(msg.url) };
  }
  if ((msg.type === 'applyScene' || msg.type === 'syncState') && Array.isArray(msg.layers)) {
    return {
      ...msg,
      layers: msg.layers.map((l) => (l && isFileUrl(l.url) ? { ...l, url: obsMediaUrl(l.url) } : l)),
    };
  }
  return msg;
}

function announceObsClient(id) {
  if (operatorWin) operatorWin.webContents.send('to-operator', { type: 'output-ready', sink: `obs:${id}` });
}

function serveFile(req, res, filePath, type) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

function serveMedia(req, res, id) {
  const filePath = mediaPathById.get(id);
  if (!filePath) {
    res.writeHead(404);
    res.end();
    return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const size = st.size;
    const type = VIDEO_TYPES[path.extname(filePath).toLowerCase()];
    let start = 0;
    let end = size - 1;
    let status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      } else {
        start = Math.max(0, size - Number(m[2])); // suffix range: the last N bytes
      }
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      status = 206;
    }
    const headers = {
      'Content-Type': type,
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}

function handleObsRequest(req, res) {
  // Only answer requests addressed to loopback by name (DNS-rebinding guard).
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${obsPort}` && host !== `localhost:${obsPort}`) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    res.end();
    return;
  }
  let pathname;
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }

  const page = OBS_PAGES[pathname];
  if (page) {
    serveFile(req, res, path.join(__dirname, page.file), page.type);
    return;
  }

  const media = /^\/media\/(\d+)\.[a-z0-9]+$/.exec(pathname);
  if (media) {
    serveMedia(req, res, media[1]);
    return;
  }

  if (pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n'); // reconnect quickly when the feed restarts
    const id = nextObsClientId++;
    obsClients.set(id, res);
    res.on('close', () => {
      if (obsClients.get(id) === res) {
        obsClients.delete(id);
        sendObsStatus();
      }
    });
    sendObsStatus();
    announceObsClient(id);
    return;
  }

  res.writeHead(404);
  res.end();
}

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function startObsFeed() {
  if (obsServer) return obsStatus();
  if (obsStarting) return obsStarting;
  obsStarting = (async () => {
    // Reuse the same port every launch so the URL set up in OBS stays valid.
    const saved = Object.assign(loadSettings(), pendingSettings || {});
    const hadPort = Number.isInteger(saved.obsPort) && saved.obsPort > 1024 && saved.obsPort < 65516;
    const preferred = hadPort ? saved.obsPort : OBS_DEFAULT_PORT;
    let lastErr = null;
    for (let port = preferred; port < preferred + 20; port++) {
      const server = http.createServer(handleObsRequest);
      try {
        obsPort = port; // the request handler's Host check reads it
        await listenOn(server, port);
      } catch (err) {
        obsPort = null;
        lastErr = err;
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') continue;
        break;
      }
      obsServer = server;
      server.on('error', (err) => console.error('OBS feed server error:', err));
      if (port !== saved.obsPort) saveSettings({ obsPort: port });
      obsHeartbeat = setInterval(() => {
        obsClients.forEach((res) => {
          try {
            res.write(': ping\n\n');
          } catch { /* closing */ }
        });
      }, 15000);
      sendObsStatus();
      return { ...obsStatus(), portChanged: hadPort && port !== saved.obsPort };
    }
    sendObsStatus();
    return { ...obsStatus(), error: lastErr ? lastErr.message : 'no free port' };
  })();
  try {
    return await obsStarting;
  } finally {
    obsStarting = null;
  }
}

function stopObsFeed() {
  if (!obsServer) return;
  const server = obsServer;
  obsServer = null;
  clearInterval(obsHeartbeat);
  obsHeartbeat = null;
  // Tell connected sources to fade to black rather than freeze on a frame.
  obsClients.forEach((res) => {
    sseSend(res, { type: 'feed-off' });
    try {
      res.end();
    } catch { /* already closed */ }
  });
  obsClients.clear();
  server.close();
  // Give the feed-off message a moment to flush, then drop any media streams.
  setTimeout(() => server.closeAllConnections(), 300);
  obsPort = null;
  sendObsStatus();
}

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
  // Load the OBS feed page the way OBS would and make sure it connects.
  setTimeout(async () => {
    const st = await startObsFeed();
    if (!st.running) {
      console.error('[obs] feed failed to start:', st.error);
      state.failed = true;
      return;
    }
    const obsWin = new BrowserWindow({ show: false, width: 640, height: 360 });
    watchRenderer('obs', obsWin.webContents, state);
    obsWin.loadURL(st.url);
  }, 2500);
  setTimeout(() => {
    if (!obsClients.size) {
      console.error('[obs] browser source never connected');
      state.failed = true;
    }
    console.log(state.failed ? 'SMOKE FAIL' : 'SMOKE OK');
    app.exit(state.failed ? 1 : 0);
  }, 8000);
}

// ---------- app lifecycle ----------

// Smooth playback on dual-GPU laptops (measured on an Intel + RTX laptop with
// the projector on the RTX's port and the console on the built-in panel):
// - Chromium defaults to the low-power integrated GPU; use the
//   high-performance one for headroom (no effect on single-GPU machines).
// - With windows on screens driven by different GPUs, Chromium's
//   DirectComposition presenter stalled every window for 0.1-8 s at a time
//   whenever the output covered its screen. Plain swap-chain presentation
//   has no such stalls.
app.commandLine.appendSwitch('force_high_performance_gpu');
app.commandLine.appendSwitch('disable-direct-composition');

// Smoke runs get their own profile: they never touch the real settings and
// can run while the app is open (the single-instance lock is per profile).
if (SMOKE) app.setPath('userData', path.join(app.getPath('temp'), 'loop-mixer-smoke'));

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

  app.on('before-quit', () => {
    stopObsFeed();
    flushSettings();
  });
  app.on('window-all-closed', () => app.quit());
}
