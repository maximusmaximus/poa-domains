/** Pure-TypeScript baseline (SOF0/SOF1) & progressive (SOF2) JPEG decoder for OG/X avatar rendering.
 * Zero external dependencies; works identically in Node 22+ and Cloudflare Workers. */
import type { RgbaImage } from "./og-png.js";

const MAX_JPEG_DIM = 4096;
const MAX_JPEG_PIXELS = 8 * 1024 * 1024;
const MAX_JPEG_OUTPUT_DIM = 624;

// Zig-zag index -> natural 8x8 raster index
const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// Precomputed 1D IDCT basis: COS_TABLE[u * 8 + x] = alpha(u) * 0.5 * cos((2x + 1) * u * pi / 16)
const COS_TABLE = (() => {
  const t = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    const a = u === 0 ? Math.SQRT1_2 * 0.5 : 0.5;
    for (let x = 0; x < 8; x++) {
      t[u * 8 + x] = a * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return t;
})();

interface HuffTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  values: Uint8Array;
}

interface JpegComp {
  id: number;
  h: number;
  v: number;
  qId: number;
  blocksPerRow: number;
  blocksPerCol: number;
  actualX: number;
  actualY: number;
  blocks: Int16Array;
  pred: number;
  plane?: Uint8Array;
  planeW?: number;
  planeH?: number;
}

function buildHuffTable(counts: Uint8Array, values: Uint8Array): HuffTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let bits = 1; bits <= 16; bits++) {
    const n = counts[bits - 1]!;
    if (n > 0) {
      valPtr[bits] = k;
      minCode[bits] = code;
      code += n;
      maxCode[bits] = code - 1;
      k += n;
    }
    code <<= 1;
  }
  return { minCode, maxCode, valPtr, values };
}

class BitReader {
  readonly data: Uint8Array;
  pos: number;
  private bits = 0;
  private count = 0;
  marker = 0;
  private markerPos = -1;

  constructor(data: Uint8Array, start: number) {
    this.data = data;
    this.pos = start;
  }

  private nextByte(): number {
    if (this.marker || this.pos >= this.data.length) return 0;
    const b = this.data[this.pos++]!;
    if (b !== 0xff) return b;
    while (this.pos < this.data.length && this.data[this.pos] === 0xff) this.pos++;
    if (this.pos >= this.data.length) {
      this.marker = 0xd9;
      this.markerPos = this.data.length;
      return 0;
    }
    const next = this.data[this.pos++]!;
    if (next === 0x00) return 0xff;
    this.marker = next;
    this.markerPos = this.pos - 2;
    return 0;
  }

  readBit(): number {
    if (this.count === 0) {
      this.bits = this.nextByte();
      this.count = 8;
    }
    this.count--;
    return (this.bits >>> this.count) & 1;
  }

  readBits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.readBit();
    return v;
  }

  receiveExtend(n: number): number {
    if (n === 0) return 0;
    const v = this.readBits(n);
    return v < 1 << (n - 1) ? v - ((1 << n) - 1) : v;
  }

  decodeHuff(table: HuffTable): number {
    let code = 0;
    for (let bits = 1; bits <= 16; bits++) {
      code = (code << 1) | this.readBit();
      if (code <= table.maxCode[bits]!) {
        return table.values[table.valPtr[bits]! + (code - table.minCode[bits]!)] ?? 0;
      }
    }
    return 0;
  }

  consumeRestart(): void {
    this.count = 0;
    this.bits = 0;
    if (this.marker >= 0xd0 && this.marker <= 0xd7) {
      this.marker = 0;
      this.markerPos = -1;
      return;
    }
    if (this.marker !== 0) return;
    while (this.pos < this.data.length && this.data[this.pos] !== 0xff) this.pos++;
    while (this.pos < this.data.length && this.data[this.pos] === 0xff) this.pos++;
    if (this.pos < this.data.length) {
      const m = this.data[this.pos++]!;
      if (m < 0xd0 || m > 0xd7) {
        this.marker = m;
        this.markerPos = this.pos - 2;
      }
    }
  }

  finishScan(): number {
    if (this.marker !== 0) return this.markerPos >= 0 ? this.markerPos : this.data.length;
    while (this.pos + 1 < this.data.length) {
      if (this.data[this.pos] === 0xff) {
        const next = this.data[this.pos + 1]!;
        if (next === 0x00) {
          this.pos += 2;
          continue;
        }
        if (next === 0xff) {
          this.pos++;
          continue;
        }
        return this.pos;
      }
      this.pos++;
    }
    return this.data.length;
  }
}

function idct8x8(coeffs: Int16Array, blockOff: number, qt: Int32Array, out: Uint8Array, outStride: number, ox: number, oy: number): void {
  const tmp = new Float64Array(64);
  // 1D IDCT along rows
  for (let y = 0; y < 8; y++) {
    const rowOff = y * 8;
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) {
        const c = coeffs[blockOff + rowOff + u]! * qt[rowOff + u]!;
        if (c !== 0) sum += c * COS_TABLE[u * 8 + x]!;
      }
      tmp[rowOff + x] = sum;
    }
  }
  // 1D IDCT along columns + level shift
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) {
        sum += tmp[v * 8 + x]! * COS_TABLE[v * 8 + y]!;
      }
      const clamped = sum < -128 ? 0 : sum > 127 ? 255 : Math.round(sum + 128);
      out[(oy + y) * outStride + (ox + x)] = clamped;
    }
  }
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function parseExifOrientation(bytes: Uint8Array, start: number, end: number): number {
  if (start + 14 > end) return 1;
  // Exif\0\0 header
  if (
    bytes[start] !== 0x45 ||
    bytes[start + 1] !== 0x78 ||
    bytes[start + 2] !== 0x69 ||
    bytes[start + 3] !== 0x66 ||
    bytes[start + 4] !== 0x00 ||
    bytes[start + 5] !== 0x00
  ) {
    return 1;
  }
  const tiff = start + 6;
  const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
  if (!little && !big) return 1;
  const u16 = (o: number) => (little ? bytes[o]! | (bytes[o + 1]! << 8) : (bytes[o]! << 8) | bytes[o + 1]!);
  const u32 = (o: number) =>
    little
      ? (bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24)) >>> 0
      : ((bytes[o]! << 24) | (bytes[o + 1]! << 16) | (bytes[o + 2]! << 8) | bytes[o + 3]!) >>> 0;
  if (u16(tiff + 2) !== 42) return 1;
  const ifdOff = u32(tiff + 4);
  const ifd = tiff + ifdOff;
  if (ifd + 2 > end) return 1;
  const count = u16(ifd);
  let p = ifd + 2;
  for (let i = 0; i < count && p + 12 <= end; i++, p += 12) {
    if (u16(p) === 0x0112) {
      const val = u16(p + 8);
      return val >= 1 && val <= 8 ? val : 1;
    }
  }
  return 1;
}

function applyExifOrientation(img: RgbaImage, orientation: number): RgbaImage {
  if (orientation <= 1 || orientation > 8) return img;
  const { width: w, height: h, rgba: src } = img;
  const swap = orientation >= 5;
  const dstW = swap ? h : w;
  const dstH = swap ? w : h;
  const dst = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx = x;
      let dy = y;
      switch (orientation) {
        case 2: dx = w - 1 - x; dy = y; break;
        case 3: dx = w - 1 - x; dy = h - 1 - y; break;
        case 4: dx = x; dy = h - 1 - y; break;
        case 5: dx = y; dy = x; break;
        case 6: dx = h - 1 - y; dy = x; break;
        case 7: dx = h - 1 - y; dy = w - 1 - x; break;
        case 8: dx = y; dy = w - 1 - x; break;
      }
      const si = (y * w + x) * 4;
      const di = (dy * dstW + dx) * 4;
      dst[di] = src[si]!;
      dst[di + 1] = src[si + 1]!;
      dst[di + 2] = src[si + 2]!;
      dst[di + 3] = src[si + 3]!;
    }
  }
  return { width: dstW, height: dstH, rgba: dst };
}

export function decodeJpeg(bytes: Uint8Array): RgbaImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  const qTables: (Int32Array | null)[] = [null, null, null, null];
  const dcTables: (HuffTable | null)[] = [null, null, null, null];
  const acTables: (HuffTable | null)[] = [null, null, null, null];
  const comps: JpegComp[] = [];
  const compById = new Map<number, JpegComp>();

  let width = 0;
  let height = 0;
  let progressive = false;
  let maxH = 1;
  let maxV = 1;
  let mcusX = 0;
  let mcusY = 0;
  let resetInterval = 0;
  let exifOrientation = 1;
  let seenSof = false;
  let seenSos = false;

  let pos = 2;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++]!;
    if (marker === 0xd9) break; // EOI
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 2 > bytes.length) return null;
    const segLen = (bytes[pos]! << 8) | bytes[pos + 1]!;
    if (segLen < 2 || pos + segLen > bytes.length) return null;
    const segEnd = pos + segLen;
    let p = pos + 2;

    if (marker === 0xe1 && exifOrientation === 1) {
      exifOrientation = parseExifOrientation(bytes, p, segEnd);
    } else if (marker === 0xdb) {
      // DQT
      while (p < segEnd) {
        const info = bytes[p++]!;
        const pq = info >>> 4;
        const tq = info & 0x0f;
        if (tq > 3 || (pq !== 0 && pq !== 1)) return null;
        const q = new Int32Array(64);
        if (pq === 0) {
          if (p + 64 > segEnd) return null;
          for (let k = 0; k < 64; k++) q[ZIGZAG[k]!] = bytes[p++]!;
        } else {
          if (p + 128 > segEnd) return null;
          for (let k = 0; k < 64; k++) {
            q[ZIGZAG[k]!] = (bytes[p]! << 8) | bytes[p + 1]!;
            p += 2;
          }
        }
        qTables[tq] = q;
      }
    } else if (marker === 0xc4) {
      // DHT
      while (p < segEnd) {
        if (p + 17 > segEnd) return null;
        const info = bytes[p++]!;
        const tc = info >>> 4;
        const th = info & 0x0f;
        if (tc > 1 || th > 3) return null;
        const counts = bytes.subarray(p, p + 16);
        p += 16;
        let total = 0;
        for (let i = 0; i < 16; i++) total += counts[i]!;
        if (p + total > segEnd) return null;
        const values = bytes.subarray(p, p + total);
        p += total;
        const tbl = buildHuffTable(counts, values);
        if (tc === 0) dcTables[th] = tbl;
        else acTables[th] = tbl;
      }
    } else if (marker === 0xdd) {
      // DRI
      if (segLen !== 4) return null;
      resetInterval = (bytes[p]! << 8) | bytes[p + 1]!;
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // SOF0 / SOF1 / SOF2
      if (seenSof || segLen < 11) return null;
      const prec = bytes[p++]!;
      if (prec !== 8) return null;
      height = (bytes[p]! << 8) | bytes[p + 1]!;
      width = (bytes[p + 2]! << 8) | bytes[p + 3]!;
      const numComp = bytes[p + 4]!;
      p += 5;
      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_JPEG_DIM ||
        height > MAX_JPEG_DIM ||
        width * height > MAX_JPEG_PIXELS ||
        (numComp !== 1 && numComp !== 3) ||
        p + numComp * 3 > segEnd
      ) {
        return null;
      }
      progressive = marker === 0xc2;
      maxH = 1;
      maxV = 1;
      const rawComps: { id: number; h: number; v: number; qId: number }[] = [];
      for (let i = 0; i < numComp; i++) {
        const id = bytes[p++]!;
        const hv = bytes[p++]!;
        const qId = bytes[p++]!;
        const h = hv >>> 4;
        const v = hv & 0x0f;
        if (h < 1 || h > 4 || v < 1 || v > 4 || qId > 3) return null;
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        rawComps.push({ id, h, v, qId });
      }
      mcusX = Math.ceil(width / (maxH * 8));
      mcusY = Math.ceil(height / (maxV * 8));
      for (const rc of rawComps) {
        const blocksPerRow = mcusX * rc.h;
        const blocksPerCol = mcusY * rc.v;
        const actualX = Math.ceil(Math.ceil((width * rc.h) / maxH) / 8);
        const actualY = Math.ceil(Math.ceil((height * rc.v) / maxV) / 8);
        const c: JpegComp = {
          ...rc,
          blocksPerRow,
          blocksPerCol,
          actualX,
          actualY,
          blocks: new Int16Array(blocksPerRow * blocksPerCol * 64),
          pred: 0,
        };
        comps.push(c);
        compById.set(rc.id, c);
      }
      seenSof = true;
    } else if (marker === 0xda) {
      // SOS
      if (!seenSof || p + 1 > segEnd) return null;
      const ns = bytes[p++]!;
      if (ns < 1 || ns > comps.length || p + ns * 2 + 3 > segEnd) return null;
      const scanComps: { comp: JpegComp; td: number; ta: number }[] = [];
      for (let i = 0; i < ns; i++) {
        const cid = bytes[p++]!;
        const sel = bytes[p++]!;
        const comp = compById.get(cid);
        if (!comp) return null;
        scanComps.push({ comp, td: sel >>> 4, ta: sel & 0x0f });
      }
      const ss = bytes[p++]!;
      const se = bytes[p++]!;
      const ahal = bytes[p++]!;
      const ah = ahal >>> 4;
      const al = ahal & 0x0f;
      if (ss > se || se > 63) return null;

      for (const sc of scanComps) sc.comp.pred = 0;
      const reader = new BitReader(bytes, segEnd);
      let eobrun = 0;

      const decodeBlock = (sc: { comp: JpegComp; td: number; ta: number }, blockOff: number): boolean => {
        const blocks = sc.comp.blocks;
        if (!progressive) {
          const dcTbl = dcTables[sc.td];
          const acTbl = acTables[sc.ta];
          if (!dcTbl || !acTbl) return false;
          const dcCat = reader.decodeHuff(dcTbl);
          sc.comp.pred += reader.receiveExtend(dcCat);
          blocks[blockOff] = sc.comp.pred;
          for (let k = 1; k < 64; k++) {
            const sym = reader.decodeHuff(acTbl);
            const run = sym >>> 4;
            const size = sym & 0x0f;
            if (size === 0) {
              if (run === 15) k += 15;
              else break;
            } else {
              k += run;
              if (k >= 64) break;
              blocks[blockOff + ZIGZAG[k]!] = reader.receiveExtend(size);
            }
          }
          return true;
        }

        if (ss === 0) {
          // Progressive DC
          if (ah === 0) {
            const dcTbl = dcTables[sc.td];
            if (!dcTbl) return false;
            const dcCat = reader.decodeHuff(dcTbl);
            sc.comp.pred += reader.receiveExtend(dcCat);
            blocks[blockOff] = sc.comp.pred << al;
          } else {
            blocks[blockOff] = blocks[blockOff]! | (reader.readBit() << al);
          }
          return true;
        }

        const acTbl = acTables[sc.ta];
        if (!acTbl) return false;
        if (ah === 0) {
          // Progressive AC first scan
          if (eobrun > 0) {
            eobrun--;
            return true;
          }
          for (let k = ss; k <= se; k++) {
            const sym = reader.decodeHuff(acTbl);
            const run = sym >>> 4;
            const size = sym & 0x0f;
            if (size === 0) {
              if (run === 15) {
                k += 15;
              } else {
                eobrun = (1 << run) + reader.readBits(run) - 1;
                break;
              }
            } else {
              k += run;
              if (k > se) break;
              blocks[blockOff + ZIGZAG[k]!] = reader.receiveExtend(size) << al;
            }
          }
          return true;
        }

        // Progressive AC refinement scan
        const bit = 1 << al;
        let k = ss;
        if (eobrun === 0) {
          for (; k <= se; k++) {
            const sym = reader.decodeHuff(acTbl);
            let run = sym >>> 4;
            const size = sym & 0x0f;
            let newVal = 0;
            if (size === 1) {
              newVal = reader.readBit() ? bit : -bit;
            } else if (size !== 0) {
              return false;
            } else if (run !== 15) {
              eobrun = (1 << run) + reader.readBits(run);
              break;
            }
            for (; k <= se; k++) {
              const idx = blockOff + ZIGZAG[k]!;
              const cur = blocks[idx]!;
              if (cur !== 0) {
                if (reader.readBit()) blocks[idx] = cur > 0 ? cur + bit : cur - bit;
              } else {
                if (run === 0) break;
                run--;
              }
            }
            if (newVal !== 0 && k <= se) {
              blocks[blockOff + ZIGZAG[k]!] = newVal;
            }
          }
        }
        if (eobrun > 0) {
          for (; k <= se; k++) {
            const idx = blockOff + ZIGZAG[k]!;
            const cur = blocks[idx]!;
            if (cur !== 0 && reader.readBit()) {
              blocks[idx] = cur > 0 ? cur + bit : cur - bit;
            }
          }
          eobrun--;
        }
        return true;
      };

      const totalMcus = ns === 1 ? scanComps[0]!.comp.actualX * scanComps[0]!.comp.actualY : mcusX * mcusY;
      let mcuIdx = 0;
      const stepRestart = () => {
        mcuIdx++;
        if (resetInterval > 0 && mcuIdx % resetInterval === 0 && mcuIdx < totalMcus) {
          reader.consumeRestart();
          for (const sc of scanComps) sc.comp.pred = 0;
          eobrun = 0;
        }
      };

      if (ns === 1) {
        const sc = scanComps[0]!;
        for (let by = 0; by < sc.comp.actualY; by++) {
          for (let bx = 0; bx < sc.comp.actualX; bx++) {
            if (!decodeBlock(sc, (by * sc.comp.blocksPerRow + bx) * 64)) return null;
            stepRestart();
          }
        }
      } else {
        for (let my = 0; my < mcusY; my++) {
          for (let mx = 0; mx < mcusX; mx++) {
            for (const sc of scanComps) {
              for (let v = 0; v < sc.comp.v; v++) {
                for (let h = 0; h < sc.comp.h; h++) {
                  const bx = mx * sc.comp.h + h;
                  const by = my * sc.comp.v + v;
                  if (!decodeBlock(sc, (by * sc.comp.blocksPerRow + bx) * 64)) return null;
                }
              }
            }
            stepRestart();
          }
        }
      }

      seenSos = true;
      pos = reader.finishScan();
      continue;
    }

    pos = segEnd;
  }

  if (!seenSof || !seenSos) return null;

  // IDCT every component into its spatial sample plane
  for (const c of comps) {
    const qt = qTables[c.qId];
    if (!qt) return null;
    const planeW = c.blocksPerRow * 8;
    const planeH = c.blocksPerCol * 8;
    const plane = new Uint8Array(planeW * planeH);
    for (let by = 0; by < c.actualY; by++) {
      for (let bx = 0; bx < c.actualX; bx++) {
        idct8x8(c.blocks, (by * c.blocksPerRow + bx) * 64, qt, plane, planeW, bx * 8, by * 8);
      }
    }
    c.plane = plane;
    c.planeW = planeW;
    c.planeH = planeH;
  }

  // Color-convert Y (grayscale) or YCbCr -> RGBA (downsample directly if >1280px to bound Worker RAM).
  const downsample = width > 1280 || height > 1280;
  const scale = downsample ? MAX_JPEG_OUTPUT_DIM / Math.max(width, height) : 1;
  const outW = downsample ? Math.max(1, Math.round(width * scale)) : width;
  const outH = downsample ? Math.max(1, Math.round(height * scale)) : height;
  const rgba = new Uint8Array(outW * outH * 4);
  if (comps.length === 1) {
    const c0 = comps[0]!;
    const p0 = c0.plane!;
    const s0 = c0.planeW!;
    for (let oy = 0; oy < outH; oy++) {
      const y = downsample ? Math.min(height - 1, Math.floor(((oy + 0.5) * height) / outH)) : oy;
      for (let ox = 0; ox < outW; ox++) {
        const x = downsample ? Math.min(width - 1, Math.floor(((ox + 0.5) * width) / outW)) : ox;
        const v = p0[y * s0 + x]!;
        const di = (oy * outW + ox) * 4;
        rgba[di] = v;
        rgba[di + 1] = v;
        rgba[di + 2] = v;
        rgba[di + 3] = 255;
      }
    }
  } else {
    const cY = comps[0]!;
    const cCb = comps[1]!;
    const cCr = comps[2]!;
    const pY = cY.plane!;
    const pCb = cCb.plane!;
    const pCr = cCr.plane!;
    const sY = cY.planeW!;
    const sCb = cCb.planeW!;
    const sCr = cCr.planeW!;
    for (let oy = 0; oy < outH; oy++) {
      const y = downsample ? Math.min(height - 1, Math.floor(((oy + 0.5) * height) / outH)) : oy;
      const yy = Math.floor((y * cY.v) / maxV) * sY;
      const yCb = Math.floor((y * cCb.v) / maxV) * sCb;
      const yCr = Math.floor((y * cCr.v) / maxV) * sCr;
      for (let ox = 0; ox < outW; ox++) {
        const x = downsample ? Math.min(width - 1, Math.floor(((ox + 0.5) * width) / outW)) : ox;
        const Y = pY[yy + Math.floor((x * cY.h) / maxH)]!;
        const Cb = pCb[yCb + Math.floor((x * cCb.h) / maxH)]! - 128;
        const Cr = pCr[yCr + Math.floor((x * cCr.h) / maxH)]! - 128;
        const di = (oy * outW + ox) * 4;
        rgba[di] = clampByte(Y + 1.402 * Cr);
        rgba[di + 1] = clampByte(Y - 0.344136 * Cb - 0.714136 * Cr);
        rgba[di + 2] = clampByte(Y + 1.772 * Cb);
        rgba[di + 3] = 255;
      }
    }
  }

  return applyExifOrientation({ width: outW, height: outH, rgba }, exifOrientation);
}
