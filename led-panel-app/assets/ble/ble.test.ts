import { afterEach, describe, expect, it } from "vitest";
import {
  LedBleDriver,
  type BleDevice,
  type BleGattCharacteristic,
  type BleGattServer,
} from "./driver";
import {
  DEFAULT_CRUSH_THRESHOLD,
  MAX_POINTS_PER_PKT,
  MIN_VISIBLE_RGB_SUM,
  PANEL_H,
  PANEL_PIXELS,
  PANEL_W,
  cmdBrightness,
  cmdDiyMode,
  cmdPower,
  diffGridsToPackets,
  enforceBrightnessFloor,
  packRgb,
  unpackRgb,
  type PixelPacket,
} from "./protocol";

function applyPackets(grid: Uint32Array, packets: PixelPacket[], flip180 = false): void {
  for (const pkt of packets) {
    const bytes = pkt.bytes;
    const declaredLen = (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
    expect(declaredLen).toBe(bytes.length);
    expect(bytes[2]).toBe(0x05);
    expect(bytes[3]).toBe(0x01);
    expect(bytes[4]).toBe(0x00);

    const packed = (((bytes[5] ?? 0) << 16) | ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) >>> 0;
    expect(packed).toBe(pkt.color);

    const pointCount = (bytes.length - 8) / 2;
    expect(pointCount).toBe(pkt.indices.length);
    expect(pointCount).toBeLessThanOrEqual(MAX_POINTS_PER_PKT);

    for (let k = 0; k < pointCount; k++) {
      const rawX = bytes[8 + k * 2] ?? -1;
      const rawY = bytes[9 + k * 2] ?? -1;
      const x = flip180 ? PANEL_W - 1 - rawX : rawX;
      const y = flip180 ? PANEL_H - 1 - rawY : rawY;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(PANEL_W);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(PANEL_H);
      grid[y * PANEL_W + x] = packed;
    }
  }
}

function toBytes(value: BufferSource): Uint8Array {
  return new Uint8Array(
    value instanceof ArrayBuffer
      ? value.slice(0)
      : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
  );
}

describe("protocol", () => {
  it("returns no packets when grids are identical", () => {
    const a = new Uint32Array(PANEL_PIXELS);
    a[0] = 0xff00aa;
    a[PANEL_PIXELS - 1] = 0x112233;
    expect(diffGridsToPackets(a, new Uint32Array(a))).toEqual([]);
  });

  it("emits non-black draws before erasures by default and supports eraseFirst", () => {
    const sent = new Uint32Array(PANEL_PIXELS);
    const target = new Uint32Array(PANEL_PIXELS);
    sent[10] = 0xff0000;
    target[20] = 0x00ffff;

    const drawFirst = diffGridsToPackets(target, sent);
    expect(drawFirst[0]?.color).toBe(0x00ffff);
    expect(drawFirst[drawFirst.length - 1]?.color).toBe(0);

    const eraseFirst = diffGridsToPackets(target, sent, { eraseFirst: true });
    expect(eraseFirst[0]?.color).toBe(0);
    expect(eraseFirst[eraseFirst.length - 1]?.color).toBe(0x00ffff);
  });

  it("caps packets at 80 points (168 B) and round-trips losslessly with flip180", () => {
    const sent = new Uint32Array(PANEL_PIXELS);
    const target = new Uint32Array(PANEL_PIXELS);
    for (let i = 0; i < 205; i++) target[i] = 0x12ab34;
    for (let i = 300; i < 470; i++) sent[i] = 0xabcdef;

    const packets = diffGridsToPackets(target, sent, { flip180: true });
    expect(packets.length).toBe(6);

    const simulated = new Uint32Array(sent);
    applyPackets(simulated, packets, true);
    expect(Array.from(simulated)).toEqual(Array.from(target));
  });

  it("enforces the iPixel brightness floor (<= 24 crushed to black, 25..30 lifted to >= 31)", () => {
    expect(enforceBrightnessFloor(0)).toBe(0);
    expect(enforceBrightnessFloor(packRgb(8, 8, 8))).toBe(0);
    expect(DEFAULT_CRUSH_THRESHOLD).toBe(24);
    const lifted = enforceBrightnessFloor(packRgb(9, 9, 9));
    const [r, g, b] = unpackRgb(lifted);
    expect(r + g + b).toBeGreaterThanOrEqual(MIN_VISIBLE_RGB_SUM);
  });
});

describe("LedBleDriver lifecycle", () => {
  const originalNavigator = globalThis.navigator;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      configurable: true,
    });
    globalThis.fetch = originalFetch;
  });

  it("waits for an in-flight GATT write before clearing and powering off", async () => {
    const writes: Uint8Array[] = [];
    let inFlight = false;
    let releaseFrameWrite: (() => void) | null = null;
    let signalFrameWriteEntered: (() => void) | null = null;
    const frameWriteEntered = new Promise<void>((resolve) => {
      signalFrameWriteEntered = resolve;
    });
    let disconnected = false;
    let concurrentWriteError = false;

    const char: BleGattCharacteristic = {
      async writeValueWithResponse(value: BufferSource): Promise<void> {
        if (inFlight) {
          concurrentWriteError = true;
          throw new Error("GATT operation already in progress");
        }
        inFlight = true;
        const bytes = toBytes(value);
        writes.push(bytes);

        if (bytes.length >= 4 && bytes[2] === 0x05 && bytes[3] === 0x01 && !releaseFrameWrite) {
          signalFrameWriteEntered?.();
          await new Promise<void>((resolve) => {
            releaseFrameWrite = resolve;
          });
        }
        inFlight = false;
      },
    };

    const gatt: BleGattServer = {
      get connected() {
        return !disconnected;
      },
      async connect() {
        disconnected = false;
        return gatt;
      },
      disconnect() {
        disconnected = true;
      },
      async getPrimaryService() {
        return {
          async getCharacteristic() {
            return char;
          },
        };
      },
    };

    const device = Object.assign(new EventTarget(), {
      name: "LED_BLE_TEST0001",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return device; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    await driver.connect(65);

    const frame = new Uint32Array(PANEL_PIXELS);
    frame[10] = 0x00dcff;
    driver.submitFrame(frame);

    await frameWriteEntered;

    const disconnectPromise = driver.disconnect();
    await Promise.resolve();
    releaseFrameWrite!();

    await disconnectPromise;

    expect(concurrentWriteError).toBe(false);
    expect(disconnected).toBe(true);
    expect(driver.getTelemetry().writeErrors).toBe(0);
    expect(writes[writes.length - 2]).toEqual(cmdDiyMode(1));
    expect(writes[writes.length - 1]).toEqual(cmdPower(false));
  });

  it("disconnects GATT if initialization fails after gatt.connect()", async () => {
    let gattConnected = false;

    const gatt: BleGattServer = {
      get connected() {
        return gattConnected;
      },
      async connect() {
        gattConnected = true;
        return gatt;
      },
      disconnect() {
        gattConnected = false;
      },
      async getPrimaryService() {
        throw new Error("Service not found");
      },
    };

    const device = Object.assign(new EventTarget(), {
      name: "LED_BLE_TEST0002",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return device; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    await driver.connect(65);

    expect(driver.isConnected).toBe(false);
    expect(gattConnected).toBe(false);
  });

  it("drains brightness queued mid-write on a static frame", async () => {
    const writes: Uint8Array[] = [];
    let releaseFirstBrightness: (() => void) | null = null;
    let signalBrightness30: (() => void) | null = null;
    const brightness30Entered = new Promise<void>((resolve) => {
      signalBrightness30 = resolve;
    });
    let signalBrightness80: (() => void) | null = null;
    const brightness80Done = new Promise<void>((resolve) => {
      signalBrightness80 = resolve;
    });

    const char: BleGattCharacteristic = {
      async writeValueWithResponse(value: BufferSource): Promise<void> {
        const bytes = toBytes(value);
        writes.push(bytes);
        if (bytes[2] === 4 && bytes[3] === 0x80 && bytes[4] === 30) {
          signalBrightness30?.();
          await new Promise<void>((resolve) => {
            releaseFirstBrightness = resolve;
          });
        } else if (bytes[2] === 4 && bytes[3] === 0x80 && bytes[4] === 80) {
          signalBrightness80?.();
        }
      },
    };

    const gatt: BleGattServer = {
      connected: true,
      async connect() { return gatt; },
      disconnect() {},
      async getPrimaryService() {
        return { async getCharacteristic() { return char; } };
      },
    };

    const device = Object.assign(new EventTarget(), {
      name: "LED_BLE_TEST0003",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return device; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    await driver.connect(65);

    driver.setBrightness(30);
    await brightness30Entered;
    driver.setBrightness(80);
    releaseFirstBrightness!();
    await brightness80Done;

    expect(writes.some((w) => w.every((b, idx) => b === cmdBrightness(30)[idx]))).toBe(true);
    expect(writes.some((w) => w.every((b, idx) => b === cmdBrightness(80)[idx]))).toBe(true);
  });

  it("does not clobber or disconnect a newer live session when a stale connect settles late", async () => {
    let connectAttempt = 0;
    let resolveStaleConnect: (() => void) | null = null;
    let gattConnected = false;

    const char: BleGattCharacteristic = {
      async writeValueWithResponse(): Promise<void> {},
    };

    const gatt: BleGattServer = {
      get connected() {
        return gattConnected;
      },
      async connect() {
        connectAttempt++;
        if (connectAttempt === 1) {
          await new Promise<void>((resolve) => {
            resolveStaleConnect = resolve;
          });
          return gatt;
        }
        gattConnected = true;
        return gatt;
      },
      disconnect() {
        gattConnected = false;
      },
      async getPrimaryService() {
        return { async getCharacteristic() { return char; } };
      },
    };

    // Simulate Chromium returning the same BluetoothDevice object for the same physical panel
    const sharedDevice = Object.assign(new EventTarget(), {
      name: "LED_BLE_SHARED",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return sharedDevice; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    const firstConnect = driver.connect(65);
    await Promise.resolve();
    await driver.disconnect();

    await driver.connect(65);
    expect(driver.isConnected).toBe(true);
    expect(gattConnected).toBe(true);

    // Late resolution of first attempt must not kill session 2 on the shared device
    resolveStaleConnect!();
    await firstConnect;

    expect(driver.isConnected).toBe(true);
    expect(gattConnected).toBe(true);
  });

  it("serializes ESP32 bridge pause before restore when the chooser is canceled", async () => {
    const linkOrder: boolean[] = [];
    let releasePause: (() => void) | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/ble/link")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { enabled: boolean };
        if (body.enabled === false) {
          await new Promise<void>((resolve) => {
            releasePause = resolve;
          });
        }
        linkOrder.push(body.enabled);
        return new Response(JSON.stringify({ bleEnabled: body.enabled }), { status: 200 });
      }
      return new Response(JSON.stringify({ bleEnabled: true }), { status: 200 });
    }) as typeof fetch;

    Object.defineProperty(globalThis, "navigator", {
      value: {
        bluetooth: {
          async requestDevice() {
            const err = new Error("User cancelled");
            err.name = "NotFoundError";
            throw err;
          },
        },
      },
      configurable: true,
    });

    const driver = new LedBleDriver({ controllerBaseUrl: "/controller" });
    const connectPromise = driver.connect(65);
    await Promise.resolve();
    releasePause!();
    await connectPromise;

    expect(linkOrder).toEqual([false, true]);
  });

  it("sends frames normally after reconnecting from a mid-write disconnect", async () => {
    let pixelWrites = 0;
    let releaseFirstPixel: (() => void) | null = null;
    let signalFirstPixel: (() => void) | null = null;
    const firstPixelEntered = new Promise<void>((resolve) => {
      signalFirstPixel = resolve;
    });
    let signalSecondPixel: (() => void) | null = null;
    const secondPixelWritten = new Promise<void>((resolve) => {
      signalSecondPixel = resolve;
    });
    let gattConnected = false;

    const char: BleGattCharacteristic = {
      async writeValueWithResponse(value: BufferSource): Promise<void> {
        const bytes = toBytes(value);
        if (bytes[2] === 0x05 && bytes[3] === 0x01) {
          pixelWrites++;
          if (pixelWrites === 1) {
            signalFirstPixel?.();
            await new Promise<void>((resolve) => {
              releaseFirstPixel = resolve;
            });
          } else {
            signalSecondPixel?.();
          }
        }
      },
    };

    const gatt: BleGattServer = {
      get connected() {
        return gattConnected;
      },
      async connect() {
        gattConnected = true;
        return gatt;
      },
      disconnect() {
        gattConnected = false;
      },
      async getPrimaryService() {
        return { async getCharacteristic() { return char; } };
      },
    };

    const device = Object.assign(new EventTarget(), {
      name: "LED_BLE_RECONNECT",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return device; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    await driver.connect(65);

    const frame1 = new Uint32Array(PANEL_PIXELS);
    frame1[4] = 0xff0000;
    driver.submitFrame(frame1);
    await firstPixelEntered;

    const dc = driver.disconnect();
    await Promise.resolve();
    releaseFirstPixel!();
    await dc;

    await driver.connect(65);
    const frame2 = new Uint32Array(PANEL_PIXELS);
    frame2[8] = 0x00ff00;
    driver.submitFrame(frame2);
    await secondPixelWritten;

    expect(pixelWrites).toBeGreaterThanOrEqual(2);
  });

  it("sends frames normally after reconnecting from a mid-write radio drop", async () => {
    let pixelWrites = 0;
    let rejectFirstPixel: ((err: Error) => void) | null = null;
    let signalFirstPixel: (() => void) | null = null;
    const firstPixelEntered = new Promise<void>((resolve) => {
      signalFirstPixel = resolve;
    });
    let signalSecondPixel: (() => void) | null = null;
    const secondPixelWritten = new Promise<void>((resolve) => {
      signalSecondPixel = resolve;
    });
    let gattConnected = false;

    const char: BleGattCharacteristic = {
      async writeValueWithResponse(value: BufferSource): Promise<void> {
        const bytes = toBytes(value);
        if (bytes[2] === 0x05 && bytes[3] === 0x01) {
          pixelWrites++;
          if (pixelWrites === 1) {
            signalFirstPixel?.();
            await new Promise<void>((_, reject) => {
              rejectFirstPixel = reject;
            });
          } else {
            signalSecondPixel?.();
          }
        }
      },
    };

    const gatt: BleGattServer = {
      get connected() {
        return gattConnected;
      },
      async connect() {
        gattConnected = true;
        return gatt;
      },
      disconnect() {
        gattConnected = false;
      },
      async getPrimaryService() {
        return { async getCharacteristic() { return char; } };
      },
    };

    const device = Object.assign(new EventTarget(), {
      name: "LED_BLE_DROP",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return device; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    await driver.connect(65);

    const frame1 = new Uint32Array(PANEL_PIXELS);
    frame1[4] = 0xff0000;
    driver.submitFrame(frame1);
    await firstPixelEntered;

    gattConnected = false;
    device.dispatchEvent(new Event("gattserverdisconnected"));

    // Keep the old write unsettled across reconnect to pin activePumpToken isolation
    await driver.connect(65);
    const frame2 = new Uint32Array(PANEL_PIXELS);
    frame2[8] = 0x00ff00;
    driver.submitFrame(frame2);
    await secondPixelWritten;

    rejectFirstPixel!(new Error("GATT Server is disconnected"));
    expect(pixelWrites).toBeGreaterThanOrEqual(2);
  });

  it("does not disconnect a newer live session when a prior disconnect teardown finishes", async () => {
    let releaseTeardown: (() => void) | null = null;
    let signalTeardown: (() => void) | null = null;
    const teardownEntered = new Promise<void>((resolve) => {
      signalTeardown = resolve;
    });
    let gattConnected = false;
    let initComplete = false;

    const char: BleGattCharacteristic = {
      async writeValueWithResponse(value: BufferSource): Promise<void> {
        const bytes = toBytes(value);
        // Hold the disconnect clear (cmdDiyMode(1)) after session 1 initialized
        if (initComplete && bytes[2] === 4 && bytes[3] === 1 && bytes[4] === 1 && !releaseTeardown) {
          signalTeardown?.();
          await new Promise<void>((resolve) => {
            releaseTeardown = resolve;
          });
        }
      },
    };

    const gatt: BleGattServer = {
      get connected() {
        return gattConnected;
      },
      async connect() {
        gattConnected = true;
        return gatt;
      },
      disconnect() {
        gattConnected = false;
      },
      async getPrimaryService() {
        return { async getCharacteristic() { return char; } };
      },
    };

    const sharedDevice = Object.assign(new EventTarget(), {
      name: "LED_BLE_SHARED_DC",
      gatt,
    }) as BleDevice;

    Object.defineProperty(globalThis, "navigator", {
      value: { bluetooth: { async requestDevice() { return sharedDevice; } } },
      configurable: true,
    });

    const driver = new LedBleDriver();
    await driver.connect(65);
    initComplete = true;

    const firstDisconnect = driver.disconnect();
    await teardownEntered;

    // Start reconnect while first disconnect is awaiting teardown; release teardown so connect serializes cleanly
    const secondConnect = driver.connect(65);
    await Promise.resolve();
    releaseTeardown!();
    await Promise.all([firstDisconnect, secondConnect]);

    expect(driver.isConnected).toBe(true);
    expect(gattConnected).toBe(true);
  });
});
