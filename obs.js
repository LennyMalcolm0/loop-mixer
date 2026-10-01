// Projection Loop Mixer — OBS Browser Source page.
// Runs its own copy of the shared compositor and follows the program feed
// that the app streams over Server-Sent Events (same messages the screen
// output window receives, with clip URLs rewritten to the feed server).

'use strict';

let mixer = null;
try {
  mixer = createMixer(document.getElementById('c'));
} catch (err) {
  const el = document.getElementById('err');
  el.style.display = 'block';
  el.textContent = 'The compositor cannot run in this browser source (' + err.message + ').';
  throw err;
}

// EventSource reconnects by itself (the server asks for a 1 s retry), and on
// every (re)connect the app pushes the full program state again.
const events = new EventSource('/events');
events.onmessage = (e) => {
  let msg;
  try {
    msg = JSON.parse(e.data);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'feed-off') {
    // The operator stopped the feed (or closed the app): go to black rather
    // than freeze on whatever was showing.
    mixer.handleControl({ type: 'blackout', on: true, fade: 500 });
    return;
  }
  mixer.handleControl(msg);
};
