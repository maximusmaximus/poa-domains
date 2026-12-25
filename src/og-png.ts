/** Pure-TypeScript 1200x630 PNG generator and decoder for Open Graph / X Card previews.
 * Uses only node:zlib (available in Node 22+ and Cloudflare Workers nodejs_compat); zero WASM or external fonts. */
import { deflateSync, inflateSync } from "node:zlib";
import { decodeGif } from "./og-gif.js";
import { decodeJpeg } from "./og-jpeg.js";

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

export interface RgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export type OgAccent = "cyan" | "emerald" | "amber" | "violet" | "slate";

export interface OgHeroRun {
  kind: "text" | "emoji";
  value: string;
  accent?: boolean;
}

export interface OgBadge {
  text: string;
  tone: "primary" | "muted" | "emerald" | "amber" | "cyan";
}

export const POA_EMOJI_BANNER_GLYPHS = ["🅿️", "🅾️", "🅰️", "Ⓜ️"] as const;

export interface OgPrizePanelRow {
  label: string;
  sub?: string;
  amount: string;
  frac: number;
  tone: "gold" | "silver" | "bronze" | "cyan" | "emerald";
}

export interface OgPrizePanel {
  title: string;
  rows: OgPrizePanelRow[];
  foot?: string;
}

export interface OgRenderCard {
  accent: OgAccent;
  statusText: string;
  headerLink?: string;
  brandBanner?: "poa-emoji";
  eyebrow?: string;
  heroRuns: OgHeroRun[];
  heroCaption?: string;
  badges: OgBadge[];
  subtitle: string;
  prizePanel?: OgPrizePanel;
  footerLeft: string;
  footerRight: string;
}

export interface OgRenderAssets {
  emojis?: ReadonlyMap<string, RgbaImage>;
  avatar?: RgbaImage | null;
}

interface Color {
  r: number;
  g: number;
  b: number;
}

interface Segment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface CompiledGlyph {
  advance: number;
  segments: Segment[];
}

const ACCENTS: Record<
  OgAccent,
  {
    glowA: Color;
    glowB: Color;
    pillBg: Color;
    pillBorder: Color;
    pillText: Color;
    dot: Color;
    highlight: Color;
  }
> = {
  cyan: {
    glowA: { r: 22, g: 184, b: 214 },
    glowB: { r: 245, g: 185, b: 66 },
    pillBg: { r: 14, g: 47, b: 62 },
    pillBorder: { r: 56, g: 196, b: 222 },
    pillText: { r: 162, g: 242, b: 255 },
    dot: { r: 62, g: 228, b: 242 },
    highlight: { r: 92, g: 225, b: 230 },
  },
  emerald: {
    glowA: { r: 16, g: 185, b: 129 },
    glowB: { r: 34, g: 211, b: 238 },
    pillBg: { r: 12, g: 52, b: 42 },
    pillBorder: { r: 52, g: 211, b: 153 },
    pillText: { r: 167, g: 243, b: 208 },
    dot: { r: 52, g: 211, b: 153 },
    highlight: { r: 74, g: 222, b: 128 },
  },
  amber: {
    glowA: { r: 245, g: 158, b: 11 },
    glowB: { r: 34, g: 211, b: 238 },
    pillBg: { r: 60, g: 40, b: 12 },
    pillBorder: { r: 251, g: 191, b: 36 },
    pillText: { r: 254, g: 235, b: 170 },
    dot: { r: 251, g: 191, b: 36 },
    highlight: { r: 253, g: 206, b: 78 },
  },
  violet: {
    glowA: { r: 139, g: 92, b: 246 },
    glowB: { r: 34, g: 211, b: 238 },
    pillBg: { r: 38, g: 26, b: 68 },
    pillBorder: { r: 167, g: 139, b: 250 },
    pillText: { r: 221, g: 214, b: 254 },
    dot: { r: 167, g: 139, b: 250 },
    highlight: { r: 196, g: 181, b: 253 },
  },
  slate: {
    glowA: { r: 71, g: 103, b: 128 },
    glowB: { r: 51, g: 75, b: 96 },
    pillBg: { r: 24, g: 37, b: 49 },
    pillBorder: { r: 110, g: 138, b: 160 },
    pillText: { r: 196, g: 213, b: 226 },
    dot: { r: 148, g: 163, b: 184 },
    highlight: { r: 148, g: 182, b: 206 },
  },
};

/* ---------- Compact Geometric Vector Font (0..1 y where baseline=0.80, cap=0.14, x-height=0.38) ---------- */
function arcSegs(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  degStart: number,
  degEnd: number,
  steps = 12,
): Segment[] {
  const out: Segment[] = [];
  const a0 = (degStart * Math.PI) / 180;
  const a1 = (degEnd * Math.PI) / 180;
  let px = cx + Math.cos(a0) * rx;
  let py = cy + Math.sin(a0) * ry;
  for (let i = 1; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    const nx = cx + Math.cos(a) * rx;
    const ny = cy + Math.sin(a) * ry;
    out.push({ x0: px, y0: py, x1: nx, y1: ny });
    px = nx;
    py = ny;
  }
  return out;
}

function poly(...pts: [number, number][]): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    out.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
  }
  return out;
}

function quad(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, steps = 10): Segment[] {
  const out: Segment[] = [];
  let px = x0;
  let py = y0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const nx = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
    const ny = mt * mt * y0 + 2 * mt * t * cy + t * t * y1;
    out.push({ x0: px, y0: py, x1: nx, y1: ny });
    px = nx;
    py = ny;
  }
  return out;
}

function dot(x: number, y: number): Segment[] {
  return [{ x0: x, y0: y, x1: x + 0.001, y1: y }];
}

function buildFont(): Map<string, CompiledGlyph> {
  const m = new Map<string, CompiledGlyph>();
  const add = (ch: string, advance: number, ...parts: Segment[][]) => {
    m.set(ch, { advance, segments: parts.flat() });
  };

  add(" ", 0.34);

  // Uppercase A-Z (cap 0.14 .. baseline 0.80)
  add("A", 0.72, poly([0.08, 0.80], [0.36, 0.14], [0.64, 0.80]), poly([0.19, 0.57], [0.53, 0.57]));
  add(
    "B",
    0.68,
    poly([0.12, 0.80], [0.12, 0.14], [0.40, 0.14]),
    arcSegs(0.40, 0.30, 0.18, 0.16, -90, 90, 10),
    poly([0.40, 0.46], [0.12, 0.46]),
    poly([0.12, 0.46], [0.43, 0.46]),
    arcSegs(0.43, 0.63, 0.19, 0.17, -90, 90, 10),
    poly([0.43, 0.80], [0.12, 0.80]),
  );
  add("C", 0.70, arcSegs(0.39, 0.47, 0.29, 0.33, -42, -318, 18));
  add("D", 0.72, poly([0.12, 0.80], [0.12, 0.14], [0.34, 0.14]), arcSegs(0.34, 0.47, 0.30, 0.33, -90, 90, 14), poly([0.34, 0.80], [0.12, 0.80]));
  add("E", 0.62, poly([0.54, 0.14], [0.12, 0.14], [0.12, 0.80], [0.54, 0.80]), poly([0.12, 0.46], [0.47, 0.46]));
  add("F", 0.58, poly([0.52, 0.14], [0.12, 0.14], [0.12, 0.80]), poly([0.12, 0.47], [0.45, 0.47]));
  add("G", 0.74, arcSegs(0.40, 0.47, 0.30, 0.33, -42, -352, 20), poly([0.42, 0.49], [0.66, 0.49], [0.66, 0.78]));
  add("H", 0.72, poly([0.12, 0.14], [0.12, 0.80]), poly([0.60, 0.14], [0.60, 0.80]), poly([0.12, 0.46], [0.60, 0.46]));
  add("I", 0.32, poly([0.16, 0.14], [0.16, 0.80]));
  add("J", 0.56, poly([0.44, 0.14], [0.44, 0.61]), arcSegs(0.26, 0.61, 0.18, 0.19, 0, 168, 12));
  add("K", 0.68, poly([0.12, 0.14], [0.12, 0.80]), poly([0.58, 0.14], [0.14, 0.50]), poly([0.27, 0.40], [0.60, 0.80]));
  add("L", 0.58, poly([0.12, 0.14], [0.12, 0.80], [0.52, 0.80]));
  add("M", 0.84, poly([0.11, 0.80], [0.11, 0.14], [0.42, 0.62], [0.73, 0.14], [0.73, 0.80]));
  add("N", 0.72, poly([0.12, 0.80], [0.12, 0.14], [0.60, 0.80], [0.60, 0.14]));
  add("O", 0.76, arcSegs(0.38, 0.47, 0.29, 0.33, 0, 360, 22));
  add("P", 0.66, poly([0.12, 0.80], [0.12, 0.14], [0.39, 0.14]), arcSegs(0.39, 0.32, 0.20, 0.18, -90, 90, 12), poly([0.39, 0.50], [0.12, 0.50]));
  add("Q", 0.76, arcSegs(0.38, 0.47, 0.29, 0.33, 0, 360, 22), poly([0.46, 0.62], [0.68, 0.84]));
  add(
    "R",
    0.68,
    poly([0.12, 0.80], [0.12, 0.14], [0.39, 0.14]),
    arcSegs(0.39, 0.31, 0.20, 0.17, -90, 90, 12),
    poly([0.39, 0.48], [0.12, 0.48]),
    poly([0.37, 0.48], [0.60, 0.80]),
  );
  add(
    "S",
    0.64,
    arcSegs(0.33, 0.30, 0.22, 0.16, -24, -260, 14),
    quad(0.28, 0.45, 0.36, 0.47, 0.42, 0.49, 6),
    arcSegs(0.32, 0.63, 0.23, 0.17, -65, 162, 14),
  );
  add("T", 0.64, poly([0.07, 0.14], [0.57, 0.14]), poly([0.32, 0.14], [0.32, 0.80]));
  add("U", 0.72, poly([0.12, 0.14], [0.12, 0.56]), arcSegs(0.36, 0.56, 0.24, 0.24, 180, 0, 14), poly([0.60, 0.56], [0.60, 0.14]));
  add("V", 0.68, poly([0.08, 0.14], [0.34, 0.80], [0.60, 0.14]));
  add("W", 0.92, poly([0.07, 0.14], [0.24, 0.80], [0.46, 0.28], [0.68, 0.80], [0.85, 0.14]));
  add("X", 0.68, poly([0.10, 0.14], [0.58, 0.80]), poly([0.58, 0.14], [0.10, 0.80]));
  add("Y", 0.66, poly([0.08, 0.14], [0.33, 0.48], [0.58, 0.14]), poly([0.33, 0.48], [0.33, 0.80]));
  add("Z", 0.64, poly([0.10, 0.14], [0.55, 0.14], [0.10, 0.80], [0.56, 0.80]));

  // Lowercase a-z (x-height 0.37 .. baseline 0.80, descender 0.96)
  add(
    "a",
    0.58,
    arcSegs(0.28, 0.585, 0.20, 0.215, 0, 360, 18),
    poly([0.48, 0.37], [0.48, 0.80]),
  );
  add("b", 0.60, poly([0.11, 0.12], [0.11, 0.80]), arcSegs(0.31, 0.585, 0.20, 0.215, 0, 360, 18));
  add("c", 0.54, arcSegs(0.30, 0.585, 0.20, 0.215, -40, -320, 16));
  add("d", 0.60, arcSegs(0.29, 0.585, 0.20, 0.215, 0, 360, 18), poly([0.49, 0.12], [0.49, 0.80]));
  add("e", 0.58, poly([0.10, 0.57], [0.49, 0.57]), arcSegs(0.295, 0.585, 0.20, 0.215, 0, -315, 18));
  add("f", 0.38, arcSegs(0.28, 0.22, 0.11, 0.10, -80, -180, 8), poly([0.17, 0.22], [0.17, 0.80]), poly([0.06, 0.38], [0.33, 0.38]));
  add(
    "g",
    0.60,
    arcSegs(0.29, 0.58, 0.20, 0.21, 0, 360, 18),
    poly([0.49, 0.37], [0.49, 0.82]),
    arcSegs(0.29, 0.82, 0.20, 0.14, 0, 155, 12),
  );
  add("h", 0.58, poly([0.11, 0.12], [0.11, 0.80]), arcSegs(0.295, 0.52, 0.185, 0.15, 180, 360, 12), poly([0.48, 0.52], [0.48, 0.80]));
  add("i", 0.26, poly([0.13, 0.38], [0.13, 0.80]), dot(0.13, 0.19));
  add("j", 0.28, poly([0.17, 0.38], [0.17, 0.83]), arcSegs(0.08, 0.83, 0.09, 0.12, 0, 145, 8), dot(0.17, 0.19));
  add("k", 0.54, poly([0.11, 0.12], [0.11, 0.80]), poly([0.46, 0.37], [0.13, 0.60]), poly([0.24, 0.52], [0.48, 0.80]));
  add("l", 0.26, poly([0.13, 0.12], [0.13, 0.80]));
  add(
    "m",
    0.86,
    poly([0.10, 0.37], [0.10, 0.80]),
    arcSegs(0.265, 0.51, 0.165, 0.14, 180, 360, 10),
    poly([0.43, 0.51], [0.43, 0.80]),
    arcSegs(0.595, 0.51, 0.165, 0.14, 180, 360, 10),
    poly([0.76, 0.51], [0.76, 0.80]),
  );
  add("n", 0.58, poly([0.11, 0.37], [0.11, 0.80]), arcSegs(0.295, 0.52, 0.185, 0.15, 180, 360, 12), poly([0.48, 0.52], [0.48, 0.80]));
  add("o", 0.60, arcSegs(0.30, 0.585, 0.21, 0.215, 0, 360, 18));
  add("p", 0.60, poly([0.11, 0.37], [0.11, 0.96]), arcSegs(0.31, 0.585, 0.20, 0.215, 0, 360, 18));
  add("q", 0.60, arcSegs(0.29, 0.585, 0.20, 0.215, 0, 360, 18), poly([0.49, 0.37], [0.49, 0.96]));
  add("r", 0.38, poly([0.11, 0.37], [0.11, 0.80]), arcSegs(0.27, 0.50, 0.16, 0.13, 180, 295, 8));
  add(
    "s",
    0.52,
    arcSegs(0.26, 0.475, 0.165, 0.105, -22, -255, 10),
    quad(0.22, 0.575, 0.28, 0.59, 0.34, 0.605, 5),
    arcSegs(0.26, 0.695, 0.17, 0.105, -60, 160, 10),
  );
  add("t", 0.38, poly([0.18, 0.20], [0.18, 0.70]), arcSegs(0.27, 0.70, 0.09, 0.10, 180, 80, 8), poly([0.06, 0.38], [0.33, 0.38]));
  add("u", 0.58, poly([0.11, 0.37], [0.11, 0.65]), arcSegs(0.295, 0.65, 0.185, 0.15, 180, 0, 12), poly([0.48, 0.37], [0.48, 0.80]));
  add("v", 0.54, poly([0.07, 0.37], [0.27, 0.80], [0.47, 0.37]));
  add("w", 0.78, poly([0.06, 0.37], [0.21, 0.80], [0.39, 0.44], [0.57, 0.80], [0.72, 0.37]));
  add("x", 0.54, poly([0.08, 0.37], [0.46, 0.80]), poly([0.46, 0.37], [0.08, 0.80]));
  add("y", 0.54, poly([0.07, 0.37], [0.27, 0.80]), poly([0.47, 0.37], [0.19, 0.96]));
  add("z", 0.52, poly([0.08, 0.37], [0.44, 0.37], [0.08, 0.80], [0.45, 0.80]));

  // Digits 0-9
  add("0", 0.64, arcSegs(0.32, 0.47, 0.22, 0.33, 0, 360, 20));
  add("1", 0.46, poly([0.12, 0.27], [0.26, 0.14], [0.26, 0.80]), poly([0.11, 0.80], [0.40, 0.80]));
  add("2", 0.62, arcSegs(0.31, 0.31, 0.21, 0.17, 195, 395, 14), quad(0.50, 0.42, 0.38, 0.56, 0.10, 0.80, 10), poly([0.10, 0.80], [0.54, 0.80]));
  add("3", 0.62, arcSegs(0.30, 0.30, 0.20, 0.16, -155, 90, 14), arcSegs(0.31, 0.63, 0.22, 0.17, -90, 160, 14));
  add("4", 0.64, poly([0.45, 0.80], [0.45, 0.14], [0.08, 0.58], [0.56, 0.58]));
  add("5", 0.62, poly([0.50, 0.14], [0.15, 0.14], [0.13, 0.44]), arcSegs(0.31, 0.60, 0.21, 0.20, -135, 155, 14));
  add("6", 0.62, arcSegs(0.34, 0.34, 0.22, 0.20, -45, -180, 10), poly([0.12, 0.34], [0.11, 0.60]), arcSegs(0.32, 0.60, 0.21, 0.20, 0, 360, 18));
  add("7", 0.58, poly([0.09, 0.14], [0.51, 0.14], [0.23, 0.80]));
  add("8", 0.62, arcSegs(0.31, 0.30, 0.19, 0.16, 0, 360, 16), arcSegs(0.31, 0.63, 0.21, 0.17, 0, 360, 18));
  add("9", 0.62, arcSegs(0.30, 0.34, 0.21, 0.20, 0, 360, 18), poly([0.51, 0.34], [0.50, 0.60]), arcSegs(0.28, 0.60, 0.22, 0.20, 0, 135, 10));

  // Punctuation & symbols
  add(".", 0.26, dot(0.13, 0.78));
  add(",", 0.26, poly([0.14, 0.77], [0.09, 0.90]));
  add(":", 0.26, dot(0.13, 0.42), dot(0.13, 0.76));
  add(";", 0.26, dot(0.13, 0.42), poly([0.14, 0.77], [0.09, 0.90]));
  add("!", 0.28, poly([0.14, 0.14], [0.14, 0.60]), dot(0.14, 0.78));
  add("?", 0.56, arcSegs(0.28, 0.28, 0.17, 0.14, 195, 420, 12), poly([0.36, 0.41], [0.28, 0.52], [0.28, 0.60]), dot(0.28, 0.78));
  add("-", 0.42, poly([0.09, 0.52], [0.33, 0.52]));
  add("–", 0.52, poly([0.08, 0.52], [0.44, 0.52]));
  add("—", 0.68, poly([0.08, 0.52], [0.60, 0.52]));
  add("_", 0.54, poly([0.06, 0.86], [0.48, 0.86]));
  add("/", 0.44, poly([0.35, 0.12], [0.09, 0.84]));
  add("\\", 0.44, poly([0.09, 0.12], [0.35, 0.84]));
  add("(", 0.34, arcSegs(0.32, 0.48, 0.19, 0.38, 120, 240, 12));
  add(")", 0.34, arcSegs(0.02, 0.48, 0.19, 0.38, -60, 60, 12));
  add("[", 0.34, poly([0.26, 0.12], [0.12, 0.12], [0.12, 0.86], [0.26, 0.86]));
  add("]", 0.34, poly([0.08, 0.12], [0.22, 0.12], [0.22, 0.86], [0.08, 0.86]));
  add("+", 0.56, poly([0.09, 0.50], [0.47, 0.50]), poly([0.28, 0.31], [0.28, 0.69]));
  add("=", 0.56, poly([0.09, 0.41], [0.47, 0.41]), poly([0.09, 0.59], [0.47, 0.59]));
  add("'", 0.22, poly([0.11, 0.14], [0.11, 0.29]));
  add("’", 0.22, poly([0.11, 0.14], [0.11, 0.29]));
  add('"', 0.38, poly([0.11, 0.14], [0.11, 0.29]), poly([0.27, 0.14], [0.27, 0.29]));
  add("·", 0.34, dot(0.17, 0.50));
  add("•", 0.38, arcSegs(0.19, 0.50, 0.06, 0.06, 0, 360, 10));
  add("…", 0.68, dot(0.13, 0.78), dot(0.34, 0.78), dot(0.55, 0.78));
  add("→", 0.74, poly([0.08, 0.50], [0.64, 0.50]), poly([0.46, 0.32], [0.64, 0.50], [0.46, 0.68]));
  add("#", 0.62, poly([0.22, 0.16], [0.16, 0.80]), poly([0.46, 0.16], [0.40, 0.80]), poly([0.08, 0.38], [0.54, 0.38]), poly([0.06, 0.60], [0.52, 0.60]));
  add("$", 0.62, poly([0.31, 0.08], [0.31, 0.86]), arcSegs(0.31, 0.31, 0.20, 0.14, -20, -255, 12), arcSegs(0.31, 0.62, 0.21, 0.15, -70, 160, 12));
  add("%", 0.76, poly([0.62, 0.16], [0.14, 0.80]), arcSegs(0.22, 0.28, 0.10, 0.11, 0, 360, 12), arcSegs(0.54, 0.68, 0.10, 0.11, 0, 360, 12));
  add(
    "&",
    0.70,
    arcSegs(0.31, 0.27, 0.14, 0.13, 35, -240, 12),
    poly([0.21, 0.37], [0.57, 0.80]),
    arcSegs(0.30, 0.62, 0.19, 0.18, 195, 35, 16),
    poly([0.46, 0.72], [0.58, 0.49]),
  );
  add("@", 0.82, arcSegs(0.41, 0.50, 0.15, 0.16, 0, 360, 14), poly([0.56, 0.34], [0.56, 0.64]), arcSegs(0.41, 0.50, 0.31, 0.34, 42, -330, 20));
  add("|", 0.26, poly([0.13, 0.10], [0.13, 0.88]));
  add("*", 0.48, poly([0.24, 0.18], [0.24, 0.46]), poly([0.11, 0.25], [0.37, 0.39]), poly([0.37, 0.25], [0.11, 0.39]));

  return m;
}

const FONT = buildFont();

function glyphFor(ch: string): CompiledGlyph {
  return FONT.get(ch) ?? FONT.get(ch.toUpperCase()) ?? FONT.get(" ")!;
}

export function measureTextWidth(text: string, size: number, tracking = 0.02): number {
  let w = 0;
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    w += glyphFor(chars[i]!).advance * size;
    if (i < chars.length - 1) w += size * tracking;
  }
  return w;
}

export function truncateTextToWidth(text: string, size: number, maxWidth: number, tracking = 0.02): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (measureTextWidth(clean, size, tracking) <= maxWidth) return clean;
  const ell = "…";
  const ellW = measureTextWidth(ell, size, tracking);
  const chars = [...clean];
  let out = "";
  let w = 0;
  for (const ch of chars) {
    const cw = glyphFor(ch).advance * size + size * tracking;
    if (w + cw + ellW > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out.trimEnd() + ell;
}

function wrapTextToLines(text: string, size: number, maxWidth: number, maxLines: number, tracking = 0.02): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || maxLines <= 0) return [];
  if (measureTextWidth(clean, size, tracking) <= maxWidth) return [clean];
  const words = clean.split(" ");
  const lines: string[] = [];
  let cur = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const candidate = cur ? `${cur} ${word}` : word;
    if (measureTextWidth(candidate, size, tracking) <= maxWidth) {
      cur = candidate;
    } else if (!cur) {
      lines.push(truncateTextToWidth(word, size, maxWidth, tracking));
      if (lines.length >= maxLines) return lines;
    } else {
      lines.push(cur.replace(/\s*[·•]\s*$/, ""));
      if (lines.length >= maxLines - 1) {
        const rest = words.slice(i).join(" ").replace(/^[·•]\s*/, "");
        if (rest) lines.push(truncateTextToWidth(rest, size, maxWidth, tracking));
        return lines;
      }
      cur = word === "·" || word === "•" ? "" : word;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

/* ---------- RGB Canvas with Smooth SDF Primitives & Alpha Blending ---------- */
class Canvas {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;

  constructor(width = OG_WIDTH, height = OG_HEIGHT) {
    this.width = width;
    this.height = height;
    this.rgb = new Uint8Array(width * height * 3);
  }

  blendPixel(x: number, y: number, r: number, g: number, b: number, a: number): void {
    if (a <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = (y * this.width + x) * 3;
    if (a >= 0.999) {
      this.rgb[i] = r;
      this.rgb[i + 1] = g;
      this.rgb[i + 2] = b;
      return;
    }
    const inv = 1 - a;
    this.rgb[i] = Math.round(this.rgb[i]! * inv + r * a);
    this.rgb[i + 1] = Math.round(this.rgb[i + 1]! * inv + g * a);
    this.rgb[i + 2] = Math.round(this.rgb[i + 2]! * inv + b * a);
  }

  fillBackground(glowA: Color, glowB: Color): void {
    const w = this.width;
    const h = this.height;
    const g1x = w * 0.16;
    const g1y = h * 0.18;
    const g1r2 = 560 * 560;
    const g2x = w * 0.88;
    const g2y = h * 0.86;
    const g2r2 = 520 * 520;

    for (let y = 0; y < h; y++) {
      const ty = y / (h - 1);
      const baseR = 6 + ty * 6;
      const baseG = 15 + ty * 13;
      const baseB = 24 + ty * 19;
      const dy1 = y - g1y;
      const dy12 = dy1 * dy1;
      const dy2 = y - g2y;
      const dy22 = dy2 * dy2;
      const rowDot = y % 28 === 14;
      for (let x = 0; x < w; x++) {
        const dx1 = x - g1x;
        const d1 = Math.max(0, 1 - (dx1 * dx1 + dy12) / g1r2);
        const w1 = d1 * d1 * 0.28;
        const dx2 = x - g2x;
        const d2 = Math.max(0, 1 - (dx2 * dx2 + dy22) / g2r2);
        const w2 = d2 * d2 * 0.18;

        let r = baseR + glowA.r * w1 + glowB.r * w2;
        let g = baseG + glowA.g * w1 + glowB.g * w2;
        let b = baseB + glowA.b * w1 + glowB.b * w2;

        if (rowDot && x % 28 === 14) {
          r += 11;
          g += 18;
          b += 24;
        }
        const i = (y * w + x) * 3;
        this.rgb[i] = r > 255 ? 255 : Math.round(r);
        this.rgb[i + 1] = g > 255 ? 255 : Math.round(g);
        this.rgb[i + 2] = b > 255 ? 255 : Math.round(b);
      }
    }
  }

  fillRoundRect(
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
    fill: Color,
    fillAlpha = 1,
    border?: { color: Color; width: number; alpha?: number },
  ): void {
    const r = Math.min(radius, w / 2, h / 2);
    const cx = x + w / 2;
    const cy = y + h / 2;
    const bx = w / 2 - r;
    const by = h / 2 - r;
    const bw = border?.width ?? 0;
    const bAlpha = border?.alpha ?? 1;
    const x0 = Math.max(0, Math.floor(x - bw - 2));
    const y0 = Math.max(0, Math.floor(y - bw - 2));
    const x1 = Math.min(this.width - 1, Math.ceil(x + w + bw + 2));
    const y1 = Math.min(this.height - 1, Math.ceil(y + h + bw + 2));

    for (let py = y0; py <= y1; py++) {
      const qy = Math.abs(py + 0.5 - cy) - by;
      const my = Math.max(qy, 0);
      const my2 = my * my;
      for (let px = x0; px <= x1; px++) {
        const qx = Math.abs(px + 0.5 - cx) - bx;
        const mx = Math.max(qx, 0);
        const sd = Math.sqrt(mx * mx + my2) + Math.min(Math.max(qx, qy), 0) - r;
        const inner = clamp01(0.5 - sd);
        if (inner > 0 && fillAlpha > 0) {
          this.blendPixel(px, py, fill.r, fill.g, fill.b, inner * fillAlpha);
        }
        if (border && bw > 0) {
          const edge = clamp01(0.5 - Math.abs(sd + bw * 0.5) + bw * 0.5);
          if (edge > 0) {
            this.blendPixel(px, py, border.color.r, border.color.g, border.color.b, edge * bAlpha);
          }
        }
      }
    }
  }

  fillCircle(cx: number, cy: number, r: number, color: Color, alpha = 1): void {
    const x0 = Math.max(0, Math.floor(cx - r - 2));
    const y0 = Math.max(0, Math.floor(cy - r - 2));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + r + 2));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + r + 2));
    for (let py = y0; py <= y1; py++) {
      const dy = py + 0.5 - cy;
      const dy2 = dy * dy;
      for (let px = x0; px <= x1; px++) {
        const dx = px + 0.5 - cx;
        const d = Math.sqrt(dx * dx + dy2);
        const cov = clamp01(r + 0.5 - d);
        if (cov > 0) this.blendPixel(px, py, color.r, color.g, color.b, cov * alpha);
      }
    }
  }

  fillHLine(x: number, y: number, w: number, color: Color, alpha = 1): void {
    const iy = Math.round(y);
    if (iy < 0 || iy >= this.height) return;
    const x0 = Math.max(0, Math.floor(x));
    const x1 = Math.min(this.width - 1, Math.ceil(x + w));
    for (let px = x0; px <= x1; px++) {
      this.blendPixel(px, iy, color.r, color.g, color.b, alpha);
    }
  }

  drawText(
    text: string,
    x: number,
    y: number,
    size: number,
    color: Color,
    options?: { weight?: number; tracking?: number; alpha?: number },
  ): number {
    const tracking = options?.tracking ?? 0.02;
    const weight = options?.weight ?? 0.062;
    const baseAlpha = options?.alpha ?? 1;
    const strokeR = Math.max(0.85, size * weight);
    const pad = Math.ceil(strokeR + 2);
    let cursor = x;

    for (const ch of [...text]) {
      const g = glyphFor(ch);
      if (g.segments.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const s of g.segments) {
          const sx0 = cursor + s.x0 * size;
          const sy0 = y + s.y0 * size;
          const sx1 = cursor + s.x1 * size;
          const sy1 = y + s.y1 * size;
          if (sx0 < minX) minX = sx0;
          if (sx1 < minX) minX = sx1;
          if (sy0 < minY) minY = sy0;
          if (sy1 < minY) minY = sy1;
          if (sx0 > maxX) maxX = sx0;
          if (sx1 > maxX) maxX = sx1;
          if (sy0 > maxY) maxY = sy0;
          if (sy1 > maxY) maxY = sy1;
        }
        const bx0 = Math.max(0, Math.floor(minX - pad));
        const by0 = Math.max(0, Math.floor(minY - pad));
        const bx1 = Math.min(this.width - 1, Math.ceil(maxX + pad));
        const by1 = Math.min(this.height - 1, Math.ceil(maxY + pad));
        const bw = bx1 - bx0 + 1;
        const bh = by1 - by0 + 1;
        if (bw > 0 && bh > 0) {
          const covBuf = new Uint8Array(bw * bh);
          const edgeR = strokeR + 0.65;
          for (const s of g.segments) {
            const ax = cursor + s.x0 * size;
            const ay = y + s.y0 * size;
            const dx = cursor + s.x1 * size - ax;
            const dy = y + s.y1 * size - ay;
            const len2 = dx * dx + dy * dy;
            const sx0 = Math.max(bx0, Math.floor(Math.min(ax, ax + dx) - edgeR - 1));
            const sx1 = Math.min(bx1, Math.ceil(Math.max(ax, ax + dx) + edgeR + 1));
            const sy0 = Math.max(by0, Math.floor(Math.min(ay, ay + dy) - edgeR - 1));
            const sy1 = Math.min(by1, Math.ceil(Math.max(ay, ay + dy) + edgeR + 1));
            for (let py = sy0; py <= sy1; py++) {
              const wy = py + 0.5 - ay;
              const rowOff = (py - by0) * bw - bx0;
              for (let px = sx0; px <= sx1; px++) {
                const wx = px + 0.5 - ax;
                let t = len2 > 1e-6 ? (wx * dx + wy * dy) / len2 : 0;
                if (t < 0) t = 0;
                else if (t > 1) t = 1;
                const ex = wx - dx * t;
                const ey = wy - dy * t;
                const dist = Math.sqrt(ex * ex + ey * ey);
                const c = clamp01((edgeR - dist) / 1.3);
                if (c > 0) {
                  const u8 = Math.round(c * 255);
                  const idx = rowOff + px;
                  if (u8 > covBuf[idx]!) covBuf[idx] = u8;
                }
              }
            }
          }
          for (let py = by0; py <= by1; py++) {
            const rowOff = (py - by0) * bw;
            for (let px = bx0; px <= bx1; px++) {
              const u8 = covBuf[rowOff + (px - bx0)]!;
              if (u8 > 0) {
                this.blendPixel(px, py, color.r, color.g, color.b, (u8 / 255) * baseAlpha);
              }
            }
          }
        }
      }
      cursor += (g.advance + tracking) * size;
    }
    return cursor - x;
  }

  blitRgba(
    img: RgbaImage,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    options?: { circle?: boolean; radius?: number; cover?: boolean },
  ): void {
    const x0 = Math.max(0, Math.floor(dx));
    const y0 = Math.max(0, Math.floor(dy));
    const x1 = Math.min(this.width - 1, Math.ceil(dx + dw) - 1);
    const y1 = Math.min(this.height - 1, Math.ceil(dy + dh) - 1);
    const cx = dx + dw / 2;
    const cy = dy + dh / 2;
    const rad = Math.min(dw, dh) / 2;
    const rr = options?.radius ? Math.min(options.radius, dw / 2, dh / 2) : 0;
    const rbx = dw / 2 - rr;
    const rby = dh / 2 - rr;

    let cropX = 0;
    let cropY = 0;
    let cropW = img.width;
    let cropH = img.height;
    if (options?.cover && img.width > 0 && img.height > 0 && dw > 0 && dh > 0) {
      const srcAspect = img.width / img.height;
      const dstAspect = dw / dh;
      if (srcAspect > dstAspect) {
        cropW = img.height * dstAspect;
        cropX = (img.width - cropW) / 2;
      } else if (srcAspect < dstAspect) {
        cropH = img.width / dstAspect;
        cropY = (img.height - cropH) / 2;
      }
    }

    const scaleX = cropW / dw;
    const scaleY = cropH / dh;
    const supersample = scaleX > 1.8 || scaleY > 1.8;
    const sampleBilinear = (sx: number, sy: number): [number, number, number, number] => {
      const ix0 = clampInt(Math.floor(sx), 0, img.width - 1);
      const ix1 = clampInt(ix0 + 1, 0, img.width - 1);
      const iy0 = clampInt(Math.floor(sy), 0, img.height - 1);
      const iy1 = clampInt(iy0 + 1, 0, img.height - 1);
      const fx = clamp01(sx - ix0);
      const fy = clamp01(sy - iy0);
      const i00 = (iy0 * img.width + ix0) * 4;
      const i10 = (iy0 * img.width + ix1) * 4;
      const i01 = (iy1 * img.width + ix0) * 4;
      const i11 = (iy1 * img.width + ix1) * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const a00 = (img.rgba[i00 + 3]! / 255) * w00;
      const a10 = (img.rgba[i10 + 3]! / 255) * w10;
      const a01 = (img.rgba[i01 + 3]! / 255) * w01;
      const a11 = (img.rgba[i11 + 3]! / 255) * w11;
      const a = a00 + a10 + a01 + a11;
      if (a <= 0.002) return [0, 0, 0, 0];
      return [
        img.rgba[i00]! * a00 + img.rgba[i10]! * a10 + img.rgba[i01]! * a01 + img.rgba[i11]! * a11,
        img.rgba[i00 + 1]! * a00 + img.rgba[i10 + 1]! * a10 + img.rgba[i01 + 1]! * a01 + img.rgba[i11 + 1]! * a11,
        img.rgba[i00 + 2]! * a00 + img.rgba[i10 + 2]! * a10 + img.rgba[i01 + 2]! * a01 + img.rgba[i11 + 2]! * a11,
        a,
      ];
    };

    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        let mask = 1;
        if (options?.circle) {
          const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy);
          mask = clamp01(rad + 0.5 - dist);
          if (mask <= 0) continue;
        } else if (rr > 0) {
          const qx = Math.abs(px + 0.5 - cx) - rbx;
          const qy = Math.abs(py + 0.5 - cy) - rby;
          const sd = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rr;
          mask = clamp01(0.5 - sd);
          if (mask <= 0) continue;
        }

        let pr = 0;
        let pg = 0;
        let pb = 0;
        let pa = 0;
        if (supersample) {
          const sx0 = cropX + ((px + 0.25 - dx) / dw) * cropW - 0.5;
          const sx1 = cropX + ((px + 0.75 - dx) / dw) * cropW - 0.5;
          const sy0 = cropY + ((py + 0.25 - dy) / dh) * cropH - 0.5;
          const sy1 = cropY + ((py + 0.75 - dy) / dh) * cropH - 0.5;
          const s00 = sampleBilinear(sx0, sy0);
          const s10 = sampleBilinear(sx1, sy0);
          const s01 = sampleBilinear(sx0, sy1);
          const s11 = sampleBilinear(sx1, sy1);
          pr = (s00[0] + s10[0] + s01[0] + s11[0]) * 0.25;
          pg = (s00[1] + s10[1] + s01[1] + s11[1]) * 0.25;
          pb = (s00[2] + s10[2] + s01[2] + s11[2]) * 0.25;
          pa = (s00[3] + s10[3] + s01[3] + s11[3]) * 0.25;
        } else {
          const sx = cropX + ((px + 0.5 - dx) / dw) * cropW - 0.5;
          const sy = cropY + ((py + 0.5 - dy) / dh) * cropH - 0.5;
          const s = sampleBilinear(sx, sy);
          pr = s[0];
          pg = s[1];
          pb = s[2];
          pa = s[3];
        }
        if (pa <= 0.002) continue;
        this.blendPixel(px, py, Math.round(pr / pa), Math.round(pg / pa), Math.round(pb / pa), pa * mask);
      }
    }
  }
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/* ---------- PNG Encoder (Color Type 2 RGB, Sub Scanline Filter) ---------- */
const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) c = CRC_TABLE[(c ^ typeBytes[i]!) & 0xff]! ^ (c >>> 8);
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8), data);
  view.setUint32(8 + data.length, crc, false);
  return out;
}

function encodePngRaw(width: number, height: number, pixels: Uint8Array, channels: 3 | 4, colorType: 2 | 6): Uint8Array {
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    const dstOff = y * (stride + 1);
    raw[dstOff] = 1; // PNG Sub filter for efficient smooth gradient compression
    for (let i = 0; i < stride; i++) {
      const cur = pixels[srcOff + i]!;
      const left = i >= channels ? pixels[srcOff + i - channels]! : 0;
      raw[dstOff + 1 + i] = (cur - left) & 0xff;
    }
  }
  const compressed = new Uint8Array(deflateSync(raw, { level: 6 }));
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [PNG_SIG, makeChunk("IHDR", ihdr), makeChunk("IDAT", compressed), makeChunk("IEND", new Uint8Array(0))];
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export function encodePngRgb(width: number, height: number, rgb: Uint8Array): Uint8Array {
  return encodePngRaw(width, height, rgb, 3, 2);
}

export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Uint8Array {
  return encodePngRaw(width, height, rgba, 4, 6);
}

/* ---------- Pure-TypeScript PNG Decoder (for Noto 128px Emojis & Uploaded PNG Avatars) ---------- */
const MAX_DECODE_DIM = 4096;
const MAX_DECODE_PIXELS = 16 * 1024 * 1024;
const MAX_INTERLACED_PIXELS = 4 * 1024 * 1024;
const MAX_DECODE_INFLATED = 68 * 1024 * 1024;
const MAX_AVATAR_OUTPUT_DIM = 624;

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilterPngRow(
  filter: number,
  inflated: Uint8Array,
  inOff: number,
  currRow: Uint8Array,
  prevRow: Uint8Array | null,
  rowBytes: number,
  bpp: number,
): boolean {
  for (let i = 0; i < rowBytes; i++) {
    const raw = inflated[inOff + i]!;
    const left = i >= bpp ? currRow[i - bpp]! : 0;
    const up = prevRow ? prevRow[i]! : 0;
    const upLeft = prevRow && i >= bpp ? prevRow[i - bpp]! : 0;
    let val: number;
    if (filter === 0) val = raw;
    else if (filter === 1) val = (raw + left) & 0xff;
    else if (filter === 2) val = (raw + up) & 0xff;
    else if (filter === 3) val = (raw + ((left + up) >>> 1)) & 0xff;
    else if (filter === 4) val = (raw + paeth(left, up, upLeft)) & 0xff;
    else return false;
    currRow[i] = val;
  }
  return true;
}

export function decodePng(bytes: Uint8Array, maxOutputDim?: number): RgbaImage | null {
  if (bytes.length < 33) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatTotal = 0;

  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(bytes[pos + 4]!, bytes[pos + 5]!, bytes[pos + 6]!, bytes[pos + 7]!);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) return null;
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (len < 13) return null;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = data[8]!;
      colorType = data[9]!;
      if (data[10] !== 0 || data[11] !== 0) return null;
      interlace = data[12]!;
    } else if (type === "PLTE") {
      plte = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatTotal += len;
      if (idatTotal > 6 * 1024 * 1024) return null;
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos = dataEnd + 4;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_DECODE_DIM ||
    height > MAX_DECODE_DIM ||
    width * height > MAX_DECODE_PIXELS ||
    (interlace !== 0 && interlace !== 1)
  ) {
    return null;
  }
  if (interlace === 1 && width * height > MAX_INTERLACED_PIXELS) return null;
  if (![1, 2, 4, 8, 16].includes(bitDepth)) return null;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) return null;
  if (colorType === 3 && !plte) return null;
  if (idatParts.length === 0) return null;

  const zipped = new Uint8Array(idatTotal);
  let zOff = 0;
  for (const part of idatParts) {
    zipped.set(part, zOff);
    zOff += part.length;
  }

  let inflated: Uint8Array;
  try {
    inflated = new Uint8Array(inflateSync(zipped, { maxOutputLength: MAX_DECODE_INFLATED }));
  } catch {
    return null;
  }

  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));

  const readSampleFromRow = (row: Uint8Array, idx: number): number => {
    if (bitDepth === 8) return row[idx]!;
    if (bitDepth === 16) return row[idx * 2]!;
    const perByte = 8 / bitDepth;
    const byte = row[Math.floor(idx / perByte)]!;
    const shift = 8 - bitDepth - (idx % perByte) * bitDepth;
    const mask = (1 << bitDepth) - 1;
    return (byte >>> shift) & mask;
  };
  const scaleSub = (v: number): number => (bitDepth < 8 ? Math.round((v * 255) / ((1 << bitDepth) - 1)) : v);

  const writePixel = (row: Uint8Array, srcX: number, dst: Uint8Array, di: number): void => {
    if (colorType === 6) {
      const base = srcX * 4;
      dst[di] = readSampleFromRow(row, base);
      dst[di + 1] = readSampleFromRow(row, base + 1);
      dst[di + 2] = readSampleFromRow(row, base + 2);
      dst[di + 3] = readSampleFromRow(row, base + 3);
    } else if (colorType === 2) {
      const base = srcX * 3;
      const r = readSampleFromRow(row, base);
      const g = readSampleFromRow(row, base + 1);
      const b = readSampleFromRow(row, base + 2);
      dst[di] = r;
      dst[di + 1] = g;
      dst[di + 2] = b;
      dst[di + 3] = trns && trns.length >= 6 && r === trns[1] && g === trns[3] && b === trns[5] ? 0 : 255;
    } else if (colorType === 3) {
      const idx = readSampleFromRow(row, srcX);
      const pi = idx * 3;
      dst[di] = pi + 2 < plte!.length ? plte![pi]! : 0;
      dst[di + 1] = pi + 2 < plte!.length ? plte![pi + 1]! : 0;
      dst[di + 2] = pi + 2 < plte!.length ? plte![pi + 2]! : 0;
      dst[di + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    } else if (colorType === 4) {
      const base = srcX * 2;
      const v = readSampleFromRow(row, base);
      dst[di] = v;
      dst[di + 1] = v;
      dst[di + 2] = v;
      dst[di + 3] = readSampleFromRow(row, base + 1);
    } else {
      const raw = readSampleFromRow(row, srcX);
      const v = scaleSub(raw);
      dst[di] = v;
      dst[di + 1] = v;
      dst[di + 2] = v;
      dst[di + 3] = trns && trns.length >= 2 && raw === trns[1] ? 0 : 255;
    }
  };

  if (interlace === 1) {
    // Adam7 7-pass interlaced PNG reconstruction
    const xStarts = [0, 4, 0, 2, 0, 1, 0];
    const yStarts = [0, 0, 4, 0, 2, 0, 1];
    const xSteps = [8, 8, 4, 4, 2, 2, 1];
    const ySteps = [8, 8, 8, 4, 4, 2, 2];
    const rgba = new Uint8Array(width * height * 4);
    let inPos = 0;
    for (let pass = 0; pass < 7; pass++) {
      const xs = xStarts[pass]!;
      const ys = yStarts[pass]!;
      const xStep = xSteps[pass]!;
      const yStep = ySteps[pass]!;
      const pw = xs < width ? Math.ceil((width - xs) / xStep) : 0;
      const ph = ys < height ? Math.ceil((height - ys) / yStep) : 0;
      if (pw === 0 || ph === 0) continue;
      const passRowBytes = Math.ceil((pw * bitsPerPixel) / 8);
      if (inPos + (passRowBytes + 1) * ph > inflated.length) return null;
      let prevRow = new Uint8Array(passRowBytes);
      let currRow = new Uint8Array(passRowBytes);
      for (let py = 0; py < ph; py++) {
        const filter = inflated[inPos++]!;
        if (!unfilterPngRow(filter, inflated, inPos, currRow, py > 0 ? prevRow : null, passRowBytes, bpp)) {
          return null;
        }
        inPos += passRowBytes;
        const dstY = ys + py * yStep;
        for (let px = 0; px < pw; px++) {
          const dstX = xs + px * xStep;
          writePixel(currRow, px, rgba, (dstY * width + dstX) * 4);
        }
        const tmp = prevRow;
        prevRow = currRow;
        currRow = tmp;
      }
    }
    return { width, height, rgba };
  }

  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  if (inflated.length < (rowBytes + 1) * height) return null;

  // Rolling 2-row scanline reconstruction; area-average directly when downsampling to keep Worker RAM minimal.
  const explicitMax =
    typeof maxOutputDim === "number" && Number.isFinite(maxOutputDim) && maxOutputDim >= 1
      ? Math.floor(maxOutputDim)
      : 0;
  const targetMax = explicitMax || MAX_AVATAR_OUTPUT_DIM;
  const downsample = explicitMax ? width > explicitMax || height > explicitMax : width > 1024 || height > 1024;
  const scale = downsample ? targetMax / Math.max(width, height) : 1;
  const outW = downsample ? Math.max(1, Math.round(width * scale)) : width;
  const outH = downsample ? Math.max(1, Math.round(height * scale)) : height;
  const rgba = new Uint8Array(outW * outH * 4);
  let prevRow = new Uint8Array(rowBytes);
  let currRow = new Uint8Array(rowBytes);

  if (!downsample) {
    for (let y = 0; y < height; y++) {
      const inOff = y * (rowBytes + 1);
      if (!unfilterPngRow(inflated[inOff]!, inflated, inOff + 1, currRow, y > 0 ? prevRow : null, rowBytes, bpp)) {
        return null;
      }
      for (let x = 0; x < width; x++) {
        writePixel(currRow, x, rgba, (y * width + x) * 4);
      }
      const tmp = prevRow;
      prevRow = currRow;
      currRow = tmp;
    }
    return { width, height, rgba };
  }

  const dstXs = new Uint16Array(width);
  for (let x = 0; x < width; x++) {
    dstXs[x] = Math.min(outW - 1, Math.floor((x * outW) / width));
  }
  const accR = new Float64Array(outW);
  const accG = new Float64Array(outW);
  const accB = new Float64Array(outW);
  const accA = new Float64Array(outW);
  const accN = new Uint32Array(outW);
  const px = new Uint8Array(4);
  const flushRow = (oy: number): void => {
    const rowBase = oy * outW * 4;
    for (let ox = 0; ox < outW; ox++) {
      const n = accN[ox]!;
      const di = rowBase + ox * 4;
      if (n > 0) {
        const aSum = accA[ox]!;
        if (aSum > 0) {
          rgba[di] = Math.round(accR[ox]! / aSum);
          rgba[di + 1] = Math.round(accG[ox]! / aSum);
          rgba[di + 2] = Math.round(accB[ox]! / aSum);
          rgba[di + 3] = Math.round(aSum / n);
        }
        accR[ox] = 0;
        accG[ox] = 0;
        accB[ox] = 0;
        accA[ox] = 0;
        accN[ox] = 0;
      }
    }
  };
  let curOy = 0;
  const fastRgb8 = colorType === 2 && bitDepth === 8 && !trns;
  const fastRgba8 = colorType === 6 && bitDepth === 8;
  for (let y = 0; y < height; y++) {
    const inOff = y * (rowBytes + 1);
    if (!unfilterPngRow(inflated[inOff]!, inflated, inOff + 1, currRow, y > 0 ? prevRow : null, rowBytes, bpp)) {
      return null;
    }
    const oy = Math.min(outH - 1, Math.floor((y * outH) / height));
    if (oy !== curOy) {
      flushRow(curOy);
      curOy = oy;
    }
    if (fastRgb8) {
      for (let x = 0; x < width; x++) {
        const ox = dstXs[x]!;
        const si = x * 3;
        accR[ox] = accR[ox]! + currRow[si]! * 255;
        accG[ox] = accG[ox]! + currRow[si + 1]! * 255;
        accB[ox] = accB[ox]! + currRow[si + 2]! * 255;
        accA[ox] = accA[ox]! + 255;
        accN[ox] = accN[ox]! + 1;
      }
    } else if (fastRgba8) {
      for (let x = 0; x < width; x++) {
        const ox = dstXs[x]!;
        const si = x * 4;
        const a = currRow[si + 3]!;
        if (a > 0) {
          accR[ox] = accR[ox]! + currRow[si]! * a;
          accG[ox] = accG[ox]! + currRow[si + 1]! * a;
          accB[ox] = accB[ox]! + currRow[si + 2]! * a;
          accA[ox] = accA[ox]! + a;
        }
        accN[ox] = accN[ox]! + 1;
      }
    } else {
      for (let x = 0; x < width; x++) {
        writePixel(currRow, x, px, 0);
        const ox = dstXs[x]!;
        const a = px[3]!;
        if (a > 0) {
          accR[ox] = accR[ox]! + px[0]! * a;
          accG[ox] = accG[ox]! + px[1]! * a;
          accB[ox] = accB[ox]! + px[2]! * a;
          accA[ox] = accA[ox]! + a;
        }
        accN[ox] = accN[ox]! + 1;
      }
    }
    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }
  flushRow(curOy);
  return { width: outW, height: outH, rgba };
}

/** Downsamples an RGBA image to fit within maxDim x maxDim using premultiplied-alpha area averaging. */
export function resizeRgbaMaxDim(img: RgbaImage, maxDim: number): RgbaImage {
  const limit = Math.max(1, Math.floor(maxDim));
  if (img.width <= limit && img.height <= limit) return img;
  const scale = limit / Math.max(img.width, img.height);
  const outW = Math.max(1, Math.round(img.width * scale));
  const outH = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(outW * outH * 4);
  const src = img.rgba;
  for (let oy = 0; oy < outH; oy++) {
    const y0 = Math.floor((oy * img.height) / outH);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor(((oy + 1) * img.height) / outH)));
    for (let ox = 0; ox < outW; ox++) {
      const x0 = Math.floor((ox * img.width) / outW);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor(((ox + 1) * img.width) / outW)));
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        const row = sy * img.width;
        for (let sx = x0; sx < x1; sx++) {
          const si = (row + sx) * 4;
          const a = src[si + 3]!;
          if (a > 0) {
            rSum += src[si]! * a;
            gSum += src[si + 1]! * a;
            bSum += src[si + 2]! * a;
            aSum += a;
          }
          count++;
        }
      }
      if (aSum > 0 && count > 0) {
        const di = (oy * outW + ox) * 4;
        out[di] = Math.round(rSum / aSum);
        out[di + 1] = Math.round(gSum / aSum);
        out[di + 2] = Math.round(bSum / aSum);
        out[di + 3] = Math.round(aSum / count);
      }
    }
  }
  return { width: outW, height: outH, rgba: out };
}

const THUMB_PASSTHROUGH_MAX_BYTES = 256 * 1024;
const THUMB_MAX_INPUT_BYTES = 5 * 1024 * 1024;

function sniffPngOrGifDims(bytes: Uint8Array): { width: number; height: number; isPng: boolean } | null {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false), isPng: true };
  }
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint16(6, true), height: view.getUint16(8, true), isPng: false };
  }
  return null;
}

function encodeRgbaImageSmart(img: RgbaImage): Uint8Array {
  const { width, height, rgba } = img;
  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }
  if (hasAlpha) return encodePngRgba(width, height, rgba);
  const rgb = new Uint8Array(width * height * 3);
  for (let s = 0, d = 0; s < rgba.length; s += 4, d += 3) {
    rgb[d] = rgba[s]!;
    rgb[d + 1] = rgba[s + 1]!;
    rgb[d + 2] = rgba[s + 2]!;
  }
  return encodePngRgb(width, height, rgb);
}

/**
 * Generates a compact PNG thumbnail fitting within maxDim x maxDim for large avatars.
 * Returns null when the input is already compact (<= maxDim and <= 256 KiB) or undecodable (e.g. WebP).
 */
export function createAvatarThumbnailPng(
  bytes: Uint8Array,
  contentType?: string,
  maxDim = 512,
): Uint8Array | null {
  const limit = Math.floor(maxDim);
  if (limit < 16 || bytes.byteLength < 8 || bytes.byteLength > THUMB_MAX_INPUT_BYTES) return null;
  if (contentType && /^image\/webp\b/i.test(contentType)) return null;
  try {
    const header = sniffPngOrGifDims(bytes);
    if (header && header.width > 0 && header.height > 0 && header.width <= limit && header.height <= limit) {
      if (bytes.byteLength <= THUMB_PASSTHROUGH_MAX_BYTES) return null;
    }
    const decoded = header?.isPng ? decodePng(bytes, limit) : decodeImage(bytes, contentType);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) return null;
    const origW = header?.isPng ? header.width : decoded.width;
    const origH = header?.isPng ? header.height : decoded.height;
    const exceededDims = origW > limit || origH > limit;
    if (!exceededDims && bytes.byteLength <= THUMB_PASSTHROUGH_MAX_BYTES) return null;
    const resized = decoded.width > limit || decoded.height > limit ? resizeRgbaMaxDim(decoded, limit) : decoded;
    const encoded = encodeRgbaImageSmart(resized);
    if (encoded.byteLength > THUMB_MAX_INPUT_BYTES) return null;
    if (!exceededDims && encoded.byteLength >= bytes.byteLength) return null;
    return encoded;
  } catch {
    return null;
  }
}

/** Decodes PNG, JPEG, or GIF image bytes (auto-detected by magic bytes or content-type). */
export function decodeImage(bytes: Uint8Array, contentType?: string): RgbaImage | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return decodePng(bytes);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return decodeJpeg(bytes);
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return decodeGif(bytes);
  }
  if (contentType && /^image\/png\b/i.test(contentType)) return decodePng(bytes);
  if (contentType && /^image\/jpe?g\b/i.test(contentType)) return decodeJpeg(bytes);
  if (contentType && /^image\/gif\b/i.test(contentType)) return decodeGif(bytes);
  return null;
}

/* ---------- High-Level 1200x630 PoA Domains OG Card Composer ---------- */
const WHITE: Color = { r: 244, g: 251, b: 255 };
const MUTED: Color = { r: 150, g: 184, b: 204 };
const SUBTLE: Color = { r: 112, g: 146, b: 168 };
const CARD_BG: Color = { r: 10, g: 24, b: 36 };
const CARD_BORDER: Color = { r: 39, g: 76, b: 99 };

function drawFallbackEmojiTile(canvas: Canvas, x: number, y: number, size: number, accent: Color): void {
  canvas.fillRoundRect(x, y, size, size, Math.round(size * 0.24), { r: 18, g: 43, b: 59 }, 0.96, {
    color: accent,
    width: 2,
    alpha: 0.72,
  });
  // Clean four-point sparkle emblem inside tile
  const cx = x + size / 2;
  const cy = y + size / 2;
  const r = size * 0.25;
  canvas.fillCircle(cx, cy, r * 0.42, accent, 0.95);
  canvas.fillCircle(cx, cy - r * 0.72, r * 0.16, WHITE, 0.9);
  canvas.fillCircle(cx, cy + r * 0.72, r * 0.16, WHITE, 0.9);
  canvas.fillCircle(cx - r * 0.72, cy, r * 0.16, WHITE, 0.9);
  canvas.fillCircle(cx + r * 0.72, cy, r * 0.16, WHITE, 0.9);
}

function interRunGap(prev: OgHeroRun, next: OgHeroRun, size: number): number {
  return prev.kind === "text" && next.kind === "text" ? size * 0.025 : size * 0.08;
}

function measureHeroRuns(runs: OgHeroRun[], size: number, hasEmojiMap: boolean): number {
  let w = 0;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    if (run.kind === "text") {
      w += measureTextWidth(run.value, size, 0.025);
    } else {
      w += size * (hasEmojiMap ? 0.96 : 0.9);
    }
    if (i < runs.length - 1) w += interRunGap(run, runs[i + 1]!, size);
  }
  return w;
}

function badgeColors(
  tone: OgBadge["tone"],
  theme: (typeof ACCENTS)[OgAccent],
): { bg: Color; border: Color; text: Color } {
  if (tone === "primary") {
    return { bg: theme.pillBg, border: theme.pillBorder, text: theme.pillText };
  }
  if (tone === "emerald") {
    return { bg: { r: 12, g: 50, b: 40 }, border: { r: 52, g: 211, b: 153 }, text: { r: 167, g: 243, b: 208 } };
  }
  if (tone === "amber") {
    return { bg: { r: 58, g: 39, b: 12 }, border: { r: 251, g: 191, b: 36 }, text: { r: 254, g: 235, b: 170 } };
  }
  if (tone === "cyan") {
    return { bg: { r: 14, g: 46, b: 61 }, border: { r: 56, g: 196, b: 222 }, text: { r: 162, g: 242, b: 255 } };
  }
  return { bg: { r: 17, g: 35, b: 50 }, border: { r: 58, g: 93, b: 118 }, text: { r: 198, g: 222, b: 238 } };
}

function layoutBadges(
  badges: readonly OgBadge[],
  colX: number,
  maxWidth: number,
  badgeFontSize: number,
  badgeH: number,
  maxRows: number,
): { badge: OgBadge; x: number; yOffset: number; w: number }[] {
  const out: { badge: OgBadge; x: number; yOffset: number; w: number }[] = [];
  const gapX = 12;
  const gapY = 10;
  let row = 0;
  let bx = colX;
  for (const badge of badges) {
    const label = badge.text.trim();
    if (!label) continue;
    const labelW = measureTextWidth(label, badgeFontSize, 0.04);
    const pillW = Math.min(maxWidth, Math.round(labelW + 34));
    if (bx > colX && bx + pillW > colX + maxWidth) {
      row++;
      if (row >= maxRows) break;
      bx = colX;
    }
    if (bx + pillW > colX + maxWidth) break;
    out.push({ badge, x: bx, yOffset: row * (badgeH + gapY), w: pillW });
    bx += pillW + gapX;
  }
  return out;
}

const POA_BANNER_ITEMS: ReadonlyArray<
  | { kind: "emoji"; glyph: string; fallback: string; bg: Color; border: Color }
  | { kind: "tile"; letter: string; gapBefore?: number }
> = [
  { kind: "emoji", glyph: "🅿️", fallback: "P", bg: { r: 28, g: 126, b: 214 }, border: { r: 100, g: 181, b: 246 } },
  { kind: "emoji", glyph: "🅾️", fallback: "O", bg: { r: 214, g: 48, b: 49 }, border: { r: 255, g: 118, b: 117 } },
  { kind: "emoji", glyph: "🅰️", fallback: "A", bg: { r: 214, g: 48, b: 49 }, border: { r: 255, g: 118, b: 117 } },
  { kind: "tile", letter: "D", gapBefore: 6 },
  { kind: "emoji", glyph: "🅾️", fallback: "O", bg: { r: 214, g: 48, b: 49 }, border: { r: 255, g: 118, b: 117 } },
  { kind: "emoji", glyph: "Ⓜ️", fallback: "M", bg: { r: 28, g: 126, b: 214 }, border: { r: 100, g: 181, b: 246 } },
  { kind: "emoji", glyph: "🅰️", fallback: "A", bg: { r: 214, g: 48, b: 49 }, border: { r: 255, g: 118, b: 117 } },
  { kind: "tile", letter: "I" },
  { kind: "tile", letter: "N" },
  { kind: "tile", letter: "S" },
];

function drawPoaEmojiBanner(
  canvas: Canvas,
  startX: number,
  y: number,
  theme: (typeof ACCENTS)[OgAccent],
  emojis?: ReadonlyMap<string, RgbaImage>,
): number {
  const tileSize = 40;
  const gap = 5;
  let cx = startX;
  for (let i = 0; i < POA_BANNER_ITEMS.length; i++) {
    const item = POA_BANNER_ITEMS[i]!;
    if (item.kind === "tile" && item.gapBefore) cx += item.gapBefore;
    if (item.kind === "emoji") {
      const img = emojis?.get(item.glyph) ?? null;
      if (img) {
        canvas.blitRgba(img, cx, y, tileSize, tileSize);
      } else {
        canvas.fillRoundRect(cx, y, tileSize, tileSize, 9, item.bg, 1, {
          color: item.border,
          width: 1.5,
          alpha: 0.9,
        });
        const lw = measureTextWidth(item.fallback, 24, 0.02);
        canvas.drawText(item.fallback, cx + (tileSize - lw) / 2, y + 8, 24, WHITE, { weight: 0.095, tracking: 0.02 });
      }
    } else {
      canvas.fillRoundRect(cx, y, tileSize, tileSize, 9, { r: 14, g: 44, b: 62 }, 0.98, {
        color: theme.pillBorder,
        width: 1.6,
        alpha: 0.88,
      });
      const lw = measureTextWidth(item.letter, 23, 0.02);
      canvas.drawText(item.letter, cx + (tileSize - lw) / 2, y + 9, 23, WHITE, { weight: 0.09, tracking: 0.02 });
    }
    cx += tileSize + (i < POA_BANNER_ITEMS.length - 1 ? gap : 0);
  }
  return cx - startX;
}

function prizeToneColors(tone: OgPrizePanelRow["tone"]): { bar: Color; label: Color; glow: Color } {
  if (tone === "gold") return { bar: { r: 251, g: 191, b: 36 }, label: { r: 254, g: 240, b: 138 }, glow: { r: 245, g: 158, b: 11 } };
  if (tone === "silver") return { bar: { r: 203, g: 213, b: 225 }, label: { r: 226, g: 232, b: 240 }, glow: { r: 148, g: 163, b: 184 } };
  if (tone === "bronze") return { bar: { r: 249, g: 115, b: 22 }, label: { r: 254, g: 215, b: 170 }, glow: { r: 234, g: 88, b: 12 } };
  if (tone === "emerald") return { bar: { r: 52, g: 211, b: 153 }, label: { r: 167, g: 243, b: 208 }, glow: { r: 16, g: 185, b: 129 } };
  return { bar: { r: 56, g: 196, b: 222 }, label: { r: 162, g: 242, b: 255 }, glow: { r: 34, g: 211, b: 238 } };
}

function drawPrizePanel(
  canvas: Canvas,
  x: number,
  y: number,
  w: number,
  h: number,
  panel: OgPrizePanel,
  theme: (typeof ACCENTS)[OgAccent],
): void {
  canvas.fillRoundRect(x, y, w, h, 22, { r: 13, g: 29, b: 44 }, 0.96, {
    color: theme.pillBorder,
    width: 1.8,
    alpha: 0.72,
  });
  canvas.fillHLine(x + 26, y + 2, w - 52, theme.highlight, 0.65);

  const px = x + 28;
  const innerW = w - 56;
  const titleText = truncateTextToWidth(panel.title.toUpperCase(), 16, innerW, 0.085);
  canvas.drawText(titleText, px, y + 24, 16, theme.pillText, { weight: 0.075, tracking: 0.085 });
  canvas.fillHLine(px, y + 52, innerW, CARD_BORDER, 0.85);

  const footText = (panel.foot ?? "").trim();
  const footReserve = footText ? 48 : 18;
  const rowsTop = y + 70;
  const rowsAvail = Math.max(120, h - 70 - footReserve);
  const rows = panel.rows.slice(0, 4);
  const rowCount = Math.max(1, rows.length);
  const rowStep = Math.floor(rowsAvail / rowCount);
  const hasAnySub = rows.some((r) => Boolean(r.sub));
  const barH = rowCount === 1 ? 22 : hasAnySub ? 12 : 14;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const tc = prizeToneColors(r.tone);
    const ry = rowsTop + i * rowStep + (rowCount === 1 ? Math.floor((rowsAvail - 96) / 2) : 4);
    const amtText = truncateTextToWidth(r.amount, 19, Math.round(innerW * 0.48), 0.03);
    const amtW = measureTextWidth(amtText, 19, 0.03);
    const labelMaxW = Math.max(80, innerW - amtW - 14);
    const lblText = truncateTextToWidth(r.label.toUpperCase(), 17, labelMaxW, 0.055);

    canvas.drawText(lblText, px, ry, 17, tc.label, { weight: 0.075, tracking: 0.055 });
    canvas.drawText(amtText, px + innerW - amtW, ry - 1, 19, WHITE, { weight: 0.072, tracking: 0.03 });

    const barY = ry + 28;
    canvas.fillRoundRect(px, barY, innerW, barH, Math.round(barH / 2), { r: 21, g: 44, b: 62 }, 0.96, {
      color: { r: 46, g: 82, b: 106 },
      width: 1,
      alpha: 0.6,
    });
    const frac = Math.max(0, Math.min(1, Number.isFinite(r.frac) ? r.frac : 0));
    if (frac > 0) {
      const fillW = Math.max(barH + 6, Math.round(innerW * frac));
      canvas.fillRoundRect(px, barY, Math.min(innerW, fillW), barH, Math.round(barH / 2), tc.bar, 0.96);
    }
    if (r.sub) {
      const subTxt = truncateTextToWidth(r.sub, 14, innerW, 0.025);
      canvas.drawText(subTxt, px, barY + barH + 9, 14, MUTED, { weight: 0.052, tracking: 0.025 });
    }
  }

  if (footText) {
    canvas.fillHLine(px, y + h - 42, innerW, CARD_BORDER, 0.72);
    const ft = truncateTextToWidth(footText.toUpperCase(), 14, innerW, 0.07);
    canvas.drawText(ft, px, y + h - 28, 14, SUBTLE, { weight: 0.068, tracking: 0.07 });
  }
}

export function renderOgCardPng(card: OgRenderCard, assets?: OgRenderAssets): Uint8Array {
  const canvas = new Canvas(OG_WIDTH, OG_HEIGHT);
  const theme = ACCENTS[card.accent] ?? ACCENTS.cyan;

  canvas.fillBackground(theme.glowA, theme.glowB);

  // Main frosted card container
  const cardX = 56;
  const cardY = 48;
  const cardW = OG_WIDTH - 112;
  const cardH = OG_HEIGHT - 96;
  canvas.fillRoundRect(cardX, cardY, cardW, cardH, 30, CARD_BG, 0.92, {
    color: CARD_BORDER,
    width: 2,
    alpha: 0.9,
  });
  // Subtle accent highlight bar along top edge of card
  canvas.fillHLine(cardX + 36, cardY + 2, cardW - 72, theme.pillBorder, 0.55);

  const padX = cardX + 52;
  const rightX = cardX + cardW - 52;
  const contentW = rightX - padX;

  // Header left: Either signature POADOMAINS emoji banner or classic Brand badge + POA DOMAINS
  const logoY = cardY + 34;
  let brandW = 0;
  if (card.brandBanner === "poa-emoji") {
    brandW = drawPoaEmojiBanner(canvas, padX, logoY + 2, theme, assets?.emojis);
  } else {
    canvas.fillRoundRect(padX, logoY, 44, 44, 12, { r: 16, g: 64, b: 84 }, 1, {
      color: theme.pillBorder,
      width: 1.5,
      alpha: 0.9,
    });
    canvas.drawText("P", padX + 12, logoY + 8, 28, theme.pillText, { weight: 0.085 });
    canvas.fillCircle(padX + 35, logoY + 11, 3.6, { r: 251, g: 191, b: 36 }, 1);
    brandW = 60 + canvas.drawText("POA DOMAINS", padX + 60, logoY + 11, 24, WHITE, { weight: 0.072, tracking: 0.09 });
  }

  // Header right: Direct domain link (right-justified cleanly across from logo)
  const headerLinkRaw = (card.headerLink ?? "").trim();
  if (headerLinkRaw) {
    const linkSize = 21;
    const linkMaxW = Math.max(160, rightX - (padX + brandW + 28));
    const linkText = truncateTextToWidth(headerLinkRaw, linkSize, linkMaxW, 0.024);
    const linkW = measureTextWidth(linkText, linkSize, 0.024);
    canvas.drawText(linkText, rightX - linkW, logoY + 13, linkSize, WHITE, {
      weight: 0.058,
      tracking: 0.024,
      alpha: 0.92,
    });
  }

  // Body area directly under header banner
  const bodyTop = cardY + 112;
  const divY = cardY + cardH - 64;
  const bodyBottom = divY - 26;
  const bodyH = bodyBottom - bodyTop;

  const avatar = assets?.avatar && assets.avatar.width > 0 && assets.avatar.height > 0 ? assets.avatar : null;
  const prizePanel = card.prizePanel && card.prizePanel.rows.length > 0 ? card.prizePanel : null;
  const isSingleEmojiOnly =
    !prizePanel && card.heroRuns.length === 1 && card.heroRuns[0]!.kind === "emoji" && Boolean(card.heroCaption);
  const hasLeftSquare = !prizePanel && (Boolean(avatar) || isSingleEmojiOnly);

  let colX = padX;
  let colMaxW = contentW;
  let stackTop = bodyTop;
  let stackMaxH = bodyH;

  if (prizePanel) {
    const panelW = 416;
    const panelGap = 36;
    const panelX = rightX - panelW;
    const panelY = bodyTop + 4;
    const panelH = bodyH - 8;
    drawPrizePanel(canvas, panelX, panelY, panelW, panelH, prizePanel, theme);
    colMaxW = panelX - padX - panelGap;
    stackTop = panelY;
    stackMaxH = panelH;
  } else if (hasLeftSquare) {
    // Perfectly fit square media directly under the POA DOMAINS logo on the left
    const sqSize = Math.min(312, bodyH);
    const sqX = padX;
    const sqY = bodyTop + Math.round((bodyH - sqSize) / 2);
    stackTop = sqY;
    stackMaxH = sqSize;

    if (avatar) {
      canvas.fillRoundRect(sqX - 3, sqY - 3, sqSize + 6, sqSize + 6, 22, { r: 12, g: 29, b: 43 }, 0.98, {
        color: theme.pillBorder,
        width: 2,
        alpha: 0.88,
      });
      canvas.blitRgba(avatar, sqX, sqY, sqSize, sqSize, { radius: 19, cover: true });
    } else {
      canvas.fillRoundRect(sqX, sqY, sqSize, sqSize, 26, { r: 15, g: 37, b: 53 }, 0.96, {
        color: theme.pillBorder,
        width: 2,
        alpha: 0.82,
      });
      const emojiImg = assets?.emojis?.get(card.heroRuns[0]!.value) ?? null;
      const emojiInset = 40;
      if (emojiImg) {
        canvas.blitRgba(emojiImg, sqX + emojiInset, sqY + emojiInset, sqSize - emojiInset * 2, sqSize - emojiInset * 2);
      } else {
        drawFallbackEmojiTile(canvas, sqX + emojiInset, sqY + emojiInset, sqSize - emojiInset * 2, theme.highlight);
      }
    }

    colX = sqX + sqSize + 44;
    colMaxW = rightX - colX;
  }

  // Right column (or full-width left-justified body when no left square):
  // Clean left-justified stack: Status pill -> Domain hero -> Badges -> Subtitle/Bio
  const hasEmojiMap = Boolean(assets?.emojis && assets.emojis.size > 0);
  const isTightLeft = hasLeftSquare || Boolean(prizePanel);
  const statusLabel = card.statusText.trim().toUpperCase();
  const statusSize = isTightLeft ? 17 : 18;
  const statusPillH = isTightLeft ? 36 : 38;
  const statusTextW = statusLabel ? measureTextWidth(statusLabel, statusSize, 0.07) : 0;
  const statusPillW = statusLabel ? Math.min(colMaxW, Math.round(statusTextW + 48)) : 0;

  // Measure hero block
  let heroSize = isTightLeft ? 88 : 114;
  let heroBlockH = 0;
  let captionStr = "";
  let singleEmojiSubline = false;
  if (isSingleEmojiOnly && !avatar) {
    captionStr = card.heroCaption!.toUpperCase();
    heroSize = 64;
    while (heroSize > 34 && measureTextWidth(captionStr, heroSize, 0.03) > colMaxW) heroSize -= 4;
    singleEmojiSubline = true;
    heroBlockH = Math.round(heroSize * 0.92) + 32;
  } else if (isSingleEmojiOnly && avatar) {
    captionStr = card.heroCaption!.toUpperCase();
    heroSize = 64;
    while (heroSize > 34 && measureTextWidth(captionStr, heroSize, 0.03) + Math.round(heroSize * 0.82) + 14 > colMaxW) {
      heroSize -= 4;
    }
    heroBlockH = Math.round(heroSize * 0.96);
  } else {
    const minHero = isTightLeft ? 40 : 44;
    while (heroSize > minHero && measureHeroRuns(card.heroRuns, heroSize, hasEmojiMap) > colMaxW) {
      heroSize -= 4;
    }
    heroBlockH = Math.round(heroSize * 1.0);
  }

  // Measure badges (wrapping up to 2 clean left-justified rows)
  const badgeFontSize = isTightLeft ? 17 : 19;
  const badgeH = isTightLeft ? 38 : 42;
  const placedBadges = layoutBadges(card.badges, colX, colMaxW, badgeFontSize, badgeH, 2);
  const badgesBlockH = placedBadges.length ? placedBadges[placedBadges.length - 1]!.yOffset + badgeH : 0;

  // Measure subtitle (1-2 clean wrapped lines)
  const subFontSize = isTightLeft ? 21 : 23;
  const subLineStep = isTightLeft ? 29 : 32;
  const gapAfterStatus = statusLabel ? (isTightLeft ? 14 : 18) : 0;
  const gapAfterHero = placedBadges.length ? (isTightLeft ? 16 : 22) : 0;
  const gapAfterBadges = card.subtitle.trim() ? (isTightLeft ? 16 : 22) : 0;
  const baseStackNoSub =
    (statusLabel ? statusPillH : 0) + gapAfterStatus + heroBlockH + gapAfterHero + badgesBlockH + gapAfterBadges;
  const maxSubLines = baseStackNoSub + subLineStep * 2 <= stackMaxH + 8 ? 2 : 1;
  const subLines = wrapTextToLines(card.subtitle, subFontSize, colMaxW, maxSubLines, 0.022);
  const subBlockH = subLines.length ? subFontSize + (subLines.length - 1) * subLineStep : 0;

  const totalStackH =
    (statusLabel ? statusPillH + gapAfterStatus : 0) +
    heroBlockH +
    (placedBadges.length ? gapAfterHero + badgesBlockH : 0) +
    (subLines.length ? (placedBadges.length ? gapAfterBadges : 20) + subBlockH : 0);

  // Vertically balance the left-justified text column cleanly alongside the square avatar
  let curY = stackTop + Math.max(0, Math.round((stackMaxH - totalStackH) * 0.44));

  // 1. Status pill (left-justified)
  if (statusLabel) {
    canvas.fillRoundRect(colX, curY, statusPillW, statusPillH, Math.round(statusPillH / 2), theme.pillBg, 0.98, {
      color: theme.pillBorder,
      width: 1.5,
      alpha: 0.92,
    });
    canvas.fillCircle(colX + 18, curY + statusPillH / 2, 4.6, theme.dot, 1);
    canvas.drawText(
      truncateTextToWidth(statusLabel, statusSize, statusPillW - 40, 0.07),
      colX + 30,
      curY + Math.round((statusPillH - statusSize) / 2) + 1,
      statusSize,
      theme.pillText,
      { weight: 0.07, tracking: 0.07 },
    );
    curY += statusPillH + gapAfterStatus;
  }

  // 2. Hero domain name (left-justified)
  if (isSingleEmojiOnly && !avatar) {
    canvas.drawText(truncateTextToWidth(captionStr, heroSize, colMaxW, 0.03), colX, curY, heroSize, WHITE, {
      weight: 0.068,
      tracking: 0.03,
    });
    if (singleEmojiSubline) {
      canvas.drawText("SINGLE EMOJI DOMAIN", colX, curY + Math.round(heroSize * 0.92) + 6, 18, theme.highlight, {
        weight: 0.064,
        tracking: 0.08,
      });
    }
  } else if (isSingleEmojiOnly && avatar) {
    const eSize = Math.round(heroSize * 0.78);
    const eY = curY + Math.round(heroSize * 0.47 - eSize * 0.5);
    const emojiImg = assets?.emojis?.get(card.heroRuns[0]!.value) ?? null;
    if (emojiImg) {
      canvas.blitRgba(emojiImg, colX, eY, eSize, eSize);
    } else {
      drawFallbackEmojiTile(canvas, colX, eY, eSize, theme.highlight);
    }
    canvas.drawText(
      truncateTextToWidth(captionStr, heroSize, colMaxW - eSize - 14, 0.03),
      colX + eSize + 14,
      curY,
      heroSize,
      WHITE,
      { weight: 0.068, tracking: 0.03 },
    );
  } else {
    let cx = colX;
    const heroMaxRight = colX + colMaxW;
    const totalW = measureHeroRuns(card.heroRuns, heroSize, hasEmojiMap);
    const overflow = totalW > colMaxW;
    for (let i = 0; i < card.heroRuns.length; i++) {
      const run = card.heroRuns[i]!;
      const remain = heroMaxRight - cx;
      if (remain <= 24) break;
      if (run.kind === "text") {
        const txt = overflow ? truncateTextToWidth(run.value, heroSize, remain, 0.025) : run.value;
        const w = canvas.drawText(txt, cx, curY, heroSize, run.accent ? theme.highlight : WHITE, {
          weight: 0.068,
          tracking: 0.025,
        });
        cx += w;
      } else {
        const eSize = Math.round(heroSize * 0.92);
        const eY = curY + Math.round((heroSize - eSize) * 0.42);
        const emojiImg = assets?.emojis?.get(run.value) ?? null;
        if (emojiImg) {
          canvas.blitRgba(emojiImg, cx, eY, eSize, eSize);
        } else {
          drawFallbackEmojiTile(canvas, cx, eY, eSize, theme.highlight);
        }
        cx += eSize;
      }
      if (i < card.heroRuns.length - 1) cx += interRunGap(run, card.heroRuns[i + 1]!, heroSize);
    }
  }
  curY += heroBlockH;

  // 3. Badges (left-justified, wrapping cleanly up to 2 rows)
  if (placedBadges.length) {
    curY += gapAfterHero;
    for (const item of placedBadges) {
      const cols = badgeColors(item.badge.tone, theme);
      const by = curY + item.yOffset;
      canvas.fillRoundRect(item.x, by, item.w, badgeH, 12, cols.bg, 0.96, {
        color: cols.border,
        width: 1.5,
        alpha: 0.85,
      });
      canvas.drawText(
        truncateTextToWidth(item.badge.text.trim(), badgeFontSize, item.w - 30, 0.04),
        item.x + 17,
        by + Math.round((badgeH - badgeFontSize) / 2) + 1,
        badgeFontSize,
        cols.text,
        { weight: 0.064, tracking: 0.04 },
      );
    }
    curY += badgesBlockH;
  }

  // 4. Subtitle / Owner / Bio (left-justified, 1-2 crisp lines)
  if (subLines.length) {
    curY += placedBadges.length ? gapAfterBadges : 20;
    for (let i = 0; i < subLines.length; i++) {
      const ly = curY + i * subLineStep;
      if (ly + subFontSize > bodyBottom + 10) break;
      canvas.drawText(subLines[i]!, colX, ly, subFontSize, MUTED, { weight: 0.056, tracking: 0.022 });
    }
  }

  // Footer divider + subtle metadata bar
  canvas.fillHLine(padX, divY, contentW, CARD_BORDER, 0.85);
  const footY = divY + 22;
  const footRightW = card.footerRight ? measureTextWidth(card.footerRight, 17, 0.07) : 0;
  const footLeftMaxW = Math.max(120, contentW - footRightW - 32);
  if (card.footerLeft) {
    canvas.drawText(truncateTextToWidth(card.footerLeft, 17, footLeftMaxW, 0.07), padX, footY, 17, SUBTLE, {
      weight: 0.065,
      tracking: 0.07,
    });
  }
  if (card.footerRight) {
    canvas.drawText(card.footerRight, rightX - footRightW, footY, 17, SUBTLE, {
      weight: 0.065,
      tracking: 0.07,
    });
  }

  return encodePngRgb(OG_WIDTH, OG_HEIGHT, canvas.rgb);
}
