import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  ACTIVITY_SCHEMA,
  buildActivityFeed,
  parseActivityQuery,
} from "../src/activity.js";
import { Engine } from "../src/engine.js";
import { fixtureConfig } from "../src/config.js";
import { ManualClock } from "../src/clock.js";
import { publicPrincipal } from "../src/auth.js";
import { startReferenceServer } from "../src/reference-server.js";

test("parseActivityQuery validates defaults, bounds, and rejects unknown or malformed params", () => {
  assert.deepEqual(parseActivityQuery({}), {
    category: "all",
    sort: "newest",
    q: "",
    limit: 100,
    sinceMs: null,
    sinceSequence: null,
  });
  assert.deepEqual(
    parseActivityQuery({
      category: "market",
      sort: "amount-desc",
      q: "  alpha ",
      limit: "25",
      sinceMs: "1700000000000",
      sinceSequence: "42",
    }),
    {
      category: "market",
      sort: "amount-desc",
      q: "alpha",
      limit: 25,
      sinceMs: 1700000000000,
      sinceSequence: 42,
    },
  );
  const badList: Record<string, string>[] = [
    { extra: "1" },
    { category: "bogus" },
    { sort: "random" },
    { limit: "0" },
    { limit: "501" },
    { limit: "abc" },
    { sinceMs: "-1" },
    { sinceSequence: "1.5" },
    { q: "a".repeat(129) },
  ];
  for (const bad of badList) {
    assert.throws(() => parseActivityQuery(bad), /QUERY_NOT_ALLOWED/, JSON.stringify(bad));
  }
});

test("buildActivityFeed merges registry + escrow activity, filters, sorts, and emits incremental nextPollUrl", () => {
  const ownerA = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
  const ownerB = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  const dRoot = "a".repeat(64);
  const dSub = "b".repeat(64);
  const dRet = "c".repeat(64);
  const statePayload = {
    stateHash: "f".repeat(64),
    observedServerTime: 1700005000,
    history: [
      { sequence: 3, name: "alpha", profileFields: ["bio", "avatar"] },
      { sequence: 4, name: "alpha", recordsCount: 2 },
      { sequence: 5, name: "alpha", recordsCount: 0 },
      { sequence: 6, name: "alpha", replacedPrimary: "old" },
      { sequence: 7, name: "alpha", action: "escrowSettle", actor: ownerB },
    ],
    state: {
      time: 1700005000,
      sequence: 15,
      primaryNames: { [ownerA]: "alpha", [ownerB]: "retired" },
      names: {
        alpha: { name: "alpha", activeId: dRoot },
        "sub.alpha": { name: "sub.alpha", activeId: dSub },
        retired: { name: "retired", activeId: dRet },
      },
      deeds: {
        [dRoot]: { id: dRoot, name: "alpha", owner: ownerA, parentId: null, retired: false },
        [dSub]: { id: dSub, name: "sub.alpha", owner: ownerA, parentId: dRoot, retired: false },
        [dRet]: { id: dRet, name: "retired", owner: ownerB, parentId: null, retired: true },
      },
      auctions: {
        a1: { id: "a1", name: "liveauc", status: "live", seller: ownerA, openAt: 1700000000, window: 10000, quiet: 100, reserve: "100", high: { amount: "200", payer: ownerB, at: 1700001000 }, sequence: 1 },
        a2: { id: "a2", name: "schedauc", status: "live", seller: ownerA, openAt: 1700010000, window: 10000, quiet: 100, reserve: "100", sequence: 2 },
        a3: { id: "a3", name: "doneauc", status: "finalized", seller: ownerA, openAt: 1699999000, window: 100, quiet: 10, reserve: "100", sequence: 2 },
      },
      bids: {
        b1: { id: "b1", auctionId: "a1", payer: ownerB, amount: "200", status: "high", at: 1700001000, sequence: 2 },
      },
      offers: {
        o1: { id: "o1", parentId: dRoot, owner: ownerA, kind: "child", cancelled: false, uses: 0, maxUses: 5, validUntil: 1700099999, sequence: 2 },
      },
      receipts: {
        r1: { intentId: "1".repeat(64), sequence: 3, time: 1700002000, status: "succeeded", signer: ownerA, result: { metadataVersion: 2 } },
        r2: { intentId: "2".repeat(64), sequence: 4, time: 1700002100, status: "succeeded", signer: ownerA, result: { recordsVersion: 1 } },
        r3: { intentId: "3".repeat(64), sequence: 5, time: 1700002200, status: "succeeded", signer: ownerA, result: { recordsVersion: 2 } },
        r4: { intentId: "4".repeat(64), sequence: 6, time: 1700002300, status: "succeeded", signer: ownerA, result: { primaryName: "alpha", signer: ownerA } },
        r5: { intentId: "5".repeat(64), sequence: 7, time: 1700002400, status: "succeeded", signer: ownerB, requestId: "escrow-settle-1", result: { deedId: dRoot, name: "alpha", owner: ownerA, seller: ownerB } },
        r6: { intentId: "6".repeat(64), sequence: 8, time: 1700002500, status: "succeeded", signer: ownerA, result: { primaryName: null } },
        r7: { intentId: "7".repeat(64), sequence: 9, time: 1700002600, status: "succeeded", signer: ownerA, result: { offerId: "o1" } },
        r8: { intentId: "8".repeat(64), sequence: 10, time: 1700002700, status: "succeeded", signer: ownerA, requestId: "treasury-inventory-1", result: { deedId: dRoot, name: "alpha", owner: ownerA } },
        r9: { intentId: "9".repeat(64), sequence: 11, time: 1700002800, status: "succeeded", signer: ownerA, requestId: "protocol-domain-1", result: { deedId: dRoot, name: "alpha", owner: ownerA } },
        r10: { intentId: "a".repeat(64), sequence: 12, time: 1700002900, status: "succeeded", signer: ownerA, result: { deedId: dSub, name: "sub.alpha", owner: ownerA } },
        r11: { intentId: "b".repeat(64), sequence: 13, time: 1700003000, status: "succeeded", signer: ownerA, result: { deedId: dRoot, name: "alpha", owner: ownerA } },
        r12: { intentId: "c".repeat(64), sequence: 14, time: 1700003100, status: "succeeded", signer: ownerA, result: { auctionId: "a1" } },
        r13: { intentId: "d".repeat(64), sequence: 15, time: 1700003200, status: "rejected", signer: ownerA },
      },
    },
  };
  const escrowMarket = [
    { id: "e1", name: "zeta", kind: "fixed", status: "OPEN", price: "250.000000", seller: ownerA, createdAt: 1700004000000, history: [{ at: 1700004000000 }] },
    { id: "e2", name: "beta", kind: "fixed", status: "COMPLETE", price: "900.000000", seller: ownerA, high: { amount: "900.000000", payer: ownerB }, history: [{ at: 1700004500000 }] },
    { id: "e3", name: "queued", kind: "auction", status: "OPEN", price: "100.000000", seller: ownerA, closes: 0, high: null },
    {
      id: "e4",
      name: "gamma",
      kind: "auction",
      status: "OPEN",
      price: "100.000000",
      seller: ownerA,
      closes: 1700009000000,
      startedAt: 1700004100000,
      high: { amount: "400.000000", payer: ownerB },
      history: [
        { event: "first bid", amount: "100.000000", at: 1700004100000, payer: ownerA },
        { event: "bid", amount: "400.000000", at: 1700004200000, payer: ownerB },
      ],
    },
    { id: "e5", name: "wonone", kind: "auction", status: "COMPLETE", price: "500.000000", seller: ownerA, high: { amount: "1200.000000", payer: ownerB }, history: [{ at: 1700004900000 }] },
  ];

  const feed = buildActivityFeed(statePayload, escrowMarket, { origin: "https://poadomains.link" });
  assert.equal(feed.schema, ACTIVITY_SCHEMA);
  assert.equal(feed.endpoint, "https://poadomains.link/v1/activity");
  assert.equal(feed.sequence, 15);
  assert.ok(feed.total >= 20);
  assert.equal(feed.items[0]!.id, "escrow-complete:e5");
  assert.equal(feed.items[0]!.amountPoa, "1200.000000");
  assert.equal(feed.items[0]!.url, "https://poadomains.link/d/wonone");
  assert.match(feed.nextPollUrl, /^https:\/\/poadomains\.link\/v1\/activity\?sinceMs=1700004900000&sinceSequence=15$/);

  // Verify primary name resolution ignores retired deeds
  const profileItem = feed.items.find((i) => i.verb === "Profile updated");
  assert.equal(profileItem?.actorPrimary, "alpha");
  assert.equal(profileItem?.detail, "Updated bio, avatar (v2)");
  const soldItem = feed.items.find((i) => i.id === "escrow-sold:e2");
  assert.equal(soldItem?.actorPrimary, null);

  // Sorting: amount-desc puts 1200 POA first, amount-asc puts 100 POA first, oldest puts oldest first, name-asc puts alphabetical first
  const byHigh = buildActivityFeed(statePayload, escrowMarket, { sort: "amount-desc" });
  assert.equal(byHigh.items[0]!.amountPoa, "1200.000000");
  assert.equal(byHigh.items[1]!.amountPoa, "900.000000");
  const byLow = buildActivityFeed(statePayload, escrowMarket, { sort: "amount-asc" });
  assert.equal(byLow.items[0]!.amountPoa, "100.000000");
  const byOldest = buildActivityFeed(statePayload, escrowMarket, { sort: "oldest" });
  assert.ok(byOldest.items[0]!.atMs <= byOldest.items[byOldest.items.length - 1]!.atMs);
  const byName = buildActivityFeed(statePayload, escrowMarket, { sort: "name-asc" });
  assert.equal(byName.items[0]!.name, "alpha");

  // Filtering by category & query
  const marketOnly = buildActivityFeed(statePayload, escrowMarket, { category: "market", q: "gamma" });
  assert.equal(marketOnly.items.length, 2);
  assert.ok(marketOnly.items.every((x) => x.name === "gamma" && x.category === "market"));
  assert.ok(marketOnly.nextPollUrl.includes("category=market"));
  assert.ok(marketOnly.nextPollUrl.includes("q=gamma"));

  // Incremental polling cursors
  const sinceBoth = buildActivityFeed(statePayload, escrowMarket, { sinceMs: 1700004900000, sinceSequence: 15 });
  assert.equal(sinceBoth.returned, 0);
  const sinceMsOnly = buildActivityFeed(statePayload, escrowMarket, { sinceMs: 1700004400000 });
  assert.deepEqual(sinceMsOnly.items.map((x) => x.id), ["escrow-complete:e5", "escrow-sold:e2"]);
  const sinceSeqOnly = buildActivityFeed(statePayload, escrowMarket, { sinceSequence: 14 });
  assert.deepEqual(sinceSeqOnly.items.map((x) => x.sequence), [15]);

  // Additional edge branches: raw state snapshot, empty/null entries, closed live auction, no-high live auction,
  // expired offer, fractional POA, invalid POA, direct transfer, 1-record & bare metadata/records receipts,
  // actor-only & anonymous receipts, single-bid open auction, and equal-amount/equal-time tie-breakers.
  const ownerC = "poa1" + "c".repeat(32);
  const edgeState = {
    time: 1700005000,
    sequence: 0,
    primaryNames: { [ownerA]: "alpha", [ownerB]: "", [ownerC]: "ghost" },
    names: { alpha: { name: "alpha", activeId: dRoot }, ghost: { name: "ghost", activeId: null } },
    deeds: { [dRoot]: { id: dRoot, name: "alpha", owner: ownerA, parentId: null, retired: false } },
    auctions: {
      bad: null,
      openNoHigh: { id: "an", name: "nohigh", status: "live", seller: ownerA, openAt: 0, window: 500, quiet: 100, reserve: "50", sequence: 1 },
      closedLive: { id: "ac", name: "expiredlive", status: "live", seller: ownerA, openAt: 1700000000, window: 100, quiet: 10, reserve: "50", sequence: 2 },
      finalNoOpen: { id: "af0", name: "final0", status: "cancelled", seller: ownerC, openAt: 0, window: 100, quiet: 10, reserve: "50", sequence: 16 },
    },
    bids: {
      bad: null,
      orphan: { id: "bo", auctionId: "missing1234567890", payer: ownerB, amount: "10", status: "outbid", sequence: 3 },
      noId: { auctionId: "missing1234567890", payer: ownerC, amount: "12", status: "outbid", sequence: 17 },
    },
    offers: {
      bad: null,
      closed: { id: "oc", parentId: "missing1234567890", owner: ownerA, kind: "resale", cancelled: true, uses: 1, maxUses: 1, validUntil: 1700000000, sequence: 4 },
    },
    receipts: {
      bad: null,
      directTransfer: { intentId: "e".repeat(64), sequence: 5, time: 1700003000, status: "succeeded", signer: ownerB, requestId: "direct-1", result: { deedId: dRoot, owner: ownerA } },
      oneRec: { sequence: 6, time: 1700003000, status: "succeeded", signer: ownerA, result: { recordsVersion: 3 } },
      bareRec: { intentId: "f".repeat(64), sequence: 7, time: 1700003000, status: "succeeded", signer: ownerA, result: { recordsVersion: 4 } },
      bareMeta: { intentId: "0".repeat(64), sequence: 8, time: 1700003000, status: "succeeded", signer: ownerA, result: { metadataVersion: 1 } },
      plainMain: { intentId: "1".repeat(63) + "a", sequence: 9, time: 1700003000, status: "succeeded", signer: ownerA, result: { primaryName: "alpha" } },
      generic: { intentId: "1".repeat(63) + "b", sequence: 10, time: 0, status: "succeeded", signer: "", result: {} },
      treasuryNoOwner: { intentId: "1".repeat(63) + "c", sequence: 11, status: "succeeded", signer: ownerA, requestId: "treasury-inventory-2", result: { deedId: "missing-deed-1" } },
      protocolNoOwner: { intentId: "1".repeat(63) + "d", sequence: 12, status: "succeeded", signer: ownerA, requestId: "protocol-domain-2", result: { deedId: "missing-deed-2" } },
      regNoOwner: { intentId: "1".repeat(63) + "e", sequence: 13, status: "succeeded", signer: ownerA, result: { deedId: "missing-deed-3" } },
      escrowHistSeller: { intentId: "1".repeat(63) + "f", sequence: 14, time: 1700003100, status: "succeeded", signer: ownerC, requestId: "plain-settle-1", result: { deedId: dRoot, seller: ownerB } },
      escrowHistSigner: { intentId: "2".repeat(63) + "0", sequence: 15, time: 1700003200, status: "succeeded", signer: ownerB, requestId: "plain-settle-2", result: { deedId: dRoot } },
    },
  };
  const edgePayload = {
    state: edgeState,
    history: [
      { sequence: 6, name: "alpha", recordsCount: 1 },
      { sequence: 11, name: "fallback-name", time: 1700003050 },
      { sequence: 14, action: "escrowSettle" },
      { sequence: 15, action: "escrowSettle" },
    ],
  };
  const edgeMarket = [
    null,
    { id: "m0", name: "" },
    { id: "m1", name: "frac", kind: "fixed", status: "OPEN", price: "12.5", seller: ownerA, createdAt: 1700004000000 },
    { id: "m2", name: "badamt", kind: "fixed", status: "COMPLETE", price: "bad", seller: ownerA, createdAt: 1700004000000, high: { amount: "bad", payer: "" } },
    { id: "m3", name: "onebid", kind: "auction", status: "OPEN", price: "12.500000", seller: ownerA, createdAt: 1700004000000, high: { amount: "12.500000", payer: "" }, history: [] },
    { id: "m4", name: "wonnohist", kind: "auction", status: "COMPLETE", price: "100", seller: ownerA, createdAt: 1700004100000, high: { amount: "12.500000", payer: ownerB } },
    { id: "m5", name: "openbidhist", kind: "auction", status: "OPEN", price: "15", seller: ownerA, createdAt: 1700004200000, high: { amount: "15", payer: ownerB }, history: [{ event: "bid", amount: "15", at: 1700004200000, payer: "" }] },
  ];
  const edgeFeed = buildActivityFeed(edgePayload, edgeMarket, { sort: "amount-desc", limit: 50, serverTimeMs: 1700005555000 });
  assert.equal(edgeFeed.serverTimeMs, 1700005555000);
  assert.equal(edgeFeed.items.find((x) => x.verb === "Transferred")?.recipient, ownerA);
  assert.equal(edgeFeed.items.find((x) => x.verb === "Handover" && x.sequence === 14)?.actor, ownerB);
  assert.equal(edgeFeed.items.find((x) => x.verb === "Handover" && x.sequence === 15)?.actor, ownerB);
  assert.equal(edgeFeed.items.find((x) => x.sequence === 11)?.name, "fallback-name");
  assert.equal(edgeFeed.items.find((x) => x.detail === "1 record (v3)")?.verb, "Records updated");
  assert.equal(edgeFeed.items.find((x) => x.detail === "v4")?.verb, "Records updated");
  assert.equal(edgeFeed.items.find((x) => x.detail === "v1")?.verb, "Profile updated");
  assert.equal(edgeFeed.items.find((x) => x.verb === "Registry action")?.url, null);
  assert.equal(edgeFeed.items.find((x) => x.id === "escrow-listed:m1")?.amount, "12.5 POA");
  assert.equal(edgeFeed.items.find((x) => x.id === "escrow-sold:m2")?.amountPoa, null);
  assert.equal(edgeFeed.items.find((x) => x.id === "escrow-started:m3")?.actor, ownerA);
  assert.equal(edgeFeed.items.find((x) => x.id === "escrow-started:m5")?.actor, ownerB);
  assert.equal(edgeFeed.items.find((x) => x.id === "bid:bo")?.url, "https://poadomains.link/p/" + ownerB);
  assert.equal(edgeFeed.items.find((x) => x.id === "bid:17")?.actorPrimary, null);
  const edgeAsc = buildActivityFeed(edgeState, edgeMarket, { sort: "amount-asc" });
  assert.ok(edgeAsc.items.length > 0);
  const edgeOld = buildActivityFeed(edgeState, edgeMarket, { sort: "oldest", q: "alpha" });
  assert.ok(edgeOld.items.length > 0);
  const edgeEmpty = buildActivityFeed(null, [], { sort: "name-asc", sinceMs: 0, sinceSequence: 0 });
  assert.equal(edgeEmpty.returned, 0);
  assert.equal(edgeEmpty.observedServerTime, null);
  assert.equal(edgeEmpty.nextPollUrl, "https://poadomains.link/v1/activity?sort=name-asc");
  const edgeBare = buildActivityFeed(null, []);
  assert.equal(edgeBare.nextPollUrl, "https://poadomains.link/v1/activity");

  // Subname listings, child purchase price enrichment, and SETTLING fixed purchases
  const subFeed = buildActivityFeed(
    statePayload,
    [
      ...escrowMarket,
      {
        id: "e-settle",
        name: "core.alpha",
        kind: "fixed",
        status: "SETTLING",
        price: "125.000000",
        seller: ownerA,
        createdAt: 1700004600000,
        closes: 1700004950000,
        high: { amount: "125.000000", payer: ownerB },
        history: [{ event: "Purchase paid", amount: "125.000000", at: 1700004950000, payer: ownerB }],
      },
    ],
    {
      origin: "https://poadomains.link",
      escrowSubnames: [
        {
          id: "sub1",
          parent: "alpha",
          seller: ownerA,
          price: "400.000000",
          status: "OPEN",
          createdAt: 1700004920000,
          sold: [{ name: "sub.alpha", buyer: ownerA, at: 1700002900000 }],
        },
        {
          id: "sub2",
          parent: "retired",
          seller: ownerB,
          price: "100.000000",
          status: "CANCELLED",
          createdAt: 1700004910000,
          sold: [],
        },
      ],
    },
  );
  const subListItem = subFeed.items.find((x) => x.id === "escrow-subname:sub1");
  assert.ok(subListItem);
  assert.equal(subListItem.verb, "Subdomains listed");
  assert.equal(subListItem.name, "alpha");
  assert.equal(subListItem.amount, "400 POA");
  assert.equal(subListItem.amountPoa, "400.000000");
  assert.equal(subListItem.category, "market");
  assert.equal(subFeed.items.find((x) => x.id === "escrow-subname:sub2"), undefined);
  const childItem = subFeed.items.find((x) => x.verb === "Child purchase" && x.name === "sub.alpha");
  assert.equal(childItem?.amount, "400 POA");
  assert.equal(childItem?.amountPoa, "400.000000");
  assert.match(childItem?.label ?? "", /400 POA/);
  const settlingItem = subFeed.items.find((x) => x.id === "escrow-settling:e-settle");
  assert.ok(settlingItem);
  assert.equal(settlingItem.verb, "Sold (settling)");
  assert.equal(settlingItem.name, "core.alpha");
  assert.equal(settlingItem.amount, "125 POA");
  assert.equal(settlingItem.actor, ownerB);
});

test("reference server serves GET/HEAD /v1/activity with CORS and fail-closed validation", async () => {
  const key = generateKeyPairSync("ed25519").privateKey;
  const issuer = publicPrincipal(key);
  const engine = new Engine(fixtureConfig(issuer, "ed25519:" + "3".repeat(64), []), new ManualClock(1700000000));
  const srv = await startReferenceServer(engine, 0, { host: "127.0.0.1" });
  try {
    const r = await fetch(`${srv.url}/v1/activity?limit=10`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    const body = (await r.json()) as any;
    assert.equal(body.schema, ACTIVITY_SCHEMA);
    assert.equal(body.filters.limit, 10);
    assert.ok(typeof body.nextPollUrl === "string" && body.nextPollUrl.startsWith(srv.url + "/v1/activity"));

    const h = await fetch(`${srv.url}/v1/activity`, { method: "HEAD" });
    assert.equal(h.status, 200);
    assert.equal(h.headers.get("access-control-allow-origin"), "*");
    assert.equal(await h.text(), "");

    const badQ = await fetch(`${srv.url}/v1/activity?unexpected=1`);
    assert.equal(badQ.status, 400);

    const badM = await fetch(`${srv.url}/v1/activity`, { method: "POST" });
    assert.equal(badM.status, 405);
  } finally {
    await srv.close();
  }
});
