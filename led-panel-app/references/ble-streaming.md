# Live Web Bluetooth streaming guide

How to drive a 96x16 iPixel Color panel smoothly from a Chromium browser using differential `05 01` pixel packets.

## Why differential `05 01` beats raw `00 00` frames

A raw `00 00` RGB frame is `4,617 B` per update (`96 * 16 * 3` plus a 9-byte header) and remains untested in browser streaming apps. Over BLE, shipping full frames on every tick is far heavier than updating only changed pixels.

On macOS, a single `writeValueWithResponse` packet takes about **35 to 80 ms**, so **2 to 4 packets per frame** yields a practical **7 to 15 FPS** live budget.

Differential `05 01` streaming compares two `Uint32Array(1536)` buffers (`targetGrid` and `sentGrid`), emits only changed pixels, and groups pixels that share an exact 24-bit `0xRRGGBB` color into one packet:

- Packet length: `8 + 2 * pointCount` bytes.
- Packet cap: **`MAX_POINTS_PER_PKT = 80`** (`168 B`), which fits with headroom under macOS CoreBluetooth's `182 B` max ATT write payload (`185 B` MTU minus 3-byte ATT header). Exceeding the write limit fails writes or silently truncates packets.
- Frame coalescing: keep one async `pump()` loop. When `submitFrame(grid)` runs while `pump()` is mid-write, overwrite `targetGrid`, set `needsSync = true`, and increment `coalescedFrames`. Never queue stale intermediate frames.

## Packet ordering: draw-first vs erase-first

- **Draw-first, erase-last (`eraseFirst = false`, default):** Paint new non-black pixels before erasing old ones. Use this for thin 1 px limbs, cursors, and moving sprites so shapes never blink dark between packets.
- **Erase-first, draw-last (`eraseFirst = true`):** Erase old pixels before painting new ones. Use this for fixed-geometry layouts such as piano keys or bar charts where clean note-off transitions matter more than continuous silhouettes.

## Write modes, pacing, and sync guarantees

Web Bluetooth offers `writeValueWithResponse` (ACKed, reliable, slower) and `writeValueWithoutResponse` (faster, best-effort, silently dropped by macOS if you outrun CoreBluetooth's TX buffer).

The starter driver in [assets/ble/driver.ts](../assets/ble/driver.ts) supports three modes:

1. **`reliable` (default):** Every packet uses `writeValueWithResponse`. Zero dropped pixels. Use this mode by default and for static or slowly changing UI.
2. **`hybrid` (best-effort fast mode):** Uses paced `writeValueWithoutResponse` for non-final non-erasure draw packets on small diffs, and `writeValueWithResponse` on the final packet of each frame to keep TX backpressure bounded (~60 ms p50 on small diffs).
3. **`turbo` (best-effort fast mode):** Uses paced `writeValueWithoutResponse` on small diffs and inserts a `writeValueWithResponse` backpressure barrier on every 8th commit.

### Understanding best-effort drift in fast modes

Because `pump()` updates `sentGrid` optimistically after each write, **any dropped `writeValueWithoutResponse` packet leaves a missing pixel on the panel until that pixel's target color changes or you force a resync**. A later acknowledged packet only confirms that later packet; it does not replay earlier dropped draws, and `mismatchedPixels` cannot detect drops that occurred in CoreBluetooth because it only compares `targetGrid` against `sentGrid`.

The driver applies four safety rails to keep fast modes practical, and you should wire a manual **Resync** control (or periodic resync on scene changes) calling `driver.requestHardwareClear()`:

- **Always ACK black erasures (`color === 0`).** Dropped erasures are especially visible as stuck lit dots on dark backgrounds.
- **Always ACK large repaints.** When a diff exceeds `10` packets or `240` changed pixels (initial draw, clear, or mode switch), the driver falls back to `writeValueWithResponse` for every packet.
- **Scale pacing delay by packet size.** After `writeValueWithoutResponse`, sleep `8 ms` for `<= 12` points, `10 ms` for `<= 40` points, and `12 ms` for larger packets so macOS TX buffers drain cleanly.
- **Preserve pending control commands on error.** `cmdPower`, `cmdBrightness`, and `cmdDiyMode` always use `writeValueWithResponse`. If a write fails, pending brightness and clear flags stay set and the pump schedules up to 2 short automatic retries (120 ms apart) so static scenes recover cleanly.

## Clean disconnect teardown

Chromium Web Bluetooth throws `GATT operation already in progress` if teardown writes overlap an active write inside `pump()`.

On `disconnect()`:

1. Increment the session token and set `connected = false` so `pump()` stops starting new writes and any in-flight `connect()` aborts cleanly.
2. Await `pumpPromise` with a `500 ms` timeout race and track whether `pumpPromise` actually settled.
3. Only if `pumpPromise` settled cleanly, send `cmdDiyMode(1)` (clear pixels) and `cmdPower(false)` (turn screen off), waiting ~40 ms, with one retry if BLE was still settling. If the in-flight write timed out, skip teardown writes to avoid overlapping GATT operations and disconnect immediately.
4. Reset `sentGrid.fill(0)`, remove the `gattserverdisconnected` listener, and call `device.gatt.disconnect()`.

If the panel was temporarily borrowed from an ESP32 bridge, send `cmdDiyMode(0)` instead of clearing and powering off so the panel restores its previous mode before the bridge reconnects.

## Optional custom ESP32 bridge handoff

If the target panel is normally owned by a custom ESP32 HTTP bridge (for example a bridge serving `GET /api/status` and `POST /api/ble/link` with `{"enabled": true|false}`), pass `controllerBaseUrl: "/controller"` to `LedBleDriver` and configure Vite to proxy and rewrite `/controller` to `/api`:

```ts
server: {
  proxy: {
    "/controller": {
      target: "http://<esp32-host>",
      rewrite: (path) => path.replace(/^\/controller/, "/api"),
    },
  },
}
```

The driver sends `GET ${controllerBaseUrl}/status` and `POST ${controllerBaseUrl}/ble/link`. Omit `controllerBaseUrl` for standalone panels with no bridge.

**Critical Chromium gesture-token rule:** Never `await` the HTTP pause request before calling `navigator.bluetooth.requestDevice()`. Chromium invalidates the user-gesture token across network awaits and blocks the Bluetooth picker. Start `setControllerBle(false)` synchronously without `await`, call `requestDevice()` immediately inside the click handler, and then `await` the pause promise *after* the user selects the device and *before* calling `device.gatt.connect()`. The driver serializes all non-keepalive `setControllerBle()` calls so canceling the picker cannot deliver restore before pause.

Wire `window.addEventListener("pagehide", () => driver.handlePageHide())` so closing the tab sends a `keepalive: true` request to hand BLE control back to the bridge.

## Designing visuals for high BLE FPS

BLE throughput scales with **unique colors per changed frame**, not total lit pixels:

- Quantize gradients to a small fixed palette (4 to 8 shades) instead of continuous 24-bit fades. Two pixels of `#ff1020` and `#ff1021` split into two separate BLE packets.
- Keep backgrounds static or dark during fast motion; every flickering background pixel multiplies packet count.
- Target `2` to `6` packets per frame (`<= 150` changed pixels) to stay in the 7 to 15 FPS range.
- For symmetric visuals such as kaleidoscopes, test the `05 01` hardware mirror options (`opt = 1` horizontal mirror, `opt = 2` vertical mirror) to cut packet counts when drawing mirrored points (verify behavior on hardware before mixing with differential erasures).
