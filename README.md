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
- **Preview → Program** (like OBS Studio Mode / EasyWorship) — you build the
  look in **Preview**; nothing reaches the audience until you press **Go Live**
  (fades over the Fade time, or `Enter`) or **Cut** (instant)
- **Scene presets** — save the Preview mix as a named scene (speed included),
  shown as a tile with a still of the mix; click a tile to play the look in it,
  double-click (or keys 1–9) to load it into Preview
- **Click a loop to play it** right in the library before using it; right-click
  one to rename it, move it to the Recycle Bin or show it in its folder
- **Scheduled** — right-click loops to add them to a running order for the
  service; the **Scheduled** button shows just those, numbered, drag to reorder
- **Colours** — solid colours and gradients (straight or centre-outward, any
  direction, with see-through stops, optionally animated) that go on a layer
  like a loop and blend with the videos
- **Colourize** — a per-layer tint effect like Resolume's Colorize: one colour
  (or a palette mapped to brightness) with its own blend mode and opacity,
  weighted luminance, keep-greys, invert and contrast; saved with scenes
- **History** — the last 30 looks that went live, as tiles, next to Scenes
- **Master fader + Blackout** (press `B`) — act on the Program only
- **Several outputs at once:** a screen (fullscreen for the projector, or
  windowed for capture) **and** an **OBS Browser Source** feed, all showing the
  same Program
- **Program monitor that always works** — renders the on-air mix itself, so it
  works with nothing connected and plays as smoothly as the outputs
- Remembers your media folder, Preview, Program, scenes, and settings between launches

## Setup (one time)

1. Install [Node.js LTS](https://nodejs.org) if you don't have it.
2. In this folder run:

   ```sh
   npm install
   npm start
   ```

## Using it

1. **Choose Folder…** (left panel) → pick the folder holding your loop videos.
   To add more later, drag video files from Explorer onto the loop library:
   they are **copied** into that folder (never moved), skipped if an identical
   file is already there, and saved as "name (2)" if a different file has the
   same name.
2. **Click** a loop to play it in the library. **Drag** it onto a layer — or
   double-click it to load it into the selected (highlighted) layer. Layers are
   numbered 1–6 from the top: Layer 1 sits on top of the stack, Layer 6 (the
   bottom row) is the base. Everything you do to the layers shows in **Preview**.
   To start over with a single loop, drag it onto the dashed **"Drop a loop
   here to use it on its own"** strip above the layers: it goes on Layer 1 at
   100% and 1×, and every other layer is cleared with its speed and opacity
   reset (in Preview — Go Live when ready).
   Drag the edge between the loop library and the centre to make the library
   wider (more thumbnails per row); double-click that edge to reset it.
   **Planning a service:** right-click a loop → **Add to schedule**. Press
   **Scheduled** (top of the library) to see only the scheduled loops, in the
   order you added them, numbered — drag them onto each other to reorder,
   or into the empty space below to move one to the end. The search box still
   works there. Press **Scheduled** again for the full list (scheduled loops
   carry a ✓). Right-click a loop to remove it from the schedule; right-click
   the **Scheduled** button to clear the whole schedule. The schedule is
   remembered between launches.
3. Set each layer's **blend mode**, **speed**, and **opacity**. A classic
   worship look: Layer 6 = base loop on *Normal* 100%, Layer 5 = light rays or
   particles on *Add* 40–60%, slowed to 0.5× for something more gentle.
   **Colours** (the strip under the layers) are solid colours and gradients
   that work exactly like loops: **drag** one onto a layer, or **double-click**
   it to load it into the selected layer, then blend it with the videos using
   the layer's mode and opacity (e.g. a blue-to-purple gradient on *Multiply*
   tints a loop; the *Vignette* on *Normal* darkens the edges). **＋ New**
   or the ✎ on a swatch (or right-click → Edit) opens the editor:
   - **Type:** solid, straight gradient or centre-outward gradient.
   - **Direction** (straight gradients): the eight arrows (left→right,
     top-left→bottom-right, …) or any angle in degrees.
   - **Colours:** as many stops as you like, each with its own **opacity** —
     a colour at 0% is see-through, so a gradient can fade from a colour to
     nothing (fades, vignettes, washes that only touch one edge) — and its
     position along the gradient.
   - **Animation:** none, rotate the direction, flow (the colours slide to
     and fro), or colour cycle (the hues drift round the wheel), with the
     seconds per cycle at 1×; the layer's **speed** makes it faster or slower.
   Right-click a swatch to duplicate or delete it. Editing a colour updates
   the Preview layers showing it; what is on air, and saved scenes, keep the
   colours they were made with, so editing or deleting a swatch never changes
   them.
   **Colourize** (the button at the right of each layer row) tints that
   layer's picture, the way Resolume's Colorize effect does: a small panel
   opens next to the row and every change shows in Preview at once.
   - **On** switches the effect on or off (its settings are kept); **Reset**
     puts the defaults back. The button's dot shows the layer's colour.
   - **Blend** and **Opacity** are the effect's own: how the colour is laid
     over the picture (*Normal* replaces it; *Multiply* or *Screen* mix it
     in) and how strongly.
   - **Mode Colour:** the picture's brightness drives one colour (dark stays
     dark, light becomes the colour). Pick it with the colour box, the hex
     field, a preset, the hue/shade picker, or **Pick** to lift a colour from
     anywhere on the screen. **Mode Palette:** dark parts get the first
     colour, light parts the last, the ones in between are spread by
     brightness (2–8 colours; a preset adds to the palette).
   - **Weighted** measures brightness by perceived luminance rather than the
     plain average of red, green and blue. **Keep greys** leaves parts with
     little colour of their own as they are (the slider sets how much colour
     still counts as grey). **Invert** gives the colour to the dark parts.
     **Contrast** sharpens or flattens the brightness that drives the colour.
   The effect belongs to the layer (it stays when you change the clip), goes
   live with Go Live, and is saved with scenes and history. Dropping a loop
   on the **on its own** strip resets it on every layer.
4. Press **Go Live** (or `Enter`) to fade the Preview onto the **Program** —
   what the audience sees. **Cut** switches instantly. The Go Live button turns
   red whenever Preview differs from Program. The **Fade** box sets how long
   Go Live and clip swaps take, in seconds.
5. **Save** looks as scenes (right panel). Each scene is a tile showing a
   still of its mix. **Click** a tile to play the look inside it (blend modes,
   speeds and opacities included) without touching Preview; **double-click**
   it, or press its number key, to load it into Preview, then Go Live. The
   scene on air is marked **LIVE**. Click **✎** to rename (Enter saves, Esc
   cancels) and drag tiles to reorder them; keys 1–9 follow the new order.
   The **History** tab beside Scenes keeps the last 30 looks that went live,
   newest first (a look that goes live again moves back to the top). The
   tiles work the same way; **＋** saves one as a scene. Drag the edge between
   the centre and this panel to make it wider (more tiles per row).
   **Right-click a loop** in the library to rename it (every layer, scene and
   history entry that uses it follows), move it to the Recycle Bin (you are
   asked first; a loop that is on air can't be deleted) or show it in its folder.
6. Pick the projector in the **Screen** dropdown and hit **Start Output**.

Press `Esc` on the output window (or **Stop Output**) to close it. `B` toggles
blackout, `Enter` goes live.

### Feeding OBS (at the same time as the projector)

1. Click **Start OBS Feed** in the top bar, then **Copy URL**
   (it is `http://127.0.0.1:47290/` unless that port was busy).
2. In OBS: **Add Source → Browser**, paste the URL, set **Width 1920**,
   **Height 1080**.

The dot next to the button is amber while waiting for OBS and green once OBS is
connected. The feed restarts automatically next time you open the app (if it
was on), on the same URL, so the OBS source keeps working. Stopping the feed
fades the OBS source to black. If OBS was opened *before* this app, right-click
the source → **Refresh** once the feed is on.

The OBS feed renders the mix itself at full quality — no window capture and no
re-encoding — so it keeps working while the app is minimised.

### ProPresenter / vMix

Set the screen output mode to **Windowed (for capture)** and start the output,
then capture the "Projection Output" window.

The **Border** checkbox next to the mode adds a white frame around the screen
output (fullscreen or windowed), the same as EasyWorship's slide border (white,
size 17 at 1080p, round join). It can be switched on and off while live and is
remembered.

If the picture is stretched onto a screen of a different shape — for example
a tall LED wall fed a normal 16:9 signal — the top and bottom of the border
come out thicker than the sides. Type the wall's real shape as width:height
(e.g. `3:5`) in the small **shape** box next to Border and the top/bottom are
thinned so all four sides look the same on the wall. Leave it empty for a
normal screen.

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
  graphics drivers. On laptops with two graphics chips the app always uses the
  faster one.
- 1080p loops are lighter than 1440p/4K ones: every loop is decoded once per
  window that shows it (Preview, Program, the output, and OBS). A scene or
  history tile that is playing decodes its clips once more while it plays and
  frees them the moment it stops; only one tile plays at a time.
- Scene and history thumbnails are small JPEG files in the app's data folder
  (next to `settings.json`), one per scene or history entry, cleaned up as
  entries go.
- Loop files that are *made* to loop (from the sites above) cycle seamlessly.
- The same loop on several layers (say, Colourized two ways on *Add*) starts
  at a different point on each layer, so the copies don't just pile up on
  the same pixels and the look in Program matches the Preview.
- If a clip won't play, it's almost always a codec issue — convert to H.264 MP4.
- Keep loops on a local drive (not a network share or USB 2 stick) for smooth
  playback.
