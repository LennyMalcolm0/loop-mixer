// Projection Loop Mixer — output window.
// Thin shell around the shared compositor (compositor.js): routes control
// messages from the operator into the mixer.

'use strict';

const sendToOperator = (msg) => window.api.send('to-operator', msg);
const MODE = new URLSearchParams(location.search).get('mode');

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
      // The border is a windowed-output feature (for capture); a fullscreen
      // projector output never shows it.
      document.getElementById('frame').style.display = msg.on && MODE === 'windowed' ? 'block' : 'none';
      break;
    default:
      mixer.handleControl(msg);
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.api.send('output-close-request');
});

// Announce readiness: the operator responds with a full state sync.
sendToOperator({ type: 'output-ready', sink: 'screen' });
