import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { generateKeyPairSync } from "node:crypto";
import {
  OG_HEIGHT,
  OG_WIDTH,
  createAvatarThumbnailPng,
  decodeImage,
  decodePng,
  encodePngRgb,
  encodePngRgba,
  measureTextWidth,
  renderOgCardPng,
  resizeRgbaMaxDim,
  truncateTextToWidth,
  type RgbaImage,
} from "../src/og-png.js";
import { decodeGif } from "../src/og-gif.js";
import { decodeJpeg } from "../src/og-jpeg.js";
import {
  OG_SCHEMA_VERSION,
  OG_TAB_VIEW_SLUGS,
  buildDomainOgPreview,
  buildOwnerOgPreview,
  buildSiteOgPreview,
  buildSiteTabOgPreview,
  decodeOgHexSegment,
  decodeUrlSegmentSafe,
  emojiShortName,
  encodeOgHexSegment,
  ogEntityImagePath,
  formatPoaShort,
  injectOgMetaIntoHtml,
  notoEmojiPngUrl,
  parseOgViewSlug,
  parseSiteTabView,
} from "../src/og-preview.js";
import { fixtureConfig } from "../src/config.js";
import { publicPrincipal } from "../src/auth.js";
import { contractEngine, CONTRACT_OPTIONS } from "./fixtures/contract-engine.js";
import { startReferenceServer } from "../src/reference-server.js";

function crc32Raw(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeTestChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32Raw(out.subarray(4, 8 + data.length)), false);
  return out;
}

function buildCustomPng(opts: {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  rawScanlines: Uint8Array;
  plte?: Uint8Array;
  trns?: Uint8Array;
  interlace?: number;
}): Uint8Array {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, opts.width, false);
  v.setUint32(4, opts.height, false);
  ihdr[8] = opts.bitDepth;
  ihdr[9] = opts.colorType;
  ihdr[12] = opts.interlace ?? 0;
  const parts: Uint8Array[] = [sig, makeTestChunk("IHDR", ihdr)];
  if (opts.plte) parts.push(makeTestChunk("PLTE", opts.plte));
  if (opts.trns) parts.push(makeTestChunk("tRNS", opts.trns));
  parts.push(makeTestChunk("IDAT", new Uint8Array(deflateSync(opts.rawScanlines))));
  parts.push(makeTestChunk("IEND", new Uint8Array(0)));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

test("PNG encoder and decoder round-trip RGB, RGBA, Palette+tRNS, Grayscale, Gray+Alpha, all filters, and reject malformed input", () => {
  // RGB round-trip
  const rgb = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  const encoded = encodePngRgb(2, 2, rgb);
  const decRgb = decodePng(encoded);
  assert.ok(decRgb);
  assert.equal(decRgb.width, 2);
  assert.equal(decRgb.height, 2);
  assert.deepEqual([...decRgb.rgba.subarray(0, 4)], [10, 20, 30, 255]);
  assert.deepEqual([...decRgb.rgba.subarray(12, 16)], [100, 110, 120, 255]);

  // Indexed colorType 3 with PLTE + tRNS (matches Noto Emoji 128px PNG format)
  const palPng = buildCustomPng({
    width: 2,
    height: 1,
    bitDepth: 8,
    colorType: 3,
    plte: new Uint8Array([255, 0, 0, 0, 255, 0]),
    trns: new Uint8Array([128, 255]),
    rawScanlines: new Uint8Array([0, 0, 1]),
  });
  const decPal = decodePng(palPng);
  assert.ok(decPal);
  assert.deepEqual([...decPal.rgba], [255, 0, 0, 128, 0, 255, 0, 255]);

  // RGBA colorType 6 across filters 0, 1, 2, 3, 4
  const rgbaScan = new Uint8Array([
    0, 10, 20, 30, 255, 40, 50, 60, 200,
    1, 10, 20, 30, 255, 5, 5, 5, 0,
    2, 1, 1, 1, 0, 1, 1, 1, 0,
    3, 2, 2, 2, 0, 2, 2, 2, 0,
    4, 3, 3, 3, 0, 3, 3, 3, 0,
  ]);
  const decRgba = decodePng(buildCustomPng({ width: 2, height: 5, bitDepth: 8, colorType: 6, rawScanlines: rgbaScan }));
  assert.ok(decRgba);
  assert.equal(decRgba.height, 5);

  // Grayscale (0) 4-bit + tRNS and Gray+Alpha (4) 16-bit
  const decGray = decodePng(
    buildCustomPng({
      width: 2,
      height: 1,
      bitDepth: 4,
      colorType: 0,
      trns: new Uint8Array([0, 0]),
      rawScanlines: new Uint8Array([0, 0x0f]),
    }),
  );
  assert.ok(decGray);
  assert.equal(decGray.rgba[3], 0);
  assert.equal(decGray.rgba[4], 255);

  const decGa16 = decodePng(
    buildCustomPng({
      width: 1,
      height: 1,
      bitDepth: 16,
      colorType: 4,
      rawScanlines: new Uint8Array([0, 200, 0, 128, 0]),
    }),
  );
  assert.ok(decGa16);
  assert.deepEqual([...decGa16.rgba], [200, 200, 200, 128]);

  // Adam7 interlaced PNG (interlace=1) decodes cleanly; invalid interlace=2 is rejected
  const decInterlaced1x1 = decodePng(
    buildCustomPng({ width: 1, height: 1, bitDepth: 8, colorType: 6, interlace: 1, rawScanlines: new Uint8Array([0, 12, 34, 56, 255]) }),
  );
  assert.ok(decInterlaced1x1);
  assert.deepEqual([...decInterlaced1x1.rgba], [12, 34, 56, 255]);

  // Large >2048px PNG downsamples cleanly to <=624px without blowing RAM
  const bigW = 2200;
  const bigH = 1100;
  const bigRaw = new Uint8Array((bigW * 3 + 1) * bigH);
  for (let y = 0; y < bigH; y++) {
    const off = y * (bigW * 3 + 1);
    bigRaw[off] = 0;
    for (let x = 0; x < bigW; x++) {
      bigRaw[off + 1 + x * 3] = 20;
      bigRaw[off + 2 + x * 3] = 180;
      bigRaw[off + 3 + x * 3] = 240;
    }
  }
  const bigDec = decodePng(buildCustomPng({ width: bigW, height: bigH, bitDepth: 8, colorType: 2, rawScanlines: bigRaw }));
  assert.ok(bigDec);
  assert.equal(bigDec.width, 624);
  assert.equal(bigDec.height, 312);
  assert.deepEqual([...bigDec.rgba.subarray(0, 4)], [20, 180, 240, 255]);

  // Malformed rejections
  assert.equal(decodePng(new Uint8Array([1, 2, 3])), null);
  assert.equal(decodePng(new Uint8Array(40)), null);
  assert.equal(
    decodePng(buildCustomPng({ width: 1, height: 1, bitDepth: 8, colorType: 6, interlace: 2, rawScanlines: new Uint8Array([0, 0, 0, 0, 0]) })),
    null,
  );
  assert.equal(
    decodePng(buildCustomPng({ width: 1, height: 1, bitDepth: 8, colorType: 6, rawScanlines: new Uint8Array([9, 0, 0, 0, 0]) })),
    null,
  );
});

test("GIF89a decoder (transparent, interlaced) and JPEG EXIF orientation transform", () => {
  // Valid 2x2 GIF89a with transparency (index 0 = transparent, index 1 = red, index 2 = green, index 3 = blue)
  const gifHeader = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x02, 0x00, 0x02, 0x00, // 2x2
    0x91, 0x00, 0x00, // GCT flag=1, size=2^(1+1)=4 colors
    0x00, 0x00, 0x00, // color 0
    0xff, 0x00, 0x00, // color 1: red
    0x00, 0xff, 0x00, // color 2: green
    0x00, 0x00, 0xff, // color 3: blue
    0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, // GCE: transparent index 0
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, // Image descriptor 2x2
    0x02, // LZW min code size = 2 (clear=4, EOI=5, codes 0..3)
  ]);
  // LZW code widths: clear(4,3b), 0(3b), 1(3b->code 6), 2(3b->code 7->bumps to 4b!), 3(4b), EOI(5,4b)
  const codePairs: [number, number][] = [
    [4, 3],
    [0, 3],
    [1, 3],
    [2, 3],
    [3, 4],
    [5, 4],
  ];
  let bits = 0;
  let bitCount = 0;
  const packed: number[] = [];
  for (const [c, width] of codePairs) {
    bits |= c << bitCount;
    bitCount += width;
    while (bitCount >= 8) {
      packed.push(bits & 0xff);
      bits >>>= 8;
      bitCount -= 8;
    }
  }
  if (bitCount > 0) packed.push(bits & 0xff);
  const fullGif = new Uint8Array([
    ...gifHeader,
    packed.length,
    ...packed,
    0x00,
    0x3b,
  ]);
  const decGif = decodeImage(fullGif, "image/gif");
  assert.ok(decGif);
  assert.equal(decGif.width, 2);
  assert.equal(decGif.height, 2);
  assert.equal(decGif.rgba[3], 0, "pixel (0,0) is transparent");
  assert.deepEqual([...decGif.rgba.subarray(4, 8)], [255, 0, 0, 255], "pixel (1,0) is red");
  assert.deepEqual([...decGif.rgba.subarray(8, 12)], [0, 255, 0, 255], "pixel (0,1) is green");
  assert.deepEqual([...decGif.rgba.subarray(12, 16)], [0, 0, 255, 255], "pixel (1,1) is blue");
  assert.equal(decodeGif(new Uint8Array([1, 2, 3])), null);

  // Interlaced GIF87a with Local Color Table, Comment Extension (0x21 0xFE), LZW string-table replay (code 6), and multi-row layout
  const packLzw = (pairs: [number, number][]) => {
    let b = 0;
    let cnt = 0;
    const out: number[] = [];
    for (const [c, w] of pairs) {
      b |= c << cnt;
      cnt += w;
      while (cnt >= 8) {
        out.push(b & 0xff);
        b >>>= 8;
        cnt -= 8;
      }
    }
    if (cnt > 0) out.push(b & 0xff);
    return out;
  };
  // 2x9 interlaced GIF using local color table (2 colors) + LZW code 6 (string [0,1]) + code 7 (KwKwK edge case)
  const gif87Lzw = packLzw([
    [4, 3], // clear
    [0, 3], // emits [0]
    [1, 3], // emits [1], adds 6=[0,1]
    [6, 3], // emits [0,1], adds 7=[1,0]
    [8, 4], // KwKwK: emits [0,1,0], adds 8=[0,1,0]
    [0, 4], [1, 4], [0, 4], [1, 4], [0, 4], [1, 4], [0, 4], [1, 4], [0, 4], [1, 4], [0, 4],
    [5, 4], // EOI
  ]);
  const interlacedGif = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x37, 0x61, // GIF87a
    0x02, 0x00, 0x09, 0x00, // 2x9
    0x00, 0x00, 0x00, // no GCT
    0x21, 0xfe, 0x02, 0x68, 0x69, 0x00, // Comment extension "hi"
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x09, 0x00, 0xc0, // LCT=1, Interlaced=1, size=2^(0+1)=2
    0x10, 0x20, 0x30, // color 0
    0xaa, 0xbb, 0xcc, // color 1
    0x02, // minCodeSize=2
    gif87Lzw.length,
    ...gif87Lzw,
    0x00,
    0x3b,
  ]);
  const decInterlacedGif = decodeGif(interlacedGif);
  assert.ok(decInterlacedGif);
  assert.equal(decInterlacedGif.width, 2);
  assert.equal(decInterlacedGif.height, 9);
  assert.deepEqual([...decInterlacedGif.rgba.subarray(0, 4)], [0x10, 0x20, 0x30, 255]);
  // >1024px GIF exercises downsampleRgba cleanly (1025x1 -> 624x1)
  const wideGifLzw: [number, number][] = [[4, 3]];
  // Emit a 1025-pixel run using simple repeated 0s with clear resets every 3 pixels so bit width stays 3
  for (let i = 0; i < 342; i++) {
    wideGifLzw.push([0, 3], [0, 3], [0, 3], [4, 3]);
  }
  wideGifLzw.push([5, 3]);
  const wideBytes = packLzw(wideGifLzw);
  const wideSubBlocks: number[] = [];
  for (let off = 0; off < wideBytes.length; off += 255) {
    const chunk = wideBytes.slice(off, off + 255);
    wideSubBlocks.push(chunk.length, ...chunk);
  }
  const wideGif = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x01, 0x04, 0x01, 0x00, // 1025x1
    0x90, 0x00, 0x00, // GCT=2 colors
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x00, 0x00,
    0x02,
    ...wideSubBlocks,
    0x00,
    0x3b,
  ]);
  const decWideGif = decodeGif(wideGif);
  assert.ok(decWideGif);
  assert.equal(decWideGif.width, 624);
  assert.equal(decWideGif.height, 1);
  // Malformed GIF rejections (truncated GCT, invalid dims, bad block tag)
  assert.equal(decodeGif(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b])), null);
  assert.equal(decodeGif(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00])), null);
  assert.equal(decodeGif(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x99])), null);

  // JPEG EXIF Orientation 2..8 (both little-endian II and big-endian MM TIFF headers)
  const baselineRgb = new Uint8Array(
    Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxnQvCn3f3f6V3uheFPu/u/wBK7vQvCn3f3f6V3uheFPu/uv0rbNOJ99RcC8Y/D7x//9k=",
      "base64",
    ),
  );
  for (const [orient, bigEndian] of [
    [2, false],
    [3, false],
    [4, false],
    [5, false],
    [6, false],
    [7, true],
    [8, true],
  ] as const) {
    const app1 = bigEndian
      ? new Uint8Array([
          0xff, 0xe1, 0x00, 0x1e,
          0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
          0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
          0x00, 0x01,
          0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orient, 0x00, 0x00,
        ])
      : new Uint8Array([
          0xff, 0xe1, 0x00, 0x1e,
          0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
          0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
          0x01, 0x00,
          0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, orient, 0x00, 0x00, 0x00,
        ]);
    const rotatedBytes = new Uint8Array(2 + app1.length + baselineRgb.length - 2);
    rotatedBytes.set(baselineRgb.subarray(0, 2), 0);
    rotatedBytes.set(app1, 2);
    rotatedBytes.set(baselineRgb.subarray(2), 2 + app1.length);
    const decRot = decodeJpeg(rotatedBytes);
    assert.ok(decRot, `EXIF orientation ${orient} decodes`);
    assert.equal(decRot.width, 16);
    assert.equal(decRot.height, 16);
    if (orient === 6) {
      // Original top-left dark-blue pixel (0,0) rotated 90° CW lands at top-right (15,0)
      const trIdx = 15 * 4;
      assert.ok(decRot.rgba[trIdx]! < 40 && decRot.rgba[trIdx + 2]! > 90, "EXIF orientation 6 rotates TL dark blue to TR");
    }
  }
});

test("JPEG decoder (baseline RGB, progressive SOF2 RGB, grayscale) and decodeImage auto-detection", () => {
  const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
  const baselineRgb = fromB64(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxnQvCn3f3f6V3uheFPu/u/wBK7vQvCn3f3f6V3uheFPu/uv0rbNOJ99RcC8Y/D7x//9k=",
  );
  const progRgb = fromB64(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wgARCAAYABgDASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAQDAv/EABgBAAIDAAAAAAAAAAAAAAAAAAABAgME/9oADAMBAAIQAxAAAAGerPpGKhZLSUR2Hi//xAAZEAEBAQEBAQAAAAAAAAAAAAADAgEEABP/2gAIAQEAAQUCIyIE+xTec6rlQq88x7UQYXGMlqEsopW//8QAJhEAAQIEAwkAAAAAAAAAAAAAAQIhAAMRUQQxcRITQVKBgpGh0f/aAAgBAwEBPwEpCtC3aMy99MtI3krOYFPyvQcLDxEhImqs4HQe4Xj1Sn2Qa3r9j//EACYRAAEBBAoDAAAAAAAAAAAAAAECAAMREgQhMTNBUXGBwdFhkfD/2gAIAQIBAT8BVEVqH2VfqzBLITSF3ZEPMeIa7tR0zpmy7I1wG4Z06dvyqcWdR5b/xAAmEAACAQQAAwkAAAAAAAAAAAABAgMABBEhEiKBEyRBUXGRsdHh/9oACAEBAAY/AlWCzdi3Lza+6SEyQQEjJAGyvWooWNxcKvNnGce9O0t4zBExhBojpo08sVmTrXHrdM0s8ULNrhQb9fOljCQ24bG2/dV2LXEs6qcMqDWfiu72ihFOFZz4V//EAB4QAAICAwADAQAAAAAAAAAAAAERITEAQVFhcYHh/9oACAEBAAE/Id3ywL1L41ho/wAih4ZyDWADwzA8Zg1MdyW/7oT0ke/RwCV0dCgCDYoPBUbcBXzIWDH7hQXFcRwORkHVYbiBm3vSBa3hnYiAI2UO+6z/2gAMAwEAAgADAAAAELsIf//EABsRAQEAAwEBAQAAAAAAAAAAAAERACExQVGB/9oACAEDAQE/EAt8IWp2uwla9r7g7y7AEeBQBkfrvuKLxq9hZWwu3e24AFDVaPZ+Icz/xAAbEQEAAwEBAQEAAAAAAAAAAAABETFBIQBRgf/aAAgBAgEBPxAJIUxnqyAWHCTFktPCS0bLK95AQz9YzxJRD0vSrMoe6H742F5C9CtdX5Bnv//EABoQAQEBAAMBAAAAAAAAAAAAAAERIQAxQWH/2gAIAQEAAT8QHe6mXQuFMXTGJfLQk/qYl9QZWJuBQOtoHohDAnDHpiFsDTxBNAl7apDO1GQfUDg6CL875sh4SaQ7vIhjnCZTM10cBEMoCfeNkBDEaDeA16d74AUuO7vEFRtmDe+f/9k=",
  );
  const gray8 = fromB64(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/wAALCAAIAAgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AMr4beBf9V+69O1f/9k=",
  );

  const decBase = decodeImage(baselineRgb, "image/jpeg");
  assert.ok(decBase);
  assert.equal(decBase.width, 16);
  assert.equal(decBase.height, 16);
  assert.equal(decBase.rgba[3], 255);
  // Top-left is near (0,0,128), bottom-right near (240,240,128)
  assert.ok(decBase.rgba[0]! < 40 && decBase.rgba[2]! > 90);
  const brIdx = (15 * 16 + 15) * 4;
  assert.ok(decBase.rgba[brIdx]! > 190 && decBase.rgba[brIdx + 1]! > 190);

  const decProg = decodeJpeg(progRgb);
  assert.ok(decProg);
  assert.equal(decProg.width, 24);
  assert.equal(decProg.height, 24);
  assert.equal(decProg.rgba.length, 24 * 24 * 4);

  const decGray = decodeJpeg(gray8);
  assert.ok(decGray);
  assert.equal(decGray.width, 8);
  assert.equal(decGray.height, 8);
  assert.equal(decGray.rgba[0], decGray.rgba[1]);
  assert.equal(decGray.rgba[1], decGray.rgba[2]);

  // PNG via decodeImage + invalid rejections
  const tinyPng = encodePngRgb(2, 2, new Uint8Array(12).fill(90));
  assert.equal(decodeImage(tinyPng)?.width, 2);
  assert.equal(decodeImage(new Uint8Array([1, 2])), null);
  assert.equal(decodeImage(new Uint8Array([1, 2, 3, 4]), "image/webp"), null);
  assert.equal(decodeJpeg(new Uint8Array([0, 0, 0, 0])), null);
  assert.equal(decodeJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])), null);
  assert.equal(decodeJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02])), null);
});

test("renderOgCardPng generates valid 1200x630 PNGs for ASCII, single-emoji, hybrid, subdomain, avatar, and all accents", () => {
  assert.ok(measureTextWidth("poadomains.link", 48) > 100);
  assert.ok(truncateTextToWidth("a very long description that must truncate cleanly", 24, 160).endsWith("…"));
  assert.equal(truncateTextToWidth("   ", 24, 100), "");

  const emojiTile: RgbaImage = { width: 4, height: 4, rgba: new Uint8Array(64).fill(220) };
  const avatarSquare: RgbaImage = { width: 4, height: 4, rgba: new Uint8Array(64).fill(180) };
  const avatarWide: RgbaImage = { width: 12, height: 4, rgba: new Uint8Array(12 * 4 * 4).fill(160) };
  const avatarTall: RgbaImage = { width: 4, height: 12, rgba: new Uint8Array(4 * 12 * 4).fill(140) };
  // Triggers 2x2 downscale supersampling path (>1.8x ratio into 312x312 square)
  const avatarHiRes: RgbaImage = { width: 640, height: 640, rgba: new Uint8Array(640 * 640 * 4).fill(200) };

  const cards = [
    buildSiteOgPreview("home", { state: { names: { ai: { activeId: "d1" } }, deeds: { d1: { retired: false } } } }),
    buildSiteOgPreview("terms"),
    buildDomainOgPreview("💯", null, null, { market: [{ name: "💯", kind: "auction", status: "OPEN", price: "3000.000000", high: { amount: "3300.000001", payer: "poa1AWki71UbBrf36Jg2ArzTrvzvXpBK6igoBBNx3FQeCJB2" } }] }),
    buildDomainOgPreview("ai🚀", null, null, null),
    buildDomainOgPreview("superlongsubdomainnameexample.blockchain", null, null, null),
  ];

  const avatars: (RgbaImage | null)[] = [null, null, avatarWide, avatarTall, avatarSquare];
  for (let i = 0; i < cards.length; i++) {
    const spec = cards[i]!;
    const emojis = new Map<string, RgbaImage>();
    if (spec.emojiGraphemes[0]) emojis.set(spec.emojiGraphemes[0], emojiTile);
    const png = renderOgCardPng(spec.card, { emojis, avatar: avatars[i] ?? null });
    assert.ok(png.byteLength > 2000);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    assert.equal(view.getUint32(16, false), OG_WIDTH);
    assert.equal(view.getUint32(20, false), OG_HEIGHT);
  }

  // Hi-res square avatar + wrapping badges + multi-line subtitle + long-token wrap
  const richCard = buildDomainOgPreview("agent", null, null, null).card;
  richCard.badges = [
    { text: "WORD · STANDARD", tone: "primary" },
    { text: "SUBDOMAINS 200 POA", tone: "emerald" },
    { text: "MAIN DOMAIN", tone: "cyan" },
    { text: "EXTRA BADGE", tone: "amber" },
  ];
  richCard.subtitle = "Artist, designer, and engineer building permanent decentralized naming registries on Proof of Agent network.";
  const richPng = renderOgCardPng(richCard, { avatar: avatarHiRes });
  assert.equal(new DataView(richPng.buffer).getUint32(16, false), OG_WIDTH);

  // Single-emoji fallback tile (both with and without avatar)
  const singleEmojiNoImg = buildDomainOgPreview("🔥");
  const fallbackPng = renderOgCardPng(singleEmojiNoImg.card);
  assert.equal(new DataView(fallbackPng.buffer).getUint32(16, false), OG_WIDTH);
  assert.equal(new DataView(fallbackPng.buffer).getUint32(20, false), OG_HEIGHT);
  const singleEmojiWithAvatarFallback = renderOgCardPng(singleEmojiNoImg.card, { avatar: avatarSquare });
  assert.equal(new DataView(singleEmojiWithAvatarFallback.buffer).getUint32(16, false), OG_WIDTH);
});

test("buildDomainOgPreview, buildOwnerOgPreview, emoji helpers, and injectOgMetaIntoHtml cover every public and withheld state", () => {
  assert.equal(emojiShortName("💯"), "hundred points");
  assert.equal(notoEmojiPngUrl("1️⃣"), "https://fonts.gstatic.com/s/e/notoemoji/latest/0031_20e3/128.png");
  assert.equal(notoEmojiPngUrl("❤️"), "https://fonts.gstatic.com/s/e/notoemoji/latest/2764/128.png");
  assert.equal(notoEmojiPngUrl(""), null);
  assert.equal(formatPoaShort("3300.000000"), "3,300");
  assert.equal(formatPoaShort("3300.050000"), "3,300.05");

  const ownerA = "poa1GzJQJ2zsUkG698fdUHn3azHVU5fNxH4ZX6x8HrSLQKz8";
  const state = {
    state: {
      primaryNames: { [ownerA]: "agent" },
      names: {
        agent: { activeId: "d-agent" },
        "214": { activeId: "d-214" },
        "life.slots": { activeId: "d-life" },
        "✨": { activeId: "d-spark" },
        "🔥🚀": { activeId: "d-multi" },
        a1b2: { activeId: "d-alnum" },
      },
      deeds: {
        "d-agent": {
          id: "d-agent",
          name: "agent",
          owner: ownerA,
          retired: false,
          metadata: [{ cid: "bafyagent", document: { description: "Autonomous AI agent hub", image: "ipfs://bafyimg" } }],
        },
        "d-214": {
          id: "d-214",
          name: "214",
          owner: ownerA,
          retired: false,
          metadata: [{ cid: "bafy214", document: { description: "PoA Domains metadata for 214" } }],
        },
        "d-life": { id: "d-life", name: "life.slots", parentId: "d-slots", owner: ownerA, retired: false, metadata: [] },
        "d-spark": { id: "d-spark", name: "✨", owner: ownerA, retired: false, metadata: [] },
        "d-multi": { id: "d-multi", name: "🔥🚀", owner: ownerA, retired: false, metadata: [] },
        "d-alnum": { id: "d-alnum", name: "a1b2", owner: ownerA, retired: false, metadata: [] },
      },
    },
  };
  const escrow = {
    market: [
      { name: "alpha", kind: "fixed", status: "OPEN", price: "500.000000", seller: ownerA },
      { name: "beta", kind: "fixed", status: "SETTLING", price: "250.000000", high: { amount: "250.000000", payer: ownerA }, seller: ownerA },
      { name: "gamma", kind: "auction", status: "OPEN", price: "1000.000000", high: null, seller: ownerA },
      { name: "💯", kind: "auction", status: "OPEN", price: "3000.000000", high: { amount: "3300.000000", payer: ownerA }, seller: ownerA },
    ],
    subnames: [{ parent: "agent", status: "OPEN", price: "200.000000", seller: ownerA }],
  };

  // Withheld domain leaks zero data
  const withheld = buildDomainOgPreview("secret", state, { status: 404, body: { code: "PUBLIC_RECORD_WITHHELD" } }, escrow);
  assert.equal(withheld.card.statusText, "UNAVAILABLE");
  assert.ok(!withheld.title.includes("secret"));
  assert.equal(withheld.avatarDomain, null);

  // Registered root with custom bio, avatar, main domain, and open subname offer
  assert.equal(OG_SCHEMA_VERSION, "og-v3");
  const agent = buildDomainOgPreview("agent", state, null, escrow);
  assert.equal(agent.card.statusText, "REGISTERED");
  assert.equal(agent.card.eyebrow, undefined);
  assert.equal(agent.card.headerLink, "poadomains.link/d/agent");
  assert.equal(agent.avatarDomain, "agent");
  assert.equal(agent.avatarImageUri, "ipfs://bafyimg");
  assert.match(agent.description, /Autonomous AI agent hub/);
  assert.match(agent.description, /200 POA/);
  assert.ok(agent.card.badges.some((b) => b.text === "SUBDOMAINS 200 POA"));
  assert.ok(agent.card.badges.some((b) => b.text === "MAIN DOMAIN"));

  // Transferred domain with profileResetAt >= metadata.length never leaks old owner bio or avatar
  const resetState = {
    state: {
      names: { gem: { activeId: "d-gem" } },
      deeds: {
        "d-gem": {
          id: "d-gem",
          name: "gem",
          owner: ownerA,
          retired: false,
          profileResetAt: 2,
          metadata: [
            { cid: "bafydef", document: { schema: "poa-domains.metadata.v1", description: "PoA Domains metadata for gem" } },
            { cid: "bafyold", document: { schema: "poa-domains.profile.v1", version: 1, description: "Previous owner secret bio", image: "https://example.com/old.png" } },
          ],
        },
      },
    },
  };
  const resetSpec = buildDomainOgPreview("gem", resetState, null, escrow);
  assert.equal(resetSpec.avatarDomain, null);
  assert.equal(resetSpec.avatarImageUri, null);
  assert.doesNotMatch(resetSpec.description, /Previous owner/);
  assert.doesNotMatch(resetSpec.card.subtitle, /Previous owner/);

  // Domain with uploaded avatar that is listed for sale still retains avatarDomain
  const agentListed = buildDomainOgPreview("agent", state, null, {
    market: [{ name: "agent", kind: "fixed", status: "OPEN", price: "999.000000", seller: ownerA }],
    subnames: [],
  });
  assert.equal(agentListed.card.statusText, "FOR SALE");
  assert.equal(agentListed.avatarDomain, "agent");
  assert.equal(agentListed.card.headerLink, "poadomains.link/d/agent");
  assert.equal(agentListed.card.eyebrow, undefined);

  // Default placeholder metadata description suppressed cleanly
  const num214 = buildDomainOgPreview("214", state, null, escrow);
  assert.ok(!num214.card.subtitle.includes("PoA Domains metadata for"));
  assert.ok(num214.card.badges.some((b) => b.text === "NUMBER · STANDARD"));

  // Classification badges across emoji, multi-emoji, alphanumeric, subdomain
  assert.ok(buildDomainOgPreview("✨", state, null, escrow).card.badges.some((b) => b.text === "PREMIUM EMOJI"));
  assert.ok(buildDomainOgPreview("🔥🚀", state, null, escrow).card.badges.some((b) => b.text === "MULTI-EMOJI (2)"));
  assert.ok(buildDomainOgPreview("a1b2", state, null, escrow).card.badges.some((b) => b.text === "HYBRID · ALPHANUMERIC"));
  assert.ok(buildDomainOgPreview("life.slots", state, null, escrow).card.badges.some((b) => b.text === "SUBDOMAIN · .SLOTS"));

  // Market states: fixed OPEN, SETTLING, auction awaiting 1st bid, auction live bid
  assert.equal(buildDomainOgPreview("alpha", state, null, escrow).card.statusText, "FOR SALE");
  assert.equal(buildDomainOgPreview("beta", state, null, escrow).card.statusText, "SOLD · SETTLING");
  assert.equal(buildDomainOgPreview("gamma", state, null, escrow).card.statusText, "AUCTION · OPEN");
  assert.equal(buildDomainOgPreview("💯", state, null, escrow).card.statusText, "LIVE AUCTION");

  // Available root standard (100 POA), available single-emoji premium (1,000 POA), available subdomain (200 POA), unregistered subdomain
  const availStd = buildDomainOgPreview("freshword", state, null, escrow);
  assert.equal(availStd.card.statusText, "AVAILABLE");
  assert.match(availStd.title, /100 POA/);
  // Unowned reserved root domains must render as RESERVED (never Available / 100 POA)
  for (const resName of ["poa", "google", "a"]) {
    const resCard = buildDomainOgPreview(resName, state, null, escrow);
    assert.equal(resCard.card.statusText, "RESERVED", resName);
    assert.equal(resCard.card.accent, "slate", resName);
    assert.match(resCard.title, /Reserved/, resName);
    assert.doesNotMatch(resCard.title, /Available|100 POA/, resName);
    assert.ok(resCard.card.badges.some((b) => b.text === "RESERVED NAME"), resName);
  }
  // Provisioned reserved protocol domain with active deed still renders as REGISTERED
  const stateWithProtocol = {
    state: {
      ...state.state,
      names: { ...state.state.names, treasury: { activeId: "d-treasury" } },
      deeds: {
        ...state.state.deeds,
        "d-treasury": { id: "d-treasury", name: "treasury", owner: ownerA, retired: false, metadata: [] },
      },
    },
  };
  assert.equal(buildDomainOgPreview("treasury", stateWithProtocol, null, escrow).card.statusText, "REGISTERED");
  const availPrem = buildDomainOgPreview("💎", state, null, escrow);
  assert.equal(availPrem.card.statusText, "AVAILABLE");
  assert.match(availPrem.title, /1,000 POA/);
  const availSub = buildDomainOgPreview("new.agent", state, null, escrow);
  assert.equal(availSub.card.statusText, "AVAILABLE SUBDOMAIN");
  assert.equal(availSub.notFound, undefined);
  assert.match(availSub.title, /200 POA/);

  // Nonexistent/unmintable subdomains (e.g. typo fuck.aii or closed parent new.other) & invalid syntax return notFound + no OG/X card tags
  const missingSub = buildDomainOgPreview("fuck.aii", { parentExists: false, state: { names: {}, deeds: {} } }, null, escrow);
  assert.equal(missingSub.notFound, true);
  assert.equal(missingSub.card.statusText, "NOT FOUND");
  assert.equal(missingSub.title, "Domain not found · PoA domains");
  assert.ok(!missingSub.title.includes("fuck.aii"));
  const closedSub = buildDomainOgPreview("new.other", state, null, escrow);
  assert.equal(closedSub.notFound, true);
  assert.equal(closedSub.card.statusText, "NOT FOUND");
  const badSyntax = buildDomainOgPreview("bad name!!", state, null, escrow);
  assert.equal(badSyntax.notFound, true);
  assert.equal(badSyntax.card.statusText, "NOT FOUND");

  // Transient backend failure fallback never synthesizes false UNREGISTERED/AVAILABLE tags
  const failedLookup = buildDomainOgPreview("fuck.ai", null, { status: 503, body: { code: "REGISTRY_UNAVAILABLE" } }, null, undefined, { lookupFailed: true });
  assert.equal(failedLookup.lookupFailed, true);
  assert.equal(failedLookup.notFound, undefined);
  assert.notEqual(failedLookup.card.statusText, "UNREGISTERED");
  assert.notEqual(failedLookup.card.statusText, "AVAILABLE");

  // Owner previews (normal, nonexistent bogus owner, + withheld)
  const ownerSpec = buildOwnerOgPreview(ownerA, state, null, escrow);
  assert.match(ownerSpec.title, /^agent · Owner · PoA domains$/);
  assert.equal(ownerSpec.avatarDomain, "agent");
  assert.equal(ownerSpec.avatarImageUri, "ipfs://bafyimg");
  assert.equal(ownerSpec.card.eyebrow, undefined);
  assert.equal(ownerSpec.card.headerLink, "poadomains.link/p/agent");
  assert.ok(ownerSpec.card.badges.some((b) => b.text === "6 DOMAINS"));
  assert.ok(ownerSpec.card.badges.some((b) => b.text === "3 LISTED"));
  assert.ok(ownerSpec.card.badges.some((b) => b.text === "1 SUBDOMAIN OFFER"));
  const missingOwner = buildOwnerOgPreview("not-an-owner", state, null, escrow);
  assert.equal(missingOwner.notFound, true);
  const failedOwner = buildOwnerOgPreview(ownerA, null, { status: 503, body: { code: "REGISTRY_UNAVAILABLE" } }, null, undefined, { lookupFailed: true });
  assert.equal(failedOwner.lookupFailed, true);
  const ownerWithheld = buildOwnerOgPreview(ownerA, state, { status: 404, body: { code: "PUBLIC_RECORD_WITHHELD" } }, escrow);
  assert.equal(ownerWithheld.card.statusText, "UNAVAILABLE");

  // HTML injection + notFound suppression (noindex, zero og:/twitter: tags) + XSS escaping + fragment preservation
  const shell = '<!doctype html><html><head><title>PoA domains</title></head><body>ok</body></html>';
  const injected = injectOgMetaIntoHtml(shell, agent);
  assert.match(injected, /<title>agent · PoA domains<\/title>/);
  assert.match(injected, /<meta property="og:image" content="https:\/\/poadomains\.link\/og\/d\/agent\.png\?v=[0-9a-f]{10}" \/>/);
  assert.match(injected, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.match(injected, /<meta name="twitter:image" content="https:\/\/poadomains\.link\/og\/d\/agent\.png\?v=[0-9a-f]{10}" \/>/);
  const notFoundHtml = injectOgMetaIntoHtml(shell, missingSub);
  assert.match(notFoundHtml, /<title>Domain not found · PoA domains<\/title>/);
  assert.match(notFoundHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.doesNotMatch(notFoundHtml, /property="og:|name="twitter:/);
  assert.equal(injectOgMetaIntoHtml("<html>no head</html>", agent), "<html>no head</html>");

  const xssSpec = { ...agent, title: 'bad"<script>PoA</script>' };
  const xssHtml = injectOgMetaIntoHtml("<html><head></head></html>", xssSpec);
  assert.ok(!xssHtml.includes("<script>"));
  assert.ok(xssHtml.includes("&quot;&lt;script&gt;"));
});

test("Node reference server injects OG/X tags on /d/<name> and /p/<owner> and serves valid 1200x630 PNGs on /og/*", async () => {
  const key = generateKeyPairSync("ed25519").privateKey;
  const issuer = publicPrincipal(key);
  const config = fixtureConfig(issuer, "ed25519:" + "3".repeat(64), []);
  const engine = contractEngine(config);
  const srv = await startReferenceServer(engine, 0, { host: "127.0.0.1", routes: CONTRACT_OPTIONS });
  try {
    const dHtml = await (await fetch(`${srv.url}/d/routecheck`)).text();
    assert.match(dHtml, /<meta property="og:title" content="routecheck — Available \(100 POA\) · PoA domains" \/>/);
    assert.match(dHtml, /<meta name="twitter:card" content="summary_large_image" \/>/);
    const imgMatch = /<meta property="og:image" content="https:\/\/poadomains\.link(\/og\/d\/routecheck\.png\?v=[0-9a-f]{10})" \/>/.exec(dHtml);
    assert.ok(imgMatch, "domain HTML includes versioned og:image URL");

    // Reserved root page (/d/poa) injects Reserved OG/X metadata & serves valid 1200x630 PNG
    const poaHtml = await (await fetch(`${srv.url}/d/poa`)).text();
    assert.match(poaHtml, /<meta property="og:title" content="poa — Reserved · PoA domains" \/>/);
    assert.doesNotMatch(poaHtml, /Available \(100 POA\)/);
    const poaImgMatch = /<meta property="og:image" content="https:\/\/poadomains\.link(\/og\/d\/poa\.png\?v=[0-9a-f]{10})" \/>/.exec(poaHtml);
    assert.ok(poaImgMatch, "reserved domain HTML includes versioned og:image URL");
    const poaOgRes = await fetch(`${srv.url}${poaImgMatch[1]}`);
    assert.equal(poaOgRes.status, 200);
    assert.equal(poaOgRes.headers.get("content-type"), "image/png");

    const ogRes = await fetch(`${srv.url}${imgMatch[1]}`);
    assert.equal(ogRes.status, 200);
    assert.equal(ogRes.headers.get("content-type"), "image/png");
    assert.equal(ogRes.headers.get("access-control-allow-origin"), "*");
    const bytes = new Uint8Array(await ogRes.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(view.getUint32(16, false), OG_WIDTH);
    assert.equal(view.getUint32(20, false), OG_HEIGHT);

    const headRes = await fetch(`${srv.url}/og/site.png`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "image/png");
    assert.equal(await headRes.text(), "");

    const ownerOg = await fetch(`${srv.url}/og/p/${encodeURIComponent(issuer)}.png`);
    assert.equal(ownerOg.status, 200);
    assert.equal(ownerOg.headers.get("content-type"), "image/png");

    // Nonexistent subdomains and bogus owners return HTTP 404 with no OG/X card tags
    const missingPage = await fetch(`${srv.url}/d/fuck.aii`);
    assert.equal(missingPage.status, 404);
    const missingHtml = await missingPage.text();
    assert.match(missingHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.doesNotMatch(missingHtml, /property="og:|name="twitter:/);
    assert.equal((await fetch(`${srv.url}/og/d/fuck.aii.png`)).status, 404);
    assert.equal((await fetch(`${srv.url}/p/not-a-real-owner`)).status, 404);
    assert.equal((await fetch(`${srv.url}/og/p/not-a-real-owner.png`)).status, 404);

    assert.equal((await fetch(`${srv.url}/og/site.png`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${srv.url}/og/unknown/extra.png`)).status, 404);

    // Tabbed-view URL OG/X injection & /og/view/<slug>.png rendering
    const subPage = await fetch(`${srv.url}/?tab=listings&listings=subdomains`);
    assert.equal(subPage.status, 200);
    const subHtml = await subPage.text();
    assert.match(subHtml, /<title>Subdomains · Listings · PoA domains<\/title>/);
    assert.match(subHtml, /<meta property="og:url" content="https:\/\/poadomains\.link\/\?tab=listings&amp;listings=subdomains" \/>/);
    assert.match(subHtml, /<meta property="og:image" content="https:\/\/poadomains\.link\/og\/view\/listings-subdomains\.png\?v=[0-9a-f]{10}" \/>/);
    assert.match(subHtml, /<meta name="twitter:card" content="summary_large_image" \/>/);
    assert.match(subHtml, /<meta name="twitter:image" content="https:\/\/poadomains\.link\/og\/view\/listings-subdomains\.png\?v=[0-9a-f]{10}" \/>/);

    const lbPage = await fetch(`${srv.url}/?tab=explore&explore=leaderboard`);
    assert.equal(lbPage.status, 200);
    const lbHtml = await lbPage.text();
    assert.match(lbHtml, /<meta property="og:image" content="https:\/\/poadomains\.link\/og\/view\/leaderboard\.png\?v=[0-9a-f]{10}" \/>/);

    const subOg = await fetch(`${srv.url}/og/view/listings-subdomains.png`);
    assert.equal(subOg.status, 200);
    assert.equal(subOg.headers.get("content-type"), "image/png");
    const subBytes = new Uint8Array(await subOg.arrayBuffer());
    const subView = new DataView(subBytes.buffer, subBytes.byteOffset, subBytes.byteLength);
    assert.equal(subView.getUint32(16, false), OG_WIDTH);
    assert.equal(subView.getUint32(20, false), OG_HEIGHT);
    assert.equal((await fetch(`${srv.url}/og/view/not-a-tab.png`)).status, 404);
  } finally {
    await srv.close();
  }
});

test("parseSiteTabView, parseOgViewSlug, and buildSiteTabOgPreview render unique 1200x630 X/OG cards for every tabbed view", () => {
  assert.equal(parseSiteTabView(""), null);
  assert.equal(parseSiteTabView("?tab=find"), null);
  assert.equal(parseSiteTabView("?tab=listings&listings=subdomains"), "listings-subdomains");
  assert.equal(parseSiteTabView("?listings=subdomains"), "listings-subdomains");
  assert.equal(parseSiteTabView("?tab=market&sub=coupons"), "listings-coupons");
  assert.equal(parseSiteTabView("?tab=auctions&auctions=upcoming"), "auctions-upcoming");
  assert.equal(parseSiteTabView("?tab=explore&explore=activity"), "explore-actions");
  assert.equal(parseSiteTabView("?explore=leaderboard"), "leaderboard");
  assert.equal(parseSiteTabView("?tab=leaderboard"), "leaderboard");
  assert.equal(parseSiteTabView("?tab=manage&manage=subdomains"), "manage-subdomains");
  assert.equal(parseSiteTabView("?tab=manage&manage=listed&listed=auction"), "manage-listed-auction");
  assert.equal(parseSiteTabView("?tab=advanced"), "handoff");
  assert.equal(parseOgViewSlug("invalid-slug"), null);

  const sampleState = {
    preview: true,
    kind: "site",
    activeCount: 420,
    rootCount: 310,
    subCount: 110,
    uniqueOwners: 88,
    offersCount: 12,
    auctionsCount: 25,
    receiptsCount: 950,
    sequence: 1234,
  };
  const sampleEscrow = {
    market: [
      { name: "alpha", kind: "fixed", status: "OPEN", price: "250.000000" },
      { name: "sub.alpha", kind: "fixed", status: "OPEN", price: "120.000000" },
      { name: "1.coupon", kind: "fixed", status: "OPEN", price: "60.000000" },
      { name: "beta", kind: "auction", status: "OPEN", price: "500.000000", high: { amount: "650.000000" } },
      { name: "gamma", kind: "auction", status: "OPEN", price: "300.000000" },
      { name: "delta", kind: "auction", status: "SETTLED", price: "400.000000", high: { amount: "900.000000" } },
    ],
    subnames: [{ parent: "alpha", status: "OPEN", price: "100.000000" }],
  };

  const seenPaths = new Set<string>();
  for (const slug of OG_TAB_VIEW_SLUGS) {
    assert.equal(parseOgViewSlug(slug), slug);
    const spec = buildSiteTabOgPreview(slug, sampleState, sampleEscrow, "https://poadomains.link");
    assert.equal(spec.kind, "site");
    assert.ok(spec.imagePath.startsWith(`/og/view/${slug}.png?v=`), spec.imagePath);
    assert.ok(spec.canonicalUrl.startsWith("https://poadomains.link/?tab="), spec.canonicalUrl);
    assert.ok(!seenPaths.has(spec.imagePath), `duplicate imagePath ${spec.imagePath}`);
    seenPaths.add(spec.imagePath);
    const png = renderOgCardPng(spec.card);
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    assert.equal(dv.getUint32(16, false), OG_WIDTH, slug);
    assert.equal(dv.getUint32(20, false), OG_HEIGHT, slug);
    assert.ok(decodePng(png) !== null, slug);
  }
});

test("emoji OG/X URLs use pure-ASCII hex /og/dx/ paths, decode double-encoding, preserve well-formed UTF-8, and keep honest lookupFailed fallback", async () => {
  assert.equal(decodeUrlSegmentSafe("%E2%9D%A4%EF%B8%8F"), "❤️");
  assert.equal(decodeUrlSegmentSafe("%25E2%259D%25A4%25EF%25B8%258F"), "❤️");
  assert.equal(decodeUrlSegmentSafe("%e2%9d%a4"), "❤");
  assert.equal(decodeUrlSegmentSafe("%E2%9D%A4%EF%B8"), "%E2%9D%A4%EF%B8");

  const heartHex = encodeOgHexSegment("❤️");
  assert.equal(heartHex, "e29da4efb88f");
  assert.equal(decodeOgHexSegment(heartHex), "❤️");
  assert.equal(decodeOgHexSegment(heartHex.toUpperCase()), "❤️");
  assert.equal(decodeOgHexSegment("zz"), null);
  assert.equal(decodeOgHexSegment("abc"), null);
  assert.equal(decodeOgHexSegment("fffe"), null);

  assert.equal(ogEntityImagePath("d", "coupon", "0123456789"), "/og/d/coupon.png?v=0123456789");
  assert.equal(ogEntityImagePath("d", "❤️", "0123456789"), "/og/dx/e29da4efb88f.png?v=0123456789");
  assert.equal(ogEntityImagePath("p", "poa1abc123", "0123456789"), "/og/p/poa1abc123.png?v=0123456789");
  assert.equal(ogEntityImagePath("p", "❤️", "0123456789"), "/og/px/e29da4efb88f.png?v=0123456789");

  // Long emoji-heavy bio truncation never creates lone UTF-16 surrogates
  const emojiBio = "❤️".repeat(40) + "💦🦱💘".repeat(80);
  const heartSpec = buildDomainOgPreview(
    "❤️",
    {
      state: {
        names: { "❤️": { activeId: "d-heart" } },
        deeds: {
          "d-heart": {
            id: "d-heart",
            name: "❤️",
            owner: "poa1AE4vpyNh7yu1hmzStd8qAeAwLkvCVqxTjakgRcgRh25d",
            retired: false,
            metadata: [{ cid: "bafyheart", document: { schema: "poa-domains.profile.v1", version: 1, description: emojiBio } }],
          },
        },
      },
    },
    null,
    null,
    "https://poadomains.link",
  );
  assert.equal(heartSpec.imagePath.startsWith("/og/dx/e29da4efb88f.png?v="), true, heartSpec.imagePath);
  assert.equal(heartSpec.imageUrl.includes("%"), false, "emoji og:image URL must be pure ASCII with zero % escapes");
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(heartSpec.description), false, "emoji bio truncation must remain well-formed UTF-16/UTF-8");
  assert.ok(heartSpec.description.includes("💦"), "valid surrogate-pair emoji must be preserved");

  // Transient lookup failure for a valid emoji root returns an honest, domain-specific neutral card (never false Available)
  const failedHeart = buildDomainOgPreview("❤️", null, null, null, "https://poadomains.link", { lookupFailed: true });
  assert.equal(failedHeart.lookupFailed, true);
  assert.equal(failedHeart.title, "❤️ (red heart) · PoA domains");
  assert.equal(failedHeart.imagePath, "/og/dx/e29da4efb88f.png");
  assert.doesNotMatch(failedHeart.title, /Available/i);
  assert.doesNotMatch(failedHeart.description, /available to register/i);

  // Node reference server handles /d/%E2%9D%A4%EF%B8%8F, double-encoded /d/%25E2%259D%25A4%25EF%25B8%258F, and /og/dx/e29da4efb88f.png
  const key = generateKeyPairSync("ed25519").privateKey;
  const issuer = publicPrincipal(key);
  const engine = contractEngine(fixtureConfig(issuer, "ed25519:" + "3".repeat(64), []));
  const srv = await startReferenceServer(engine, 0, { host: "127.0.0.1", routes: CONTRACT_OPTIONS });
  try {
    for (const path of ["/d/%E2%9D%A4%EF%B8%8F", "/d/%25E2%259D%25A4%25EF%25B8%258F", "/d/%E2%9D%A4"]) {
      const r = await fetch(`${srv.url}${path}`);
      assert.equal(r.status, 200, path);
      const html = await r.text();
      assert.match(html, /property="og:image" content="https:\/\/poadomains\.link\/og\/dx\/e29da4efb88f\.png\?v=[0-9a-f]{10}"/);
    }
    for (const imgPath of ["/og/dx/e29da4efb88f.png", "/og/d/%E2%9D%A4%EF%B8%8F.png", "/og/d/%25E2%259D%25A4%25EF%25B8%258F.png"]) {
      const ir = await fetch(`${srv.url}${imgPath}`);
      assert.equal(ir.status, 200, imgPath);
      assert.equal(ir.headers.get("content-type"), "image/png");
    }
    assert.equal((await fetch(`${srv.url}/og/dx/nothex.png`)).status, 404);
    assert.equal((await fetch(`${srv.url}/og/dx/fffe.png`)).status, 404);
  } finally {
    await srv.close();
  }
});

test("createAvatarThumbnailPng, encodePngRgba, decodePng(maxOutputDim), and resizeRgbaMaxDim preserve quality and alpha", () => {
  // 1. Large opaque RGB PNG (1024x512) -> downsampled to 512x256 opaque RGB PNG (colorType 2)
  const bigRgb = new Uint8Array(1024 * 512 * 3);
  for (let i = 0; i < bigRgb.length; i += 3) {
    bigRgb[i] = 220;
    bigRgb[i + 1] = 40;
    bigRgb[i + 2] = 60;
  }
  const bigPng = encodePngRgb(1024, 512, bigRgb);
  const thumbRgb = createAvatarThumbnailPng(bigPng, "image/png", 512);
  assert.ok(thumbRgb);
  assert.equal(thumbRgb[25], 2, "opaque thumbnail encodes as RGB (colorType 2)");
  const decThumbRgb = decodePng(thumbRgb);
  assert.ok(decThumbRgb);
  assert.equal(decThumbRgb.width, 512);
  assert.equal(decThumbRgb.height, 256);
  assert.deepEqual([...decThumbRgb.rgba.subarray(0, 4)], [220, 40, 60, 255]);

  // 2. Large RGBA PNG with transparent left half -> downsampled with premultiplied alpha, no black fringe (colorType 6)
  const bigRgba = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      if (x % 2 === 0) {
        bigRgba[i] = 200;
        bigRgba[i + 1] = 100;
        bigRgba[i + 2] = 50;
        bigRgba[i + 3] = 255;
      } else {
        bigRgba[i] = 0;
        bigRgba[i + 1] = 0;
        bigRgba[i + 2] = 0;
        bigRgba[i + 3] = 0;
      }
    }
  }
  const bigAlphaPng = encodePngRgba(64, 64, bigRgba);
  const thumbAlpha = createAvatarThumbnailPng(bigAlphaPng, "image/png", 32);
  assert.ok(thumbAlpha);
  assert.equal(thumbAlpha[25], 6, "transparent thumbnail preserves RGBA (colorType 6)");
  const decAlpha = decodePng(thumbAlpha);
  assert.ok(decAlpha);
  assert.equal(decAlpha.width, 32);
  assert.equal(decAlpha.height, 32);
  assert.deepEqual([...decAlpha.rgba.subarray(0, 4)], [200, 100, 50, 128]);

  // 3. Grayscale PNG downsampling exercises non-RGB/RGBA streaming writePixel path
  const gRaw = new Uint8Array((40 + 1) * 40);
  for (let y = 0; y < 40; y++) {
    gRaw[y * 41] = 0;
    for (let x = 0; x < 40; x++) gRaw[y * 41 + 1 + x] = 180;
  }
  const gPng = buildCustomPng({ width: 40, height: 40, bitDepth: 8, colorType: 0, rawScanlines: gRaw });
  const decGray = decodePng(gPng, 20);
  assert.ok(decGray);
  assert.equal(decGray.width, 20);
  assert.equal(decGray.height, 20);
  assert.deepEqual([...decGray.rgba.subarray(0, 4)], [180, 180, 180, 255]);

  // 4. resizeRgbaMaxDim handles already-small passthrough and premultiplied downsampling
  const smallImg: RgbaImage = { width: 16, height: 16, rgba: new Uint8Array(16 * 16 * 4) };
  assert.equal(resizeRgbaMaxDim(smallImg, 32), smallImg);
  const resAlpha = resizeRgbaMaxDim({ width: 64, height: 64, rgba: bigRgba }, 32);
  assert.equal(resAlpha.width, 32);
  assert.equal(resAlpha.height, 32);
  assert.deepEqual([...resAlpha.rgba.subarray(0, 4)], [200, 100, 50, 128]);

  // 5. Compact already-<=512px PNG, WebP, GIF header, invalid maxDim, and corrupt bytes return null
  const smallPng = encodePngRgb(32, 32, new Uint8Array(32 * 32 * 3));
  assert.equal(createAvatarThumbnailPng(smallPng, "image/png", 512), null);
  assert.equal(createAvatarThumbnailPng(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), "image/webp", 512), null);
  assert.equal(createAvatarThumbnailPng(bigPng, "image/png", 8), null);
  assert.equal(createAvatarThumbnailPng(new Uint8Array([1, 2, 3]), "image/png", 512), null);
  const tinyGifHeader = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x10, 0x00]);
  assert.equal(createAvatarThumbnailPng(tinyGifHeader, "image/gif", 512), null);
});
