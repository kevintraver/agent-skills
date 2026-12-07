# Scaling beyond BLE: HUB75, DDP, and outdoor hardware

Use 96x16 iPixel Color BLE panels for quick desk prototypes, single-panel signage, and lightweight interactive apps. Move off BLE once a project needs true 60 FPS content, smooth near-black dimming, 3 or more synchronized panels, or outdoor durability.

## Hardware family comparison

| Factor | 96x16 iPixel BLE panel | Flexible WS2812B or WS2815 matrix | Indoor HUB75 (`P3` or `P4`, `64x32`) | Outdoor IP65 HUB75 (`P5` or `P6`, `64x32`) | IP67 Pixel Bars (`12V` or `24V`) |
| --- | --- | --- | --- | --- | --- |
| Typical size | `59.5 x 12 cm` (~6.2 mm horizontal pitch) | `16 x 16 cm` (`16x16`) or `32 x 8 cm` (`32x8`) | P3: `19.2 x 9.6 cm`; P4: `25.6 x 12.8 cm` | P5: `32 x 16 cm`; P6: `38.4 x 19.2 cm` | `100 cm` rigid bar (30 to 60 px per m) |
| 60 FPS content | No (~10 to 15 FPS) | Yes, up to ~550 LEDs per data pin | Yes (measure end-to-end on target chain) | Yes (measure end-to-end on target chain) | Yes, up to ~550 LEDs per pin |
| PWM refresh rate | Low (visible camera banding) | 400 Hz to 2 kHz | High (1,920 Hz+ via receiver card) | High (1,920 Hz+ via receiver card) | 400 Hz to 2 kHz |
| Low-end dimming | Poor (`R+G+B > 30` floor) | Good (8-bit, mild low-end stepping) | Excellent (12 to 16-bit PWM via receiver card) | Excellent | Good |
| Multi-panel sync | Poor (1 BLE link per panel; 2 to 3 max per host) | Strong (WLED + Ethernet ESP32) | Excellent (FPP + Colorlight 5A-75B) | Excellent (FPP + Colorlight 5A-75B) | Excellent (QuinLED Dig-Quad + Ethernet) |
| Weather and dust | Fragile indoor PCB | Fragile unless enclosed | Fragile indoor front; needs acrylic cover | Silicone-potted IP65 front (gasket rear cavity) | IP67 aluminum + frosted tube |
| Rough cost | ~$25 to $45 | ~$12 to $25 | ~$15 to $25 | ~$25 to $40 | ~$25 to $45 per 1 m bar |

## Unify software output on DDP over Ethernet

Separate **content frame rate** (for example 60 FPS animation updates, which you should measure end-to-end on your actual chain) from **panel scan refresh rate** (1,920 Hz+ PWM driven by the HUB75 receiver card to eliminate camera flicker).

Keep the signal path straight when planning hardware:

- **Addressable LEDs (WLED):** Your sender streams **DDP over UDP** directly to an Ethernet ESP32 running WLED (such as a QuinLED Dig-Quad).
- **HUB75 matrices (FPP + Colorlight 5A-75B):** Stock Colorlight 5A-75B cards do **not** speak IP or UDP DDP. They accept raw Layer-2 Gigabit Ethernet frames. Run **Falcon Player (FPP)** on a Raspberry Pi (or Linux host with a dedicated Gigabit NIC): your sender streams **UDP DDP** to FPP, and FPP drives the Colorlight 5A-75B over raw Layer-2 Ethernet.
- **Browser renderers need a local UDP sender:** Browsers cannot emit raw UDP packets directly. Stream frames from the browser over localhost WebSocket to a tiny local Node or Python bridge that packs and sends UDP DDP packets.

Design your app's renderer around a transport-agnostic RGB framebuffer (`Uint32Array` or `Uint8Array`):

- Prototype against a 2D or 3D browser simulator or a single iPixel BLE panel during early development.
- Swap the output driver to the local DDP bridge when moving to multi-panel HUB75 or WLED hardware without rewriting rendering or game logic.

## Practical installation engineering notes

- **Desk prototype BOM (~$100 to $150):** 3x indoor `P4` `64x32` HUB75 panels, 1x Colorlight 5A-75B receiver card, 1x Raspberry Pi 4B running FPP (dedicated Ethernet link to the 5A-75B, receiving DDP over LAN), and 1x 5 V 20 A Mean Well PSU. This exercises the exact same 60 FPS DDP pipeline used at scale.
- **Outdoor and desert durability:** Use outdoor IP65 `P5` `64x32` HUB75 modules mounted via M4 brass inserts onto 2020 or 4040 aluminum extrusion. Front faces are silicone-potted and reach 5,000+ nits (throttle to 15 to 30% at night to cut heat and power by ~70%). Enclose and gasket the rear HUB75 ribbon cavity against dust.
- **Mirror prisms and diffusers:** Never use glass mirrors outdoors. Use extruded or front-surface acrylic mirrors (or two-way mirror film on polycarbonate). Placing 30 to 40% transmission smoked "LED Black" acrylic in front of indoor panels hides raw PCBs in daylight and raises contrast.
- **Polygonal rings over curved flexible rings:** For 360-degree installations, build a 10- or 12-sided polygon of flat rigid HUB75 tiles instead of bending flexible matrices. Individual tiles are brighter, sturdier, and easier to swap on-site.
- **Power and connectors:** Distribute 120 V AC to local AC-to-5 V Mean Well PSUs, or distribute 24 V DC to local 24 V-to-5 V DC/DC buck converters mounted within 1 to 2 m of the panels (never run long high-current 5 V cables). Avoid Dupont jumpers and micro-USB outdoors; use WAGO 221 lever nuts inside sealed NEMA or Pelican boxes with xConnect, PowerCON, or waterproof RJ45 glands.
- **Battery vs shore power:** If running on a 12 V or 24 V LiFePO4 battery and solar bank, budget dimming carefully and avoid high-idle `WS2815` strips.
