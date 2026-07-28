# Projection Loop Mixer

A free, purpose-built app for church worship visuals: blend up to **6 motion
background loops** with blend modes and opacity (the key thing Resolume Arena
does), and send the result to a projector — with scene presets simple enough
for any Sunday volunteer.

Built with Electron; all compositing runs on the GPU (WebGL2).

## Features

- **6 layers**, each with its own clip, blend mode, playback speed, and opacity slider
- **Blend modes:** Normal, Add, Screen, Multiply, Overlay, Soft Light, Lighten, Difference
- **Playback speed** per layer (0.25×–2×) — slow a loop down for calmer moments
- **Smooth crossfades** — swapping a clip on a layer crossfades A/B style; even
  blend-mode changes are faded so nothing ever pops
- **Scene presets** — save the current mix as a named scene (speed included),
  recall it with one click (or keys 1–9) and everything fades over as one movement
- **Master fader + Blackout** (press `B`)
- **Output window** on any display: fullscreen for the projector, or windowed so
  OBS / ProPresenter / vMix can capture it as a motion background
- **Preview that always works** — before the output starts, the preview box
  renders the mix locally, so you can build looks in the office with nothing
  connected; once the output is live it switches to the true program feed
- Remembers your media folder, layers, scenes, and settings between launches

## Setup (one time)

1. Install [Node.js LTS](https://nodejs.org) if you don't have it.
2. In this folder run:

   ```sh
   npm install
   npm start
   ```

## Using it

1. **Choose Folder…** (left panel) → pick the folder holding your loop videos.
2. **Drag** a loop onto a layer — or double-click a loop to load it into the
   selected (highlighted) layer. Layer 1 is the bottom of the stack.
3. Set each layer's **blend mode**, **speed**, and **opacity**. A classic
   worship look: Layer 1 = base loop on *Normal* 100%, Layer 2 = light rays or
   particles on *Add* 40–60%, slowed to 0.5× for something more gentle.
4. **Save** the look as a scene (right panel). Build a few scenes before the
   service; during the service the operator just clicks scenes (or presses 1–9).
5. Pick the projector in the **Output** dropdown and hit **Start Output**.
   The **Fade** box sets how long all crossfades take, in seconds.

Press `Esc` on the output window (or **Stop Output**) to close it. `B` toggles
blackout.

### Feeding OBS / ProPresenter instead of a projector

Set the output mode to **Windowed (for capture)** and start the output. Then:

- **OBS:** add a *Window Capture* source, pick "Projection Output", and set
  capture method to *Windows 10 (1903 and up)* with client area only.
- **ProPresenter / vMix:** capture the same window, or capture via an OBS
  virtual camera.

## Video files

Use standard **MP4 (H.264)**, **WebM**, or **MOV** files at 1080p — that's what
every free loop site offers for download.

> **Note:** Resolume's own DXV-encoded files will *not* play here (DXV is their
> proprietary codec). If you have DXV files, re-export or convert them to H.264
> MP4 (HandBrake does this for free).

### Free motion loop sources

- [Life.Church Open Network](https://open.life.church/) — large free worship media library
- [CMG (Church Motion Graphics)](https://churchmotiongraphics.com/free/) — free monthly loops
- [Velvety](https://velvety.tv/pages/freebies) — free worship loops
- [Videezy](https://www.videezy.com/) / [Pixabay Video](https://pixabay.com/videos/) — general free stock loops

## Tips

- 2–4 layers of 1080p H.264 runs comfortably on any recent PC with updated
  graphics drivers.
- Loop files that are *made* to loop (from the sites above) cycle seamlessly.
- If a clip won't play, it's almost always a codec issue — convert to H.264 MP4.
- Keep loops on a local drive (not a network share or USB 2 stick) for smooth
  playback.
