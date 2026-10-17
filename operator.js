// Projection Loop Mixer — operator window.
// Holds the authoritative UI state. The layer strips edit the Preview mix;
// "Go Live" copies it to the Program, which is sent to every live output
// (the screen window and any OBS browser sources) through the main process.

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
// Messages for the screen output window only (resync after a reload).
const sendControl = (msg) => window.api.send('control', msg);

// Two local compositors: the Preview monitor renders the mix being edited, the
// Program monitor renders what is on air. The Program monitor gets exactly the
// same commands as the outputs, so it matches them frame-for-frame without the
// cost (and 30 fps cap) of streaming the output window's picture back.
let previewMixer = null;
let programMixer = null;
try {
  previewMixer = createMixer($('previewCanvas'), { onClipError: (url) => clipErrorToast(url) });
} catch (err) {
  console.error('Preview monitor unavailable:', err);
}
try {
  programMixer = createMixer($('programCanvas'), { onClipError: (url) => clipErrorToast(url) });
} catch (err) {
  console.error('Program monitor unavailable:', err);
}

// Edits only ever touch the Preview.
function sendPreview(msg) {
  if (previewMixer) previewMixer.handleControl(msg);
}

// Program commands go to every live output and to the Program monitor.
function sendProgram(msg) {
  window.api.send('program', msg);
  if (programMixer) programMixer.handleControl(msg);
}

// Sensible defaults: bottom layer Normal at 100%, upper layers Add at 50%.
const defaultLayers = () =>
  Array.from({ length: NUM_LAYERS }, (_, i) => ({
    clip: null,
    mode: i === 0 ? 0 : 1,
    opacity: i === 0 ? 1 : 0.5,
    rate: 1,
  }));

const cloneLayers = (layers) =>
  layers.map((L) => ({
    clip: L.clip ? { url: L.clip.url, name: L.clip.name } : null,
    mode: L.mode,
    opacity: L.opacity,
    rate: L.rate ?? 1,
  }));

const state = {
  layers: defaultLayers(),  // the Preview mix — what the layer strips edit
  program: defaultLayers(), // what is on air (set by Go Live / Cut)
  master: 1,
  blackout: false,
  fade: 2,
  scenes: [],
  mediaFolder: null,
  mediaFiles: [],
  selectedLayer: 0,
  activeScene: -1,          // scene loaded in Preview (cleared by manual edits)
  liveScene: -1,            // scene on air
  outputRunning: false,
  screenBorder: false,      // white frame on the screen output (EasyWorship-style)
  screenShape: '',          // real screen shape "W:H" when the picture is stretched onto it
  obs: { running: false, url: null, clients: 0 },
  obsWanted: false,         // persisted: bring the OBS feed back up on launch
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
    mediaWidth: mediaWidth,
    fade: state.fade,
    master: state.master,
    scenes: state.scenes,
    layers: state.layers,
    programLayers: state.program,
    obsFeed: state.obsWanted,
    displayId: chosenDisplayId != null ? chosenDisplayId : Number($('displaySelect').value) || null,
    outputMode: $('modeSelect').value,
    screenBorder: state.screenBorder,
    screenShape: state.screenShape,
  });
}
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(flushPersist, 400);
}
// Don't lose a pending save when the window closes right after a change.
window.addEventListener('pagehide', flushPersist);

// Pad to NUM_LAYERS so saves from the older 4-layer version still load.
function restoreLayers(saved) {
  const defaults = defaultLayers();
  return defaults.map((def, i) => {
    const L = saved[i];
    return {
      clip: L && L.clip && L.clip.url ? { url: L.clip.url, name: L.clip.name } : null,
      mode: L && typeof L.mode === 'number' ? L.mode : def.mode,
      opacity: L && typeof L.opacity === 'number' ? L.opacity : def.opacity,
      rate: L && typeof L.rate === 'number' ? L.rate : 1,
    };
  });
}

// ---------- toast ----------

function clipErrorToast(url) {
  let name = url;
  try { name = decodeURIComponent(String(url).split('/').pop()); } catch { /* keep url */ }
  toast(`Couldn't play "${name}" — if it's a DXV/HAP file, convert it to a normal MP4 (H.264).`);
}

let toastTimer = null;
function toast(msg, ms = 4000) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ---------- layers (Preview) ----------

const layerEls = [];

function buildLayers() {
  const list = $('layerList');
  // Render top of the stack first, like a mixing console. Rows are numbered
  // 1..N from the top; index i (0 = bottom of the stack) stays the internal
  // key, so saved layers and scenes are unaffected by the numbering.
  for (let i = NUM_LAYERS - 1; i >= 0; i--) {
    const el = document.createElement('div');
    el.className = 'layer';
    el.dataset.i = i;
    el.innerHTML = `
      <div class="lnum">${i === NUM_LAYERS - 1 ? 'top' : i === 0 ? 'bottom' : '&nbsp;'}<b>Layer ${NUM_LAYERS - i}</b></div>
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
      sendPreview({ type: 'setMode', layer: i, mode: state.layers[i].mode, fade: 350 });
      previewEdited();
    });

    el.querySelector('.lrate').addEventListener('change', (e) => {
      state.layers[i].rate = Number(e.target.value);
      sendPreview({ type: 'setRate', layer: i, value: state.layers[i].rate });
      previewEdited();
    });

    el.querySelector('.lopacity').addEventListener('input', (e) => {
      state.layers[i].opacity = Number(e.target.value) / 100;
      el.querySelector('.lpct').textContent = `${e.target.value}%`;
      sendPreview({ type: 'setOpacity', layer: i, value: state.layers[i].opacity });
      previewEdited();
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
  sendPreview({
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
  previewEdited();
}

function clearLayer(i) {
  state.layers[i].clip = null;
  sendPreview({ type: 'setClip', layer: i, url: null, fade: msFade() });
  updateLayerUI(i);
  previewEdited();
}

// Replace the whole Preview mix with one loop: it goes on Layer 1 (the top
// row) at Normal, 100% and 1×; every other layer is emptied and its speed and
// opacity are reset to the defaults. Modes of the emptied layers are kept.
function soloClip(file) {
  const top = NUM_LAYERS - 1;
  const defs = defaultLayers();
  state.layers = state.layers.map((L, i) =>
    i === top
      ? { clip: { url: file.url, name: file.name }, mode: 0, opacity: 1, rate: 1 }
      : { clip: null, mode: L.mode, opacity: defs[i].opacity, rate: 1 });
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  selectLayer(top);
  sendPreview({ type: 'applyScene', layers: snapshotLayers(), fade: msFade() });
  previewEdited();
}

function previewEdited() {
  sceneEdited();
  updateLiveState();
  persist();
}

// ---------- Go Live ----------

function snapshotLayers(layers = state.layers) {
  return layers.map((L) => ({
    url: L.clip ? L.clip.url : null,
    name: L.clip ? L.clip.name : null,
    mode: L.mode,
    opacity: L.opacity,
    rate: L.rate ?? 1,
  }));
}

function previewDiffersFromProgram() {
  return JSON.stringify(snapshotLayers(state.layers)) !== JSON.stringify(snapshotLayers(state.program));
}

function goLive(fadeMs) {
  state.program = cloneLayers(state.layers);
  state.liveScene = state.activeScene;
  sendProgram({ type: 'applyScene', layers: snapshotLayers(state.program), fade: fadeMs });
  updateSceneHighlights();
  updateLiveState();
  persist();
}

// Refresh everything that depends on Preview-vs-Program or on what's on air.
function updateLiveState() {
  $('goLiveBtn').classList.toggle('pending', previewDiffersFromProgram());

  const outs = [];
  if (state.outputRunning) outs.push('Screen');
  if (state.obs.running) outs.push(state.obs.clients ? 'OBS' : 'OBS (waiting for OBS)');
  const onAir = state.outputRunning || state.obs.clients > 0;
  $('programSub').textContent = outs.length ? `on air → ${outs.join(' + ')}` : 'off air';
  $('programTitle').classList.toggle('onair', onAir);
  $('programWrap').classList.toggle('onair', onAir);
}

// ---------- media bin ----------

const BLANK_THUMB =
  'data:image/svg+xml,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="black"/></svg>');

const thumbCache = new Map(); // url -> dataURL
const clipEls = new Map();    // url -> element in the media list

// Click plays a loop right in its tile (one at a time); double-click loads it
// into the selected layer. The click is held back briefly so a double-click
// doesn't flash the tile on and off; if a slow double-click does get past
// that, the tile's playback is put back the way it was.
const CLICK_DELAY_MS = 250;
let tilePlaying = null; // { el, file, video }
let clickTimer = null;
let clickToggle = null; // { el, prev } — the last single-click toggle

function setTilePlaying(el, file) {
  if (tilePlaying) {
    const { el: oldEl, video } = tilePlaying;
    tilePlaying = null;
    video.pause();
    video.removeAttribute('src');
    video.load(); // release the decoder
    video.remove();
    oldEl.classList.remove('playing');
  }
  if (!el || !el.isConnected) return;
  const v = document.createElement('video');
  v.className = 'clipVideo';
  v.muted = true;
  v.loop = true;
  v.playsInline = true;
  v.addEventListener('error', () => {
    if (tilePlaying && tilePlaying.video === v) {
      setTilePlaying(null);
      clipErrorToast(file.url);
    }
  });
  v.src = file.url;
  el.querySelector('.clipMedia').appendChild(v);
  el.classList.add('playing');
  tilePlaying = { el, file, video: v };
  v.play().catch(() => {});
}

function renderMedia() {
  setTilePlaying(null);
  clearTimeout(clickTimer);
  clickTimer = null;
  clickToggle = null;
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
    el.title = `${file.name}\nClick to play · drag onto a layer · double-click to load into the selected layer`;
    const media = document.createElement('div');
    media.className = 'clipMedia';
    const img = document.createElement('img');
    img.src = thumbCache.get(file.url) || BLANK_THUMB;
    img.draggable = false;
    const badge = document.createElement('span');
    badge.className = 'playBadge';
    media.append(img, badge);
    const nm = document.createElement('div');
    nm.className = 'clipName';
    nm.textContent = file.name;
    el.append(media, nm);
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-clip', JSON.stringify(file));
      e.dataTransfer.effectAllowed = 'copy';
    });
    el.addEventListener('click', (e) => {
      if (e.detail > 1) return; // second click of a double-click
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = null;
        const prev = tilePlaying ? { el: tilePlaying.el, file: tilePlaying.file } : null;
        clickToggle = { el, prev };
        if (prev && prev.el === el) setTilePlaying(null);
        else setTilePlaying(el, file);
      }, CLICK_DELAY_MS);
    });
    el.addEventListener('dblclick', () => {
      if (clickTimer) {
        clearTimeout(clickTimer);
        clickTimer = null;
      } else if (clickToggle && clickToggle.el === el) {
        const p = clickToggle.prev;
        setTilePlaying(p && p.el, p && p.file);
      }
      clickToggle = null;
      assignClip(state.selectedLayer, file);
    });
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
    if (!el) continue;
    const show = !q || file.name.toLowerCase().includes(q);
    el.style.display = show ? '' : 'none';
    if (!show && tilePlaying && tilePlaying.el === el) setTilePlaying(null);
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
      // Release the decoder. (Setting src = '' would make Chromium try to load
      // the page itself as a video.)
      v.removeAttribute('src');
      v.load();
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

// ---------- resizable loop library (drag its right edge, like VS Code) ----------

const MEDIA_DEFAULT_W = 320;
const MEDIA_MIN_W = 220;
const CENTER_MIN_W = 460; // the layer strips and monitors need at least this
let mediaWidth = MEDIA_DEFAULT_W;

function setMediaWidth(w) {
  const max = Math.max(MEDIA_MIN_W, window.innerWidth - $('scenePane').offsetWidth - CENTER_MIN_W);
  mediaWidth = Math.round(Math.min(max, Math.max(MEDIA_MIN_W, w)));
  $('mediaPane').style.width = `${mediaWidth}px`;
}

function initMediaSplitter() {
  const bar = $('mediaSplitter');
  let startX = 0;
  let startW = 0;
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    startX = e.clientX;
    startW = $('mediaPane').getBoundingClientRect().width;
    bar.classList.add('dragging');
    document.body.classList.add('resizing');
  });
  bar.addEventListener('pointermove', (e) => {
    if (!bar.hasPointerCapture(e.pointerId)) return;
    setMediaWidth(startW + e.clientX - startX);
  });
  const end = (e) => {
    if (!bar.hasPointerCapture(e.pointerId)) return;
    bar.releasePointerCapture(e.pointerId);
    bar.classList.remove('dragging');
    document.body.classList.remove('resizing');
    persist();
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  bar.addEventListener('dblclick', () => {
    setMediaWidth(MEDIA_DEFAULT_W);
    persist();
  });
  // Keep the centre usable if the window is made smaller.
  window.addEventListener('resize', () => setMediaWidth(mediaWidth));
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
  // Saving exactly what's on air means this scene is the live one.
  if (!previewDiffersFromProgram()) state.liveScene = state.activeScene;
  renderScenes();
  persist();
}

// Load a scene into the Preview (Go Live puts it on air).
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
  sendPreview({ type: 'applyScene', layers: snap, fade: msFade() });
  updateSceneHighlights();
  updateLiveState();
  persist();
}

function deleteScene(idx) {
  state.scenes.splice(idx, 1);
  const shift = (v) => (v === idx ? -1 : v > idx ? v - 1 : v);
  state.activeScene = shift(state.activeScene);
  state.liveScene = shift(state.liveScene);
  renderScenes();
  persist();
}

// Move a scene to a new position (`to` = index in the list before the move,
// so dropping just below a scene means "after it"). Number keys follow the
// new order; the Preview/LIVE markers stay on the same scenes.
function moveScene(from, to) {
  if (to > from) to--;
  if (from === to || from < 0 || from >= state.scenes.length) return;
  const [scene] = state.scenes.splice(from, 1);
  state.scenes.splice(to, 0, scene);
  const remap = (v) => {
    if (v === from) return to;
    if (from < to && v > from && v <= to) return v - 1;
    if (from > to && v >= to && v < from) return v + 1;
    return v;
  };
  state.activeScene = remap(state.activeScene);
  state.liveScene = remap(state.liveScene);
  renderScenes();
  persist();
}

function sceneEdited() {
  // Manual tweaks mean the Preview is no longer exactly a saved scene.
  if (state.activeScene !== -1) {
    state.activeScene = -1;
    updateSceneHighlights();
  }
}

const sceneEls = [];
const SCENE_DRAG = 'application/x-scene';
// Only drags that carry our scene type reorder (never a loop from the library).
const isSceneDrag = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes(SCENE_DRAG);

function clearSceneDropMarks() {
  for (const el of sceneEls) el.classList.remove('dropBefore', 'dropAfter', 'dragging');
  $('sceneList').classList.remove('dropEnd');
}

// Rename in place: the name turns into a text box. Enter or clicking away
// saves, Esc cancels; an empty name keeps the old one.
function renameScene(idx) {
  const scene = state.scenes[idx];
  const el = sceneEls[idx];
  if (!scene || !el || el.querySelector('.srename')) return;
  const nameEl = el.querySelector('.sname');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'srename';
  input.maxLength = 40;
  input.value = scene.name;
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name && name !== scene.name) {
      scene.name = name;
      persist();
    }
    nameEl.textContent = scene.name;
    input.replaceWith(nameEl);
    el.draggable = true;
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  // Typing and clicking in the box must not load or send the scene.
  for (const ev of ['click', 'dblclick']) input.addEventListener(ev, (e) => e.stopPropagation());
  el.draggable = false; // let the mouse select text in the box
  nameEl.replaceWith(input);
  input.focus();
  input.select();
}

function renderScenes() {
  const list = $('sceneList');
  list.innerHTML = '';
  sceneEls.length = 0;
  state.scenes.forEach((scene, idx) => {
    const el = document.createElement('div');
    el.className = 'scene';
    const key = idx < 9 ? `<span class="skey">${idx + 1}</span>` : '';
    el.innerHTML = `${key}<span class="sname"></span><span class="slive">LIVE</span><span class="sren" title="Rename scene">✎</span><span class="sdel" title="Delete scene">✕</span>`;
    el.querySelector('.sname').textContent = scene.name;
    el.title = 'Click: load into Preview · Double-click: send live · Drag: reorder';
    el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(SCENE_DRAG, String(idx));
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', clearSceneDropMarks);
    el.addEventListener('dragover', (e) => {
      if (!isSceneDrag(e)) return; // a loop or something else, not a scene
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const r = el.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      clearSceneDropMarks();
      el.classList.add(after ? 'dropAfter' : 'dropBefore');
    });
    el.addEventListener('drop', (e) => {
      if (!isSceneDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const r = el.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      const from = Number(e.dataTransfer.getData(SCENE_DRAG));
      clearSceneDropMarks();
      if (Number.isInteger(from)) moveScene(from, after ? idx + 1 : idx);
    });
    el.addEventListener('click', (e) => {
      if (e.detail > 1) return; // second click of a double-click
      recallScene(idx);
    });
    el.addEventListener('dblclick', () => {
      if (state.activeScene !== idx) recallScene(idx);
      goLive(msFade());
    });
    el.querySelector('.sren').addEventListener('click', (e) => {
      e.stopPropagation();
      renameScene(idx);
    });
    el.querySelector('.sren').addEventListener('dblclick', (e) => e.stopPropagation());
    el.querySelector('.sdel').addEventListener('click', (e) => {
      e.stopPropagation();
      // The list is rebuilt after a delete, so a double-click's second click
      // would land on the next scene's ✕.
      if (e.detail > 1) return;
      deleteScene(idx);
    });
    el.querySelector('.sdel').addEventListener('dblclick', (e) => e.stopPropagation());
    list.appendChild(el);
    sceneEls.push(el);
  });
  updateSceneHighlights();
}

// Highlights change on every click; toggling classes (instead of rebuilding
// the list) keeps the element under the mouse stable for double-clicks.
function updateSceneHighlights() {
  sceneEls.forEach((el, idx) => {
    el.classList.toggle('active', idx === state.activeScene);
    el.classList.toggle('live', idx === state.liveScene);
  });
}

// ---------- master / blackout (Program) ----------

function setMaster(v) {
  state.master = v;
  $('masterPct').textContent = `${Math.round(v * 100)}%`;
  sendProgram({ type: 'setMaster', value: v });
  persist();
}

function toggleBlackout() {
  state.blackout = !state.blackout;
  $('blackoutBtn').classList.toggle('on', state.blackout);
  sendProgram({ type: 'blackout', on: state.blackout, fade: 500 });
}

// ---------- screen output ----------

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
  state.outputRunning = running;
  $('outputBtn').textContent = running ? 'Stop Output' : 'Start Output';
  $('outputBtn').classList.toggle('primary', !running);
  $('outputDot').classList.toggle('on', running);
  $('outputDot').title = running ? 'Screen output on' : 'Screen output off';
  updateLiveState();
}

// "3:5", "3/5", "3x5" or "0.6" -> width / height. '' -> null (normal screen);
// anything unusable -> NaN.
function parseShape(text) {
  const t = String(text).trim();
  if (!t) return null;
  const m = /^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/i.exec(t);
  const v = m ? Number(m[1]) / Number(m[2]) : /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : NaN;
  return v >= 0.1 && v <= 10 ? v : NaN;
}

function sendBorder() {
  sendControl({ type: 'border', on: state.screenBorder, shape: parseShape(state.screenShape) });
}

function setScreenBorder(on) {
  state.screenBorder = on;
  $('borderChk').checked = on;
  $('shapeInput').classList.toggle('hidden', !on);
  sendBorder();
  persist();
}

function setScreenShape(text) {
  const bad = Number.isNaN(parseShape(text));
  $('shapeInput').classList.toggle('bad', bad);
  if (bad) {
    toast('Screen shape should look like 3:5 (width:height). Leave it empty for a normal screen.');
    return;
  }
  state.screenShape = text.trim();
  sendBorder();
  persist();
}

// ---------- OBS feed ----------

function setObsStatus(st) {
  if (!st || typeof st !== 'object') return;
  state.obs = { running: !!st.running, url: st.url || null, clients: st.clients || 0 };
  const { running, url, clients } = state.obs;
  $('obsBtn').textContent = running ? 'Stop OBS Feed' : 'Start OBS Feed';
  $('obsBtn').classList.toggle('primary', !running);
  $('obsDot').classList.toggle('on', running && clients > 0);
  $('obsDot').classList.toggle('wait', running && clients === 0);
  $('obsDot').title = !running
    ? 'OBS feed off'
    : clients
      ? `OBS connected (${clients} source${clients === 1 ? '' : 's'})`
      : `Waiting for OBS — add a Browser source with URL ${url}`;
  $('obsUrlBtn').classList.toggle('hidden', !running);
  $('obsUrlBtn').title = running ? `Copy ${url}` : '';
  updateLiveState();
}

async function startObs(announce) {
  const r = await window.api.invoke('obs-start').catch((err) => ({ running: false, error: err.message }));
  setObsStatus(r);
  if (r.error) {
    state.obsWanted = false;
    persist();
    toast(`Couldn't start the OBS feed (${r.error}).`, 8000);
  } else if (r.portChanged) {
    toast(`The usual OBS feed port was busy, so it moved to ${r.url} — update the Browser source URL in OBS.`, 12000);
  } else if (announce) {
    toast(`OBS feed on. In OBS add a Browser source with URL ${r.url} (width 1920, height 1080).`, 10000);
  }
}

async function toggleObs() {
  if (state.obs.running) {
    state.obsWanted = false;
    persist();
    setObsStatus(await window.api.invoke('obs-stop'));
  } else {
    state.obsWanted = true;
    persist();
    await startObs(true);
  }
}

async function copyObsUrl() {
  if (!state.obs.url) return;
  await window.api.invoke('copy-text', state.obs.url);
  toast(`Copied ${state.obs.url} — paste it as the URL of an OBS Browser source.`, 6000);
}

// ---------- messages from main / outputs ----------

window.api.on('output-status', ({ running }) => setOutputStatus(running));

window.api.on('obs-status', (st) => setObsStatus(st));

window.api.on('displays-changed', () => refreshDisplays());

window.api.on('to-operator', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'output-ready': {
      // Push the whole Program to the output that just came up (the screen
      // window, or an OBS browser source that (re)connected).
      const sink = msg.sink || 'screen';
      const to = (m) => window.api.send('program-to', { sink, msg: m });
      to({ type: 'syncState', layers: snapshotLayers(state.program), fade: 800 });
      to({ type: 'setMaster', value: state.master });
      // Snap into a blackout (so nothing flashes up first); otherwise fade out
      // of black, which is a no-op for a fresh output and smooth for an OBS
      // source reconnecting after the feed was stopped.
      to({ type: 'blackout', on: state.blackout, fade: state.blackout ? 0 : 800 });
      if (sink === 'screen') sendBorder();
      break;
    }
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
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === 'Enter') {
    // A focused button handles Enter itself; holding Enter must not re-fire.
    if (tag === 'button' || e.repeat) return;
    e.preventDefault();
    goLive(msFade());
  } else if (e.key >= '1' && e.key <= '9') {
    recallScene(Number(e.key) - 1);
  } else if (e.key.toLowerCase() === 'b') {
    toggleBlackout();
  }
});

// ---------- boot ----------

async function boot() {
  buildLayers();

  $('folderBtn').addEventListener('click', chooseFolder);
  initMediaSplitter();
  const solo = $('soloDrop');
  solo.addEventListener('dragover', (e) => {
    e.preventDefault();
    solo.classList.add('dragOver');
  });
  solo.addEventListener('dragleave', () => solo.classList.remove('dragOver'));
  solo.addEventListener('drop', (e) => {
    e.preventDefault();
    solo.classList.remove('dragOver');
    try {
      const file = JSON.parse(e.dataTransfer.getData('application/x-clip'));
      if (file && file.url) soloClip(file);
    } catch { /* not one of our drags */ }
  });
  $('mediaSearch').addEventListener('input', applyMediaFilter);
  $('sceneSaveBtn').addEventListener('click', saveScene);
  // Dropping a scene in the empty space below the list moves it to the end.
  $('sceneList').addEventListener('dragover', (e) => {
    if (!isSceneDrag(e)) return;
    e.preventDefault();
    clearSceneDropMarks();
    $('sceneList').classList.add('dropEnd');
  });
  $('sceneList').addEventListener('dragleave', (e) => {
    if (!$('sceneList').contains(e.relatedTarget)) clearSceneDropMarks();
  });
  $('sceneList').addEventListener('drop', (e) => {
    if (!isSceneDrag(e)) return;
    e.preventDefault();
    const from = Number(e.dataTransfer.getData(SCENE_DRAG));
    clearSceneDropMarks();
    if (Number.isInteger(from)) moveScene(from, state.scenes.length);
  });
  $('sceneName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveScene();
  });
  $('goLiveBtn').addEventListener('click', () => goLive(msFade()));
  $('cutBtn').addEventListener('click', () => goLive(0));
  $('outputBtn').addEventListener('click', toggleOutput);
  $('obsBtn').addEventListener('click', toggleObs);
  $('obsUrlBtn').addEventListener('click', copyObsUrl);
  $('blackoutBtn').addEventListener('click', toggleBlackout);
  $('displaySelect').addEventListener('change', (e) => {
    chosenDisplayId = Number(e.target.value);
    persist();
  });
  $('modeSelect').addEventListener('change', persist);
  $('borderChk').addEventListener('change', (e) => setScreenBorder(e.target.checked));
  $('shapeInput').addEventListener('change', (e) => setScreenShape(e.target.value));
  // Apply while typing too, so it never depends on pressing Enter or clicking away.
  $('shapeInput').addEventListener('input', (e) => {
    if (!Number.isNaN(parseShape(e.target.value))) setScreenShape(e.target.value);
  });
  $('shapeInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });
  $('masterSlider').addEventListener('input', (e) => setMaster(Number(e.target.value) / 100));
  $('fadeInput').addEventListener('change', (e) => {
    state.fade = Math.min(30, Math.max(0, Number(e.target.value) || 0));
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
  if (Array.isArray(saved.layers)) state.layers = restoreLayers(saved.layers);
  // Saves from before Preview/Program existed: what was loaded was on air.
  state.program = Array.isArray(saved.programLayers) ? restoreLayers(saved.programLayers) : cloneLayers(state.layers);
  if (saved.outputMode === 'windowed' || saved.outputMode === 'fullscreen') {
    $('modeSelect').value = saved.outputMode;
  }
  // windowBorder: the name used while the border was windowed-only.
  state.screenBorder = saved.screenBorder === true || (saved.screenBorder === undefined && saved.windowBorder === true);
  $('borderChk').checked = state.screenBorder;
  if (typeof saved.screenShape === 'string' && !Number.isNaN(parseShape(saved.screenShape))) {
    state.screenShape = saved.screenShape.trim();
  }
  $('shapeInput').value = state.screenShape;
  $('shapeInput').classList.toggle('hidden', !state.screenBorder);
  state.obsWanted = saved.obsFeed === true;

  renderScenes();
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  updateLiveState();
  await refreshDisplays(typeof saved.displayId === 'number' ? saved.displayId : null);

  if (typeof saved.mediaWidth === 'number') setMediaWidth(saved.mediaWidth);
  if (saved.mediaFolder) {
    state.mediaFolder = saved.mediaFolder;
    state.mediaFiles = await window.api.invoke('scan-media', saved.mediaFolder).catch(() => []);
    renderMedia();
  }

  // Bring both monitors up to the restored mixes (instant, no fades).
  sendPreview({ type: 'syncState', layers: snapshotLayers(state.layers), fade: 0 });
  if (programMixer) {
    programMixer.handleControl({ type: 'syncState', layers: snapshotLayers(state.program), fade: 0 });
    programMixer.handleControl({ type: 'setMaster', value: state.master });
  }

  // The OBS feed may already be up (page reload); otherwise restore it if it
  // was on last time, so the Browser source in OBS just works on launch.
  const obs = await window.api.invoke('obs-status').catch(() => null);
  setObsStatus(obs);
  if (state.obsWanted && !state.obs.running) startObs(false);

  // If outputs are already live (this page was reloaded), ask them to
  // re-announce so we push them the Program again. With nothing live this is
  // a no-op.
  sendControl({ type: 'resync' });
}

boot();
