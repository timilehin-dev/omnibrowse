/**
 * Minimal ZIP reader for Office Open XML files (.docx/.xlsx).
 * Supports stored and raw-DEFLATE entries via the platform's
 * DecompressionStream — no third-party dependency, works in MV3 too.
 */

const MAX_ENTRIES = 300;
const MAX_UNCOMPRESSED = 24 * 1024 * 1024;

export async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/** Return the entries we care about, keyed by their path inside the archive. */
export async function readZip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw new Error("Not a ZIP archive (too short).");

  let eocd = -1;
  const floor = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= floor; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a ZIP archive (no directory found).");

  const count = u16(view, eocd + 10);
  let cursor = u32(view, eocd + 16);
  const files = new Map<string, Uint8Array>();

  for (let index = 0; index < Math.min(count, MAX_ENTRIES); index += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) break;
    const method = u16(view, cursor + 10);
    const compressedSize = u32(view, cursor + 20);
    const uncompressedSize = u32(view, cursor + 24);
    const nameLength = u16(view, cursor + 28);
    const extraLength = u16(view, cursor + 30);
    const commentLength = u16(view, cursor + 32);
    const localOffset = u32(view, cursor + 42);
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));

    if (uncompressedSize > MAX_UNCOMPRESSED) {
      throw new Error(`"${name}" is too large to ingest (over 24 MB uncompressed).`);
    }
    if (method === 0 || method === 8) {
      if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error(`"${name}" has a broken local header.`);
      }
      const localNameLength = u16(view, localOffset + 26);
      const localExtraLength = u16(view, localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const raw = bytes.subarray(start, start + compressedSize);
      files.set(name, method === 0 ? raw.slice() : await inflateRaw(raw));
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return files;
}
