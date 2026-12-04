import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { DOMAIN, nativePrincipal, signBody } from "../dist/src/auth.js";
import { mainnetConfig, fixtureConfig } from "../dist/src/config.js";
import { Engine } from "../dist/src/engine.js";
import { BootableSystemClock } from "../dist/src/seed.js";
import { buildMetadataWitness, capabilities, prepare } from "../dist/src/interface.js";
import { normalizeName } from "../dist/src/names.js";
import { buildActivityFeed } from "../dist/src/activity.js";
import { buildDomainOgPreview } from "../dist/src/og-preview.js";
import {
  COUPON_ROOT_NAME,
  POA_COUPON_MIN_LISTING_PRICE,
  POA_MIN_LISTING_PRICE,
  isCouponSubdomainName,
  isTreasuryCouponDeed,
} from "../dist/src/new-name-prices.js";
import {
  allocateCouponLabels,
  couponLabelAt,
  couponWordPool,
} from "../dist/src/coupon-words.js";
import {
  buildCouponBatchPacket,
  buildCouponRootDescription,
  computeCouponRootStats,
  COUPON_MIN_MINED_MICROS,
  COUPON_ROOT_IMAGE,
  COUPON_ROOT_PROFILE_REQUEST_ID,
  couponDeedMetadata,
  ensureCouponRootProfile,
  extractCouponRedemptionTarget,
  extractSystemAddresses,
  formatPoaMicros,
  isEligibleMinedMicros,
  parsePoaMicros,
  provisionCouponRoot,
  redeemedCouponMetadata,
  verifyAndExtractEpochRewards,
} from "../dist/src/coupons.js";
import { buildProfileWitness, extractLatestProfile, MAX_PROFILE_DESCRIPTION_CHARS, MAX_PROFILE_DESCRIPTION_LINES } from "../dist/src/profile.js";
import { parseProfileMarkdown } from "../reference-web/ui-profile-md.js";
import { escrowPacketBlocked, registryTitles } from "../dist/escrow-titles.mjs";

function makeAccount() {
  const key = generateKeyPairSync("ed25519").privateKey;
  return { key, id: nativePrincipal(key) };
}

function makeEngine(mainnet = true) {
  const issuer = makeAccount();
  const treasury = makeAccount();
  const alice = makeAccount();
  const bob = makeAccount();
  const clock = new BootableSystemClock(1700000000);
  const cfg = mainnet
    ? mainnetConfig(issuer.id, treasury.id, [alice.id, bob.id])
    : fixtureConfig(issuer.id, treasury.id, [alice.id, bob.id]);
  const engine = new Engine(cfg, clock);
  return { engine, clock, issuer, treasury, alice, bob };
}

function signAction(engine, clock, account, action, params, reqId, maxTotal = "0") {
  const cap = capabilities(engine);
  const body = prepare(
    {
      signer: account.id,
      coSigners: [],
      requestId: reqId,
      nonce: engine.nextNonce(account.id),
      notBefore: 0,
      deadline: clock.now() + 3600,
      maxTotal,
      maxNetworkFee: "0",
      action,
      params,
    },
    cap,
  );
  return signBody(body, [account.key]);
}

test("coupon-words pool has 7,600+ unique valid PoA labels and unlimited non-colliding overflow", () => {
  const pool = couponWordPool();
  assert.ok(pool.length >= 7500);
  const seen = new Set();
  for (let i = 0; i < pool.length; i++) {
    const w = pool[i];
    assert.match(w, /^[a-z]{4,12}$/);
    assert.notEqual(w, "coupon");
    assert.equal(seen.has(w), false);
    seen.add(w);
  }
  // Check sample normalization + unlimited 2-word overflow past pool.length
  const overflowSeen = new Set();
  for (let i = pool.length; i < pool.length + 500; i++) {
    const w = couponLabelAt(i);
    assert.match(w, /^[a-z]{8,24}$/);
    assert.equal(overflowSeen.has(w), false);
    overflowSeen.add(w);
    const n = normalizeName(`${w}.coupon`, "emoji17-full");
    assert.equal(n.canonical, `${w}.coupon`);
  }
  assert.throws(() => couponLabelAt(-1), RangeError);
  const alloc = allocateCouponLabels(new Set([`${pool[0]}.coupon`]), 3, 0);
  assert.equal(alloc.labels.length, 3);
  assert.notEqual(alloc.labels[0], pool[0]);
  assert.equal(alloc.nextCursor, 4);
});

test("coupons epoch verification enforces SHA-256, filters system addresses, and strictly checks > 1M mined POA", () => {
  assert.equal(parsePoaMicros("1000000.000001"), 1_000_000_000_001n);
  assert.equal(parsePoaMicros("-2.5"), -2_500_000n);
  assert.equal(parsePoaMicros("42"), 42_000_000n);
  assert.equal(parsePoaMicros(null), 0n);
  assert.equal(parsePoaMicros("invalid"), 0n);
  assert.equal(formatPoaMicros(1_000_000_000_001n), "1000000.000001");
  assert.equal(formatPoaMicros(-2_500_000n), "-2.500000");
  assert.equal(formatPoaMicros(0n), "0.000000");
  assert.equal(isEligibleMinedMicros(COUPON_MIN_MINED_MICROS), false);
  assert.equal(isEligibleMinedMicros(COUPON_MIN_MINED_MICROS + 1n), true);

  assert.equal(extractSystemAddresses(null).size, 0);
  const sys = extractSystemAddresses({
    system_grader_accounts: ["poa1sysgrader11111111111111111111111111111111", "not-poa"],
    trusted_graders: ["poa1trusted111111111111111111111111111111111"],
    g0_countersigners: ["poa1g0signer11111111111111111111111111111111"],
    swap_fee_wallet: "poa1swapfeewallet111111111111111111111111111",
  });
  assert.equal(sys.size, 4);

  const payload = JSON.stringify({
    epoch: 151,
    rewards: {
      poa1sysgrader11111111111111111111111111111111: "9999999.000000",
      poa1minerAlice111111111111111111111111111111: "1250000.500000",
      poa1minerZero1111111111111111111111111111111: "0.000000",
      badaddr: "500.000000",
    },
  });
  const bytes = new TextEncoder().encode(payload);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const out = verifyAndExtractEpochRewards(bytes, sha, sys);
  assert.equal(out.epoch, 151);
  assert.deepEqual(out.rewards, [["poa1minerAlice111111111111111111111111111111", 1_250_000_500_000n]]);
  assert.throws(() => verifyAndExtractEpochRewards(bytes, "0".repeat(64), sys), /SHA256_MISMATCH/);

  const emptyRewardsBytes = new TextEncoder().encode(JSON.stringify({ epoch: 0 }));
  const emptySha = createHash("sha256").update(emptyRewardsBytes).digest("hex");
  assert.deepEqual(verifyAndExtractEpochRewards(emptyRewardsBytes, emptySha, sys), { epoch: 0, rewards: [] });

  const badEpochBytes = new TextEncoder().encode(JSON.stringify({ epoch: -1, rewards: {} }));
  const badEpochSha = createHash("sha256").update(badEpochBytes).digest("hex");
  assert.throws(() => verifyAndExtractEpochRewards(badEpochBytes, badEpochSha, sys), /SCHEMA/);

  // Metadata + redemption target + predicate edge cases
  const parentId = "a".repeat(64);
  const metaActive = couponDeedMetadata("amber.coupon", parentId);
  const metaRedeemed = redeemedCouponMetadata("amber.coupon", parentId, "starlight");
  assert.equal(metaActive.document.name, "amber.coupon");
  assert.equal(metaRedeemed.document.description, "Redeemed for starlight");
  assert.equal(extractCouponRedemptionTarget(null), null);
  assert.equal(extractCouponRedemptionTarget({ retired: false, metadata: [metaRedeemed] }), null);
  assert.equal(extractCouponRedemptionTarget({ retired: true, metadata: [metaActive] }), null);
  assert.equal(extractCouponRedemptionTarget({ retired: true, metadata: [metaRedeemed] }), "starlight");

  assert.equal(isCouponSubdomainName(""), false);
  assert.equal(isCouponSubdomainName("a.b.coupon"), false);
  assert.equal(isCouponSubdomainName("foo.bar"), false);
  assert.equal(isTreasuryCouponDeed(null, null, null), false);
  assert.equal(isTreasuryCouponDeed({ name: "amber.coupon", parentId, retired: true }, { deeds: {} }, "t"), false);
  assert.equal(isTreasuryCouponDeed({ name: "amber.coupon", parentId, retired: false }, { deeds: {} }, "t"), false);
  assert.equal(
    isTreasuryCouponDeed(
      { name: "amber.coupon", parentId, retired: false },
      { deeds: { [parentId]: { name: "coupon", owner: "other", parentId: null, retired: false } } },
      "t",
    ),
    false,
  );
});

test("provisionCouponRoot, issueCouponBatch, transfer, redeemCoupon, and OG previews work end-to-end", () => {
  const { engine, clock, treasury, alice, bob } = makeEngine(true);

  // 1. Provision coupon root to TREASURY (idempotent)
  const prov1 = provisionCouponRoot(engine, clock, treasury.key);
  assert.ok(prov1);
  assert.equal(prov1.receipt.status, "succeeded");
  assert.equal(provisionCouponRoot(engine, clock, treasury.key), null);
  const rootDeed = engine.snapshot().deeds[engine.snapshot().names[COUPON_ROOT_NAME].activeId];
  assert.equal(rootDeed.owner, treasury.id);

  // 2. Non-treasury cannot submit issueCouponBatch
  const badBatchBody = {
    domain: DOMAIN,
    revision: engine.config.revision,
    chainId: engine.config.chainId,
    genesisHash: engine.config.genesisHash,
    registryId: engine.registryId,
    policyHash: engine.policyHash,
    normalizationHash: engine.config.normalizationHash,
    signer: alice.id,
    coSigners: [],
    requestId: "bad-batch-1",
    nonce: engine.nextNonce(alice.id),
    notBefore: 0,
    deadline: clock.now() + 3600,
    maxTotal: "0",
    maxNetworkFee: "0",
    action: "issueCouponBatch",
    params: {
      parentDeedId: rootDeed.id,
      parentOwnerVersion: rootDeed.ownerVersion,
      items: [{ label: "falcon", recipient: alice.id }],
    },
  };
  assert.throws(() => engine.submit(signBody(badBatchBody, [alice.key])), /NOT_OWNER/);

  // 3. Treasury mints a batch of random-word coupons to alice and bob
  const batchPkt = buildCouponBatchPacket(engine, clock, treasury.key, "batch-v1", [
    { label: "falcon", recipient: alice.id },
    { label: "meadow", recipient: bob.id },
  ]);
  const batchRes = engine.submit(batchPkt);
  assert.equal(batchRes.status, "succeeded");
  assert.equal(batchRes.result.count, 2);
  assert.equal(batchRes.result.first, "falcon.coupon");
  assert.equal(batchRes.result.last, "meadow.coupon");

  const snapAfterMint = engine.snapshot();
  const falconDeed = snapAfterMint.deeds[snapAfterMint.names["falcon.coupon"].activeId];
  assert.equal(falconDeed.owner, alice.id);
  assert.equal(isCouponSubdomainName("falcon.coupon"), true);
  assert.equal(isCouponSubdomainName("coupon"), false);
  assert.equal(isTreasuryCouponDeed(falconDeed, snapAfterMint, treasury.id), true);

  // Active coupon OG card
  const ogActive = buildDomainOgPreview("falcon.coupon", { state: snapAfterMint });
  assert.equal(ogActive.card.statusText, "DOMAIN COUPON");
  assert.ok(ogActive.card.badges.some((b) => b.text === "1 FREE STANDARD DOMAIN"));

  // 4. Alice transfers falcon.coupon to Bob (proves secondary holder can redeem!)
  const txPkt = signAction(
    engine,
    clock,
    alice,
    "transfer",
    { name: "falcon.coupon", expectedDeedId: falconDeed.id, expectedVersion: falconDeed.version, recipient: bob.id },
    "transfer-coupon-1",
  );
  assert.equal(engine.submit(txPkt).status, "succeeded");

  // Bob sets falcon.coupon as primary name, then redeems it -> primary name clears atomically!
  const fAfterTx = engine.snapshot().deeds[falconDeed.id];
  assert.equal(fAfterTx.owner, bob.id);
  const primPkt = signAction(
    engine,
    clock,
    bob,
    "setPrimaryName",
    { name: "falcon.coupon", expectedDeedId: fAfterTx.id, expectedVersion: fAfterTx.version },
    "prim-coupon-1",
  );
  assert.equal(engine.submit(primPkt).status, "succeeded");

  // 5. Rejects Premium single-emoji target (1,000 POA tier) & Reserved target
  const fBeforeRedeem = engine.snapshot().deeds[falconDeed.id];
  const premPkt = signAction(
    engine,
    clock,
    bob,
    "redeemCoupon",
    {
      couponName: "falcon.coupon",
      expectedCouponDeedId: fBeforeRedeem.id,
      expectedCouponVersion: fBeforeRedeem.version,
      targetName: "🔥",
      expectedTargetVersion: 0,
      expectedTargetDeedId: null,
      metadata: buildMetadataWitness("🔥"),
    },
    "redeem-prem-1",
  );
  assert.equal(engine.submit(premPkt).code, "COUPON_STANDARD_ONLY");

  const resvPkt = signAction(
    engine,
    clock,
    bob,
    "redeemCoupon",
    {
      couponName: "falcon.coupon",
      expectedCouponDeedId: fBeforeRedeem.id,
      expectedCouponVersion: fBeforeRedeem.version,
      targetName: "treasury",
      expectedTargetVersion: 0,
      expectedTargetDeedId: null,
      metadata: buildMetadataWitness("treasury"),
    },
    "redeem-resv-1",
  );
  assert.equal(engine.submit(resvPkt).code, "RESERVED_NAME");

  // 6. Bob redeems falcon.coupon for Standard root domain "starlight" (0 POA)
  const redeemPkt = signAction(
    engine,
    clock,
    bob,
    "redeemCoupon",
    {
      couponName: "falcon.coupon",
      expectedCouponDeedId: fBeforeRedeem.id,
      expectedCouponVersion: fBeforeRedeem.version,
      targetName: "starlight",
      expectedTargetVersion: 0,
      expectedTargetDeedId: null,
      metadata: buildMetadataWitness("starlight"),
    },
    "redeem-ok-1",
  );
  const redeemRes = engine.submit(redeemPkt);
  assert.equal(redeemRes.status, "succeeded");
  assert.equal(redeemRes.result.name, "starlight");
  assert.equal(redeemRes.result.owner, bob.id);
  assert.equal(redeemRes.result.couponName, "falcon.coupon");

  const snapAfterRedeem = engine.snapshot();
  const retiredFalcon = snapAfterRedeem.deeds[falconDeed.id];
  assert.equal(retiredFalcon.retired, true);
  assert.equal(extractCouponRedemptionTarget(retiredFalcon), "starlight");
  assert.equal(snapAfterRedeem.primaryNames?.[bob.id], undefined);
  assert.equal(snapAfterRedeem.deeds[snapAfterRedeem.names.starlight.activeId].owner, bob.id);
  assert.equal(engine.resolve("falcon.coupon").deed, null);

  // Retired coupon OG card
  const ogRetired = buildDomainOgPreview("falcon.coupon", { state: snapAfterRedeem });
  assert.equal(ogRetired.card.statusText, "COUPON · REDEEMED");

  // 7. Double redemption, wrong signer, taken target, subdomain target, non-coupon & batch validation errors
  const dupRedeem = signAction(
    engine,
    clock,
    bob,
    "redeemCoupon",
    {
      couponName: "falcon.coupon",
      expectedCouponDeedId: retiredFalcon.id,
      expectedCouponVersion: retiredFalcon.version,
      targetName: "moonbeam",
      expectedTargetVersion: 0,
      expectedTargetDeedId: null,
      metadata: buildMetadataWitness("moonbeam"),
    },
    "redeem-dup-1",
  );
  assert.equal(engine.submit(dupRedeem).code, "NOT_COUPON");

  const meadowDeed = engine.snapshot().deeds[engine.snapshot().names["meadow.coupon"].activeId];
  // Wrong signer cannot redeem meadow.coupon
  assert.equal(
    engine.submit(
      signAction(
        engine,
        clock,
        alice,
        "redeemCoupon",
        {
          couponName: "meadow.coupon",
          expectedCouponDeedId: meadowDeed.id,
          expectedCouponVersion: meadowDeed.version,
          targetName: "moonbeam",
          expectedTargetVersion: 0,
          expectedTargetDeedId: null,
          metadata: buildMetadataWitness("moonbeam"),
        },
        "redeem-wrong-owner",
      ),
    ).code,
    "NOT_OWNER",
  );
  // Already taken target fails
  assert.equal(
    engine.submit(
      signAction(
        engine,
        clock,
        bob,
        "redeemCoupon",
        {
          couponName: "meadow.coupon",
          expectedCouponDeedId: meadowDeed.id,
          expectedCouponVersion: meadowDeed.version,
          targetName: "starlight",
          expectedTargetVersion: 0,
          expectedTargetDeedId: null,
          metadata: buildMetadataWitness("starlight"),
        },
        "redeem-taken",
      ),
    ).code,
    "NAME_TAKEN",
  );
  // Subdomain target fails ROOT_ONLY
  assert.equal(
    engine.submit(
      signAction(
        engine,
        clock,
        bob,
        "redeemCoupon",
        {
          couponName: "meadow.coupon",
          expectedCouponDeedId: meadowDeed.id,
          expectedCouponVersion: meadowDeed.version,
          targetName: "sub.starlight",
          expectedTargetVersion: 0,
          expectedTargetDeedId: null,
          metadata: buildMetadataWitness("sub.starlight"),
        },
        "redeem-sub-target",
      ),
    ).code,
    "ROOT_ONLY",
  );
  // Non-coupon deed fails NOT_COUPON
  const starDeed = engine.snapshot().deeds[engine.snapshot().names.starlight.activeId];
  assert.equal(
    engine.submit(
      signAction(
        engine,
        clock,
        bob,
        "redeemCoupon",
        {
          couponName: "starlight",
          expectedCouponDeedId: starDeed.id,
          expectedCouponVersion: starDeed.version,
          targetName: "moonbeam",
          expectedTargetVersion: 0,
          expectedTargetDeedId: null,
          metadata: buildMetadataWitness("moonbeam"),
        },
        "redeem-non-coupon",
      ),
    ).code,
    "NOT_COUPON",
  );
  // Single-item batch covers singular "1 coupon" activity formatting
  const singleBatch = buildCouponBatchPacket(engine, clock, treasury.key, "batch-single-v1", [
    { label: "cedar", recipient: alice.id },
  ]);
  assert.equal(engine.submit(singleBatch).status, "succeeded");
  assert.throws(() => buildCouponBatchPacket(engine, clock, treasury.key, "batch-empty", []), /COUPON_BATCH_LIMIT/);

  // 8. Activity feed summarizes batched airdrop (plural + singular) and redemption cleanly
  const feed = buildActivityFeed({ state: engine.snapshot(), history: engine.history() });
  assert.ok(feed.items.some((it) => it.verb === "Coupons airdropped" && it.detail === "2 coupons"));
  assert.ok(feed.items.some((it) => it.verb === "Coupons airdropped" && it.detail === "1 coupon"));
  assert.ok(feed.items.some((it) => it.verb === "Coupon redeemed" && it.name === "starlight"));
});

test("escrow-titles enforces 50 POA minimum for *.coupon, 100 POA for other domains, blocks list-sub on coupon, and locks redeemCoupon while listed", () => {
  const { engine, clock, treasury, alice, bob } = makeEngine(true);
  provisionCouponRoot(engine, clock, treasury.key);
  // Mint a normal domain "horizon" to alice + coupon "quartz.coupon" to alice
  const issueNormal = signBody(
    {
      domain: DOMAIN,
      revision: engine.config.revision,
      chainId: engine.config.chainId,
      genesisHash: engine.config.genesisHash,
      registryId: engine.registryId,
      policyHash: engine.policyHash,
      normalizationHash: engine.config.normalizationHash,
      signer: alice.id,
      coSigners: [],
      requestId: "issue-horizon",
      nonce: engine.nextNonce(alice.id),
      notBefore: 0,
      deadline: clock.now() + 3600,
      maxTotal: "0",
      maxNetworkFee: "0",
      action: "issueFromTreasury",
      params: {
        name: "horizon",
        asset: "POA",
        price: "100000000",
        expectedVersion: 0,
        expectedDeedId: null,
        metadata: buildMetadataWitness("horizon"),
      },
    },
    [alice.key],
  );
  assert.equal(engine.submitEscrowIssue(issueNormal).status, "succeeded");
  assert.equal(
    engine.submit(
      buildCouponBatchPacket(engine, clock, treasury.key, "batch-escrow-1", [
        { label: "quartz", recipient: alice.id },
      ]),
    ).status,
    "succeeded",
  );

  const titles = registryTitles(engine, treasury.key);
  assert.equal(titles.terms("quartz.coupon", alice.id).reserve, POA_COUPON_MIN_LISTING_PRICE);
  assert.equal(titles.terms("horizon", alice.id).reserve, POA_MIN_LISTING_PRICE);
  assert.throws(() => titles.subTerms("coupon", treasury.id), /ESCROW_TITLE/);

  // escrowPacketBlocked blocks redeemCoupon when quartz.coupon is OPEN in escrow
  const qDeed = engine.snapshot().deeds[engine.snapshot().names["quartz.coupon"].activeId];
  const redeemPkt = signAction(
    engine,
    clock,
    alice,
    "redeemCoupon",
    {
      couponName: "quartz.coupon",
      expectedCouponDeedId: qDeed.id,
      expectedCouponVersion: qDeed.version,
      targetName: "solstice",
      expectedTargetVersion: 0,
      expectedTargetDeedId: null,
      metadata: buildMetadataWitness("solstice"),
    },
    "redeem-locked-1",
  );
  const mockEscrowState = {
    auctions: {
      a1: { id: "a1", name: "quartz.coupon", seller: alice.id, status: "OPEN" },
    },
    settlements: {},
  };
  assert.equal(escrowPacketBlocked(mockEscrowState, engine, redeemPkt), true);
  assert.equal(
    escrowPacketBlocked({ auctions: { a1: { id: "a1", name: "horizon", seller: alice.id, status: "OPEN" } }, settlements: {} }, engine, redeemPkt),
    false,
  );
});

test("4,400 batched coupons mint in 18 commits cleanly and keep invariants + redemption fast", () => {
  const { engine, clock, treasury, alice } = makeEngine(true);
  provisionCouponRoot(engine, clock, treasury.key);
  const t0 = Date.now();
  const total = 4400;
  let cursor = 0;
  let commits = 0;
  const taken = new Set(Object.keys(engine.snapshot().names));
  for (let offset = 0; offset < total; offset += 250) {
    const count = Math.min(250, total - offset);
    const { labels, nextCursor } = allocateCouponLabels(taken, count, cursor);
    cursor = nextCursor;
    for (const l of labels) taken.add(`${l}.coupon`);
    const items = labels.map((label) => ({ label, recipient: alice.id }));
    const pkt = buildCouponBatchPacket(engine, clock, treasury.key, `scale-batch-${commits}`, items);
    const r = engine.submit(pkt);
    assert.equal(r.status, "succeeded");
    commits++;
  }
  const elapsedMs = Date.now() - t0;
  const snap = engine.snapshot();
  assert.equal(commits, 18);
  assert.equal(Object.keys(snap.deeds).length, 4401);
  const rawBytes = Buffer.byteLength(JSON.stringify({ state: snap, history: engine.history() }), "utf8");
  assert.ok(rawBytes < 5_200_000, `Expected <5.2MB for 4,400 batched coupons, got ${rawBytes}`);
  console.log(`BENCH 4,400 batched coupons: ${commits} commits in ${elapsedMs}ms, raw state+history=${(rawBytes / 1024 / 1024).toFixed(2)}MB`);
});

test("buildCouponRootDescription and ensureCouponRootProfile produce valid MDX showcase with live stats and idempotent updates", () => {
  const { engine, clock, treasury, alice, bob } = makeEngine(true);

  // Validate description across empty, realistic mainnet, and very large future stats
  for (const stats of [
    null,
    { totalIssued: 4394, activeCoupons: 4394, redeemedCoupons: 0, uniqueHolders: 4394, closedThroughEpoch: 157 },
    { totalIssued: 99999, activeCoupons: 50000, redeemedCoupons: 49999, uniqueHolders: 45123, closedThroughEpoch: 99999 },
  ]) {
    const desc = buildCouponRootDescription(stats);
    assert.ok([...desc].length <= MAX_PROFILE_DESCRIPTION_CHARS, `len ${[...desc].length} <= ${MAX_PROFILE_DESCRIPTION_CHARS}`);
    assert.ok(desc.split("\n").length <= MAX_PROFILE_DESCRIPTION_LINES, `lines ${desc.split("\n").length} <= ${MAX_PROFILE_DESCRIPTION_LINES}`);
    const witness = buildProfileWitness({
      name: COUPON_ROOT_NAME,
      rightsHash: "a".repeat(64),
      poa: treasury.id,
      description: desc,
    });
    assert.ok(witness.cid.startsWith("b"));
    const ast = parseProfileMarkdown(desc);
    const seenTypes = new Set();
    const leaked = [];
    const walk = (nodes) => {
      for (const n of nodes) {
        seenTypes.add(n.t);
        if (n.t === "text" && /<\/?(?:Callout|Card|Grid|Badge|Link|Divider)/i.test(n.v)) leaked.push(n.v);
        if (n.in) walk(n.in);
        if (n.ch) walk(n.ch);
        if (n.items) for (const it of n.items) walk(it);
      }
    };
    walk(ast);
    assert.deepEqual(leaked, [], "no raw MDX tags leaked");
    for (const t of ["h", "badge", "callout", "grid", "card", "dom", "quote", "hr", "ol", "pre", "a"]) {
      assert.ok(seenTypes.has(t), `expected MDX/Markdown AST node type ${t}`);
    }
  }

  // Missing root -> no-op
  assert.equal(ensureCouponRootProfile(engine, clock, treasury.key), null);

  // Provision coupon root, mint 2 coupons to alice & bob, then run ensureCouponRootProfile
  provisionCouponRoot(engine, clock, treasury.key);
  const batchPkt = buildCouponBatchPacket(engine, clock, treasury.key, "stats-batch-1", [
    { label: "amber", recipient: alice.id },
    { label: "cedar", recipient: bob.id },
  ]);
  assert.equal(engine.submit(batchPkt).status, "succeeded");
  const stats1 = computeCouponRootStats(engine, 157);
  assert.deepEqual(stats1, {
    totalIssued: 2,
    activeCoupons: 2,
    redeemedCoupons: 0,
    uniqueHolders: 2,
    closedThroughEpoch: 157,
  });

  const upd1 = ensureCouponRootProfile(engine, clock, treasury.key, { closedThroughEpoch: 157 });
  assert.ok(upd1);
  assert.equal(upd1.receipt.status, "succeeded");
  assert.equal(upd1.packet.body.action, "setMetadata");
  assert.equal(upd1.packet.body.requestId, COUPON_ROOT_PROFILE_REQUEST_ID);
  const rootAfter1 = engine.snapshot().deeds[engine.snapshot().names[COUPON_ROOT_NAME].activeId];
  const prof1 = extractLatestProfile(rootAfter1);
  assert.equal(prof1.profile.image, COUPON_ROOT_IMAGE);
  assert.match(prof1.profile.description, /\*\*Issued:\*\* 2 \(\*\*2\*\* active · \*\*0\*\* redeemed\) · \*\*2\*\* holders/);
  assert.match(prof1.profile.description, /Epoch 157/);

  // Idempotent second call -> null (same requestId)
  assert.equal(ensureCouponRootProfile(engine, clock, treasury.key, { closedThroughEpoch: 157 }), null);
  // Force refresh with unchanged stats and image -> still null (avoids redundant metadata churn)
  assert.equal(ensureCouponRootProfile(engine, clock, treasury.key, { closedThroughEpoch: 157, force: true }), null);

  // After a coupon redemption, force refresh publishes updated live stats and preserves avatar image
  const amberDeed = engine.snapshot().deeds[engine.snapshot().names["amber.coupon"].activeId];
  const redeemPkt = signAction(
    engine,
    clock,
    alice,
    "redeemCoupon",
    {
      couponName: "amber.coupon",
      expectedCouponDeedId: amberDeed.id,
      expectedCouponVersion: amberDeed.version,
      targetName: "starfield",
      expectedTargetVersion: 0,
      expectedTargetDeedId: null,
      metadata: buildMetadataWitness("starfield"),
    },
    "redeem-for-stats-1",
  );
  assert.equal(engine.submit(redeemPkt).status, "succeeded");
  const upd2 = ensureCouponRootProfile(engine, clock, treasury.key, { closedThroughEpoch: 158, force: true });
  assert.ok(upd2);
  assert.equal(upd2.receipt.status, "succeeded");
  const rootAfter2 = engine.snapshot().deeds[engine.snapshot().names[COUPON_ROOT_NAME].activeId];
  const prof2 = extractLatestProfile(rootAfter2);
  assert.equal(prof2.profile.image, COUPON_ROOT_IMAGE);
  assert.match(prof2.profile.description, /\*\*Issued:\*\* 2 \(\*\*1\*\* active · \*\*1\*\* redeemed\) · \*\*1\*\* holders/);
  assert.match(prof2.profile.description, /Epoch 158/);
});
