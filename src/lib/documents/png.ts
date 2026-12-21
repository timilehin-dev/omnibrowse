/**
 * Dependency-free PNG read/encode used to stitch scanned PDF pages into one
 * image. Chrome's screenshots are 8-bit, non-interlaced PNGs; the decoder
 * covers those plus palette/greyscale variants, and falls back to the first
 * page when a stream is anything more exotic.
 */

import { base64ToBytes, bytesToBase64 } from "../bytes";

export type PngImage = { width: number; height: number; rgba: Uint8Array };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_STITCH_PIXELS = 32_000_000;
const SEPARATOR_RGBA = [210, 210, 210, 255];

function dataUrlBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("Not a data URL.");
  return base64ToBytes(dataUrl.slice(comma + 1));
}

function hasSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  return PNG_SIGNATURE.every((value, index) => bytes[index] === value);
}

function typeAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
}

/** Read width/height from the IHDR without inflating the pixel data. */
export function pngInfo(dataUrl: string): { width: number; height: number } | null {
  try {
    const bytes = dataUrlBytes(dataUrl);
    if (!hasSignature(bytes) || bytes.length < 24 || typeAt(bytes, 12) !== "IHDR") return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  } catch {
    return null;
  }
}

type DecodedPng = {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  palette?: Uint8Array;
  transparency?: Uint8Array;
  data: Uint8Array[];
};

function parseChunks(bytes: Uint8Array): DecodedPng {
  if (!hasSignature(bytes)) throw new Error("Not a PNG.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  const data: Uint8Array[] = [];

  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = view.getUint32(offset);
    const type = typeAt(bytes, offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length) break;
    if (type === "IHDR" && length >= 13) {
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      bitDepth = bytes[start + 8] ?? 0;
      colorType = bytes[start + 9] ?? -1;
      interlace = bytes[start + 12] ?? 0;
    } else if (type === "PLTE") {
      palette = bytes.slice(start, end);
    } else if (type === "tRNS") {
      transparency = bytes.slice(start, end);
    } else if (type === "IDAT") {
      data.push(bytes.slice(start, end));
    } else if (type === "IEND") {
      break;
    }
    offset = end + 4;
  }

  if (!width || !height || colorType < 0) throw new Error("PNG has no usable header.");
  return { width, height, bitDepth, colorType, interlace, palette, transparency, data };
}

async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(raw: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error("PNG pixel data is truncated.");
  const out = new Uint8Array(height * stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor] ?? 0;
    cursor += 1;
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let i = 0; i < stride; i += 1) {
      const value = raw[cursor + i] ?? 0;
      const left = i >= channels ? out[rowStart + i - channels] ?? 0 : 0;
      const above = y > 0 ? out[prevStart + i] ?? 0 : 0;
      const upperLeft = y > 0 && i >= channels ? out[prevStart + i - channels] ?? 0 : 0;
      const restored =
        filter === 0 ? value
          : filter === 1 ? value + left
            : filter === 2 ? value + above
              : filter === 3 ? value + Math.floor((left + above) / 2)
                : filter === 4 ? value + paeth(left, above, upperLeft)
                  : value;
      out[rowStart + i] = restored & 0xff;
    }
    cursor += stride;
  }
  return out;
}

async function decodePng(dataUrl: string): Promise<PngImage> {
  const decoded = parseChunks(dataUrlBytes(dataUrl));
  if (decoded.width * decoded.height > MAX_STITCH_PIXELS) throw new Error("A page image is too large to stitch.");
  const channels = decoded.colorType === 0 ? 1 : decoded.colorType === 2 ? 3 : decoded.colorType === 3 ? 1 : decoded.colorType === 4 ? 2 : decoded.colorType === 6 ? 4 : 0;
  if (channels === 0 || decoded.bitDepth !== 8 || decoded.interlace !== 0) throw new Error("Unsupported PNG layout.");
  const total = decoded.data.reduce((sum, part) => sum + part.length, 0);
  const compressed = new Uint8Array(total);
  let at = 0;
  for (const part of decoded.data) {
    compressed.set(part, at);
    at += part.length;
  }
  const raw = await inflateZlib(compressed);
  const pixels = unfilter(raw, decoded.width, decoded.height, channels);
  const rgba = new Uint8Array(decoded.width * decoded.height * 4);
  const stride = decoded.width * channels;
  for (let y = 0; y < decoded.height; y += 1) {
    for (let x = 0; x < decoded.width; x += 1) {
      const src = y * stride + x * channels;
      const dst = (y * decoded.width + x) * 4;
      if (decoded.colorType === 6) {
        rgba[dst] = pixels[src] ?? 0;
        rgba[dst + 1] = pixels[src + 1] ?? 0;
        rgba[dst + 2] = pixels[src + 2] ?? 0;
        rgba[dst + 3] = pixels[src + 3] ?? 255;
      } else if (decoded.colorType === 2) {
        rgba[dst] = pixels[src] ?? 0;
        rgba[dst + 1] = pixels[src + 1] ?? 0;
        rgba[dst + 2] = pixels[src + 2] ?? 0;
        rgba[dst + 3] = 255;
      } else if (decoded.colorType === 0) {
        const grey = pixels[src] ?? 0;
        rgba[dst] = grey;
        rgba[dst + 1] = grey;
        rgba[dst + 2] = grey;
        rgba[dst + 3] = 255;
      } else if (decoded.colorType === 4) {
        const grey = pixels[src] ?? 0;
        rgba[dst] = grey;
        rgba[dst + 1] = grey;
        rgba[dst + 2] = grey;
        rgba[dst + 3] = pixels[src + 1] ?? 255;
      } else {
        const index = pixels[src] ?? 0;
        rgba[dst] = decoded.palette?.[index * 3] ?? 0;
        rgba[dst + 1] = decoded.palette?.[index * 3 + 1] ?? 0;
        rgba[dst + 2] = decoded.palette?.[index * 3 + 2] ?? 0;
        rgba[dst + 3] = decoded.transparency?.[index] ?? 255;
      }
    }
  }
  return { width: decoded.width, height: decoded.height, rgba };
}

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export async function encodePng(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  if (rgba.length !== width * height * 4) throw new Error("RGBA buffer does not match the requested size.");
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 6;
  const idat = await deflateZlib(raw);
  const parts = [
    new Uint8Array(PNG_SIGNATURE),
    chunk("IHDR", header),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0))
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}

/**
 * Stitch page screenshots top-to-bottom into one PNG data URL. Returns the
 * first image unchanged when only one was captured, and throws when a page
 * cannot be decoded so the caller can fall back to that first page.
 */
export async function stitchPng(dataUrls: string[], gap = 6): Promise<string> {
  if (dataUrls.length === 0) throw new Error("No images to stitch.");
  if (dataUrls.length === 1) return dataUrls[0]!;

  // Read only the headers first so the output buffer is allocated once; each
  // page is decoded, painted and dropped in turn to bound peak memory.
  const infos = dataUrls.map((url) => pngInfo(url));
  if (infos.some((info) => !info)) throw new Error("A page image has no readable header.");
  const width = Math.max(...infos.map((info) => info!.width));
  const height = infos.reduce((sum, info) => sum + info!.height, 0) + gap * (dataUrls.length - 1);
  if (width * height > MAX_STITCH_PIXELS) throw new Error("The stitched image would be too large.");

  const out = new Uint8Array(width * height * 4).fill(255);
  let y = 0;
  for (let index = 0; index < dataUrls.length; index += 1) {
    const image = await decodePng(dataUrls[index]!);
    for (let row = 0; row < image.height; row += 1) {
      const source = row * image.width * 4;
      out.set(image.rgba.subarray(source, source + image.width * 4), (y + row) * width * 4);
    }
    y += image.height;
    if (index < dataUrls.length - 1) {
      for (let row = 0; row < gap; row += 1) {
        for (let x = 0; x < width; x += 1) out.set(SEPARATOR_RGBA, ((y + row) * width + x) * 4);
      }
      y += gap;
    }
  }

  return `data:image/png;base64,${bytesToBase64(await encodePng(width, height, out))}`;
}
