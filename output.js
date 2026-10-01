// Projection Loop Mixer — output window.
// Thin shell around the shared compositor (compositor.js): routes control
// messages from the operator into the mixer and streams a preview back.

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
    case 'preview-signal':
      handlePreviewSignal(msg.payload);
      break;
    case 'resync':
      // A reloaded operator window asks us to re-announce: fresh preview
      // offer, then output-ready so it re-pushes the authoritative state.
      if (pc) {
        pc.close();
        pc = null;
      }
      pendingIce.length = 0;
      startPreview();
      sendToOperator({ type: 'output-ready', sink: 'screen' });
      break;
    default:
      mixer.handleControl(msg);
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.api.send('output-close-request');
});

// ---------- preview stream to the operator window (loopback WebRTC) ----------

let pc = null;
const pendingIce = [];

function startPreview() {
  const stream = mixer.canvas.captureStream(30);
  pc = new RTCPeerConnection();
  stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      sendToOperator({ type: 'preview-signal', payload: { kind: 'ice', candidate: e.candidate.toJSON() } });
    }
  };
  pc.createOffer()
    .then((offer) => pc.setLocalDescription(offer))
    .then(() => {
      sendToOperator({ type: 'preview-signal', payload: { kind: 'offer', sdp: pc.localDescription.sdp } });
    })
    .catch((err) => console.error('preview offer failed', err));
}

function handlePreviewSignal(p) {
  if (!pc || !p) return;
  if (p.kind === 'answer') {
    pc.setRemoteDescription({ type: 'answer', sdp: p.sdp })
      .then(() => {
        while (pendingIce.length) pc.addIceCandidate(pendingIce.shift()).catch(() => {});
      })
      .catch((err) => console.error('preview answer failed', err));
  } else if (p.kind === 'ice') {
    if (pc.remoteDescription) pc.addIceCandidate(p.candidate).catch(() => {});
    else pendingIce.push(p.candidate);
  }
}

// Announce readiness: the operator responds with a full state sync.
startPreview();
sendToOperator({ type: 'output-ready', sink: 'screen' });
