// Projection Loop Mixer — output window.
// Thin shell around the shared compositor (compositor.js): routes control
// messages from the operator into the mixer.

'use strict';

const sendToOperator = (msg) => window.api.send('to-operator', msg);

let mixer = null;
try {
  mixer = createMixer(document.getElementById('c'), {
    onClipError: (url) => sendToOperator({ type: 'clip-error', url }),
  });
} catch (err) {
  const el = document.getElementById('err');
  el.style.display = 'block';
  el.textContent = 'The compositor cannot run on this machine (' + err.message + '). Try updating your graphics drivers.';
  sendToOperator({ type: 'fatal', message: 'Output compositor failed: ' + err.message });
  throw err;
}

window.api.on('control', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'resync':
      // A reloaded operator window asks us to re-announce so it re-pushes the
      // authoritative Program state.
      sendToOperator({ type: 'output-ready', sink: 'screen' });
      break;
    case 'border':
      border.on = !!msg.on;
      border.shape = typeof msg.shape === 'number' && msg.shape > 0 ? msg.shape : null;
      layoutBorder();
      break;
    default:
      mixer.handleControl(msg);
  }
});

// ---------- border ----------

// shape = width / height of the physical screen when it differs from the
// picture's own shape (e.g. a 16:9 signal stretched onto a tall LED wall).
// Left/right keep the standard thickness; top/bottom are scaled so that after
// the screen's stretch all four sides come out equally thick.
const border = { on: false, shape: null };

function layoutBorder() {
  const el = document.getElementById('frame');
  el.style.display = border.on ? 'block' : 'none';
  const bx = (innerHeight * 17) / 1080;
  const by = border.shape ? bx * border.shape * (innerHeight / innerWidth) : bx;
  // Snap to the nearest device pixel ourselves: the browser would round
  // down, which makes a thin top/bottom border noticeably too thin.
  const dpr = window.devicePixelRatio || 1;
  const snap = (v) => Math.max(1, Math.round(v * dpr)) / dpr;
  el.style.setProperty('--bx', `${snap(bx)}px`);
  el.style.setProperty('--by', `${snap(by)}px`);
}

window.addEventListener('resize', layoutBorder);

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.api.send('output-close-request');
});

// Announce readiness: the operator responds with a full state sync.
sendToOperator({ type: 'output-ready', sink: 'screen' });
