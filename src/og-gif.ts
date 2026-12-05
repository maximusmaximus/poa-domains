/** Pure-TypeScript GIF87a / GIF89a first-frame decoder for OG/X card avatars.
 * Zero external dependencies; works identically in Node 22+ and Cloudflare Workers. */
import type { RgbaImage } from "./og-png.js";

const MAX_GIF_DIM = 4096;
const MAX_GIF_PIXELS = 16 * 1024 * 1024;
const MAX_OUTPUT_DIM = 624;

function readSubBlocks(bytes: Uint8Array, start: number): { data: Uint8Array; next: number } | null {
  const parts: Uint8Array[] = [];
  let total = 0;
  let p = start;
  while (p < bytes.length) {
    const len = bytes[p++]!;
    if (len === 0) {
      const out = new Uint8Array(total);
      let off = 0;
      for (const part of parts) {
        out.set(part, off);
        off += part.length;
      }
      return { data: out, next: p };
    }
    if (p + len > bytes.length) return null;
    parts.push(bytes.subarray(p, p + len));
    total += len;
    if (total > 8 * 1024 * 1024) return null;
    p += len;
  }
  return null;
}

function skipSubBlocks(bytes: Uint8Array, start: number): number | null {
  let p = start;
  while (p < bytes.length) {
    const len = bytes[p++]!;
    if (len === 0) return p;
    if (p + len > bytes.length) return null;
    p += len;
  }
  return null;
}

function decodeLzw(data: Uint8Array, minCodeSize: number, expectedPixels: number): Uint8Array | null {
  if (minCodeSize < 2 || minCodeSize > 11) return null;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  const out = new Uint8Array(expectedPixels);
  let outPos = 0;

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let bitPos = 0;
  const totalBits = data.length * 8;

  const readCode = (): number => {
    if (bitPos + codeSize > totalBits) return -1;
    let code = 0;
    for (let i = 0; i < codeSize; i++) {
      const idx = bitPos + i;
      if ((data[idx >>> 3]! >>> (idx & 7)) & 1) code |= 1 << i;
    }
    bitPos += codeSize;
    return code;
  };

  let prevCode = -1;
  let firstChar = 0;

  while (outPos < expectedPixels) {
    const code = readCode();
    if (code < 0 || code === eoiCode) break;
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
      prevCode = -1;
      continue;
    }

    let cur = code;
    let sp = 0;
    if (cur >= nextCode) {
      if (cur > nextCode || prevCode < 0) return null;
      stack[sp++] = firstChar;
      cur = prevCode;
    }
    while (cur >= clearCode) {
      if (sp >= 4096) return null;
      stack[sp++] = suffix[cur]!;
      cur = prefix[cur]!;
    }
    firstChar = cur & 0xff;
    stack[sp++] = firstChar;

    while (sp > 0 && outPos < expectedPixels) {
      out[outPos++] = stack[--sp]!;
    }

    if (prevCode >= 0 && nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstChar;
      nextCode++;
      if (nextCode === (1 << codeSize) && codeSize < 12) codeSize++;
    }
    prevCode = code;
  }

  return outPos > 0 ? out : null;
}

function downsampleRgba(src: RgbaImage, maxDim: number): RgbaImage {
  if (src.width <= maxDim && src.height <= maxDim) return src;
  const scale = maxDim / Math.max(src.width, src.height);
  const dstW = Math.max(1, Math.round(src.width * scale));
  const dstH = Math.max(1, Math.round(src.height * scale));
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(src.height - 1, Math.floor(((y + 0.5) * src.height) / dstH));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(src.width - 1, Math.floor(((x + 0.5) * src.width) / dstW));
      const si = (sy * src.width + sx) * 4;
      const di = (y * dstW + x) * 4;
      out[di] = src.rgba[si]!;
      out[di + 1] = src.rgba[si + 1]!;
      out[di + 2] = src.rgba[si + 2]!;
      out[di + 3] = src.rgba[si + 3]!;
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

/** Decodes the first image frame of a GIF87a or GIF89a image into RGBA pixels. */
export function decodeGif(bytes: Uint8Array): RgbaImage | null {
  if (bytes.length < 14) return null;
  if (
    bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) || bytes[5] !== 0x61
  ) {
    return null;
  }
  const screenW = bytes[6]! | (bytes[7]! << 8);
  const screenH = bytes[8]! | (bytes[9]! << 8);
  if (screenW <= 0 || screenH <= 0 || screenW > MAX_GIF_DIM || screenH > MAX_GIF_DIM || screenW * screenH > MAX_GIF_PIXELS) {
    return null;
  }

  const packed = bytes[10]!;
  const hasGct = (packed & 0x80) !== 0;
  const gctSize = hasGct ? 1 << ((packed & 0x07) + 1) : 0;
  let pos = 13;
  let gct: Uint8Array | null = null;
  if (hasGct) {
    const gctBytes = gctSize * 3;
    if (pos + gctBytes > bytes.length) return null;
    gct = bytes.subarray(pos, pos + gctBytes);
    pos += gctBytes;
  }

  let transparentIndex = -1;
  while (pos < bytes.length) {
    const block = bytes[pos++]!;
    if (block === 0x3b) break; // Trailer
    if (block === 0x21) {
      // Extension block
      if (pos >= bytes.length) return null;
      const label = bytes[pos++]!;
      if (label === 0xf9) {
        // Graphic Control Extension
        if (pos + 6 > bytes.length) return null;
        const size = bytes[pos++]!;
        if (size === 4 && pos + 5 <= bytes.length) {
          const gceFlags = bytes[pos]!;
          const tIdx = bytes[pos + 3]!;
          transparentIndex = (gceFlags & 0x01) !== 0 ? tIdx : -1;
        }
        pos += size;
        if (pos < bytes.length && bytes[pos] === 0) pos++;
      } else {
        const next = skipSubBlocks(bytes, pos);
        if (next === null) return null;
        pos = next;
      }
      continue;
    }
    if (block === 0x2c) {
      // Image Descriptor (first frame)
      if (pos + 9 > bytes.length) return null;
      const left = bytes[pos]! | (bytes[pos + 1]! << 8);
      const top = bytes[pos + 2]! | (bytes[pos + 3]! << 8);
      const imgW = bytes[pos + 4]! | (bytes[pos + 5]! << 8);
      const imgH = bytes[pos + 6]! | (bytes[pos + 7]! << 8);
      const imgPacked = bytes[pos + 8]!;
      pos += 9;

      if (imgW <= 0 || imgH <= 0 || left + imgW > screenW || top + imgH > screenH) return null;
      const hasLct = (imgPacked & 0x80) !== 0;
      const interlaced = (imgPacked & 0x40) !== 0;
      let ct = gct;
      if (hasLct) {
        const lctSize = 1 << ((imgPacked & 0x07) + 1);
        const lctBytes = lctSize * 3;
        if (pos + lctBytes > bytes.length) return null;
        ct = bytes.subarray(pos, pos + lctBytes);
        pos += lctBytes;
      }
      if (!ct || pos >= bytes.length) return null;
      const minCodeSize = bytes[pos++]!;
      const sub = readSubBlocks(bytes, pos);
      if (!sub) return null;
      const indices = decodeLzw(sub.data, minCodeSize, imgW * imgH);
      if (!indices) return null;

      // Render into full screen canvas (or downsampled directly if huge)
      const useFull = screenW <= 1024 && screenH <= 1024;
      const rgba = new Uint8Array(screenW * screenH * 4);
      const passStarts = [0, 4, 2, 1];
      const passSteps = [8, 8, 4, 2];
      let srcRow = 0;

      const writeRow = (dstY: number, indexRow: number) => {
        const absY = top + dstY;
        if (absY < 0 || absY >= screenH) return;
        const rowOff = indexRow * imgW;
        for (let x = 0; x < imgW; x++) {
          const idx = indices[rowOff + x]!;
          if (idx === transparentIndex) continue;
          const ci = idx * 3;
          if (ci + 2 >= ct!.length) continue;
          const di = (absY * screenW + (left + x)) * 4;
          rgba[di] = ct![ci]!;
          rgba[di + 1] = ct![ci + 1]!;
          rgba[di + 2] = ct![ci + 2]!;
          rgba[di + 3] = 255;
        }
      };

      if (interlaced) {
        for (let p = 0; p < 4; p++) {
          for (let y = passStarts[p]!; y < imgH; y += passSteps[p]!) {
            writeRow(y, srcRow++);
          }
        }
      } else {
        for (let y = 0; y < imgH; y++) {
          writeRow(y, y);
        }
      }

      const full: RgbaImage = { width: screenW, height: screenH, rgba };
      return useFull ? full : downsampleRgba(full, MAX_OUTPUT_DIM);
    }
    return null;
  }

  return null;
}
