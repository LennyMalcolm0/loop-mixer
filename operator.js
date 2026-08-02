// Projection Loop Mixer — operator window.
// Holds the authoritative UI state and drives the output window over IPC.

'use strict';

// NUM_LAYERS comes from compositor.js (loaded first).

const MODES = [
  { id: 0, name: 'Normal' },
  { id: 1, name: 'Add' },
  { id: 2, name: 'Screen' },
  { id: 3, name: 'Multiply' },
  { id: 4, name: 'Overlay' },
  { id: 5, name: 'Soft Light' },
  { id: 6, name: 'Lighten' },
  { id: 7, name: 'Difference' },
];

const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

const $ = (id) => document.getElementById(id);
const sendControl = (msg) => window.api.send('control', msg);

// Local compositor: shows the mix in the preview box even before the output
// window exists. Suspended while the real output runs (its live feed streams
// back over WebRTC instead).
let preview = null;
try {
  preview = createMixer($('previewCanvas'), { onClipError: (url) => clipErrorToast(url) });
} catch (err) {
  console.error('Local preview unavailable:', err);
}

// Send a mix command to the output window AND mirror it into the local
// preview when that's what is on screen.
function dispatch(msg) {
  sendControl(msg);
  if (preview && !state.outputRunning) preview.handleControl(msg);
}

// Sensible defaults: bottom layer Normal at 100%, upper layers Add at 50%.
const state = {
  layers: Array.from({ length: NUM_LAYERS }, (_, i) => ({
    clip: null,
    mode: i === 0 ? 0 : 1,
    opacity: i === 0 ? 1 : 0.5,
    rate: 1,
  })),
  master: 1,
  blackout: false,
  fade: 2,
  scenes: [],
  mediaFolder: null,
  mediaFiles: [],
  selectedLayer: 0,
  activeScene: -1,
  outputRunning: false,
};

const msFade = () => Math.round(state.fade * 1000);

// ---------- persistence ----------

// The display the user actually chose. Tracked separately from the dropdown so
// a projector HDMI blip (display-removed/added) can't silently re-point the
// output at the primary screen and persist that.
let chosenDisplayId = null;

let persistTimer = null;
function flushPersist() {
  if (persistTimer === null) return;
  clearTimeout(persistTimer);
  persistTimer = null;
  window.api.send('settings-set', {
    mediaFolder: state.mediaFolder,
    fade: state.fade,
    master: state.master,
    scenes: state.scenes,
    layers: state.layers,
    displayId: chosenDisplayId != null ? chosenDisplayId : Number($('displaySelect').value) || null,
    outputMode: $('modeSelect').value,
  });
}
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(flushPersist, 400);
}
// Don't lose a pending save when the window closes right after a change.
window.addEventListener('pagehide', flushPersist);

// ---------- toast ----------

function clipErrorToast(url) {
  let name = url;
  try { name = decodeURIComponent(String(url).split('/').pop()); } catch { /* keep url */ }
  toast(`Couldn't play "${name}" — if it's a DXV/HAP file, convert it to a normal MP4 (H.264).`);
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}

// ---------- layers ----------

const layerEls = [];

function buildLayers() {
  const list = $('layerList');
  // Render top of the stack (layer 4) first, like a mixing console.
  for (let i = NUM_LAYERS - 1; i >= 0; i--) {
    const el = document.createElement('div');
    el.className = 'layer';
    el.dataset.i = i;
    el.innerHTML = `
      <div class="lnum">${i === NUM_LAYERS - 1 ? 'top' : i === 0 ? 'bottom' : '&nbsp;'}<b>Layer ${i + 1}</b></div>
      <img class="lthumb" alt="" />
      <div class="lname">— empty —</div>
      <select class="lmode">${MODES.map((m) => `<option value="${m.id}">${m.name}</option>`).join('')}</select>
      <select class="lrate" title="Playback speed">${RATES.map((r) => `<option value="${r}"${r === 1 ? ' selected' : ''}>${r}×</option>`).join('')}</select>
      <input class="lopacity" type="range" min="0" max="100" value="100" />
      <div class="lpct">100%</div>
      <button class="clearBtn" title="Clear this layer">✕</button>
    `;
    list.appendChild(el);
    layerEls[i] = el;

    el.addEventListener('click', () => selectLayer(i));

    el.querySelector('.lmode').addEventListener('change', (e) => {
      state.layers[i].mode = Number(e.target.value);
      dispatch({ type: 'setMode', layer: i, mode: state.layers[i].mode, fade: 350 });
      sceneEdited();
      persist();
    });

    el.querySelector('.lrate').addEventListener('change', (e) => {
      state.layers[i].rate = Number(e.target.value);
      dispatch({ type: 'setRate', layer: i, value: state.layers[i].rate });
      sceneEdited();
      persist();
    });

    el.querySelector('.lopacity').addEventListener('input', (e) => {
      state.layers[i].opacity = Number(e.target.value) / 100;
      el.querySelector('.lpct').textContent = `${e.target.value}%`;
      dispatch({ type: 'setOpacity', layer: i, value: state.layers[i].opacity });
      sceneEdited();
      persist();
    });

    el.querySelector('.clearBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      clearLayer(i);
    });

    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('dragOver');
    });
    el.addEventListener('dragleave', () => el.classList.remove('dragOver'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('dragOver');
      try {
        const file = JSON.parse(e.dataTransfer.getData('application/x-clip'));
        if (file && file.url) assignClip(i, file);
      } catch { /* not one of our drags */ }
    });
  }
  selectLayer(0);
}

function selectLayer(i) {
  state.selectedLayer = i;
  layerEls.forEach((el, idx) => el.classList.toggle('selected', idx === i));
}

function updateLayerUI(i) {
  const L = state.layers[i];
  const el = layerEls[i];
  const nameEl = el.querySelector('.lname');
  const thumbEl = el.querySelector('.lthumb');
  nameEl.textContent = L.clip ? L.clip.name : '— empty —';
  nameEl.classList.toggle('loaded', !!L.clip);
  thumbEl.src = (L.clip && thumbCache.get(L.clip.url)) || BLANK_THUMB;
  el.querySelector('.lmode').value = String(L.mode);
  el.querySelector('.lrate').value = String(L.rate ?? 1);
  el.querySelector('.lopacity').value = String(Math.round(L.opacity * 100));
  el.querySelector('.lpct').textContent = `${Math.round(L.opacity * 100)}%`;
}

function assignClip(i, file) {
  state.layers[i].clip = { url: file.url, name: file.name };
  dispatch({
    type: 'setClip',
    layer: i,
    url: file.url,
    opacity: state.layers[i].opacity,
    mode: state.layers[i].mode,
    rate: state.layers[i].rate,
    fade: msFade(),
  });
  selectLayer(i);
  updateLayerUI(i);
  sceneEdited();
  persist();
}

function clearLayer(i) {
  state.layers[i].clip = null;
  dispatch({ type: 'setClip', layer: i, url: null, fade: msFade() });
  updateLayerUI(i);
  sceneEdited();
  persist();
}

// ---------- media bin ----------

const BLANK_THUMB =
  'data:image/svg+xml,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="black"/></svg>');

const thumbCache = new Map(); // url -> dataURL
const clipEls = new Map();    // url -> element in the media list

function renderMedia() {
  const list = $('mediaList');
  list.innerHTML = '';
  clipEls.clear();
  if (!state.mediaFiles.length) {
    list.innerHTML = '<div class="hint">No videos found. Click <b>Choose Folder…</b> and pick the folder with your motion loop videos (MP4 / WebM / MOV).</div>';
    return;
  }
  for (const file of state.mediaFiles) {
    const el = document.createElement('div');
    el.className = 'clip';
    el.draggable = true;
    el.title = `${file.name}\nDrag onto a layer, or double-click to load into the selected layer`;
    const img = document.createElement('img');
    img.src = thumbCache.get(file.url) || BLANK_THUMB;
    const nm = document.createElement('div');
    nm.className = 'clipName';
    nm.textContent = file.name;
    el.append(img, nm);
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-clip', JSON.stringify(file));
      e.dataTransfer.effectAllowed = 'copy';
    });
    el.addEventListener('dblclick', () => assignClip(state.selectedLayer, file));
    list.appendChild(el);
    clipEls.set(file.url, el);
  }
  applyMediaFilter();
  queueThumbnails();
}

function applyMediaFilter() {
  const q = $('mediaSearch').value.trim().toLowerCase();
  for (const file of state.mediaFiles) {
    const el = clipEls.get(file.url);
    if (el) el.style.display = !q || file.name.toLowerCase().includes(q) ? '' : 'none';
  }
}

// Generate thumbnails one at a time so we never fight the output window for
// video decoder sessions.
let thumbQueue = [];
let thumbBusy = false;

function queueThumbnails() {
  thumbQueue = state.mediaFiles.filter((f) => !thumbCache.has(f.url));
  if (!thumbBusy) nextThumb();
}

function nextThumb() {
  const file = thumbQueue.shift();
  if (!file) {
    thumbBusy = false;
    return;
  }
  thumbBusy = true;
  makeThumb(file.url)
    .then((dataUrl) => {
      thumbCache.set(file.url, dataUrl);
      const el = clipEls.get(file.url);
      if (el) el.querySelector('img').src = dataUrl;
      state.layers.forEach((L, i) => {
        if (L.clip && L.clip.url === file.url) updateLayerUI(i);
      });
    })
    .catch(() => thumbCache.set(file.url, BLANK_THUMB))
    .then(() => nextThumb());
}

function makeThumb(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.src = '';
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error('thumb timeout')), 8000);
    v.addEventListener('loadedmetadata', () => {
      v.currentTime = Math.min(2, (v.duration || 4) * 0.25);
    });
    v.addEventListener('seeked', () => {
      try {
        const c = document.createElement('canvas');
        c.width = 320;
        c.height = 180;
        const ctx = c.getContext('2d');
        const scale = Math.max(c.width / v.videoWidth, c.height / v.videoHeight);
        const sw = c.width / scale;
        const sh = c.height / scale;
        ctx.drawImage(v, (v.videoWidth - sw) / 2, (v.videoHeight - sh) / 2, sw, sh, 0, 0, c.width, c.height);
        finish(resolve, c.toDataURL('image/jpeg', 0.65));
      } catch (err) {
        finish(reject, err);
      }
    });
    v.addEventListener('error', () => finish(reject, new Error('decode error')));
    v.src = url;
  });
}

async function chooseFolder() {
  const r = await window.api.invoke('pick-media-folder');
  if (!r) return;
  state.mediaFolder = r.folder;
  state.mediaFiles = r.files;
  renderMedia();
  persist();
  if (!r.files.length) toast('No MP4/WebM/MOV videos found in that folder.');
}

// ---------- scenes ----------

function snapshotLayers() {
  return state.layers.map((L) => ({
    url: L.clip ? L.clip.url : null,
    name: L.clip ? L.clip.name : null,
    mode: L.mode,
    opacity: L.opacity,
    rate: L.rate ?? 1,
  }));
}

// Pad/normalize a saved layer array (possibly from an older 4-layer version)
// to exactly NUM_LAYERS well-formed snapshot entries.
function normalizeSnapshot(arr) {
  return Array.from({ length: NUM_LAYERS }, (_, i) => {
    const sl = Array.isArray(arr) ? arr[i] : null;
    return {
      url: sl && sl.url ? sl.url : null,
      name: sl && sl.name ? sl.name : null,
      mode: sl && typeof sl.mode === 'number' ? sl.mode : (i === 0 ? 0 : 1),
      opacity: sl && typeof sl.opacity === 'number' ? sl.opacity : (i === 0 ? 1 : 0.5),
      rate: sl && typeof sl.rate === 'number' ? sl.rate : 1,
    };
  });
}

function saveScene() {
  const input = $('sceneName');
  const name = input.value.trim() || `Scene ${state.scenes.length + 1}`;
  state.scenes.push({ name, layers: snapshotLayers() });
  input.value = '';
  state.activeScene = state.scenes.length - 1;
  renderScenes();
  persist();
}

function recallScene(idx) {
  const scene = state.scenes[idx];
  if (!scene) return;
  const snap = normalizeSnapshot(scene.layers);
  state.layers = snap.map((sl) => ({
    clip: sl.url ? { url: sl.url, name: sl.name } : null,
    mode: sl.mode,
    opacity: sl.opacity,
    rate: sl.rate,
  }));
  state.activeScene = idx;
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  dispatch({ type: 'applyScene', layers: snap, fade: msFade() });
  renderScenes();
  persist();
}

function deleteScene(idx) {
  state.scenes.splice(idx, 1);
  if (state.activeScene === idx) state.activeScene = -1;
  else if (state.activeScene > idx) state.activeScene--;
  renderScenes();
  persist();
}

function sceneEdited() {
  // Manual tweaks mean we are no longer exactly on a saved scene.
  if (state.activeScene !== -1) {
    state.activeScene = -1;
    renderScenes();
  }
}

function renderScenes() {
  const list = $('sceneList');
  list.innerHTML = '';
  state.scenes.forEach((scene, idx) => {
    const el = document.createElement('div');
    el.className = 'scene' + (idx === state.activeScene ? ' active' : '');
    const key = idx < 9 ? `<span class="skey">${idx + 1}</span>` : '';
    el.innerHTML = `${key}<span class="sname"></span><span class="sdel" title="Delete scene">✕</span>`;
    el.querySelector('.sname').textContent = scene.name;
    el.addEventListener('click', () => recallScene(idx));
    el.querySelector('.sdel').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteScene(idx);
    });
    list.appendChild(el);
  });
}

// ---------- master / blackout ----------

function setMaster(v) {
  state.master = v;
  $('masterPct').textContent = `${Math.round(v * 100)}%`;
  dispatch({ type: 'setMaster', value: v });
  persist();
}

function toggleBlackout() {
  state.blackout = !state.blackout;
  $('blackoutBtn').classList.toggle('on', state.blackout);
  dispatch({ type: 'blackout', on: state.blackout, fade: 500 });
}

// ---------- output window ----------

async function refreshDisplays(preferredId) {
  const displays = await window.api.invoke('get-displays');
  const sel = $('displaySelect');
  if (preferredId != null) chosenDisplayId = preferredId;
  sel.innerHTML = '';
  for (const d of displays) {
    const opt = document.createElement('option');
    opt.value = String(d.id);
    opt.textContent = `${d.label} (${d.width}×${d.height})${d.primary ? ' — main' : ''}`;
    sel.appendChild(opt);
  }
  // Prefer the chosen display, else the first non-primary (the projector).
  // chosenDisplayId survives an unplug/replug even while the dropdown
  // temporarily falls back to another display.
  const nonPrimary = displays.find((d) => !d.primary);
  const pick = displays.find((d) => d.id === chosenDisplayId) || nonPrimary || displays[0];
  if (pick) sel.value = String(pick.id);
}

function toggleOutput() {
  if (state.outputRunning) {
    window.api.invoke('output-stop');
  } else {
    window.api.invoke('output-start', {
      displayId: Number($('displaySelect').value),
      mode: $('modeSelect').value,
    });
  }
}

function setOutputStatus(running) {
  const was = state.outputRunning;
  state.outputRunning = running;
  $('outputBtn').textContent = running ? 'Stop Output' : 'Start Output';
  $('outputBtn').classList.toggle('primary', !running);
  $('outputDot').classList.toggle('on', running);
  // Preview box: local compositor when idle, the live WebRTC feed when running.
  $('previewCanvas').classList.toggle('hidden', running);
  $('previewVideo').classList.toggle('hidden', !running);
  $('previewLabel').textContent = running ? 'LIVE OUTPUT' : 'PREVIEW';
  if (!running) $('previewVideo').srcObject = null;
  if (!preview) return;
  if (running && !was) {
    // Free the local decoders while the real output owns playback.
    preview.suspend();
  } else if (!running && was) {
    preview.resume();
    // Catch the local mixer up on everything that happened while it slept.
    preview.handleControl({ type: 'syncState', layers: snapshotLayers(), fade: 300 });
    preview.handleControl({ type: 'setMaster', value: state.master });
    preview.handleControl({ type: 'blackout', on: state.blackout, fade: 0 });
  }
}

// ---------- preview (WebRTC loopback from the output window) ----------

let previewPc = null;
const previewIce = [];

function handlePreviewSignal(p) {
  if (!p) return;
  if (p.kind === 'offer') {
    if (previewPc) previewPc.close();
    previewIce.length = 0;
    previewPc = new RTCPeerConnection();
    previewPc.ontrack = (e) => {
      $('previewVideo').srcObject = e.streams[0];
      $('previewVideo').play().catch(() => {});
    };
    previewPc.onicecandidate = (e) => {
      if (e.candidate) {
        sendControl({ type: 'preview-signal', payload: { kind: 'ice', candidate: e.candidate.toJSON() } });
      }
    };
    previewPc.setRemoteDescription({ type: 'offer', sdp: p.sdp })
      .then(() => {
        while (previewIce.length) previewPc.addIceCandidate(previewIce.shift()).catch(() => {});
        return previewPc.createAnswer();
      })
      .then((a) => previewPc.setLocalDescription(a))
      .then(() => {
        sendControl({ type: 'preview-signal', payload: { kind: 'answer', sdp: previewPc.localDescription.sdp } });
      })
      .catch((err) => console.error('preview signaling failed', err));
  } else if (p.kind === 'ice') {
    if (previewPc && previewPc.remoteDescription) previewPc.addIceCandidate(p.candidate).catch(() => {});
    else previewIce.push(p.candidate);
  }
}

// ---------- messages from main / output ----------

window.api.on('output-status', ({ running }) => setOutputStatus(running));

window.api.on('displays-changed', () => refreshDisplays());

window.api.on('to-operator', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'output-ready':
      // Push the whole current mix to the freshly opened output window.
      sendControl({ type: 'syncState', layers: snapshotLayers(), fade: 800 });
      sendControl({ type: 'setMaster', value: state.master });
      sendControl({ type: 'blackout', on: state.blackout, fade: 0 });
      break;
    case 'preview-signal':
      handlePreviewSignal(msg.payload);
      break;
    case 'clip-error':
      clipErrorToast(msg.url);
      break;
    case 'fatal':
      toast(msg.message);
      break;
  }
});

// ---------- global drop guard ----------

// Without these, dropping a file from Explorer anywhere outside a layer strip
// would navigate the whole operator console to that file. The layer strips'
// own handlers run first (target phase), so clip drags are unaffected.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// ---------- keyboard ----------

window.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  if (e.key >= '1' && e.key <= '9') {
    recallScene(Number(e.key) - 1);
  } else if (e.key.toLowerCase() === 'b') {
    toggleBlackout();
  }
});

// ---------- boot ----------

async function boot() {
  buildLayers();

  $('folderBtn').addEventListener('click', chooseFolder);
  $('mediaSearch').addEventListener('input', applyMediaFilter);
  $('sceneSaveBtn').addEventListener('click', saveScene);
  $('sceneName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveScene();
  });
  $('outputBtn').addEventListener('click', toggleOutput);
  $('blackoutBtn').addEventListener('click', toggleBlackout);
  $('displaySelect').addEventListener('change', (e) => {
    chosenDisplayId = Number(e.target.value);
    persist();
  });
  $('modeSelect').addEventListener('change', persist);
  $('masterSlider').addEventListener('input', (e) => setMaster(Number(e.target.value) / 100));
  $('fadeInput').addEventListener('change', (e) => {
    state.fade = Math.max(0, Number(e.target.value) || 0);
    e.target.value = String(state.fade);
    persist();
  });

  const saved = await window.api.invoke('settings-get').catch(() => ({}));

  if (typeof saved.fade === 'number') {
    state.fade = saved.fade;
    $('fadeInput').value = String(saved.fade);
  }
  if (typeof saved.master === 'number') {
    state.master = saved.master;
    $('masterSlider').value = String(Math.round(saved.master * 100));
    $('masterPct').textContent = `${Math.round(saved.master * 100)}%`;
  }
  if (Array.isArray(saved.scenes)) state.scenes = saved.scenes;
  if (Array.isArray(saved.layers)) {
    // Pad to NUM_LAYERS so saves from the older 4-layer version still load.
    state.layers = Array.from({ length: NUM_LAYERS }, (_, i) => {
      const L = saved.layers[i];
      return {
        clip: L && L.clip && L.clip.url ? { url: L.clip.url, name: L.clip.name } : null,
        mode: L && typeof L.mode === 'number' ? L.mode : state.layers[i].mode,
        opacity: L && typeof L.opacity === 'number' ? L.opacity : state.layers[i].opacity,
        rate: L && typeof L.rate === 'number' ? L.rate : 1,
      };
    });
  }
  if (saved.outputMode === 'windowed' || saved.outputMode === 'fullscreen') {
    $('modeSelect').value = saved.outputMode;
  }

  renderScenes();
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  await refreshDisplays(typeof saved.displayId === 'number' ? saved.displayId : null);

  if (saved.mediaFolder) {
    state.mediaFolder = saved.mediaFolder;
    state.mediaFiles = await window.api.invoke('scan-media', saved.mediaFolder).catch(() => []);
    renderMedia();
  }

  // Bring the local preview up to the restored mix (instant, no fades).
  // Skip if the output is already live (page reload case) — the preview is
  // suspended then, and setOutputStatus resyncs it when the output stops.
  if (preview && !state.outputRunning) {
    preview.handleControl({ type: 'syncState', layers: snapshotLayers(), fade: 0 });
    preview.handleControl({ type: 'setMaster', value: state.master });
  }

  // If an output window is already live (this page was reloaded), ask it to
  // re-announce: it re-offers the preview and re-triggers our state push.
  // With no output window running, main drops this harmlessly.
  sendControl({ type: 'resync' });
}

boot();
