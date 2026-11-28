// Projection Loop Mixer — shared WebGL2 compositor engine.
// Used everywhere a mix is shown: the output window, the OBS feed page, and the
// operator's Preview and Program monitors. Each of NUM_LAYERS layers has an A/B
// pair of video decks so a layer can crossfade from its current clip to the next.

'use strict';

const NUM_LAYERS = 6;
const HAS_RVFC = typeof HTMLVideoElement !== 'undefined' &&
  'requestVideoFrameCallback' in HTMLVideoElement.prototype;

// ---------- colour sources (solid colours and gradients) ----------
// A colour source takes a layer slot exactly like a clip. Its spec:
//   { type: 'solid' | 'linear' | 'radial',
//     angle: 0-359  (linear only, CSS sense: 90 = left→right, 180 = top→bottom),
//     stops: [{ pos: 0..1, color: '#rrggbb', alpha: 0..1 }, ...],
//     anim: 'none' | 'rotate' | 'flow' | 'hue',
//     period: seconds per cycle at 1× (the layer's speed multiplies it) }
// Its "url" is colour:<hash of the spec>: the same colours always give the
// same url, and an edit gives a new one, which crossfades like a clip change.
// A snapshot entry carries the spec itself (as `colour`), so scenes and
// history stay complete even if the colour is later edited or deleted.

const COLOUR_TYPES = ['solid', 'linear', 'radial'];
const COLOUR_ANIMS = { solid: ['none', 'hue'], linear: ['none', 'rotate', 'flow', 'hue'], radial: ['none', 'flow', 'hue'] };
const COLOUR_W = 640;
const COLOUR_H = 360;
const COLOUR_PREFIX = 'colour:';

const isColourUrl = (url) => typeof url === 'string' && url.startsWith(COLOUR_PREFIX);

const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const round3 = (v) => Math.round(v * 1000) / 1000;

// A clean copy of a colour spec, or null if it isn't one.
// eslint-disable-next-line no-unused-vars
function normalizeColour(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const type = COLOUR_TYPES.includes(spec.type) ? spec.type : null;
  if (!type) return null;
  let stops = (Array.isArray(spec.stops) ? spec.stops : [])
    .filter((s) => s && typeof s === 'object' && /^#[0-9a-f]{6}$/i.test(String(s.color)))
    .map((s) => ({
      pos: round3(clamp01(Number(s.pos))),
      color: String(s.color).toLowerCase(),
      alpha: typeof s.alpha === 'number' ? round3(clamp01(s.alpha)) : 1,
    }))
    .slice(0, 12);
  if (!stops.length) return null;
  if (type === 'solid') {
    stops = [{ ...stops[0], pos: 0 }];
  } else {
    stops.sort((a, b) => a.pos - b.pos);
  }
  const anim = COLOUR_ANIMS[type].includes(spec.anim) ? spec.anim : 'none';
  const angle = type === 'linear' ? (((Math.round(Number(spec.angle)) || 0) % 360) + 360) % 360 : 0;
  const p = Number(spec.period);
  const period = anim === 'none' ? 0 : Math.min(600, Math.max(1, Number.isFinite(p) && p > 0 ? Math.round(p * 10) / 10 : 20));
  return { type, angle, stops, anim, period };
}

// colour:<hash> for a (normalized) spec. FNV-1a over its JSON.
// eslint-disable-next-line no-unused-vars
function colourUrl(spec) {
  const s = JSON.stringify(spec);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${COLOUR_PREFIX}${h.toString(36)}${s.length.toString(36)}`;
}

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

// Rotate a colour's hue by `turns` (0..1 = a full trip round the wheel).
function hueShift(rgb, turns) {
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return rgb; // grey has no hue
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h / 6 + turns) % 1;
  if (h < 0) h += 1;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((v) => Math.round(v * 255));
}

// Colour of the stop list at position t (0..1), as [r, g, b, a].
function stopsAt(stops, t) {
  if (t <= stops[0].pos) return [...stops[0].rgb, stops[0].alpha];
  const last = stops[stops.length - 1];
  if (t >= last.pos) return [...last.rgb, last.alpha];
  for (let i = 1; i < stops.length; i++) {
    const b = stops[i];
    if (t <= b.pos) {
      const a = stops[i - 1];
      const k = b.pos === a.pos ? 1 : (t - a.pos) / (b.pos - a.pos);
      return [0, 1, 2].map((j) => a.rgb[j] + (b.rgb[j] - a.rgb[j]) * k).concat(a.alpha + (b.alpha - a.alpha) * k);
    }
  }
  return [...last.rgb, last.alpha];
}

// The stops to draw for an animation phase (in cycles). "hue" turns every
// colour round the wheel; "flow" slides the stops along the gradient, there
// and back (the pattern is mirrored so it never jumps, whatever the stops).
function animatedStops(spec, phase) {
  let stops = spec.stops.map((s) => ({ pos: s.pos, alpha: s.alpha, rgb: hexToRgb(s.color) }));
  const frac = phase - Math.floor(phase);
  if (spec.anim === 'hue') {
    stops = stops.map((s) => ({ ...s, rgb: hueShift(s.rgb, frac) }));
  } else if (spec.anim === 'flow') {
    // Pattern of period 2: f on [0,1], mirrored on [1,2]. Show the window
    // [ph, ph+1] of it.
    const ph = frac * 2;
    const at = (u) => {
      u %= 2;
      return stopsAt(stops, u <= 1 ? u : 2 - u);
    };
    const out = [];
    for (const s of stops) {
      for (const q of [s.pos, 2 - s.pos, s.pos + 2]) {
        if (q > ph && q < ph + 1) out.push({ pos: q - ph, rgb: s.rgb, alpha: s.alpha });
      }
    }
    const e0 = at(ph);
    const e1 = at(ph + 1);
    out.push({ pos: 0, rgb: e0.slice(0, 3), alpha: e0[3] }, { pos: 1, rgb: e1.slice(0, 3), alpha: e1[3] });
    out.sort((a, b) => a.pos - b.pos);
    stops = out;
  }
  return stops;
}

const rgba = (s) => `rgba(${Math.round(s.rgb[0])},${Math.round(s.rgb[1])},${Math.round(s.rgb[2])},${s.alpha})`;

// Paint a colour spec onto a 2D canvas context, w×h. Transparent stops leave
// the canvas see-through there (the compositor honours that alpha).
// eslint-disable-next-line no-unused-vars
function renderColour(ctx, w, h, spec, phase = 0) {
  ctx.clearRect(0, 0, w, h);
  const stops = animatedStops(spec, phase);
  let fill;
  if (spec.type === 'solid') {
    fill = rgba(stops[0]);
  } else {
    if (spec.type === 'linear') {
      let angle = spec.angle;
      if (spec.anim === 'rotate') angle += (phase - Math.floor(phase)) * 360;
      // CSS linear-gradient geometry: the line passes through the centre and
      // is long enough for the corners to be at the ends.
      const a = (angle * Math.PI) / 180;
      const dx = Math.sin(a);
      const dy = -Math.cos(a);
      const len = Math.abs(w * dx) + Math.abs(h * dy);
      const cx = w / 2;
      const cy = h / 2;
      fill = ctx.createLinearGradient(cx - (dx * len) / 2, cy - (dy * len) / 2, cx + (dx * len) / 2, cy + (dy * len) / 2);
    } else {
      const cx = w / 2;
      const cy = h / 2;
      fill = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(cx, cy));
    }
    for (const s of stops) fill.addColorStop(Math.min(1, Math.max(0, s.pos)), rgba(s));
  }
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, w, h);
}

// ---------- colourize (a per-layer effect, as in Resolume Arena) ----------
// Tints the layer's picture with one colour, or maps its brightness through
// a palette of colours, and blends that back over the picture with a blend
// mode and an opacity of its own. Spec:
//   { on, blend: 0-7 (the layer blend mode ids), opacity: 0..1,
//     mode: 'colour' | 'palette', colour: '#rrggbb', palette: ['#rrggbb', ...] (2-8),
//     weighted: brightness by perceived luminance rather than the plain average,
//     keepGreys: pixels with less colour than greyTol (0..1) keep their own,
//     invert: dark becomes the colour and light goes black,
//     contrast: -1..1 applied to the brightness before colouring }
// The effect belongs to the layer (it stays when the clip changes) and rides
// in every layer snapshot as `colourize` (null when off), so scenes, history
// and the outputs all carry it.

const COLOURIZE_MODES = ['colour', 'palette'];
const COLOURIZE_PAL_MAX = 8;
const HEX_RE = /^#[0-9a-f]{6}$/i;

// eslint-disable-next-line no-unused-vars
function defaultColourize() {
  return {
    on: false, blend: 0, opacity: 1, mode: 'colour', colour: '#ff7a1a',
    palette: ['#000000', '#ff7a1a', '#ffffff'],
    weighted: true, keepGreys: false, greyTol: 0.1, invert: false, contrast: 0,
  };
}

// A clean copy of a colourize spec; anything unusable becomes the default
// (effect off), so old saves and damaged settings just mean "no effect".
// eslint-disable-next-line no-unused-vars
function normalizeColourize(x) {
  const d = defaultColourize();
  if (!x || typeof x !== 'object') return d;
  const num = (v, lo, hi, def) => (typeof v === 'number' && Number.isFinite(v) ? round3(Math.min(hi, Math.max(lo, v))) : def);
  const hex = (v, def) => (HEX_RE.test(String(v)) ? String(v).toLowerCase() : def);
  let palette = (Array.isArray(x.palette) ? x.palette : [])
    .filter((c) => HEX_RE.test(String(c)))
    .map((c) => String(c).toLowerCase())
    .slice(0, COLOURIZE_PAL_MAX);
  if (palette.length < 2) palette = d.palette;
  return {
    on: x.on === true,
    blend: Number.isInteger(x.blend) && x.blend >= 0 && x.blend <= 7 ? x.blend : 0,
    opacity: num(x.opacity, 0, 1, 1),
    mode: COLOURIZE_MODES.includes(x.mode) ? x.mode : 'colour',
    colour: hex(x.colour, d.colour),
    palette,
    weighted: x.weighted !== false,
    keepGreys: x.keepGreys === true,
    greyTol: num(x.greyTol, 0, 1, d.greyTol),
    invert: x.invert === true,
    contrast: num(x.contrast, -1, 1, 0),
  };
}

// eslint-disable-next-line no-unused-vars
function createMixer(canvas, { onClipError } = {}) {
  const gl = canvas.getContext('webgl2', {
    antialias: false,
    alpha: false,
    powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('WebGL2 unavailable');

  // ---------- shaders ----------

  const VS = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  // One unrolled block per layer: sample both decks (cover-cropped), mix by
  // deckMix, then blend onto the accumulator. Blend mode changes are themselves
  // crossfaded (modeOld -> modeNew by modeMix) so switching modes never pops.
  function buildFragmentSource() {
    let uniforms = '';
    let body = '';
    for (let i = 0; i < NUM_LAYERS; i++) {
      uniforms += `
uniform sampler2D uTexA${i};
uniform sampler2D uTexB${i};
uniform vec2 uScaleA${i}; uniform vec2 uOffA${i};
uniform vec2 uScaleB${i}; uniform vec2 uOffB${i};
uniform float uDeckMix${i};
uniform float uOpacity${i};
uniform float uHasA${i};
uniform float uHasB${i};
uniform int uModeOld${i}; uniform int uModeNew${i}; uniform float uModeMix${i};
uniform float uColAmt${i}; uniform int uColBlend${i}; uniform int uColMode${i};
uniform vec3 uColRGB${i}; uniform vec3 uColPal${i}[8]; uniform int uColN${i};
uniform float uColW${i}; uniform float uColKeep${i}; uniform float uColTol${i};
uniform float uColInv${i}; uniform float uColCon${i};
`;
      body += `
  {
    vec4 ta = texture(uTexA${i}, vUv * uScaleA${i} + uOffA${i});
    vec4 tb = texture(uTexB${i}, vUv * uScaleB${i} + uOffB${i});
    // Alpha-weighted deck mix: video frames are opaque, colour sources may
    // have see-through parts (transparent gradient stops).
    float wa = ta.a * uHasA${i} * (1.0 - uDeckMix${i});
    float wb = tb.a * uHasB${i} * uDeckMix${i};
    float al = wa + wb;
    vec3 c = al > 0.0 ? (ta.rgb * wa + tb.rgb * wb) / al : vec3(0.0);
    float op = uOpacity${i} * al;
    // Colourize: brightness (plain or luminance-weighted, inverted, contrast)
    // drives one colour or a palette; greys can be left alone; the result is
    // blended back over the picture by the effect's own mode and opacity.
    if (uColAmt${i} > 0.0) {
      float g = dot(c, mix(vec3(1.0 / 3.0), vec3(0.299, 0.587, 0.114), uColW${i}));
      g = mix(g, 1.0 - g, uColInv${i});
      g = clamp((g - 0.5) * pow(4.0, uColCon${i}) + 0.5, 0.0, 1.0);
      vec3 t;
      if (uColMode${i} == 1) {
        float p = g * float(uColN${i} - 1);
        int k = int(floor(p));
        t = mix(uColPal${i}[clamp(k, 0, 7)], uColPal${i}[clamp(k + 1, 0, uColN${i} - 1)], p - float(k));
      } else {
        t = uColRGB${i} * g;
      }
      float mx = max(c.r, max(c.g, c.b));
      float sat = mx > 0.0 ? (mx - min(c.r, min(c.g, c.b))) / mx : 0.0;
      float keep = uColKeep${i} * (1.0 - smoothstep(uColTol${i}, uColTol${i} + 0.08, sat));
      c = mix(c, blendM(uColBlend${i}, c, t), uColAmt${i} * (1.0 - keep));
    }
    vec3 bo = blendM(uModeOld${i}, acc, c);
    vec3 bn = blendM(uModeNew${i}, acc, c);
    acc = mix(acc, mix(bo, bn, uModeMix${i}), clamp(op, 0.0, 1.0));
  }
`;
    }
    return `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 outColor;
uniform float uMaster;
${uniforms}
vec3 blendM(int m, vec3 a, vec3 b) {
  if (m == 1) return min(a + b, vec3(1.0));                                  // Add
  if (m == 2) return 1.0 - (1.0 - a) * (1.0 - b);                            // Screen
  if (m == 3) return a * b;                                                  // Multiply
  if (m == 4) return mix(2.0 * a * b,                                        // Overlay
                         1.0 - 2.0 * (1.0 - a) * (1.0 - b),
                         step(vec3(0.5), a));
  if (m == 5) {                                                              // Soft Light (W3C)
    vec3 d = mix(sqrt(a), ((16.0 * a - 12.0) * a + 4.0) * a, step(a, vec3(0.25)));
    return mix(a + (2.0 * b - 1.0) * (d - a),
               a - (1.0 - 2.0 * b) * a * (1.0 - a),
               step(b, vec3(0.5)));
  }
  if (m == 6) return max(a, b);                                              // Lighten
  if (m == 7) return abs(a - b);                                             // Difference
  return b;                                                                  // Normal
}
void main() {
  vec3 acc = vec3(0.0);
${body}
  outColor = vec4(acc * uMaster, 1.0);
}`;
  }

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('Shader compile failed: ' + gl.getShaderInfoLog(s));
    }
    return s;
  }

  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, buildFragmentSource()));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('Program link failed: ' + gl.getProgramInfoLog(prog));
  }
  gl.useProgram(prog);

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

  const U = (name) => gl.getUniformLocation(prog, name);
  const uMaster = U('uMaster');
  const LU = [];
  for (let i = 0; i < NUM_LAYERS; i++) {
    LU.push({
      texA: U(`uTexA${i}`), texB: U(`uTexB${i}`),
      scaleA: U(`uScaleA${i}`), offA: U(`uOffA${i}`),
      scaleB: U(`uScaleB${i}`), offB: U(`uOffB${i}`),
      deckMix: U(`uDeckMix${i}`), opacity: U(`uOpacity${i}`),
      hasA: U(`uHasA${i}`), hasB: U(`uHasB${i}`),
      modeOld: U(`uModeOld${i}`), modeNew: U(`uModeNew${i}`), modeMix: U(`uModeMix${i}`),
      colAmt: U(`uColAmt${i}`), colBlend: U(`uColBlend${i}`), colMode: U(`uColMode${i}`),
      colRGB: U(`uColRGB${i}`), colPal: U(`uColPal${i}`), colN: U(`uColN${i}`),
      colW: U(`uColW${i}`), colKeep: U(`uColKeep${i}`), colTol: U(`uColTol${i}`),
      colInv: U(`uColInv${i}`), colCon: U(`uColCon${i}`),
    });
    gl.uniform1i(LU[i].texA, i * 2);
    gl.uniform1i(LU[i].texB, i * 2 + 1);
  }

  // ---------- decks & layers ----------

  function makeDeck() {
    const video = document.createElement('video');
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]));
    const deck = {
      video, tex, url: null, has: 0, w: 0, h: 0, lastTime: -1,
      frame: 0, uploadedFrame: -1,
      wantPlay: false, // false only while we've deliberately parked this deck
      loadToken: 0, loading: false, settlePending: null,
      colour: null, // { spec, canvas, ctx, phase, last } while this deck shows a colour source
    };
    if (HAS_RVFC) {
      // Count every frame the decoder presents; uploadDeck copies a frame to
      // the GPU exactly when this counter moves. (currentTime can't be used
      // for that: Chromium only refreshes it a few times per second, which
      // made playback look like it was stalling.)
      let handle = 0;
      const onFrame = () => {
        handle = 0;
        deck.frame++;
        arm();
      };
      const arm = () => {
        if (handle) video.cancelVideoFrameCallback(handle);
        handle = video.requestVideoFrameCallback(onFrame);
      };
      // Re-arm whenever playback (re)starts, in case a source change dropped
      // the pending callback.
      video.addEventListener('loadeddata', arm);
      video.addEventListener('playing', arm);
      video.addEventListener('seeked', arm);
      arm();
    }
    // Chromium pauses video-only media while a window is hidden (minimised or
    // fully covered). Put any deck we want playing back into play as soon as
    // that is allowed again, and after any other pause we didn't ask for.
    video.addEventListener('pause', () => {
      if (deck.wantPlay && !document.hidden) video.play().catch(() => {});
    });
    return deck;
  }

  function parkDeck(d) {
    d.wantPlay = false;
    d.video.pause();
    if (d.colour) d.colour.last = 0; // the animation picks up where it stopped
  }

  // Park a deck and forget what it held (a cleared or released layer).
  function emptyDeck(d) {
    parkDeck(d);
    d.has = 0;
    d.url = null;
    d.colour = null;
  }

  // Drop the video a deck holds so its decoder is freed (the deck is about
  // to show a colour source, or is being released).
  function unloadVideo(d) {
    d.wantPlay = false;
    d.video.pause();
    d.video.removeAttribute('src');
    d.video.load();
  }

  const layers = [];
  for (let i = 0; i < NUM_LAYERS; i++) {
    layers.push({
      decks: [makeDeck(), makeDeck()],
      active: 0,         // which deck currently carries the layer's clip
      deckMix: 0,        // blend weight of deck[1]; converges to `active`
      opacity: 0,
      targetOpacity: 0,  // last commanded opacity — survives slower clip loads
      rate: 1,           // playback speed multiplier
      modeOld: 0,
      modeNew: 0,
      modeMix: 1,
      gen: 0,            // invalidates in-flight clip loads when a newer request lands
      clearing: false,   // a clear-fade is in flight; ignore slider moves until done
      col: {             // colourize effect, as the shader sees it (amt = on × opacity)
        amt: 0, r: 1, g: 0.48, b: 0.1, con: 0, tol: 0.1,
        blend: 0, mode: 0, pal: new Float32Array(3 * COLOURIZE_PAL_MAX), n: 2, w: 1, keep: 0, inv: 0,
      },
    });
  }

  const master = { value: 1, black: 0 };

  function applyRate(L) {
    for (const d of L.decks) {
      d.video.defaultPlaybackRate = L.rate;
      try {
        d.video.playbackRate = L.rate;
      } catch { /* rate not supported for this media — keep 1x */ }
    }
  }

  // Where the k-th copy of a loop starts (fraction of its length). Several
  // layers showing the same loop at once would otherwise play frame-for-frame
  // identical and just pile up on the same pixels (e.g. the same strobe
  // tinted two colours), so each extra copy starts at a different point.
  const copyStart = (k) => (k * 0.37) % 1;

  // How many other layers already show `url` (so a new copy can be offset).
  function copiesOf(url, exceptLayer) {
    let k = 0;
    for (let j = 0; j < NUM_LAYERS; j++) {
      if (j === exceptLayer) continue;
      const d = layers[j].decks[layers[j].active];
      if (d.url === url && (d.has || d.loading)) k++;
    }
    return k;
  }

  // startFrac: start a clip this far into its length (0 = the beginning).
  function loadDeck(deck, url, rate, colour, startFrac = 0) {
    // Settle any superseded load first so its awaiter resolves (false) instead
    // of hanging forever (applyScene awaits Promise.all over these).
    if (deck.settlePending) deck.settlePending();
    const token = ++deck.loadToken;
    deck.url = url;
    if (isColourUrl(url)) {
      // A colour source: nothing to decode. It is painted onto a small canvas
      // and uploaded by uploadDeck (every frame if animated).
      const spec = normalizeColour(colour);
      unloadVideo(deck);
      deck.loading = false;
      deck.lastTime = -1;
      deck.uploadedFrame = -1;
      if (!spec) {
        deck.url = null;
        deck.has = 0;
        deck.colour = null;
        if (onClipError) onClipError(url);
        return Promise.resolve(false);
      }
      const canvas = document.createElement('canvas');
      canvas.width = COLOUR_W;
      canvas.height = COLOUR_H;
      deck.colour = { spec, canvas, ctx: canvas.getContext('2d'), phase: 0, last: 0 };
      deck.has = 1;
      deck.w = COLOUR_W;
      deck.h = COLOUR_H;
      return Promise.resolve(true);
    }
    // A clip replaces any colour this deck showed; the texture keeps the
    // colour's picture until the clip's first frame is up (see uploadDeck).
    deck.colour = null;
    // Keep deck.has as-is: if this deck is still mid-crossfade on screen, its
    // last uploaded frame must keep rendering while the new clip loads
    // (uploads are gated on !deck.loading below in uploadDeck).
    deck.loading = true;
    return new Promise((resolve) => {
      const v = deck.video;
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        deck.settlePending = null;
        if (token !== deck.loadToken) {
          resolve(false); // a newer load owns this deck's state now
          return;
        }
        deck.loading = false;
        deck.lastTime = -1;
        deck.uploadedFrame = -1; // upload the new clip's first frame right away
        deck.has = ok ? 1 : 0;
        if (!ok) {
          deck.url = null;
          deck.wantPlay = false;
        }
        // Self-heal: a stale crossfade onDone may have paused us mid-load.
        if (ok && v.paused) v.play().catch(() => {});
        resolve(ok);
      };
      deck.settlePending = () => finish(false);
      const onCanPlay = () => finish(true);
      const onError = () => {
        if (onClipError) onClipError(url);
        finish(false);
      };
      const timer = setTimeout(() => finish(v.readyState >= 2), 6000);
      // Seek before the first frame is decoded, so the clip comes in at the
      // offset rather than jumping there after showing its start.
      const onMeta = () => {
        if (startFrac > 0 && Number.isFinite(v.duration) && v.duration > 0) {
          try { v.currentTime = startFrac * v.duration; } catch { /* not seekable */ }
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        v.removeEventListener('canplay', onCanPlay);
        v.removeEventListener('error', onError);
        v.removeEventListener('loadedmetadata', onMeta);
      };
      v.addEventListener('canplay', onCanPlay);
      v.addEventListener('error', onError);
      if (startFrac > 0) v.addEventListener('loadedmetadata', onMeta);
      v.defaultPlaybackRate = typeof rate === 'number' ? rate : 1;
      deck.wantPlay = true;
      v.src = url;
      v.play().catch(() => {});
    });
  }

  // ---------- tweens ----------

  let tweens = [];

  function tween(obj, prop, to, durMs, onDone) {
    tweens = tweens.filter((t) => !(t.obj === obj && t.prop === prop));
    if (!durMs || durMs <= 0) {
      obj[prop] = to;
      if (onDone) onDone();
      return;
    }
    tweens.push({ obj, prop, from: obj[prop], to, start: performance.now(), dur: durMs, onDone });
  }

  function stepTweens(now) {
    for (let i = tweens.length - 1; i >= 0; i--) {
      const t = tweens[i];
      const k = (now - t.start) / t.dur;
      if (k >= 1) {
        t.obj[t.prop] = t.to;
        tweens.splice(i, 1);
        if (t.onDone) t.onDone();
      } else if (k > 0) {
        const e = k * k * (3 - 2 * k); // smoothstep ease
        t.obj[t.prop] = t.from + (t.to - t.from) * e;
      }
    }
  }

  // ---------- layer operations ----------

  function activeClipUrl(L) {
    const d = L.decks[L.active];
    return d.has ? d.url : null;
  }

  function startModeTween(L, mode, fadeMs) {
    if (mode === L.modeNew) return;
    L.modeOld = L.modeMix >= 0.5 ? L.modeNew : L.modeOld;
    L.modeNew = mode;
    L.modeMix = 0;
    tween(L, 'modeMix', 1, fadeMs);
  }

  async function setClip(i, url, opacity, fadeMs, mode, rate, colour) {
    const L = layers[i];
    const gen = ++L.gen;

    if (!url) {
      // Clear: fade the layer out, then release both decks. The clearing flag
      // stops a concurrent opacity-slider move from cancelling this tween and
      // resurrecting the clip.
      L.clearing = true;
      L.targetOpacity = 0;
      tween(L, 'opacity', 0, fadeMs, () => {
        if (L.gen !== gen) return;
        L.clearing = false;
        for (const d of L.decks) emptyDeck(d);
      });
      return;
    }

    L.clearing = false;
    L.targetOpacity = opacity;
    if (typeof rate === 'number') L.rate = rate;
    // Apply the layer's blend mode with the clip (snap if nothing is visible).
    if (typeof mode === 'number') startModeTween(L, mode, L.opacity > 0.001 ? fadeMs : 0);

    if (activeClipUrl(L) === url) {
      applyRate(L);
      tween(L, 'opacity', L.targetOpacity, fadeMs);
      return;
    }

    const start = copyStart(copiesOf(url, i));
    const act = L.decks[L.active];
    if (!act.has) {
      // Empty layer: load straight into the active deck and fade the layer in.
      L.opacity = 0;
      const ok = await loadDeck(act, url, L.rate, colour, start);
      if (!ok || L.gen !== gen) return;
      L.deckMix = L.active;
      applyRate(L);
      tween(L, 'opacity', L.targetOpacity, fadeMs);
      return;
    }

    // Occupied layer: load the standby deck, then crossfade decks.
    const standby = 1 - L.active;
    const ok = await loadDeck(L.decks[standby], url, L.rate, colour, start);
    if (!ok || L.gen !== gen) return;
    const old = L.decks[L.active];
    const oldToken = old.loadToken;
    L.active = standby;
    applyRate(L);
    tween(L, 'deckMix', standby, fadeMs, () => {
      // Skip the pause if a newer load has re-tasked (or re-activated) that deck.
      if (L.decks[L.active] !== old && old.loadToken === oldToken) parkDeck(old);
    });
    tween(L, 'opacity', L.targetOpacity, fadeMs);
  }

  // Put a colourize spec on a layer. The strength (and the colour, contrast
  // and grey tolerance) tween over fadeMs so switching it on, or going live
  // with it, never pops; everything else switches at once.
  function applyColourize(L, spec, fadeMs) {
    const s = normalizeColourize(spec);
    const C = L.col;
    const [r, g, b] = hexToRgb(s.colour).map((v) => v / 255);
    // Nothing to see yet (effect off): jump to the new settings, then fade in.
    const f = C.amt > 0.001 ? fadeMs : 0;
    tween(C, 'r', r, f);
    tween(C, 'g', g, f);
    tween(C, 'b', b, f);
    tween(C, 'con', s.contrast, f);
    tween(C, 'tol', s.greyTol, f);
    C.blend = s.blend;
    C.mode = s.mode === 'palette' ? 1 : 0;
    C.w = s.weighted ? 1 : 0;
    C.keep = s.keepGreys ? 1 : 0;
    C.inv = s.invert ? 1 : 0;
    C.n = s.palette.length;
    s.palette.forEach((h, i) => {
      const [pr, pg, pb] = hexToRgb(h);
      C.pal[i * 3] = pr / 255;
      C.pal[i * 3 + 1] = pg / 255;
      C.pal[i * 3 + 2] = pb / 255;
    });
    tween(C, 'amt', s.on ? s.opacity : 0, fadeMs);
  }

  async function applyScene(sceneLayers, fadeMs) {
    // Preload every clip change first, then start all fades together so the
    // whole look changes as one movement.
    const plans = [];
    for (let i = 0; i < NUM_LAYERS; i++) {
      const L = layers[i];
      const t = sceneLayers && sceneLayers[i];
      const gen = ++L.gen;
      L.clearing = false;
      L.targetOpacity = t && t.url ? t.opacity : 0;
      applyColourize(L, t ? t.colourize : null, fadeMs);
      if (!t || !t.url) {
        plans.push({ i, gen, kind: 'off' });
        continue;
      }
      L.rate = typeof t.rate === 'number' ? t.rate : 1;
      if (activeClipUrl(L) === t.url) {
        plans.push({ i, gen, kind: 'same', t });
        continue;
      }
      let copies = 0;
      for (let j = 0; j < i; j++) if (sceneLayers[j] && sceneLayers[j].url === t.url) copies++;
      const start = copyStart(copies);
      const act = L.decks[L.active];
      if (!act.has) {
        L.opacity = 0;
        plans.push({ i, gen, kind: 'fresh', t, load: loadDeck(act, t.url, L.rate, t.colour, start) });
      } else {
        const standby = 1 - L.active;
        plans.push({ i, gen, kind: 'swap', t, standby, load: loadDeck(L.decks[standby], t.url, L.rate, t.colour, start) });
      }
    }

    const results = await Promise.all(plans.map((p) => p.load || Promise.resolve(true)));

    plans.forEach((p, idx) => {
      const L = layers[p.i];
      if (L.gen !== p.gen) return; // a newer command took over this layer
      const ok = results[idx];
      switch (p.kind) {
        case 'off':
          // Fade out, then release the decks so an emptied layer stops
          // decoding (same as clearing a single layer).
          tween(L, 'opacity', 0, fadeMs, () => {
            if (L.gen !== p.gen) return;
            for (const d of L.decks) emptyDeck(d);
          });
          return;
        case 'same':
          break;
        case 'fresh':
          if (!ok) return;
          L.deckMix = L.active;
          break;
        case 'swap': {
          if (!ok) break; // load failed — keep the current clip, still tween opacity/mode
          const old = L.decks[L.active];
          const oldToken = old.loadToken;
          L.active = p.standby;
          tween(L, 'deckMix', p.standby, fadeMs, () => {
            if (L.decks[L.active] !== old && old.loadToken === oldToken) parkDeck(old);
          });
          break;
        }
      }
      applyRate(L);
      tween(L, 'opacity', L.targetOpacity, fadeMs);
      startModeTween(L, p.t.mode, fadeMs);
    });
  }

  // ---------- control messages (same protocol in both windows) ----------

  function handleControl(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'applyScene':
      case 'syncState':
        applyScene(msg.layers, msg.fade);
        break;
      case 'setClip':
        setClip(msg.layer, msg.url, msg.opacity, msg.fade, msg.mode, msg.rate, msg.colour);
        break;
      case 'setOpacity': {
        const L = layers[msg.layer];
        if (L.clearing) break; // don't let a slider move cancel a clear-fade
        L.targetOpacity = msg.value;
        tween(L, 'opacity', msg.value, 80);
        break;
      }
      case 'setMode':
        startModeTween(layers[msg.layer], msg.mode, msg.fade || 350);
        break;
      case 'setColourize':
        // ?? not ||: a fade of 0 means "apply this slider move right now".
        applyColourize(layers[msg.layer], msg.colourize, msg.fade ?? 250);
        break;
      case 'setRate': {
        const L = layers[msg.layer];
        L.rate = msg.value;
        applyRate(L);
        break;
      }
      case 'setMaster':
        tween(master, 'value', msg.value, 120);
        break;
      case 'blackout':
        // ?? not ||: an explicit fade of 0 means "snap to black now".
        tween(master, 'black', msg.on ? 1 : 0, msg.fade ?? 500);
        break;
    }
  }

  // ---------- render loop ----------

  function coverTransform(deck, cw, ch) {
    // background-size: cover — crop the video so it fills the canvas.
    if (!deck.w || !deck.h || !cw || !ch) return { sx: 1, sy: 1, ox: 0, oy: 0 };
    const scale = Math.max(cw / deck.w, ch / deck.h);
    const sx = cw / (deck.w * scale);
    const sy = ch / (deck.h * scale);
    return { sx, sy, ox: (1 - sx) / 2, oy: (1 - sy) / 2 };
  }

  function resizeIfNeeded() {
    const dpr = window.devicePixelRatio || 1;
    // Clamped: a canvas with no CSS size takes its own backing size, which
    // would otherwise feed back on itself here.
    const w = Math.min(8192, Math.max(1, Math.floor(canvas.clientWidth * dpr)));
    const h = Math.min(8192, Math.max(1, Math.floor(canvas.clientHeight * dpr)));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
  }

  function uploadDeck(unit, deck, rate) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, deck.tex);
    const c = deck.colour;
    if (c) {
      if (!deck.has || deck.loading) return false;
      const dynamic = c.spec.anim !== 'none';
      if (dynamic) {
        // Advance by wall-clock time scaled by the layer's speed. A gap (the
        // deck was parked, the tab was hidden) must not jump the animation.
        const now = performance.now();
        const dt = c.last ? Math.min(100, now - c.last) : 0;
        c.last = now;
        c.phase += (dt / 1000) * (rate || 1) / c.spec.period;
      }
      if (!dynamic && deck.uploadedFrame >= 0) return false; // still picture, already up
      renderColour(c.ctx, COLOUR_W, COLOUR_H, c.spec, c.phase);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c.canvas);
      deck.uploadedFrame = deck.uploadedFrame < 0 ? 0 : deck.uploadedFrame + 1;
      deck.w = COLOUR_W;
      deck.h = COLOUR_H;
      return true;
    }
    const v = deck.video;
    // While a new clip is loading into this deck, freeze the last uploaded
    // frame (the deck may still be visible, mid-crossfade).
    if (deck.has && !deck.loading && v.readyState >= 2 && v.videoWidth > 0) {
      const fresh = HAS_RVFC ? deck.frame !== deck.uploadedFrame : v.currentTime !== deck.lastTime;
      if (fresh || v.videoWidth !== deck.w || v.videoHeight !== deck.h) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
        deck.uploadedFrame = deck.frame;
        deck.lastTime = v.currentTime;
        deck.w = v.videoWidth;
        deck.h = v.videoHeight;
        return true;
      }
    }
    return false;
  }

  // Draw the current state once (no tween stepping).
  function drawFrame() {
    resizeIfNeeded();
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    for (let i = 0; i < NUM_LAYERS; i++) {
      const L = layers[i];
      const u = LU[i];
      uploadDeck(i * 2, L.decks[0], L.rate);
      uploadDeck(i * 2 + 1, L.decks[1], L.rate);
      const ta = coverTransform(L.decks[0], canvas.width, canvas.height);
      const tb = coverTransform(L.decks[1], canvas.width, canvas.height);
      gl.uniform2f(u.scaleA, ta.sx, ta.sy);
      gl.uniform2f(u.offA, ta.ox, ta.oy);
      gl.uniform2f(u.scaleB, tb.sx, tb.sy);
      gl.uniform2f(u.offB, tb.ox, tb.oy);
      gl.uniform1f(u.deckMix, L.deckMix);
      gl.uniform1f(u.opacity, L.opacity);
      gl.uniform1f(u.hasA, L.decks[0].has);
      gl.uniform1f(u.hasB, L.decks[1].has);
      gl.uniform1i(u.modeOld, L.modeOld);
      gl.uniform1i(u.modeNew, L.modeNew);
      gl.uniform1f(u.modeMix, L.modeMix);
      const C = L.col;
      gl.uniform1f(u.colAmt, C.amt);
      if (C.amt > 0) {
        gl.uniform1i(u.colBlend, C.blend);
        gl.uniform1i(u.colMode, C.mode);
        gl.uniform3f(u.colRGB, C.r, C.g, C.b);
        gl.uniform3fv(u.colPal, C.pal);
        gl.uniform1i(u.colN, C.n);
        gl.uniform1f(u.colW, C.w);
        gl.uniform1f(u.colKeep, C.keep);
        gl.uniform1f(u.colTol, C.tol);
        gl.uniform1f(u.colInv, C.inv);
        gl.uniform1f(u.colCon, C.con);
      }
    }
    gl.uniform1f(uMaster, master.value * (1 - master.black));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // The operator's tile player sleeps between uses: no render loop, no
  // decoding, nothing held in memory but the WebGL program itself.
  let sleeping = false;

  function render(now) {
    if (sleeping) return;
    stepTweens(now);
    drawFrame();
    requestAnimationFrame(render);
  }

  function sleep() {
    sleeping = true;
  }

  function wake() {
    if (!sleeping) return;
    sleeping = false;
    requestAnimationFrame(render);
  }

  // True once every layer that has a clip has put a frame on the GPU (so a
  // snapshot of the mix will show all of it).
  function ready() {
    return layers.every((L) => {
      if (L.targetOpacity <= 0) return true;
      const d = L.decks[L.active];
      return !d.loading && (!d.url || (d.has && d.uploadedFrame >= 0));
    });
  }

  // True when nothing is fading and every clip has its frames up: the mix on
  // screen is the finished look, not a crossfade in progress.
  function settled() {
    return tweens.length === 0 && ready();
  }

  // A still of the current mix as a small JPEG data URL. Read back straight
  // after drawing, in the same task, which is when the drawing buffer is
  // guaranteed to still hold the frame.
  function snapshot(w = 320, h = 180) {
    drawFrame();
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(canvas, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.7);
  }

  // Unload every clip: cancels loads and fades in flight and drops the video
  // sources so the decoders and their buffers are freed.
  function release() {
    tweens = [];
    for (const L of layers) {
      L.gen++;
      L.clearing = false;
      L.opacity = 0;
      L.targetOpacity = 0;
      L.deckMix = L.active;
      for (const d of L.decks) {
        if (d.settlePending) d.settlePending();
        unloadVideo(d);
        d.has = 0;
        d.url = null;
        d.colour = null;
        d.loading = false;
        d.w = 0;
        d.h = 0;
        d.lastTime = -1;
        d.uploadedFrame = -1;
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    for (const L of layers) {
      for (const d of L.decks) {
        if (d.wantPlay && d.video.paused) d.video.play().catch(() => {});
      }
    }
  });

  requestAnimationFrame(render);

  return { handleControl, canvas, sleep, wake, ready, settled, snapshot, release };
}
