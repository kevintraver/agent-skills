---
name: led-panel-app
description: Build interactive apps, live visualizers, games, simulators, and hardware integrations for 96x16 iPixel Color Bluetooth LED panels (LED_BLE_xxxx, Vivid LED, FEIWIMI, B.K. Light, pypixelcolor). Use whenever the user wants to create a new Bluetooth LED panel app, stream live pixels over Web Bluetooth, render to a 96x16 RGB matrix, build a 2D or 3D simulator for these panels, encode compatible GIFs or PNGs, or scale an iPixel prototype to HUB75 and DDP hardware.
compatibility: Live browser streaming requires a Chromium browser (Chrome or Edge) in a secure context (http://localhost works; use HTTPS such as portless for LAN or custom hostnames). Python native BLE uses bleak. Optional TypeScript starter uses Vitest.
---

# LED panel app

Build interactive apps, live visualizers, games, and simulators for 96x16 iPixel Color Bluetooth LED matrix panels (`LED_BLE_*`, 59.5 x 12 cm, ~6.2 mm horizontal pitch).

## 1. Choose the right path first

Match the transport to the project goal before writing code.

| Goal | Recommended path | Practical ceiling |
| --- | --- | --- |
| Live interactive app (music, pose, games, drawing) | Browser Web Bluetooth with `05 01` differential pixel packets | ~10 to 15 FPS on small diffs (~60 ms p50), 1 to 3 panels per host |
| Ambient looping art or scheduled signage | Uploaded 96x16 GIFs (`03 00`) into panel slots 1 to 9 | Observed targets: 44 frames max, 8,800 B max, ~30 FPS playback on the panel |
| Always-on Wi-Fi, Home Assistant, or multi-client control | ESP32 bridge holding the single BLE link plus an HTTP or MQTT API | One BLE client at a time; pause the bridge before direct browser BLE |
| Multi-panel 60 FPS installation or outdoor art | Move off BLE to HUB75 panels with FPP, a Colorlight 5A-75B, and DDP over Ethernet | 60 FPS content (measure end-to-end), high PWM refresh, IP65 outdoor options |

Read [references/hardware-roadmap.md](references/hardware-roadmap.md) before designing anything that needs more than 2 panels, true 60 FPS content, or outdoor durability.

## 2. Non-negotiable hardware constraints

Follow these rules in every app. Violating them causes silent drops, ghost pixels, or erased flash.

- **Single BLE connection.** The panel accepts one BLE client at a time and does not pair in macOS Bluetooth Settings. Connect directly from Chromium Web Bluetooth (`filters: [{ namePrefix: "LED_BLE_" }]`) or Python native BLE (`bleak`). If an ESP32 bridge holds the panel, pause its BLE link before connecting from a browser.
- **Secure context for Web Bluetooth.** Web Bluetooth requires a Chromium browser (Chrome or Edge; Safari and Firefox do not support it) in a secure context. Plain `http://localhost` works locally. Use HTTPS (for example via `portless`, a local HTTPS dev proxy) for custom local hostnames or LAN testing.
- **macOS ATT write limit.** macOS CoreBluetooth negotiates a `185 B` ATT MTU, which leaves `182 B` of write payload (`MTU - 3`). Keep each `05 01` pixel-batch packet at or below **80 points** (`8 + 80 * 2 = 168 B`).
- **Brightness floor (`R + G + B > 30`).** Dark colors near zero drop out on the panel (`R + G + B <= 24` is crushed to black by standard GIF tooling, and sums up to `30` read black on tested hardware). Reserve `0x000000` for off pixels, keep visible colors above `R + G + B > 30`, and call `enforceBrightnessFloor()` from [assets/ble/protocol.ts](assets/ble/protocol.ts) in your renderer or palette builder when computing dark shades.
- **Destructive clear command.** Never send `04 00 03 80` to blank the screen. That command deletes every saved flash slot (`deleteAllData`). Blank the screen with DIY mode `05 00 04 01 01` instead.
- **Baked-in boot logo.** Powering on shows a firmware `"LED"` graphic that cannot be disabled over BLE. Send `cmdPower(true)`, `cmdBrightness(level)`, and `cmdDiyMode(1)` on every connect.
- **Physical mounting orientation.** Flexible panels are often mounted upside-down for cable routing. Expose a `flip180` toggle in the UI and transform `(x, y) -> (95 - x, 15 - y)` in the BLE packet encoder rather than in the renderer.
- **Clean dark disconnect.** Wait for any in-flight GATT write to finish before teardown so Chromium does not throw `GATT operation already in progress`. Send `cmdDiyMode(1)` then `cmdPower(false)` before `gatt.disconnect()`, unless handing the panel back to an ESP32 bridge (`cmdDiyMode(0)`).

## 3. Start a new interactive web app

Use this default stack for new browser projects: **Vite + TypeScript + Chromium Web Bluetooth**.

1. Scaffold the app with a dedicated `Uint32Array(96 * 16)` logical framebuffer (`0xRRGGBB`, row-major `y * 96 + x`, `0` = off).
2. Copy all three self-contained BLE starter files from `assets/ble/` together into `src/ble/`:
   - [assets/ble/protocol.ts](assets/ble/protocol.ts): `96x16` constants, control frames, `enforceBrightnessFloor()`, and `diffGridsToPackets()`.
   - [assets/ble/driver.ts](assets/ble/driver.ts): `LedBleDriver` with local Web Bluetooth structural types (no `@types/web-bluetooth` conflicts), coalescing pump, `reliable`, `hybrid`, and `turbo` modes, ACKed erasures, `flip180`, clean disconnect, and optional ESP32 bridge handoff.
   - [assets/ble/ble.test.ts](assets/ble/ble.test.ts): Vitest suite for packet encoding, brightness floor clamping, and BLE lifecycle handling.
3. Build an on-screen 96x16 LED-dot canvas preview first so the app works and tests cleanly without physical hardware connected.
4. Design visual effects for low BLE packet counts. Prefer small discrete palettes (fewer unique colors per changed frame means fewer `05 01` packets) and compact moving regions over full-frame continuous gradients.
5. Start the UI with **Connect**, **Disconnect**, **Brightness (1 to 100)**, and **Flip 180°**. Add **Write Mode** (`reliable` default, `hybrid`, `turbo`), a **Resync** button (`requestHardwareClear()`), and live telemetry (`fps`, `p50Ms`, `lastPackets`, `coalescedFrames`, `writeErrors`) when tuning high-motion visuals.
6. Install Vitest (`npm install -D vitest`), add `"test": "vitest run"` to `package.json`, and run `npm test` and `npm run build` before testing against a live panel in Chromium.

## 4. When to read each reference

Load only the reference file that matches the current task.

- **Exact command bytes, GATT UUIDs, media upload framing, upload ACKs, or unsupported commands:** Read [references/ipixel-protocol.md](references/ipixel-protocol.md).
- **Tuning BLE frame rate, fixing ghost pixels, handling macOS pacing, or integrating an optional ESP32 bridge handoff:** Read [references/ble-streaming.md](references/ble-streaming.md).
- **Designing 96x16 visuals, building a 2D or 3D LED simulator, or encoding uploaded GIFs and PNGs:** Read [references/rendering-and-gifs.md](references/rendering-and-gifs.md).
- **Scaling an iPixel prototype to a multi-panel 60 FPS rig, mirror prism, or outdoor installation:** Read [references/hardware-roadmap.md](references/hardware-roadmap.md).
