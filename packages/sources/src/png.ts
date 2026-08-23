/**
 * Minimal PNG decoder with zero dependencies, isomorphic across browser and Node.
 *
 * Uses the platform DecompressionStream, which exists in both, so the same
 * source adapter code runs in a web worker and on a server. Only handles the
 * 8-bit RGB/RGBA truecolour PNGs that terrain tile services emit.
 */

export interface DecodedImage {
  width: number;
  height: number;
  channels: number;
  data: Uint8Array;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export async function decodePng(bytes: Uint8Array): Promise<DecodedImage> {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let pos = 8;
  let width = 0, height = 0, depth = 0, colorType = 0;
  const idatParts: Uint8Array[] = [];

  while (pos < bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const body = pos + 8;
    if (type === 'IHDR') {
      width = view.getUint32(body);
      height = view.getUint32(body + 4);
      depth = bytes[body + 8];
      colorType = bytes[body + 9];
      if (bytes[body + 12] !== 0) throw new Error('interlaced PNG unsupported');
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(body, body + len));
    } else if (type === 'IEND') {
      break;
    }
    pos = body + len + 4;
  }

  if (depth !== 8) throw new Error(`unsupported bit depth ${depth}`);
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error(`unsupported colour type ${colorType}`);

  let total = 0;
  for (const p of idatParts) total += p.length;
  const idat = new Uint8Array(total);
  let off = 0;
  for (const p of idatParts) { idat.set(p, off); off += p.length; }

  const raw = await inflate(idat);
  return { width, height, channels, data: unfilter(raw, width, height, channels) };
}

/** Reverse the per-scanline PNG filters (spec section 9.2). */
function unfilter(raw: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(stride * height);
  let p = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const cur = y * stride;
    const prev = cur - stride;

    for (let i = 0; i < stride; i++) {
      const x = raw[p + i];
      const a = i >= bpp ? out[cur + i - bpp] : 0;
      const b = y > 0 ? out[prev + i] : 0;
      const c = y > 0 && i >= bpp ? out[prev + i - bpp] : 0;
      let v: number;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error(`bad PNG filter ${filter}`);
      }
      out[cur + i] = v & 0xff;
    }
    p += stride;
  }
  return out;
}
