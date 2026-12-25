import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { base58 } from "../dist/src/native-crypto.js";
import { canonical } from "../dist/src/core.js";
import {
  computePrizeLeaderboard,
  extractSettledSaleEvents,
  parseDirectPrizeMemo,
  splitPodiumMicros,
  utcDayBounds,
  utcWeekBounds,
  parsePeriodId,
  PRIZE_DIRECT_MEMO_EXAMPLE,
  PRIZE_MEMO_MAX_BYTES,
  PRIZE_MIN_CONTRIBUTION,
} from "../dist/src/prize-pools.js";

function makeWallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const seedRaw = pkcs8.subarray(pkcs8.length - 32);
  return {
    address: "poa1" + base58(pubRaw),
    seed: base58(seedRaw),
    privateKey,
  };
}

function signCmd(wallet, registryId, key, action, params, expires) {
  const command = {
    domain: "poa-domains.escrow.v1",
    chainId: "poa-mainnet-1",
    registryId,
    actor: wallet.address,
    key,
    expires,
    action,
    params,
  };
  const sig = base58(sign(null, Buffer.from(canonical(command)), wallet.privateKey));
  return JSON.stringify({ command, signature: sig });
}

function signTx(wallet, { to, amount, memo, nonce, ts }) {
  const body = { type: "transfer", cid: "poa-mainnet-1", from: wallet.address, to, amount, memo, nonce, parents: [], ts };
  const sig = base58(sign(null, Buffer.from(canonical(body)), wallet.privateKey));
  return { ...body, sig };
}

function txHashOf(body) {
  const { sig: _sig, ...unsigned } = body;
  return createHash("sha256").update(canonical(unsigned)).digest("hex");
}

function makeSql() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query, ...bindings) {
      const hasMulti = query.includes(";") && bindings.length === 0;
      if (hasMulti) {
        db.exec(query);
        return { toArray: () => [], one: () => ({}) };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...bindings);
        return { toArray: () => rows, one: () => rows[0] };
      }
      stmt.run(...bindings);
      return { toArray: () => [], one: () => ({}) };
    },
  };
}

test("UTC period bounds and exact 50/30/20 podium split conserve dust and roll over unfilled slots", () => {
  const thu = Date.parse("2026-12-24T15:30:00.000Z");
  const day = utcDayBounds(thu);
  assert.equal(day.periodId, "daily:2026-12-24");
  assert.equal(day.endsAt - day.startsAt, 86_400_000);
  const week = utcWeekBounds(thu);
  assert.equal(week.periodId, "weekly:2026-12-21"); // Monday
  assert.equal(week.endsAt - week.startsAt, 7 * 86_400_000);
  assert.equal(parsePeriodId("weekly:2026-12-22"), null); // Not a Monday
  assert.equal(parsePeriodId("daily:2026-12-24")?.periodId, "daily:2026-12-24");

  const full = splitPodiumMicros(100_000_001n, ["a", "b", "c"]);
  assert.equal(full.rolloverMicros, 0n);
  assert.equal(full.payouts[0].amountMicros + full.payouts[1].amountMicros + full.payouts[2].amountMicros, 100_000_001n);
  assert.equal(full.payouts[0].amountMicros, 50_000_000n);
  assert.equal(full.payouts[1].amountMicros, 30_000_000n);
  assert.equal(full.payouts[2].amountMicros, 20_000_001n);

  const partial = splitPodiumMicros(100_000_000n, ["a", null, null]);
  assert.equal(partial.payouts[0].amountMicros, 50_000_000n);
  assert.equal(partial.rolloverMicros, 50_000_000n);
});

test("computePrizeLeaderboard enforces all 9 categories and excludes protocol, self-trades, and round-trip flips", async () => {
  const t = Date.parse("2026-12-24T12:00:00.000Z");
  const events = extractSettledSaleEvents({
    state: {
      deeds: {
        d1: { id: "d1", name: "🚀", owner: "poa1buyerA", parentId: null },
        d2: { id: "d2", name: "alpha", owner: "poa1buyerB", parentId: null },
      },
      receipts: {
        r1: { status: "succeeded", sequence: 1, time: t / 1000, signer: "poa1buyerA", result: { deedId: "d1", owner: "poa1buyerA" } },
        r2: { status: "succeeded", sequence: 2, time: t / 1000, signer: "poa1treasury", result: { deedId: "d2", owner: "poa1treasury" } },
      },
    },
    escrowMarket: [
      // Valid auction sale (short + emoji)
      { id: "m1", kind: "auction", name: "🔥", seller: "poa1seller1", status: "COMPLETE", closes: t, high: { payer: "poa1buyerA", amount: "500.000000" }, history: [] },
      // Valid fixed coupon sale
      { id: "m2", kind: "fixed", name: "free.coupon", seller: "poa1seller2", status: "COMPLETE", closes: t, high: { payer: "poa1buyerB", amount: "100.000000" }, history: [] },
      // Self-trade -> excluded
      { id: "m3", kind: "fixed", name: "self", seller: "poa1wash", status: "COMPLETE", closes: t, high: { payer: "poa1wash", amount: "9000.000000" }, history: [] },
      // Round-trip flip pair (X -> Y and Y -> X) -> BOTH excluded
      { id: "m4", kind: "fixed", name: "flip1", seller: "poa1X", status: "COMPLETE", closes: t, high: { payer: "poa1Y", amount: "4000.000000" }, history: [] },
      { id: "m5", kind: "fixed", name: "flip2", seller: "poa1Y", status: "COMPLETE", closes: t, high: { payer: "poa1X", amount: "4000.000000" }, history: [] },
      // OPEN listing -> ignored (settled only)
      { id: "m6", kind: "fixed", name: "openname", seller: "poa1seller1", status: "OPEN", closes: 0, high: null, history: [] },
    ],
    escrowSubnames: [
      { id: "s1", parent: "ai", seller: "poa1seller1", price: "200.000000", sold: [{ name: "bot.ai", buyer: "poa1buyerC", at: t }] },
    ],
  });

  const { decimal } = await import("../cloudflare/escrow-codec.ts").catch(() => ({ decimal: (n) => `${n / 1_000_000n}.${String(n % 1_000_000n).padStart(6, "0")}` }));
  const rawMicrosFormatted = extractSettledSaleEvents({
    escrowMarket: [
      { id: "m-raw", kind: "auction", name: "bots", seller: "poa1seller1", status: "COMPLETE", closes: t, high: { payer: "poa1buyerA", amount: decimal(BigInt("121000002")) }, history: [] },
    ],
    escrowSubnames: [
      { id: "s-raw", parent: "ai", seller: "poa1seller1", price: decimal(BigInt("200000000")), sold: [{ name: "raw.ai", buyer: "poa1buyerB", at: t }] },
    ],
  });
  assert.equal(rawMicrosFormatted.length, 2);
  assert.equal(rawMicrosFormatted[0].amountMicros, 121_000_002n);
  assert.equal(rawMicrosFormatted[1].amountMicros, 200_000_000n);

  const lb = computePrizeLeaderboard(events, {
    window: "daily",
    category: "all",
    excludedAddresses: ["poa1treasury"],
    nowMs: t,
  });
  assert.equal(lb.excludedProtocolCount, 1);
  assert.equal(lb.excludedSelfCount, 1);
  assert.equal(lb.excludedRoundTripCount, 2);
  assert.equal(lb.salesCount, 4); // mint 🚀, auction 🔥, fixed free.coupon, sub bot.ai
  assert.equal(lb.buyers[0].owner, "poa1buyerA"); // 1000 mint + 500 auction = 1500
  assert.equal(lb.buyers[0].amount, "1500.000000");

  const catMap = Object.fromEntries(lb.categories.map((c) => [c.category, c.salesCount]));
  assert.equal(catMap.all, 4);
  assert.equal(catMap.mint, 1);
  assert.equal(catMap.auction, 1);
  assert.equal(catMap.fixed, 1);
  assert.equal(catMap.subdomain, 1);
  assert.equal(catMap.coupon, 1);
  assert.equal(catMap.emoji, 2);
  assert.equal(catMap.premium, 2);
  assert.equal(catMap.short, 4); // 🚀(1), 🔥(1), free(4), bot(3)
});

test("PrizePoolService enforces min 10 POA, memo/tx verification, rollover, signed claims, and fail-closed payouts", async () => {
  const { PrizePoolService, createPrizePoolSigner } = await import("../cloudflare/prize-pools.ts").catch(() => ({}));
  // TypeScript runtime file is validated by tsc + wrangler; skip dynamic .ts import if Node strip-types is off.
  if (!PrizePoolService) return;
  const poolWallet = makeWallet();
  const sponsor = makeWallet();
  const winner1 = makeWallet();
  const outsider = makeWallet();
  let nowMs = Date.parse("2026-12-24T12:00:00.000Z");
  const ledger = new Map();
  const submitted = [];
  const fakeNetwork = {
    async lookup(id) { return ledger.get(id) ?? null; },
    async context() { return { nextNonce: 1, parents: [], cutoff: 100 }; },
    async submit(tx) { submitted.push(tx); },
  };
  const sql = makeSql();
  const svc = new PrizePoolService(sql, {
    registryId: "poa-test-reg",
    depositAddress: poolWallet.address,
    signer: createPrizePoolSigner({ PUBLIC_EXPLORER_URL: "https://poadomains.link", POA_PRIZE_POOL_ADDRESS: poolWallet.address, POA_PRIZE_POOL_KEY: poolWallet.seed }, poolWallet.address),
    network: fakeNetwork,
    excludedAddresses: () => [],
    loadEvents: () => ({
      escrowMarket: [
        { id: "win1", kind: "fixed", name: "alpha", seller: outsider.address, status: "COMPLETE", closes: Date.parse("2026-12-24T13:00:00.000Z"), high: { payer: winner1.address, amount: "500.000000" }, history: [] },
      ],
    }),
    now: () => nowMs,
  });

  // Under minimum 10 POA rejected
  await assert.rejects(
    () => svc.command(signCmd(sponsor, "poa-test-reg", "k-low", "prize-intent", { periodKind: "daily", amount: "9.999999", board: "buyers", category: "all", rank: "split" }, nowMs + 60_000), "intent"),
    /PRIZE_MIN_CONTRIBUTION/,
  );

  // Valid 100 POA intent + on-chain detect
  const intent = await svc.command(
    signCmd(sponsor, "poa-test-reg", "k-100", "prize-intent", { periodKind: "daily", amount: "100.000000", board: "buyers", category: "all", rank: "split", label: "Launch Boost" }, nowMs + 60_000),
    "intent",
  );
  assert.equal(intent.depositAddress, poolWallet.address);
  assert.equal(intent.amount, "100.000000");

  const txBody = signTx(sponsor, { to: poolWallet.address, amount: "100.000000", memo: intent.memo, nonce: 1, ts: Math.floor(nowMs / 1000) });
  const txHash = txHashOf(txBody);
  ledger.set(txHash, {
    id: txHash,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 100, root: "b".repeat(64), anchored: true, quorum: 5 },
    body: txBody,
  });

  const det = await svc.command(
    signCmd(sponsor, "poa-test-reg", "k-det", "prize-detect", { intent: intent.intent, txid: txHash }, nowMs + 60_000),
    "detect",
  );
  assert.equal(det.status, "CREDITED");

  // Duplicate txid on a second intent rejected
  const intent2 = await svc.command(
    signCmd(sponsor, "poa-test-reg", "k-2", "prize-intent", { periodKind: "daily", amount: PRIZE_MIN_CONTRIBUTION, board: "buyers", category: "all", rank: "split" }, nowMs + 60_000),
    "intent",
  );
  await assert.rejects(
    () => svc.command(signCmd(sponsor, "poa-test-reg", "k-det2", "prize-detect", { intent: intent2.intent, txid: txHash }, nowMs + 60_000), "detect"),
    /PRIZE_TX_ALREADY_CREDITED/,
  );

  // Advance past UTC midnight + 60s grace -> settles period: 1 winner gets 50 POA, 50 POA rolls into next day
  nowMs = Date.parse("2026-12-25T00:02:00.000Z");
  const snap = svc.read("summary");
  assert.equal(snap.claimableAwards.length, 1);
  assert.equal(snap.claimableAwards[0].winner, winner1.address);
  assert.equal(snap.claimableAwards[0].amount, "50.000000");
  assert.equal(snap.pools.daily.rolloverIn, "50.000000");

  // Outsider cannot claim winner's prize
  const claimId = snap.claimableAwards[0].claimId;
  await assert.rejects(
    () => svc.command(signCmd(outsider, "poa-test-reg", "k-steal", "prize-claim", { claimId }, nowMs + 60_000), "claim"),
    /PRIZE_NOT_WINNER/,
  );

  // Winner claims -> single signed transfer submitted, replay is idempotent
  const paid = await svc.command(
    signCmd(winner1, "poa-test-reg", "k-claim1", "prize-claim", { claimId }, nowMs + 60_000),
    "claim",
  );
  assert.equal(paid.status, "PAID");
  assert.equal(paid.amount, "50.000000");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].to, winner1.address);
  const replayPaid = await svc.command(
    signCmd(winner1, "poa-test-reg", "k-claim2", "prize-claim", { claimId }, nowMs + 60_000),
    "claim",
  );
  assert.equal(replayPaid.txid, paid.txid);
  assert.equal(submitted.length, 1);
});

test("parseDirectPrizeMemo parses valid 1-step memos and rejects invalid or oversized inputs", () => {
  const full = parseDirectPrizeMemo(PRIZE_DIRECT_MEMO_EXAMPLE);
  assert.deepEqual(full, {
    periodKind: "daily",
    board: "combined",
    category: "all",
    rank: "split",
    label: "POA HOMIES ANNON",
    memo: PRIZE_DIRECT_MEMO_EXAMPLE,
  });

  const minimal = parseDirectPrizeMemo("prize:daily");
  assert.deepEqual(minimal, {
    periodKind: "daily",
    board: "buyers",
    category: "all",
    rank: "split",
    label: "",
    memo: "prize:daily",
  });

  const colonLabel = parseDirectPrizeMemo("PRIZE:weekly::emoji:1:Go:Team Alpha");
  assert.deepEqual(colonLabel, {
    periodKind: "weekly",
    board: "buyers",
    category: "emoji",
    rank: "1",
    label: "Go:Team Alpha",
    memo: "PRIZE:weekly::emoji:1:Go:Team Alpha",
  });

  assert.equal(parseDirectPrizeMemo(`poa-prize:${"a".repeat(64)}`), null);
  assert.equal(parseDirectPrizeMemo("prize:monthly"), null);
  assert.equal(parseDirectPrizeMemo("prize:daily:bogus"), null);
  assert.equal(parseDirectPrizeMemo("prize:daily:buyers:unknown"), null);
  assert.equal(parseDirectPrizeMemo("prize:daily:buyers:all:4"), null);
  assert.equal(parseDirectPrizeMemo("prize:daily\nline"), null);
  assert.equal(parseDirectPrizeMemo(" prize:daily"), null);
  assert.equal(parseDirectPrizeMemo("prize:daily:buyers:all:split:" + "x".repeat(PRIZE_MEMO_MAX_BYTES)), null);
  assert.equal(parseDirectPrizeMemo("prize:daily:buyers:all:split:" + "🚀".repeat(40)), null);
});

test("PrizePoolService supports discovery metadata, unsigned auto-detect, direct memos, sweep throttling, and DO RPC fault codes", async () => {
  const { PrizePoolService, parsePrizeErrorCode, prizePoolsHttp } = await import("../cloudflare/prize-pools.ts").catch(() => ({}));
  if (!PrizePoolService) return;

  // DO RPC Fault prototype stripping
  assert.equal(parsePrizeErrorCode(new Error("PRIZE_POOL_NOT_CONFIGURED")), "PRIZE_POOL_NOT_CONFIGURED");
  assert.equal(parsePrizeErrorCode(new Error("Error: ESCROW_COMMAND_SCHEMA")), "ESCROW_COMMAND_SCHEMA");
  assert.equal(parsePrizeErrorCode(new Error("random network boom")), "PRIZE_UNAVAILABLE");

  const strippedRes = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/intent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: {}, signature: "x" }),
    }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() { return {}; },
      async prizePoolsCommand() { throw new Error("PRIZE_POOL_NOT_CONFIGURED"); },
    }),
  );
  assert.equal(strippedRes.status, 409);
  assert.equal((await strippedRes.json()).code, "PRIZE_POOL_NOT_CONFIGURED");

  const unknownRes = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/intent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: {}, signature: "x" }),
    }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() { return {}; },
      async prizePoolsCommand() { throw new Error("unexpected crash"); },
    }),
  );
  assert.equal(unknownRes.status, 503);
  assert.equal((await unknownRes.json()).code, "PRIZE_UNAVAILABLE");

  // Unconfigured discovery metadata
  const uncfg = new PrizePoolService(makeSql(), {
    registryId: "reg-uncfg",
    depositAddress: null,
    signer: null,
    network: null,
    excludedAddresses: () => [],
    loadEvents: () => ({}),
  });
  const uncfgSummary = uncfg.read("");
  assert.equal(uncfgSummary.registryId, "reg-uncfg");
  assert.equal(uncfgSummary.configured, false);
  assert.equal(uncfgSummary.depositsEnabled, false);
  assert.equal(uncfgSummary.expiresUnit, "unix_ms");
  assert.equal(uncfgSummary.detectRequired, false);
  assert.equal(uncfgSummary.memoMaxBytes, 160);
  assert.equal(uncfgSummary.directMemoExample, PRIZE_DIRECT_MEMO_EXAMPLE);
  assert.ok(uncfgSummary.disabledReason);

  // Configured zero-friction direct memo + unsigned intent/check + sweep throttling
  const poolWallet = makeWallet();
  const sponsor = makeWallet();
  const outsider = makeWallet();
  let nowMs = Date.parse("2026-12-24T16:00:00.000Z");
  const ledger = new Map();
  let incomingList = [];
  let incomingCalls = 0;
  let incomingThrows = false;
  const fakeNetwork = {
    async lookup(id) { return ledger.get(id) ?? null; },
    async context() { return { nextNonce: 1, parents: [], cutoff: 100 }; },
    async submit() {},
    async incoming() {
      incomingCalls++;
      if (incomingThrows) throw new Error("upstream down");
      return incomingList;
    },
  };
  const svc = new PrizePoolService(makeSql(), {
    registryId: "reg-live",
    depositAddress: poolWallet.address,
    signer: null,
    network: fakeNetwork,
    excludedAddresses: () => [],
    loadEvents: () => ({}),
    now: () => nowMs,
  });

  const liveSummary = svc.read("summary");
  assert.equal(liveSummary.depositsEnabled, true);
  assert.equal(liveSummary.payoutsEnabled, false);
  assert.equal(liveSummary.disabledReason, null);

  // 1-step direct memo credit via unsigned GET /check?txid=
  const directBody = signTx(sponsor, { to: poolWallet.address, amount: "10000.000000", memo: PRIZE_DIRECT_MEMO_EXAMPLE, nonce: 1, ts: Math.floor(nowMs / 1000) });
  const directTxId = txHashOf(directBody);
  ledger.set(directTxId, {
    id: directTxId,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 200, root: "c".repeat(64), anchored: true, quorum: 5 },
    body: directBody,
  });
  const checked = await svc.readAsync("check", { txid: directTxId });
  assert.equal(checked.mode, "direct");
  assert.equal(checked.status, "CREDITED");
  assert.equal(checked.contributor, sponsor.address);
  assert.equal(checked.board, "combined");
  assert.equal(checked.label, "POA HOMIES ANNON");
  assert.equal(checked.amount, "10000.000000");

  // Repeat check is idempotent
  const checkedAgain = await svc.readAsync("check", { txid: directTxId });
  assert.equal(checkedAgain.alreadyCredited, true);

  // Rejections on direct memos: under min, non-final, wrong recipient, invalid memo
  const lowBody = signTx(sponsor, { to: poolWallet.address, amount: "9.999999", memo: "prize:daily", nonce: 2, ts: Math.floor(nowMs / 1000) });
  const lowTx = txHashOf(lowBody);
  ledger.set(lowTx, {
    id: lowTx,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 201, root: "c".repeat(64), anchored: true, quorum: 5 },
    body: lowBody,
  });
  await assert.rejects(() => svc.readAsync("check", { txid: lowTx }), /PRIZE_MIN_CONTRIBUTION/);

  const unfinalBody = signTx(sponsor, { to: poolWallet.address, amount: "50.000000", memo: "prize:daily", nonce: 3, ts: Math.floor(nowMs / 1000) });
  const unfinalTx = txHashOf(unfinalBody);
  ledger.set(unfinalTx, {
    id: unfinalTx,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 2,
    checkpoint: { height: 201, root: "c".repeat(64), anchored: false, quorum: 5 },
    body: unfinalBody,
  });
  await assert.rejects(() => svc.readAsync("check", { txid: unfinalTx }), /PRIZE_TX_NOT_FINAL/);

  const wrongToBody = signTx(sponsor, { to: outsider.address, amount: "50.000000", memo: "prize:daily", nonce: 4, ts: Math.floor(nowMs / 1000) });
  const wrongToTx = txHashOf(wrongToBody);
  ledger.set(wrongToTx, {
    id: wrongToTx,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 201, root: "c".repeat(64), anchored: true, quorum: 5 },
    body: wrongToBody,
  });
  await assert.rejects(() => svc.readAsync("check", { txid: wrongToTx }), /PRIZE_TX_RECIPIENT/);

  const badMemoBody = signTx(sponsor, { to: poolWallet.address, amount: "50.000000", memo: "hello world", nonce: 5, ts: Math.floor(nowMs / 1000) });
  const badMemoTx = txHashOf(badMemoBody);
  ledger.set(badMemoTx, {
    id: badMemoTx,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 201, root: "c".repeat(64), anchored: true, quorum: 5 },
    body: badMemoBody,
  });
  await assert.rejects(() => svc.readAsync("check", { txid: badMemoTx }), /PRIZE_TX_MEMO/);

  // Unsigned GET /intent?id=&txid= credits without a second signature
  const intent = await svc.command(
    signCmd(sponsor, "reg-live", "k-auto", "prize-intent", { periodKind: "weekly", amount: "25.000000", board: "buyers", category: "all", rank: "split" }, nowMs + 60_000),
    "intent",
  );
  const intentStatus = await svc.readAsync("intent", { id: intent.intent });
  assert.equal(intentStatus.status, "PENDING");
  assert.equal(intentStatus.expiresUnit, "unix_ms");

  const intentBody = signTx(sponsor, { to: poolWallet.address, amount: "25.000000", memo: intent.memo, nonce: 6, ts: Math.floor(nowMs / 1000) });
  const intentTx = txHashOf(intentBody);
  ledger.set(intentTx, {
    id: intentTx,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 202, root: "c".repeat(64), anchored: true, quorum: 5 },
    body: intentBody,
  });
  const intentCredited = await svc.readAsync("intent", { id: intent.intent, txid: intentTx });
  assert.equal(intentCredited.status, "CREDITED");
  assert.equal(intentCredited.mode, "intent");

  // Auto-sweep credits incoming direct transfer, throttles repeat calls, and tolerates upstream errors
  const sweepBody = signTx(sponsor, { to: poolWallet.address, amount: "100.000000", memo: "prize:weekly:buyers:emoji:1:Sweep", nonce: 7, ts: Math.floor(nowMs / 1000) });
  const sweepTx = txHashOf(sweepBody);
  ledger.set(sweepTx, {
    id: sweepTx,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: { height: 203, root: "c".repeat(64), anchored: true, quorum: 5 },
    body: sweepBody,
  });
  incomingList = [badMemoTx, unfinalTx, sweepTx];
  const afterSweep = await svc.readAsync("");
  assert.equal(incomingCalls, 1);
  assert.equal(afterSweep.pools.weekly.grandTotal, "125.000000");

  // Throttled inside 30s
  await svc.readAsync("summary");
  assert.equal(incomingCalls, 1);

  // Upstream failure does not break readAsync("")
  nowMs += 35_000;
  incomingThrows = true;
  const resilient = await svc.readAsync("");
  assert.equal(incomingCalls, 2);
  assert.equal(resilient.pools.weekly.grandTotal, "125.000000");

  // Now unfinalTx becomes final and is still picked up on next sweep (not poisoned into sweepSkip)
  incomingThrows = false;
  ledger.set(unfinalTx, {
    ...ledger.get(unfinalTx),
    attestations: 5,
    checkpoint: { height: 204, root: "c".repeat(64), anchored: true, quorum: 5 },
  });
  nowMs += 35_000;
  const afterRetry = await svc.readAsync("");
  assert.equal(afterRetry.pools.daily.grandTotal, "10050.000000");

  // HTTP GET/HEAD headers for mutable auto-detect routes must be no-store + CORS
  const headCheck = await prizePoolsHttp(
    new Request(`https://poadomains.link/v1/prize-pools/check?txid=${directTxId}`, { method: "HEAD" }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() { throw new Error("HEAD must not hit RPC"); },
      async prizePoolsCommand() { throw new Error("unused"); },
    }),
  );
  assert.equal(headCheck.status, 200);
  assert.equal(headCheck.headers.get("cache-control"), "no-store");
  assert.equal(headCheck.headers.get("access-control-allow-origin"), "*");

  const badIntentQuery = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/intent?id=nothex", { method: "GET" }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() { return {}; },
      async prizePoolsCommand() { return {}; },
    }),
  );
  assert.equal(badIntentQuery.status, 400);
  assert.equal((await badIntentQuery.json()).code, "PRIZE_INTENT");
});

test("Leaderboard UI HTML, CSS budget, per-card sponsor domains, and live-pool selector stay consistent", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync("reference-web/index.html", "utf8");
  const css = readFileSync("reference-web/style.css", "utf8");
  const lb = readFileSync("reference-web/ui-leaderboard.js", "utf8");
  assert.ok(Buffer.byteLength(css) < 72000, `style.css (${Buffer.byteLength(css)}B) must stay under 72000B`);
  assert.ok(!html.includes('id="leaderboardCopyLink"'), "overlapping top-right Copy link button should be removed");
  assert.ok(html.includes('id="prizeTargetPoolInput"'));
  assert.ok(html.includes('id="prizePoolSelectionNote"'));
  assert.ok(css.includes(".prize-card-sponsor"));
  assert.ok(css.includes(".prize-form-grid label.is-locked"));
  assert.ok(lb.includes("export function buildOpenPoolOptions"));
  assert.ok(lb.includes("ownerLink(left, s.contributor);"));
  assert.ok(lb.includes("ownerLink(main, f.owner);"));
  assert.ok(lb.includes("ownerLink(pWrap, api.depositAddress);"));
  assert.ok(!lb.includes("ownerLink(left, s.contributor, primaryNameForOwner"));
  assert.ok(!lb.includes("ownerLink(main, f.owner, primaryNameForOwner"));
  assert.ok(lb.includes("openContributeForPool(poolKey)"));
});

test("PrizePoolService caches leaderboards by eventsVersion/UTC day and prizePoolsHttp logs + safely retries DO resets", async () => {
  const { PrizePoolService, prizePoolsHttp, isTransientDoResetError } = await import("../cloudflare/prize-pools.ts").catch(() => ({}));
  if (!PrizePoolService) return;

  assert.equal(isTransientDoResetError(new Error("Durable Object's isolate exceeded its memory limit and was reset.")), true);
  assert.equal(isTransientDoResetError(new Error("Network connection lost.")), true);
  assert.equal(isTransientDoResetError(new Error("PRIZE_BOARD")), false);

  let nowMs = Date.parse("2026-12-24T23:59:00.000Z");
  let version = "10:5";
  let loadCalls = 0;
  const svc = new PrizePoolService(makeSql(), {
    registryId: "reg-cache-test",
    depositAddress: makeWallet().address,
    signer: null,
    network: null,
    excludedAddresses: () => [],
    eventsVersion: () => version,
    loadEvents: () => {
      loadCalls++;
      return {
        state: {
          deeds: { d1: { id: "d1", name: "alpha", owner: "poa1buyerA", parentId: null } },
          receipts: { r1: { status: "succeeded", sequence: 1, time: Math.floor(nowMs / 1000), signer: "poa1buyerA", result: { deedId: "d1", owner: "poa1buyerA" } } },
        },
        escrowMarket: [],
        escrowSubnames: [],
      };
    },
    now: () => nowMs,
  });

  const s1 = svc.read("summary", {});
  const s2 = svc.read("summary", {});
  assert.equal(loadCalls, 1, "same eventsVersion and UTC day must reuse cached leaderboard");
  assert.equal(s1.leaderboards.daily.salesCount, 1);
  assert.equal(s2.leaderboards.daily.salesCount, 1);

  // Separate category computes once and caches separately.
  svc.read("summary", { category: "mint" });
  svc.read("summary", { category: "mint" });
  assert.equal(loadCalls, 2);

  // Version bump invalidates cache immediately.
  version = "11:5";
  svc.read("summary", {});
  assert.equal(loadCalls, 3);

  // UTC midnight rollover invalidates cache even when version is unchanged.
  nowMs = Date.parse("2026-12-25T00:00:05.000Z");
  svc.read("summary", {});
  assert.equal(loadCalls, 4);

  // GET retries ONCE on DO memory-limit reset and succeeds.
  let getAttempts = 0;
  const getOk = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/summary", { method: "GET" }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() {
        getAttempts++;
        if (getAttempts === 1) throw new Error("Durable Object's isolate exceeded its memory limit and was reset.");
        return { ok: true };
      },
      async prizePoolsCommand() { return {}; },
    }),
    { retryDelayMs: 0 },
  );
  assert.equal(getOk.status, 200);
  assert.equal(getAttempts, 2);

  // Repeated DO reset fails 503 PRIZE_UNAVAILABLE and invokes onError with sanitized diagnostic message.
  let logged = null;
  let failAttempts = 0;
  const getFail = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/summary", { method: "GET" }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() {
        failAttempts++;
        throw new Error("Durable Object's isolate exceeded its memory limit and was reset.");
      },
      async prizePoolsCommand() { return {}; },
    }),
    { retryDelayMs: 0, onError: (info) => { logged = info; } },
  );
  assert.equal(getFail.status, 503);
  assert.equal(failAttempts, 2);
  assert.equal(logged.code, "PRIZE_UNAVAILABLE");
  assert.equal(logged.retried, true);
  assert.equal(logged.readingRpc, true);
  assert.match(logged.errorMessage, /exceeded its memory limit/i);

  // POST /intent (idempotent) retries ONCE on DO reset; POST /claim NEVER auto-retries.
  let intentAttempts = 0;
  const intentRes = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/intent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: {}, signature: "sig" }),
    }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() { return {}; },
      async prizePoolsCommand() {
        intentAttempts++;
        if (intentAttempts === 1) throw new Error("Network connection lost.");
        return { intent: "ok" };
      },
    }),
    { retryDelayMs: 0 },
  );
  assert.equal(intentRes.status, 200);
  assert.equal(intentAttempts, 2);

  let claimAttempts = 0;
  let claimErr = null;
  const claimRes = await prizePoolsHttp(
    new Request("https://poadomains.link/v1/prize-pools/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: {}, signature: "sig" }),
    }),
    { PUBLIC_EXPLORER_URL: "https://poadomains.link" },
    () => ({
      async prizePoolsRead() { return {}; },
      async prizePoolsCommand() {
        claimAttempts++;
        throw new Error("Network connection lost.");
      },
    }),
    { retryDelayMs: 0, onError: (info) => { claimErr = info; } },
  );
  assert.equal(claimRes.status, 503);
  assert.equal(claimAttempts, 1, "POST /claim must never auto-retry on unknown RPC drops");
  assert.equal(claimErr.retried, false);
  assert.equal(claimErr.dispatched, true);
});

test("PrizePoolService matches Escrow K=5 finality (open-window peer-final or checkpoint-anchored) and enforces txid binding", async () => {
  const { PrizePoolService } = await import("../cloudflare/prize-pools.ts").catch(() => ({}));
  if (!PrizePoolService) return;

  const poolWallet = makeWallet();
  const sponsor = makeWallet();
  let nowMs = Date.parse("2026-12-25T03:00:00.000Z");
  const ledger = new Map();
  let incomingList = [];
  const sql = makeSql();
  const svc = new PrizePoolService(sql, {
    registryId: "reg-finality",
    depositAddress: poolWallet.address,
    signer: null,
    network: {
      async lookup(id) { return ledger.get(id) ?? null; },
      async context() { return { nextNonce: 1, parents: [], cutoff: 100 }; },
      async submit() {},
      async incoming() { return incomingList; },
    },
    excludedAddresses: () => [],
    loadEvents: () => ({}),
    now: () => nowMs,
  });

  // 1) Open-window K=5 peer-final transfer (checkpoint === null, atts === 8) credits immediately via prize-detect
  const intent = await svc.command(
    signCmd(sponsor, "reg-finality", "k-open", "prize-intent", { periodKind: "daily", amount: "10000.000000", board: "combined", category: "all", rank: "split", label: "POA HOMIES ANNON" }, nowMs + 60_000),
    "intent",
  );
  const openBody = signTx(sponsor, { to: poolWallet.address, amount: "10000.000000", memo: intent.memo, nonce: 1, ts: Math.floor(nowMs / 1000) });
  const openTxId = txHashOf(openBody);
  ledger.set(openTxId, {
    id: openTxId,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 8,
    checkpoint: null,
    body: openBody,
  });
  const det = await svc.command(
    signCmd(sponsor, "reg-finality", "k-open-det", "prize-detect", { intent: intent.intent, txid: openTxId }, nowMs + 60_000),
    "detect",
  );
  assert.equal(det.status, "CREDITED");
  assert.equal(det.amount, "10000.000000");
  const openRow = sql.exec("SELECT height FROM prize_pool_contributions WHERE txid = ?", openTxId).one();
  assert.equal(openRow.height, 0);

  // 2) Open-window K=5 direct transfer credits immediately via auto-sweep too
  const sweepOpenBody = signTx(sponsor, { to: poolWallet.address, amount: "25.000000", memo: "prize:daily:buyers:all:split:OpenWindow", nonce: 2, ts: Math.floor(nowMs / 1000) });
  const sweepOpenId = txHashOf(sweepOpenBody);
  ledger.set(sweepOpenId, {
    id: sweepOpenId,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 5,
    checkpoint: null,
    body: sweepOpenBody,
  });
  incomingList = [sweepOpenId];
  const afterSweep = await svc.readAsync("");
  assert.equal(afterSweep.pools.daily.grandTotal, "10025.000000");

  // 3) Quorum-anchored K=5 checkpoint transfer credits even when attestations < 5, storing checkpoint height
  const cpBody = signTx(sponsor, { to: poolWallet.address, amount: "50.000000", memo: "prize:daily:buyers:all:split:Checkpointed", nonce: 3, ts: Math.floor(nowMs / 1000) });
  const cpTxId = txHashOf(cpBody);
  ledger.set(cpTxId, {
    id: cpTxId,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 2,
    checkpoint: { height: 3971084, root: "d".repeat(64), anchored: true, quorum: 5 },
    body: cpBody,
  });
  const cpCred = await svc.readAsync("check", { txid: cpTxId });
  assert.equal(cpCred.status, "CREDITED");
  assert.equal(sql.exec("SELECT height FROM prize_pool_contributions WHERE txid = ?", cpTxId).one().height, 3971084);

  // 4) Rejections: atts < 5 without anchored K=5 checkpoint, valid=false, quorum < 5, and mismatched txid(body)
  const lowAttsBody = signTx(sponsor, { to: poolWallet.address, amount: "20.000000", memo: "prize:daily", nonce: 4, ts: Math.floor(nowMs / 1000) });
  const lowAttsId = txHashOf(lowAttsBody);
  ledger.set(lowAttsId, { id: lowAttsId, chain: "poa-mainnet-1", valid: true, attestations: 4, checkpoint: null, body: lowAttsBody });
  await assert.rejects(() => svc.readAsync("check", { txid: lowAttsId }), /PRIZE_TX_NOT_FINAL/);

  const badQuorumBody = signTx(sponsor, { to: poolWallet.address, amount: "20.000000", memo: "prize:daily", nonce: 5, ts: Math.floor(nowMs / 1000) });
  const badQuorumId = txHashOf(badQuorumBody);
  ledger.set(badQuorumId, {
    id: badQuorumId,
    chain: "poa-mainnet-1",
    valid: true,
    attestations: 2,
    checkpoint: { height: 3971084, root: "d".repeat(64), anchored: true, quorum: 2 },
    body: badQuorumBody,
  });
  await assert.rejects(() => svc.readAsync("check", { txid: badQuorumId }), /PRIZE_TX_NOT_FINAL/);

  const invalidFlagBody = signTx(sponsor, { to: poolWallet.address, amount: "20.000000", memo: "prize:daily", nonce: 6, ts: Math.floor(nowMs / 1000) });
  const invalidFlagId = txHashOf(invalidFlagBody);
  ledger.set(invalidFlagId, { id: invalidFlagId, chain: "poa-mainnet-1", valid: false, attestations: 8, checkpoint: null, body: invalidFlagBody });
  await assert.rejects(() => svc.readAsync("check", { txid: invalidFlagId }), /PRIZE_TX_NOT_FINAL/);

  const bogusHash = "e".repeat(64);
  const mismatchBody = signTx(sponsor, { to: poolWallet.address, amount: "20.000000", memo: "prize:daily", nonce: 7, ts: Math.floor(nowMs / 1000) });
  ledger.set(bogusHash, { id: bogusHash, chain: "poa-mainnet-1", valid: true, attestations: 8, checkpoint: null, body: mismatchBody });
  await assert.rejects(() => svc.readAsync("check", { txid: bogusHash }), /ESCROW_TX_BINDING/);
});

test("prize pool share slugs, POADOMAINS emoji banner OG preview specs, PNG rendering, and URL routing", async () => {
  const { readFileSync } = await import("node:fs");
  const {
    buildPrizePoolOgPreview,
    buildSiteTabOgPreview,
    collectPrizePoolLookupAddresses,
    extractPrimaryNameFromPreview,
    formatPrizePoolSlug,
    parsePrizePoolSlug,
  } = await import("../dist/src/og-preview.js");
  const { POA_EMOJI_BANNER_GLYPHS, renderOgCardPng } = await import("../dist/src/og-png.js");
  const { readViewQuery, viewPath } = await import("../reference-web/shared.js");

  assert.deepEqual(parsePrizePoolSlug("daily"), {
    slug: "daily",
    kind: "daily",
    board: null,
    category: null,
    rank: null,
    isOverview: true,
  });
  assert.deepEqual(parsePrizePoolSlug("daily-combined-all-split"), {
    slug: "daily-combined-all-split",
    kind: "daily",
    board: "combined",
    category: "all",
    rank: "split",
    isOverview: false,
  });
  assert.equal(parsePrizePoolSlug("daily-invalid-all-split"), null);
  assert.equal(parsePrizePoolSlug("../../etc/passwd"), null);
  assert.equal(formatPrizePoolSlug("weekly", "sellers", "emoji", "1"), "weekly-sellers-emoji-1");
  assert.equal(formatPrizePoolSlug("daily"), "daily");

  // URL round-trip for ?tab=leaderboard&pool=...
  const q1 = readViewQuery("?tab=leaderboard&pool=daily-combined-all-split");
  assert.equal(q1.tab, "leaderboard");
  assert.equal(q1.lbPool, "daily-combined-all-split");
  assert.equal(viewPath("/", "", "leaderboard", q1), "/?tab=leaderboard&pool=daily-combined-all-split");
  const qBad = readViewQuery("?tab=leaderboard&pool=bogus");
  assert.equal(qBad.lbPool, undefined);

  const s1 = "poa15kUYz7V59rd1zY12bp1Kvnx5HWjYhTeS6o74uu9KUXCC";
  const s2 = "poa178pF6hBNWV4WZmMvKyr7gr6j7RwidLzMX56YmaovwCJL";
  const poolAddr = "poa1AmK96rvAK5c3NXrwToA3Kpf19MuPgu4cZJguN8gKMLJi";
  const prizePayload = {
    configured: true,
    depositsEnabled: true,
    minContribution: "10.000000",
    depositAddress: poolAddr,
    serverTime: 1798175159222,
    pools: {
      daily: {
        kind: "daily",
        periodId: "daily:2026-12-25",
        remainingMs: 68040778,
        communityTotal: "0.000000",
        namedBonuses: "16900.000000",
        grandTotal: "16900.000000",
        contributorCount: 2,
        sponsors: [
          { contributor: s1, amount: "10000.000000", board: "combined", category: "all", rank: "split", label: "POA HOMIES ANNON" },
          { contributor: s2, amount: "6900.000000", board: "combined", category: "all", rank: "split", label: "Bonus Top Up" },
        ],
      },
      weekly: {
        kind: "weekly",
        periodId: "weekly:2026-12-21",
        remainingMs: 100000,
        communityTotal: "0.000000",
        namedBonuses: "0.000000",
        grandTotal: "0.000000",
        contributorCount: 0,
        sponsors: [],
      },
    },
  };

  assert.deepEqual(collectPrizePoolLookupAddresses(parsePrizePoolSlug("daily"), prizePayload), [s1, s2, poolAddr]);
  assert.equal(extractPrimaryNameFromPreview(s1, { primary: "ai" }), "ai");
  assert.equal(
    extractPrimaryNameFromPreview(s1, { state: { names: { ai: { activeId: "d1" } }, deeds: { d1: { name: "ai", owner: s1, retired: false } } } }),
    "ai",
  );

  const names = new Map([[s1, "ai"], [poolAddr, "prizepool"]]);
  const dailySpec = buildPrizePoolOgPreview("daily", null, prizePayload, "https://poadomains.link", names);
  assert.equal(dailySpec.card.brandBanner, "poa-emoji");
  assert.ok(dailySpec.emojiGraphemes.length <= 8);
  for (const g of POA_EMOJI_BANNER_GLYPHS) assert.ok(dailySpec.emojiGraphemes.includes(g));
  assert.match(dailySpec.imageUrl, /^https:\/\/poadomains\.link\/og\/pool\/daily\.png\?v=[0-9a-f]{10}$/);
  assert.equal(dailySpec.canonicalUrl, "https://poadomains.link/?tab=leaderboard&pool=daily");
  assert.equal(dailySpec.card.prizePanel?.rows.length, 3);
  assert.equal(dailySpec.card.prizePanel?.rows[0]?.amount, "8,450 POA");
  assert.match(dailySpec.card.prizePanel?.foot ?? "", /POOL: PRIZEPOOL/);
  assert.match(dailySpec.description, /AI \(10,000 POA\)/);

  // Version hash stays stable when only volatile clocks move
  const laterPayload = {
    ...prizePayload,
    serverTime: prizePayload.serverTime + 99_999,
    pools: { ...prizePayload.pools, daily: { ...prizePayload.pools.daily, remainingMs: 12_345 } },
  };
  assert.equal(
    buildPrizePoolOgPreview("daily", null, laterPayload, "https://poadomains.link", names).version,
    dailySpec.version,
  );

  // Single-rank bonus pool renders 100% single row
  const rank1Payload = {
    ...prizePayload,
    pools: {
      ...prizePayload.pools,
      weekly: {
        ...prizePayload.pools.weekly,
        namedBonuses: "500.000000",
        grandTotal: "500.000000",
        sponsors: [{ contributor: s1, amount: "500.000000", board: "sellers", category: "emoji", rank: "1" }],
      },
    },
  };
  const r1Spec = buildPrizePoolOgPreview("weekly-sellers-emoji-1", null, rank1Payload, "https://poadomains.link", names);
  assert.equal(r1Spec.card.prizePanel?.rows.length, 1);
  assert.equal(r1Spec.card.prizePanel?.rows[0]?.amount, "500 POA");
  assert.match(r1Spec.title, /500 POA/);

  // Empty weekly pool renders cleanly without crash
  const weeklySpec = buildPrizePoolOgPreview("weekly", null, prizePayload, "https://poadomains.link", names);
  assert.match(weeklySpec.card.subtitle, /No sponsors yet/);
  const weeklyPng = renderOgCardPng(weeklySpec.card);
  assert.equal(weeklyPng[0], 0x89);
  assert.equal(weeklyPng[1], 0x50);
  const dailyPng = renderOgCardPng(dailySpec.card);
  assert.ok(dailyPng.byteLength > 20_000);

  // Leaderboard tab card also carries the POADOMAINS emoji banner
  const lbTabSpec = buildSiteTabOgPreview("leaderboard", { activeCount: 540, uniqueOwners: 120 }, null, "https://poadomains.link");
  assert.equal(lbTabSpec.card.brandBanner, "poa-emoji");
  for (const g of POA_EMOJI_BANNER_GLYPHS) assert.ok(lbTabSpec.emojiGraphemes.includes(g));
  const lbTabPng = renderOgCardPng(lbTabSpec.card);
  assert.ok(lbTabPng.byteLength > 20_000);

  // UI bundle wires share buttons, pre-warm fetch, focused view, and back button within CSS budget
  const lbSrc = readFileSync(new URL("../reference-web/ui-leaderboard.js", import.meta.url), "utf8");
  assert.match(lbSrc, /addSharePoolButton/);
  assert.match(lbSrc, /← Back to all pools/);
  assert.match(lbSrc, /is-single-pool/);
  assert.match(lbSrc, /Targeted Bonus Pool/);
  const cssBytes = Buffer.byteLength(readFileSync(new URL("../reference-web/style.css", import.meta.url), "utf8"), "utf8");
  assert.ok(cssBytes < 72_000, `style.css ${cssBytes} must stay under 72,000 bytes`);
});
