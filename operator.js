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
    colourize: defaultColourize(), // per-layer tint effect (off)
  }));

// What a layer holds: a loop ({ url, name }) or a colour source
// ({ url: 'colour:…', name, colour: spec }); null if `x` is neither.
function toClip(x) {
  if (!x || typeof x !== 'object' || typeof x.url !== 'string' || !x.url) return null;
  const name = typeof x.name === 'string' ? x.name : '';
  if (isColourUrl(x.url)) {
    const colour = normalizeColour(x.colour);
    return colour ? { url: x.url, name, colour } : null;
  }
  return { url: x.url, name };
}

const cloneLayers = (layers) =>
  layers.map((L) => ({
    clip: toClip(L.clip),
    mode: L.mode,
    opacity: L.opacity,
    rate: L.rate ?? 1,
    colourize: normalizeColourize(L.colourize),
  }));

const state = {
  layers: defaultLayers(),  // the Preview mix — what the layer strips edit
  program: defaultLayers(), // what is on air (set by Go Live / Cut)
  master: 1,
  blackout: false,
  fade: 2,
  scenes: [],               // { id, name, layers, thumb }
  history: [],              // last looks that went live, newest first: { id, at, key, layers, thumb }
  sceneTab: 'scenes',
  mediaFolder: null,
  mediaFiles: [],
  schedule: [],             // loop urls in running order (the "Scheduled" view)
  scheduleOn: false,        // the library shows only the schedule
  colours: [],              // colour sources for the layers: { id, name, spec, url }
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
    history: state.history,
    sceneWidth: sceneWidth,
    layers: state.layers,
    programLayers: state.program,
    obsFeed: state.obsWanted,
    displayId: chosenDisplayId != null ? chosenDisplayId : Number($('displaySelect').value) || null,
    outputMode: $('modeSelect').value,
    sceneTab: state.sceneTab,
    screenBorder: state.screenBorder,
    screenShape: state.screenShape,
    schedule: state.schedule,
    scheduleOn: state.scheduleOn,
    colours: state.colours.map((c) => ({ id: c.id, name: c.name, spec: c.spec })),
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
      clip: toClip(L && L.clip),
      mode: L && typeof L.mode === 'number' ? L.mode : def.mode,
      opacity: L && typeof L.opacity === 'number' ? L.opacity : def.opacity,
      rate: L && typeof L.rate === 'number' ? L.rate : 1,
      colourize: normalizeColourize(L && L.colourize),
    };
  });
}

// ---------- toast ----------

function clipErrorToast(url) {
  if (isColourUrl(url)) {
    toast('A colour on one of the layers could not be shown (its settings are damaged). Edit or replace it.');
    return;
  }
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
      <button class="lfx" title="Colourize: tint this layer with a colour, or map its brightness through a palette (like Resolume's Colorize)"><span class="lfxDot"></span><span class="lfxText">Colourize</span></button>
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

    el.querySelector('.lfx').addEventListener('click', (e) => {
      e.stopPropagation();
      selectLayer(i);
      toggleColourizePanel(i);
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
  thumbEl.src = (L.clip && (L.clip.colour ? colourThumb(L.clip.colour, L.clip.url) : thumbCache.get(L.clip.url))) || BLANK_THUMB;
  el.querySelector('.lmode').value = String(L.mode);
  el.querySelector('.lrate').value = String(L.rate ?? 1);
  el.querySelector('.lopacity').value = String(Math.round(L.opacity * 100));
  el.querySelector('.lpct').textContent = `${Math.round(L.opacity * 100)}%`;
  const cz = layerColourize(i);
  const fx = el.querySelector('.lfx');
  fx.classList.toggle('on', cz.on);
  fx.classList.toggle('open', fxLayer === i);
  fx.querySelector('.lfxDot').style.background = cz.mode === 'palette' ? `linear-gradient(90deg, ${cz.palette.join(', ')})` : cz.colour;
  // The panel follows outside changes to its layer (a scene loaded, a reset);
  // its own edits already show, and rebuilding it mid-drag would break the drag.
  if (fxLayer === i && !fxQuiet) fillColourizePanel();
}

// Put a loop or a colour source on a Preview layer.
function assignClip(i, file) {
  const clip = toClip(file);
  if (!clip) return;
  state.layers[i].clip = clip;
  sendPreview({
    type: 'setClip',
    layer: i,
    url: clip.url,
    colour: clip.colour || null,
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
  const clip = toClip(file);
  if (!clip) return;
  const top = NUM_LAYERS - 1;
  const defs = defaultLayers();
  state.layers = state.layers.map((L, i) =>
    i === top
      ? { clip, mode: 0, opacity: 1, rate: 1, colourize: defaultColourize() }
      : { clip: null, mode: L.mode, opacity: defs[i].opacity, rate: 1, colourize: defaultColourize() });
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
    colour: L.clip && L.clip.colour ? L.clip.colour : null,
    mode: L.mode,
    opacity: L.opacity,
    rate: L.rate ?? 1,
    colourize: L.colourize && L.colourize.on ? normalizeColourize(L.colourize) : null,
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
  recordHistory();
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

// --- tile playback (loop library, Scenes and History share one slot) -------
// Click plays a tile in place — one tile at a time anywhere in the window;
// double-click "opens" it (a loop goes into the selected layer, a look into
// Preview). The click is held back briefly so a double-click doesn't flash
// the tile on and off; if a slow double-click does get past that, the tile's
// playback is put back the way it was.
const CLICK_DELAY_MS = 250;
let tilePlaying = null; // { kind: 'clip', el, file, video } | { kind: 'look', el, layers }
let clickTimer = null;
let clickToggle = null; // { el, prev } — the last single-click toggle

// One shared compositor plays looks inside tiles (and renders their
// thumbnails). Created on first use; between uses it is asleep with every
// clip unloaded, so it costs nothing while idle.
let tileMixer = null;
let tileMixerFailed = false;
function getTileMixer() {
  if (tileMixer || tileMixerFailed) return tileMixer;
  try {
    const c = document.createElement('canvas');
    c.className = 'clipVideo';
    tileMixer = createMixer(c, { onClipError: (url) => clipErrorToast(url) });
    tileMixer.sleep();
  } catch (err) {
    console.error('Tile player unavailable:', err);
    tileMixerFailed = true;
  }
  return tileMixer;
}

function stopTile() {
  if (!tilePlaying) return;
  const t = tilePlaying;
  tilePlaying = null;
  t.el.classList.remove('playing');
  if (t.kind === 'clip') {
    t.video.pause();
    t.video.removeAttribute('src');
    t.video.load(); // release the decoder
    t.video.remove();
  } else if (tileMixer) {
    tileMixer.release();
    tileMixer.sleep();
    tileMixer.canvas.remove();
    runLookThumbs(); // the player is free again
  }
}

// Stop the playing tile if it lives inside `container` (used before a list
// is rebuilt or hidden).
function stopTileIn(container) {
  if (tilePlaying && container.contains(tilePlaying.el)) stopTile();
}

// playable: { kind: 'clip', file } or { kind: 'look', layers }; null stops.
function setTilePlaying(el, playable) {
  stopTile();
  if (!el || !playable || !el.isConnected) return;
  const media = el.querySelector('.clipMedia');
  if (playable.kind === 'clip') {
    const { file } = playable;
    const v = document.createElement('video');
    v.className = 'clipVideo';
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.addEventListener('error', () => {
      if (tilePlaying && tilePlaying.video === v) {
        stopTile();
        clipErrorToast(file.url);
      }
    });
    v.src = file.url;
    media.appendChild(v);
    tilePlaying = { kind: 'clip', el, file, video: v };
    v.play().catch(() => {});
  } else {
    const m = getTileMixer();
    if (!m) return;
    if (lookThumbJob) lookThumbJob.abort = true; // we're taking the player
    media.appendChild(m.canvas);
    m.release();
    m.wake();
    m.handleControl({ type: 'setMaster', value: 1 });
    m.handleControl({ type: 'applyScene', layers: normalizeSnapshot(playable.layers), fade: 0 });
    tilePlaying = { kind: 'look', el, layers: playable.layers };
  }
  el.classList.add('playing');
}

// Wire a tile's click (play/stop) and double-click (fires a 'tileopen' event
// on the tile). getPlayable() is called at click time so it sees fresh data.
function attachTileClicks(el, getPlayable) {
  el.addEventListener('click', (e) => {
    if (e.detail > 1) return; // second click of a double-click
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      clickTimer = null;
      const prev = tilePlaying ? { el: tilePlaying.el, playable: playableOf(tilePlaying) } : null;
      clickToggle = { el, prev };
      if (prev && prev.el === el) stopTile();
      else setTilePlaying(el, getPlayable());
    }, CLICK_DELAY_MS);
  });
  el.addEventListener('dblclick', () => {
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = null;
    } else if (clickToggle && clickToggle.el === el) {
      const p = clickToggle.prev;
      setTilePlaying(p && p.el, p && p.playable);
    }
    clickToggle = null;
    el.dispatchEvent(new CustomEvent('tileopen'));
  });
}

const playableOf = (t) => (t.kind === 'clip' ? { kind: 'clip', file: t.file } : { kind: 'look', layers: t.layers });

// --- loop library -----------------------------------------------------------------

// The library shows every loop in the folder, or — with Scheduled on — only
// the scheduled ones in their running order, numbered and draggable.
function renderMedia() {
  const list = $('mediaList');
  stopTileIn(list);
  clearTimeout(clickTimer);
  clickTimer = null;
  clickToggle = null;
  list.innerHTML = '';
  list.classList.remove('dropEnd');
  clipEls.clear();
  updateScheduleUI();
  if (!state.mediaFiles.length) {
    list.innerHTML = '<div class="hint">No videos found. Click <b>Choose Folder…</b> and pick the folder with your motion loop videos (MP4 / WebM / MOV).</div>';
    return;
  }
  const files = state.scheduleOn ? scheduledFiles() : state.mediaFiles;
  if (!files.length) {
    list.innerHTML = '<div class="hint">Nothing scheduled yet. <b>Right-click</b> a loop in the full list and choose <b>Add to schedule</b>; it shows up here in the order you add them (drag to reorder). Click <b>Scheduled</b> again to see every loop.</div>';
    return;
  }
  files.forEach((file, idx) => {
    const el = document.createElement('div');
    el.className = 'tile clip';
    el.draggable = true;
    el.title = `${file.name}\nClick to play · drag onto a layer · double-click to load into the selected layer · right-click to schedule, rename or delete${state.scheduleOn ? '\nDrag onto another scheduled loop to reorder' : ''}`;
    const media = document.createElement('div');
    media.className = 'clipMedia';
    const img = document.createElement('img');
    img.src = thumbCache.get(file.url) || BLANK_THUMB;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    const badge = document.createElement('span');
    badge.className = 'playBadge';
    media.append(img, badge);
    if (state.scheduleOn) {
      const key = document.createElement('span');
      key.className = 'skey';
      key.textContent = String(idx + 1);
      media.appendChild(key);
    } else if (inSchedule(file.url)) {
      media.appendChild(makeSchedMark());
    }
    const nm = document.createElement('div');
    nm.className = 'clipName';
    nm.textContent = file.name;
    el.append(media, nm);
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-clip', JSON.stringify(file));
      e.dataTransfer.effectAllowed = 'copyMove';
      if (state.scheduleOn) {
        e.dataTransfer.setData(SCHED_DRAG, file.url);
        el.classList.add('dragging');
      }
    });
    if (state.scheduleOn) {
      el.addEventListener('dragend', () => clearDropMarks(list));
      el.addEventListener('dragover', (e) => {
        if (!isSchedDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        clearDropMarks(list);
        el.classList.add(dropIsAfter(list, el, e) ? 'dropAfter' : 'dropBefore');
      });
      el.addEventListener('drop', (e) => {
        if (!isSchedDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const after = dropIsAfter(list, el, e);
        const from = e.dataTransfer.getData(SCHED_DRAG);
        clearDropMarks(list);
        if (from) moveScheduled(from, file.url, after);
      });
    }
    attachTileClicks(el, () => ({ kind: 'clip', file }));
    el.addEventListener('tileopen', () => assignClip(state.selectedLayer, file));
    el.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      const scheduled = inSchedule(file.url);
      const action = await popupMenu([
        { id: 'rename', label: `Rename “${shortName(file.name)}”` },
        scheduled ? { id: 'unsched', label: 'Remove from schedule' } : { id: 'sched', label: 'Add to schedule' },
        { id: 'delete', label: 'Delete (move to Recycle Bin)' },
        { sep: true },
        { id: 'reveal', label: 'Show in folder' },
      ]);
      if (action === 'rename') startClipRename(el, file);
      else if (action === 'sched') addToSchedule(file);
      else if (action === 'unsched') removeFromSchedule(file);
      else if (action === 'delete') deleteClip(file);
      else if (action === 'reveal') window.api.send('media-reveal', file.url);
    });
    list.appendChild(el);
    clipEls.set(file.url, el);
  });
  if (state.scheduleOn) updateGridCols(list);
  applyMediaFilter();
  queueThumbnails();
}

const shortName = (name) => (String(name).length > 40 ? `${String(name).slice(0, 37)}…` : String(name));

// Native right-click menu; resolves with the chosen item's id or null.
const popupMenu = (items) => window.api.invoke('popup-menu', { items }).catch(() => null);

// ---------- schedule: a running order of loops ----------

const SCHED_DRAG = 'application/x-sched';
const isSchedDrag = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes(SCHED_DRAG);

const inSchedule = (url) => state.schedule.includes(url);

// Scheduled loops that exist in the current folder, in running order.
// (Entries from another folder are kept, unseen, until that folder is back.)
function scheduledFiles() {
  const byUrl = new Map(state.mediaFiles.map((f) => [f.url, f]));
  return state.schedule.map((u) => byUrl.get(u)).filter(Boolean);
}

function makeSchedMark() {
  const m = document.createElement('span');
  m.className = 'schedMark';
  m.textContent = '✓';
  m.title = 'In the schedule';
  return m;
}

function updateScheduleUI() {
  const n = scheduledFiles().length;
  $('schedBtn').classList.toggle('on', state.scheduleOn);
  $('schedCount').textContent = String(n);
  $('schedCount').classList.toggle('hidden', !n);
}

function setScheduleOn(on) {
  state.scheduleOn = !!on;
  renderMedia();
  persist();
}

function addToSchedule(file) {
  if (inSchedule(file.url)) return;
  state.schedule.push(file.url);
  if (state.scheduleOn) {
    renderMedia(); // it needs a tile now
  } else {
    const el = clipEls.get(file.url);
    if (el && !el.querySelector('.schedMark')) el.querySelector('.clipMedia').appendChild(makeSchedMark());
    updateScheduleUI();
  }
  persist();
  const n = scheduledFiles().length;
  toast(`“${file.name}” added to the schedule (${n} loop${n === 1 ? '' : 's'}).`);
}

function removeFromSchedule(file) {
  if (!inSchedule(file.url)) return;
  state.schedule = state.schedule.filter((u) => u !== file.url);
  if (state.scheduleOn) {
    renderMedia();
  } else {
    const el = clipEls.get(file.url);
    const mark = el && el.querySelector('.schedMark');
    if (mark) mark.remove();
    updateScheduleUI();
  }
  persist();
  toast(`“${file.name}” removed from the schedule.`);
}

function clearSchedule() {
  const n = scheduledFiles().length;
  state.schedule = [];
  renderMedia();
  persist();
  toast(n ? `Schedule cleared (${n} loop${n === 1 ? '' : 's'} removed from it).` : 'The schedule was already empty.');
}

// Move `url` so it sits just before (or after) `targetUrl`; no target = end.
function moveScheduled(url, targetUrl, after) {
  if (!inSchedule(url) || url === targetUrl) return;
  const arr = state.schedule.filter((u) => u !== url);
  const idx = targetUrl ? arr.indexOf(targetUrl) : -1;
  if (idx < 0) arr.push(url);
  else arr.splice(after ? idx + 1 : idx, 0, url);
  state.schedule = arr;
  renderMedia();
  persist();
}

function initSchedule() {
  const btn = $('schedBtn');
  btn.addEventListener('click', () => setScheduleOn(!state.scheduleOn));
  btn.addEventListener('contextmenu', async (e) => {
    e.preventDefault();
    const n = scheduledFiles().length;
    const action = await popupMenu([
      { id: 'clear', label: n ? `Clear schedule (${n} loop${n === 1 ? '' : 's'})` : 'Clear schedule', enabled: n > 0 },
    ]);
    if (action === 'clear') clearSchedule();
  });
  // Dropping a scheduled loop in the empty space below the tiles moves it to the end.
  const list = $('mediaList');
  list.addEventListener('dragover', (e) => {
    if (!state.scheduleOn || !isSchedDrag(e)) return;
    e.preventDefault();
    clearDropMarks(list);
    list.classList.add('dropEnd');
  });
  list.addEventListener('dragleave', (e) => {
    if (!list.contains(e.relatedTarget)) clearDropMarks(list);
  });
  list.addEventListener('drop', (e) => {
    if (!state.scheduleOn || !isSchedDrag(e)) return;
    e.preventDefault();
    const from = e.dataTransfer.getData(SCHED_DRAG);
    clearDropMarks(list);
    if (from) moveScheduled(from, null, true);
  });
}

function applyMediaFilter() {
  const q = $('mediaSearch').value.trim().toLowerCase();
  for (const file of state.mediaFiles) {
    const el = clipEls.get(file.url);
    if (!el) continue;
    const show = !q || file.name.toLowerCase().includes(q);
    el.style.display = show ? '' : 'none';
    if (!show && tilePlaying && tilePlaying.el === el) stopTile();
  }
}

// --- rename / delete loop files ---------------------------------------------

const usesUrl = (layers, url) => layers.some((L) => (L.clip ? L.clip.url : L.url) === url);

// True while a mixer, the tile player or a thumbnail job may have the file open.
function clipInUse(url) {
  if (usesUrl(state.layers, url) || usesUrl(state.program, url)) return true;
  if (tilePlaying) {
    if (tilePlaying.kind === 'clip' && tilePlaying.file.url === url) return true;
    if (tilePlaying.kind === 'look' && usesUrl(tilePlaying.layers, url)) return true;
  }
  return false;
}

function startClipRename(el, file) {
  inlineRename(el, el.querySelector('.clipName'), file.name, (name) => renameClip(file, name));
}

// Rename the file on disk, then point every layer, scene and history entry at
// the new name so nothing breaks.
async function renameClip(file, name) {
  if (usesUrl(state.program, file.url)) {
    toast(`“${file.name}” is on air — take it out of the Program before renaming it.`, 6000);
    return;
  }
  if (tilePlaying && clipInUse(file.url)) stopTile();
  const oldUrl = file.url;
  const r = await window.api.invoke('media-rename', { url: oldUrl, name }).catch((err) => ({ error: err.message }));
  if (!r || r.error) {
    toast(r && r.error ? r.error : 'Rename failed.', 7000);
    return;
  }
  file.url = r.url;
  file.name = r.name;
  const th = thumbCache.get(oldUrl);
  if (th) {
    thumbCache.set(r.url, th);
    thumbCache.delete(oldUrl);
  }
  const fixLayer = (L) => {
    if (L.clip && L.clip.url === oldUrl) L.clip = { url: r.url, name: r.name };
  };
  const fixSnap = (l) => {
    if (l.url === oldUrl) {
      l.url = r.url;
      l.name = r.name;
    }
  };
  state.layers.forEach(fixLayer);
  state.program.forEach(fixLayer);
  for (const s of state.scenes) s.layers.forEach(fixSnap);
  for (const h of state.history) {
    h.layers.forEach(fixSnap);
    h.key = lookKey(h.layers);
  }
  state.schedule = state.schedule.map((u) => (u === oldUrl ? r.url : u));
  // The mixers keep playing the open file; the next command that names the
  // clip uses the new URL (a crossfade from the file to itself, invisible).
  state.mediaFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  renderMedia();
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  renderScenes();
  renderHistory();
  persist();
  toast(`Renamed to “${r.name}”.`);
}

// Move the file to the Recycle Bin (after asking) and take it out of every
// scene and history entry; it must not be on air.
async function deleteClip(file) {
  if (usesUrl(state.program, file.url)) {
    toast(`“${file.name}” is on air — take it out of the Program before deleting it.`, 6000);
    return;
  }
  const scenesUsing = state.scenes.filter((s) => usesUrl(s.layers, file.url));
  const historyUsing = state.history.filter((h) => usesUrl(h.layers, file.url)).length;
  const inPreview = usesUrl(state.layers, file.url);
  const lines = [];
  if (inPreview) lines.push('It is loaded in the Preview; that layer will be cleared.');
  if (scenesUsing.length) lines.push(`It is used by ${scenesUsing.length} scene${scenesUsing.length === 1 ? '' : 's'} (${scenesUsing.map((s) => s.name).join(', ')}); it will be removed from them.`);
  if (historyUsing) lines.push(`It appears in ${historyUsing} history entr${historyUsing === 1 ? 'y' : 'ies'}; it will be removed from them.`);
  lines.push('You can get the file back from the Recycle Bin.');
  // Nothing may hold the file open while Windows moves it.
  if (tilePlaying && clipInUse(file.url)) stopTile();
  if (inPreview) {
    state.layers.forEach((L, i) => {
      if (L.clip && L.clip.url === file.url) {
        L.clip = null;
        sendPreview({ type: 'setClip', layer: i, url: null, fade: 0 });
        updateLayerUI(i);
      }
    });
    sceneEdited();
    updateLiveState();
  }
  const r = await window.api.invoke('media-trash', { url: file.url, detail: lines.join('\n') }).catch((err) => ({ error: err.message }));
  if (!r || r.canceled) return;
  if (r.error) {
    toast(r.error, 8000);
    return;
  }
  state.mediaFiles = state.mediaFiles.filter((f) => f.url !== file.url);
  state.schedule = state.schedule.filter((u) => u !== file.url);
  thumbCache.delete(file.url);
  const strip = (entry) => {
    let hit = false;
    for (const l of entry.layers) {
      if (l.url === file.url) {
        l.url = null;
        l.name = null;
        hit = true;
      }
    }
    if (hit) {
      dropThumb(entry); // the still is out of date now
      queueLookThumb(entry);
    }
    return hit;
  };
  for (const s of state.scenes) strip(s);
  for (const h of state.history) {
    if (strip(h)) h.key = lookKey(h.layers);
  }
  // Two history entries can collapse into the same look once a clip is gone.
  const seen = new Set();
  state.history = state.history.filter((h) => {
    if (lookIsEmpty(h.layers) || seen.has(h.key)) {
      dropThumb(h);
      return false;
    }
    seen.add(h.key);
    return true;
  });
  renderMedia();
  renderScenes();
  renderHistory();
  persist();
  toast(`Moved “${file.name}” to the Recycle Bin.`);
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
    runLookThumbs();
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

// ---------- resizable side panels (drag their inner edge, like VS Code) ----------

const MEDIA_DEFAULT_W = 320;
const SCENE_DEFAULT_W = 240;
const PANE_MIN_W = 200;
const CENTER_MIN_W = 460; // the layer strips and monitors need at least this
let mediaWidth = MEDIA_DEFAULT_W;
let sceneWidth = SCENE_DEFAULT_W;

// Each panel may grow until the centre would drop below CENTER_MIN_W. The
// limit comes from the centre's measured width (so splitters and borders are
// accounted for); before layout exists it falls back to arithmetic.
function paneMax(pane, otherWidth) {
  const centre = $('centerPane').getBoundingClientRect().width;
  if (!centre) return Math.max(PANE_MIN_W, window.innerWidth - otherWidth - CENTER_MIN_W);
  return Math.max(PANE_MIN_W, pane.getBoundingClientRect().width + centre - CENTER_MIN_W);
}

function setMediaWidth(w) {
  const max = paneMax($('mediaPane'), sceneWidth);
  mediaWidth = Math.round(Math.min(max, Math.max(PANE_MIN_W, w)));
  $('mediaPane').style.width = `${mediaWidth}px`;
  if (state.scheduleOn) updateGridCols($('mediaList'));
}

function setSceneWidth(w) {
  const max = paneMax($('scenePane'), mediaWidth);
  sceneWidth = Math.round(Math.min(max, Math.max(PANE_MIN_W, w)));
  $('scenePane').style.width = `${sceneWidth}px`;
  updateGridCols($('sceneList'));
  updateGridCols($('historyList'));
}

// sign: +1 when dragging right widens the panel (the library), -1 when it
// narrows it (the right-hand panel).
function initSplitter(bar, pane, sign, apply, reset) {
  let startX = 0;
  let startW = 0;
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    startX = e.clientX;
    startW = pane.getBoundingClientRect().width;
    bar.classList.add('dragging');
    document.body.classList.add('resizing');
  });
  bar.addEventListener('pointermove', (e) => {
    if (!bar.hasPointerCapture(e.pointerId)) return;
    apply(startW + sign * (e.clientX - startX));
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
    apply(reset);
    persist();
  });
}

function initSplitters() {
  initSplitter($('mediaSplitter'), $('mediaPane'), 1, setMediaWidth, MEDIA_DEFAULT_W);
  initSplitter($('sceneSplitter'), $('scenePane'), -1, setSceneWidth, SCENE_DEFAULT_W);
  // Keep the centre usable if the window is made smaller.
  window.addEventListener('resize', () => {
    setSceneWidth(sceneWidth);
    setMediaWidth(mediaWidth);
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

// --- drop videos from Explorer: copy them into the loop folder ---------------

const isFileDrag = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
let importing = false;

function initMediaImport() {
  const pane = $('mediaPane');
  let depth = 0; // dragenter/dragleave fire for every child; count them
  pane.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    depth++;
    pane.classList.add('fileOver');
    $('mediaDropHint').textContent = state.mediaFolder
      ? `Copy into ${state.mediaFolder}`
      : 'Choose a loop folder first';
  });
  pane.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = state.mediaFolder ? 'copy' : 'none';
  });
  pane.addEventListener('dragleave', (e) => {
    if (!isFileDrag(e)) return;
    if (--depth <= 0) {
      depth = 0;
      pane.classList.remove('fileOver');
    }
  });
  pane.addEventListener('drop', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    depth = 0;
    pane.classList.remove('fileOver');
    // A plain array: a FileList can't cross the preload bridge intact.
    const files = [...e.dataTransfer.files];
    let paths = [];
    try {
      paths = window.api.pathsForFiles(files).filter(Boolean);
    } catch (err) {
      console.error('pathsForFiles failed:', err);
    }
    if (files.length && !paths.length) {
      toast('Couldn’t read where the dropped files are on disk, so nothing was copied. Try dragging them from a normal Explorer window.', 8000);
      return;
    }
    importFiles(paths);
  });
  window.api.on('media-import-progress', ({ done, total }) => {
    if (importing) toast(`Copying loops… ${done} of ${total}`, 60000);
  });
}

async function importFiles(paths) {
  if (!state.mediaFolder) {
    toast('Choose a loop folder first (Choose Folder…), then drop videos onto it.', 6000);
    return;
  }
  if (!paths.length) return;
  if (importing) {
    toast('Still copying the previous drop — try again in a moment.');
    return;
  }
  importing = true;
  toast(`Copying loops… 0 of ${paths.length}`, 60000);
  const r = await window.api.invoke('media-import', { folder: state.mediaFolder, paths }).catch((err) => ({ error: err.message, copied: [], skipped: [], failed: [] }));
  importing = false;
  if (r.error) {
    toast(r.error, 7000);
    return;
  }
  if (r.copied.length) {
    state.mediaFiles = await window.api.invoke('scan-media', state.mediaFolder).catch(() => state.mediaFiles);
    renderMedia();
    persist();
  }
  const bits = [];
  if (r.copied.length) bits.push(`Added ${r.copied.length} loop${r.copied.length === 1 ? '' : 's'}`);
  const dup = r.skipped.filter((x) => x.why === 'already there' || x.why === 'already in the folder').length;
  const other = r.skipped.length - dup;
  if (dup) bits.push(`${dup} already there`);
  if (other) bits.push(`${other} skipped (not video files)`);
  if (r.failed.length) bits.push(`${r.failed.length} failed (${r.failed.map((f) => `${f.name}: ${f.why}`).join('; ')})`);
  toast(bits.join(' · ') + '.', r.failed.length ? 10000 : 5000);
  return r;
}

// ---------- colours: solid colours and gradients for the layers ----------
// Each colour is { id, name, spec, url } (spec/url as in compositor.js). A
// colour goes on a layer like a loop: drag a swatch onto a layer, or
// double-click it. The layer, scenes and history carry the spec itself, so
// editing or deleting a swatch never changes what is already on air or saved
// — except that an edit also updates the Preview layers showing it.

const DEFAULT_COLOURS = [
  { name: 'Black', spec: { type: 'solid', stops: [{ pos: 0, color: '#000000', alpha: 1 }] } },
  { name: 'White', spec: { type: 'solid', stops: [{ pos: 0, color: '#ffffff', alpha: 1 }] } },
  { name: 'Deep blue', spec: { type: 'solid', stops: [{ pos: 0, color: '#0b2a6f', alpha: 1 }] } },
  { name: 'Warm gold', spec: { type: 'solid', stops: [{ pos: 0, color: '#d9a441', alpha: 1 }] } },
  { name: 'Blue to purple', spec: { type: 'linear', angle: 90, stops: [{ pos: 0, color: '#1e3cff', alpha: 1 }, { pos: 1, color: '#8a2be2', alpha: 1 }] } },
  { name: 'Sunset', spec: { type: 'linear', angle: 180, stops: [{ pos: 0, color: '#ff7a18', alpha: 1 }, { pos: 0.55, color: '#af002d', alpha: 1 }, { pos: 1, color: '#1a0a3c', alpha: 1 }] } },
  { name: 'Teal to navy', spec: { type: 'linear', angle: 135, stops: [{ pos: 0, color: '#13c2c2', alpha: 1 }, { pos: 1, color: '#0a1f44', alpha: 1 }] } },
  { name: 'Glow', spec: { type: 'radial', stops: [{ pos: 0, color: '#ffe9a8', alpha: 1 }, { pos: 1, color: '#3a1d00', alpha: 1 }] } },
  { name: 'Vignette', spec: { type: 'radial', stops: [{ pos: 0.4, color: '#000000', alpha: 0 }, { pos: 1, color: '#000000', alpha: 0.9 }] } },
  { name: 'Darken the top', spec: { type: 'linear', angle: 180, stops: [{ pos: 0, color: '#000000', alpha: 0.85 }, { pos: 0.6, color: '#000000', alpha: 0 }] } },
  { name: 'Colour drift', spec: { type: 'linear', angle: 90, anim: 'hue', period: 40, stops: [{ pos: 0, color: '#ff2d55', alpha: 1 }, { pos: 0.5, color: '#ff9500', alpha: 1 }, { pos: 1, color: '#5856d6', alpha: 1 }] } },
  { name: 'Slow sweep', spec: { type: 'linear', angle: 45, anim: 'rotate', period: 60, stops: [{ pos: 0, color: '#0a1f44', alpha: 1 }, { pos: 0.5, color: '#1e90ff', alpha: 1 }, { pos: 1, color: '#0a1f44', alpha: 1 }] } },
];

const ANIM_LABELS = {
  none: 'None (still)',
  rotate: 'Rotate the direction',
  flow: 'Flow (colours slide to and fro)',
  hue: 'Colour cycle (hues drift round the wheel)',
};
const DIRS = [
  [90, '→', 'Left to right'], [135, '↘', 'Top-left to bottom-right'], [180, '↓', 'Top to bottom'],
  [225, '↙', 'Top-right to bottom-left'], [270, '←', 'Right to left'], [315, '↖', 'Bottom-right to top-left'],
  [0, '↑', 'Bottom to top'], [45, '↗', 'Bottom-left to top-right'],
];

const colourClip = (c) => ({ url: c.url, name: c.name, colour: c.spec });
const colourById = (id) => state.colours.find((c) => c.id === id) || null;

function makeColour(name, spec, id) {
  const clean = normalizeColour(spec);
  if (!clean) return null;
  return { id: id || newId(), name: String(name || '').trim().slice(0, 40) || 'Colour', spec: clean, url: colourUrl(clean) };
}

// Dark checkerboard: shows through where a colour is transparent.
function drawChecker(ctx, w, h, size = 10) {
  ctx.fillStyle = '#262626';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#3a3a3a';
  for (let y = 0; y < h; y += size) {
    for (let x = (y / size) % 2 ? size : 0; x < w; x += size * 2) ctx.fillRect(x, y, size, size);
  }
}

// Paint a colour over a checkerboard onto ctx (the spec's own canvas is
// cleared first, so it can't be drawn straight onto the checkerboard).
const colourScratch = document.createElement('canvas');
function paintColour(ctx, w, h, spec, phase = 0) {
  if (colourScratch.width !== w || colourScratch.height !== h) {
    colourScratch.width = w;
    colourScratch.height = h;
  }
  renderColour(colourScratch.getContext('2d'), w, h, spec, phase);
  drawChecker(ctx, w, h);
  ctx.drawImage(colourScratch, 0, 0);
}

const colourThumbCache = new Map(); // url -> data URL

function colourThumb(spec, url) {
  const key = url || colourUrl(spec);
  let d = colourThumbCache.get(key);
  if (d) return d;
  const c = document.createElement('canvas');
  c.width = 160;
  c.height = 90;
  paintColour(c.getContext('2d'), 160, 90, spec);
  d = c.toDataURL('image/png');
  if (colourThumbCache.size > 300) colourThumbCache.clear();
  colourThumbCache.set(key, d);
  return d;
}

function renderColours() {
  const list = $('colourList');
  list.innerHTML = '';
  if (!state.colours.length) {
    list.innerHTML = '<div class="hint">No colours yet — click <b>＋ New</b> to make a solid colour or gradient.</div>';
    return;
  }
  for (const c of state.colours) {
    const el = document.createElement('div');
    el.className = 'swatch';
    el.draggable = true;
    el.dataset.id = c.id;
    el.title = `${c.name}\nDrag onto a layer · double-click to load into the selected layer · right-click to edit, duplicate or delete`;
    const im = document.createElement('div');
    im.className = 'swImg';
    const img = document.createElement('img');
    img.src = colourThumb(c.spec, c.url);
    img.draggable = false;
    img.alt = '';
    const edit = document.createElement('span');
    edit.className = 'swEdit';
    edit.title = 'Edit this colour';
    edit.textContent = '✎';
    im.append(img, edit);
    if (c.spec.anim !== 'none') {
      const a = document.createElement('span');
      a.className = 'swAnim';
      a.title = `Animated: ${ANIM_LABELS[c.spec.anim]}`;
      a.textContent = '⟳';
      im.appendChild(a);
    }
    const nm = document.createElement('div');
    nm.className = 'swName';
    nm.textContent = c.name;
    el.append(im, nm);
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-clip', JSON.stringify(colourClip(c)));
      e.dataTransfer.effectAllowed = 'copy';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    el.addEventListener('dblclick', () => assignClip(state.selectedLayer, colourClip(c)));
    edit.addEventListener('click', (e) => {
      e.stopPropagation();
      openColourEditor(c);
    });
    edit.addEventListener('dblclick', (e) => e.stopPropagation());
    el.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      const action = await popupMenu([
        { id: 'edit', label: `Edit “${shortName(c.name)}”…` },
        { id: 'dup', label: 'Duplicate' },
        { sep: true },
        { id: 'delete', label: `Delete “${shortName(c.name)}”` },
      ]);
      if (action === 'edit') openColourEditor(c);
      else if (action === 'dup') duplicateColour(c);
      else if (action === 'delete') deleteColour(c);
    });
    list.appendChild(el);
  }
}

function duplicateColour(c) {
  const copy = makeColour(`${c.name} (copy)`, c.spec);
  if (!copy) return;
  state.colours.splice(state.colours.indexOf(c) + 1, 0, copy);
  renderColours();
  persist();
  openColourEditor(copy);
}

// Only the swatch goes: layers, scenes and history carry the colour itself.
function deleteColour(c) {
  state.colours = state.colours.filter((x) => x !== c);
  renderColours();
  persist();
  toast(`Deleted the colour “${c.name}”. Layers and scenes that use it keep it.`);
}

// --- editor dialog ---------------------------------------------------------

let colourEditor = null; // { id, draft, raf, t0 }

function openColourEditor(c) {
  const draft = c
    ? { name: c.name, ...JSON.parse(JSON.stringify(c.spec)), period: c.spec.period || 20 }
    : { name: '', type: 'linear', angle: 90, anim: 'none', period: 20, stops: [{ pos: 0, color: '#1e3cff', alpha: 1 }, { pos: 1, color: '#8a2be2', alpha: 1 }] };
  colourEditor = { id: c ? c.id : null, draft, raf: 0, t0: performance.now() };
  $('colourDlgTitle').textContent = c ? `Edit “${c.name}”` : 'New colour';
  $('cError').textContent = '';
  $('cName').value = draft.name;
  fillColourEditor();
  const dlg = $('colourDlg');
  if (!dlg.open) dlg.showModal();
  $('cName').focus();
  $('cName').select();
  const tick = () => {
    if (!colourEditor) return;
    drawEditorPreview();
    colourEditor.raf = requestAnimationFrame(tick);
  };
  tick();
}

function closeColourEditor() {
  if (colourEditor) cancelAnimationFrame(colourEditor.raf);
  colourEditor = null;
  const dlg = $('colourDlg');
  if (dlg.open) dlg.close();
}

// Sync the whole form to the draft (type, direction, stops, animation).
function fillColourEditor() {
  const d = colourEditor.draft;
  $('cType').value = d.type;
  $('cDirRow').classList.toggle('hidden', d.type !== 'linear');
  $('cAngle').value = String(d.angle || 0);
  for (const b of $('cDirs').children) b.classList.toggle('on', Number(b.dataset.angle) === Number(d.angle));
  $('cStopsLbl').textContent = d.type === 'solid' ? 'Colour' : 'Colours';
  $('cAddStop').parentElement.classList.toggle('hidden', d.type === 'solid');
  const anims = COLOUR_ANIMS[d.type];
  if (!anims.includes(d.anim)) d.anim = 'none';
  $('cAnim').innerHTML = anims.map((a) => `<option value="${a}">${ANIM_LABELS[a]}</option>`).join('');
  $('cAnim').value = d.anim;
  $('cPeriod').value = String(d.period);
  $('cPeriod').classList.toggle('hidden', d.anim === 'none');
  $('cPeriodUnit').classList.toggle('hidden', d.anim === 'none');
  rebuildStopRows();
}

function rebuildStopRows() {
  const d = colourEditor.draft;
  const box = $('cStops');
  box.innerHTML = '';
  const stops = d.type === 'solid' ? d.stops.slice(0, 1) : d.stops;
  stops.forEach((s, i) => {
    const row = document.createElement('div');
    row.className = 'stop';
    const col = document.createElement('input');
    col.type = 'color';
    col.value = s.color;
    col.title = 'Pick the colour';
    col.addEventListener('input', () => { s.color = col.value; });
    const alpha = sliderField('Opacity', Math.round(s.alpha * 100), (v) => { s.alpha = v / 100; });
    row.append(col, alpha);
    if (d.type !== 'solid') {
      const pos = sliderField('At', Math.round(s.pos * 100), (v) => { s.pos = v / 100; });
      pos.title = 'Where along the gradient this colour sits (0% = start, 100% = end)';
      row.appendChild(pos);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = '✕';
    del.title = 'Remove this colour';
    del.disabled = stops.length <= 1 || d.type === 'solid';
    del.addEventListener('click', () => {
      d.stops.splice(i, 1);
      rebuildStopRows();
    });
    row.appendChild(del);
    box.appendChild(row);
  });
}

function sliderField(label, value, onInput) {
  const wrap = document.createElement('label');
  const text = document.createElement('span');
  text.textContent = label;
  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0';
  range.max = '100';
  range.value = String(value);
  const pct = document.createElement('span');
  pct.className = 'pct';
  pct.textContent = `${value}%`;
  range.addEventListener('input', () => {
    pct.textContent = `${range.value}%`;
    onInput(Number(range.value));
  });
  wrap.append(text, range, pct);
  return wrap;
}

function drawEditorPreview() {
  const spec = normalizeColour(colourEditor.draft);
  const cv = $('colourPreview');
  if (!spec) {
    drawChecker(cv.getContext('2d'), cv.width, cv.height);
    return;
  }
  const phase = spec.anim === 'none' ? 0 : ((performance.now() - colourEditor.t0) / 1000) / spec.period;
  paintColour(cv.getContext('2d'), cv.width, cv.height, spec, phase);
}

function saveColourEditor() {
  const d = colourEditor.draft;
  d.name = $('cName').value;
  const spec = normalizeColour(d);
  if (!spec) {
    $('cError').textContent = 'Add at least one colour.';
    return;
  }
  const existing = colourEditor.id ? colourById(colourEditor.id) : null;
  const name = d.name.trim().slice(0, 40) || (existing ? existing.name : `Colour ${state.colours.length + 1}`);
  if (existing) {
    const oldUrl = existing.url;
    existing.name = name;
    existing.spec = spec;
    existing.url = colourUrl(spec);
    // Preview layers showing this colour follow the edit (crossfading to it).
    state.layers.forEach((L, i) => {
      if (L.clip && L.clip.url === oldUrl) assignClip(i, colourClip(existing));
    });
  } else {
    state.colours.push(makeColour(name, spec));
  }
  renderColours();
  persist();
  closeColourEditor();
}

function initColours() {
  $('colourNewBtn').addEventListener('click', () => openColourEditor(null));
  const dirs = $('cDirs');
  for (const [angle, glyph, label] of DIRS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = glyph;
    b.title = label;
    b.dataset.angle = String(angle);
    b.addEventListener('click', () => {
      colourEditor.draft.angle = angle;
      $('cAngle').value = String(angle);
      for (const x of dirs.children) x.classList.toggle('on', x === b);
    });
    dirs.appendChild(b);
  }
  $('cAngle').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if (!Number.isFinite(v)) return;
    colourEditor.draft.angle = ((Math.round(v) % 360) + 360) % 360;
    for (const x of dirs.children) x.classList.toggle('on', Number(x.dataset.angle) === colourEditor.draft.angle);
  });
  $('cType').addEventListener('change', (e) => {
    const d = colourEditor.draft;
    d.type = e.target.value;
    // A gradient needs two colours; give it a second one to start from.
    if (d.type !== 'solid' && d.stops.length < 2) d.stops.push({ pos: 1, color: '#000000', alpha: 1 });
    fillColourEditor();
  });
  $('cAddStop').addEventListener('click', () => {
    const d = colourEditor.draft;
    if (d.stops.length >= 12) return;
    const last = d.stops[d.stops.length - 1];
    d.stops.push({ pos: 1, color: last ? last.color : '#ffffff', alpha: last ? last.alpha : 1 });
    rebuildStopRows();
  });
  $('cAnim').addEventListener('change', (e) => {
    colourEditor.draft.anim = e.target.value;
    colourEditor.t0 = performance.now();
    $('cPeriod').classList.toggle('hidden', colourEditor.draft.anim === 'none');
    $('cPeriodUnit').classList.toggle('hidden', colourEditor.draft.anim === 'none');
  });
  $('cPeriod').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v) && v > 0) colourEditor.draft.period = Math.min(600, Math.max(1, v));
  });
  $('colourForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveColourEditor();
  });
  $('cCancel').addEventListener('click', closeColourEditor);
  // Esc, or anything else that closes the dialog, ends the preview loop.
  $('colourDlg').addEventListener('close', closeColourEditor);
  // Keys typed in the editor must not reach the console shortcuts.
  $('colourDlg').addEventListener('keydown', (e) => e.stopPropagation());
}

// ---------- colourize (per-layer tint effect, like Resolume's Colorize) ----------
// The panel is a small non-modal dialog next to the layer row; every change
// goes straight to the Preview layer (no Save), like the layer's own sliders.

const FX_PRESETS = ['#000000', '#ff0000', '#00ff00', '#ffff00', '#808080', '#0000ff', '#ff00ff', '#00ffff', '#ffffff'];
let fxLayer = -1;   // layer the panel is editing; -1 = closed
let fxQuiet = false; // an edit from the panel itself is being applied

const layerColourize = (i) => state.layers[i].colourize || (state.layers[i].colourize = defaultColourize());

// Change the effect on a Preview layer. Sliders pass fade 0 (follow the
// hand); switches fade over 250 ms so nothing pops.
function setColourize(i, patch, fade = 250) {
  const cz = normalizeColourize({ ...layerColourize(i), ...patch });
  state.layers[i].colourize = cz;
  sendPreview({ type: 'setColourize', layer: i, colourize: cz, fade });
  fxQuiet = true;
  updateLayerUI(i);
  fxQuiet = false;
  previewEdited();
  return cz;
}

function toggleColourizePanel(i) {
  if ($('fxDlg').open && fxLayer === i) closeColourizePanel();
  else openColourizePanel(i);
}

function openColourizePanel(i) {
  const prev = fxLayer;
  fxLayer = i;
  fillColourizePanel();
  const dlg = $('fxDlg');
  if (!dlg.open) dlg.show();
  placeColourizePanel();
  if (prev >= 0 && prev !== i) layerEls[prev].querySelector('.lfx').classList.remove('open');
  layerEls[i].querySelector('.lfx').classList.add('open');
}

function closeColourizePanel() {
  const was = fxLayer;
  fxLayer = -1;
  const dlg = $('fxDlg');
  if (dlg.open) dlg.close();
  if (was >= 0) layerEls[was].querySelector('.lfx').classList.remove('open');
}

// Under the layer's row, right-aligned to it. When there's no room below it
// slides up only as far as it must (over the rows beneath and the Colours
// strip, never over the Preview monitor if that can be helped).
function placeColourizePanel() {
  if (fxLayer < 0) return;
  const dlg = $('fxDlg');
  const row = layerEls[fxLayer].getBoundingClientRect();
  const M = 8;
  const w = dlg.offsetWidth;
  const h = dlg.offsetHeight;
  let left = Math.min(row.right - w, window.innerWidth - w - M);
  if (left < M) left = M;
  let top = row.bottom + 6;
  if (top + h > window.innerHeight - M) top = window.innerHeight - h - M;
  if (top < M) top = M;
  dlg.style.left = `${Math.round(left)}px`;
  dlg.style.top = `${Math.round(top)}px`;
}

function fillColourizePanel() {
  if (fxLayer < 0) return;
  const cz = layerColourize(fxLayer);
  $('fxTitle').textContent = `Colourize · Layer ${NUM_LAYERS - fxLayer}`;
  $('fxOn').checked = cz.on;
  $('fxDlg').classList.toggle('off', !cz.on);
  $('fxBlend').value = String(cz.blend);
  $('fxOpacity').value = String(Math.round(cz.opacity * 100));
  $('fxOpacityPct').textContent = `${Math.round(cz.opacity * 100)}%`;
  $('fxMode').value = cz.mode;
  for (const el of document.querySelectorAll('#fxDlg .fxColourOnly')) el.classList.toggle('hidden', cz.mode !== 'colour');
  for (const el of document.querySelectorAll('#fxDlg .fxPaletteOnly')) el.classList.toggle('hidden', cz.mode !== 'palette');
  syncColourWidgets(cz.colour);
  rebuildPaletteRow(cz);
  $('fxWeighted').checked = cz.weighted;
  $('fxKeep').checked = cz.keepGreys;
  $('fxTol').value = String(Math.round(cz.greyTol * 100));
  $('fxTol').disabled = !cz.keepGreys;
  $('fxTolPct').textContent = `${Math.round(cz.greyTol * 100)}%`;
  $('fxInvert').checked = cz.invert;
  $('fxContrast').value = String(Math.round(cz.contrast * 100));
  $('fxContrastVal').textContent = cz.contrast.toFixed(2);
}

function syncColourWidgets(hex) {
  $('fxColour').value = hex;
  $('fxHex').value = hex;
  drawFxPicker(hex);
}

function rebuildPaletteRow(cz) {
  const box = $('fxPal');
  box.innerHTML = '';
  cz.palette.forEach((hex, idx) => {
    const item = document.createElement('span');
    item.className = 'fxPalItem';
    const inp = document.createElement('input');
    inp.type = 'color';
    inp.value = hex;
    inp.title = `Colour ${idx + 1} of the palette (dark to light)`;
    inp.addEventListener('input', () => {
      const palette = layerColourize(fxLayer).palette.slice();
      palette[idx] = inp.value;
      setColourize(fxLayer, { palette }, 0);
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = '✕';
    del.title = 'Remove this colour';
    del.disabled = cz.palette.length <= 2;
    del.addEventListener('click', () => {
      const palette = layerColourize(fxLayer).palette.slice();
      palette.splice(idx, 1);
      rebuildPaletteRow(setColourize(fxLayer, { palette }));
    });
    item.append(inp, del);
    box.appendChild(item);
  });
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'add';
  add.textContent = '＋';
  add.title = 'Add a colour at the light end';
  add.disabled = cz.palette.length >= COLOURIZE_PAL_MAX;
  add.addEventListener('click', () => {
    const palette = layerColourize(fxLayer).palette.slice();
    palette.push('#ffffff');
    rebuildPaletteRow(setColourize(fxLayer, { palette }));
  });
  box.appendChild(add);
}

// --- hue / shade picker (hue across; white at the top, black at the bottom) ---

const fxPickerBase = document.createElement('canvas');

function rgbToHsv([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = ((h * 60) + 360) % 360;
  }
  return [h, max > 0 ? d / max : 0, max];
}

function hsvToHex(h, s, v) {
  const f = (n) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  const to = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${to(f(5))}${to(f(3))}${to(f(1))}`;
}

function drawFxPicker(hex) {
  const cv = $('fxPicker');
  const w = cv.width;
  const h = cv.height;
  if (fxPickerBase.width !== w || fxPickerBase.height !== h) {
    fxPickerBase.width = w;
    fxPickerBase.height = h;
    const bx = fxPickerBase.getContext('2d');
    for (let x = 0; x < w; x++) {
      const g = bx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.5, `hsl(${(x / w) * 360}, 100%, 50%)`);
      g.addColorStop(1, '#000000');
      bx.fillStyle = g;
      bx.fillRect(x, 0, 1, h);
    }
  }
  const ctx = cv.getContext('2d');
  ctx.drawImage(fxPickerBase, 0, 0);
  const [hue, sat, val] = rgbToHsv(hexToRgb(hex));
  const px = (hue / 360) * w;
  const py = sat < 0.999 ? (sat * h) / 2 : h / 2 + ((1 - val) * h) / 2;
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#000';
  ctx.beginPath();
  ctx.arc(px, py, 6, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = '#fff';
  ctx.beginPath();
  ctx.arc(px, py, 4.5, 0, Math.PI * 2);
  ctx.stroke();
}

function fxPickAt(e) {
  const cv = $('fxPicker');
  const r = cv.getBoundingClientRect();
  const fx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const fy = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  const hue = fx * 360;
  const hex = fy <= 0.5 ? hsvToHex(hue, fy * 2, 1) : hsvToHex(hue, 1, 1 - (fy - 0.5) * 2);
  setColourize(fxLayer, { colour: hex }, 0);
  syncColourWidgets(hex);
}

function initColourize() {
  const dlg = $('fxDlg');
  $('fxBlend').innerHTML = MODES.map((m) => `<option value="${m.id}">${m.name}</option>`).join('');
  $('fxOn').addEventListener('change', (e) => {
    setColourize(fxLayer, { on: e.target.checked });
    dlg.classList.toggle('off', !e.target.checked);
  });
  $('fxReset').addEventListener('click', () => {
    setColourize(fxLayer, defaultColourize());
    fillColourizePanel();
  });
  $('fxClose').addEventListener('click', closeColourizePanel);
  $('fxBlend').addEventListener('change', (e) => setColourize(fxLayer, { blend: Number(e.target.value) }));
  $('fxOpacity').addEventListener('input', (e) => {
    $('fxOpacityPct').textContent = `${e.target.value}%`;
    setColourize(fxLayer, { opacity: Number(e.target.value) / 100 }, 0);
  });
  $('fxMode').addEventListener('change', (e) => {
    setColourize(fxLayer, { mode: e.target.value });
    fillColourizePanel();
  });
  $('fxColour').addEventListener('input', (e) => {
    setColourize(fxLayer, { colour: e.target.value }, 0);
    syncColourWidgets(e.target.value);
  });
  $('fxHex').addEventListener('change', (e) => {
    const v = e.target.value.trim().replace(/^#?/, '#').toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(v)) {
      setColourize(fxLayer, { colour: v });
      syncColourWidgets(v);
    } else {
      e.target.value = layerColourize(fxLayer).colour;
    }
  });
  // Eyedropper: pick from anywhere on screen (Chromium's EyeDropper API).
  const pick = $('fxPick');
  pick.classList.toggle('hidden', typeof window.EyeDropper !== 'function');
  pick.addEventListener('click', async () => {
    try {
      const r = await new window.EyeDropper().open();
      const hex = String(r.sRGBHex).toLowerCase();
      if (fxLayer >= 0 && /^#[0-9a-f]{6}$/.test(hex)) {
        setColourize(fxLayer, { colour: hex });
        syncColourWidgets(hex);
      }
    } catch { /* cancelled */ }
  });
  const presets = $('fxPresets');
  for (const hex of FX_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.style.background = hex;
    b.title = hex;
    b.addEventListener('click', () => {
      const cz = layerColourize(fxLayer);
      if (cz.mode === 'palette') {
        if (cz.palette.length >= COLOURIZE_PAL_MAX) return;
        rebuildPaletteRow(setColourize(fxLayer, { palette: [...cz.palette, hex] }));
      } else {
        setColourize(fxLayer, { colour: hex });
        syncColourWidgets(hex);
      }
    });
    presets.appendChild(b);
  }
  const picker = $('fxPicker');
  picker.addEventListener('pointerdown', (e) => {
    picker.setPointerCapture(e.pointerId);
    fxPickAt(e);
  });
  picker.addEventListener('pointermove', (e) => {
    if (e.buttons & 1) fxPickAt(e);
  });
  $('fxWeighted').addEventListener('change', (e) => setColourize(fxLayer, { weighted: e.target.checked }));
  $('fxKeep').addEventListener('change', (e) => {
    setColourize(fxLayer, { keepGreys: e.target.checked });
    $('fxTol').disabled = !e.target.checked;
  });
  $('fxTol').addEventListener('input', (e) => {
    $('fxTolPct').textContent = `${e.target.value}%`;
    setColourize(fxLayer, { greyTol: Number(e.target.value) / 100 }, 0);
  });
  $('fxInvert').addEventListener('change', (e) => setColourize(fxLayer, { invert: e.target.checked }));
  $('fxContrast').addEventListener('input', (e) => {
    $('fxContrastVal').textContent = (Number(e.target.value) / 100).toFixed(2);
    setColourize(fxLayer, { contrast: Number(e.target.value) / 100 }, 0);
  });
  // Keys typed in the panel stay in the panel; Esc closes it.
  dlg.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') closeColourizePanel();
  });
  // The close event is delivered later, as a task: if the panel was already
  // reopened for another layer by then, that stale event must not close it.
  dlg.addEventListener('close', () => { if (fxLayer >= 0 && !dlg.open) closeColourizePanel(); });
  // A click anywhere else closes it (the Colourize buttons handle themselves).
  document.addEventListener('pointerdown', (e) => {
    if (fxLayer < 0 || dlg.contains(e.target) || e.target.closest('.lfx')) return;
    closeColourizePanel();
  }, true);
  window.addEventListener('resize', placeColourizePanel);
  $('layerList').addEventListener('scroll', placeColourizePanel);
}

// ---------- scenes & history (right pane) ----------

// Pad/normalize a saved layer array (possibly from an older 4-layer version)
// to exactly NUM_LAYERS well-formed snapshot entries.
function normalizeSnapshot(arr) {
  return Array.from({ length: NUM_LAYERS }, (_, i) => {
    const sl = Array.isArray(arr) ? arr[i] : null;
    const clip = toClip(sl); // a colour url without a usable spec counts as empty
    return {
      url: clip ? clip.url : null,
      name: clip && sl.name ? sl.name : null,
      colour: clip ? clip.colour || null : null,
      mode: sl && typeof sl.mode === 'number' ? sl.mode : (i === 0 ? 0 : 1),
      opacity: sl && typeof sl.opacity === 'number' ? sl.opacity : (i === 0 ? 1 : 0.5),
      rate: sl && typeof sl.rate === 'number' ? sl.rate : 1,
      colourize: sl && sl.colourize && sl.colourize.on ? normalizeColourize(sl.colourize) : null,
    };
  });
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// What a look is, for telling two apart: the clips and how they're mixed
// (names don't matter, and tiny opacity differences from the slider don't).
const lookKey = (layers) =>
  JSON.stringify(normalizeSnapshot(layers).map((l) => (l.url ? [l.url, l.mode, Math.round(l.opacity * 100), l.rate, l.colourize || 0] : 0)));

const lookIsEmpty = (layers) => !normalizeSnapshot(layers).some((l) => l.url);

// Clip names top layer first, e.g. "Rings_HD + Aqua_Slopes_HD".
function lookLabel(layers) {
  const names = normalizeSnapshot(layers).map((l) => l.name || (l.url ? decodeURIComponent(l.url.split('/').pop()) : null)).filter(Boolean).reverse();
  return names.length ? names.join(' + ') : '— empty —';
}

function timeLabel(at) {
  const d = new Date(at);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? hm : `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`;
}

// --- thumbnails -----------------------------------------------------------
// Every scene and history entry carries a small still of its mix, stored as a
// JPEG file beside the settings (entry.thumb is its file URL). New ones are
// captured straight from the Preview, which is showing exactly that mix;
// anything without one (scenes saved before thumbnails existed) is rendered
// in the background by the tile player.

function dropThumb(entry) {
  if (!entry || !entry.id) return;
  window.api.send('thumb-delete', entry.id);
  entry.thumb = null;
}

function refreshLookThumb(entry) {
  for (const img of document.querySelectorAll(`.tile.look[data-id="${entry.id}"] img`)) {
    img.src = entry.thumb || BLANK_THUMB;
  }
}

async function storeLookThumb(entry, dataUrl) {
  const url = await window.api.invoke('thumb-save', { id: entry.id, dataUrl }).catch(() => null);
  if (!url) return false;
  entry.thumb = url;
  refreshLookThumb(entry);
  persist();
  return true;
}

// Capture from the Preview, which is showing the look (at save / Go Live
// time). Waits for any crossfade to finish first; if the Preview is edited
// into something else meanwhile, or no mixer is given, the look is rendered
// in the background instead.
async function captureLookThumb(entry, mixer) {
  if (mixer) {
    const key = lookKey(entry.layers);
    const t0 = performance.now();
    while (lookKey(snapshotLayers()) === key && !mixer.settled() && performance.now() - t0 < 15000) await wait(100);
    if (lookKey(snapshotLayers()) === key && mixer.settled()) {
      try {
        if (await storeLookThumb(entry, mixer.snapshot(320, 180))) return;
      } catch { /* fall through to the background render */ }
    }
  }
  queueLookThumb(entry);
}

const lookThumbQueue = [];
let lookThumbJob = null; // { entry, abort }

function queueLookThumb(entry) {
  if (!lookThumbQueue.includes(entry)) lookThumbQueue.push(entry);
  runLookThumbs();
}

// Render queued thumbnails one at a time with the shared tile player, only
// while it is idle and the loop thumbnails are done (so the decoders are
// never fought over). A tile click takes the player away mid-job: the job
// notices, re-queues its entry and runs again once the tile stops.
async function runLookThumbs() {
  if (lookThumbJob || thumbBusy || (tilePlaying && tilePlaying.kind === 'look')) return;
  const entry = lookThumbQueue.shift();
  if (!entry) return;
  if (entry.thumb || (!state.scenes.includes(entry) && !state.history.includes(entry))) {
    runLookThumbs();
    return;
  }
  const m = getTileMixer();
  if (!m) return;
  const job = { entry, abort: false };
  lookThumbJob = job;
  $('thumbStage').appendChild(m.canvas);
  m.wake();
  m.handleControl({ type: 'setMaster', value: 1 });
  m.handleControl({ type: 'applyScene', layers: normalizeSnapshot(entry.layers), fade: 0 });
  const t0 = performance.now();
  while (!job.abort && !m.ready() && performance.now() - t0 < 8000) await wait(100);
  if (!job.abort) await wait(600); // let the loops run past their (often black) first frame
  if (job.abort) {
    lookThumbQueue.unshift(entry);
    lookThumbJob = null;
    return; // whoever took the player over restarts the queue when done
  }
  let dataUrl = null;
  try {
    dataUrl = m.snapshot(320, 180);
  } catch { /* leave it without a thumbnail */ }
  m.release();
  m.sleep();
  m.canvas.remove();
  lookThumbJob = null;
  if (dataUrl) await storeLookThumb(entry, dataUrl);
  runLookThumbs();
}

// --- scenes -----------------------------------------------------------------

function saveScene(fromLayers, fromThumbId) {
  const input = $('sceneName');
  const name = input.value.trim() || `Scene ${state.scenes.length + 1}`;
  const scene = { id: newId(), name, layers: fromLayers ? normalizeSnapshot(fromLayers) : snapshotLayers(), thumb: null };
  state.scenes.push(scene);
  input.value = '';
  if (!fromLayers) {
    state.activeScene = state.scenes.length - 1;
    // Saving exactly what's on air means this scene is the live one.
    if (!previewDiffersFromProgram()) state.liveScene = state.activeScene;
  }
  renderScenes();
  persist();
  if (fromThumbId) {
    window.api.invoke('thumb-copy', { from: fromThumbId, to: scene.id }).then((url) => {
      if (url) {
        scene.thumb = url;
        refreshLookThumb(scene);
        persist();
      } else {
        queueLookThumb(scene);
      }
    }).catch(() => queueLookThumb(scene));
  } else {
    captureLookThumb(scene, fromLayers ? null : previewMixer);
  }
}

// Put a look into the Preview (Go Live puts it on air).
function loadLookIntoPreview(layers, sceneIdx = -1) {
  const snap = normalizeSnapshot(layers);
  state.layers = snap.map((sl) => ({
    clip: toClip(sl),
    mode: sl.mode,
    opacity: sl.opacity,
    rate: sl.rate,
    colourize: sl.colourize || defaultColourize(),
  }));
  state.activeScene = sceneIdx;
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  sendPreview({ type: 'applyScene', layers: snap, fade: msFade() });
  updateSceneHighlights();
  updateLiveState();
  persist();
}

function recallScene(idx) {
  const scene = state.scenes[idx];
  if (!scene) return;
  loadLookIntoPreview(scene.layers, idx);
}

function deleteScene(idx) {
  const [scene] = state.scenes.splice(idx, 1);
  dropThumb(scene);
  const shift = (v) => (v === idx ? -1 : v > idx ? v - 1 : v);
  state.activeScene = shift(state.activeScene);
  state.liveScene = shift(state.liveScene);
  renderScenes();
  persist();
}

// Move a scene to a new position (`to` = index in the list before the move,
// so dropping just after a scene means "after it"). Number keys follow the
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

// --- history ------------------------------------------------------------------

const HISTORY_MAX = 30;

// Called after every Go Live / Cut. Keeps the last HISTORY_MAX distinct looks,
// newest first; a look that goes live again just moves back to the top.
function recordHistory() {
  const layers = snapshotLayers(state.program);
  if (lookIsEmpty(layers)) return;
  const key = lookKey(layers);
  const i = state.history.findIndex((h) => h.key === key);
  let entry;
  if (i >= 0) {
    [entry] = state.history.splice(i, 1);
    entry.at = Date.now();
    entry.layers = layers; // pick up renamed clips
  } else {
    entry = { id: newId(), at: Date.now(), key, layers, thumb: null };
  }
  state.history.unshift(entry);
  for (const old of state.history.splice(HISTORY_MAX)) dropThumb(old);
  renderHistory();
  persist();
  if (!entry.thumb) captureLookThumb(entry, previewMixer);
}

function deleteHistory(idx) {
  const [entry] = state.history.splice(idx, 1);
  dropThumb(entry);
  renderHistory();
  persist();
}

// --- tiles ----------------------------------------------------------------------

const sceneEls = [];
const SCENE_DRAG = 'application/x-scene';
// Only drags that carry our scene type reorder (never a loop from the library).
const isSceneDrag = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes(SCENE_DRAG);

function clearDropMarks(list) {
  for (const el of list.querySelectorAll('.tile')) el.classList.remove('dropBefore', 'dropAfter', 'dragging');
  list.classList.remove('dropEnd');
}
const clearSceneDropMarks = () => clearDropMarks($('sceneList'));

// In a one-column grid "before/after" is above/below the tile; with several
// columns it is left/right of it.
function dropIsAfter(list, el, e) {
  const r = el.getBoundingClientRect();
  return list.classList.contains('cols1') ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2;
}

function updateGridCols(list) {
  const n = getComputedStyle(list).gridTemplateColumns.split(' ').length;
  list.classList.toggle('cols1', n <= 1);
}

// Rename a scene in place: its caption turns into a text box. Enter or
// clicking away saves, Esc cancels; an empty name keeps the old one.
function renameScene(idx) {
  const scene = state.scenes[idx];
  const el = sceneEls[idx];
  if (!scene || !el) return;
  inlineRename(el, el.querySelector('.sname'), scene.name, (name) => {
    scene.name = name;
    persist();
  });
}

// Shared inline-rename box (scene captions and loop captions). onSave gets
// the trimmed new name; the caption is refreshed with current() afterwards.
function inlineRename(tile, captionEl, current, onSave) {
  if (tile.querySelector('.srename')) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'srename';
  input.maxLength = 80;
  input.value = current;
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    input.replaceWith(captionEl);
    tile.draggable = true;
    if (save && name && name !== current) onSave(name);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
  // Typing and clicking in the box must not play, load or drag the tile.
  for (const ev of ['click', 'dblclick', 'mousedown', 'contextmenu']) input.addEventListener(ev, (e) => e.stopPropagation());
  tile.draggable = false;
  captionEl.replaceWith(input);
  input.focus();
  input.select();
}

// A look tile: thumbnail (or the live tile player), badges, and a footer.
function buildLookTile(entry, { caption, foot }) {
  const el = document.createElement('div');
  el.className = 'tile look';
  el.dataset.id = entry.id;
  const media = document.createElement('div');
  media.className = 'clipMedia';
  const img = document.createElement('img');
  img.src = entry.thumb || BLANK_THUMB;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  // A just-written file can be briefly locked (antivirus scan): try once more.
  img.addEventListener('error', () => {
    if (img.dataset.retried || !entry.thumb) return;
    img.dataset.retried = '1';
    setTimeout(() => { img.src = entry.thumb; }, 800);
  });
  const badge = document.createElement('span');
  badge.className = 'playBadge';
  media.append(img, badge);
  const footEl = document.createElement('div');
  footEl.className = 'tileFoot';
  const name = document.createElement('span');
  name.className = 'sname';
  name.textContent = caption;
  footEl.append(name, ...foot);
  el.append(media, footEl);
  attachTileClicks(el, () => ({ kind: 'look', layers: entry.layers }));
  return el;
}

function renderScenes() {
  const list = $('sceneList');
  stopTileIn(list);
  list.innerHTML = '';
  sceneEls.length = 0;
  state.scenes.forEach((scene, idx) => {
    const ren = document.createElement('span');
    ren.className = 'sren';
    ren.title = 'Rename scene';
    ren.textContent = '✎';
    const del = document.createElement('span');
    del.className = 'sdel';
    del.title = 'Delete scene';
    del.textContent = '✕';
    const el = buildLookTile(scene, { caption: scene.name, foot: [ren, del] });
    el.title = `${scene.name}\n${lookLabel(scene.layers)}\nClick: play here · Double-click (or key ${idx < 9 ? idx + 1 : '—'}): load into Preview · Drag: reorder`;
    if (idx < 9) {
      const key = document.createElement('span');
      key.className = 'skey';
      key.textContent = String(idx + 1);
      el.querySelector('.clipMedia').appendChild(key);
    }
    const live = document.createElement('span');
    live.className = 'slive';
    live.textContent = 'LIVE';
    el.querySelector('.clipMedia').appendChild(live);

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
      clearSceneDropMarks();
      el.classList.add(dropIsAfter(list, el, e) ? 'dropAfter' : 'dropBefore');
    });
    el.addEventListener('drop', (e) => {
      if (!isSceneDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const after = dropIsAfter(list, el, e);
      const from = Number(e.dataTransfer.getData(SCENE_DRAG));
      clearSceneDropMarks();
      if (Number.isInteger(from)) moveScene(from, after ? idx + 1 : idx);
    });
    el.addEventListener('tileopen', () => recallScene(idx));
    ren.addEventListener('click', (e) => {
      e.stopPropagation();
      renameScene(idx);
    });
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      // The list is rebuilt after a delete, so a double-click's second click
      // would land on the next scene's ✕.
      if (e.detail > 1) return;
      deleteScene(idx);
    });
    for (const b of [ren, del]) b.addEventListener('dblclick', (e) => e.stopPropagation());
    list.appendChild(el);
    sceneEls.push(el);
  });
  updateGridCols(list);
  updateSceneHighlights();
}

function renderHistory() {
  const list = $('historyList');
  stopTileIn(list);
  list.innerHTML = '';
  if (!state.history.length) {
    list.innerHTML = '<div class="hint small">Nothing has gone live yet.</div>';
    return;
  }
  state.history.forEach((entry, idx) => {
    const star = document.createElement('span');
    star.className = 'sstar';
    star.title = 'Save as a scene';
    star.textContent = '＋';
    const del = document.createElement('span');
    del.className = 'sdel';
    del.title = 'Remove from history';
    del.textContent = '✕';
    const el = buildLookTile(entry, { caption: `${timeLabel(entry.at)} · ${lookLabel(entry.layers)}`, foot: [star, del] });
    el.title = `${lookLabel(entry.layers)}\nWent live ${new Date(entry.at).toLocaleString()}\nClick: play here · Double-click: load into Preview`;
    el.addEventListener('tileopen', () => loadLookIntoPreview(entry.layers));
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.detail > 1) return;
      saveScene(entry.layers, entry.thumb ? entry.id : null);
      toast(`Saved as “${state.scenes[state.scenes.length - 1].name}” in Scenes.`);
    });
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.detail > 1) return;
      deleteHistory(idx);
    });
    for (const b of [star, del]) b.addEventListener('dblclick', (e) => e.stopPropagation());
    list.appendChild(el);
  });
  updateGridCols(list);
}

// Highlights change on every click; toggling classes (instead of rebuilding
// the list) keeps the element under the mouse stable for double-clicks.
function updateSceneHighlights() {
  sceneEls.forEach((el, idx) => {
    el.classList.toggle('active', idx === state.activeScene);
    el.classList.toggle('live', idx === state.liveScene);
  });
}

function showTab(name) {
  state.sceneTab = name === 'history' ? 'history' : 'scenes';
  for (const b of document.querySelectorAll('#scenePane .tab')) b.classList.toggle('active', b.dataset.tab === state.sceneTab);
  $('scenesTab').classList.toggle('hidden', state.sceneTab !== 'scenes');
  $('historyTab').classList.toggle('hidden', state.sceneTab !== 'history');
  // A tile playing in the tab that just got hidden would keep decoding unseen.
  stopTileIn(state.sceneTab === 'scenes' ? $('historyList') : $('sceneList'));
  updateGridCols(state.sceneTab === 'scenes' ? $('sceneList') : $('historyList'));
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
  if ($('colourDlg').open) return; // the colour editor has the keyboard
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
  initMediaImport();
  initSchedule();
  initColours();
  initColourize();
  initSplitters();
  for (const b of document.querySelectorAll('#scenePane .tab')) {
    b.addEventListener('click', () => {
      showTab(b.dataset.tab);
      persist();
    });
  }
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
  $('sceneSaveBtn').addEventListener('click', () => saveScene());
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
    e.stopPropagation();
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
  if (Array.isArray(saved.scenes)) {
    state.scenes = saved.scenes
      .filter((sc) => sc && typeof sc === 'object')
      .map((sc) => ({
        id: typeof sc.id === 'string' && /^[a-z0-9]{6,40}$/.test(sc.id) ? sc.id : newId(),
        name: typeof sc.name === 'string' ? sc.name : 'Scene',
        layers: normalizeSnapshot(sc.layers),
        thumb: typeof sc.thumb === 'string' ? sc.thumb : null,
      }));
  }
  if (Array.isArray(saved.history)) {
    state.history = saved.history
      .filter((h) => h && typeof h === 'object' && Array.isArray(h.layers))
      .map((h) => {
        const layers = normalizeSnapshot(h.layers);
        return {
          id: typeof h.id === 'string' && /^[a-z0-9]{6,40}$/.test(h.id) ? h.id : newId(),
          at: typeof h.at === 'number' ? h.at : Date.now(),
          key: lookKey(layers),
          layers,
          thumb: typeof h.thumb === 'string' ? h.thumb : null,
        };
      })
      .slice(0, HISTORY_MAX);
  }
  if (saved.sceneTab === 'history') state.sceneTab = 'history';
  if (Array.isArray(saved.schedule)) {
    state.schedule = [...new Set(saved.schedule.filter((u) => typeof u === 'string' && u.startsWith('file:')))];
  }
  state.scheduleOn = saved.scheduleOn === true;
  if (Array.isArray(saved.colours)) {
    state.colours = saved.colours
      .map((c) => (c && typeof c === 'object' ? makeColour(c.name, c.spec, typeof c.id === 'string' && /^[a-z0-9]{6,40}$/.test(c.id) ? c.id : null) : null))
      .filter(Boolean);
  } else {
    // First run with colours: start with a useful set (all of them editable).
    state.colours = DEFAULT_COLOURS.map((c) => makeColour(c.name, c.spec)).filter(Boolean);
  }
  renderColours();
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
  renderHistory();
  showTab(state.sceneTab);
  // Thumbnails nobody refers to any more (deleted scenes, dropped history).
  window.api.send('thumbs-prune', [...state.scenes, ...state.history].map((e) => e.id));
  for (const e of [...state.scenes, ...state.history]) if (!e.thumb) queueLookThumb(e);
  for (let i = 0; i < NUM_LAYERS; i++) updateLayerUI(i);
  updateLiveState();
  await refreshDisplays(typeof saved.displayId === 'number' ? saved.displayId : null);

  if (typeof saved.sceneWidth === 'number') setSceneWidth(saved.sceneWidth);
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
