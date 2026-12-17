import { deflateSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";

const SIZE = 128;
const BG = [23, 24, 28]; // near-black panel
const ACCENT = [47, 107, 255]; // --accent
const LIGHT = [236, 236, 240];

// Rounded-rect helper: 1 inside, 0 outside.
function insideRounded(x, y, r) {
  const m = 6; // margin
  const w = SIZE - m * 2;
  const rad = 26;
  if (x < m || y < m || x >= m + w || y >= m + w) return false;
  const cx = Math.max(m + rad, Math.min(x, m + w - rad));
  const cy = Math.max(m + rad, Math.min(y, m + w - rad));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= rad * rad || (x >= m + rad && x < m + w - rad) || (y >= m + rad && y < m + w - rad);
}

// The OmniBrowse mark: an "eye" — a ring with a filled lens and a small notch
// arm, reading as the browser's tool surface.
function insideRing(x, y) {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const dx = x - cx;
  const dy = y - cy;
  const d = Math.sqrt(dx * dx + dy * dy);
  return d >= 30 && d <= 44;
}
function insideLens(x, y) {
  const dx = x - SIZE / 2;
  const dy = y - SIZE / 2;
  return dx * dx + dy * dy <= 18 * 18;
}

// 1x supersampled alpha per channel.
const px = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    const i = (y * SIZE + x) * 4;
    if (!insideRounded(x, y, 0)) {
      px[i + 3] = 0;
      continue;
    }
    const base = insideRing(x, y) ? ACCENT : BG;
    const lens = insideLens(x, y) ? LIGHT : null;
    const c = lens ?? base;
    px[i] = c[0];
    px[i + 1] = c[1];
    px[i + 2] = c[2];
    px[i + 3] = 255;
  }
}

// Encode a PNG (RGBA, no interlace).
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xffffffff ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // color type RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

// Each scanline is prefixed with a filter byte (0).
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0;
  px.subarray(y * SIZE * 4, (y + 1) * SIZE * 4).copy(raw, y * (SIZE * 4 + 1) + 1);
}
const idat = deflateSync(raw, { level: 9 });

const png = Buffer.concat([signature, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);

const target = process.argv[2] ?? "src/icons/icon-128.png";
writeFileSync(target, png);
console.log(`wrote ${target} (${png.length} bytes)`);

// Sanity: re-read and confirm the PNG signature.
const back = readFileSync(target);
console.log("signature ok:", back.slice(0, 8).toString("hex") === "89504e470d0a1a0a");
