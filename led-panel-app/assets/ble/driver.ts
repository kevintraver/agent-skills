import {
  PANEL_PIXELS,
  SERVICE_UUID,
  WRITE_UUID,
  cmdBrightness,
  cmdDiyMode,
  cmdPower,
  diffGridsToPackets,
} from "./protocol";

/** Minimal structural Web Bluetooth interfaces (no global augmentation, safe with @types/web-bluetooth). */
export interface BleRequestDeviceFilter {
  namePrefix?: string;
}

export interface BleGattCharacteristic {
  writeValueWithResponse(value: BufferSource): Promise<void>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
}

export interface BleGattService {
  getCharacteristic(characteristic: string): Promise<BleGattCharacteristic>;
}

export interface BleGattServer {
  readonly connected: boolean;
  connect(): Promise<BleGattServer>;
  disconnect(): void;
  getPrimaryService(service: string): Promise<BleGattService>;
}

export interface BleDevice extends EventTarget {
  readonly name?: string;
  readonly gatt?: BleGattServer;
}

export interface BleNavigatorBluetooth {
  requestDevice(options: {
    filters?: BleRequestDeviceFilter[];
    optionalServices?: string[];
  }): Promise<BleDevice>;
}

export type BleWriteMode = "reliable" | "hybrid" | "turbo";

export interface ControllerState {
  bleEnabled?: boolean;
  panelConnected?: boolean;
  panelName?: string;
  rssi?: number;
}

export interface BleTelemetry {
  connected: boolean;
  deviceName: string | null;
  statusText: string;
  statusKind: "" | "ok" | "warn" | "bad";
  p50Ms: number | null;
  p95Ms: number | null;
  lastCommitMs: number | null;
  lastPackets: number;
  fps: number;
  coalescedFrames: number;
  totalCommits: number;
  writeErrors: number;
  mismatchedPixels: number;
}

export interface LedBleDriverOptions {
  /** Initial brightness 1..100 (default 65). */
  brightness?: number;
  /** Initial write mode (default "reliable"). */
  writeMode?: BleWriteMode;
  /** Rotate coordinates 180 degrees when mounted upside-down (default false). */
  flip180?: boolean;
  /** Emit black erasures before non-black draws (default false). */
  eraseFirst?: boolean;
  /**
   * Optional HTTP base path (for example "/controller") for a custom ESP32 bridge
   * exposing `GET /status` and `POST /ble/link` (`{ enabled: boolean }`).
   * Omit for standalone panels with no bridge.
   */
  controllerBaseUrl?: string;
  onTelemetry?: (t: BleTelemetry) => void;
  onController?: (c: ControllerState | null) => void;
}

const MAX_CONSECUTIVE_RETRIES = 2;
const RETRY_DELAY_MS = 120;

function getWebBluetooth(): BleNavigatorBluetooth | undefined {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as unknown as { bluetooth?: BleNavigatorBluetooth }).bluetooth;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  const val = sorted[idx];
  return val === undefined ? null : Math.round(val);
}

/**
 * Coalescing Web Bluetooth driver for 96x16 iPixel Color LED panels.
 * Uses differential `05 01` packets with ACKed erasures and clean dark disconnect.
 */
export class LedBleDriver {
  private device: BleDevice | null = null;
  private pendingDevice: BleDevice | null = null;
  private char: BleGattCharacteristic | null = null;
  private connected = false;
  private connecting = false;
  private sessionToken = 0;
  private activePumpToken: number | null = null;
  private pumpPromise: Promise<void> | null = null;
  private disconnectPromise: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveErrors = 0;
  private needsSync = false;
  private needClear = false;
  private pendingBrightness: number | null = null;
  private didPauseController = false;
  private pauseAbort: AbortController | null = null;
  private controllerOp: Promise<void> = Promise.resolve();

  private readonly targetGrid = new Uint32Array(PANEL_PIXELS);
  private readonly sentGrid = new Uint32Array(PANEL_PIXELS);

  private brightness: number;
  private writeMode: BleWriteMode;
  private flip180: boolean;
  private eraseFirst: boolean;
  private readonly controllerBaseUrl?: string;

  private turboCommitsSinceAck = 0;
  private rttHistory: number[] = [];
  private commitTimestamps: number[] = [];
  private lastCommitMs: number | null = null;
  private lastPackets = 0;
  private coalescedFrames = 0;
  private totalCommits = 0;
  private writeErrors = 0;
  private statusText = "Panel not connected";
  private statusKind: "" | "ok" | "warn" | "bad" = "";
  private ctrlState: ControllerState | null = null;

  private readonly onTelemetry?: (t: BleTelemetry) => void;
  private readonly onController?: (c: ControllerState | null) => void;

  constructor(opts: LedBleDriverOptions = {}) {
    this.brightness = Math.max(1, Math.min(100, Math.round(opts.brightness ?? 65)));
    this.writeMode = opts.writeMode ?? "reliable";
    this.flip180 = opts.flip180 ?? false;
    this.eraseFirst = opts.eraseFirst ?? false;
    this.controllerBaseUrl = opts.controllerBaseUrl?.replace(/\/+$/, "");
    this.onTelemetry = opts.onTelemetry;
    this.onController = opts.onController;
  }

  get isSupported(): boolean {
    return Boolean(getWebBluetooth());
  }

  get isConnected(): boolean {
    return this.connected;
  }

  getTelemetry(): BleTelemetry {
    const now = performance.now();
    this.commitTimestamps = this.commitTimestamps.filter((ts) => now - ts <= 2000);
    const sorted = [...this.rttHistory].sort((a, b) => a - b);

    let mismatched = 0;
    if (this.connected) {
      for (let i = 0; i < PANEL_PIXELS; i++) {
        if (((this.targetGrid[i] ?? 0) & 0xffffff) !== ((this.sentGrid[i] ?? 0) & 0xffffff)) {
          mismatched++;
        }
      }
    }

    return {
      connected: this.connected,
      deviceName: this.device?.name ?? null,
      statusText: this.statusText,
      statusKind: this.statusKind,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      lastCommitMs: this.lastCommitMs,
      lastPackets: this.lastPackets,
      fps: Math.round((this.commitTimestamps.length / 2) * 10) / 10,
      coalescedFrames: this.coalescedFrames,
      totalCommits: this.totalCommits,
      writeErrors: this.writeErrors,
      mismatchedPixels: mismatched,
    };
  }

  resetStats(): void {
    this.rttHistory = [];
    this.commitTimestamps = [];
    this.coalescedFrames = 0;
    this.totalCommits = 0;
    this.writeErrors = 0;
    this.lastCommitMs = null;
    this.lastPackets = 0;
    this.emitTelemetry();
  }

  private emitTelemetry(): void {
    this.onTelemetry?.(this.getTelemetry());
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private async postControllerBle(
    enabled: boolean,
    keepalive = false,
    ctrl: AbortController | null = null,
  ): Promise<ControllerState | null> {
    if (!this.controllerBaseUrl) return null;
    if (ctrl?.signal.aborted) return null;
    let localCtrl = ctrl;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (!keepalive) {
      localCtrl = localCtrl ?? new AbortController();
      timer = setTimeout(() => localCtrl?.abort(), 4000);
    }
    try {
      const res = await fetch(`${this.controllerBaseUrl}/ble/link`, {
        method: "POST",
        keepalive,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
        signal: localCtrl?.signal,
      });
      if (res.ok) return (await res.json()) as ControllerState;
    } catch {
      // Bridge may be offline or request aborted on pagehide; direct BLE still works
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (localCtrl && this.pauseAbort === localCtrl) {
        this.pauseAbort = null;
      }
    }
    return null;
  }

  /** Serialize bridge link toggles so pause and restore never arrive out of order. */
  setControllerBle(enabled: boolean, keepalive = false): Promise<ControllerState | null> {
    if (!this.controllerBaseUrl) return Promise.resolve(null);
    if (keepalive) {
      return this.postControllerBle(enabled, true);
    }
    const ctrl = !enabled ? new AbortController() : null;
    if (ctrl) {
      this.pauseAbort = ctrl;
    }
    const run = this.controllerOp.then(() => this.postControllerBle(enabled, false, ctrl));
    this.controllerOp = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async pollController(): Promise<ControllerState | null> {
    if (!this.controllerBaseUrl) return null;
    try {
      const res = await fetch(`${this.controllerBaseUrl}/status`, {
        cache: "no-store",
        signal: AbortSignal.timeout(3500),
      });
      this.ctrlState = res.ok ? ((await res.json()) as ControllerState) : null;
    } catch {
      this.ctrlState = null;
    }
    this.onController?.(this.ctrlState);
    return this.ctrlState;
  }

  async toggleConnection(initialBrightness = this.brightness): Promise<void> {
    if (this.connected || this.connecting) {
      await this.disconnect(true);
    } else {
      await this.connect(initialBrightness);
    }
  }

  async connect(initialBrightness = this.brightness): Promise<void> {
    const bluetooth = getWebBluetooth();
    if (!bluetooth) {
      this.statusKind = "bad";
      this.statusText = "Web Bluetooth requires a Chromium browser";
      this.emitTelemetry();
      return;
    }
    if (this.connected || this.connecting) {
      return;
    }

    const myToken = ++this.sessionToken;
    this.connecting = true;
    this.brightness = Math.max(1, Math.min(100, Math.round(initialBrightness)));

    // Fire optional ESP32 bridge pause without awaiting so Chromium keeps the user-gesture token
    let pausePromise: Promise<ControllerState | null> | null = null;
    if (this.controllerBaseUrl && (!this.ctrlState || this.ctrlState.bleEnabled !== false)) {
      this.didPauseController = true;
      pausePromise = this.setControllerBle(false);
    }

    this.statusKind = "warn";
    this.statusText = "Pick LED_BLE_... in browser";
    this.emitTelemetry();

    let openedDevice: BleDevice | null = null;

    try {
      const device = await bluetooth.requestDevice({
        filters: [{ namePrefix: "LED_BLE_" }],
        optionalServices: [SERVICE_UUID],
      });
      openedDevice = device;

      // Abort if disconnect() or a newer connect() superseded this attempt
      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }

      this.pendingDevice = device;

      // Wait for the optional ESP32 bridge to finish releasing BLE before opening GATT
      if (pausePromise) {
        await pausePromise;
        void this.pollController();
      }
      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }

      // Wait for any prior disconnect teardown to finish before opening GATT on the same device
      if (this.disconnectPromise) {
        await Promise.race([
          this.disconnectPromise.catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 500)),
        ]);
      }
      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }

      if (!device.gatt) {
        throw new Error("Selected device does not expose GATT");
      }

      device.addEventListener("gattserverdisconnected", this.handleGattDisconnected);
      this.statusKind = "warn";
      this.statusText = "Connecting...";
      this.emitTelemetry();

      const server = await device.gatt.connect();
      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }

      const service = await server.getPrimaryService(SERVICE_UUID);
      const char = await service.getCharacteristic(WRITE_UUID);
      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }

      // Initialize into clean DIY mode using reliable writes
      await char.writeValueWithResponse(cmdPower(true) as BufferSource);
      await char.writeValueWithResponse(cmdBrightness(this.brightness) as BufferSource);
      await char.writeValueWithResponse(cmdDiyMode(1) as BufferSource);

      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }

      this.device = device;
      this.pendingDevice = null;
      this.char = char;
      this.sentGrid.fill(0);
      this.needClear = false;
      this.pendingBrightness = null;
      this.consecutiveErrors = 0;
      this.connected = true;
      this.connecting = false;
      this.resetStats();

      this.statusKind = "ok";
      this.statusText = `Live (${device.name || "LED Panel"})`;
      this.emitTelemetry();

      this.schedulePump();
    } catch (err) {
      // Check session ownership BEFORE mutating shared state or touching a newer session's device
      if (this.sessionToken !== myToken) {
        this.abandon(openedDevice);
        return;
      }
      this.connecting = false;
      this.pendingDevice = null;
      this.cleanupOpenedDevice(openedDevice);
      this.device = null;
      this.char = null;
      this.connected = false;
      if (this.didPauseController) {
        await this.setControllerBle(true);
        if (this.sessionToken === myToken) {
          this.didPauseController = false;
          await this.pollController();
        }
      }
      const cancelled = err instanceof Error && err.name === "NotFoundError";
      this.statusKind = cancelled ? "" : "bad";
      this.statusText = cancelled
        ? "Panel not connected"
        : `Connect failed: ${err instanceof Error ? err.message : String(err)}`;
      this.emitTelemetry();
    }
  }

  /** Clean up a stale attempt's device only if a newer session does not own the same object. */
  private abandon(dev: BleDevice | null): void {
    if (!dev || dev === this.device || dev === this.pendingDevice) return;
    this.cleanupOpenedDevice(dev);
  }

  private cleanupOpenedDevice(device: BleDevice | null): void {
    if (!device) return;
    try {
      device.removeEventListener("gattserverdisconnected", this.handleGattDisconnected);
    } catch {
      // ignore
    }
    if (device.gatt?.connected) {
      try {
        device.gatt.disconnect();
      } catch {
        // ignore
      }
    }
  }

  async disconnect(restoreController = true): Promise<void> {
    const p = this.runDisconnect(restoreController).finally(() => {
      if (this.disconnectPromise === p) {
        this.disconnectPromise = null;
      }
    });
    this.disconnectPromise = p;
    return p;
  }

  private async runDisconnect(restoreController: boolean): Promise<void> {
    const myToken = ++this.sessionToken;
    this.connecting = false;
    this.clearRetryTimer();

    const dev = this.device;
    const pending = this.pendingDevice;
    const ch = this.char;
    const inflight = this.pumpPromise;
    const shouldRestoreBridge = this.didPauseController && restoreController;
    const handBackToBridge =
      Boolean(this.controllerBaseUrl) &&
      shouldRestoreBridge &&
      (!this.ctrlState?.panelName || dev?.name === this.ctrlState.panelName);

    this.connected = false;
    this.char = null;
    this.device = null;
    this.pendingDevice = null;
    this.needsSync = false;

    // Wait for any in-flight GATT write to settle before sending teardown commands
    let pumpSettled = true;
    if (inflight) {
      pumpSettled = false;
      await Promise.race([
        inflight.then(
          () => {
            pumpSettled = true;
          },
          () => {
            pumpSettled = true;
          },
        ),
        new Promise<void>((r) => setTimeout(r, 500)),
      ]);
    }

    // Only issue teardown writes if this disconnect is still current and the in-flight pump settled
    if (this.sessionToken === myToken && pumpSettled && ch && dev?.gatt?.connected) {
      const teardown = async (): Promise<void> => {
        if (this.sessionToken !== myToken) return;
        if (handBackToBridge) {
          await ch.writeValueWithResponse(cmdDiyMode(0) as BufferSource);
        } else {
          await ch.writeValueWithResponse(cmdDiyMode(1) as BufferSource);
          if (this.sessionToken !== myToken) return;
          await ch.writeValueWithResponse(cmdPower(false) as BufferSource);
        }
      };

      try {
        await teardown();
        await new Promise<void>((r) => setTimeout(r, 40));
      } catch {
        try {
          await new Promise<void>((r) => setTimeout(r, 60));
          await teardown();
        } catch {
          // ignore final teardown write errors
        }
      }
    }

    this.abandon(dev);
    if (pending && pending !== dev) {
      this.abandon(pending);
    }

    if (this.sessionToken !== myToken) {
      return;
    }

    this.sentGrid.fill(0);

    if (shouldRestoreBridge && this.didPauseController) {
      await this.setControllerBle(true);
      if (this.sessionToken === myToken) {
        this.didPauseController = false;
        await this.pollController();
      }
    }

    if (this.sessionToken !== myToken) {
      return;
    }

    this.statusKind = "";
    this.statusText = "Panel not connected";
    this.emitTelemetry();
  }

  handlePageHide(): void {
    if (this.didPauseController || this.pauseAbort) {
      this.didPauseController = false;
      this.pauseAbort?.abort();
      this.pauseAbort = null;
      void this.setControllerBle(true, true);
    }
  }

  setBrightness(level: number): void {
    this.brightness = Math.max(1, Math.min(100, Math.round(level)));
    if (this.connected) {
      this.pendingBrightness = this.brightness;
      this.schedulePump();
    }
  }

  setWriteMode(mode: BleWriteMode): void {
    this.writeMode = mode;
    this.resetStats();
  }

  setFlip180(flipped: boolean): void {
    if (this.flip180 === flipped) return;
    this.flip180 = flipped;
    if (this.connected) {
      this.needClear = true;
      this.schedulePump();
    }
  }

  setEraseFirst(eraseFirst: boolean): void {
    this.eraseFirst = eraseFirst;
  }

  requestHardwareClear(): void {
    if (this.connected) {
      this.needClear = true;
      this.schedulePump();
    }
  }

  /** Push a new 96x16 frame. Coalesces automatically if BLE is mid-write. */
  submitFrame(grid: Uint32Array): void {
    this.targetGrid.set(grid);
    if (!this.connected) return;
    if (this.activePumpToken === this.sessionToken && this.needsSync) {
      this.coalescedFrames++;
    }
    this.schedulePump();
  }

  private handleGattDisconnected = (ev: Event): void => {
    const target = ev.target as BleDevice | null;
    if (target && target !== this.device && target !== this.pendingDevice) {
      return;
    }
    if (!this.connected && !this.connecting) return;
    this.sessionToken++;
    this.connecting = false;
    this.connected = false;
    this.clearRetryTimer();
    this.cleanupOpenedDevice(this.device);
    if (this.pendingDevice && this.pendingDevice !== this.device) {
      this.cleanupOpenedDevice(this.pendingDevice);
    }
    this.char = null;
    this.device = null;
    this.pendingDevice = null;
    this.needsSync = false;
    if (this.didPauseController) {
      this.didPauseController = false;
      void this.setControllerBle(true).then(() => this.pollController());
    }
    this.statusKind = "warn";
    this.statusText = "Panel disconnected";
    this.emitTelemetry();
  };

  private async writeReliable(ch: BleGattCharacteristic, bytes: Uint8Array): Promise<void> {
    await ch.writeValueWithResponse(bytes as BufferSource);
  }

  private async writeFast(
    ch: BleGattCharacteristic,
    bytes: Uint8Array,
    pointCount: number,
  ): Promise<void> {
    if (typeof ch.writeValueWithoutResponse === "function") {
      await ch.writeValueWithoutResponse(bytes as BufferSource);
      // Scale pacing gap by packet size to keep macOS CoreBluetooth TX buffers healthy
      const delayMs = pointCount <= 12 ? 8 : pointCount <= 40 ? 10 : 12;
      await new Promise<void>((r) => setTimeout(r, delayMs));
    } else {
      await ch.writeValueWithResponse(bytes as BufferSource);
    }
  }

  private schedulePump(): void {
    if (!this.connected) return;
    this.clearRetryTimer();
    this.needsSync = true;
    const token = this.sessionToken;
    if (this.activePumpToken !== token) {
      const p = this.pump(token).finally(() => {
        if (this.pumpPromise === p) {
          this.pumpPromise = null;
        }
      });
      this.pumpPromise = p;
    }
  }

  private async pump(token: number): Promise<void> {
    if (this.activePumpToken === token) return;
    this.activePumpToken = token;
    let shouldRetry = false;

    try {
      while (
        this.connected &&
        this.sessionToken === token &&
        (this.needsSync || this.needClear || this.pendingBrightness !== null)
      ) {
        const ch = this.char;
        if (!ch) break;
        this.needsSync = false;

        if (this.pendingBrightness !== null) {
          const lvl = this.pendingBrightness;
          await this.writeReliable(ch, cmdBrightness(lvl));
          if (this.sessionToken !== token || !this.connected) break;
          if (this.pendingBrightness === lvl) {
            this.pendingBrightness = null;
          }
        }

        if (this.needClear) {
          await this.writeReliable(ch, cmdDiyMode(1));
          if (this.sessionToken !== token || !this.connected) break;
          this.needClear = false;
          this.sentGrid.fill(0);
        }

        const packets = diffGridsToPackets(this.targetGrid, this.sentGrid, {
          flip180: this.flip180,
          eraseFirst: this.eraseFirst,
        });
        // Continue so pending brightness or clear queued during an await still drains
        if (packets.length === 0) {
          this.consecutiveErrors = 0;
          continue;
        }

        const t0 = performance.now();
        const totalChangedPx = packets.reduce((sum, p) => sum + p.indices.length, 0);
        // Large repaints (>10 packets or >240 changed pixels) always use strict ACK
        const smallDelta = packets.length <= 10 && totalChangedPx <= 240;
        const useTurbo = this.writeMode === "turbo" && smallDelta;
        const useHybrid = this.writeMode === "hybrid" && smallDelta;
        // Fire an ACK barrier on every 8th commit in turbo mode
        const needTurboBarrier = useTurbo && this.turboCommitsSinceAck >= 7;
        if (needTurboBarrier || !useTurbo) {
          this.turboCommitsSinceAck = 0;
        } else {
          this.turboCommitsSinceAck++;
        }

        let aborted = false;
        for (let i = 0; i < packets.length; i++) {
          if (!this.connected || this.sessionToken !== token) {
            aborted = true;
            break;
          }
          const pkt = packets[i];
          if (!pkt) continue;
          const isLast = i === packets.length - 1;
          // Always ACK black erasures (color === 0) to prevent stuck ghost pixels
          const isErasure = pkt.color === 0;
          if (!isErasure && useTurbo && (!isLast || !needTurboBarrier)) {
            await this.writeFast(ch, pkt.bytes, pkt.indices.length);
          } else if (!isErasure && useHybrid && !isLast) {
            await this.writeFast(ch, pkt.bytes, pkt.indices.length);
          } else {
            await this.writeReliable(ch, pkt.bytes);
          }
          if (!this.connected || this.sessionToken !== token) {
            aborted = true;
            break;
          }
          for (const idx of pkt.indices) {
            this.sentGrid[idx] = pkt.color;
          }
        }

        if (aborted || !this.connected || this.sessionToken !== token) break;

        this.consecutiveErrors = 0;
        const elapsed = performance.now() - t0;
        this.lastCommitMs = Math.round(elapsed);
        this.lastPackets = packets.length;
        this.totalCommits++;
        this.rttHistory.push(elapsed);
        if (this.rttHistory.length > 120) this.rttHistory.shift();
        this.commitTimestamps.push(performance.now());
        this.emitTelemetry();
      }
    } catch {
      if (this.connected && this.sessionToken === token) {
        this.writeErrors++;
        this.consecutiveErrors++;
        this.needsSync = true;
        shouldRetry = this.consecutiveErrors <= MAX_CONSECUTIVE_RETRIES;
        this.emitTelemetry();
      }
    } finally {
      if (this.activePumpToken === token) {
        this.activePumpToken = null;
      }
      if (this.sessionToken === token && shouldRetry && this.connected) {
        this.clearRetryTimer();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.connected && this.sessionToken === token) {
            this.schedulePump();
          }
        }, RETRY_DELAY_MS);
      }
    }
  }
}
