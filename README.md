# Magic Eye Decoder

A single-page tool that recovers the hidden 3D surface from an autostereogram (a "Magic Eye" picture) without needing to free-fuse it with your eyes.

Built for the roughly 5–10% of people who have reduced or absent binocular stereopsis and have never once seen the shape everyone else is pointing at.

No build step, no dependencies, no server. Open `index.html` and it runs.

**[Try it live →](https://magic-eye-steel.vercel.app/)**

![A camouflage-pattern autostereogram on the left; on the right, the airplane hidden inside it, recovered as an orbitable 3D model](screenshots/model-view.jpg)

*An off-the-shelf Magic Eye image (left) and the airplane it hides, recovered and rendered as a real 3D model you can drag to orbit (right).*

## How it works

An autostereogram is a wallpaper pattern that repeats every **P** pixels. Wherever the hidden surface sits closer to the viewer, the corresponding points are drawn slightly **closer together** than P. Your two eyes normally do that measurement. The pixels still carry it, so software can measure it instead.

1. **Estimate the period.** Slide the whole image against itself and score the mismatch at every shift from 20 to 320 px. The strongest dip is the pattern period. Integer multiples of the true period also dip, so the search walks down to the smallest shift that is both nearly as good and a genuinely sharp minimum relative to the image's baseline.

2. **Match every pixel.** For each pixel, search shifts `s` in `[0.70P, 1.05P]` for the one that best matches it to its neighbouring copy. Costs are summed over RGB and aggregated over a 9×7 window, because a single pixel in a field of noise is hopelessly ambiguous on its own.

3. **Read off the depth.** `depth = P − s`. Nearer means a tighter spacing means a bigger value. A parabola fitted through the matching cost at `s−1, s, s+1` refines each match to sub-pixel precision, so gradients come out smooth instead of terraced, and the depth range is stretched to the band the image actually uses (robust 1–99% cut) so the shape has contrast.

4. **Clean and render.** A 3×3 median kills the outliers, optional box passes smooth the surface, then it draws in one of six views: shaded **relief**, a **depth** ramp, **contour** bands, a **fused 3D** view (the poster's own pattern draped in depth with motion parallax — the closest a flat screen gets to what fused eyes see), an orbitable WebGL **model** of the recovered surface, or the same surface as **Gaussian splats**. **Photo color** tints the relief and contour views with the poster's own local pattern colour, taken from a period-scale blur — the raw pixels are pattern noise and carry no object colour.

This is stereo matching where the left and right images happen to be the same picture. The rightmost strip (one search width) has no partner to match against and is trimmed.

Validated against a synthetic stereogram with a known depth map: the period locks exactly, and the recovered surface has a mean absolute depth error of 0.058 on a 0–1 scale.

## Using it

- **Drop, paste, or choose** an image. PNG and JPEG work; HEIC does not, because browsers can't decode it.
- **Pattern period** is auto-detected. If the output looks like noise, this is almost always why. Drag the slider slowly — the picture snaps into a solid shape within a pixel or two of the correct value.
- **Make a test stereogram** synthesises a real one with a known answer (a shark hidden in a blue water texture, like the classic poster), so you can watch the decoder pull it back out and confirm the thing works before trusting it on a real image.
- **Fused 3D** sways the viewpoint on its own and follows your mouse; **Model** is drag-to-orbit. Both respect the system reduce-motion setting.
- **Save** exports whatever view is showing as a PNG.
- **Splats** shows the surface as 3D Gaussian splats, and **Export .ply** downloads them as a standard 3DGS `.ply` that splat viewers such as [SuperSplat](https://superspl.at/editor) open. **Shape only** (on by default) leaves out the flat background so you get just the hidden object.

## Gaussian splat export

`splat.js` turns the depth map into gaussians: one per 2×2 block of pixels, sitting on the recovered surface, flattened along its normal and stretched along slopes so the sheet stays closed. Colour is the shaded relief (or the poster's local tint with **Photo color**), with the lighting baked in, since splat viewers add none. The file uses the reference 3DGS layout (`x y z nx ny nz f_dc_0..2 opacity scale_0..2 rot_0..3`, binary little-endian) with degree-0 colour only, and the 3DGS/COLMAP axes: x right, y down, z away from the viewer.

It is a front-facing relief, not a full object: the stereogram only encodes the side facing you, so there is no back. The in-page **Splats** view draws exactly what the file holds, projecting each gaussian to a screen-space ellipse and blending back to front, in plain WebGL with no libraries.

## Limitations

- Photos of posters must be shot square-on. Perspective skew misaligns the horizontal rows the whole method depends on.
- Wiggle stereograms, anaglyphs, and cross-eye stereo *pairs* are different formats and are not handled. This is for single-image autostereograms only.
- Very low-contrast or heavily JPEG-compressed sources give noisier depth maps.

## Sample images

The bundled sample stereograms in `samples/` come from Wikimedia Commons and keep their original licences:

- [Random-dot shark](https://commons.wikimedia.org/wiki/File:Stereogram_Tut_Random_Dot_Shark.png) and [textured shark](https://commons.wikimedia.org/wiki/File:Stereogram_Tut_Shark.png) by Fred Hsu — CC BY-SA 3.0
- [Sphere, cube and triangle](https://commons.wikimedia.org/wiki/File:Sphere_Cube_Triangle_3D_Stereogram_Illusion.png) by Gary W. Priester (eyeTricks 3D Stereograms) — CC BY-SA 4.0 (resized and recompressed here)

## Prior art

The generator used for the test image is the classic algorithm from Thimbleby, Inglis and Witten, *Displaying 3D Images: Algorithms for Single Image Random Dot Stereograms* (IEEE Computer, 1994). Recovering shape from a finished autostereogram has been studied properly by Ron Kimmel in *3D Shape Reconstruction from Autostereograms and Stereo* (Journal of Visual Communication and Image Representation, 2002); this implementation is a plain winner-take-all version of the same idea.

## The decoder core

The decode pipeline lives in `decoder.js` as a pure, DOM-free module: period detection
(with a confidence score), the sub-pixel depth decode, the box blurs and median filter,
and a relief colorizer. `index.html` imports it, so the maths has one home and can be
tested on its own.

`index.html` runs the decode in `decode-worker.js`, a module Web Worker, so the page stays
responsive and shows real progress while it works. Moving the period slider mid-decode
cancels the stale job and starts the new one. Browsers without module workers fall back to
decoding on the main thread.

`npm test` runs its unit tests (Node ≥ 18, no dependencies).

## Live camera version

There's a companion project, **Magic Eye AR**, that points a phone camera at a Magic Eye
and decodes it live, painting the revealed depth straight onto the video feed. It shares
this `decoder.js` core, run downscaled in a Web Worker to keep up with the frame rate.

## Experiment: rebuild as a full 3D object

`rebuild.html` (live at `/rebuild.html`) tries to go past the front-facing relief. It decodes a
stereogram, renders the recovered surface as grey clay plus a depth guide, then:

1. **Claude** looks at both and names the hidden object (optional; you can type a name).
2. **FLUX depth** (on fal.ai) paints a realistic picture of that object in the same pose,
   because image-to-3D models need colour and texture and the stereogram has none.
3. **TRELLIS.2** or **Hunyuan3D 3** (on fal.ai) turns that picture into a full, textured
   GLB model you can orbit and download.

The result is the AI's interpretation, not something recovered from the picture. It needs
your own Claude and fal.ai API keys, kept only in your browser. One run costs roughly
$0.30 to $0.45. The image processing lives in `rebuild.js` and is tested in `test/rebuild.test.js`.

## Licence

MIT.
