/**
 * Product thumbnails for PDFs. JPEG is embedded as is (DCTDecode). PNG (8-bit, non-interlaced) is
 * decoded, flattened on white and scaled down. Anything else (WebP, CMYK JPEG, 16-bit / interlaced
 * PNG, oversized or corrupt files) returns null and the document simply has no thumbnail there.
 * Inputs are tenant uploads: every length is bounds-checked and the decompressed size is capped.
 */
import { deflateSync, inflateSync } from "node:zlib";

export type PdfImage = {
  width: number;
  height: number;
  colorSpace: "DeviceRGB" | "DeviceGray";
  filter: "DCTDecode" | "FlateDecode";
  data: Uint8Array;
};

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_PIXELS = 12_000_000;
const THUMB = 160;

const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

function jpeg(b: Uint8Array): PdfImage | null {
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const size = u16(b, at + 2);
    // SOF0 (baseline) and SOF2 (progressive) carry the dimensions.
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = u16(b, at + 5);
      const width = u16(b, at + 7);
      const parts = b[at + 9];
      if (!width || !height || b[at + 4] !== 8 || (parts !== 1 && parts !== 3)) return null;
      return { width, height, colorSpace: parts === 1 ? "DeviceGray" : "DeviceRGB", filter: "DCTDecode", data: b };
    }
    if (size < 2 || marker === 0xda) return null;
    at += 2 + size;
  }
  return null;
}

function unfilter(raw: Uint8Array, stride: number, height: number, bpp: number): Uint8Array | null {
  if (raw.length < (stride + 1) * height) return null;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const type = raw[y * (stride + 1)];
    if (type > 4) return null;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= bpp ? out[y * stride + x - bpp] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const corner = y > 0 && x >= bpp ? out[(y - 1) * stride + x - bpp] : 0;
      let add = 0;
      if (type === 1) add = left;
      else if (type === 2) add = up;
      else if (type === 3) add = (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - corner;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      out[y * stride + x] = (value + add) & 0xff;
    }
  }
  return out;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function png(b: Uint8Array): PdfImage | null {
  if (b.length < 45) return null;
  const width = u32(b, 16);
  const height = u32(b, 20);
  const color = b[25];
  const channels = CHANNELS[color];
  if (!width || !height || width * height > MAX_PIXELS || b[24] !== 8 || b[28] !== 0 || channels === undefined) return null;
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let alpha: Uint8Array | null = null;
  for (let at = 8; at + 12 <= b.length; ) {
    const size = u32(b, at);
    const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    if (at + 12 + size > b.length) return null;
    const body = b.subarray(at + 8, at + 8 + size);
    if (type === "IDAT") idat.push(body);
    else if (type === "PLTE") palette = body;
    else if (type === "tRNS") alpha = body;
    else if (type === "IEND") break;
    at += 12 + size;
  }
  if (idat.length === 0 || (color === 3 && !palette)) return null;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  const px = unfilter(raw, stride, height, channels);
  if (!px) return null;

  const scale = Math.min(1, THUMB / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(height - 1, Math.floor((y + 0.5) / scale));
    for (let x = 0; x < w; x += 1) {
      const at = sy * stride + Math.min(width - 1, Math.floor((x + 0.5) / scale)) * channels;
      let c: [number, number, number];
      let a = 255;
      if (color === 3 && palette) {
        const i = px[at];
        if (i * 3 + 2 >= palette.length) return null;
        c = [palette[i * 3], palette[i * 3 + 1], palette[i * 3 + 2]];
        a = alpha && i < alpha.length ? alpha[i] : 255;
      } else if (color === 0 || color === 4) {
        c = [px[at], px[at], px[at]];
        if (color === 4) a = px[at + 1];
      } else {
        c = [px[at], px[at + 1], px[at + 2]];
        if (color === 6) a = px[at + 3];
      }
      for (let k = 0; k < 3; k += 1) rgb[(y * w + x) * 3 + k] = Math.round((c[k] * a + 255 * (255 - a)) / 255);
    }
  }
  return { width: w, height: h, colorSpace: "DeviceRGB", filter: "FlateDecode", data: new Uint8Array(deflateSync(rgb)) };
}

export function toPdfImage(bytes: Uint8Array): PdfImage | null {
  if (bytes.length > MAX_IMAGE_BYTES) return null;
  if (bytes.length > 12 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    try {
      return png(bytes);
    } catch (err) {
      console.warn("[pdf-image] unreadable PNG skipped", { message: err instanceof Error ? err.message : "unknown" });
      return null;
    }
  }
  return null;
}
