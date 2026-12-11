// End-to-end workerd/SQLite runtime test for GET /v1/quote and MCP quote_domain across live escrow.
// Uses ephemeral synthetic keys and mocked PoA chain reads only; zero external network I/O.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from "miniflare";
import { nativePrincipal, signBody } from "../../dist/src/auth.js";
import { canonical } from "../../dist/src/core.js";
import { buildMetadataWitness } from "../../dist/src/interface.js";
import { base58 } from "../../dist/src/native-crypto.js";

const root = resolve(import.meta.dirname, "../..");
const adminToken = "local-quote-admin-".padEnd(32, "q");
const engineSha = "2deb1c96fdcbd9f39df9dc51dd2c11a8a27d2feb933bba31752fd3298498b847";
const paramsSha = "0c2c310878986bacf01d8906df8d6abf9146b0cbf774f41ff11fdcfbda446189";

// Synthetic ephemeral escrow & buyer Ed25519 keypairs (generated per run, never committed).
const escrowPair = generateKeyPairSync("ed25519");
const escrowWallet = nativePrincipal(escrowPair.privateKey);
const escrowSeed = escrowPair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
const escrowSecret = base58(escrowSeed);

const buyerPair = generateKeyPairSync("ed25519");
const buyerAddr = nativePrincipal(buyerPair.privateKey);

const bundle = await build({
  stdin: {
    contents:
      'export { default } from "./cloudflare/worker.ts";\n' +
      'import { PoaRegistry as BasePoaRegistry } from "./cloudflare/registry.ts";\n' +
      'export class PoaRegistry extends BasePoaRegistry { testRunAlarm() { return this.alarm(); } }\n',
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  external: ["cloudflare:workers", "node:*"],
  alias: { "#poa-unicode-data": resolve(root, "cloudflare/unicode-data.ts") },
  loader: { ".txt": "text" },
});

const digestHex = (v) => createHash("sha256").update(canonical(v)).digest("hex");
function makeSignedTransfer(fromKey, fromAddr, toAddr, amount, memo, nonce, ts) {
  const unsigned = {
    type: "transfer",
    cid: "poa-mainnet-1",
    from: fromAddr,
    to: toAddr,
    amount,
    memo,
    nonce,
    parents: [],
    ts,
  };
  const sig = base58(sign(null, Buffer.from(canonical(unsigned)), fromKey));
  return { id: digestHex(unsigned), body: { ...unsigned, sig } };
}
function signEscrowCmd(key, actor, registryId, keyName, action, params, nowSec) {
  const command = {
    domain: "poa-domains.escrow.v1",
    chainId: "poa-mainnet-1",
    registryId,
    actor,
    key: keyName,
    expires: nowSec + 1800,
    action,
    params,
  };
  const signature = base58(sign(null, Buffer.from(canonical(command)), key));
  return { command, signature };
}

function createRuntime({ stale = false, escrowEnabled = "true", persistDir, inspectDo = false } = {}) {
  const deposits = new Map();
  let escrowBalanceMicros = 0n;
  let denied = 0;
  let cutoff = Math.floor(Date.now() / 1000) - 60;

  async function outbound(req) {
    const u = new URL(req.url);
    if (req.method !== "GET" || u.origin !== "https://minepoa.com") {
      denied++;
      throw Error("LOCAL_TEST_DENIED_OUTBOUND: " + req.url);
    }
    if (u.pathname.endsWith("/api/status")) {
      return Response.json({
        K: 5,
        chain_id: "poa-mainnet-1",
        checkpoint_height: 17,
        checkpoint: { height: 17, cutoff_ts: cutoff },
        as_of: new Date(Date.now() - (stale ? 86400000 : 0)).toISOString(),
        stale: false,
        state_root: "a".repeat(64),
      });
    }
    if (u.pathname.endsWith("/api/network-facts")) {
      return Response.json({ chain_id: "poa-mainnet-1", engine_sha256: engineSha, params_sha256: paramsSha });
    }
    if (u.pathname.endsWith("/api/explorer/address/" + escrowWallet)) {
      const bal = `${escrowBalanceMicros / 1_000_000n}.${String(escrowBalanceMicros % 1_000_000n).padStart(6, "0")}`;
      return Response.json({
        address: escrowWallet,
        balance: bal,
        balance_as_of: { checkpoint_height: 17 },
        txs: [...deposits.values()].map((d) => ({
          id: d.id,
          type: "transfer",
          from_addr: d.body.from,
          to_addr: d.body.to,
          amount: d.body.amount,
          memo: d.body.memo,
          ts: d.body.ts,
          height: 17,
        })),
      });
    }
    const txMatch = /\/api\/explorer\/tx\/([0-9a-f]{64})$/.exec(u.pathname);
    if (txMatch) {
      const hit = deposits.get(txMatch[1]);
      if (!hit) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({
        id: hit.id,
        type: "transfer",
        from_addr: hit.body.from,
        to_addr: hit.body.to,
        amount: hit.body.amount,
        memo: hit.body.memo,
        atts: 5,
        final: true,
        checkpoint_height: 17,
        body: hit.body,
      });
    }
    const rcptMatch = /\/api\/receipt\/([0-9a-f]{64})$/.exec(u.pathname);
    if (rcptMatch) {
      const hit = deposits.get(rcptMatch[1]);
      if (!hit) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({
        txid: hit.id,
        ts: hit.body.ts,
        status: "included",
        height: 17,
        checkpoint_covered: true,
      });
    }
    denied++;
    throw Error("LOCAL_TEST_DENIED_OUTBOUND: " + req.url);
  }

  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      cf: false,
      ...(persistDir ? { resourcePersistencePath: persistDir } : {}),
      log: new Log(LogLevel.ERROR),
      telemetry: { enabled: false },
      workers: [
        {
          name: "quote-live-test",
          rootPath: root,
          modules: true,
          script: bundle.outputFiles[0].text,
          compatibilityDate: "2026-11-08",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            POA_ESCROW_ENABLED: escrowEnabled,
            POA_ESCROW_NETWORK_WRITES: "approved-v1",
            POA_ESCROW_NEW_NAMES: "approved-v1",
            POA_ESCROW_SUBNAMES: "approved-v1",
            POA_ESCROW_PER_TX: "250000.000000",
            POA_ESCROW_DAILY: "1000000.000000",
            POA_ESCROW_ADDRESS: escrowWallet,
            POA_ESCROW_KEY: escrowSecret,
            ESCROW_ADMIN_TOKEN: adminToken,
            PUBLIC_EXPLORER_URL: "https://poadomains.link",
            BACKEND_HOST: "poadomains-registry.maxinfeld-artshow.workers.dev",
          },
          durableObjects: { REGISTRY: { className: "PoaRegistry", useSQLite: true } },
          ratelimits: { MCP_RATE_LIMITER: { namespace_id: "94", simple: { limit: 1000, period: 60 } } },
          outboundService: outbound,
        },
      ],
    }),
    ...(inspectDo ? { unsafeInspectDurableObjects: true } : {}),
  });

  return {
    mf,
    addDeposit(tx) {
      deposits.set(tx.id, tx);
      escrowBalanceMicros += BigInt(tx.body.amount.replace(".", ""));
      cutoff = Math.max(cutoff, tx.body.ts + 1);
    },
    getDenied: () => denied,
  };
}

let rpcCounter = 0;
async function mcpQuote(mf, args) {
  const res = await mf.dispatchFetch("https://poadomains.link/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcCounter,
      method: "tools/call",
      params: { name: "quote_domain", arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const rpc = await res.json();
  assert.ok(!rpc.error, JSON.stringify(rpc));
  return rpc.result;
}
async function restQuote(mf, params) {
  const qs = new URLSearchParams(params).toString();
  const res = await mf.dispatchFetch("https://poadomains.link/v1/quote" + (qs ? "?" + qs : ""), {
    method: "GET",
    headers: { "x-request-id": "quote-parity-1" },
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const stripVolatile = (obj) => {
  const { requestId, observedServerTime, ...rest } = obj;
  return rest;
};

// --- Main live-escrow runtime suite ---
const rt = createRuntime({ stale: false });
const { mf } = rt;
try {
  const cap = await (await mf.dispatchFetch("https://poadomains.link/v1/capabilities")).json();
  const registryId = cap.registryId;

  // Reconcile & unpause escrow via real admin endpoint
  const adminCall = async (body) => {
    const r = await mf.dispatchFetch("https://poadomains.link/v1/admin/escrow", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + adminToken },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return r.json();
  };
  await adminCall({ action: "reconcile" });
  await adminCall({ action: "pause", paused: false });

  // Verify live escrow capabilities are open and match quote prices
  const escCap = await (await mf.dispatchFetch("https://poadomains.link/v1/escrow/capabilities")).json();
  assert.equal(escCap.enabled, true);
  assert.equal(escCap.paused, false);
  assert.equal(escCap.held, false);

  // 1. Available root name (standard + single-emoji premium) matches /v1/escrow/capabilities
  const stdRest = await restQuote(mf, { name: "freshquote" });
  assert.equal(stdRest.status, 200, JSON.stringify(stdRest.body));
  assert.equal(stdRest.body.available, true);
  assert.equal(stdRest.body.purchasable, true);
  assert.equal(stdRest.body.pricePoa, escCap.newNameCheckout.prices.standard);
  assert.equal(stdRest.body.priceMicros, escCap.newNameCheckout.prices.micros.standard);
  assert.equal(stdRest.body.priceSource, "treasury");
  assert.equal(stdRest.body.checkoutEnabled, true);
  assert.equal(stdRest.body.escrowAddress, escCap.address);
  const stdMcp = await mcpQuote(mf, { name: "freshquote" });
  assert.equal(stdMcp.isError, false);
  assert.deepEqual(stripVolatile(stdMcp.structuredContent), stripVolatile(stdRest.body));

  const premRest = await restQuote(mf, { name: "🦊" });
  assert.equal(premRest.status, 200);
  assert.equal(premRest.body.tier, "premium");
  assert.equal(premRest.body.pricePoa, escCap.newNameCheckout.prices.premium);
  assert.equal(premRest.body.priceMicros, escCap.newNameCheckout.prices.micros.premium);
  assert.equal(premRest.body.priceSource, "treasury");

  // Fund buyer with 400 POA and mint 3 real permanent root domains through real escrow checkout
  const nowSec = Math.floor(Date.now() / 1000);
  const postEscrow = async (keyName, action, params) => {
    const signed = signEscrowCmd(buyerPair.privateKey, buyerAddr, registryId, keyName, action, params, nowSec);
    const r = await mf.dispatchFetch("https://poadomains.link/v1/escrow/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signed),
    });
    const b = await r.json();
    assert.equal(r.status, 200, action + ": " + JSON.stringify(b));
    return b;
  };
  const intentRes = await postEscrow("dep-1", "intent", { amount: "400.000000" });
  const depositTx = makeSignedTransfer(
    buyerPair.privateKey,
    buyerAddr,
    escrowWallet,
    "400.000000",
    "poadomains:" + intentRes.result.intent,
    1,
    nowSec - 120,
  );
  rt.addDeposit(depositTx);
  await postEscrow("det-1", "detect", { intent: intentRes.result.intent, txid: depositTx.id });

  const mintRoot = async (domainName, nonce) => {
    const regBody = {
      domain: cap.signingDomain ?? "poa-domains.local.intent.v1",
      revision: cap.revision,
      chainId: cap.chainId,
      genesisHash: cap.genesisHash,
      registryId: cap.registryId,
      policyHash: cap.policyHash,
      normalizationHash: cap.normalizationHash,
      signer: buyerAddr,
      coSigners: [],
      requestId: "mint-" + domainName,
      nonce,
      notBefore: 0,
      deadline: nowSec + 3600,
      maxTotal: "0",
      maxNetworkFee: "0",
      action: "issueFromTreasury",
      params: {
        name: domainName,
        asset: "POA",
        price: "100000000",
        expectedDeedId: null,
        expectedVersion: 0,
        metadata: buildMetadataWitness(domainName),
      },
    };
    const regPacket = signBody(regBody, [buyerPair.privateKey]);
    await postEscrow("issue-" + domainName, "issue", {
      name: domainName,
      amount: "100.000000",
      registration: regPacket,
    });
  };
  await mintRoot("ownerroot", 0);
  await mintRoot("listedroot", 1);
  await mintRoot("auctionroot", 2);

  // 2. Taken name with no listing -> 409 NAME_TAKEN (REST & MCP identical)
  const takenRest = await restQuote(mf, { name: "ownerroot" });
  assert.equal(takenRest.status, 409);
  assert.equal(takenRest.body.code, "NAME_TAKEN");
  assert.equal(takenRest.body.available, false);
  assert.equal(takenRest.body.purchasable, false);
  assert.equal(takenRest.body.owner, buyerAddr);
  assert.equal(takenRest.body.listing, null);
  assert.equal(takenRest.body.auction, null);
  assert.equal(takenRest.body.checkoutEnabled, true);
  const takenMcp = await mcpQuote(mf, { name: "ownerroot" });
  assert.equal(takenMcp.isError, true);
  assert.deepEqual(stripVolatile(takenMcp.structuredContent), stripVolatile(takenRest.body));

  // 3. Listed name (fixed-price listing + open auction)
  await postEscrow("list-1", "list", { name: "listedroot", price: "350.000000" });
  await postEscrow("open-1", "open", { name: "auctionroot", reserve: "500.000000" });

  const listedRest = await restQuote(mf, { name: "listedroot" });
  assert.equal(listedRest.status, 200, JSON.stringify(listedRest.body));
  assert.equal(listedRest.body.available, false);
  assert.equal(listedRest.body.purchasable, true);
  assert.equal(listedRest.body.pricePoa, "350.000000");
  assert.equal(listedRest.body.priceMicros, "350000000");
  assert.equal(listedRest.body.priceSource, "listing");
  assert.equal(listedRest.body.listing.pricePoa, "350.000000");
  assert.equal(listedRest.body.checkoutEnabled, true);
  const listedMcp = await mcpQuote(mf, { name: "listedroot" });
  assert.equal(listedMcp.isError, false);
  assert.deepEqual(stripVolatile(listedMcp.structuredContent), stripVolatile(listedRest.body));

  const aucRest = await restQuote(mf, { name: "auctionroot" });
  assert.equal(aucRest.status, 200);
  assert.equal(aucRest.body.available, false);
  assert.equal(aucRest.body.purchasable, true);
  assert.equal(aucRest.body.pricePoa, "500.000000");
  assert.equal(aucRest.body.priceSource, "auction");
  assert.equal(aucRest.body.auction.reservePoa, "500.000000");
  assert.equal(aucRest.body.auction.awaitingFirstBid, true);
  const aucMcp = await mcpQuote(mf, { name: "auctionroot" });
  assert.equal(aucMcp.isError, false);
  assert.deepEqual(stripVolatile(aucMcp.structuredContent), stripVolatile(aucRest.body));

  // 4. Subname with open parent offer (both ?name=shop&parent=ownerroot and ?name=shop.ownerroot)
  await postEscrow("sub-1", "list-sub", { parent: "ownerroot", price: "225.000000" });
  const subRest = await restQuote(mf, { name: "shop", parent: "ownerroot" });
  assert.equal(subRest.status, 200, JSON.stringify(subRest.body));
  assert.equal(subRest.body.name, "shop.ownerroot");
  assert.equal(subRest.body.parent, "ownerroot");
  assert.equal(subRest.body.available, true);
  assert.equal(subRest.body.purchasable, true);
  assert.equal(subRest.body.pricePoa, "225.000000");
  assert.equal(subRest.body.priceMicros, "225000000");
  assert.equal(subRest.body.priceSource, "subname_offer");
  assert.equal(subRest.body.subnameOffer.parent, "ownerroot");
  const subDotRest = await restQuote(mf, { name: "shop.ownerroot" });
  assert.deepEqual(stripVolatile(subDotRest.body), stripVolatile(subRest.body));
  const subMcp = await mcpQuote(mf, { name: "shop", parent: "ownerroot" });
  assert.equal(subMcp.isError, false);
  assert.deepEqual(stripVolatile(subMcp.structuredContent), stripVolatile(subRest.body));

  // Quoting ownerroot itself still returns 409 NAME_TAKEN and surfaces the open subnameOffer
  const takenWithSub = await restQuote(mf, { name: "ownerroot" });
  assert.equal(takenWithSub.status, 409);
  assert.equal(takenWithSub.body.code, "NAME_TAKEN");
  assert.equal(takenWithSub.body.subnameOffer.pricePoa, "225.000000");

  // 5. Invalid names -> 400 NAME_INVALID (never UNSUPPORTED_ACTION)
  for (const params of [{}, { name: "" }, { name: "bad!name" }, { name: "a.b.c" }, { name: "shop.listedroot", parent: "ownerroot" }]) {
    const r = await restQuote(mf, params);
    assert.equal(r.status, 400, JSON.stringify(params));
    assert.equal(r.body.code, "NAME_INVALID", JSON.stringify(params));
  }
  const badMcp = await mcpQuote(mf, { name: "bad!name" });
  assert.equal(badMcp.isError, true);
  assert.equal(badMcp.structuredContent.code, "NAME_INVALID");

  // 6. Checkout paused via real admin pause -> 503 CHECKOUT_PAUSED (REST & MCP identical, matches /v1/escrow/capabilities)
  await adminCall({ action: "pause", paused: true });
  const pausedCaps = await (await mf.dispatchFetch("https://poadomains.link/v1/escrow/capabilities")).json();
  assert.equal(pausedCaps.paused, true);
  const pausedRest = await restQuote(mf, { name: "freshquote" });
  assert.equal(pausedRest.status, 503);
  assert.equal(pausedRest.body.code, "CHECKOUT_PAUSED");
  assert.equal(pausedRest.body.retryable, true);
  assert.equal(pausedRest.body.checkoutEnabled, false);
  assert.equal(pausedRest.body.pricePoa, pausedCaps.newNameCheckout.prices.standard);
  const pausedMcp = await mcpQuote(mf, { name: "freshquote" });
  assert.equal(pausedMcp.isError, true);
  assert.deepEqual(stripVolatile(pausedMcp.structuredContent), stripVolatile(pausedRest.body));

  // 6b. Direct transfer of ownerroot while escrow is paused immediately auto-closes its stale OPEN subname listing in the DO journal.
  const recipientPair = generateKeyPairSync("ed25519");
  const recipientAddr = nativePrincipal(recipientPair.privateKey);
  const preState = await (await mf.dispatchFetch("https://poadomains.link/v1/state")).json();
  const ownerDeedId = preState.state.names.ownerroot.activeId;
  const ownerDeed = preState.state.deeds[ownerDeedId];
  const xferPacket = signBody(
    {
      domain: cap.domain ?? cap.signingDomain ?? "poa-domains.local.intent.v1",
      revision: cap.revision,
      chainId: cap.chainId,
      genesisHash: cap.genesisHash,
      registryId: cap.registryId,
      policyHash: cap.policyHash,
      normalizationHash: cap.normalizationHash,
      signer: buyerAddr,
      coSigners: [],
      requestId: "xfer-ownerroot-paused-1",
      nonce: 3,
      notBefore: 0,
      deadline: Math.floor(Date.now() / 1000) + 1800,
      maxTotal: "0",
      maxNetworkFee: "0",
      action: "transfer",
      params: { name: "ownerroot", expectedDeedId: ownerDeed.id, expectedVersion: ownerDeed.version, recipient: recipientAddr },
    },
    [buyerPair.privateKey],
  );
  const xferRes = await mf.dispatchFetch("https://poadomains.link/v1/intents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(xferPacket),
  });
  assert.equal(xferRes.status, 200);
  const xferBody = await xferRes.json();
  assert.equal(xferBody.status, "succeeded");
  const escrowAfterXfer = await adminCall({ action: "status" });
  const ownerSubsAfter = Object.values(escrowAfterXfer.subListings ?? {}).filter((l) => l.parent === "ownerroot");
  assert.equal(ownerSubsAfter.length, 1);
  assert.equal(ownerSubsAfter[0].status, "CANCELLED", "stale sub listing durably closed on direct transfer even while paused");

  assert.equal(rt.getDenied(), 0);
} finally {
  await mf.dispose();
}

// 7. Network hold (stale upstream PoA reads while escrow is unpaused & configured) -> 503 NETWORK_HOLD + Retry-After: 30
const holdRt = createRuntime({ stale: true });
try {
  const adminUnpause = await holdRt.mf.dispatchFetch("https://poadomains.link/v1/admin/escrow", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + adminToken },
    body: JSON.stringify({ action: "pause", paused: false }),
  });
  assert.equal(adminUnpause.status, 200);
  const holdRest = await restQuote(holdRt.mf, { name: "freshquote" });
  assert.equal(holdRest.status, 503, JSON.stringify(holdRest.body));
  assert.equal(holdRest.body.code, "NETWORK_HOLD");
  assert.equal(holdRest.body.retryable, true);
  assert.equal(holdRest.body.checkoutEnabled, false);
  assert.equal(holdRest.headers.get("retry-after"), "30");
  const holdMcp = await mcpQuote(holdRt.mf, { name: "freshquote" });
  assert.equal(holdMcp.isError, true);
  assert.equal(holdMcp.structuredContent.code, "NETWORK_HOLD");
  assert.equal(holdRt.getDenied(), 0);
} finally {
  await holdRt.mf.dispose();
}

// 8. Edge case: direct transfer while POA_ESCROW_ENABLED=false leaves stale OPEN row in SQLite;
// DO alarm() self-heals it locally even while escrow is paused and minepoa.com is stale/held.
const alarmPersistDir = mkdtempSync(join(tmpdir(), "poa-stale-sub-alarm-"));
try {
  // Phase A: mint alarmroot & open list-sub, then pause escrow.
  const rtA = createRuntime({ persistDir: alarmPersistDir });
  let alarmCaps;
  try {
    const adminA = async (body) => {
      const r = await rtA.mf.dispatchFetch("https://poadomains.link/v1/admin/escrow", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + adminToken },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    await adminA({ action: "pause", paused: false });
    alarmCaps = await (await rtA.mf.dispatchFetch("https://poadomains.link/v1/capabilities")).json();
    const postA = async (endpoint, keyName, action, params) => {
      const pkt = signEscrowCmd(buyerPair.privateKey, buyerAddr, alarmCaps.registryId, keyName, action, params, Math.floor(Date.now() / 1000));
      const r = await rtA.mf.dispatchFetch("https://poadomains.link/v1/escrow/" + endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pkt),
      });
      const b = await r.json();
      assert.equal(r.status, 200, JSON.stringify(b));
      return b;
    };
    const dep = await postA("intent", "al-dep-1", "intent", { amount: "100.000000" });
    const tx = makeSignedTransfer(buyerPair.privateKey, buyerAddr, escrowWallet, "100.000000", dep.result.memo, 1, Math.floor(Date.now() / 1000) - 90);
    rtA.addDeposit(tx);
    await postA("command", "al-det-1", "detect", { intent: dep.result.intent, txid: tx.id });
    const regPkt = signBody(
      {
        domain: alarmCaps.domain ?? alarmCaps.signingDomain ?? "poa-domains.local.intent.v1",
        revision: alarmCaps.revision,
        chainId: alarmCaps.chainId,
        genesisHash: alarmCaps.genesisHash,
        registryId: alarmCaps.registryId,
        policyHash: alarmCaps.policyHash,
        normalizationHash: alarmCaps.normalizationHash,
        signer: buyerAddr,
        coSigners: [],
        requestId: "al-issue-1",
        nonce: 0,
        notBefore: 0,
        deadline: Math.floor(Date.now() / 1000) + 1800,
        maxTotal: "0",
        maxNetworkFee: "0",
        action: "issueFromTreasury",
        params: { name: "alarmroot", asset: "POA", price: "100000000", expectedDeedId: null, expectedVersion: 0, metadata: buildMetadataWitness("alarmroot") },
      },
      [buyerPair.privateKey],
    );
    await postA("command", "al-iss-1", "issue", { name: "alarmroot", amount: "100.000000", registration: regPkt });
    await postA("command", "al-sub-1", "list-sub", { parent: "alarmroot", price: "120.000000" });
    await adminA({ action: "pause", paused: true });
  } finally {
    await rtA.mf.dispose();
  }

  // Phase B: direct transfer while POA_ESCROW_ENABLED=false leaves stale OPEN sub-listing in SQLite journal.
  const rtB = createRuntime({ escrowEnabled: "false", persistDir: alarmPersistDir });
  try {
    const newOwner = nativePrincipal(generateKeyPairSync("ed25519").privateKey);
    const stB = await (await rtB.mf.dispatchFetch("https://poadomains.link/v1/state")).json();
    const deed = stB.state.deeds[stB.state.names.alarmroot.activeId];
    const xfer = signBody(
      {
        domain: alarmCaps.domain ?? alarmCaps.signingDomain ?? "poa-domains.local.intent.v1",
        revision: alarmCaps.revision,
        chainId: alarmCaps.chainId,
        genesisHash: alarmCaps.genesisHash,
        registryId: alarmCaps.registryId,
        policyHash: alarmCaps.policyHash,
        normalizationHash: alarmCaps.normalizationHash,
        signer: buyerAddr,
        coSigners: [],
        requestId: "al-xfer-off-1",
        nonce: 1,
        notBefore: 0,
        deadline: Math.floor(Date.now() / 1000) + 1800,
        maxTotal: "0",
        maxNetworkFee: "0",
        action: "transfer",
        params: { name: "alarmroot", expectedDeedId: deed.id, expectedVersion: deed.version, recipient: newOwner },
      },
      [buyerPair.privateKey],
    );
    const xRes = await rtB.mf.dispatchFetch("https://poadomains.link/v1/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(xfer),
    });
    assert.equal(xRes.status, 200);
    assert.equal((await xRes.json()).status, "succeeded");
  } finally {
    await rtB.mf.dispose();
  }

  // Phase C: re-enable escrow while paused AND upstream minepoa.com is stale -> DO alarm() still sweeps it cleanly.
  const rtC = createRuntime({ stale: true, escrowEnabled: "true", persistDir: alarmPersistDir, inspectDo: true });
  try {
    const adminStatusC = async () => {
      const r = await rtC.mf.dispatchFetch("https://poadomains.link/v1/admin/escrow", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + adminToken },
        body: JSON.stringify({ action: "status" }),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    const beforeAlarm = await adminStatusC();
    assert.equal(beforeAlarm.paused, true);
    const lingering = Object.values(beforeAlarm.subListings ?? {}).filter((l) => l.parent === "alarmroot");
    assert.equal(lingering.length, 1);
    assert.equal(lingering[0].status, "OPEN", "stale row lingered in journal after escrow-disabled transfer");
    // Public view already masks it as CANCELLED.
    const pubSub = await (await rtC.mf.dispatchFetch("https://poadomains.link/v1/escrow/subnames?parent=alarmroot")).json();
    assert.equal(pubSub.items[0].status, "CANCELLED");
    // Invoke the real PoaRegistry.alarm() while paused and upstream stale -> zero-POA sweep closes the lingering row.
    const ns = await rtC.mf.getDurableObjectNamespace("REGISTRY");
    const stub = ns.get(ns.idFromName("poa-mainnet-registry-v1"));
    await stub.testRunAlarm();
    const afterAlarm = await adminStatusC();
    const swept = Object.values(afterAlarm.subListings ?? {}).filter((l) => l.parent === "alarmroot");
    assert.equal(swept.length, 1);
    assert.equal(swept[0].status, "CANCELLED", "DO alarm() self-healed stale sub-listing while paused and network stale");
    assert.equal(rtC.getDenied(), 0);
  } finally {
    await rtC.mf.dispose();
  }
} finally {
  rmSync(alarmPersistDir, { recursive: true, force: true });
}

console.log("PASS real workerd/DO/SQLite live /v1/quote + MCP quote_domain parity + paused/alarm stale sub-listing self-healing");
