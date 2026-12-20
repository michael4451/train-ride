// Draws the app icon (rails curving to the horizon + progress dot) into PNGs, no dependencies.
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'icons');
fs.mkdirSync(OUT, { recursive: true });

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel(x / size, y / size, 1 / size);
      raw.set([r, g, b, 255], y * (size * 4 + 1) + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const clamp = t => Math.max(0, Math.min(1, t));

function pixel(u, v, px) {
  // background gradient
  let col = mix([13, 17, 23], [22, 40, 30], v);
  const aa = d => clamp(0.5 - d / (px * 1.2));       // anti-aliased coverage of a distance
  // two rails converging toward the top (perspective)
  const horizon = 0.22, bottom = 0.92;
  if (v > horizon - 0.02 && v < bottom + 0.05) {
    const t = clamp((v - horizon) / (bottom - horizon));
    const half = 0.03 + 0.27 * t;
    const w = 0.008 + 0.022 * t;
    for (const s of [-1, 1]) {
      const d = Math.abs(u - (0.5 + s * half)) - w / 2;
      col = mix(col, [230, 237, 243], aa(d) * clamp((v - horizon) * 30));
    }
    // sleepers
    const z = 1 / (0.15 + t);                        // perspective spacing
    const f = (z * 3) % 1;
    if (Math.abs(u - 0.5) < half + w && f < 0.18 * (0.4 + t)) col = mix(col, [110, 118, 129], 0.55);
  }
  // green progress bar at the bottom
  const by = 0.12 * 0 + 0.86;
  void by;
  // green dot on the track
  const dx = u - 0.5, dy = v - 0.6;
  const d = Math.hypot(dx, dy) - 0.1;
  col = mix(col, [63, 185, 80], aa(d));
  const ring = Math.abs(Math.hypot(dx, dy) - 0.1) - 0.012;
  col = mix(col, [255, 255, 255], aa(ring));
  return col;
}

for (const s of [180, 192, 512]) fs.writeFileSync(path.join(OUT, `icon-${s}.png`), png(s, pixel));
console.log('icons written to', OUT);
