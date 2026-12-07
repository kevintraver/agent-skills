export const PANEL_W = 96;
export const PANEL_H = 16;
export const PANEL_PIXELS = PANEL_W * PANEL_H;

export const SERVICE_UUID = "000000fa-0000-1000-8000-00805f9b34fb";
export const WRITE_UUID = "0000fa02-0000-1000-8000-00805f9b34fb";
export const NOTIFY_UUID = "0000fa03-0000-1000-8000-00805f9b34fb";

/** 8-byte header + 80 * 2 = 168 B, safely under macOS 182 B ATT write limit (185 B MTU - 3). */
export const MAX_POINTS_PER_PKT = 80;

/** Sums <= 24 are crushed to black by standard GIF loaders; keep visible colors >= 31. */
export const DEFAULT_CRUSH_THRESHOLD = 24;
export const MIN_VISIBLE_RGB_SUM = 31;

export function cmdPower(on: boolean): Uint8Array {
  return Uint8Array.from([5, 0, 7, 1, on ? 1 : 0]);
}

export function cmdBrightness(level: number): Uint8Array {
  const clamped = Math.max(1, Math.min(100, Math.round(level)));
  return Uint8Array.from([5, 0, 4, 0x80, clamped]);
}

/**
 * DIY mode control:
 * 0 = exit and restore previous mode
 * 1 = enter and clear screen
 * 2 = exit and keep current pixels
 * 3 = enter without clearing
 */
export function cmdDiyMode(mode: 0 | 1 | 2 | 3): Uint8Array {
  return Uint8Array.from([5, 0, 4, 1, mode]);
}

export interface PixelPacket {
  color: number;
  indices: number[];
  bytes: Uint8Array;
}

export interface DiffOptions {
  /** Rotate physical coordinates 180 degrees when panel is mounted upside-down. */
  flip180?: boolean;
  /**
   * When false (default), paint new non-black pixels before erasing stale ones
   * to avoid dark-blink flicker on thin 1px sprites.
   * When true, emit black erasures first (useful for fixed-geometry key or bar layouts).
   */
  eraseFirst?: boolean;
}

export function packRgb(r: number, g: number, b: number): number {
  const cr = Math.max(0, Math.min(255, Math.round(r)));
  const cg = Math.max(0, Math.min(255, Math.round(g)));
  const cb = Math.max(0, Math.min(255, Math.round(b)));
  return ((cr << 16) | (cg << 8) | cb) >>> 0;
}

export function unpackRgb(packed: number): [number, number, number] {
  return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255];
}

/**
 * Enforce the iPixel brightness floor: crush sums <= crushThreshold (default 24) to black,
 * and lift intermediate sums (25..30) up to MIN_VISIBLE_RGB_SUM (31).
 */
export function enforceBrightnessFloor(
  packed: number,
  crushThreshold = DEFAULT_CRUSH_THRESHOLD,
): number {
  const rgb = packed & 0xffffff;
  if (rgb === 0) return 0;
  const [r, g, b] = unpackRgb(rgb);
  const sum = r + g + b;
  if (sum <= crushThreshold) return 0;
  if (sum >= MIN_VISIBLE_RGB_SUM) return rgb;
  const scale = MIN_VISIBLE_RGB_SUM / sum;
  return packRgb(
    Math.ceil(r * scale),
    Math.ceil(g * scale),
    Math.ceil(b * scale),
  );
}

export function buildPixelPackets(
  indices: number[],
  packedColor: number,
  flip180 = false,
): PixelPacket[] {
  const rgb = packedColor & 0xffffff;
  const [r, g, b] = unpackRgb(rgb);
  const packets: PixelPacket[] = [];

  for (let i = 0; i < indices.length; i += MAX_POINTS_PER_PKT) {
    const slice = indices.slice(i, i + MAX_POINTS_PER_PKT);
    const len = 8 + slice.length * 2;
    const bytes = new Uint8Array(len);
    bytes[0] = len & 0xff;
    bytes[1] = (len >> 8) & 0xff;
    bytes[2] = 0x05;
    bytes[3] = 0x01;
    bytes[4] = 0x00;
    bytes[5] = r;
    bytes[6] = g;
    bytes[7] = b;
    for (let k = 0; k < slice.length; k++) {
      const idx = slice[k];
      if (idx === undefined) continue;
      const x = idx % PANEL_W;
      const y = (idx / PANEL_W) | 0;
      bytes[8 + k * 2] = flip180 ? PANEL_W - 1 - x : x;
      bytes[9 + k * 2] = flip180 ? PANEL_H - 1 - y : y;
    }
    packets.push({ color: rgb, indices: slice, bytes });
  }

  return packets;
}

/**
 * Compute minimal color-batched `05 01` packets to transform `sent` into `target`.
 */
export function diffGridsToPackets(
  target: Uint32Array,
  sent: Uint32Array,
  opts: DiffOptions = {},
): PixelPacket[] {
  const flip180 = opts.flip180 ?? false;
  const eraseFirst = opts.eraseFirst ?? false;
  const groups = new Map<number, number[]>();

  for (let i = 0; i < PANEL_PIXELS; i++) {
    const want = (target[i] ?? 0) & 0xffffff;
    const have = (sent[i] ?? 0) & 0xffffff;
    if (want !== have) {
      let list = groups.get(want);
      if (!list) {
        list = [];
        groups.set(want, list);
      }
      list.push(i);
    }
  }

  if (groups.size === 0) return [];

  const orderedColors: number[] = [];
  if (eraseFirst && groups.has(0)) {
    orderedColors.push(0);
  }
  for (const c of groups.keys()) {
    if (c !== 0) orderedColors.push(c);
  }
  if (!eraseFirst && groups.has(0)) {
    orderedColors.push(0);
  }

  const packets: PixelPacket[] = [];
  for (const color of orderedColors) {
    const indices = groups.get(color);
    if (indices) {
      packets.push(...buildPixelPackets(indices, color, flip180));
    }
  }
  return packets;
}
