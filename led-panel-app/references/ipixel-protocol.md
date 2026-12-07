# iPixel Color 96x16 BLE protocol reference

Verified against physical 96x16 flexible RGB LED panels (`LED_BLE_*`, iPixel Color, Vivid LED, FEIWIMI, and B.K. Light family) and cross-checked with public reverse-engineering sources.

## Sources

- [chameleonbr/LED_UNION iPixel protocol documentation](https://github.com/chameleonbr/LED_UNION/blob/main/docs/protocol/ipixel.md) (iPixel Color 3.8.1 decompilation)
- [lucagoc/pypixelcolor](https://github.com/lucagoc/pypixelcolor) (Python BLE client and command reference)
- [cagcoach/ha-ipixel-color protocol notes](https://github.com/cagcoach/ha-ipixel-color/blob/main/iPIXEL-Protocol-Documentation.md)

## BLE identity and GATT services

| Item | Value |
| --- | --- |
| Protocol family | `iPixel Color` (not `iDotMatrix`) |
| Physical build and power | Thin flexible silicone strip; 5 V over USB-C (power only, no USB data); ~5 W typical, ~15 W max estimate |
| Radio and pairing | BLE only (no Wi-Fi); Zhuhai Jieli (JL) BLE SoC; no standard `0x180a` Device Information service; no OS pairing or password; BLE name cannot be changed; stops advertising while any central is connected |
| Display service UUID | `000000fa-0000-1000-8000-00805f9b34fb` |
| Write characteristic (`fa02`) | `0000fa02-0000-1000-8000-00805f9b34fb` (supports write and write-without-response) |
| Notify characteristic (`fa03`) | `0000fa03-0000-1000-8000-00805f9b34fb` |
| Vendor OTA service | `0000ae00-0000-1000-8000-00805f9b34fb` (`ae01` write-without-response, `ae02` notify) |
| Advertisement name | `LED_BLE_<8 hex chars>` |
| Manufacturer ad data | Company ID `0x5452`, payload `00 72 00 01 07 01` (`data[1] == 0x72` fallback scan marker) |

## Framing convention

Every command starts with a 2-byte little-endian total packet length (`len_lo len_hi`, including those 2 length bytes) followed by a 2-byte command opcode (`op0 op1`).

## Startup handshake

The official app sends three frames after connecting:

1. **Time sync and device info:** `08 00 01 80 <HH> <MM> <SS> 00`
   - Example reply: `0b 00 01 80 84 31 22 00 00 01 00`
   - Byte `[4] = 0x84` identifies a 96x16 panel. Byte `[10] = 0x00` means unlocked.
2. **MCU and Wi-Fi version query:** `04 00 05 80`
   - Reply: `08 00 05 80 <mcu_major> <mcu_minor> <wifi_major> <wifi_minor>`.
   - Do not read firmware version from `08 00 01 80`.
3. **Day-of-week sync:** `05 00 12 80 <dow>` (`1` to `7`).
   - Required if you rely on on-panel schedules (`09 00 11 80`).

## Verified command table

| Command | Bytes (hex) | Notes |
| --- | --- | --- |
| Screen power | `05 00 07 01 <1 or 0>` | `1` turns on (shows baked-in `"LED"` boot logo until content arrives); `0` turns off |
| Brightness | `05 00 04 80 <level>` | `level` in `1..100` (`0x01..0x64`) |
| Orientation | `05 00 06 80 <orient>` | `0..3`; for live `05 01` streaming, prefer transforming coordinates in software via `flip180` |
| Exit current mode | `04 00 01 01` | Leaves active mode without erasing slots |
| DIY mode | `05 00 04 01 <mode>` | `0` = exit and restore previous; `1` = enter and clear; `2` = exit and keep shown; `3` = enter without clearing |
| DIY pixel batch | `<len_lo> <len_hi> 05 01 <opt> <R> <G> <B> <x0> <y0> ...` | No CRC. `opt`: `0` normal, `1` H-mirror, `2` V-mirror, `3` shift, `4` erase. Protocol allows up to 123 points; cap at **80 points** (`168 B`) on macOS (`MTU - 3 = 182 B`) |
| Raw live RGB frame | `<len_lo> <len_hi> 00 00 <opt> <frameSize u32 LE> <RGB...>` | No CRC, no slot. `4,608 B` payload (`96 * 16 * 3`). Documented in protocol sources, untested in browser streaming apps |
| Clock mode | `0B 00 06 01 <style> <24h> <showDate> <year> <month> <day> <dow>` | Valid styles on 96x16: `1..8`. Style `0` is ignored |
| On or off schedule | `09 00 11 80 <on:1 or off:0> <slot> <days_mask> <hour> <min>` | `days_mask` bits: `0x01` set, Mon `0x02`..Fri `0x20`, Sun `0x40`, Sat `0x80` (`0xFF` daily). Expected ACK: `05 00 11 80 01` or `00` (some units send no reply) |
| Countdown timer | `07 00 0D 80 <flag> <min> <sec>` | Distinct from stopwatch |
| Show slot or playlist | `<len_lo> <len_hi> 08 80 <n> 00 <slot1> [slot2 ...]` | `len = 6 + n`. Plays one slot (`n = 1`) or auto-cycles multiple slots (`n > 1`) even after BLE disconnects |
| Delete specific slots | `<len_lo> <len_hi> 02 01 <n_lo> <n_hi> <slot1> ...` | `len = 6 + n`. Single slot example: `07 00 02 01 01 00 <slot>` |
| **Delete ALL saved slots** | `04 00 03 80` | **Destructive.** Wipes every stored flash slot (`deleteAllData`). Never use to blank the screen |

## Media uploads, window framing, and ACKs

PNG (`02 00`), GIF (`03 00`), and text (`00 01`) uploads split the payload into windows (4,096 B per window for `0x84` 96x16 panels in the official app). Each window carries a **15-byte header** followed by that window's slice of the file bytes:

```text
<win_len u16 LE> <type0> <type1> <option> <total_size u32 LE> <crc32 u32 LE> <subtype> <save_slot> <window_bytes...>
```

- `win_len`: `15 + window_bytes.length` (2-byte little-endian).
- `type0 type1`: `02 00` for 24-bit RGB PNG, `03 00` for GIF.
- `option`: `0x00` for the first window, `0x02` for continuation windows.
- `total_size`: total byte length of the complete file (4-byte little-endian).
- `crc32`: standard IEEE CRC32 computed over the complete file bytes (4-byte little-endian).
- `subtype` (offset 13): `0x00` for PNG (`02 00`), `0x02` for GIF (`03 00`).
- `save_slot`: `0` plays live without saving; `1..9` saves into flash.
- See the [LED_UNION window scheme specification](https://github.com/chameleonbr/LED_UNION/blob/main/docs/protocol/ipixel.md#content-frames-image-gif-text-template-the-window-scheme) for text and template header variants, or use `pypixelcolor` as a reference client (noting the ACK `00` bug below).

### Chunking, MTU limits, and ACK sequence

1. Enable notifications on `fa03` before sending the first window.
2. Split each window frame into chunks no larger than **`MTU - 3`** bytes (`182 B` on macOS CoreBluetooth with a `185 B` ATT MTU; `244 B` to `509 B` only on stacks that negotiate a larger MTU such as Android, Linux, or ESP32). Using `writeWithoutResponse` for chunks inside a window speeds uploads by 3 to 4x while keeping per-window ACK gating on `fa03`.
3. Wait for a 5-byte notification on `fa03` (`05 00 <type0> <type1> <status>`) after each window:
   - `0x01`: window accepted; send the next window.
   - `0x03`: upload complete and stored.
   - `0x02`: out of flash space; abort immediately.
   - `0x00`: CRC or format error; **abort immediately**. Note that some versions of `pypixelcolor` mistakenly treat `0x00` as continue.

### Slot quirks on tested 96x16 hardware

- **Keep saved slots within `1..9`.** The protocol addresses slots `1..100` with no query to list slots, so the client tracks slot assignments. On tested 96x16 hardware, uploads to slots `11` and `12` silently failed to play (slot `10` unconfirmed).
- **Live slot-0 override.** Sending a live GIF to slot `0` can override subsequent `show_slot` commands until you re-upload into a saved slot.

## Text and rhythm notes

- **Text glyphs:** Rendered client-side as 8x16 bitmaps (GNU Unifont matches `pypixelcolor`), so 12 characters fill the 96 px width. Effects: `0` static, `1` scroll left, `2` scroll right, `5` blink, `6` fade, `7` snowflake, `8` laser.
- **Rhythm mode:** Sends no ACKs. Spectrum frame `10 00 01 02 <style> <b0..b10>` clamps each band to `1..15` in the official app. Level command is `06 00 00 02 <level 0..7> <mode 0 or 1>`.

## Confirmed unsupported on 96x16 hardware

Do not build features around these commands on 96x16 panels:

- Clock style `0` (leaves the prior message on screen)
- Stopwatch (`05 00 09 80`)
- Scoreboard (`08 00 0A 80`)
- Vertical text scroll up (`3`) and scroll down (`4`)
- Built-in combined clock plus weather or text mode (render custom text or a 96x16 image instead)
