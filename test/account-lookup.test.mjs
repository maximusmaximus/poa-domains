import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ACCOUNT_BATCH_MAX,
  avatarFallbackForName,
  buildDomainAvatarUrls,
  formatDomainDisplayLabel,
  indexAccountLookupItems,
  parseAccountBatchQueryParam,
  parseIncludeNamesFlag,
  shortenPrincipal,
} from "../dist/src/account-lookup.js";
import { buildProfileWitness, cidForBytes } from "../dist/src/profile.js";
import { McpCore } from "../dist/src/mcp-core.js";
import { registryMcpProfile } from "../dist/src/mcp-registry.js";
import { setup, witness as makeWitness } from "../dist/test/helpers.js";
import { auditedEngine } from "./fixtures/audited-engine.mjs";
import {
  HIDDEN,
  publicAccountAvatarDeed,
  publicAccountLookup,
  publicAccountLookupBatch,
} from "../dist/public-registry-view.mjs";
import { edgeCachePolicy } from "../dist/web-worker.mjs";
import { handleDomainAvatarGet, handleMediaGet } from "../dist/profiles-storage.mjs";

const exec = promisify(execFile);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_CID = cidForBytes(new Uint8Array(TINY_PNG));

function makeMockR2(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async head(key) {
      const item = map.get(key);
      return item ? { key, size: item.bytes.byteLength, httpMetadata: item.httpMetadata } : null;
    },
    async get(key) {
      const item = map.get(key);
      if (!item) return null;
      return {
        key,
        size: item.bytes.byteLength,
        httpMetadata: item.httpMetadata,
        body: item.bytes,
        async arrayBuffer() {
          return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength);
        },
      };
    },
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(Buffer.from(value));
      map.set(key, { bytes, httpMetadata: opts.httpMetadata ?? {} });
    },
  };
}

test("identity display formatting helpers match reference-web label, short-address, avatar URL, and fallback tone standard", () => {
  assert.equal(formatDomainDisplayLabel("coupon"), "COUPON");
  assert.equal(formatDomainDisplayLabel("shop.ai"), "SHOP.AI");
  assert.equal(formatDomainDisplayLabel("sanfrancisco"), "SANFRANCISCO");
  assert.equal(formatDomainDisplayLabel("❤️"), "❤️");
  assert.equal(formatDomainDisplayLabel("🚀42"), "🚀42");
  assert.ok(!formatDomainDisplayLabel("coupon").includes(".POA"));

  assert.equal(shortenPrincipal("poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N"), "poa1G...UP7N");
  assert.equal(shortenPrincipal("ed25519:" + "a".repeat(60) + "beef"), "ed25519:aaaaaa...beef");

  const expectedTone = (name) => {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return h % 6;
  };
  assert.deepEqual(avatarFallbackForName("coupon"), { glyph: "C", tone: expectedTone("coupon") });
  assert.deepEqual(avatarFallbackForName("❤️"), { glyph: "❤️", tone: expectedTone("❤️") });
  assert.deepEqual(avatarFallbackForName("👩🏿‍🦰"), { glyph: "👩🏿‍🦰", tone: expectedTone("👩🏿‍🦰") });

  const ipfsUrls = buildDomainAvatarUrls("❤️", `ipfs://${TINY_CID}`);
  assert.deepEqual(ipfsUrls, {
    hasAvatar: true,
    avatarUrl: "https://poadomains.link/v1/media/domain/%E2%9D%A4%EF%B8%8F?w=512",
    avatarOriginalUrl: "https://poadomains.link/v1/media/domain/%E2%9D%A4%EF%B8%8F",
    avatarCidUrl: `https://poadomains.link/v1/media/${TINY_CID}?w=512`,
  });
  const extUrls = buildDomainAvatarUrls("alpha", "https://example.com/a.png");
  assert.equal(extUrls.hasAvatar, true);
  assert.equal(extUrls.avatarCidUrl, null);
  assert.equal(extUrls.avatarUrl, "https://poadomains.link/v1/media/domain/alpha?w=512");
  assert.deepEqual(buildDomainAvatarUrls("alpha", null), {
    hasAvatar: false,
    avatarUrl: null,
    avatarOriginalUrl: null,
    avatarCidUrl: null,
  });

  assert.equal(parseIncludeNamesFlag(undefined), true);
  assert.equal(parseIncludeNamesFlag("true"), true);
  assert.equal(parseIncludeNamesFlag("1"), true);
  assert.equal(parseIncludeNamesFlag("false"), false);
  assert.equal(parseIncludeNamesFlag("0"), false);
  assert.throws(() => parseIncludeNamesFlag("yes"), /QUERY_NOT_ALLOWED/);

  assert.deepEqual(parseAccountBatchQueryParam("coupon, alpha "), ["coupon", "alpha"]);
  assert.throws(() => parseAccountBatchQueryParam(""), /QUERY_NOT_ALLOWED/);
  assert.throws(() => parseAccountBatchQueryParam("a,,b"), /QUERY_NOT_ALLOWED/);
  assert.throws(
    () => parseAccountBatchQueryParam(Array.from({ length: ACCOUNT_BATCH_MAX + 1 }, (_, i) => `n${i}`).join(",")),
    /QUERY_NOT_ALLOWED/,
  );

  const indexed = indexAccountLookupItems([
    { query: "__proto__" },
    { query: "constructor" },
    { query: "coupon", found: true },
  ]);
  assert.equal(Object.hasOwn(indexed, "coupon"), true);
  assert.equal(Object.hasOwn(indexed, "__proto__"), false);
  assert.equal(Object.hasOwn(indexed, "constructor"), false);
});

function mintRoot(t, name, winner, reserve = "100") {
  const ann = t.e.submit(
    t.packet(
      "announceAuction",
      {
        name,
        asset: "POA",
        reserve,
        openAt: t.clock.now() + 86400,
        expectedDeedId: null,
        expectedVersion: 0,
        metadata: makeWitness(name),
      },
      t.issuer,
    ),
  );
  assert.equal(ann.status, "succeeded", ann.code);
  const aucId = ann.result.auctionId;
  const auc = t.e.snapshot().auctions[aucId];
  t.clock.set(auc.openAt);
  const bid = t.e.submit(
    t.packet("bid", { auctionId: aucId, expectedVersion: auc.version, asset: "POA", amount: reserve, beneficiary: winner.id }, winner),
  );
  assert.equal(bid.status, "succeeded", bid.code);
  const aucAfter = t.e.snapshot().auctions[aucId];
  t.clock.set(t.e.closeEligible(aucAfter));
  const fin = t.e.submit(
    t.packet("finalize", { auctionId: aucId, expectedVersion: aucAfter.version }, winner),
  );
  assert.equal(fin.status, "succeeded", fin.code);
  return t.e.snapshot().deeds[t.e.snapshot().names[name].activeId];
}

test("publicAccountLookup, publicAccountLookupBatch, and publicAccountAvatarDeed resolve forward/reverse, respect primary opt-in, truncate batch names, enforce withholding, and isolate errors", () => {
  const ctx = setup();
  const starDeed = mintRoot(ctx, "star", ctx.alice);
  const moonDeed = mintRoot(ctx, "moon", ctx.alice);
  mintRoot(ctx, "comet", ctx.bob);

  // Attach IPFS avatar to star and external avatar to moon, bind star as Alice's primary; leave Bob unbound.
  const starWitness = buildProfileWitness({
    name: "star",
    rightsHash: starDeed.rightsHash,
    poa: "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
    description: "Alice main profile",
    image: `ipfs://${TINY_CID}`,
  });
  assert.equal(
    ctx.e.submit(ctx.packet("setMetadata", { name: "star", expectedDeedId: starDeed.id, expectedVersion: starDeed.version, metadata: starWitness }, ctx.alice)).status,
    "succeeded",
  );
  const moonWitness = buildProfileWitness({
    name: "moon",
    rightsHash: moonDeed.rightsHash,
    poa: "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
    description: "Secondary moon",
    image: "https://example.com/moon.png",
  });
  assert.equal(
    ctx.e.submit(ctx.packet("setMetadata", { name: "moon", expectedDeedId: moonDeed.id, expectedVersion: moonDeed.version, metadata: moonWitness }, ctx.alice)).status,
    "succeeded",
  );
  const starAfter = ctx.e.snapshot().deeds[starDeed.id];
  assert.equal(
    ctx.e.submit(ctx.packet("setPrimaryName", { name: "star", expectedDeedId: starAfter.id, expectedVersion: starAfter.version }, ctx.alice)).status,
    "succeeded",
  );

  // Reverse lookup by Alice principal returns STAR label, avatar URLs, and names with primary sorted first.
  const aliceRec = publicAccountLookup(ctx.e, ctx.alice.id);
  assert.equal(aliceRec.found, true);
  assert.equal(aliceRec.owner, ctx.alice.id);
  assert.equal(aliceRec.resolvedFromDomain, null);
  assert.equal(aliceRec.primaryName, "star");
  assert.equal(aliceRec.label, "STAR");
  assert.equal(aliceRec.labelKind, "primary");
  assert.equal(aliceRec.hasAvatar, true);
  assert.equal(aliceRec.avatarUrl, "https://poadomains.link/v1/media/domain/star?w=512");
  assert.equal(aliceRec.avatarCidUrl, `https://poadomains.link/v1/media/${TINY_CID}?w=512`);
  assert.equal(aliceRec.accountAvatarUrl, `https://poadomains.link/v1/media/account/${encodeURIComponent(ctx.alice.id)}?w=512`);
  assert.equal(aliceRec.profileUrl, "https://poadomains.link/p/star");
  assert.equal(aliceRec.domainUrl, "https://poadomains.link/d/star");
  assert.deepEqual(aliceRec.names, ["star", "moon"]);
  assert.equal(aliceRec.domainCount, 2);
  assert.equal(aliceRec.namesTruncated, false);
  assert.equal(aliceRec.queriedDomain, null);

  // Forward lookup by secondary domain keeps primaryName=star while populating queriedDomain=moon.
  const bySecondary = publicAccountLookup(ctx.e, "MOON");
  assert.equal(bySecondary.owner, ctx.alice.id);
  assert.equal(bySecondary.resolvedFromDomain, "moon");
  assert.equal(bySecondary.primaryName, "star");
  assert.equal(bySecondary.label, "STAR");
  assert.equal(bySecondary.queriedDomain?.name, "moon");
  assert.equal(bySecondary.queriedDomain?.label, "MOON");
  assert.equal(bySecondary.queriedDomain?.avatarUrl, "https://poadomains.link/v1/media/domain/moon?w=512");

  // Unbound holder (Bob owns comet but never called setPrimaryName) falls back to short address, still lists names.
  const bobRec = publicAccountLookup(ctx.e, ctx.bob.id);
  assert.equal(bobRec.found, true);
  assert.equal(bobRec.primaryName, null);
  assert.equal(bobRec.labelKind, "address");
  assert.equal(bobRec.label, shortenPrincipal(ctx.bob.id));
  assert.equal(bobRec.hasAvatar, false);
  assert.deepEqual(bobRec.names, ["comet"]);
  assert.equal(bobRec.domainCount, 1);

  // Unregistered domain resolves cleanly with found: false.
  const missing = publicAccountLookup(ctx.e, "doesnotexist999");
  assert.equal(missing.found, false);
  assert.equal(missing.labelKind, "none");
  assert.equal(missing.label, null);

  // Batch lookup isolates invalid entries and supports maxNames & includeNames=false.
  const batch = publicAccountLookupBatch(ctx.e, [ctx.alice.id, "bad..name", ctx.bob.id, "missingname"], { maxNames: 1 });
  assert.equal(batch.count, 4);
  assert.deepEqual(batch.items[0].names, ["star"]);
  assert.equal(batch.items[0].namesTruncated, true);
  assert.equal(batch.items[0].domainCount, 2);
  assert.equal(batch.items[1].found, false);
  assert.equal(batch.items[1].error, "NAME");
  assert.equal(batch.byQuery[ctx.bob.id].labelKind, "address");
  assert.equal(batch.items[3].found, false);
  assert.equal(batch.items[3].error, undefined);

  const noNames = publicAccountLookup(ctx.e, ctx.alice.id, { includeNames: false });
  assert.deepEqual(noNames.names, []);
  assert.equal(noNames.domainCount, 2);
  assert.equal(noNames.namesTruncated, true);

  // Account avatar deed resolves bound primary for principal or secondary domain, and 404s for unbound Bob.
  const avAlice = publicAccountAvatarDeed(ctx.e, encodeURIComponent(ctx.alice.id));
  assert.equal(avAlice.status, 200);
  assert.equal(JSON.parse(avAlice.jsonText).deed.name, "star");
  const avByMoon = publicAccountAvatarDeed(ctx.e, "moon");
  assert.equal(avByMoon.status, 200);
  assert.equal(JSON.parse(avByMoon.jsonText).deed.name, "star");
  assert.equal(publicAccountAvatarDeed(ctx.e, encodeURIComponent(ctx.bob.id)).status, 404);
  assert.equal(publicAccountAvatarDeed(ctx.e, "%E0%A4%A").status, 400);

  // Audited registry enforces PUBLIC_RECORD_WITHHELD on hidden domain & isolates in batch.
  const audited = auditedEngine();
  assert.throws(() => publicAccountLookup(audited, "nexus"), /PUBLIC_RECORD_WITHHELD/);
  assert.equal(publicAccountAvatarDeed(audited, "nexus").status, 409);
  if (HIDDEN.accounts[0]) {
    assert.throws(() => publicAccountLookup(audited, HIDDEN.accounts[0]), /PUBLIC_RECORD_WITHHELD/);
    assert.equal(publicAccountAvatarDeed(audited, encodeURIComponent(HIDDEN.accounts[0])).status, 409);
  }
  const auditedBatch = publicAccountLookupBatch(audited, ["nexus", "publicfree99"]);
  assert.equal(auditedBatch.items[0].withheld, true);
  assert.equal(auditedBatch.items[0].error, "PUBLIC_RECORD_WITHHELD");
  assert.equal(auditedBatch.items[1].found, false);
  assert.equal(auditedBatch.items[1].error, undefined);
});

test("MCP lookup_account tool, poa://accounts/{query} resource, edge cache rules, cross-origin media headers, and reference CLI lookup all work", async () => {
  const ctx = setup();
  const d = mintRoot(ctx, "beacon", ctx.alice);
  ctx.e.submit(ctx.packet("setPrimaryName", { name: "beacon", expectedDeedId: d.id, expectedVersion: d.version }, ctx.alice));

  const core = new McpCore(
    registryMcpProfile(
      async () => {
        throw Object.assign(new Error("unused"), { detail: { code: "NOT_FOUND" } });
      },
      undefined,
      {
        accountLookup: async (q, includeNames) => publicAccountLookup(ctx.e, q, { includeNames }),
        accountLookupBatch: async (qs, includeNames) => publicAccountLookupBatch(ctx.e, qs, { includeNames }),
      },
    ),
    true,
  );
  const single = await core.handle(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_account", arguments: { query: ctx.alice.id } } }),
  );
  assert.equal(single.result.isError, false, JSON.stringify(single));
  assert.equal(single.result.structuredContent.account.label, "BEACON");
  assert.equal(single.result.structuredContent.count, 1);

  const batch = await core.handle(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup_account", arguments: { queries: [ctx.alice.id, "unknown99"], includeNames: false } } }),
  );
  assert.equal(batch.result.isError, false, JSON.stringify(batch));
  assert.equal(batch.result.structuredContent.account, null);
  assert.equal(batch.result.structuredContent.count, 2);
  assert.deepEqual(batch.result.structuredContent.items[0].names, []);
  assert.equal(batch.result.structuredContent.items[0].domainCount, 1);

  const badBoth = await core.handle(
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lookup_account", arguments: { query: "beacon", queries: ["beacon"] } } }),
  );
  assert.equal(badBoth.error.code, -32602);
  const badNeither = await core.handle(
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "lookup_account", arguments: {} } }),
  );
  assert.equal(badNeither.error.code, -32602);

  const resource = await core.handle(
    JSON.stringify({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: `poa://accounts/${encodeURIComponent(ctx.alice.id)}` } }),
  );
  assert.equal(JSON.parse(resource.result.contents[0].text).primaryName, "beacon");

  // Edge cache rules
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/accounts/beacon"), new Request("https://poadomains.link/v1/accounts/beacon"))?.id, "accounts");
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/accounts?q=beacon"), new Request("https://poadomains.link/v1/accounts?q=beacon"))?.id, "accounts");
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/accounts"), new Request("https://poadomains.link/v1/accounts")), null);
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/media/account/beacon?w=512"), new Request("https://poadomains.link/v1/media/account/beacon?w=512"))?.id, "media-domain");
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/media/account/beacon?w=999"), new Request("https://poadomains.link/v1/media/account/beacon?w=999")), null);

  // Cross-origin headers on media GET & account avatar lookup
  const bucket = makeMockR2({
    [`v1/media/${TINY_CID}`]: { bytes: new Uint8Array(TINY_PNG), httpMetadata: { contentType: "image/png" } },
  });
  const env = { PROFILES: bucket, BACKEND_HOST: "poadomains-registry.example" };
  const mediaRes = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${TINY_CID}`), env, TINY_CID);
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(mediaRes.headers.get("cross-origin-resource-policy"), "cross-origin");
  const avatarRes = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/account/beacon"),
    env,
    "beacon",
    async () => ({ status: 200, deed: { name: "beacon", retired: false, metadata: [{ document: { schema: "poa-domains.profile.v1", version: 1, name: "beacon", image: `ipfs://${TINY_CID}` } }] } }),
  );
  assert.equal(avatarRes.status, 200);
  assert.equal(avatarRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(avatarRes.headers.get("cross-origin-resource-policy"), "cross-origin");
  const missingAvatarRes = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/account/none"),
    env,
    "none",
    async () => ({ status: 404, code: "RESOURCE_NOT_FOUND" }),
  );
  assert.equal(missingAvatarRes.status, 404);
  assert.equal(missingAvatarRes.headers.get("access-control-allow-origin"), "*");

  // Reference CLI `lookup` single & batch
  const seenUrls = [];
  const server = createServer((req, res) => {
    seenUrls.push(req.url);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await exec(process.execPath, ["dist/src/reference-cli.js", "lookup", "--url", baseUrl, "--query", "beacon"]);
    assert.equal(JSON.parse(r1.stdout).path, "/v1/accounts/beacon");
    const r2 = await exec(process.execPath, ["dist/src/reference-cli.js", "lookup", "--url", baseUrl, "--queries", "beacon,star", "--no-names"]);
    assert.equal(JSON.parse(r2.stdout).path, "/v1/accounts?q=beacon%2Cstar&includeNames=false");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
