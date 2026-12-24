// Generates the Windows notification-area icon, build/tray/tray.ico, from build/icon.png (the app icon:
// the cyan mark on its dark tile). One .ico with every size Windows asks for at 100–300 % scaling
// (16, 20, 24, 32, 40, 48, 64 px); Electron loads the one matching the tray's DPI from the file. The full-
// colour tile is readable on light and dark taskbars alike (a white or black glyph alone disappears on
// one of them). Run after changing the logo:  node scripts/gen-tray-icon.mjs
// Uses only pngjs (already in node_modules); the .ico is committed, so builds don't run this.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SIZES = [16, 20, 24, 32, 40, 48, 64];

const src = PNG.sync.read(readFileSync(join(root, "build", "icon.png")));
const { width: W, height: H, data } = src;
const px = (x, y) => (y * W + x) * 4;

// The mark: bright green channel (the tile behind it is near-black navy).
let x0 = W, y0 = H, x1 = -1, y1 = -1;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  if (data[px(x, y) + 1] > 90) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
}
if (x1 < 0) throw new Error("no mark found in build/icon.png");
// A square around it with a small margin (the app icon's wide margin wastes a 16 px icon), on a rounded tile.
const side = Math.min(W, H, Math.round(Math.max(x1 - x0, y1 - y0) * 1.16));
const cx = Math.round((x0 + x1) / 2), cy = Math.round((y0 + y1) / 2);
const ox = Math.max(0, Math.min(W - side, cx - Math.floor(side / 2)));
const oy = Math.max(0, Math.min(H - side, cy - Math.floor(side / 2)));
const radius = side * 0.22;

// Premultiplied RGBA of the tile at full resolution (rounded corners cut out).
const tile = new Float64Array(side * side * 4);
for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
  const dx = Math.max(radius - (x + 0.5), 0, x + 0.5 - (side - radius));
  const dy = Math.max(radius - (y + 0.5), 0, y + 0.5 - (side - radius));
  const a = Math.max(0, Math.min(1, radius + 0.5 - Math.hypot(dx, dy)));
  const s = px(ox + x, oy + y), d = (y * side + x) * 4;
  tile[d] = data[s] * a; tile[d + 1] = data[s + 1] * a; tile[d + 2] = data[s + 2] * a; tile[d + 3] = 255 * a;
}

/** Area-average downscale (exact box filter with fractional coverage), back to straight alpha. */
function downscale(n) {
  const out = Buffer.alloc(n * n * 4);
  const f = side / n;
  for (let ty = 0; ty < n; ty++) for (let tx = 0; tx < n; tx++) {
    const sx0 = tx * f, sx1 = sx0 + f, sy0 = ty * f, sy1 = sy0 + f;
    const acc = [0, 0, 0, 0];
    let total = 0;
    for (let y = Math.floor(sy0); y < Math.ceil(sy1); y++) {
      const wy = Math.min(sy1, y + 1) - Math.max(sy0, y);
      for (let x = Math.floor(sx0); x < Math.ceil(sx1); x++) {
        const w = wy * (Math.min(sx1, x + 1) - Math.max(sx0, x));
        const d = (y * side + x) * 4;
        for (let c = 0; c < 4; c++) acc[c] += tile[d + c] * w;
        total += w;
      }
    }
    const a = acc[3] / total, o = (ty * n + tx) * 4;
    for (let c = 0; c < 3; c++) out[o + c] = a > 0 ? Math.round(Math.min(255, (acc[c] / total) * (255 / a))) : 0;
    out[o + 3] = Math.round(a);
  }
  return out;
}

/** One ICO image as a 32-bit DIB (BGRA rows bottom-up + an AND mask) — what every Windows icon API reads. */
function dib(n, rgba) {
  const maskRow = Math.ceil(n / 32) * 4;
  const buf = Buffer.alloc(40 + n * n * 4 + maskRow * n);
  buf.writeUInt32LE(40, 0); buf.writeInt32LE(n, 4); buf.writeInt32LE(n * 2, 8);
  buf.writeUInt16LE(1, 12); buf.writeUInt16LE(32, 14); buf.writeUInt32LE(n * n * 4 + maskRow * n, 20);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const s = (y * n + x) * 4, d = 40 + ((n - 1 - y) * n + x) * 4;
    buf[d] = rgba[s + 2]; buf[d + 1] = rgba[s + 1]; buf[d + 2] = rgba[s]; buf[d + 3] = rgba[s + 3];
    if (rgba[s + 3] === 0) { const m = 40 + n * n * 4 + (n - 1 - y) * maskRow + (x >> 3); buf[m] |= 0x80 >> (x & 7); }
  }
  return buf;
}

const images = SIZES.map((n) => dib(n, downscale(n)));
const header = Buffer.alloc(6 + 16 * images.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
let offset = header.length;
images.forEach((img, i) => {
  const e = 6 + 16 * i, n = SIZES[i];
  header[e] = n >= 256 ? 0 : n; header[e + 1] = n >= 256 ? 0 : n; header[e + 2] = 0; header[e + 3] = 0;
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(img.length, e + 8); header.writeUInt32LE(offset, e + 12);
  offset += img.length;
});
const out = join(root, "build", "tray", "tray.ico");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([header, ...images]));
console.log(`tray icon → ${out} (${SIZES.join(", ")} px)`);
