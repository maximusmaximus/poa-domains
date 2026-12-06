import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildProfileWitness } from "../dist/src/profile.js";
import { nativeAddress } from "../dist/src/native-crypto.js";
import { decodePng, encodePngRgb } from "../dist/src/og-png.js";
import {
  handleMediaUpload,
  handleMediaGet,
  handleDomainAvatarGet,
  validateSafePublicImageUrl,
  backupCommittedProfile,
  pinBytesToPinata,
  checkHourlyUploadCaps,
  mediaThumbKeyForCid,
  MEDIA_THUMB_WIDTH,
  MEDIA_UPLOAD_HOURLY_PER_CLIENT,
  MEDIA_UPLOAD_HOURLY_GLOBAL,
} from "../dist/profiles-storage.mjs";

function mockR2() {
  const store = new Map();
  return {
    store,
    async put(key, value, opts = {}) {
      const buf = value instanceof Uint8Array ? new Uint8Array(value) : new TextEncoder().encode(String(value));
      store.set(key, {
        body: buf,
        size: buf.byteLength,
        httpMetadata: opts.httpMetadata ?? {},
        customMetadata: opts.customMetadata ?? {},
      });
    },
    async head(key) {
      const item = store.get(key);
      if (!item) return null;
      return { size: item.size, httpMetadata: item.httpMetadata, customMetadata: item.customMetadata };
    },
    async get(key) {
      const item = store.get(key);
      if (!item) return null;
      return {
        body: new Uint8Array(item.body),
        async text() {
          return new TextDecoder().decode(item.body);
        },
        size: item.size,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
      };
    },
  };
}

// Valid minimal PNG header + bytes
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

test("handleMediaUpload validates binary & JSON base64 uploads, stores in R2, pins to Pinata, and serves via handleMediaGet", async () => {
  const r2 = mockR2();
  const pinataCalls = [];
  const mockFetch = async (url, init) => {
    pinataCalls.push({ url, auth: init.headers.authorization });
    return Response.json({ IpfsHash: "bafkreipinatatest1234567890" }, { status: 200 });
  };
  const env = {
    PROFILES: r2,
    BACKEND_HOST: "poadomains.link",
    PUBLIC_EXPLORER_URL: "https://poadomains.link",
    PINATA_JWT: "test-pinata-jwt",
    MEDIA_UPLOAD_LIMITER: { limit: async () => ({ success: true }) },
  };

  // Raw PNG binary upload from allowed origin
  const req1 = new Request("https://poadomains.link/v1/media/upload", {
    method: "POST",
    headers: {
      "content-type": "image/png",
      origin: "https://poadomains.link",
      "cf-connecting-ip": "203.0.113.5",
    },
    body: SAMPLE_PNG,
  });
  const res1 = await handleMediaUpload(req1, env, mockFetch);
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.contentType, "image/png");
  assert.equal(body1.r2Stored, true);
  assert.equal(body1.ipfsPinned, true);
  assert.equal(body1.pinataCid, "bafkreipinatatest1234567890");
  assert.equal(body1.uri, `ipfs://${body1.cid}`);
  assert.equal(body1.mediaUrl, `/v1/media/${body1.cid}`);
  assert.equal(pinataCalls.length, 1);

  // JSON base64 upload (agent/CLI friendly, no Origin header) -> same deterministic CID
  const req2 = new Request("https://poadomains.link/v1/media/upload", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contentType: "image/png",
      dataBase64: Buffer.from(SAMPLE_PNG).toString("base64"),
    }),
  });
  const res2 = await handleMediaUpload(req2, { ...env, PINATA_JWT: "" });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.cid, body1.cid);
  assert.equal(body2.ipfsPinned, false);
  assert.equal(body2.r2Stored, true);

  // Serve via GET and HEAD
  const getRes = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${body1.cid}`), env, body1.cid);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("content-type"), "image/png");
  assert.match(getRes.headers.get("cache-control"), /immutable/);
  assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), SAMPLE_PNG);

  const headRes = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${body1.cid}`, { method: "HEAD" }), env, body1.cid);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), String(SAMPLE_PNG.byteLength));
});

test("handleMediaUpload enforces origin, format, size, rate-limit, and storage guards", async () => {
  const r2 = mockR2();
  const baseEnv = {
    PROFILES: r2,
    BACKEND_HOST: "poadomains.link",
    PUBLIC_EXPLORER_URL: "https://poadomains.link",
    MEDIA_UPLOAD_LIMITER: { limit: async () => ({ success: true }) },
  };

  // Untrusted Origin -> 403
  const badOrigin = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png", origin: "https://evil.example" },
      body: SAMPLE_PNG,
    }),
    baseEnv,
  );
  assert.equal(badOrigin.status, 403);

  // Missing PROFILES binding -> 503 MEDIA_STORAGE_DISABLED
  const noStorage = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: SAMPLE_PNG,
    }),
    { BACKEND_HOST: "poadomains.link" },
  );
  assert.equal(noStorage.status, 503);
  assert.equal((await noStorage.json()).code, "MEDIA_STORAGE_DISABLED");

  // Rate limited -> 429 MEDIA_RATE_LIMITED
  const limited = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: SAMPLE_PNG,
    }),
    { ...baseEnv, MEDIA_UPLOAD_LIMITER: { limit: async () => ({ success: false }) } },
  );
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, "MEDIA_RATE_LIMITED");

  // Spoofed SVG declared as image/png -> 400 INVALID_IMAGE_FORMAT
  const spoofed = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    }),
    baseEnv,
  );
  assert.equal(spoofed.status, 400);
  assert.equal((await spoofed.json()).code, "INVALID_IMAGE_FORMAT");

  // Oversized content-length > 5 MiB -> 413 IMAGE_TOO_LARGE
  const oversized = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png", "content-length": String(6 * 1024 * 1024) },
      body: SAMPLE_PNG,
    }),
    baseEnv,
  );
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, "IMAGE_TOO_LARGE");

  // Malformed CID on GET -> 400
  const badCid = await handleMediaGet(new Request("https://poadomains.link/v1/media/not-a-cid"), baseEnv, "not-a-cid");
  assert.equal(badCid.status, 400);
});

test("backupCommittedProfile backs up v1 profile JSON to R2 and optionally pins to Pinata", async () => {
  const r2 = mockR2();
  const owner = nativeAddress(randomBytes(32));
  const witness = buildProfileWitness({
    name: "moon",
    rightsHash: "a".repeat(64),
    poa: owner,
    btc: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    eth: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    description: "Public profile backup test",
  });
  let pinnedCount = 0;
  const mockFetch = async () => {
    pinnedCount++;
    return Response.json({ IpfsHash: "bafkreiprofilepin123" }, { status: 200 });
  };
  const env = {
    PROFILES: r2,
    BACKEND_HOST: "poadomains.link",
    PINATA_JWT: "test-jwt",
  };
  const packet = {
    body: {
      action: "setMetadata",
      params: { name: "moon", metadata: witness },
    },
  };
  const receipt = { status: "succeeded", result: { metadataVersion: 2 } };
  const result = await backupCommittedProfile(env, packet, receipt, mockFetch);
  assert.equal(result.backedUp, true);
  assert.equal(result.ipfsPinned, true);
  assert.equal(result.cid, witness.cid);
  assert.equal(pinnedCount, 1);
  assert.ok(r2.store.has(`v1/profiles/by-cid/${witness.cid}.json`));
  assert.ok(r2.store.has(`v1/profiles/by-name/moon/v2-${witness.cid}.json`));
  assert.ok(r2.store.has(`v1/profiles/by-name/moon/latest.json`));

  // Non-profile actions are ignored
  const ignored = await backupCommittedProfile(env, { body: { action: "transfer", params: {} } }, receipt, mockFetch);
  assert.equal(ignored.backedUp, false);
  assert.equal(pinnedCount, 1);
});

const GROUP = "8c21bf28-7ce3-4282-a200-d9e7f50dcedc";
const uploadReq = (ip = "198.51.100.7") =>
  new Request("https://poadomains.link/v1/media/upload", {
    method: "POST",
    headers: { "content-type": "image/png", "cf-connecting-ip": ip },
    body: SAMPLE_PNG,
  });

test("pinBytesToPinata uses redirect manual, a File part, and the configured Pinata group", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ IpfsHash: "bafkreigrouped" }, { status: 200 });
  };
  const env = { BACKEND_HOST: "x", PINATA_JWT: "jwt-value", PINATA_GROUP_ID: GROUP };
  const out = await pinBytesToPinata(SAMPLE_PNG, "poadomains-media-x", "image/png", env, fetchImpl, () => assert.fail("no log on success"));
  assert.deepEqual(out, { pinned: true, pinataCid: "bafkreigrouped" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.pinata.cloud/pinning/pinFileToIPFS");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.method, "POST");
  const form = calls[0].init.body;
  assert.deepEqual(JSON.parse(form.get("pinataOptions")), { cidVersion: 1, groupId: GROUP });
  const file = form.get("file");
  assert.equal(file.name, "poadomains-media-x");
  assert.equal(file.type, "image/png");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), SAMPLE_PNG);

  // Missing or malformed group id: pin still goes through, without a group.
  for (const PINATA_GROUP_ID of [undefined, "not-a-uuid"]) {
    calls.length = 0;
    await pinBytesToPinata(SAMPLE_PNG, "f", "image/png", { ...env, PINATA_GROUP_ID }, fetchImpl);
    assert.deepEqual(JSON.parse(calls[0].init.body.get("pinataOptions")), { cidVersion: 1 });
  }

  // No JWT -> no request at all.
  calls.length = 0;
  assert.deepEqual(await pinBytesToPinata(SAMPLE_PNG, "f", "image/png", { BACKEND_HOST: "x" }, fetchImpl), { pinned: false });
  assert.equal(calls.length, 0);
});

test("pin failures log only status and Pinata's error code/message, never the JWT or headers", async () => {
  const jwt = "secret-jwt-abc.def.ghi";
  const env = { BACKEND_HOST: "x", PINATA_JWT: jwt, PINATA_GROUP_ID: GROUP };
  const cases = [
    [async () => Response.json({ error: { reason: "INVALID_CREDENTIALS", details: "Bad key " + jwt } }, { status: 401 }),
      { status: 401, code: "INVALID_CREDENTIALS", message: "Bad key [redacted]" }],
    [async () => Response.json({ error: "Invalid request format." }, { status: 400 }), { status: 400, message: "Invalid request format." }],
    [async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }), { status: 302 }],
    [async () => { throw new TypeError("Invalid redirect value"); }, { status: 0, code: "TypeError", message: "Invalid redirect value" }],
    [async () => Response.json({ ok: true }, { status: 200 }), { status: 200, code: "NO_IPFS_HASH" }],
  ];
  for (const [fetchImpl, expected] of cases) {
    const logs = [];
    const out = await pinBytesToPinata(SAMPLE_PNG, "poadomains-media-x", "image/png", env, fetchImpl, (e) => logs.push(e));
    assert.deepEqual(out, { pinned: false });
    assert.equal(logs.length, 1);
    const entry = logs[0];
    assert.equal(entry.event, "pinata_pin_failed");
    assert.equal(entry.filename, "poadomains-media-x");
    for (const [k, v] of Object.entries(expected)) assert.equal(entry[k], v, k);
    const text = JSON.stringify(entry);
    assert.ok(!text.includes(jwt), "jwt never logged");
    assert.ok(!/authorization|bearer|location/i.test(text), "no headers logged");
    assert.deepEqual(Object.keys(entry).filter((k) => !["event", "filename", "status", "code", "message"].includes(k)), []);
  }
});

test("upload endpoint has its own per-minute limiter and fails closed without it", async () => {
  const env = { PROFILES: mockR2(), BACKEND_HOST: "poadomains.link" };
  const missing = await handleMediaUpload(uploadReq(), env);
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).code, "MEDIA_RATE_UNAVAILABLE");

  const broken = await handleMediaUpload(uploadReq(), { ...env, MEDIA_UPLOAD_LIMITER: { limit: async () => { throw Error("down"); } } });
  assert.equal(broken.status, 503);

  const keys = [];
  const limited = await handleMediaUpload(uploadReq("192.0.2.9"), {
    ...env,
    MEDIA_UPLOAD_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) },
    MCP_RATE_LIMITER: { limit: async () => assert.fail("general MCP limiter is not used for uploads") },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await limited.json()).code, "MEDIA_RATE_LIMITED");
  assert.deepEqual(keys, ["poa-domains:media:192.0.2.9"]);
  assert.equal(env.PROFILES.store.size, 0, "nothing stored when limited");
});

test("hourly caps: per client and global, with Retry-After to the next hour and no raw IPs stored", async () => {
  const r2 = mockR2();
  const now = Date.UTC(2026, 10, 24, 5, 59, 30);
  const env = { PROFILES: r2, BACKEND_HOST: "poadomains.link", MEDIA_UPLOAD_LIMITER: { limit: async () => ({ success: true }) } };
  for (let i = 0; i < MEDIA_UPLOAD_HOURLY_PER_CLIENT; i++) {
    const ok = await handleMediaUpload(uploadReq("203.0.113.50"), env, undefined, () => now);
    assert.equal(ok.status, 200, "upload " + i);
  }
  const over = await handleMediaUpload(uploadReq("203.0.113.50"), env, undefined, () => now);
  assert.equal(over.status, 429);
  assert.equal((await over.json()).code, "MEDIA_HOURLY_LIMITED");
  assert.equal(over.headers.get("retry-after"), "30");
  // Another client is still allowed this hour; the same client is allowed next hour.
  assert.equal((await handleMediaUpload(uploadReq("203.0.113.51"), env, undefined, () => now)).status, 200);
  assert.equal((await handleMediaUpload(uploadReq("203.0.113.50"), env, undefined, () => now + 60_000)).status, 200);
  for (const key of r2.store.keys()) assert.ok(!key.includes("203.0.113"), "raw IP not in key: " + key);

  // Global cap across clients.
  const g = mockR2();
  for (let i = 0; i < MEDIA_UPLOAD_HOURLY_GLOBAL; i++) assert.deepEqual(await checkHourlyUploadCaps(g, "10.0.0." + (i % 250), now), { limited: false });
  const globalOver = await checkHourlyUploadCaps(g, "10.9.9.9", now);
  assert.equal(globalOver.limited, true);

  // Counter storage failure fails closed.
  const failing = { ...mockR2(), get: async () => { throw Error("r2 down"); } };
  const down = await handleMediaUpload(uploadReq(), { ...env, PROFILES: failing }, undefined, () => now);
  assert.equal(down.status, 503);
  assert.equal((await down.json()).code, "MEDIA_RATE_UNAVAILABLE");
});

test("validateSafePublicImageUrl allows public https image URLs and rejects SSRF / non-public targets", () => {
  assert.equal(
    validateSafePublicImageUrl("https://pub-fc606df28da84dbabc0f8782d8ab944e.r2.dev/poa-domains/moon.png")?.href,
    "https://pub-fc606df28da84dbabc0f8782d8ab944e.r2.dev/poa-domains/moon.png",
  );
  assert.equal(validateSafePublicImageUrl("https://cdn.example.com:443/a.png")?.hostname, "cdn.example.com");
  for (const bad of [
    "",
    "not-a-url",
    "http://cdn.example.com/a.png",
    "https://user:pass@cdn.example.com/a.png",
    "https://cdn.example.com:8443/a.png",
    "https://localhost/a.png",
    "https://sub.localhost/a.png",
    "https://service.local/a.png",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://127.0.0.1/a.png",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/a.png",
    "https://[::1]/a.png",
    "https://intranet/a.png",
    "https://1.0.0.127.in-addr.arpa/a.png",
    "https://cdn.example.com/" + "a".repeat(2050),
  ]) {
    assert.equal(validateSafePublicImageUrl(bad), null, bad);
  }
});

test("handleDomainAvatarGet serves committed https:// and ipfs:// avatars same-origin with R2 caching and strict guards", async () => {
  const r2 = mockR2();
  const owner = nativeAddress(randomBytes(32));
  const env = {
    PROFILES: r2,
    BACKEND_HOST: "poadomains.link",
    PUBLIC_EXPLORER_URL: "https://poadomains.link",
    MEDIA_UPLOAD_LIMITER: { limit: async () => ({ success: true }) },
  };
  const makeDeed = (name, image, extra = {}) => {
    const meta = buildProfileWitness({
      name,
      rightsHash: "a".repeat(64),
      poa: owner,
      description: `${name} profile`,
      image,
    });
    return { id: "d".repeat(64), name, owner, rightsHash: "a".repeat(64), retired: false, metadata: [meta], ...extra };
  };

  // 1. Committed https:// avatar -> fetches once, magic-byte sniffs, caches in R2, serves subsequent GET/HEAD from cache
  const extUrl = "https://pub-fc606df28da84dbabc0f8782d8ab944e.r2.dev/poa-domains/moon.png";
  const moonDeed = makeDeed("moon", extUrl);
  let fetchCalls = 0;
  const okFetch = async (url, init) => {
    fetchCalls++;
    assert.equal(url, extUrl);
    assert.equal(init.redirect, "manual");
    return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
  };
  const lookupMoon = async () => ({ status: 200, deed: moonDeed });

  const firstGet = await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/moon"), env, "moon", lookupMoon, okFetch);
  assert.equal(firstGet.status, 200);
  assert.equal(firstGet.headers.get("content-type"), "image/png");
  assert.equal(firstGet.headers.get("content-disposition"), "inline");
  assert.deepEqual(new Uint8Array(await firstGet.arrayBuffer()), SAMPLE_PNG);
  assert.equal(fetchCalls, 1);

  // Cached GET & HEAD hit R2 without calling fetch again
  const cachedGet = await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/moon"), env, "moon", lookupMoon, okFetch);
  assert.equal(cachedGet.status, 200);
  assert.deepEqual(new Uint8Array(await cachedGet.arrayBuffer()), SAMPLE_PNG);
  assert.equal(fetchCalls, 1);

  const cachedHead = await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/moon", { method: "HEAD" }), env, "moon", lookupMoon, okFetch);
  assert.equal(cachedHead.status, 200);
  assert.equal(cachedHead.headers.get("content-length"), String(SAMPLE_PNG.byteLength));
  assert.equal(fetchCalls, 1);

  // HEAD on cold cache (no PROFILES) still validates & returns empty body
  const coldHead = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/domain/moon", { method: "HEAD" }),
    { BACKEND_HOST: "poadomains.link" },
    "moon",
    lookupMoon,
    okFetch,
  );
  assert.equal(coldHead.status, 200);
  assert.equal(await coldHead.text(), "");
  assert.equal(fetchCalls, 2);

  // 2. Committed ipfs:// avatar -> served directly via handleMediaGet with zero external fetches
  const upRes = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: SAMPLE_PNG,
    }),
    env,
  );
  const { uri } = await upRes.json();
  const ipfsDeed = makeDeed("nova", uri);
  const ipfsRes = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/domain/nova"),
    env,
    "nova",
    async () => ({ status: 200, deed: ipfsDeed }),
    async () => assert.fail("ipfs:// must never fetch externally"),
  );
  assert.equal(ipfsRes.status, 200);
  assert.equal(ipfsRes.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await ipfsRes.arrayBuffer()), SAMPLE_PNG);

  // 3. Guards: method, path, withheld/404, retired, reset/empty image, self-host, SSRF, redirects, bad format, oversized
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/moon", { method: "POST" }), env, "moon", lookupMoon)).status, 405);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/a/b"), env, "a/b", lookupMoon)).status, 400);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/hidden"), env, "hidden", async () => ({ status: 409, code: "PUBLIC_RECORD_WITHHELD" }))).status, 409);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/missing"), env, "missing", async () => ({ status: 404, code: "NOT_FOUND" }))).status, 404);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/old"), env, "old", async () => ({ status: 200, deed: { ...moonDeed, retired: true } }))).status, 404);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/reset"), env, "reset", async () => ({ status: 200, deed: { ...moonDeed, profileResetAt: 1 } }))).status, 404);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/noimg"), env, "noimg", async () => ({ status: 200, deed: makeDeed("noimg", null) }))).status, 404);

  const selfDeed = makeDeed("loop", "https://poadomains.link/v1/media/domain/loop");
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/loop"), env, "loop", async () => ({ status: 200, deed: selfDeed }), async () => assert.fail("self-host must not fetch"))).status, 404);

  const ssrfDeed = makeDeed("meta", "https://169.254.169.254/latest/meta-data/");
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/meta"), env, "meta", async () => ({ status: 200, deed: ssrfDeed }), async () => assert.fail("SSRF IP must not fetch"))).status, 404);

  const uncachedDeed = makeDeed("other", "https://cdn.example.com/other.png");
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/other"), env, "other", async () => ({ status: 200, deed: uncachedDeed }), async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/" } }))).status, 404);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/other"), env, "other", async () => ({ status: 200, deed: uncachedDeed }), async () => { throw Error("network down"); })).status, 404);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/other"), env, "other", async () => ({ status: 200, deed: uncachedDeed }), async () => new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", { status: 200, headers: { "content-type": "image/png" } }))).status, 400);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/other"), env, "other", async () => ({ status: 200, deed: uncachedDeed }), async () => new Response(SAMPLE_PNG, { status: 200, headers: { "content-length": String(6 * 1024 * 1024) } }))).status, 413);
  assert.equal((await handleDomainAvatarGet(new Request("https://poadomains.link/v1/media/domain/other"), env, "other", async () => ({ status: 200, deed: uncachedDeed }), async () => new Response(new Uint8Array(5 * 1024 * 1024 + 10), { status: 200 }))).status, 413);
});

test("R2 512px avatar thumbnail caching pre-warms uploads, backfills legacy CIDs and external avatars, and rejects arbitrary widths", async () => {
  const r2 = mockR2();
  const owner = nativeAddress(randomBytes(32));
  const env = {
    PROFILES: r2,
    BACKEND_HOST: "poadomains.link",
    PUBLIC_EXPLORER_URL: "https://poadomains.link",
    MEDIA_UPLOAD_LIMITER: { limit: async () => ({ success: true }) },
  };
  const largeRgb = new Uint8Array(1024 * 640 * 3);
  for (let i = 0; i < largeRgb.length; i += 3) {
    largeRgb[i] = 180;
    largeRgb[i + 1] = 32;
    largeRgb[i + 2] = 64;
  }
  const largePng = encodePngRgb(1024, 640, largeRgb);
  const smallPng = encodePngRgb(64, 64, new Uint8Array(64 * 64 * 3));

  // 1. Upload with ctx.waitUntil eagerly pre-warms v1/media/thumb/512/<cid>.png in R2
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const upRes = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: largePng,
    }),
    env,
    undefined,
    undefined,
    ctx,
  );
  assert.equal(upRes.status, 200);
  const { cid } = await upRes.json();
  await Promise.all(pending.splice(0));
  const thumbKey = mediaThumbKeyForCid(cid);
  assert.ok(r2.store.has(thumbKey), "large upload pre-warms 512px thumbnail in R2");

  // Full-res GET returns exact unmodified original bytes
  const fullRes = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}`), env, cid);
  assert.equal(fullRes.status, 200);
  assert.deepEqual(new Uint8Array(await fullRes.arrayBuffer()), largePng);

  // ?w=512 GET and HEAD serve cached R2 512x320 thumbnail
  const cachedThumb = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}?w=${MEDIA_THUMB_WIDTH}`), env, cid);
  assert.equal(cachedThumb.status, 200);
  assert.equal(cachedThumb.headers.get("content-type"), "image/png");
  assert.equal(cachedThumb.headers.get("x-poa-media-variant"), "thumb-512");
  const decThumb = decodePng(new Uint8Array(await cachedThumb.arrayBuffer()));
  assert.equal(decThumb.width, 512);
  assert.equal(decThumb.height, 320);

  const headThumb = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}?w=512`, { method: "HEAD" }), env, cid);
  assert.equal(headThumb.status, 200);
  assert.equal(headThumb.headers.get("x-poa-media-variant"), "thumb-512");

  // 2. Legacy pre-existing original without thumbnail: HEAD skips decode, first GET generates & caches, second GET hits R2
  r2.store.delete(thumbKey);
  const coldHead = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}?w=512`, { method: "HEAD" }), env, cid);
  assert.equal(coldHead.status, 200);
  assert.equal(coldHead.headers.get("x-poa-media-variant"), "original");
  assert.equal(r2.store.has(thumbKey), false, "HEAD never decodes or writes thumbnail");

  const genGet = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}?w=512`), env, cid, ctx);
  assert.equal(genGet.status, 200);
  assert.equal(genGet.headers.get("x-poa-media-variant"), "thumb-512-generated");
  const genDec = decodePng(new Uint8Array(await genGet.arrayBuffer()));
  assert.equal(genDec.width, 512);
  assert.equal(genDec.height, 320);
  await Promise.all(pending.splice(0));
  assert.ok(r2.store.has(thumbKey), "lazy GET persisted 512px thumbnail to R2");

  const warmGet = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}?w=512`), env, cid);
  assert.equal(warmGet.status, 200);
  assert.equal(warmGet.headers.get("x-poa-media-variant"), "thumb-512");

  // 3. Compact <=512px upload does NOT duplicate in R2 and returns original cleanly
  const smallUp = await handleMediaUpload(
    new Request("https://poadomains.link/v1/media/upload", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: smallPng,
    }),
    env,
  );
  const { cid: smallCid } = await smallUp.json();
  assert.equal(r2.store.has(mediaThumbKeyForCid(smallCid)), false);
  const smallThumbGet = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${smallCid}?w=512`), env, smallCid);
  assert.equal(smallThumbGet.status, 200);
  assert.equal(smallThumbGet.headers.get("x-poa-media-variant"), "original");
  assert.deepEqual(new Uint8Array(await smallThumbGet.arrayBuffer()), smallPng);

  // 4. External committed https:// avatar with ?w=512 caches both original and 512px thumbnail in R2
  const extUrl = "https://cdn.example.com/big-heart.png";
  const meta = buildProfileWitness({ name: "heart", rightsHash: "a".repeat(64), poa: owner, description: "hi", image: extUrl });
  const extDeed = { id: "d".repeat(64), name: "heart", owner, rightsHash: "a".repeat(64), retired: false, metadata: [meta] };
  let extFetches = 0;
  const extFetch = async () => {
    extFetches++;
    return new Response(largePng, { status: 200, headers: { "content-type": "image/png" } });
  };
  const extGen = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/domain/heart?w=512"),
    env,
    "heart",
    async () => ({ status: 200, deed: extDeed }),
    extFetch,
  );
  assert.equal(extGen.status, 200);
  assert.equal(extGen.headers.get("x-poa-media-variant"), "thumb-512-generated");
  assert.equal(decodePng(new Uint8Array(await extGen.arrayBuffer())).width, 512);
  assert.equal(extFetches, 1);

  const extHit = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/domain/heart?w=512"),
    env,
    "heart",
    async () => ({ status: 200, deed: extDeed }),
    extFetch,
  );
  assert.equal(extHit.status, 200);
  assert.equal(extHit.headers.get("x-poa-media-variant"), "thumb-512");
  assert.equal(extFetches, 1);

  const extHead = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/domain/heart?w=512", { method: "HEAD" }),
    env,
    "heart",
    async () => ({ status: 200, deed: extDeed }),
    extFetch,
  );
  assert.equal(extHead.status, 200);
  assert.equal(extHead.headers.get("x-poa-media-variant"), "thumb-512");

  // Delete external thumb only -> re-generates from cached original with zero upstream fetches
  for (const k of [...r2.store.keys()]) if (k.startsWith("v1/media/thumb/512/ext/")) r2.store.delete(k);
  const extBackfill = await handleDomainAvatarGet(
    new Request("https://poadomains.link/v1/media/domain/heart?w=512"),
    env,
    "heart",
    async () => ({ status: 200, deed: extDeed }),
    extFetch,
  );
  assert.equal(extBackfill.status, 200);
  assert.equal(extBackfill.headers.get("x-poa-media-variant"), "thumb-512-generated");
  assert.equal(extFetches, 1);

  // 5. Strict query allowlist rejects arbitrary widths / extra params with 400 QUERY_NOT_ALLOWED
  for (const qs of ["?w=256", "?w=1024", "?w=512&w=512", "?foo=1"]) {
    const badCidRes = await handleMediaGet(new Request(`https://poadomains.link/v1/media/${cid}${qs}`), env, cid);
    assert.equal(badCidRes.status, 400, qs);
    assert.equal((await badCidRes.json()).code, "QUERY_NOT_ALLOWED");
    const badDomRes = await handleDomainAvatarGet(
      new Request(`https://poadomains.link/v1/media/domain/heart${qs}`),
      env,
      "heart",
      async () => ({ status: 200, deed: extDeed }),
    );
    assert.equal(badDomRes.status, 400, qs);
    assert.equal((await badDomRes.json()).code, "QUERY_NOT_ALLOWED");
  }
});
