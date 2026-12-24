import {profileEngine} from "./fixtures/ui-harness.mjs";
import {capabilities} from "../dist/src/interface.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  pickSiteTitle,
  buildSiteTitle,
  buildCreativeSiteTitle,
  CREATIVE_TITLE_OPTIONS,
  CREATIVE_TITLE_THEMES,
  CREATIVE_TITLE_TILE_COLORS,
  TITLE_LETTER_OPTIONS,
  buildIdeas,
  randomIdea,
  IDEA_EMOJI,
  masonryRows,
  inspectName,
  describeDomainInfo,
  classifyAuction,
  partitionAuctions,
  shapeLiveActions,
  historyForTarget,
  safeObject,
  parsePublicJSON,
  buildAgentCheckoutHandoff,
  loadCart,
  saveCart,
  CART_STORAGE_KEY,
  CART_NOTICE_STORAGE_KEY,
  loadCartNotice,
  saveCartNotice,
  partitionPurchasedCartItems,
  formatCartNoticeText,
  titleCodePointsOk,
  TITLE_SAFE_CODEPOINTS,
  domainPath,
  filterAndSortRegisteredNames,
  filterAndSortActivity,
  buildActivityPollUrl,
  parseDomainPath,
  parseOwnerPath,
  parseSubdomainLabelInput,
  topAvailableSubdomainOptions,
  TOP_SUBDOMAIN_LABELS,
  resolveDomainView,
  activeResaleOffers,
  buildListingPrompt,
  tabWatermarks,
  tabHasNew,
  computeClientWaitTime,
  resolveWaitTimeTelemetry,
  formatWaitTimeEmoji,
  formatWaitTimeMinutes,
  formatWaitTimeTooltip,
  buildCartPauseNotice,
  buildPoaCheckoutHandoff,
  renderPoaCheckoutHandoff,
  loadTabSeen,
  saveTabSeen,
  TAB_SEEN_KEY,
} from "../reference-web/shared.js";

function seq(values) {
  let i = 0;
  return () => values[i++ % values.length];
}

test("emoji site title spells poadomains consistently without info/alert/currency substitutions", () => {
  const seen = new Set();
  for (let k = 0; k < 40; k++) {
    const t = buildSiteTitle();
    assert.equal(t.spelled, "poadomains");
    assert.equal(t.glyphs.length, 10);
    seen.add(t.text + t.theme + t.tile);
  }
  assert.equal(seen.size, 1, "stable title across reloads");
  assert.equal(buildSiteTitle().text, "🅿️🅾️🅰️D🅾️Ⓜ️🅰️INS");
  assert.deepEqual(buildSiteTitle(() => 0), buildSiteTitle(() => .99));
  assert.ok(!/[ℹ❗💲]/u.test(buildSiteTitle().text));
  assert.equal(buildSiteTitle().theme, "flat");
  assert.equal(buildSiteTitle().tile, "blue");
});

test("creative header title regeneration produces varied legible poadomains icons with safe code points", () => {
  const seen = new Set();
  let prev = `${buildSiteTitle().text}|flat|blue`;
  for (let k = 0; k < 30; k++) {
    const t = buildCreativeSiteTitle({ previous: prev });
    assert.equal(t.spelled, "poadomains");
    assert.equal(t.glyphs.length, 10);
    assert.notEqual(t.signature, prev, "each click must visually regenerate the header");
    assert.ok(CREATIVE_TITLE_THEMES.includes(t.theme));
    assert.ok(CREATIVE_TITLE_TILE_COLORS.includes(t.tile));
    assert.ok(!/[ℹ❗💲]/u.test(t.text), `unsafe symbol in ${t.text}`);
    for (const ch of t.text) {
      const cp = ch.codePointAt(0);
      assert.ok(cp < 0x1f1e6 || cp > 0x1f1ff, `regional indicator ${cp.toString(16)}`);
    }
    seen.add(t.signature);
    prev = t.signature;
  }
  assert.ok(seen.size >= 15, `expected creative variety across regenerations, got ${seen.size}`);

  // Deterministic constant RNG still forces a fresh signature via fallback when previous matches
  const first = buildCreativeSiteTitle({ random: () => 0 });
  const forced = buildCreativeSiteTitle({ previous: first.signature, random: () => 0 });
  assert.notEqual(forced.signature, first.signature);
  assert.equal(forced.glyphs.length, 10);

  // Rainbow tile recipe assigns per-tile tone colors
  const rainbow = buildCreativeSiteTitle({ random: seq([0.6, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]) });
  assert.equal(rainbow.tile, "rainbow");
  assert.ok(rainbow.glyphs.some((g) => g.kind === "tile" && typeof g.tone === "string"));

  // All creative option pools avoid regional indicators and info/alert/currency icons
  for (const [letter, opts] of Object.entries(CREATIVE_TITLE_OPTIONS)) {
    for (const o of opts) {
      if (o === null) continue;
      assert.ok(!/[ℹ❗💲]/u.test(o), letter + " " + o);
      for (const ch of o) {
        const cp = ch.codePointAt(0);
        assert.ok(cp < 0x1f1e6 || cp > 0x1f1ff, `regional ${cp.toString(16)}`);
      }
    }
  }
});

test("partitionAuctions splits past current upcoming from real shapes", () => {
  const time = 1000;
  const auctions = [
    { id: "a1", name: "past", status: "finalized", openAt: 100, window: 10, quiet: 10 },
    { id: "a2", name: "live", status: "live", openAt: 900, window: 3600, quiet: 3600, reserve: "1000", asset: "POA" },
    { id: "a3", name: "soon", status: "live", openAt: 2000, window: 3600, quiet: 3600, reserve: "1000", asset: "POA" },
  ];
  assert.equal(classifyAuction(auctions[0], time), "past");
  assert.equal(classifyAuction(auctions[1], time), "current");
  assert.equal(classifyAuction(auctions[2], time), "upcoming");
  const parts = partitionAuctions(auctions, time);
  assert.deepEqual(parts.past.map((a) => a.name), ["past"]);
  assert.deepEqual(parts.current.map((a) => a.name), ["live"]);
  assert.deepEqual(parts.upcoming.map((a) => a.name), ["soon"]);
});

test("shapeLiveActions uses committed state only and stays empty without data", () => {
  assert.deepEqual(shapeLiveActions(null), []);
  assert.deepEqual(shapeLiveActions({}), []);
  const items = shapeLiveActions({
    time: 1000,
    auctions: {
      a: {
        id: "a",
        name: "orbit",
        status: "live",
        openAt: 900,
        window: 3600,
        quiet: 3600,
        reserve: "1000",
        asset: "POA",
        sequence: 3,
        high: { amount: "1100", at: 950, payer: "poa1x" },
      },
    },
    bids: {
      b: {
        id: "b",
        auctionId: "a",
        amount: "1100",
        status: "high",
        sequence: 4,
        at: 950,
      },
    },
    receipts: {},
    offers: {},
    deeds: {},
  });
  assert.ok(items.length >= 2);
  assert.ok(items.some((x) => x.kind === "auction-live" && x.name === "orbit"));
  assert.ok(items.some((x) => x.kind === "bid" && x.name === "orbit"));
});

test("historyForTarget returns auction and bid rows", () => {
  const state = {
    time: 1000,
    auctions: {
      a: {
        id: "a",
        name: "orbit",
        status: "live",
        openAt: 900,
        window: 10,
        quiet: 10,
        reserve: "1",
        asset: "POA",
        sequence: 1,
      },
    },
    bids: {
      b: {
        id: "b",
        auctionId: "a",
        amount: "2",
        status: "high",
        sequence: 2,
        at: 910,
      },
    },
    receipts: {},
    deeds: {},
  };
  const rows = historyForTarget(state, { name: "orbit", auctionId: "a" });
  assert.ok(rows.some((r) => r.kind === "auction"));
  assert.ok(rows.some((r) => r.kind === "bid"));
});

test("buildAgentCheckoutHandoff is unsigned machine-readable without secrets", async () => {
  const engine=profileEngine();
  const text = await buildAgentCheckoutHandoff(
    [
      {
        name: "quantum",
        action: "announceAuction+bid",
        tier: "standard",
        isRoot: true,
        asset: "POA",
        amount: "1000",
        summary: "announce",
        params: { name: "quantum", asset: "POA", reserve: "100", maxBid: "1000", expectedDeedId:null, expectedVersion:0 },
      },
    ],
    capabilities(engine),
    "",
    "http://127.0.0.1:8787",
    "local-reference-only",
    {state:engine.snapshot(),stateHash:engine.stateHash()},
    1000000000,
  );
  assert.match(text, /POA DOMAINS REGISTRY CART/);
  assert.match(text, /poa-domains\.agent-cart\.v2/);
  assert.match(text, /\/v1\/intents/);
  assert.match(text, /submit_intent/);
  assert.match(text, /quantum/);
  assert.doesNotMatch(text, /BEGIN .*PRIVATE KEY/);
  assert.doesNotMatch(text, /"signatures"/);
  assert.doesNotMatch(text, /secret/i);
});

test("cart localStorage helpers round-trip and reject junk", () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  saveCart(storage, [{ name: "a", action: "bid" }]);
  assert.equal(loadCart(storage)[0].name, "a");
  mem.set(CART_STORAGE_KEY, "{bad");
  assert.deepEqual(loadCart(storage), []);
});


test("every title option uses only vetted code points, never regional indicators", () => {
  for (const [letter, opts] of Object.entries(TITLE_LETTER_OPTIONS)) {
    for (const o of opts) {
      if (o === null) continue;
      assert.equal(titleCodePointsOk(o), true, letter + " " + o);
      for (const ch of o) {
        const cp = ch.codePointAt(0);
        assert.ok(cp < 0x1f1e6 || cp > 0x1f1ff, `regional ${cp.toString(16)}`);
      }
    }
  }
  for (let k = 0; k < 50; k++) assert.equal(titleCodePointsOk(pickSiteTitle()), true);
  for (let k = 0; k < 6; k++) {
    const t = pickSiteTitle(seq([k / 7, 0.99, 0.1, 0.5]));
    assert.equal(titleCodePointsOk(t), true, t);
  }
  assert.ok(TITLE_SAFE_CODEPOINTS.has(0x1f17f));
  assert.equal(TITLE_SAFE_CODEPOINTS.has(0x1f1f5), false);
});

test("ideas are one word plus 1–3 emoji and only include accepted names", () => {
  const empty = buildIdeas({
    count: 30,
    accept: (q) => {
      const info = inspectName(q, { sequences: {} });
      return info.isRoot && !info.isSingleEmoji;
    },
  });
  // Empty emoji manifest rejects word+emoji ideas, so none survive.
  assert.deepEqual(empty, []);
  const blocked = buildIdeas({ count: 10, accept: () => false });
  assert.deepEqual(blocked, []);
  const throwing = buildIdeas({ count: 10, accept: () => { throw Error("bad"); } });
  assert.deepEqual(throwing, []);
  const manifest = { sequences: Object.fromEntries(IDEA_EMOJI.map((e) => [e, e])) };
  const mixed = buildIdeas({ count: 40, accept: (q) => { const i = inspectName(q, manifest); return i.isRoot && !i.isSingleEmoji; } });
  assert.equal(mixed.length, 40);
  assert.equal(new Set(mixed).size, mixed.length);
  for (const q of mixed) {
    assert.ok(/[a-z]/.test(q), q);
    assert.ok(/[^\x00-\x7f]/.test(q), q);
  }
  let withEmoji = 0;
  let oneToThree = 0;
  for (let k = 0; k < 200; k++) {
    const q = randomIdea();
    if (/[^\x00-\x7f]/.test(q)) withEmoji++;
    const emojis = [...q].filter((ch) => ch.codePointAt(0) > 0x7f);
    // rough: each IDEA_EMOJI is one visible emoji (some may be multi-codepoint — count via IDEA_EMOJI membership)
    let count = 0;
    let rest = q;
    for (const e of IDEA_EMOJI) {
      while (rest.includes(e)) { count++; rest = rest.replace(e, ""); }
    }
    if (count >= 1 && count <= 3 && /[a-z]/.test(rest)) oneToThree++;
  }
  assert.equal(withEmoji, 200, "every idea carries emoji");
  assert.ok(oneToThree > 150, "ideas are one word + 1–3 emoji");
});

test("formatDuration and formatClock are human hours/minutes", async () => {
  const { formatDuration, formatClock } = await import("../reference-web/shared.js");
  assert.equal(formatDuration(45), "0m");
  assert.equal(formatDuration(60), "1m");
  assert.equal(formatDuration(3600), "1h");
  assert.equal(formatDuration(4500), "1h 15m");
  assert.equal(formatDuration(86400), "24h");
  const clock = formatClock(1_700_000_000);
  assert.match(clock, /[A-Za-z]{3} \d/);
  assert.ok(!/second/i.test(clock));
});

test("masonryRows makes exactly 3 balanced rows", () => {
  const ideas = ["a", "bbbbbbbb", "cc", "ddddd", "e", "ffffffffff", "gg", "hhh", "iiii"];
  const rows = masonryRows(ideas, 3);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.flat().sort(), [...ideas].sort());
  const widths = rows.map((r) => r.reduce((n, q) => n + q.length + 3, 0));
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 10, widths.join(","));
});

test("asset URLs carry current content stamps (no stale cached JS/CSS)", async () => {
  const { stampAssets } = await import("../scripts/stamp-assets.mjs");
  assert.equal(stampAssets().changed, false, "run node scripts/stamp-assets.mjs");
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../reference-web/index.html", import.meta.url), "utf8");
  assert.match(html, /href="\/style\.css\?v=[0-9a-f]{12}"/);
  assert.match(html, /src="\/app\.js\?v=[0-9a-f]{12}"/);
  const headers = readFileSync(new URL("../reference-web/_headers", import.meta.url), "utf8");
  assert.match(headers, /Cache-Control: no-cache, must-revalidate/);
});

test("home HTML: skip link first, one-row tabs, ideas strip, footer links, no top chips", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../reference-web/index.html", import.meta.url), "utf8");
  const body = html.slice(html.indexOf("<body>"));
  assert.ok(body.indexOf('class="skip-link"') < body.indexOf("<header>"));
  assert.ok(!html.includes("resource-nav"));
  assert.ok(!html.includes("quick-pills"));
  assert.ok(html.includes('id="ideasStrip"'));
  assert.equal((html.match(/class="section-tab[ "]/g) ?? []).length, 6);
  assert.match(html, /id="tabLeaderboard"[\s\S]*?<span class="tab-label">Leaderboard<\/span>/);
  assert.match(html, /id="leaderboardSection" data-section="leaderboard"/);
  assert.match(html, /id="tabMarket"[\s\S]*?id="listingsCountBadge" class="tab-live-badge"[\s\S]*?<span class="tab-label">Listings<\/span>[\s\S]*?id="listingsCountSr"/);
  assert.match(html, /id="tabEscrow"[\s\S]*?<span class="tab-icon" aria-hidden="true">⚙️<\/span>[\s\S]*?<span class="tab-label">Manage<\/span>/);
  assert.match(html, /data-tab="escrow"/);
  assert.match(html, /id="escrowSection" data-section="escrow"/);
  const footer = html.slice(html.indexOf('id="siteFooter"'));
  assert.ok(footer.includes("https://github.com/maximusmaximus/poa-domains"));
  assert.ok(footer.includes("https://maximusmaximus.github.io/poa-domains/"));
  assert.ok(footer.includes(">Domains Served:<"));
  assert.ok(!footer.includes("Number of Domains Served"));
  assert.ok(footer.includes('id="waitTimeFooter"'));
  assert.ok(footer.includes('id="waitTimeValue"'));
  assert.ok(footer.includes('class="footer-divider"'));
  assert.ok(footer.includes('id="advancedLink"'));
  assert.ok(footer.includes("🛠️ Advanced</a>"));
  assert.ok(footer.includes('id="footerMinePoaLink"'));
  assert.ok(footer.includes("https://minepoa.com/?ref=poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U"));
  assert.ok(footer.includes('id="footerSwapPoaLink"'));
  assert.ok(footer.includes("https://poaswap.io/"));
  assert.ok(footer.includes("🐛 Bug / ✨ Feature</button>"));
  assert.ok(footer.includes("poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U"));
  const header = html.slice(html.indexOf("<header>"), html.indexOf("</header>"));
  assert.ok(!header.includes("<a "), "no links in header");
  assert.equal(/xero[\s-]?emoji/i.test(html), false);
  assert.match(html, /Loading registry data/);
  assert.ok(!html.includes("cartSigner"));
  assert.ok(!html.includes("listValidSeconds"));
  assert.ok(html.includes("listValidHours"));
  assert.ok(!/local-committed-only/i.test(html));
  const css = readFileSync(new URL("../reference-web/style.css", import.meta.url), "utf8");
  assert.match(css, /mask-image:[^;]*transparent/);
  assert.match(css, /scrollbar-width:\s*none/);
  assert.ok(!/text-align:\s*justify/.test(css));
  assert.match(css, /\.skip-link:focus/);
});

test("wait time telemetry formatting, fallback, and tooltip breakdown", () => {
  assert.equal(formatWaitTimeMinutes(null), "—");
  assert.equal(formatWaitTimeMinutes({ averageMs: null, totalSamples: 0 }), "—");
  assert.equal(formatWaitTimeMinutes({ averageMs: 20_000, totalSamples: 1 }), "< 1 Minute");
  assert.equal(formatWaitTimeMinutes({ averageMs: 60_000, totalSamples: 2 }), "1 Minute");
  assert.equal(formatWaitTimeMinutes({ averageMs: 20 * 60_000, totalSamples: 5 }), "20 Minutes");
  assert.equal(formatWaitTimeEmoji(null), "—");
  assert.equal(formatWaitTimeEmoji({ averageMs: null, totalSamples: 0 }), "—");
  assert.equal(formatWaitTimeEmoji({ averageMs: 20_000, totalSamples: 1 }), "< 1️⃣ Minute");
  assert.equal(formatWaitTimeEmoji({ averageMs: 60_000, totalSamples: 2 }), "1️⃣ Minute");
  assert.equal(formatWaitTimeEmoji({ averageMs: 20 * 60_000, totalSamples: 5 }), "2️⃣0️⃣ Minutes");
  const server = {
    averageMs: 20 * 60_000,
    averageMinutes: 20,
    purchaseAverageMs: 4 * 60_000,
    purchaseAverageMinutes: 4,
    purchaseSamples: 10,
    saleAverageMs: 36 * 60_000,
    saleAverageMinutes: 36,
    saleSamples: 10,
    totalSamples: 20,
    windowPerType: 50,
  };
  assert.deepEqual(resolveWaitTimeTelemetry({ serverTelemetry: server, escrowMarket: [] }), server);
  assert.match(formatWaitTimeTooltip(server), /20 recent transactions/);
  assert.match(formatWaitTimeTooltip(server), /Purchases: 4 min \(10\)/);
  assert.match(formatWaitTimeTooltip(server), /Sales: 36 min \(10\)/);
  const market = [
    {
      kind: "fixed",
      status: "COMPLETE",
      closes: 1_000,
      history: [
        { event: "Purchase paid; automatic settlement queued", at: 1_000 },
        { event: "Payment and title complete", at: 1_000 + 4 * 60_000 },
      ],
    },
    {
      kind: "auction",
      status: "COMPLETE",
      closes: 2_000,
      history: [{ event: "Payment and title complete", at: 2_000 + 16 * 60_000 }],
    },
  ];
  const fallback = computeClientWaitTime(market);
  assert.equal(fallback.totalSamples, 2);
  assert.equal(fallback.averageMinutes, 10);
  assert.equal(formatWaitTimeMinutes(resolveWaitTimeTelemetry({ serverTelemetry: null, escrowMarket: market })), "10 Minutes");
  // Paused cart notice + telemetry check-back guidance
  assert.equal(buildCartPauseNotice({}), null);
  const paused = buildCartPauseNotice({
    escrowHeld: true,
    escrowReason: "PoA protocol update pending review.",
    waitTime: server,
    endpoint: "https://poadomains.link",
  });
  assert.match(paused, /CHECKOUT TEMPORARILY PAUSED/);
  assert.match(paused, /PoA protocol update pending review/);
  assert.match(paused, /https:\/\/poadomains\.link\/v1\/escrow\/capabilities/);
  assert.match(paused, /Latest Wait Time is 20 Minutes/);
  assert.match(paused, /Check back in ~5 min/);
  const noSamplesPaused = buildCartPauseNotice({ networkHeld: true, networkLevel: "down", waitTime: null, endpoint: "https://poadomains.link" });
  assert.match(noSamplesPaused, /PoA network is down/);
  assert.match(noSamplesPaused, /Check back in ~2–5 min/);
  const hex = "a".repeat(64);
  const sampleHandoff = buildPoaCheckoutHandoff(
    [{ name: "alpha", action: "poaCheckout", amount: "100.000000", tier: "standard" }],
    { chainId: "poa-mainnet-1", revision: "poa-mainnet-v1", genesisHash: hex, registryId: hex, policyHash: hex, normalizationHash: hex, poaOnly: { status: "on" } },
    "https://poadomains.link",
    { state: { sequence: 1 }, stateHash: hex },
  );
  const renderedPaused = renderPoaCheckoutHandoff(sampleHandoff, { pauseNotice: paused });
  assert.ok(renderedPaused.startsWith("⏸️ CHECKOUT TEMPORARILY PAUSED"));
  assert.match(renderedPaused, /poll until held === false and paused === false/);
  assert.doesNotMatch(renderedPaused, /If it is held or paused, stop and tell me/);
});

test("domain and owner path helpers round-trip", () => {
  assert.equal(domainPath("nexus"), "/d/nexus");
  assert.equal(domainPath("🚀🚀"), "/d/" + encodeURIComponent("🚀🚀"));
  assert.equal(parseDomainPath("/d/nexus"), "nexus");
  assert.equal(parseDomainPath("/d/" + encodeURIComponent("🧍‍♀️.👩‍🦰")), "🧍‍♀️.👩‍🦰");
  assert.equal(parseDomainPath("/x"), null);
  assert.equal(parseOwnerPath("/p/poa1abc"), "poa1abc");
  assert.equal(parseOwnerPath("/d/nexus"), null);
});

test("resolveDomainView covers available owned listed auction states", () => {
  const state = {
    time: 1000,
    names: {
      owned: { activeId: "d1", name: "owned" },
      listed: { activeId: "d2", name: "listed" },
    },
    deeds: {
      d1: { id: "d1", name: "owned", owner: "poa1a", version: 1, rights: { kind: "permanent" } },
      d2: { id: "d2", name: "listed", owner: "poa1b", version: 2, rights: { kind: "permanent" } },
    },
    auctions: {
      a: { id: "a", name: "live", status: "live", openAt: 900, window: 3600, quiet: 3600, reserve: "1", asset: "POA", sequence: 3 },
    },
    offers: {
      o: {
        id: "o",
        kind: "resale",
        parentId: "d2",
        owner: "poa1b",
        price: "2500",
        asset: "POA",
        cancelled: false,
        uses: 0,
        maxUses: 1,
        validUntil: 5000,
        version: 1,
        sequence: 9,
      },
    },
    bids: {},
    receipts: {},
  };
  assert.equal(resolveDomainView(state, "fresh").status, "available");
  assert.equal(resolveDomainView(state, "owned").status, "owned");
  assert.equal(resolveDomainView(state, "listed").status, "listed");
  assert.equal(resolveDomainView(state, "live").status, "auction-current");
  assert.equal(resolveDomainView(state, "google", new Set(["google"])).status, "reserved");
  const listings = activeResaleOffers(state);
  assert.equal(listings.length, 1);
  assert.equal(listings[0].name, "listed");
});

test("listing prompts are POA-only and unsigned", () => {
  const list = buildListingPrompt({
    kind: "list",
    name: "nexus",
    deed: { id: "deed1", version: 2 },
    price: "2500",
    validUntil: 12345,
    endpointUrl: "https://example.test",
  });
  assert.match(list, /sellFixed/);
  assert.match(list, /"asset":"POA"/);
  assert.match(list, /\/d\/nexus/);
  assert.doesNotMatch(list, /PRIVATE KEY/);
  const change = buildListingPrompt({
    kind: "change",
    name: "nexus",
    deed: { id: "deed1", version: 2 },
    offer: { id: "off1", version: 1 },
    price: "3000",
    validUntil: 999,
    endpointUrl: "https://example.test",
  });
  assert.match(change, /cancelOffer/);
  assert.match(change, /sellFixed/);
  const unlist = buildListingPrompt({
    kind: "unlist",
    name: "nexus",
    deed: { id: "deed1", version: 2 },
    offer: { id: "off1", version: 1 },
    endpointUrl: "https://example.test",
  });
  assert.match(unlist, /cancelOffer/);
});

test("tab new-dots use watermarks and clear after seen", () => {
  const state = {
    sequence: 20,
    auctions: { a: { sequence: 12 } },
    bids: { b: { sequence: 18 } },
    offers: { o: { kind: "resale", sequence: 15, version: 1 } },
  };
  const marks = tabWatermarks(state);
  assert.ok(marks.auctions >= 18);
  assert.ok(marks.market >= 15);
  assert.equal(tabHasNew("auctions", marks, {}), true);
  assert.equal(tabHasNew("auctions", marks, { auctions: marks.auctions }), false);
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  saveTabSeen(storage, { find: 5 });
  assert.equal(loadTabSeen(storage).find, 5);
  assert.equal(TAB_SEEN_KEY, "poadomains.tabSeen.v1");
});

import {
  classifyNetworkProbe,
  shouldHoldTransactions,
  networkBannerCopy,
  networkBannerColor,
  isNetworkBannerDismissed,
  dismissNetworkBanner,
  clearNetworkBannerDismiss,
  htmlHasVisibleXeroEmoji,
  NETWORK_BANNER_DISMISS_KEY,
  formatPoaCompact,
  computeExplorerMarketData,
  sortLeaderboard,
  displayAccountLabel,
  validateAccountOrDomainInput,
} from "../reference-web/shared.js";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("classifyNetworkProbe: online / degraded / 2-failure down", () => {
  assert.equal(
    classifyNetworkProbe({ ok: true, latencyMs: 1200, consecutiveFailures: 0, everSucceeded: true }),
    "online",
  );
  assert.equal(
    classifyNetworkProbe({ ok: true, latencyMs: 5000, consecutiveFailures: 0, everSucceeded: true }),
    "degraded",
  );
  assert.equal(
    classifyNetworkProbe({ ok: true, latencyMs: 800, stale: true, consecutiveFailures: 0, everSucceeded: true }),
    "degraded",
  );
  assert.equal(
    classifyNetworkProbe({ ok: false, consecutiveFailures: 1, everSucceeded: false }),
    "checking",
  );
  assert.equal(
    classifyNetworkProbe({ ok: false, consecutiveFailures: 1, everSucceeded: true }),
    "degraded",
  );
  assert.equal(
    classifyNetworkProbe({ ok: false, consecutiveFailures: 2, everSucceeded: false }),
    "down",
  );
  assert.equal(
    classifyNetworkProbe({ ok: false, consecutiveFailures: 2, everSucceeded: true }),
    "down",
  );
});

test("shouldHoldTransactions only when down", () => {
  assert.equal(shouldHoldTransactions("online"), false);
  assert.equal(shouldHoldTransactions("degraded"), false);
  assert.equal(shouldHoldTransactions("checking"), false);
  assert.equal(shouldHoldTransactions("down"), true);
});

test("network banner copy/color and dismiss until level changes", () => {
  assert.match(networkBannerCopy("online"), /Online/);
  assert.match(networkBannerCopy("down"), /held/i);
  assert.equal(networkBannerColor("down"), "red");
  assert.equal(networkBannerColor("online"), "green");
  assert.equal(networkBannerColor("degraded"), "amber");
  assert.equal(networkBannerColor("checking"), "grey");
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  assert.equal(isNetworkBannerDismissed(storage, "online"), false);
  dismissNetworkBanner(storage, "online");
  assert.equal(store.get(NETWORK_BANNER_DISMISS_KEY), "online");
  assert.equal(isNetworkBannerDismissed(storage, "online"), true);
  assert.equal(isNetworkBannerDismissed(storage, "down"), false);
  clearNetworkBannerDismiss(storage);
  assert.equal(isNetworkBannerDismissed(storage, "online"), false);
});

test("served UI HTML has no visible xero emoji phrasing", () => {
  const html = readFileSync(resolve(root, "reference-web/index.html"), "utf8");
  assert.equal(htmlHasVisibleXeroEmoji(html), false);
  assert.equal(htmlHasVisibleXeroEmoji('<a href="#">🎨 xeroemoji</a>'), true);
  assert.equal(htmlHasVisibleXeroEmoji("<h3>Xero Emoji · bids</h3>"), true);
  assert.equal(
    htmlHasVisibleXeroEmoji("<style>@font-face{font-family:'Xero Emoji'}</style><p>ok</p>"),
    false,
  );
  assert.match(html, /\/d\/maxi/);
  assert.match(html, /poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U/);
  assert.match(html, /networkStatusBar/);
  assert.ok(!html.includes("view-tabs"));
  assert.ok(html.includes('id="sectionTabs"'));
  assert.ok(html.includes("skip-link"));
  assert.ok(html.includes("siteFooter"));
  assert.ok(html.includes('id="tabLeaderboard"'));
  assert.ok(html.includes('id="leaderboardSection"'));
  assert.ok(!html.includes('id="exploreTabLeaderboard"'));
  assert.ok(!html.includes('id="explorePanelLeaderboard"'));
  assert.ok(html.includes('id="exploreCategories"'));
  assert.ok(html.includes('id="leaderboard"'));
  assert.ok(html.includes('id="leaderboardSort"'));
  assert.ok(html.includes('id="auctionsBidderClear"'));
  assert.ok(html.includes('id="manageOwnerClear"'));
  assert.ok(html.includes('id="manageTabs"'));
  assert.ok(html.includes('id="manageTabAll"'));
  assert.ok(html.includes('id="manageTabListed"'));
  assert.ok(html.includes('id="manageTabSubdomains"'));
  assert.ok(html.includes('id="manageListedTabSale"'));
  assert.ok(html.includes('id="manageListedTabAuction"'));
  assert.ok(html.includes('id="manageSubdomainsContent"'));
  const helpJs = readFileSync(resolve(root, "reference-web/ui-help.js"), "utf8");
  assert.ok(
    helpJs.includes("Automatic settlement: escrow pays seller + fee on-chain and commits title once funded or closed (zero seller handover step)."),
    "ui-help.js must contain exact automatic settlement guidance",
  );
});

test("formatPoaCompact formats whole and fractional POA cleanly", () => {
  assert.equal(formatPoaCompact(0n), "0");
  assert.equal(formatPoaCompact(-5000000n), "0");
  assert.equal(formatPoaCompact(100000000n), "100");
  assert.equal(formatPoaCompact(87299000000n), "87,299");
  assert.equal(formatPoaCompact(1464100000n), "1,464.1");
  assert.equal(formatPoaCompact(1464250000n), "1,464.25");
});

test("computeExplorerMarketData computes POA sales stats, top buyers/sellers, and guards against self-transfer mint double-counts", () => {
  const treasury = "poa1Treasury11111111111111111111111111111111111";
  const whale = "poa1Whale11111111111111111111111111111111111111";
  const collector = "poa1Collect111111111111111111111111111111111111";
  const seller = "poa1Seller1111111111111111111111111111111111111";
  const cap = {
    revision: "poa-mainnet-v1",
    poaOnly: { status: "on", newNames: { standard: "100.000000", premium: "1000.000000" } },
    escrow: { enabled: true },
  };
  const state = {
    time: 1700000000,
    names: {
      treasury: { activeId: "d-t" },
      ai: { activeId: "d-ai" },
      alpha: { activeId: "d-1" },
      beta: { activeId: "d-2" },
      gamma: { activeId: "d-3" },
      delta: { activeId: "d-4" },
      sub: { activeId: "d-sub" },
    },
    deeds: {
      "d-t": { id: "d-t", name: "treasury", owner: treasury, parentId: null },
      "d-ai": { id: "d-ai", name: "ai", owner: whale, parentId: null },
      "d-1": { id: "d-1", name: "alpha", owner: collector, parentId: null },
      "d-2": { id: "d-2", name: "beta", owner: collector, parentId: null },
      "d-3": { id: "d-3", name: "gamma", owner: collector, parentId: null },
      "d-4": { id: "d-4", name: "delta", owner: seller, parentId: null },
      "d-sub": { id: "d-sub", name: "x.alpha", owner: collector, parentId: "d-1" },
    },
    receipts: {
      // Treasury inventory mint (has result.name) -> NOT counted as buyer mint
      r0: { status: "succeeded", sequence: 1, signer: treasury, result: { deedId: "d-ai", name: "ai", owner: treasury } },
      // Collector mints 3 standard names (100 POA each = 300 POA)
      r1: { status: "succeeded", sequence: 2, signer: collector, result: { deedId: "d-1", owner: collector } },
      r2: { status: "succeeded", sequence: 3, signer: collector, result: { deedId: "d-2", owner: collector } },
      r3: { status: "succeeded", sequence: 4, signer: collector, result: { deedId: "d-3", owner: collector } },
      // Later self-transfer of d-1 must NOT double-count as another mint
      r3b: { status: "succeeded", sequence: 5, signer: collector, result: { deedId: "d-1", owner: collector } },
      // Subname deed must NOT count as root mint
      r4: { status: "succeeded", sequence: 6, signer: collector, result: { deedId: "d-sub", owner: collector } },
    },
  };
  const nowMs = 1700000000000;
  const escrowMarket = [
    // Whale buys 1 big market auction: ai for 1,500 POA from treasury
    { id: "a1", kind: "auction", name: "ai", seller: treasury, status: "COMPLETE", price: "500.000000", high: { payer: whale, amount: "1500.000000" }, closes: nowMs - 10000 },
    // Whale also buys 1 fixed listing: delta for 300 POA from seller
    { id: "a2", kind: "fixed", name: "delta", seller, status: "COMPLETE", price: "300.000000", high: { payer: whale, amount: "300.000000" }, closes: nowMs - 5000 },
    // Active fixed listings for floor calculation
    { id: "f1", kind: "fixed", name: "gamma", seller: collector, status: "OPEN", price: "450.000000", high: null, closes: 0 },
    { id: "f2", kind: "fixed", name: "beta", seller: collector, status: "OPEN", price: "250.000000", high: null, closes: nowMs + 60000 },
    // Active open auction
    { id: "o1", kind: "auction", name: "alpha", seller: collector, status: "OPEN", price: "100.000000", high: null, closes: 0 },
  ];

  const data = computeExplorerMarketData({ state, escrowMarket, cap, nowMs });
  assert.equal(data.isPoa, true);
  assert.equal(data.ownedCount, 7);
  assert.equal(data.uniqueOwners, 4);
  assert.equal(data.uniqueUsers, 3); // whale, collector, seller (excludes protocol treasury)
  assert.equal(data.mintCount, 3);
  assert.equal(data.mintVolumeLabel, "300 POA");
  assert.equal(data.marketSalesCount, 2);
  assert.equal(data.marketVolumeLabel, "1,800 POA");
  assert.equal(data.totalVolumeLabel, "2,100 POA");
  assert.equal(data.avgMarketSaleLabel, "900 POA");
  assert.equal(data.topSale?.name, "ai");
  assert.equal(data.topSale?.amountLabel, "1,500 POA");
  assert.equal(data.floorLabel, "250 POA");
  assert.equal(data.activeFixedCount, 2);
  assert.equal(data.openAuctionCount, 1);

  // Buyers: whale spent 1,800 POA across 2 domains; collector spent 300 POA across 3 domains
  const byPoa = sortLeaderboard(data.buyers, "volume");
  assert.equal(byPoa[0].owner, whale);
  assert.equal(byPoa[0].count, 2);
  assert.equal(byPoa[0].amountLabel, "1,800 POA");
  assert.equal(byPoa[0].avgLabel, "900 POA");
  assert.equal(byPoa[1].owner, collector);
  assert.equal(byPoa[1].count, 3);
  assert.equal(byPoa[1].amountLabel, "300 POA");

  const byDomains = sortLeaderboard(data.buyers, "count");
  assert.equal(byDomains[0].owner, collector);
  assert.equal(byDomains[0].count, 3);
  assert.equal(byDomains[1].owner, whale);
  assert.equal(byDomains[1].count, 2);

  // Sellers: treasury sold 1 for 1,500 POA; seller sold 1 for 300 POA
  const sellersByPoa = sortLeaderboard(data.sellers, "volume");
  assert.equal(sellersByPoa[0].owner, treasury);
  assert.equal(sellersByPoa[0].amountLabel, "1,500 POA");
  assert.equal(sellersByPoa[1].owner, seller);
  assert.equal(sellersByPoa[1].amountLabel, "300 POA");

  // Subdomain sales from parent escrowSubnames offers count in market volume, sales count, and buyer/seller leaderboards
  const subBuyer = "poa1SubBuy111111111111111111111111111111111111";
  const withSubs = computeExplorerMarketData({
    state,
    escrowMarket,
    escrowSubnames: [
      {
        id: "so1",
        parent: "alpha",
        seller: collector,
        price: "400.000000",
        status: "OPEN",
        createdAt: nowMs - 2000,
        sold: [
          { name: "shop.alpha", buyer: subBuyer, at: nowMs - 1500 },
          { name: "app.alpha", buyer: subBuyer, at: nowMs - 1000 },
        ],
      },
    ],
    cap,
    nowMs,
  });
  assert.equal(withSubs.marketSalesCount, 4);
  assert.equal(withSubs.marketVolumeLabel, "2,600 POA");
  assert.equal(withSubs.totalVolumeLabel, "2,900 POA");
  assert.equal(withSubs.uniqueUsers, 4);
  const subBuyEntry = withSubs.buyers.find((b) => b.owner === subBuyer);
  assert.equal(subBuyEntry?.count, 2);
  assert.equal(subBuyEntry?.amountLabel, "800 POA");
  const subSellEntry = withSubs.sellers.find((s) => s.owner === collector);
  assert.equal(subSellEntry?.count, 2);
  assert.equal(subSellEntry?.amountLabel, "800 POA");
});

test("computeExplorerMarketData computes non-POA registry sales stats cleanly", () => {
  const state = {
    time: 1000,
    names: { orbit: { activeId: "d1" }, nova: { activeId: "d2" } },
    deeds: {
      d1: { id: "d1", name: "orbit", owner: "ed25519:buyer1" },
      d2: { id: "d2", name: "nova", owner: "ed25519:seller1" },
    },
    auctions: {
      a1: { id: "a1", name: "orbit", seller: "ed25519:seller1", status: "finalized", high: { payer: "ed25519:buyer1", amount: "500" } },
      a2: { id: "a2", name: "nova", seller: "ed25519:seller1", status: "live", high: null },
    },
    offers: {
      o1: { id: "o1", kind: "resale", owner: "ed25519:seller1", parentId: "d2", price: "250", uses: 1, maxUses: 2, cancelled: false, validUntil: 2000 },
    },
    receipts: {
      r1: { status: "succeeded", signer: "ed25519:buyer2", result: { offerId: "o1", deedId: "d2" } },
    },
  };
  const data = computeExplorerMarketData({ state, escrowMarket: [], cap: { revision: "local-dev" } });
  assert.equal(data.isPoa, false);
  assert.equal(data.marketSalesCount, 2);
  assert.equal(data.topSale?.name, "orbit");
  assert.equal(data.openAuctionCount, 1);
  assert.equal(data.activeFixedCount, 1);
  assert.equal(sortLeaderboard(data.sellers, "volume")[0].count, 2);
  assert.equal(sortLeaderboard(data.buyers, "volume")[0].owner, "ed25519:buyer1");
  assert.equal(data.uniqueUsers, 3);
});

test("displayAccountLabel and validateAccountOrDomainInput validate POA keys, domains, and Main domain auto-load", () => {
  const whale = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
  const plain = "poa1" + "1".repeat(31) + "2";
  const state = {
    names: {
      nebula: { activeId: "d1" },
      comet: { activeId: "d2" },
    },
    deeds: {
      d1: { id: "d1", name: "nebula", owner: whale },
      d2: { id: "d2", name: "comet", owner: plain },
    },
    primaryNames: { [whale]: "nebula" },
  };
  assert.equal(displayAccountLabel(state, whale), "nebula");
  assert.equal(displayAccountLabel(state, plain), plain);
  assert.equal(displayAccountLabel(state, ""), "");

  assert.equal(validateAccountOrDomainInput(state, "").empty, true);
  const byAddrMain = validateAccountOrDomainInput(state, whale);
  assert.equal(byAddrMain.ok, true);
  assert.equal(byAddrMain.kind, "address");
  assert.equal(byAddrMain.owner, whale);
  assert.equal(byAddrMain.primaryDomain, "nebula");

  const byAddrPlain = validateAccountOrDomainInput(state, plain);
  assert.equal(byAddrPlain.ok, true);
  assert.equal(byAddrPlain.primaryDomain, null);

  const byDomain = validateAccountOrDomainInput(state, "comet");
  assert.equal(byDomain.ok, true);
  assert.equal(byDomain.kind, "domain");
  assert.equal(byDomain.owner, plain);

  const badPoa = validateAccountOrDomainInput(state, "poa1notvalid0OIl");
  assert.equal(badPoa.ok, false);
  assert.match(badPoa.error, /Invalid POA public key format/i);

  const unreg = validateAccountOrDomainInput(state, "unclaimedname");
  assert.equal(unreg.ok, false);
  assert.match(unreg.error, /not registered yet/i);

  const priv = validateAccountOrDomainInput(state, "-----BEGIN PRIVATE KEY-----");
  assert.equal(priv.ok, false);
  assert.match(priv.error, /Never paste a private key/i);
});

test("spinning logo emoji intro markup and CSS animation invariants", () => {
  const html = readFileSync(new URL("../reference-web/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../reference-web/style.css", import.meta.url), "utf8");
  assert.match(html, /<div id="siteIntro" class="site-intro" aria-hidden="true">/);
  assert.match(html, /<div id="siteIntroRing" class="site-intro-ring">/);
  assert.match(html, /<div id="siteIntroCore" class="site-intro-core"><div id="siteIntroPoa" class="intro-poa-box">/);
  const glyphs = html.match(/<span class="intro-glyph">/g) ?? [];
  assert.equal(glyphs.length, 10, "intro ring must contain 10 equally spaced logo emoji slots");
  const poaLetters = [...html.matchAll(/<span class="intro-poa" data-letter="([poa])">/g)].map((m) => m[1]);
  assert.deepEqual(poaLetters, ["p", "o", "a"], "intro core must contain P, O, A flashing emoji slots");
  // Ensure strict CSP compliance (no inline style attributes on intro markup)
  const introMarkup = html.match(/<div id="siteIntro"[\s\S]*?<\/div><\/div><\/div>/)?.[0] ?? "";
  assert.ok(introMarkup.length > 0 && introMarkup.includes("siteIntroPoa") && !/style=/.test(introMarkup), "intro markup must have zero inline style attributes");
  assert.match(css, /@keyframes intro-spin\{to\{transform:rotate\(360deg\)\}\}/);
  assert.match(css, /\.site-intro\.is-opening\{opacity:0\}/);
  assert.match(css, /\.site-intro\.is-opening \.site-intro-stage\{transform:scale\(11\);opacity:0\}/);
  assert.match(css, /\.site-intro\.is-opening \.site-intro-core\{transform:scale\(0\);opacity:0\}/);
  assert.match(css, /@keyframes intro-poa\{/);
  assert.match(css, /\.site-intro\{display:none\}/);
});

test("footer Mirror link & icon-only GitHub link, Wait Time info button slot, mobile cart corner scrim, and FAQ pricing/fees", () => {
  const html = readFileSync(new URL("../reference-web/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../reference-web/style.css", import.meta.url), "utf8");
  const webHtml = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  assert.match(html, /class="window-mark"[\s\S]*?<span>Mirror<\/span>/);
  assert.match(html, /aria-label="poa-domains on GitHub"[^>]*><svg class="github-mark"/);
  assert.doesNotMatch(html, />poa-domains on GitHub<\/span>/);
  assert.match(html, /id="waitTimeInfoSlot"/);
  assert.match(html, /id="waitTimeSr"/);
  assert.match(html, /id="footerCreditDivider" class="footer-divider"/);
  assert.match(html, /<div class="floating-cart-scrim" aria-hidden="true"><\/div>/);
  assert.match(css, /\.floating-cart-scrim\{position:fixed;right:0;bottom:0;width:6\.8rem;height:6\.8rem;z-index:49;pointer-events:none;background:radial-gradient\(circle closest-side at 100% 100%,#000 0,#000d 45%,#0000\)\}/);
  assert.match(css, /@media\(max-width:600px\)\{\.floating-cart-scrim\{width:6rem;height:6rem\}/);
  assert.match(webHtml, /How much does a domain cost, and what are the fees\?/);
  assert.match(webHtml, /2\.5% \(250 bps\)/);
  assert.match(webHtml, /100 POA/);
  assert.match(webHtml, /1,000 POA/);
  assert.match(webHtml, /Minimum <strong>100 POA<\/strong> listing price or auction reserve/);
  assert.match(webHtml, /minimum <strong>100 POA<\/strong>/);
  const escrowDoc = readFileSync(new URL("../docs/ESCROW.md", import.meta.url), "utf8");
  const readmeDoc = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(escrowDoc, /100\.000000 POA/);
  assert.match(escrowDoc, /list-sub/);
  assert.match(readmeDoc, /100 POA` minimum/);
  assert.match(html, /Minimum 100 POA to sell or auction a domain or subdomain/);
});

test("safeObject accepts large /v1/state history arrays (>256) and domain/request dictionary keys (seed, secret, constructor) while keeping strict secret & 256-cap checks", () => {
  const largeHistory = Array.from({ length: 600 }, (_, i) => ({
    sequence: i + 1,
    time: 1795800000 + i,
    intentId: String(i).padStart(64, "0"),
    requestId: `req-${i}`,
    action: "issueFromTreasury",
    name: `name${i}`,
    parent: null,
    deedId: String(i + 1).padStart(64, "a"),
    actor: "poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U",
    recipient: "poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U",
    amount: "100000000",
    asset: "POA",
    isPoaMicros: true,
  }));
  const dictPayload = {
    state: {
      sequence: 600,
      names: {
        seed: { name: "seed", activeId: "d1" },
        secret: { name: "secret", activeId: "d2" },
        password: { name: "password", activeId: "d3" },
        mnemonic: { name: "mnemonic", activeId: "d4" },
        authorization: { name: "authorization", activeId: "d5" },
        constructor: { name: "constructor", activeId: "d6" },
        prototype: { name: "prototype", activeId: "d7" },
      },
      requests: { seed: "intent-1", secret: "intent-2" },
    },
    history: largeHistory,
  };
  assert.doesNotThrow(() => safeObject(dictPayload));
  assert.throws(() => safeObject({ privateKey: "nope" }), /Secret or unsafe field/);
  assert.throws(() => safeObject({ state: { names: { seed: { privateKey: "leaked" } } } }), /Secret or unsafe field/);
  assert.throws(() => parsePublicJSON('{"names":{"seed":"x"}}'), /Secret or unsafe field/);
  assert.throws(() => parsePublicJSON("[" + "0,".repeat(256) + "0]"), /Size/);
  const seedOwner = "poa178f9a4tTTTNTQfKS8LRVNufMnvdAZtU8gr9KwrrN3Xso";
  const seedState = { names: { seed: { activeId: "d1" } }, deeds: { d1: { id: "d1", name: "seed", owner: seedOwner } }, primaryNames: {} };
  assert.equal(validateAccountOrDomainInput(seedState, "seed").ok, true);
  assert.equal(validateAccountOrDomainInput(seedState, "seed").owner, seedOwner);
  assert.equal(validateAccountOrDomainInput(seedState, "seed phrase twelve words").ok, false);
});

test("historyForTarget merges journal-derived history and escrow lifecycle without bogus receipt labels", () => {
  const alice = "poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U";
  const bob = "poa15kUYz7V59rd1zY12bp1Kvnx5HWjYhTeS6o74uu9KUXCC";
  const treasury = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  const state = {
    time: 1795860000,
    names: {
      maxi: { name: "maxi", activeId: "deed-maxi" },
      ai: { name: "ai", activeId: "deed-ai" },
      receipt: { name: "receipt", activeId: "deed-receipt" },
    },
    deeds: {
      "deed-maxi": { id: "deed-maxi", name: "maxi", owner: alice, version: 2 },
      "deed-ai": { id: "deed-ai", name: "ai", owner: bob, version: 3 },
      "deed-receipt": { id: "deed-receipt", name: "receipt", owner: bob, version: 1 },
    },
    auctions: {},
    bids: {},
    receipts: {
      r327: { intentId: "r327", requestId: "issue-maxi-1", signer: alice, sequence: 327, time: 1795762610, status: "succeeded", result: { deedId: "deed-maxi", owner: alice } },
      r328: { intentId: "r328", requestId: "meta-maxi-1", signer: alice, sequence: 328, time: 1795763614, status: "succeeded", result: { metadataVersion: 2 } },
    },
  };
  const backendHistory = [
    { sequence: 327, time: 1795762610, intentId: "r327", requestId: "issue-maxi-1", action: "issueFromTreasury", name: "maxi", deedId: "deed-maxi", actor: alice, recipient: alice, amount: "100000000", asset: "POA", isPoaMicros: true },
    { sequence: 328, time: 1795763614, intentId: "r328", requestId: "meta-maxi-1", action: "setMetadata", name: "maxi", deedId: "deed-maxi", actor: alice, recipient: null, amount: null, asset: null, metadataVersion: 2, profileFields: ["avatar", "bio", "POA"] },
    { sequence: 22, time: 1795594448, intentId: "r22", requestId: "treasury-inventory-ai-v1", action: "issueTreasuryInventory", name: "ai", deedId: "deed-ai", actor: treasury, recipient: treasury, amount: null, asset: null },
    { sequence: 332, time: 1795792140, intentId: "r332", requestId: "treasury-settle-011372ae8c045645dd62a0c64dd11632", action: "transfer", name: "ai", deedId: "deed-ai", actor: treasury, recipient: bob, amount: null, asset: null },
  ];
  const escrowMarket = [
    {
      id: "011372ae8c045645dd62a0c64dd1163200000000000000000000000000000000",
      name: "ai",
      kind: "auction",
      status: "COMPLETE",
      seller: treasury,
      price: "1000.000000",
      high: { amount: "1464.100004", payer: bob },
      history: [
        { at: 1795594448809, event: "Auction queued; timer starts on first bid" },
        { at: 1795771223260, event: "Auction started (first bid)", amount: "1000.000000", payer: alice },
        { at: 1795771237435, event: "Bid placed", amount: "1464.100004", payer: bob },
        { at: 1795792140731, event: "Payment and title complete" },
      ],
    },
  ];

  // maxi: includes BOTH profile update (#328) and registration (#327) with exact price, zero "receipt #" text
  const maxiView = resolveDomainView(state, "maxi", new Set(), null, { history: backendHistory, escrowMarket });
  assert.equal(maxiView.history.length, 2);
  assert.equal(maxiView.history[0].sequence, 328);
  assert.equal(maxiView.history[0].title, "Profile updated");
  assert.match(maxiView.history[0].detail, /avatar, bio, POA/);
  assert.equal(maxiView.history[1].sequence, 327);
  assert.equal(maxiView.history[1].title, "Registered");
  assert.equal(maxiView.history[1].amountText, "100 POA");
  assert.ok(maxiView.history.every((r) => !/\breceipt\b/i.test(r.title) && !/\breceipt\b/i.test(r.text)));

  // ai: merges escrow bids + auction queued + registry mint + deduplicated enriched settlement
  const aiRows = historyForTarget(state, { name: "ai", history: backendHistory, escrowMarket });
  assert.equal(aiRows.length, 5, "deduplicates Payment and title complete against #332 transfer");
  assert.equal(aiRows[0].sequence, 332);
  assert.equal(aiRows[0].title, "Auction won & settled");
  assert.equal(aiRows[0].amountText, "1,464.100004 POA");
  assert.equal(aiRows[0].actor, treasury);
  assert.equal(aiRows[0].recipient, bob);
  assert.ok(aiRows.some((r) => r.title === "Bid placed" && r.amountText === "1,464.100004 POA"));
  assert.ok(aiRows.some((r) => r.title === "Auction started (first bid)" && r.amountText === "1,000 POA"));
  assert.ok(aiRows.some((r) => r.title === "Auction queued"));
  assert.ok(aiRows.some((r) => r.title === "Treasury inventory minted" && r.sequence === 22));

  // Legacy fallback (without backend history array): never emits "receipt #327"
  const fallbackRows = historyForTarget(state, { name: "maxi" });
  assert.equal(fallbackRows.length, 1);
  assert.equal(fallbackRows[0].title, "Registered");
  assert.ok(!/\breceipt\b/i.test(fallbackRows[0].text));

  // Exercise all remaining registry action types, escrow lifecycle events, and fallback receipt variants
  const allActions = [
    { sequence: 1, time: 1795700001, intentId: "a1", requestId: "r1", action: "issueReserved", name: "demo", deedId: "d1", actor: treasury, recipient: treasury },
    { sequence: 2, time: 1795700002, intentId: "a2", requestId: "r2", action: "issueSubname", name: "sub.demo", parent: "demo", deedId: "d2", actor: bob, recipient: bob, amount: "50000000", asset: "POA", isPoaMicros: true },
    { sequence: 3, time: 1795700003, intentId: "a3", requestId: "r3", action: "escrowSettle", name: "demo", deedId: "d1", actor: alice, recipient: bob, amount: "200000000", asset: "POA", isPoaMicros: true, auctionId: "auc-demo" },
    { sequence: 4, time: 1795700004, intentId: "a4", requestId: "r4", action: "transfer", name: "demo", deedId: "d1", actor: bob, recipient: alice },
    { sequence: 5, time: 1795700005, intentId: "a5", requestId: "r5", action: "setRecords", name: "demo", deedId: "d1", actor: alice, recordsVersion: 1, recordsCount: 2, recordTypes: ["service", "wallet"] },
    { sequence: 6, time: 1795700006, intentId: "a6", requestId: "r6", action: "setRecords", name: "demo", deedId: "d1", actor: alice, recordsVersion: 2, recordsCount: 0 },
    { sequence: 7, time: 1795700007, intentId: "a7", requestId: "r7", action: "setPrimaryName", name: "demo", deedId: "d1", actor: alice, clearedPrimary: false, replacedPrimary: "maxi" },
    { sequence: 8, time: 1795700008, intentId: "a8", requestId: "r8", action: "setPrimaryName", name: "demo", deedId: "d1", actor: alice, clearedPrimary: true },
    { sequence: 9, time: 1795700009, intentId: "a9", requestId: "r9", action: "announceAuction", name: "demo", actor: alice, amount: "100", asset: "POA", auctionId: "reg-auc" },
    { sequence: 10, time: 1795700010, intentId: "a10", requestId: "r10", action: "bid", name: "demo", actor: bob, recipient: alice, amount: "120", asset: "POA", auctionId: "reg-auc" },
    { sequence: 11, time: 1795700011, intentId: "a11", requestId: "r11", action: "finalize", name: "demo", actor: alice, recipient: bob, amount: "120", asset: "POA", auctionId: "reg-auc" },
    { sequence: 12, time: 1795700012, intentId: "a12", requestId: "r12", action: "closeNoBid", name: "demo", actor: alice, auctionId: "reg-auc2" },
    { sequence: 13, time: 1795700013, intentId: "a13", requestId: "r13", action: "cancelAuction", name: "demo", actor: alice, auctionId: "reg-auc3" },
    { sequence: 14, time: 1795700014, intentId: "a14", requestId: "r14", action: "withdrawRefund", name: "demo", actor: bob, amount: "10", asset: "POA", auctionId: "reg-auc" },
    { sequence: 15, time: 1795700015, intentId: "a15", requestId: "r15", action: "createChildOffer", name: "demo", actor: alice, amount: "50", asset: "POA", offerId: "off1" },
    { sequence: 16, time: 1795700016, intentId: "a16", requestId: "r16", action: "fillChildOffer", name: "kid.demo", parent: "demo", actor: alice, recipient: bob, amount: "50", asset: "POA", offerId: "off1" },
    { sequence: 17, time: 1795700017, intentId: "a17", requestId: "r17", action: "sellFixed", name: "demo", actor: alice, amount: "99", asset: "POA", offerId: "off2" },
    { sequence: 18, time: 1795700018, intentId: "a18", requestId: "r18", action: "buyFixed", name: "demo", actor: alice, recipient: bob, amount: "99", asset: "POA", offerId: "off2" },
    { sequence: 19, time: 1795700019, intentId: "a19", requestId: "r19", action: "cancelOffer", name: "demo", actor: alice, offerId: "off2" },
    { sequence: 20, time: 1795700020, intentId: "a20", requestId: "r20", action: "revokeChild", name: "demo", actor: alice },
  ];
  const allEscrow = [
    {
      id: "fixed-demo", name: "demo", kind: "fixed", status: "COMPLETE", seller: alice, price: "200.000000", high: { amount: "200.000000", payer: bob },
      history: [
        { at: 1795700100000, event: "Listed for POA" },
        { at: 1795700101000, event: "Purchase paid; automatic settlement queued", amount: "200.000000", payer: bob },
        { at: 1795700102000, event: "Purchase reserved; seller handover needed", amount: "200.000000", payer: bob },
        { at: 1795700103000, event: "Auction won; automatic settlement queued" },
        { at: 1795700104000, event: "Seller handover signed; settling" },
        { at: 1795700105000, event: "Payment and title complete" },
      ],
    },
    {
      id: "cancel-demo", name: "demo", kind: "fixed", status: "CANCELLED", seller: alice, price: "150.000000",
      history: [
        { at: 1795700200000, event: "Cancelled; original payer refund due" },
        { at: 1795700201000, event: "Expired; original payer refund due" },
        { at: 1795700202000, event: "Custom escrow note" },
      ],
    },
  ];
  const demoRows = historyForTarget(state, { name: "demo", history: allActions, escrowMarket: allEscrow });
  assert.ok(demoRows.length >= 28);
  const subRows = historyForTarget(state, { name: "sub.demo", history: allActions });
  assert.equal(subRows[0].title, "Subdomain registered");
  const fallbackState = {
    time: 1795860000,
    deeds: { d1: { id: "d1", name: "demo", owner: bob }, dSub: { id: "dSub", name: "a.demo", owner: bob, parentId: "d1" } },
    auctions: {}, bids: {},
    receipts: {
      f1: { intentId: "f1", requestId: "treasury-inventory-demo", signer: treasury, sequence: 1, time: 100, status: "succeeded", result: { deedId: "d1", owner: treasury } },
      f2: { intentId: "f2", requestId: "protocol-domain-demo", signer: treasury, sequence: 2, time: 101, status: "succeeded", result: { deedId: "d1", owner: treasury } },
      f3: { intentId: "f3", requestId: "treasury-settle-demo", signer: treasury, sequence: 3, time: 102, status: "succeeded", result: { deedId: "d1", owner: bob } },
      f4: { intentId: "f4", requestId: "prim-demo", signer: bob, sequence: 4, time: 103, status: "succeeded", result: { primaryName: "demo", signer: bob } },
      f5: { intentId: "f5", requestId: "sub-demo", signer: bob, sequence: 5, time: 104, status: "succeeded", result: { deedId: "dSub", name: "a.demo", owner: bob } },
    },
  };
  assert.equal(historyForTarget(fallbackState, { name: "demo" }).length, 4);
  assert.equal(historyForTarget(fallbackState, { name: "a.demo" })[0].title, "Subdomain registered");
});

test("domain names and tiles enforce single-line rendering and cart items avoid double right padding", () => {
  const css = readFileSync(new URL("../reference-web/style.css", import.meta.url), "utf8");
  assert.match(css, /\.domain-name,\.domain-tile,\.domain-tile-inline,#escrowMarket article\.card>h3,#escrowDomain article\.card>h3\{white-space:nowrap;overflow-wrap:normal;word-break:normal\}/);
  assert.match(css, /\.domain-heading\{display:flex;align-items:center;gap:\.5rem;flex-wrap:nowrap;min-width:0\}/);
  assert.match(css, /\.domain-heading>\.domain-name\{display:inline-block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(css, /\.cart-item\{position:relative\}\.cart-item>:is\(h3,h4\),\.cart-item\.help-box\.has-close>:is\(h3,h4\)\{margin:0;min-height:2\.35rem;padding-right:5\.8rem\}/);
  assert.doesNotMatch(css, /\.cart-item\{[^}]*padding-right:/);
  assert.match(css, /\.floating-cart-btn\.cart-glow\{animation:cart-glow 1s ease-out 3\}@keyframes cart-glow\{/);
  assert.match(readFileSync(new URL("../reference-web/index.html", import.meta.url), "utf8"), /id="floatingCartBtn"[\s\S]*?\bhidden\b/);
  assert.ok(Buffer.byteLength(css) < 72000, `style.css (${Buffer.byteLength(css)}B) must stay under 72000B budget`);
});

test("filterAndSortListings handles domain/subdomain categories, price ranges, search, hideOwn, and all sort orders", async () => {
  const { filterAndSortListings, buildCartItem, buildPoaCheckoutHandoff, renderPoaCheckoutHandoff } = await import("../reference-web/shared.js");
  const domains = [
    { kind: "domain", name: "zebra", priceMicros: 300000000n, seller: "poa1SellerA", sellerLabel: "alice", createdAt: 100, isOwn: false, isEmoji: false, isSingleEmoji: false, tokenCount: 5 },
    { kind: "domain", name: "ai", priceMicros: 1200000000n, seller: "poa1SellerB", sellerLabel: "bob", createdAt: 300, isOwn: true, isEmoji: false, isSingleEmoji: false, tokenCount: 2 },
    { kind: "domain", name: "💎", priceMicros: 5000000000n, seller: "poa1SellerC", sellerLabel: "carol", createdAt: 200, isOwn: false, isEmoji: true, isSingleEmoji: true, tokenCount: 1 },
    { kind: "domain", name: "moon🚀", priceMicros: 450000000n, seller: "poa1SellerA", sellerLabel: "alice", createdAt: 250, isOwn: false, isEmoji: true, isSingleEmoji: false, tokenCount: 5 },
  ];
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", sort: "price-asc" }).map(x => x.name), ["zebra", "moon🚀", "ai", "💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", sort: "price-desc" }).map(x => x.name), ["💎", "ai", "moon🚀", "zebra"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", sort: "newest" }).map(x => x.name), ["ai", "moon🚀", "💎", "zebra"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", sort: "name-asc" }).map(x => x.name), ["💎", "ai", "moon🚀", "zebra"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", sort: "name-desc" }).map(x => x.name), ["zebra", "moon🚀", "ai", "💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", sort: "length-asc" }).map(x => x.name), ["💎", "ai", "zebra", "moon🚀"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", category: "text" }).map(x => x.name), ["zebra", "ai"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", category: "emoji" }).map(x => x.name), ["moon🚀", "💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", category: "premium" }).map(x => x.name), ["💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", category: "short" }).map(x => x.name), ["ai", "💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", priceRange: "under-500" }).map(x => x.name), ["zebra", "moon🚀"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", priceRange: "500-2000" }).map(x => x.name), ["ai"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", priceRange: "2000-plus" }).map(x => x.name), ["💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", hideOwn: true }).map(x => x.name), ["zebra", "moon🚀", "💎"]);
  assert.deepEqual(filterAndSortListings(domains, { tab: "domains", query: "alice" }).map(x => x.name), ["zebra", "moon🚀"]);

  const subs = [
    { kind: "sub-resale", name: "trade.ai", parent: "ai", priceMicros: 250000000n, seller: "poa1SellerA", sellerLabel: "", createdAt: 200, isOwn: false, isEmoji: false, isSingleEmoji: false, tokenCount: 5 },
    { kind: "sub-offer", name: "*.ai", parent: "ai", priceMicros: 150000000n, seller: "poa1SellerB", sellerLabel: "", createdAt: 100, isOwn: true, isEmoji: false, isSingleEmoji: false, tokenCount: 2 },
  ];
  assert.deepEqual(filterAndSortListings(subs, { tab: "subdomains", category: "resale" }).map(x => x.name), ["trade.ai"]);
  assert.deepEqual(filterAndSortListings(subs, { tab: "subdomains", category: "mint" }).map(x => x.name), ["*.ai"]);
  assert.deepEqual(filterAndSortListings(subs, { tab: "subdomains", hideOwn: true }).map(x => x.name), ["trade.ai"]);

  // poaSubBuy cart item + checkout handoff + self-buy guard
  const seller = "poa1" + "1".repeat(31) + "a";
  const buyer = "poa1" + "1".repeat(31) + "b";
  const subListingId = "f".repeat(64);
  const cap = {
    chainId: "poa-mainnet-1", revision: "1", genesisHash: "0".repeat(64), registryId: "1".repeat(64),
    policyHash: "2".repeat(64), normalizationHash: "3".repeat(64),
    poaOnly: { status: "on", newNames: { standard: "100.000000", premium: "1000.000000" } },
    emojiManifest: { sequences: {} },
  };
  const state = {
    sequence: 5, time: 1795900000,
    names: { ai: { name: "ai", activeId: "d1" } },
    deeds: { d1: { id: "d1", name: "ai", owner: seller, ownerVersion: 1, retired: false, parentId: null, rights: { kind: "permanent" } } },
    auctions: {}, bids: {}, offers: {},
  };
  const subOffers = [{ id: subListingId, parent: "ai", seller, price: "120.000000", status: "OPEN", createdAt: 1000, sold: [] }];
  assert.throws(() => buildCartItem({ name: "shop.ai", action: "poaSubBuy", listingId: subListingId }, cap, state, [], seller, 1000, subOffers), /can't buy your own/i);
  const subItem = buildCartItem({ name: "shop.ai", action: "poaSubBuy", listingId: subListingId }, cap, state, [], buyer, 1000, subOffers);
  assert.equal(subItem.action, "poaSubBuy");
  assert.equal(subItem.amount, "120.000000");
  const handoff = buildPoaCheckoutHandoff([subItem], cap, "https://poadomains.link", { state, stateHash: "4".repeat(64) }, 1000);
  assert.equal(handoff.totalPrice, "120.000000");
  assert.equal(handoff.escrow.subnames, "https://poadomains.link/v1/escrow/subnames");
  assert.equal(handoff.items[0].kind, "subnameBuy");
  const prompt = renderPoaCheckoutHandoff(handoff);
  assert.match(prompt, /\[SUBDOMAIN BUY\] shop\.ai: 120\.000000 POA/);
  assert.match(prompt, /issueSubname/);
  assert.match(prompt, /buy-sub/);
});

test("filterAndSortRegisteredNames, filterAndSortActivity, and buildActivityPollUrl handle Explore Names & Activity sorting and polling", () => {
  const names = [
    { name: "ai", isSubdomain: false, parent: "", label: "ai", isEmoji: false, tokenCount: 2, hasProfile: true, subCount: 2, owner: "poa1A", ownerLabel: "alice", ownerSort: "alice", createdSeq: 10 },
    { name: "bot.ai", isSubdomain: true, parent: "ai", label: "bot", isEmoji: false, tokenCount: 6, hasProfile: false, subCount: 0, owner: "poa1B", ownerLabel: "bob", ownerSort: "bob", createdSeq: 40 },
    { name: "app.ai", isSubdomain: true, parent: "ai", label: "app", isEmoji: false, tokenCount: 6, hasProfile: true, subCount: 0, owner: "poa1A", ownerLabel: "alice", ownerSort: "alice", createdSeq: 30 },
    { name: "🚀", isSubdomain: false, parent: "", label: "🚀", isEmoji: true, tokenCount: 1, hasProfile: false, subCount: 0, owner: "poa1C", ownerLabel: "carol", ownerSort: "carol", createdSeq: 50 },
    { name: "zebra", isSubdomain: false, parent: "", label: "zebra", isEmoji: false, tokenCount: 5, hasProfile: false, subCount: 0, owner: "poa1A", ownerLabel: "alice", ownerSort: "alice", createdSeq: 20 },
  ];
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "newest" }).map((x) => x.name), ["🚀", "bot.ai", "app.ai", "zebra", "ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "oldest" }).map((x) => x.name), ["ai", "zebra", "app.ai", "bot.ai", "🚀"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "name-asc" }).map((x) => x.name), ["🚀", "ai", "app.ai", "bot.ai", "zebra"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "name-desc" }).map((x) => x.name), ["zebra", "bot.ai", "app.ai", "ai", "🚀"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "length-asc" }).map((x) => x.name), ["🚀", "ai", "zebra", "app.ai", "bot.ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "subdomains-desc" }).map((x) => x.name), ["ai", "🚀", "zebra", "app.ai", "bot.ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "parent-asc" }).map((x) => x.name), ["🚀", "ai", "app.ai", "bot.ai", "zebra"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { sort: "owner-asc" }).map((x) => x.name), ["ai", "app.ai", "zebra", "bot.ai", "🚀"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { type: "domains" }).map((x) => x.name), ["🚀", "zebra", "ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { type: "subdomains" }).map((x) => x.name), ["bot.ai", "app.ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { type: "emoji" }).map((x) => x.name), ["🚀"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { type: "profiles" }).map((x) => x.name), ["app.ai", "ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { query: ".ai" }).map((x) => x.name), ["bot.ai", "app.ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(names, { query: "bob" }).map((x) => x.name), ["bot.ai"]);
  assert.deepEqual(filterAndSortRegisteredNames(null), []);
  const sparseNames = [
    null,
    { name: "b", isSubdomain: false },
    { name: "a", isSubdomain: false },
    { isSubdomain: true, owner: "poa1Z" },
  ];
  assert.equal(filterAndSortRegisteredNames(sparseNames, { sort: "oldest" }).length, 3);
  assert.equal(filterAndSortRegisteredNames(sparseNames, { sort: "length-asc" }).length, 3);
  assert.equal(filterAndSortRegisteredNames(sparseNames, { sort: "subdomains-desc" }).length, 3);
  assert.equal(filterAndSortRegisteredNames(sparseNames, { sort: "parent-asc" }).length, 3);
  assert.equal(filterAndSortRegisteredNames(sparseNames, { sort: "owner-asc" }).length, 3);
  assert.equal(filterAndSortRegisteredNames(sparseNames, { sort: "newest", query: "missing" }).length, 0);

  const acts = [
    { id: "1", category: "domain", name: "zebra", verb: "Registered", amount: "", actor: "poa1A", atMs: 1000, sequence: 1 },
    { id: "2", category: "market", name: "alpha", verb: "Sold", amount: "500 POA", actor: "poa1B", recipient: "poa1R", atMs: 3000, sequence: 0 },
    { id: "3", category: "market", name: "beta", verb: "Listed", amount: "150 POA", actor: "poa1A", atMs: 2000, sequence: 0 },
    { id: "4", category: "other", name: "", verb: "Rejected", amount: "", actor: "poa1C", atMs: 4000, sequence: 4 },
    { id: "5", name: "gamma", verb: "Transfer", amount: "150 POA", actor: "poa1A", recipient: "poa1R", atMs: 2000, sequence: 0 },
  ];
  assert.deepEqual(filterAndSortActivity(acts, { sort: "newest" }).map((x) => x.id), ["4", "2", "5", "3", "1"]);
  assert.deepEqual(filterAndSortActivity(acts, { sort: "oldest" }).map((x) => x.id), ["1", "3", "5", "2", "4"]);
  assert.deepEqual(filterAndSortActivity(acts, { sort: "amount-desc" }).map((x) => x.id), ["2", "5", "3", "4", "1"]);
  assert.deepEqual(filterAndSortActivity(acts, { sort: "amount-asc" }).map((x) => x.id), ["5", "3", "2", "4", "1"]);
  assert.deepEqual(filterAndSortActivity(acts, { sort: "name-asc" }).map((x) => x.id), ["2", "3", "5", "1", "4"]);
  assert.deepEqual(filterAndSortActivity(acts, { category: "market", query: "sold" }).map((x) => x.id), ["2"]);
  assert.deepEqual(
    filterAndSortActivity(acts, { query: "receiver", resolveLabel: (p) => (p === "poa1R" ? "receiver" : "sender") }).map((x) => x.id),
    ["2", "5"],
  );
  assert.deepEqual(filterAndSortActivity(null), []);
  assert.equal(filterAndSortActivity([null, {}, { id: "x", amount: "999999999999999999999999999999 POA" }], { sort: "amount-desc" }).length, 2);

  assert.equal(buildActivityPollUrl(""), "https://poadomains.link/v1/activity");
  assert.equal(buildActivityPollUrl("https://poadomains.link"), "https://poadomains.link/v1/activity");
  assert.equal(
    buildActivityPollUrl("https://poadomains.link/", { category: "market", sort: "amount-desc", query: "ai" }),
    "https://poadomains.link/v1/activity?category=market&sort=amount-desc&q=ai",
  );
});

test("partitionPurchasedCartItems, cart notice persistence/formatting, and top/bottom cart Clear+Close controls", () => {
  const buyer = "poa1Buyer9mN3pQ7rS2tU5vW8xY4zA6bC1dE3fG5hJ7kL9mN";
  const other = "poa1Peer2aB4cD6eF8gH1jK3mN5pQ7rS9tU2vW4xY6zA8bC";
  const seller = "poa1Sellr3bC5dE7fG9hJ2kL4mN6pQ8rS1tU3vW5xY7zA9c";
  const cap = { poaOnly: true };
  const state = {
    names: {
      minted: { activeId: "d1" },
      "sub.minted": { activeId: "d2" },
      bought: { activeId: "d3" },
      cancelled: { activeId: "d4" },
      wonauc: { activeId: "d5" },
      openauc: { activeId: "d6" },
      fixedold: { activeId: "d7" },
      openfixed: { activeId: "d8" },
      finalauc: { activeId: "d9" },
    },
    deeds: {
      d1: { id: "d1", name: "minted", owner: buyer, retired: false },
      d2: { id: "d2", name: "sub.minted", owner: other, retired: false },
      d3: { id: "d3", name: "bought", owner: buyer, retired: false },
      d4: { id: "d4", name: "cancelled", owner: seller, retired: false },
      d5: { id: "d5", name: "wonauc", owner: seller, retired: false },
      d6: { id: "d6", name: "openauc", owner: seller, retired: false },
      d7: { id: "d7", name: "fixedold", owner: buyer, retired: false },
      d8: { id: "d8", name: "openfixed", owner: seller, retired: false },
      d9: { id: "d9", name: "finalauc", owner: buyer, retired: false },
    },
    offers: {
      o1: { id: "o1", uses: 1, maxUses: 1, cancelled: false },
      o2: { id: "o2", uses: 0, maxUses: 1, cancelled: false },
    },
    auctions: {
      a1: { id: "a1", status: "finalized", high: { payer: buyer, beneficiary: buyer } },
    },
  };
  const market = [
    { id: "m-bought", status: "COMPLETE", kind: "fixed", seller, high: { payer: buyer } },
    { id: "m-cancelled", status: "CANCELLED", kind: "fixed", seller, high: null },
    { id: "m-won", status: "SETTLING", kind: "auction", seller, high: { payer: buyer } },
    { id: "m-open", status: "OPEN", kind: "auction", seller, high: { payer: other } },
  ];
  const cart = [
    { name: "minted", action: "poaCheckout", params: {} },
    { name: "stillfree", action: "poaCheckout", params: {} },
    { name: "sub.minted", action: "poaSubBuy", params: {} },
    { name: "bought", action: "poaBuy", params: { auctionId: "m-bought", seller } },
    { name: "cancelled", action: "poaBuy", params: { auctionId: "m-cancelled", seller } },
    { name: "wonauc", action: "poaBid", params: { auctionId: "m-won", seller } },
    { name: "openauc", action: "poaBid", params: { auctionId: "m-open", seller } },
    { name: "fixedold", action: "buyFixed", params: { offerId: "o1" } },
    { name: "openfixed", action: "buyFixed", params: { offerId: "o2" } },
    { name: "finalauc", action: "bid", params: { auctionId: "a1" } },
  ];
  const { remaining, purchased } = partitionPurchasedCartItems(cart, cap, state, market, buyer);
  assert.deepEqual(purchased.map((p) => p.name), ["minted", "sub.minted", "bought", "wonauc", "fixedold", "finalauc"]);
  assert.deepEqual(remaining.map((r) => r.name), ["stillfree", "cancelled", "openauc", "openfixed"]);
  assert.equal(purchased.find((p) => p.name === "minted").byOther, false);
  assert.equal(purchased.find((p) => p.name === "sub.minted").byOther, true);
  assert.equal(purchased.find((p) => p.name === "wonauc").reason, "auction-won");

  // Guard: null/empty inputs return cleanly without throwing
  assert.deepEqual(partitionPurchasedCartItems([], cap, state, market, buyer), { remaining: [], purchased: [] });
  assert.deepEqual(partitionPurchasedCartItems(cart, null, state, market, buyer), { remaining: cart, purchased: [] });

  // Formatting covers all notice kinds cleanly
  assert.match(
    formatCartNoticeText({ kind: "purchased", names: ["agent", "lunar"], allCleared: true, allRegistered: true, byOtherOnly: false }),
    /All names in your cart are now registered and auto-cleared \(agent, lunar\)/,
  );
  assert.match(
    formatCartNoticeText({ kind: "purchased", names: ["vault"], allCleared: true, allRegistered: false, byOtherOnly: false }),
    /Purchased and auto-cleared from your cart \(vault\)/,
  );
  assert.match(
    formatCartNoticeText({ kind: "purchased", names: ["agent"], allCleared: false, allRegistered: true, byOtherOnly: false }),
    /Remaining items are ready in your cart/,
  );
  assert.match(
    formatCartNoticeText({ kind: "purchased", names: ["a", "b", "c", "d"], allCleared: true, allRegistered: true, byOtherOnly: true }),
    /a, b, c \+ 1 more.*purchased by another account/,
  );
  assert.match(
    formatCartNoticeText({ kind: "cleared", names: ["alpha", "beta"], count: 2 }),
    /Cart cleared — removed 2 items \(alpha, beta\)/,
  );
  assert.equal(formatCartNoticeText({ kind: "removed", names: ["alpha"] }), "✖️ Removed alpha from cart.");
  assert.equal(formatCartNoticeText(null), "");

  // Session persistence round-trips purchased notices and ignores manual clears / expired notices
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  saveCartNotice(storage, { kind: "purchased", names: ["agent"], allCleared: true, allRegistered: true, byOtherOnly: false, owner: buyer, seen: false, at: Date.now() });
  assert.ok(mem.has(CART_NOTICE_STORAGE_KEY));
  const restored = loadCartNotice(storage);
  assert.equal(restored.kind, "purchased");
  assert.deepEqual(restored.names, ["agent"]);
  assert.equal(restored.owner, buyer);
  saveCartNotice(storage, { kind: "cleared", names: ["agent"], count: 1, at: Date.now() });
  assert.equal(loadCartNotice(storage), null);
  storage.setItem(CART_NOTICE_STORAGE_KEY, JSON.stringify({ kind: "purchased", names: ["old"], at: Date.now() - 3600_000 }));
  assert.equal(loadCartNotice(storage), null);

  // HTML structure has top & bottom Clear + Close buttons and floating cart notification banner
  const html = readFileSync(new URL("../reference-web/index.html", import.meta.url), "utf8");
  assert.match(html, /id="floatingCartClearTop"/);
  assert.match(html, /id="floatingCartCloseBottom"/);
  assert.match(html, /id="floatingCartNotice"/);
  assert.match(html, /id="clearCartBottom"/);
});

test("describeDomainInfo classifies emoji, number, word, hybrid, and subdomain names with Standard/Premium tier", () => {
  const baseCap = capabilities(profileEngine("mainnet"));
  const poaCap = {
    ...baseCap,
    poaOnly: { status: "on", newNames: { standard: "100.000000", premium: "1000.000000" } },
  };
  const singleEmoji = describeDomainInfo("🚀", poaCap);
  assert.equal(singleEmoji.category, "emoji");
  assert.equal(singleEmoji.tier, "premium");
  assert.match(singleEmoji.typeLabel, /Emoji \(single emoji\)/);
  assert.match(singleEmoji.tierLabel, /Premium \(1000 POA\)/);

  // Keycap emoji contains ASCII '9' codepoint but must classify as single emoji, NOT number/hybrid
  const keycap = describeDomainInfo("9️⃣", poaCap);
  assert.equal(keycap.category, "emoji");
  assert.equal(keycap.tier, "premium");
  assert.equal(keycap.digits, 0);
  assert.equal(keycap.emojis, 1);

  const multiEmoji = describeDomainInfo("🚀🔥", poaCap);
  assert.equal(multiEmoji.category, "multi-emoji");
  assert.equal(multiEmoji.tier, "standard");
  assert.match(multiEmoji.typeLabel, /Multi-emoji \(2 emojis\)/);
  assert.match(multiEmoji.tierLabel, /Standard \(100 POA\)/);

  const num = describeDomainInfo("214", poaCap);
  assert.equal(num.category, "number");
  assert.equal(num.tier, "standard");
  assert.match(num.typeLabel, /Number \(3 digits\)/);
  assert.match(num.tierLabel, /Standard \(100 POA\)/);

  const word = describeDomainInfo("stacks", poaCap);
  assert.equal(word.category, "word");
  assert.equal(word.tier, "standard");
  assert.match(word.typeLabel, /Word \(6 letters\)/);

  const alphaNum = describeDomainInfo("0x", poaCap);
  assert.equal(alphaNum.category, "alphanumeric");
  assert.equal(alphaNum.tier, "standard");
  assert.match(alphaNum.typeLabel, /Hybrid \(word \+ number\)/);

  const hybridWordEmoji = describeDomainInfo("🚀moon", poaCap);
  assert.equal(hybridWordEmoji.category, "hybrid-word-emoji");
  assert.equal(hybridWordEmoji.tier, "standard");
  assert.match(hybridWordEmoji.typeLabel, /Hybrid \(word \+ emoji\)/);

  const hybridNumEmoji = describeDomainInfo("🚀99", poaCap);
  assert.equal(hybridNumEmoji.category, "hybrid-number-emoji");
  assert.equal(hybridNumEmoji.tier, "standard");
  assert.match(hybridNumEmoji.typeLabel, /Hybrid \(number \+ emoji\)/);

  const hybridAll = describeDomainInfo("web3🚀", poaCap);
  assert.equal(hybridAll.category, "hybrid-all");
  assert.equal(hybridAll.tier, "standard");
  assert.match(hybridAll.typeLabel, /Hybrid \(word \+ number \+ emoji\)/);

  const sub = describeDomainInfo("chat.ai", poaCap);
  assert.equal(sub.isRoot, false);
  assert.equal(sub.parent, "ai");
  assert.equal(sub.tier, "subdomain");
  assert.match(sub.typeLabel, /Subdomain · .*Word \(4 letters\)/);
  assert.match(sub.tierLabel, /Subdomain \(parent-priced\)/);

  assert.equal(describeDomainInfo("not!valid", poaCap), null);

  // Offline/demo fallback (no poaOnly price suffix)
  const demoEmoji = describeDomainInfo("🚀", baseCap);
  assert.equal(demoEmoji.tier, "premium");
  assert.equal(demoEmoji.tierLabel, "💎 Premium");
});

test("parseSubdomainLabelInput accepts leading-period .word queries and topAvailableSubdomainOptions returns available options with costs", () => {
  const e = profileEngine("poa-mainnet-1");
  const cap = capabilities(e);
  const manifest = cap.emojiManifest;

  assert.equal(parseSubdomainLabelInput("", "ai", manifest).kind, "empty");
  assert.equal(parseSubdomainLabelInput(".", "ai", manifest).kind, "browse");
  assert.equal(parseSubdomainLabelInput("...", "ai", manifest).kind, "browse");
  const dotWord = parseSubdomainLabelInput(".PRO", "ai", manifest);
  assert.equal(dotWord.kind, "ok");
  assert.equal(dotWord.canonical, "pro.ai");
  assert.equal(dotWord.label, "pro");
  const dotEmoji = parseSubdomainLabelInput(".🚀", "ai", manifest);
  assert.equal(dotEmoji.kind, "ok");
  assert.equal(dotEmoji.canonical, "🚀.ai");
  assert.equal(parseSubdomainLabelInput("poa:.hub", "ai", manifest).canonical, "hub.ai");
  assert.equal(parseSubdomainLabelInput("pay", "ai", manifest).canonical, "pay.ai");
  assert.equal(parseSubdomainLabelInput("pay.ai", "ai", manifest).canonical, "pay.ai");
  assert.equal(parseSubdomainLabelInput(".a.b", "ai", manifest).kind, "error");
  assert.equal(parseSubdomainLabelInput("pay.other", "ai", manifest).kind, "error");
  assert.equal(parseSubdomainLabelInput(".bad!", "ai", manifest).kind, "error");

  assert.ok(TOP_SUBDOMAIN_LABELS.includes("app") && TOP_SUBDOMAIN_LABELS.includes("pro"));
  const state = {
    names: {
      "app.ai": { activeId: "d1" },
      "pro.ai": { activeId: "d2" },
    },
    deeds: {
      d1: { id: "d1", name: "app.ai", retired: false },
      d2: { id: "d2", name: "pro.ai", retired: false },
    },
  };
  const poaOffer = { kind: "poa", price: "200.000000", priceText: "200 POA", listing: { id: "a".repeat(64) } };
  const opts = topAvailableSubdomainOptions("ai", { state, cap, offer: poaOffer, limit: 4 });
  assert.equal(opts.length, 4);
  assert.ok(!opts.some((x) => x.name === "app.ai" || x.name === "pro.ai" || x.name === "ai.ai"));
  assert.equal(opts[0].name, "pay.ai");
  assert.equal(opts[0].priceText, "200 POA");
  assert.equal(opts[0].listingId, "a".repeat(64));

  // Respects restricted registry child-offer label allowlist
  const regOffer = { kind: "registry", price: "150", priceText: "150 units", labels: ["app", "vip", "lab"], offer: { id: "o1" } };
  const regOpts = topAvailableSubdomainOptions("ai", { state, cap, offer: regOffer, limit: 4 });
  assert.deepEqual(regOpts.map((x) => x.name), ["vip.ai", "lab.ai"]);
  assert.equal(regOpts[0].offerId, "o1");
});

test("readViewQuery and viewPath round-trip every shareable core tab and subtab URL", async () => {
  const { readViewQuery, viewPath } = await import("../reference-web/shared.js");
  assert.deepEqual(readViewQuery("?tab=listings&listings=subdomains"), { query: "", tab: "market", marketTab: "subdomains" });
  assert.deepEqual(readViewQuery("?listings=subdomains"), { query: "", tab: "market", marketTab: "subdomains" });
  assert.deepEqual(readViewQuery("?tab=listings&listings=coupons"), { query: "", tab: "market", marketTab: "coupons" });
  assert.deepEqual(readViewQuery("?tab=explore&explore=leaderboard"), { query: "", tab: "leaderboard" });
  assert.deepEqual(readViewQuery("?tab=explore&explore=activity"), { query: "", tab: "explore", exploreTab: "actions" });
  assert.deepEqual(readViewQuery("?tab=manage&manage=subdomains"), { query: "", tab: "escrow", manageTab: "subdomains" });
  assert.deepEqual(readViewQuery("?tab=manage&manage=listed&listed=auction"), { query: "", tab: "escrow", manageTab: "listed", manageListedSubtab: "auction" });

  assert.equal(viewPath("/", "", "market", { marketTab: "subdomains" }), "/?tab=listings&listings=subdomains");
  assert.equal(viewPath("/", "", "market", { marketTab: "domains" }), "/?tab=listings");
  assert.equal(viewPath("/", "", "market", { marketTab: "coupons" }), "/?tab=listings&listings=coupons");
  assert.equal(viewPath("/", "", "explore", { exploreTab: "names" }), "/?tab=explore");
  assert.equal(viewPath("/", "", "escrow", { manageTab: "all" }), "/?tab=manage");
  assert.equal(viewPath("/", "", "escrow", { manageTab: "subdomains" }), "/?tab=manage&manage=subdomains");
  assert.equal(viewPath("/", "", "escrow", { manageTab: "listed", manageListedSubtab: "sale" }), "/?tab=manage&manage=listed");
  assert.equal(viewPath("/", "", "escrow", { manageTab: "listed", manageListedSubtab: "auction" }), "/?tab=manage&manage=listed&listed=auction");
  assert.equal(viewPath("/", "", "auctions", "past"), "/?tab=auctions&auctions=past");
  assert.equal(viewPath("/", "", "leaderboard", {}), "/?tab=leaderboard");
  assert.equal(viewPath("/", "", "leaderboard", { lbWindow: "daily", lbBoard: "sellers", lbCategory: "auction", leaderboardSort: "count" }), "/?tab=leaderboard&lbWindow=daily&lbBoard=sellers&lbCat=auction&lbSort=count");
  assert.equal(readViewQuery("?tab=explore&explore=leaderboard").tab, "leaderboard");
  assert.equal(readViewQuery("?tab=leaderboard&lbWindow=daily&lbBoard=combined&lbCat=emoji&lbSort=count").lbCategory, "emoji");
  assert.equal(readViewQuery("?tab=leaderboard&lbWindow=daily&lbBoard=combined&lbCat=emoji&lbSort=count").lbBoard, "combined");
});

test("buildCouponAirdropPrompt generates unsigned validate, claim, and redeem instructions", async () => {
  const { buildCouponAirdropPrompt } = await import("../reference-web/shared.js");
  const defPrompt = buildCouponAirdropPrompt();
  assert.match(defPrompt, /> 1M POA mined/);
  assert.match(defPrompt, /https:\/\/poadomains\.link\/v1\/coupons\/eligibility\?address=<MY_POA_ADDRESS>/);
  assert.match(defPrompt, /quote_domain/);
  assert.match(defPrompt, /resolve_domain/);
  assert.match(defPrompt, /read_capabilities/);
  assert.match(defPrompt, /get_nonce/);
  assert.match(defPrompt, /build_metadata_witness/);
  assert.match(defPrompt, /"action"|"redeemCoupon"/);
  assert.match(defPrompt, /simulate_intent/);
  assert.match(defPrompt, /submit_intent/);
  assert.match(defPrompt, /get_receipt/);
  assert.match(defPrompt, /Never paste or reveal my private key/);

  const customAddr = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  const customPrompt = buildCouponAirdropPrompt({ address: customAddr, endpointUrl: "https://example.test" });
  assert.match(customPrompt, new RegExp(`https://example\\.test/v1/coupons/eligibility\\?address=${customAddr}`));
  assert.match(customPrompt, new RegExp(`signer "${customAddr}"`));
  assert.doesNotMatch(customPrompt, /<MY_POA_ADDRESS>/);
});

test("Explore UI, standalone escrow view, and agent-readiness paginate /v1/escrow/market across cursor pages", async () => {
  const { readFileSync } = await import("node:fs");
  const pollJs = readFileSync(new URL("../reference-web/ui-poll.js", import.meta.url), "utf8");
  assert.match(pollJs, /\/v1\/escrow\/market\?/);
  assert.match(pollJs, /limit:"100"/);
  assert.match(pollJs, /hasMore/);
  assert.match(pollJs, /nextCursor/);
  assert.doesNotMatch(pollJs, /H\(\)\+"\/v1\/escrow\/market"/);

  const escrowJs = readFileSync(new URL("../reference-web/escrow.js", import.meta.url), "utf8");
  assert.match(escrowJs, /\/v1\/escrow\/market\?/);
  assert.match(escrowJs, /limit:\s*"100"/);
  assert.match(escrowJs, /hasMore/);
  assert.match(escrowJs, /nextCursor/);
  assert.doesNotMatch(escrowJs, /request\(["']\/v1\/escrow\/market["']\)/);

  const agentTs = readFileSync(new URL("../cloudflare/agent-readiness-http.ts", import.meta.url), "utf8");
  assert.match(agentTs, /\/v1\/escrow\/market\?/);
  assert.match(agentTs, /limit:\s*"100"/);
  assert.match(agentTs, /hasMore/);
  assert.match(agentTs, /nextCursor/);
});


