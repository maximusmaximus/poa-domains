import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { generateKeyPairSync } from "node:crypto";
import {
  OG_HEIGHT,
  OG_WIDTH,
  decodePng,
  encodePngRgb,
  measureTextWidth,
  renderOgCardPng,
  truncateTextToWidth,
  type RgbaImage,
} from "../src/og-png.js";
import {
  buildDomainOgPreview,
  buildOwnerOgPreview,
  buildSiteOgPreview,
  emojiShortName,
  formatPoaShort,
  injectOgMetaIntoHtml,
  notoEmojiPngUrl,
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

  // Malformed rejections
  assert.equal(decodePng(new Uint8Array([1, 2, 3])), null);
  assert.equal(decodePng(new Uint8Array(40)), null);
  assert.equal(
    decodePng(buildCustomPng({ width: 1, height: 1, bitDepth: 8, colorType: 6, interlace: 1, rawScanlines: new Uint8Array([0, 0, 0, 0, 0]) })),
    null,
  );
  assert.equal(
    decodePng(buildCustomPng({ width: 1, height: 1, bitDepth: 8, colorType: 6, rawScanlines: new Uint8Array([9, 0, 0, 0, 0]) })),
    null,
  );
});

test("renderOgCardPng generates valid 1200x630 PNGs for ASCII, single-emoji, hybrid, subdomain, avatar, and all accents", () => {
  assert.ok(measureTextWidth("poadomains.link", 48) > 100);
  assert.ok(truncateTextToWidth("a very long description that must truncate cleanly", 24, 160).endsWith("…"));
  assert.equal(truncateTextToWidth("   ", 24, 100), "");

  const emojiTile: RgbaImage = { width: 4, height: 4, rgba: new Uint8Array(64).fill(220) };
  const avatarTile: RgbaImage = { width: 4, height: 4, rgba: new Uint8Array(64).fill(180) };

  const cards = [
    buildSiteOgPreview("home", { state: { names: { ai: { activeId: "d1" } }, deeds: { d1: { retired: false } } } }),
    buildSiteOgPreview("terms"),
    buildDomainOgPreview("💯", null, null, { market: [{ name: "💯", kind: "auction", status: "OPEN", price: "3000.000000", high: { amount: "3300.000001", payer: "poa1AWki71UbBrf36Jg2ArzTrvzvXpBK6igoBBNx3FQeCJB2" } }] }),
    buildDomainOgPreview("ai🚀", null, null, null),
    buildDomainOgPreview("superlongsubdomainnameexample.blockchain", null, null, null),
  ];

  for (const spec of cards) {
    const emojis = new Map<string, RgbaImage>();
    if (spec.emojiGraphemes[0]) emojis.set(spec.emojiGraphemes[0], emojiTile);
    const png = renderOgCardPng(spec.card, { emojis, avatar: spec.kind === "domain" ? avatarTile : null });
    assert.ok(png.byteLength > 2000);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    assert.equal(view.getUint32(16, false), OG_WIDTH);
    assert.equal(view.getUint32(20, false), OG_HEIGHT);
  }

  // Single-emoji fallback tile without external emoji PNG still renders cleanly
  const singleEmojiNoImg = buildDomainOgPreview("🔥");
  const fallbackPng = renderOgCardPng(singleEmojiNoImg.card);
  assert.equal(new DataView(fallbackPng.buffer).getUint32(16, false), OG_WIDTH);
  assert.equal(new DataView(fallbackPng.buffer).getUint32(20, false), OG_HEIGHT);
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
  const agent = buildDomainOgPreview("agent", state, null, escrow);
  assert.equal(agent.card.statusText, "REGISTERED");
  assert.equal(agent.avatarDomain, "agent");
  assert.match(agent.description, /Autonomous AI agent hub/);
  assert.match(agent.description, /200 POA/);
  assert.ok(agent.card.badges.some((b) => b.text === "SUBDOMAINS 200 POA"));
  assert.ok(agent.card.badges.some((b) => b.text === "MAIN DOMAIN"));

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
  const availPrem = buildDomainOgPreview("💎", state, null, escrow);
  assert.equal(availPrem.card.statusText, "AVAILABLE");
  assert.match(availPrem.title, /1,000 POA/);
  const availSub = buildDomainOgPreview("new.agent", state, null, escrow);
  assert.equal(availSub.card.statusText, "AVAILABLE SUBDOMAIN");
  assert.match(availSub.title, /200 POA/);
  assert.equal(buildDomainOgPreview("new.other", state, null, escrow).card.statusText, "UNREGISTERED");
  assert.equal(buildDomainOgPreview("bad name!!", state, null, escrow).card.statusText, "POA DOMAINS");

  // Owner previews (normal + withheld)
  const ownerSpec = buildOwnerOgPreview(ownerA, state, null, escrow);
  assert.match(ownerSpec.title, /^agent · Owner · PoA domains$/);
  assert.equal(ownerSpec.avatarDomain, "agent");
  assert.ok(ownerSpec.card.badges.some((b) => b.text === "6 DOMAINS"));
  assert.ok(ownerSpec.card.badges.some((b) => b.text === "3 LISTED"));
  assert.ok(ownerSpec.card.badges.some((b) => b.text === "1 SUBDOMAIN OFFER"));
  const ownerWithheld = buildOwnerOgPreview(ownerA, state, { status: 404, body: { code: "PUBLIC_RECORD_WITHHELD" } }, escrow);
  assert.equal(ownerWithheld.card.statusText, "UNAVAILABLE");

  // HTML injection + XSS escaping + fragment preservation
  const shell = '<!doctype html><html><head><title>PoA domains</title></head><body>ok</body></html>';
  const injected = injectOgMetaIntoHtml(shell, agent);
  assert.match(injected, /<title>agent · PoA domains<\/title>/);
  assert.match(injected, /<meta property="og:image" content="https:\/\/poadomains\.link\/og\/d\/agent\.png\?v=[0-9a-f]{10}" \/>/);
  assert.match(injected, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.match(injected, /<meta name="twitter:image" content="https:\/\/poadomains\.link\/og\/d\/agent\.png\?v=[0-9a-f]{10}" \/>/);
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

    assert.equal((await fetch(`${srv.url}/og/site.png`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${srv.url}/og/unknown/extra.png`)).status, 404);
  } finally {
    await srv.close();
  }
});
