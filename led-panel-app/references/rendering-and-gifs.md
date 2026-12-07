# Rendering, simulators, and uploaded GIF rules

Visual design constraints and media encoding rules for 96x16 iPixel Color LED panels.

## 96x16 visual design rules

A 96x16 matrix is an ultra-wide 6:1 strip with only 16 vertical pixels. Designs that look good on a laptop display often collapse into noise on physical diodes.

- **Respect the brightness floor (`R + G + B > 30`).** Standard GIF tooling crushes colors with `R + G + B <= 24` to black, and dark sums up to `30` read black on tested panels. Reserve `0x000000` for off pixels, keep intentional dark tones (night sky, shadows, subtle backgrounds) above `R + G + B > 30`, and call `enforceBrightnessFloor()` from [assets/ble/protocol.ts](../assets/ble/protocol.ts) in your renderer or palette builder (it crushes `<= 24` to `0` and lifts `25..30` up to `31`).
- **Separate foreground and background by luminance.** High contrast matters more than subtle hue shifts. Bright saturated silhouettes on dark (`0x000000` or deep navy) backgrounds read cleanly across a room.
- **No hardware gamma correction or color-order setting.** RGB values go straight to the LEDs linearly as sent.
- **Avoid 1 px dark details on bright fills, and thicken diagonal joints.** Adjacent bright LEDs bloom into each other physically (so dark details need 1 to 2 px of breathing room), while a 1 px diagonal gap makes thin shapes look broken (add a 1 px joint pixel at diagonals).
- **Use small discrete palettes for live BLE.** Limiting a live effect to 4 to 12 exact RGB values keeps `05 01` packet counts small and prevents unintentional color drift.
- **Test with an LED-dot preview, not flat squares.** Render each logical pixel as a circular diode with a dark bezel gap and subtle bloom so you catch contrast and legibility bugs before touching hardware.

## Simulator architecture patterns

When prototyping multi-panel layouts, interactive games, or physical installations before buying or mounting hardware:

- **Shared `Uint32Array(96 * 16)` framebuffer contract.** Render every mode, game cartridge, or visualizer into a plain `Uint32Array` first. Feed that exact buffer to both the on-screen simulator and `LedBleDriver.submitFrame()`.
- **2D canvas simulator (fastest for single-panel apps):** Upscale 96x16 by 6x to 10x onto an HTML canvas, draw dark backing, circular diode dots, and optional bloom. Include a live packet-diff counter so you see BLE cost while designing.
- **3D simulator (React Three Fiber and Three.js for multi-panel rigs):**
  - Map each panel's `Uint32Array` into a `THREE.DataTexture` (`96x16`, `NearestFilter`) and sample it in a discrete LED diode fragment shader with rounded-dot masking and emissive bloom.
  - Use real physical dimensions (`0.595 m x 0.12 m` per 96x16 strip) and verify zero inter-panel or mirror collisions with 3D oriented bounding box (OBB) checks and `y >= 0` ground clearance.

## Uploaded GIF and PNG limits (`03 00` and `02 00` uploads)

When generating static images or looping animations to upload into panel flash (via `pypixelcolor`, an ESP32 bridge, or a web uploader), follow these rules. Oversized or mis-encoded GIFs fail silently on the panel even when the uploader reports success.

| Constraint | Target or limit | Notes |
| --- | --- | --- |
| Dimensions | Exact `96x16` | Native panel resolution |
| Frame count | `<= 44` frames (observed target) | Above 44 frames, tested 96x16 firmware freezes or sticks on loading |
| File size | `<= 8,800 B` (observed target) | Keeps BLE uploads reliable on weak signals; payloads near `9.7 KB` and above often fail writes |
| Palette size | `<= 30` non-black colors for delta GIFs (`<= 31` non-black for full frames) | Single 32-entry global palette: index `0` is black, index `31` is transparent (unchanged) for delta frames |
| Local palettes | **Forbidden** | Per-frame local palettes (such as Pillow default optimization) freeze the panel |
| Frame delay | `>= 3 cs` (`30 ms`, ~33 FPS max) | Delays shorter than 3 cs show no extra speed on hardware; 6 to 10 cs at 44 frames gives smooth motion |
| Brightness floor | Every non-black color `R + G + B > 30` | Values `<= 24` get crushed to black by standard loaders; `<= 30` reads black on the panel |
| Loop seam | `0`-pixel diff at wrap | Compute `frame_at(i)` from raw `i` without `i % N` to assert `frame_at(N)` equals `frame_at(0)`, and inspect the encoded transition from frame `N - 1` back to frame `0` |

### Changes-only delta GIFs vs full-frame opaque GIFs

Upstream `pypixelcolor` ([issue #66](https://github.com/lucagoc/pypixelcolor/issues/66)) documents opaque `disposal=2` frames as required to avoid freezing on frame `0`. Later live hardware tests on 96x16 panels (2026-11-28) confirmed that **changes-only delta GIFs (`disposal=1`)** also play cleanly without smears when using a single 32-color global palette:

1. **Changes-only delta GIFs (recommended for tested 96x16 firmware):** Frame `0` is full and opaque (`96x16`) with GCE `disposal=1` (keep frame). Each subsequent frame writes only pixels that changed from the prior frame, cropped to the changed bounding box, using GCE `disposal=1` and transparent index `31` against a single 32-color global palette. This cuts file size by 40 to 60%, allowing smooth 32 to 44 frame loops under `8,800 B`. Send pre-encoded delta GIF bytes directly in `03 00` windows; do not route them through `pypixelcolor`'s image helper when device info is loaded, because it re-encodes the GIF and flattens transparency.
2. **Full-frame opaque GIFs (compatibility fallback):** Every frame is opaque `96x16` with GCE `disposal=2` (`0x08`) and a single global palette (up to 31 non-black colors plus black). Use this fallback if a scene needs all 31 non-black colors or if a specific panel firmware stalls on frame `0` with `disposal=1`.

### PNG upload requirement (`02 00`)

PNG uploads must be **24-bit RGB (`colorType = 2`) with no alpha channel**. Browser `canvas.toBlob("image/png")` outputs 32-bit RGBA, which the panel rejects; encode 24-bit RGB explicitly (for example with `UPNG.js`, a small custom PNG encoder, or server-side with Pillow in `"RGB"` mode).
