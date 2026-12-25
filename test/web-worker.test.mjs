import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import webWorker, {
  canonicalEdgeCacheKey,
  computeEdgeEtag,
  edgeCachePolicy,
  etagMatches,
  fetchWithEdgeCache,
  handleWebRequest,
  shouldBypassEdgeCache,
} from "../dist/web-worker.mjs";
import { handleOgImageRequest, warmOgImage } from "../dist/og-http.mjs";
import { encodePngRgb, OG_WIDTH, OG_HEIGHT } from "../dist/src/og-png.js";
import { parseConfig } from "../scripts/worker-deploy.mjs";
import {
  WEB_WORKER,
  WEB_HOST,
  WEB_URL,
  validateWebConfig,
  webWranglerArgs,
  assertWebGitHub,
  smokeCheckWeb,
  runWebDeploy,
} from "../scripts/web-deploy.mjs";

function makeEnv(overrides = {}) {
  const registryCalls = [];
  const assetCalls = [];
  const env = {
    PUBLIC_EXPLORER_URL: "https://poadomains.link",
    BACKEND_HOST: "poadomains-registry.maxinfeld-artshow.workers.dev",
    WEB_HOST,
    ASSETS: {
      async fetch(req) {
        assetCalls.push({ url: req.url, method: req.method });
        const u = new URL(req.url);
        if (u.pathname === "/" || u.pathname === "/index.html") {
          return new Response("<!doctype html><title>PoA domains</title>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8", "access-control-allow-origin": "*" },
          });
        }
        if (u.pathname === "/terms") {
          return new Response("<!doctype html><title>Terms - PoA domains</title>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (u.pathname === "/app.js") {
          return new Response("console.log('ui');", {
            status: 200,
            headers: { "content-type": "text/javascript; charset=utf-8" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
    REGISTRY_API: {
      async fetch(req) {
        registryCalls.push({ url: req.url, method: req.method, accept: req.headers.get("accept") });
        const u = new URL(req.url);
        if (u.pathname === "/healthz") return Response.json({ status: "ok", processAlive: true, sequence: 100 });
        if (u.pathname === "/v1/state") {
          return Response.json({
            state: { names: { maxi: { activeId: "d1" } }, deeds: { d1: { id: "d1", name: "maxi", owner: "poa1abc", rights: { kind: "permanent" } } } },
            stateHash: "abc123",
          });
        }
        if (u.pathname === "/v1/names/maxi") {
          return Response.json({ name: "maxi", deed: { id: "d1", name: "maxi", owner: "poa1abc", rights: { kind: "permanent" } } });
        }
        if (u.pathname === "/v1/escrow/market") return Response.json({ items: [] });
        if (u.pathname === "/v1/escrow/subnames") return Response.json({ items: [] });
        if (u.pathname === "/mcp") return Response.json({ jsonrpc: "2.0", result: { ok: true } });
        return Response.json({ code: "NOT_FOUND" }, { status: 404 });
      },
    },
    ...overrides,
  };
  return { env, registryCalls, assetCalls };
}

test("poadomains-web serves static assets, HTML shells, and discovery at the edge with zero REGISTRY_API hops", async () => {
  const { env, registryCalls, assetCalls } = makeEnv();
  const home = await webWorker.fetch(new Request("https://poadomains.link/"), env);
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("access-control-allow-origin"), null, "HTML loses wildcard CORS");
  assert.ok(home.headers.get("content-security-policy")?.includes("default-src 'none'"));
  assert.equal(registryCalls.length, 0, "HTML root must not touch REGISTRY_API");
  assert.equal(assetCalls.length, 1);

  const deep = await webWorker.fetch(new Request("https://poadomains.link/d/maxi"), env);
  assert.equal(deep.status, 200);
  assert.match(await deep.text(), /PoA domains/);
  assert.equal(registryCalls.length, 0, "browser HTML deep link stays at edge");

  const js = await webWorker.fetch(new Request("https://poadomains.link/app.js"), env);
  assert.equal(js.status, 200);
  assert.equal(registryCalls.length, 0);

  const llms = await webWorker.fetch(new Request("https://poadomains.link/llms.txt"), env);
  assert.equal(llms.status, 200);
  assert.equal(llms.headers.get("access-control-allow-origin"), "*");
  assert.equal(registryCalls.length, 0);

  const llmsHead = await webWorker.fetch(new Request("https://poadomains.link/llms.txt", { method: "HEAD" }), env);
  assert.equal(llmsHead.status, 200);
  assert.equal(await llmsHead.text(), "");

  const badDiscoveryMethod = await webWorker.fetch(new Request("https://poadomains.link/llms.txt", { method: "POST" }), env);
  assert.equal(badDiscoveryMethod.status, 405);

  const robots = await webWorker.fetch(new Request("https://poadomains.link/robots.txt"), env);
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /User-agent/);
  assert.equal(registryCalls.length, 0);
});

test("poadomains-web forwards /v1/*, /mcp, /healthz and agent Markdown/sitemap reads over REGISTRY_API Service Binding", async () => {
  const { env, registryCalls } = makeEnv();

  // Production host passes URL through verbatim
  const health = await webWorker.fetch(new Request("https://poadomains.link/healthz"), env);
  assert.equal(health.status, 200);
  assert.equal(registryCalls[0].url, "https://poadomains.link/healthz");

  // Pre-cutover workers.dev preview host rewrites forwarded hostname to BACKEND_HOST
  const webPreviewState = await webWorker.fetch(new Request(`${WEB_URL}/v1/state`), env);
  assert.equal(webPreviewState.status, 200);
  assert.equal(registryCalls[1].url, `https://${env.BACKEND_HOST}/v1/state`);

  const mcpRes = await webWorker.fetch(new Request(`${WEB_URL}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }), env);
  assert.equal(mcpRes.status, 200);
  assert.equal(registryCalls[2].url, `https://${env.BACKEND_HOST}/mcp`);
  assert.equal(registryCalls[2].method, "POST");

  // Sitemap fetches /v1/state over REGISTRY_API
  const sitemap = await webWorker.fetch(new Request("https://poadomains.link/sitemap.xml"), env);
  assert.equal(sitemap.status, 200);
  assert.match(await sitemap.text(), /<urlset/);

  // Markdown deep link reads state + name + escrow via REGISTRY_API
  const md = await webWorker.fetch(new Request("https://poadomains.link/d/maxi", { headers: { accept: "text/markdown" } }), env);
  assert.equal(md.status, 200);
  assert.match(md.headers.get("content-type") ?? "", /text\/markdown/);
  assert.match(await md.text(), /maxi/);
});

test("poadomains-web enforces host allowlist, URL bounds, HTTP method guards, and fail-closed 503 on backend errors", async () => {
  const { env } = makeEnv();
  const badHost = await handleWebRequest(new Request("https://evil.example/"), env);
  assert.equal(badHost.status, 400);
  assert.equal((await badHost.json()).code, "HOST");

  const longUrl = await handleWebRequest(new Request("https://poadomains.link/" + "a".repeat(8200)), env);
  assert.equal(longUrl.status, 414);
  assert.equal((await longUrl.json()).code, "URL_SIZE");

  const badMethod = await handleWebRequest(new Request("https://poadomains.link/app.js", { method: "DELETE" }), env);
  assert.equal(badMethod.status, 405);

  const brokenEnv = makeEnv({
    REGISTRY_API: { async fetch() { throw new Error("backend unreachable"); } },
  }).env;
  const errRes = await handleWebRequest(new Request("https://poadomains.link/v1/state"), brokenEnv);
  assert.equal(errRes.status, 503);
  assert.equal((await errRes.json()).code, "REGISTRY_UNAVAILABLE");

  const non200StateEnv = makeEnv({
    REGISTRY_API: { async fetch() { return new Response("err", { status: 503 }); } },
  }).env;
  const sitemapFallback = await handleWebRequest(new Request("https://poadomains.link/sitemap.xml"), non200StateEnv);
  assert.equal(sitemapFallback.status, 200);
});

test("poadomains-web config, deploy script and workflow enforce stateless invariants and live smoke verification", async () => {
  const cfg = parseConfig(readFileSync("wrangler.web.jsonc", "utf8"));
  assert.equal(validateWebConfig(cfg).name, WEB_WORKER);
  assert.deepEqual(cfg.routes, [{ pattern: "poadomains.link", custom_domain: true }]);
  assert.equal(validateWebConfig({ ...cfg, routes: undefined }).name, WEB_WORKER);
  for (const bad of [
    { name: "wrong" },
    { durable_objects: { bindings: [{ name: "REGISTRY", class_name: "PoaRegistry" }] } },
    { r2_buckets: [{ binding: "BACKUPS", bucket_name: "poadomains-registry-backups" }] },
    { services: [] },
    { vars: { ...cfg.vars, POA_ESCROW_ENABLED: "true" } },
    { routes: [{ pattern: "evil.example", custom_domain: true }] },
  ]) {
    assert.throws(() => validateWebConfig({ ...cfg, ...bad }));
  }

  assert.ok(webWranglerArgs("wrangler.web.jsonc", true).includes("--dry-run"));
  assert.ok(!webWranglerArgs("wrangler.web.jsonc", false).includes("--dry-run"));

  const w = parse(readFileSync(".github/workflows/deploy-web.yml", "utf8"));
  assert.ok("pull_request" in w.on && "merge_group" in w.on && "workflow_run" in w.on && "workflow_dispatch" in w.on);
  assert.ok(!JSON.stringify(w.jobs["web-dry-run"]).includes("secrets."));
  assert.equal(w.jobs["deploy-web"].environment, "production");
  assert.ok(!JSON.stringify(w).includes("POA_ESCROW_KEY"));

  const envProd = {
    WORKER_DEPLOY_ENABLED: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "maximusmaximus/poa-domains",
    GITHUB_REF: "refs/heads/main",
    GITHUB_TOKEN: "tok",
    CLOUDFLARE_API_TOKEN: "cf-tok",
    DEPLOY_POSTCHECK_DELAY_MS: "0",
  };
  await assert.rejects(assertWebGitHub({ ...envProd, GITHUB_REF: "refs/heads/feature" }, async () => assert.fail("no call")), /WEB_DEPLOY_REQUIRES_PRODUCTION_MAIN/);

  const okFetch = async (url) => {
    if (url.includes("/environments/production")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ name: "production", can_admins_bypass: false, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }),
      };
    }
    if (url.endsWith("/robots.txt")) return { ok: true, status: 200, text: async () => "User-agent: *" };
    if (url.endsWith("/llms.txt")) return { ok: true, status: 200, text: async () => "# poadomains.link" };
    if (url.endsWith("/terms")) return { ok: true, status: 200, text: async () => "<title>PoA domains Terms</title>" };
    if (url.endsWith("/d/maxi") || url.endsWith("/")) return { ok: true, status: 200, text: async () => '<title>PoA domains</title><link href="/style.css?v=1234abcd"/>' };
    if (url.endsWith("/healthz")) return { ok: true, status: 200, json: async () => ({ status: "ok", processAlive: true, sequence: 1700 }) };
    if (url.endsWith("/v1/state")) return { ok: true, status: 200, json: async () => ({ state: {}, stateHash: "h1" }) };
    if (url.endsWith("/v1/escrow/capabilities")) return { ok: true, status: 200, json: async () => ({ enabled: true, freshness: { code: null } }) };
    throw Error("unexpected " + url);
  };
  const smoke = await smokeCheckWeb(WEB_URL, okFetch, 0, 1);
  assert.equal(smoke.ok, true);
  assert.equal(smoke.escrowEnabled, true);
  assert.equal(smoke.styleTag, "/style.css?v=1234abcd");

  // Retries transient edge propagation placeholder body cleanly
  let propTries = 0;
  const retrySmoke = await smokeCheckWeb(WEB_URL, async (u) => {
    if (u.endsWith("/terms") && ++propTries === 1) return { ok: true, status: 200, text: async () => "propagating..." };
    return okFetch(u);
  }, 0, 3);
  assert.equal(retrySmoke.ok, true);
  assert.equal(propTries, 2);

  await assert.rejects(
    smokeCheckWeb(WEB_URL, async (u) => u.endsWith("/v1/escrow/capabilities")
      ? { ok: true, status: 200, json: async () => ({ enabled: true, freshness: { code: "ESCROW_PROTOCOL_CHANGED" } }) }
      : okFetch(u), 0, 1),
    /ESCROW_PROTOCOL_CHANGED/,
  );

  const calls = [];
  const dry = await runWebDeploy({
    dryRun: true,
    env: { POA_ESCROW_KEY: "strip-me", GITHUB_TOKEN: "strip-me" },
    run: (_exe, args, opts) => {
      assert.equal(opts.env.POA_ESCROW_KEY, undefined);
      assert.equal(opts.env.GITHUB_TOKEN, undefined);
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.equal(dry.dryRun, true);
  assert.equal(calls.length, 1);

  calls.length = 0;
  const live = await runWebDeploy({
    dryRun: false,
    env: envProd,
    fetchImpl: okFetch,
    run: (_exe, args) => { calls.push(args); return { status: 0 }; },
  });
  assert.equal(live.dryRun, false);
  assert.equal(live.checks.length, 2);
  assert.equal(calls.length, 2);
});

test("edge cache allowlist, SWR, ETag/304, HEAD safety, coalescing, and bypass headers work end-to-end", async () => {
  // 1. Route allowlist: only public read-only feeds are eligible; writes/auth/private/checkout routes never cache
  for (const path of [
    "/v1/capabilities",
    "/v1/capabilities?include=emoji",
    "/v1/state",
    "/v1/escrow/market",
    "/v1/escrow/market?limit=100",
    "/v1/escrow/market?limit=100&sort=closes&order=asc&cursor=abc",
    "/v1/escrow/subnames",
    "/v1/escrow/capabilities",
    "/v1/treasury",
    "/v1/prize-pools",
    "/v1/prize-pools?category=auction",
    "/v1/prize-pools/history",
    "/v1/prize-pools/receipts",
    "/v1/network-status",
    "/v1/page-preview?kind=site",
    "/v1/page-preview?kind=d&name=maxi",
    "/v1/activity",
    "/v1/activity?limit=25&category=market",
  ]) {
    const u = new URL("https://poadomains.link" + path);
    assert.ok(edgeCachePolicy(u, new Request(u)), `expected cache rule for ${path}`);
  }
  for (const path of [
    "/v1/state?bad=1",
    "/v1/escrow/market?x=1",
    "/v1/escrow/subnames?parent=ai",
    "/v1/escrow/capabilities?x=1",
    "/v1/treasury?x=1",
    "/v1/network-status?x=1",
    "/v1/page-preview",
    "/v1/escrow/account",
    "/v1/escrow/domain",
    "/v1/quote?name=alpha",
    "/v1/nonce?signer=poa1abc",
    "/healthz",
    "/mcp",
  ]) {
    const u = new URL("https://poadomains.link" + path);
    assert.equal(edgeCachePolicy(u, new Request(u)), null, `expected NO cache rule for ${path}`);
  }
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state", { method: "POST" })), null);
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state", { headers: { authorization: "Bearer tok" } })), null);

  // Canonical key sorts query params identically
  assert.equal(
    canonicalEdgeCacheKey(new URL("https://poadomains.link/v1/activity?sort=newest&limit=50")).url,
    canonicalEdgeCacheKey(new URL("https://poadomains.link/v1/activity?limit=50&sort=newest")).url,
  );
  // Keep edge-cache MARKET_CACHE_KEYS in lockstep with escrow-public MARKET_QUERY_KEYS
  {
    const extractKeys = (file, declRe) => {
      const src = readFileSync(new URL(file, import.meta.url), "utf8");
      const m = src.match(declRe);
      assert.ok(m, `missing key declaration in ${file}`);
      return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
    };
    const edgeKeys = extractKeys("../cloudflare/edge-cache.ts", /const MARKET_CACHE_KEYS = new Set\(\[([\s\S]*?)\]\)/);
    const escrowKeys = extractKeys("../cloudflare/escrow-public.ts", /export const MARKET_QUERY_KEYS = \[([\s\S]*?)\] as const/);
    assert.deepEqual(edgeKeys, escrowKeys, "MARKET_CACHE_KEYS must match MARKET_QUERY_KEYS");
  }
  // Weak ETag matching & bypass checks
  assert.equal(etagMatches('W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"other", W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches("*", 'W/"abc"'), true);
  assert.equal(etagMatches('"other"', 'W/"abc"'), false);
  assert.equal(etagMatches(null, 'W/"abc"'), false);
  assert.equal(shouldBypassEdgeCache(new Request("https://poadomains.link/v1/state", { headers: { "x-poa-fresh": "1" } })), true);
  assert.equal(shouldBypassEdgeCache(new Request("https://poadomains.link/v1/state", { headers: { "cache-control": "no-cache" } })), false);

  // 2. Full lifecycle with injectable EdgeCacheLike + fake clock + ctx.waitUntil
  const store = new Map();
  const mockCache = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    },
  };
  let nowMs = 1_700_000_000_000;
  let seq = 100;
  let stateOriginCalls = 0;
  let marketOriginCalls = 0;
  let serverClock = 1_700_000_000_000;
  const pendingBg = [];
  const ctx = { waitUntil: (p) => pendingBg.push(p) };

  const { env } = makeEnv({
    REGISTRY_API: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/v1/state") {
          stateOriginCalls++;
          return Response.json({
            state: { sequence: seq, names: { maxi: { activeId: "d1" } }, deeds: { d1: { id: "d1", name: "maxi", owner: "poa1abc", rights: { kind: "permanent" } } } },
            stateHash: `${seq.toString(16).padStart(16, "0")}abcdef0123456789`,
          });
        }
        if (u.pathname === "/v1/escrow/market") {
          marketOriginCalls++;
          serverClock += 1000;
          return Response.json({ items: [{ id: "a1", name: "ai", status: "OPEN" }], serverTime: serverClock });
        }
        if (u.pathname === "/v1/capabilities") {
          return Response.json({ revision: "poa-mainnet-v1", emojiAliases: 5216 });
        }
        if (u.pathname === "/v1/activity") {
          if (req.method === "HEAD") return new Response(null, { status: 200 });
          return Response.json({ schema: "poa-domains.activity.v1", serverTimeMs: nowMs, items: [] });
        }
        return Response.json({ code: "ERR" }, { status: 503 });
      },
    },
  });

  // HEAD on cold miss does NOT poison cache
  const headMiss = await handleWebRequest(new Request("https://poadomains.link/v1/activity", { method: "HEAD" }), env, ctx, mockCache);
  assert.equal(headMiss.status, 200);
  assert.equal(store.size, 0);

  // Paginated /v1/escrow/market?limit=100 gets cached and adds CORS '*' even when origin omits it
  const marketUrl = new URL("https://poadomains.link/v1/escrow/market?limit=100");
  const marketRes = await fetchWithEdgeCache(
    new Request(marketUrl, { headers: { origin: "https://maximusmaximus.github.io" } }),
    marketUrl,
    edgeCachePolicy(marketUrl, new Request(marketUrl)),
    () => env.REGISTRY_API.fetch(new Request(marketUrl)),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  assert.equal(marketRes.status, 200);
  assert.equal(marketRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(marketRes.headers.get("x-edge-cache"), "MISS");
  assert.equal(marketOriginCalls, 1);

  // Cold MISS on /v1/state stores response with fast state ETag
  const r1 = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state"),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-edge-cache"), "MISS");
  assert.equal(r1.headers.get("cache-control"), "no-cache");
  const etag1 = r1.headers.get("etag");
  assert.match(etag1, /^W\/"s-100-/);
  assert.equal(stateOriginCalls, 1);

  // Warm HIT within freshMs (8s) makes 0 origin calls
  nowMs += 3000;
  const r2 = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state"),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-edge-cache"), "HIT");
  assert.equal(r2.headers.get("x-edge-age"), "3");
  assert.equal(stateOriginCalls, 1);

  // Conditional If-None-Match on warm HIT returns 304 Not Modified with empty body & 0 origin calls
  const r304 = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state", { headers: { "if-none-match": etag1 } }),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  assert.equal(r304.status, 304);
  assert.equal(await r304.text(), "");
  assert.equal(stateOriginCalls, 1);

  // HEAD on warm HIT returns 200 empty body with 0 origin calls
  const headHit = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state", { method: "HEAD" }),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state", { method: "HEAD" })),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  assert.equal(headHit.status, 200);
  assert.equal(await headHit.text(), "");
  assert.equal(stateOriginCalls, 1);

  // STALE + SWR (age 12s: between 8s freshMs and 33s freshMs+staleMs): serves stale immediately & refreshes in background
  nowMs += 9000; // total age = 12s
  seq = 101;
  const rStale = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state"),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  assert.equal(rStale.headers.get("x-edge-cache"), "STALE");
  assert.equal((await rStale.json()).state.sequence, 100);
  await Promise.all(pendingBg.splice(0));
  assert.equal(stateOriginCalls, 2);

  // Next request immediately sees refreshed seq 101 as HIT
  const rFresh = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state"),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  assert.equal(rFresh.headers.get("x-edge-cache"), "HIT");
  assert.equal((await rFresh.json()).state.sequence, 101);
  assert.equal(stateOriginCalls, 2);

  // Explicit x-poa-fresh: 1 bypasses cache, fetches live seq 102, and refreshes cache
  seq = 102;
  const rBypass = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/state", { headers: { "x-poa-fresh": "1" } }),
    new URL("https://poadomains.link/v1/state"),
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/state")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  assert.equal(rBypass.headers.get("x-edge-cache"), "BYPASS");
  assert.equal((await rBypass.json()).state.sequence, 102);
  assert.equal(stateOriginCalls, 3);

  // Volatile serverTime on /v1/escrow/market keeps identical ETag across refreshes -> 304 works even after expiry
  const mRule = edgeCachePolicy(new URL("https://poadomains.link/v1/escrow/market"), new Request("https://poadomains.link/v1/escrow/market"));
  const m1 = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/escrow/market"),
    new URL("https://poadomains.link/v1/escrow/market"),
    mRule,
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/escrow/market")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  const mEtag = m1.headers.get("etag");
  nowMs += 60_000; // expired past freshMs + staleMs
  const m2 = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/escrow/market", { headers: { "if-none-match": mEtag } }),
    new URL("https://poadomains.link/v1/escrow/market"),
    mRule,
    () => env.REGISTRY_API.fetch(new Request("https://poadomains.link/v1/escrow/market")),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  assert.equal(m2.status, 304);
  assert.equal(m2.headers.get("etag"), mEtag);
  assert.equal(marketOriginCalls, 3);

  // Request isolation: separate requests never share module-global I/O Promises across requests
  // (avoids Cloudflare Workers' cross-request promise resolution 503 when an earlier request hangs or cancels).
  store.clear();
  let capCalls = 0;
  const capRule = edgeCachePolicy(new URL("https://poadomains.link/v1/capabilities"), new Request("https://poadomains.link/v1/capabilities"));
  assert.equal(capRule?.staleIfSlowMs, 2_500);
  const hungReq = fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/capabilities"),
    new URL("https://poadomains.link/v1/capabilities"),
    capRule,
    () => new Promise(() => {}), // Simulates a request whose origin fetch never settles / gets canceled by Workers
    { cache: mockCache, ctx, now: () => nowMs },
  );
  void hungReq;
  const healthyCap = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/capabilities"),
    new URL("https://poadomains.link/v1/capabilities"),
    capRule,
    async () => { capCalls++; return Response.json({ revision: "v1" }); },
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  assert.equal(capCalls, 1);
  assert.equal(healthyCap.status, 200);
  assert.equal(healthyCap.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal((await healthyCap.json()).revision, "v1");

  // Verify staleIfSlowMs is configured on all core read routes to rescue DO restarts quickly
  for (const [path, expectedSlowMs] of [
    ["/v1/state", 4_000],
    ["/v1/ui-state", 4_000],
    ["/v1/escrow/market", 2_500],
    ["/v1/escrow/subnames", 2_500],
    ["/v1/escrow/capabilities", 2_500],
    ["/v1/activity", 2_500],
    ["/v1/treasury", 2_500],
    ["/v1/network-status", 2_500],
    ["/v1/sitemap-names", 2_500],
  ]) {
    const r = edgeCachePolicy(new URL("https://poadomains.link" + path), new Request("https://poadomains.link" + path));
    assert.equal(r?.staleIfSlowMs, expectedSlowMs, `${path} has staleIfSlowMs=${expectedSlowMs}`);
  }

  // Non-200 origin error is NEVER cached; cache read error fails open to origin
  const errRes = await fetchWithEdgeCache(
    new Request("https://poadomains.link/v1/capabilities"),
    new URL("https://poadomains.link/v1/capabilities"),
    capRule,
    async () => new Response("down", { status: 503 }),
    { cache: { match: async () => { throw new Error("cache down"); }, put: async () => {} }, ctx, now: () => nowMs },
  );
  assert.equal(errRes.status, 503);

  // computeEdgeEtag fallback when /v1/state lacks sequence/stateHash
  const fallbackTag = await computeEdgeEtag(
    edgeCachePolicy(new URL("https://poadomains.link/v1/state"), new Request("https://poadomains.link/v1/state")),
    new TextEncoder().encode('{"unexpected":true}').buffer,
  );
  assert.match(fallbackTag, /^W\/"s-[0-9a-f]{24}"$/);

  // handleWebRequest routes /v1/capabilities through edge cache when cache is provided
  const viaHandler1 = await handleWebRequest(new Request("https://poadomains.link/v1/capabilities"), env, ctx, mockCache);
  await Promise.all(pendingBg.splice(0));
  assert.equal(viaHandler1.status, 200);
  const viaHandler2 = await handleWebRequest(new Request("https://poadomains.link/v1/capabilities"), env, ctx, mockCache);
  assert.equal(viaHandler2.headers.get("x-edge-cache"), "HIT");
});

test("poadomains-web injects per-domain OG/X tags, pre-warms PNG on visit, serves cached /og/* PNGs with ETag/304, emojis and avatars", async () => {
  const owner = "poa1GzJQJ2zsUkG698fdUHn3azHVU5fNxH4ZX6x8HrSLQKz8";
  const tinyPng = encodePngRgb(2, 2, new Uint8Array([255, 100, 50, 50, 200, 255, 80, 220, 120, 255, 220, 60]));
  const statePayload = {
    stateHash: "oghash1",
    state: {
      sequence: 50,
      primaryNames: { [owner]: "maxi" },
      names: {
        maxi: { activeId: "d-maxi" },
        "💯": { activeId: "d-100" },
      },
      deeds: {
        "d-maxi": {
          id: "d-maxi",
          name: "maxi",
          owner,
          retired: false,
          metadata: [{ cid: "bafymaxi", document: { description: "PoA builder", image: "ipfs://bafyavatar" } }],
        },
        "d-100": { id: "d-100", name: "💯", owner, retired: false, metadata: [] },
      },
    },
  };
  const marketPayload = {
    items: [
      {
        name: "💯",
        kind: "auction",
        status: "OPEN",
        price: "3000.000000",
        high: { amount: "3300.000000", payer: owner },
        seller: owner,
      },
    ],
  };
  const subnamesPayload = {
    items: [{ parent: "maxi", status: "OPEN", price: "150.000000", seller: owner }],
  };

  const cacheMap = new Map();
  const mockCache = {
    async match(req) {
      const stored = cacheMap.get(req.url);
      if (!stored) return undefined;
      return new Response(stored.body.slice(0), { status: stored.status, headers: new Headers(stored.headers) });
    },
    async put(req, res) {
      cacheMap.set(req.url, {
        status: res.status,
        headers: [...res.headers.entries()],
        body: await res.arrayBuffer(),
      });
    },
  };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };

  const { env } = makeEnv({
    ASSETS: {
      async fetch() {
        return new Response(
          '<!doctype html><html><head><title>PoA domains</title><link rel="stylesheet" href="/style.css?v=0123456789ab" /></head><body>ok</body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    },
    REGISTRY_API: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/v1/state") return Response.json(statePayload);
        if (p === "/v1/escrow/market") return Response.json(marketPayload);
        if (p === "/v1/escrow/subnames") return Response.json(subnamesPayload);
        if (p === "/v1/names/secret") return Response.json({ code: "PUBLIC_RECORD_WITHHELD" }, { status: 404 });
        if (p.startsWith("/v1/names/")) return Response.json({ code: "NAME_NOT_FOUND" }, { status: 404 });
        if (p === "/v1/media/domain/maxi") return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });
        return Response.json({ ok: true });
      },
    },
  });

  // 1. Visiting /d/maxi injects OG + X Card tags and pre-warms the exact versioned PNG via ctx.waitUntil
  const pageRes = await handleWebRequest(new Request("https://poadomains.link/d/maxi"), env, ctx, mockCache);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /<title>maxi · PoA domains<\/title>/);
  assert.match(pageHtml, /<meta property="og:title" content="maxi · PoA domains" \/>/);
  assert.match(pageHtml, /<meta property="og:description" content="PoA builder Subdomains open to mint at 150 POA\." \/>/);
  assert.match(pageHtml, /<meta name="twitter:card" content="summary_large_image" \/>/);
  const ogMatch = /<meta property="og:image" content="https:\/\/poadomains\.link(\/og\/d\/maxi\.png\?v=[0-9a-f]{10})" \/>/.exec(pageHtml);
  assert.ok(ogMatch, "page HTML carries versioned og:image");
  await Promise.all(pending.splice(0));

  // 2. Fetching the exact og:image URL is now an immediate Edge Cache HIT with valid 1200x630 PNG bytes
  const hitRes = await handleWebRequest(new Request(`https://poadomains.link${ogMatch[1]}`), env, ctx, mockCache);
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers.get("content-type"), "image/png");
  assert.equal(hitRes.headers.get("x-edge-cache"), "HIT");
  assert.equal(hitRes.headers.get("access-control-allow-origin"), "*");
  const hitEtag = hitRes.headers.get("etag");
  assert.match(hitEtag, /^W\/"og-[0-9a-f]{10}"$/);
  const pngBytes = new Uint8Array(await hitRes.arrayBuffer());
  assert.equal(new DataView(pngBytes.buffer).getUint32(16, false), OG_WIDTH);
  assert.equal(new DataView(pngBytes.buffer).getUint32(20, false), OG_HEIGHT);

  // 3. Matching If-None-Match returns 304 Not Modified; HEAD returns empty body with PNG headers
  const res304 = await handleWebRequest(
    new Request(`https://poadomains.link${ogMatch[1]}`, { headers: { "if-none-match": hitEtag } }),
    env,
    ctx,
    mockCache,
  );
  assert.equal(res304.status, 304);
  const headHit = await handleWebRequest(
    new Request(`https://poadomains.link${ogMatch[1]}`, { method: "HEAD" }),
    env,
    ctx,
    mockCache,
  );
  assert.equal(headHit.status, 200);
  assert.equal(headHit.headers.get("content-type"), "image/png");
  assert.equal(await headHit.text(), "");

  // 4. Withheld domain returns neutral Unavailable tags and image
  const secretHtml = await (await handleWebRequest(new Request("https://poadomains.link/d/secret"), env, ctx, mockCache)).text();
  assert.match(secretHtml, /<title>Unavailable · PoA domains<\/title>/);
  assert.ok(!secretHtml.includes("PoA builder"));

  // 5. Direct handleOgImageRequest tests emoji fetch + edge cache + avatar + cold ETag 304 + 404/405
  let emojiFetchCalls = 0;
  const mockEmojiFetch = async () => {
    emojiFetchCalls++;
    return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });
  };
  const ogDeps = {
    security: { "x-content-type-options": "nosniff" },
    fail: (status, body) => Response.json(body, { status }),
    publicOrigin: "https://poadomains.link",
    readState: async () => statePayload,
    readName: async () => ({ status: 404, body: { code: "NAME_NOT_FOUND" } }),
    readEscrow: async () => ({ market: marketPayload.items, subnames: subnamesPayload.items }),
    readDomainAvatar: async () => ({ contentType: "image/png", bytes: tinyPng }),
    fetchEmoji: mockEmojiFetch,
    ctx,
    cache: mockCache,
  };
  const emojiOg = await handleOgImageRequest(
    new Request("https://poadomains.link/og/d/%F0%9F%92%AF.png"),
    new URL("https://poadomains.link/og/d/%F0%9F%92%AF.png"),
    ogDeps,
  );
  assert.equal(emojiOg.status, 200);
  assert.equal(emojiOg.headers.get("content-type"), "image/png");
  assert.equal(emojiFetchCalls, 1);
  await Promise.all(pending.splice(0));

  const siteOg = await handleOgImageRequest(
    new Request("https://poadomains.link/og/site.png"),
    new URL("https://poadomains.link/og/site.png"),
    ogDeps,
  );
  assert.equal(siteOg.status, 200);
  const ownerOg = await handleOgImageRequest(
    new Request(`https://poadomains.link/og/p/${owner}.png`),
    new URL(`https://poadomains.link/og/p/${owner}.png`),
    ogDeps,
  );
  assert.equal(ownerOg.status, 200);
  // JPEG avatar support through handleOgImageRequest
  const tinyJpeg = new Uint8Array(Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/wAALCAAIAAgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AMr4beBf9V+69O1f/9k=",
    "base64",
  ));
  const jpegOg = await handleOgImageRequest(
    new Request("https://poadomains.link/og/d/agent.png", { headers: { "x-poa-fresh": "1" } }),
    new URL("https://poadomains.link/og/d/agent.png"),
    { ...ogDeps, readDomainAvatar: async () => ({ contentType: "image/jpeg", bytes: tinyJpeg }) },
  );
  assert.equal(jpegOg.status, 200);
  assert.equal(jpegOg.headers.get("content-type"), "image/png");
  const cold304 = await handleOgImageRequest(
    new Request("https://poadomains.link/og/site.png", { headers: { "x-poa-fresh": "1", "if-none-match": siteOg.headers.get("etag") } }),
    new URL("https://poadomains.link/og/site.png"),
    ogDeps,
  );
  assert.equal(cold304.status, 304);
  const badMethod = await handleOgImageRequest(
    new Request("https://poadomains.link/og/site.png", { method: "POST" }),
    new URL("https://poadomains.link/og/site.png"),
    ogDeps,
  );
  assert.equal(badMethod.status, 405);
  const badPath = await handleOgImageRequest(
    new Request("https://poadomains.link/og/invalid/extra/path.png"),
    new URL("https://poadomains.link/og/invalid/extra/path.png"),
    ogDeps,
  );
  assert.equal(badPath.status, 404);
  // Warm already-cached spec is a fast no-op
  await warmOgImage(
    {
      kind: "site",
      title: "PoA domains",
      description: "",
      canonicalUrl: "https://poadomains.link/",
      imagePath: ogMatch[1],
      imageUrl: `https://poadomains.link${ogMatch[1]}`,
      imageAlt: "PoA domains",
      version: ogMatch[1].split("v=")[1],
      card: { accent: "cyan", statusText: "OK", heroRuns: [], badges: [], subtitle: "", footerLeft: "", footerRight: "" },
      emojiGraphemes: [],
      avatarDomain: null,
    },
    ogDeps,
  );
});

test("edge cache stale-if-error rescues 5xx and thrown origin errors, stabilizes volatile timing ETags, and page-preview avoids /v1/state on SSR/OG", async () => {
  const store = new Map();
  const mockCache = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    },
  };
  let nowMs = 1_700_000_000_000;
  const pendingBg = [];
  const ctx = { waitUntil: (p) => pendingBg.push(p) };

  // 1. Volatile timing fields on /v1/escrow/capabilities keep identical ETag across refreshes
  const ecUrl = new URL("https://poadomains.link/v1/escrow/capabilities");
  const ecRule = edgeCachePolicy(ecUrl, new Request(ecUrl));
  let tick = 1;
  const makeCaps = () =>
    Response.json({
      enabled: true,
      held: false,
      serverTime: nowMs + tick++,
      freshness: { checkedAt: nowMs + tick++, durationMs: 12 + tick, timing: { statusMs: 5 + tick, factsMs: 6 + tick, totalMs: 12 + tick } },
    });
  const ec1 = await fetchWithEdgeCache(new Request(ecUrl), ecUrl, ecRule, async () => makeCaps(), { cache: mockCache, ctx, now: () => nowMs });
  await Promise.all(pendingBg.splice(0));
  const ecTag = ec1.headers.get("etag");
  assert.equal(ec1.status, 200);

  // Move past freshMs + staleMs (33s) into staleIfErrorMs window (e.g., +60s)
  nowMs += 60_000;
  // 503 from origin is rescued with STALE-IF-ERROR 200 (and 304 when ETag matches)
  const rescued503 = await fetchWithEdgeCache(new Request(ecUrl), ecUrl, ecRule, async () => new Response("busy", { status: 503 }), { cache: mockCache, ctx, now: () => nowMs });
  assert.equal(rescued503.status, 200);
  assert.equal(rescued503.headers.get("x-edge-cache"), "STALE-IF-ERROR");
  assert.equal((await rescued503.json()).enabled, true);

  const rescued304 = await fetchWithEdgeCache(
    new Request(ecUrl, { headers: { "if-none-match": ecTag } }),
    ecUrl,
    ecRule,
    async () => { throw new Error("DO isolate reset"); },
    { cache: mockCache, ctx, now: () => nowMs },
  );
  assert.equal(rescued304.status, 304);
  assert.equal(rescued304.headers.get("x-edge-cache"), "STALE-IF-ERROR");

  // Fresh 200 refresh still returns 304 when volatile timings changed but payload is logically identical
  const fresh304 = await fetchWithEdgeCache(
    new Request(ecUrl, { headers: { "if-none-match": ecTag } }),
    ecUrl,
    ecRule,
    async () => makeCaps(),
    { cache: mockCache, ctx, now: () => nowMs },
  );
  await Promise.all(pendingBg.splice(0));
  assert.equal(fresh304.status, 304);
  assert.equal(fresh304.headers.get("etag"), ecTag);

  // Past freshMs + staleMs + staleIfErrorMs (333s+), throwing origin rethrows cleanly
  nowMs += 400_000;
  await assert.rejects(
    fetchWithEdgeCache(new Request(ecUrl), ecUrl, ecRule, async () => { throw new Error("hard outage"); }, { cache: mockCache, ctx, now: () => nowMs }),
    /hard outage/,
  );

  // 2. When /v1/page-preview is served by REGISTRY_API, /, /d/maxi, /d/secret, /p/<owner>, and /og/* make ZERO /v1/state or /v1/escrow/market calls
  const owner = "poa1GzJQJ2zsUkG698fdUHn3azHVU5fNxH4ZX6x8HrSLQKz8";
  const tinyPng = encodePngRgb(2, 2, new Uint8Array([255, 100, 50, 50, 200, 255, 80, 220, 120, 255, 220, 60]));
  const seenPaths = [];
  const previewEnv = makeEnv({
    ASSETS: {
      async fetch() {
        return new Response(
          '<!doctype html><html><head><title>PoA domains</title></head><body>ok</body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    },
    REGISTRY_API: {
      async fetch(req) {
        const u = new URL(req.url);
        seenPaths.push(u.pathname + u.search);
        if (u.pathname === "/v1/page-preview") {
          const kind = u.searchParams.get("kind");
          const name = u.searchParams.get("name") ?? "";
          if (kind === "site") return Response.json({ preview: true, kind: "site", activeCount: 4242, sequence: 99 });
          if (kind === "d" && name === "secret") {
            return Response.json({ preview: true, kind: "d", withheld: true, nameLookup: { status: 409, body: { code: "PUBLIC_RECORD_WITHHELD" } }, state: null, escrow: null });
          }
          if (kind === "d") {
            return Response.json({
              preview: true,
              kind: "d",
              withheld: false,
              state: {
                names: { maxi: { activeId: "d-maxi" } },
                deeds: { "d-maxi": { id: "d-maxi", name: "maxi", owner, retired: false, metadata: [{ cid: "bafymaxi", document: { description: "Fast preview bio", image: "ipfs://bafyavatar" } }] } },
                primaryNames: { [owner]: "maxi" },
              },
              nameLookup: null,
              escrow: { market: [], subnames: [{ parent: "maxi", status: "OPEN", price: "150.000000", seller: owner }] },
            });
          }
          if (kind === "p") {
            return Response.json({
              preview: true,
              kind: "p",
              withheld: false,
              owner,
              heldCount: 7,
              state: {
                names: { maxi: { activeId: "d-maxi" } },
                deeds: { "d-maxi": { id: "d-maxi", name: "maxi", owner, retired: false, metadata: [{ cid: "bafymaxi", document: { image: "ipfs://bafyavatar" } }] } },
                primaryNames: { [owner]: "maxi" },
              },
              nameLookup: null,
              escrow: { market: [{ seller: owner, status: "OPEN" }], subnames: [] },
            });
          }
        }
        if (u.pathname === "/v1/media/domain/maxi") return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });
        throw new Error(`unexpected origin call during preview SSR: ${u.pathname}`);
      },
    },
  }).env;

  store.clear();
  const homeHtml = await (await handleWebRequest(new Request("https://poadomains.link/"), previewEnv, ctx, mockCache)).text();
  assert.match(homeHtml, /4,242 active names/);
  const domainHtml = await (await handleWebRequest(new Request("https://poadomains.link/d/maxi"), previewEnv, ctx, mockCache)).text();
  assert.match(domainHtml, /Fast preview bio Subdomains open to mint at 150 POA\./);
  const withheldHtml = await (await handleWebRequest(new Request("https://poadomains.link/d/secret"), previewEnv, ctx, mockCache)).text();
  assert.match(withheldHtml, /<title>Unavailable · PoA domains<\/title>/);
  const ownerHtml = await (await handleWebRequest(new Request(`https://poadomains.link/p/${owner}`), previewEnv, ctx, mockCache)).text();
  assert.match(ownerHtml, /7 permanent domains, 1 active listing/);
  await Promise.all(pendingBg.splice(0));

  const siteOg = await handleWebRequest(new Request("https://poadomains.link/og/site.png"), previewEnv, ctx, mockCache);
  assert.equal(siteOg.status, 200);
  const domainOg = await handleWebRequest(new Request("https://poadomains.link/og/d/maxi.png"), previewEnv, ctx, mockCache);
  assert.equal(domainOg.status, 200);
  const ownerOg = await handleWebRequest(new Request(`https://poadomains.link/og/p/${owner}.png`), previewEnv, ctx, mockCache);
  assert.equal(ownerOg.status, 200);
  await Promise.all(pendingBg.splice(0));

  assert.equal(seenPaths.some((p) => p.startsWith("/v1/state")), false, "SSR and OG must never fetch /v1/state when /v1/page-preview is available");
  assert.equal(seenPaths.some((p) => p.startsWith("/v1/escrow/market")), false, "SSR and OG must never fetch /v1/escrow/market when /v1/page-preview is available");
  assert.equal(seenPaths.some((p) => p.startsWith("/v1/escrow/subnames")), false, "SSR and OG must never fetch /v1/escrow/subnames when /v1/page-preview is available");

  // New compact /v1/ui-state, /v1/sitemap-names, and /v1/names/:name/subdomains routes are edge-cached with fast ETags, and /sitemap.xml prefers /v1/sitemap-names without touching /v1/state
  const uiStateRule = edgeCachePolicy(new URL("https://poadomains.link/v1/ui-state"), new Request("https://poadomains.link/v1/ui-state"));
  assert.equal(uiStateRule?.id, "ui-state");
  const sitemapRule = edgeCachePolicy(new URL("https://poadomains.link/v1/sitemap-names"), new Request("https://poadomains.link/v1/sitemap-names"));
  assert.equal(sitemapRule?.id, "sitemap-names");
  const subRule = edgeCachePolicy(new URL("https://poadomains.link/v1/names/coupon/subdomains?page=1&limit=50"), new Request("https://poadomains.link/v1/names/coupon/subdomains?page=1&limit=50"));
  assert.equal(subRule?.id, "subdomains");
  const uiTag = await computeEdgeEtag(uiStateRule, new TextEncoder().encode(JSON.stringify({ state: { sequence: 6580 }, stateHash: "abcdef0123456789abcdef0123456789" })).buffer);
  assert.equal(uiTag, 'W/"u-6580-abcdef0123456789"');
  const smTag = await computeEdgeEtag(sitemapRule, new TextEncoder().encode(JSON.stringify({ names: ["coupon"], sequence: 6580, stateHash: "abcdef0123456789abcdef0123456789" })).buffer);
  assert.equal(smTag, 'W/"m-6580-abcdef0123456789"');

  const smPaths = [];
  const fastSitemapEnv = makeEnv({
    REGISTRY_API: {
      async fetch(req) {
        const u = new URL(req.url);
        smPaths.push(u.pathname);
        if (u.pathname === "/v1/sitemap-names") {
          return Response.json({ names: ["coupon", "maxi"], sequence: 6580, stateHash: "abcdef0123456789abcdef0123456789" });
        }
        throw new Error(`unexpected sitemap origin call: ${u.pathname}`);
      },
    },
  }).env;
  store.clear();
  const smRes = await handleWebRequest(new Request("https://poadomains.link/sitemap.xml"), fastSitemapEnv, ctx, mockCache);
  assert.equal(smRes.status, 200);
  const smXml = await smRes.text();
  assert.match(smXml, /\/d\/coupon/);
  assert.match(smXml, /\/d\/maxi/);
  assert.deepEqual(smPaths, ["/v1/sitemap-names"]);
});

test("nonexistent domains return 404 with no OG/X tags, IPFS avatars take zero-DO R2 fast path, and transient failures never poison edge cache", async () => {
  const owner = "poa1GzJQJ2zsUkG698fdUHn3azHVU5fNxH4ZX6x8HrSLQKz8";
  const sampleCid = "bafkrei" + "a".repeat(52);
  const tinyPng = encodePngRgb(2, 2, new Uint8Array([255, 40, 80, 40, 220, 255, 80, 255, 120, 255, 220, 60]));
  const store = new Map();
  const mockCache = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    },
  };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const calls = [];
  let mediaFailuresRemaining = 0;

  const { env } = makeEnv({
    ASSETS: {
      async fetch() {
        return new Response(
          '<!doctype html><html><head><title>PoA domains</title></head><body>ok</body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    },
    REGISTRY_API: {
      async fetch(req) {
        const u = new URL(req.url);
        calls.push(u.pathname + u.search);
        if (u.pathname === "/v1/page-preview") {
          const kind = u.searchParams.get("kind");
          const name = u.searchParams.get("name") ?? "";
          if (kind === "d" && name === "fuck.ai") {
            return Response.json({
              preview: true,
              kind: "d",
              withheld: false,
              parentExists: true,
              state: {
                names: { "fuck.ai": { activeId: "d-fuck" } },
                deeds: {
                  "d-fuck": {
                    id: "d-fuck",
                    name: "fuck.ai",
                    owner,
                    retired: false,
                    metadata: [{ cid: "bafymeta", document: { schema: "poa-domains.profile.v1", version: 1, description: "Two sides, one answer.", image: `ipfs://${sampleCid}` } }],
                  },
                },
              },
              nameLookup: null,
              escrow: { market: [], subnames: [] },
            });
          }
          if (kind === "d") {
            return Response.json({
              preview: true,
              kind: "d",
              withheld: false,
              parentExists: false,
              state: { names: {}, deeds: {} },
              nameLookup: null,
              escrow: { market: [], subnames: [] },
            });
          }
          if (kind === "p") {
            return Response.json({
              preview: true,
              kind: "p",
              withheld: false,
              owner: name,
              heldCount: 0,
              state: { names: {}, deeds: {} },
              nameLookup: null,
              escrow: { market: [], subnames: [] },
            });
          }
        }
        if (u.pathname === `/v1/media/${sampleCid}`) {
          if (mediaFailuresRemaining > 0) {
            mediaFailuresRemaining--;
            return Response.json({ code: "REGISTRY_UNAVAILABLE" }, { status: 503 });
          }
          return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (u.pathname.startsWith("/v1/media/domain/")) {
          throw new Error("should use zero-DO /v1/media/:cid fast path for ipfs://bafkrei...");
        }
        return Response.json({ code: "NOT_FOUND" }, { status: 404 });
      },
    },
  });

  // 1. Nonexistent typo subdomain /d/fuck.aii returns 404 + noindex + ZERO og:/twitter: tags (and HEAD returns 404)
  const missingRes = await handleWebRequest(new Request("https://poadomains.link/d/fuck.aii"), env, ctx, mockCache);
  assert.equal(missingRes.status, 404);
  const missingHtml = await missingRes.text();
  assert.match(missingHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.doesNotMatch(missingHtml, /property="og:|name="twitter:/);
  assert.equal((await handleWebRequest(new Request("https://poadomains.link/d/fuck.aii", { method: "HEAD" }), env, ctx, mockCache)).status, 404);
  assert.equal((await handleWebRequest(new Request("https://poadomains.link/d/a.b.c"), env, ctx, mockCache)).status, 404);
  assert.equal((await handleWebRequest(new Request("https://poadomains.link/p/not-a-real-owner"), env, ctx, mockCache)).status, 404);
  assert.equal((await handleWebRequest(new Request("https://poadomains.link/og/d/fuck.aii.png"), env, ctx, mockCache)).status, 404);
  await Promise.all(pending.splice(0));
  assert.equal([...store.keys()].some((k) => k.includes("/og/d/fuck.aii")), false, "never caches 404 OG PNGs");

  // 2. Real domain /d/fuck.ai uses zero-DO /v1/media/<cid> fast path and recovers automatically from a single transient 503
  mediaFailuresRemaining = 1;
  const okPage = await handleWebRequest(new Request("https://poadomains.link/d/fuck.ai"), env, ctx, mockCache);
  assert.equal(okPage.status, 200);
  const okHtml = await okPage.text();
  const imgMatch = /<meta property="og:image" content="https:\/\/poadomains\.link(\/og\/d\/fuck\.ai\.png\?v=[0-9a-f]{10})" \/>/.exec(okHtml);
  assert.ok(imgMatch, "real domain emits versioned og:image");
  await Promise.all(pending.splice(0));
  assert.equal(calls.some((p) => p === `/v1/media/${sampleCid}?w=512`), true, "IPFS avatar fetched via direct /v1/media/:cid?w=512 thumbnail fast path");
  assert.equal(calls.some((p) => p.startsWith("/v1/media/domain/")), false, "zero /v1/media/domain/ DO hops for IPFS CID");
  const hitOg = await handleWebRequest(new Request(`https://poadomains.link${imgMatch[1]}`), env, ctx, mockCache);
  assert.equal(hitOg.status, 200);
  assert.equal(hitOg.headers.get("x-edge-cache"), "HIT");

  // 3. Persistent transient 503 on avatar fetch returns 503 MEDIA_UNAVAILABLE (never caches avatar-less fallback!)
  store.clear();
  mediaFailuresRemaining = 5;
  const failOg = await handleWebRequest(new Request(`https://poadomains.link${imgMatch[1]}`), env, ctx, mockCache);
  assert.equal(failOg.status, 503);
  assert.equal(failOg.headers.get("retry-after"), "5");
  await Promise.all(pending.splice(0));
  assert.equal([...store.keys()].some((k) => k.includes("/og/d/fuck.ai")), false, "transient media 503 must not poison edge cache");

  // 4. Edge cache policy covers /v1/media/<cid> and /v1/media/domain/:name (full-res and ?w=512 only)
  assert.equal(edgeCachePolicy(new URL(`https://poadomains.link/v1/media/${sampleCid}`), new Request(`https://poadomains.link/v1/media/${sampleCid}`))?.id, "media");
  assert.equal(edgeCachePolicy(new URL(`https://poadomains.link/v1/media/${sampleCid}?w=512`), new Request(`https://poadomains.link/v1/media/${sampleCid}?w=512`))?.id, "media");
  assert.equal(edgeCachePolicy(new URL(`https://poadomains.link/v1/media/${sampleCid}?w=999`), new Request(`https://poadomains.link/v1/media/${sampleCid}?w=999`)), null);
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/media/domain/maxi"), new Request("https://poadomains.link/v1/media/domain/maxi"))?.id, "media-domain");
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/media/domain/maxi?w=512"), new Request("https://poadomains.link/v1/media/domain/maxi?w=512"))?.id, "media-domain");
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/media/domain/maxi?w=256"), new Request("https://poadomains.link/v1/media/domain/maxi?w=256")), null);
  assert.notEqual(
    canonicalEdgeCacheKey(new URL(`https://poadomains.link/v1/media/${sampleCid}`)).url,
    canonicalEdgeCacheKey(new URL(`https://poadomains.link/v1/media/${sampleCid}?w=512`)).url,
  );
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/media/upload"), new Request("https://poadomains.link/v1/media/upload", { method: "POST" })), null);

  // 5. Total registry read outage never synthesizes UNREGISTERED/AVAILABLE cards and returns 503 on /og/d/*
  const downDeps = {
    security: { "x-content-type-options": "nosniff" },
    fail: (status, body) => Response.json(body, { status }),
    publicOrigin: "https://poadomains.link",
    readState: async () => null,
    readName: async () => ({ status: 503, body: { code: "REGISTRY_UNAVAILABLE" } }),
    readPagePreview: async () => null,
    fetchEmoji: null,
    cache: mockCache,
  };
  const downOg = await handleOgImageRequest(
    new Request("https://poadomains.link/og/d/fuck.ai.png"),
    new URL("https://poadomains.link/og/d/fuck.ai.png"),
    downDeps,
  );
  assert.equal(downOg.status, 503);
  assert.equal(downOg.headers.get("retry-after"), "5");

  // 6. Extended /v1/page-preview SWR (60s fresh, 10m SWR, 1h stale-if-error, 2.5s stale-if-slow) + case-normalized domain cache sharing
  const previewUrl = new URL("https://poadomains.link/v1/page-preview?kind=d&name=fuck.ai");
  const previewRule = edgeCachePolicy(previewUrl, new Request(previewUrl));
  assert.equal(previewRule?.id, "page-preview");
  assert.equal(previewRule?.freshMs, 60_000);
  assert.equal(previewRule?.staleMs, 600_000);
  assert.equal(previewRule?.staleIfErrorMs, 3_600_000);
  assert.equal(previewRule?.staleIfSlowMs, 2_500);

  // Case-normalized /d/FUCK.AI hits the same /v1/page-preview?kind=d&name=fuck.ai cache entry as /d/fuck.ai (0 extra origin calls)
  store.clear();
  calls.length = 0;
  mediaFailuresRemaining = 0;
  const lowerRes = await handleWebRequest(new Request("https://poadomains.link/d/fuck.ai"), env, ctx, mockCache);
  assert.equal(lowerRes.status, 200);
  await Promise.all(pending.splice(0));
  const callsAfterLower = calls.filter((p) => p.startsWith("/v1/page-preview")).length;
  assert.equal(callsAfterLower, 1);
  const upperRes = await handleWebRequest(new Request("https://poadomains.link/d/FUCK.AI"), env, ctx, mockCache);
  assert.equal(upperRes.status, 200);
  await Promise.all(pending.splice(0));
  assert.equal(calls.filter((p) => p.startsWith("/v1/page-preview")).length, 1, "mixed-case /d/FUCK.AI reuses lowercase page-preview edge cache");

  // Stale-if-slow rescues immediately when a cached copy is past fresh+stale and origin hangs past staleIfSlowMs
  const slowStore = new Map();
  const slowCache = {
    async match(req) {
      const hit = slowStore.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      slowStore.set(req.url, res.clone());
    },
  };
  const slowBg = [];
  const slowCtx = { waitUntil: (p) => slowBg.push(p) };
  let clockMs = 1_800_000_000_000;
  const fastTestRule = { ...previewRule, staleIfSlowMs: 25 };
  const seedSlow = await fetchWithEdgeCache(
    new Request(previewUrl),
    previewUrl,
    fastTestRule,
    async () => Response.json({ preview: true, kind: "d", seq: 1 }),
    { cache: slowCache, ctx: slowCtx, now: () => clockMs },
  );
  await Promise.all(slowBg.splice(0));
  assert.equal(seedSlow.status, 200);

  // Within 10m SWR window (+5m): immediate STALE reply + background refresh
  clockMs += 300_000;
  let releaseSwr;
  const swrRes = await fetchWithEdgeCache(
    new Request(previewUrl),
    previewUrl,
    fastTestRule,
    () => new Promise((r) => { releaseSwr = () => r(Response.json({ preview: true, kind: "d", seq: 2 })); }),
    { cache: slowCache, ctx: slowCtx, now: () => clockMs },
  );
  assert.equal(swrRes.status, 200);
  assert.equal(swrRes.headers.get("x-edge-cache"), "STALE");
  assert.equal((await swrRes.json()).seq, 1);
  releaseSwr();
  await Promise.all(slowBg.splice(0));

  // Past fresh + stale (+15m) inside 1h staleIfErrorMs: hanging origin is rescued after staleIfSlowMs (25ms) with STALE-IF-ERROR, then refreshes in background
  clockMs += 900_000;
  let releaseSlow;
  const t0 = Date.now();
  const rescuedSlow = await fetchWithEdgeCache(
    new Request(previewUrl),
    previewUrl,
    fastTestRule,
    () => new Promise((r) => { releaseSlow = () => r(Response.json({ preview: true, kind: "d", seq: 3 })); }),
    { cache: slowCache, ctx: slowCtx, now: () => clockMs },
  );
  assert.equal(rescuedSlow.status, 200);
  assert.equal(rescuedSlow.headers.get("x-edge-cache"), "STALE-IF-ERROR");
  assert.equal((await rescuedSlow.json()).seq, 2);
  assert.ok(Date.now() - t0 < 500, "stale-if-slow rescues quickly instead of hanging");
  releaseSlow();
  await Promise.all(slowBg.splice(0));

  // Background refresh populated seq=3 into cache for the next visitor
  const afterRefresh = await fetchWithEdgeCache(
    new Request(previewUrl),
    previewUrl,
    fastTestRule,
    async () => { throw new Error("should be a cache HIT"); },
    { cache: slowCache, ctx: slowCtx, now: () => clockMs },
  );
  assert.equal(afterRefresh.status, 200);
  assert.equal(afterRefresh.headers.get("x-edge-cache"), "HIT");
  assert.equal((await afterRefresh.json()).seq, 3);

  // Fast origin beats staleIfSlowMs when past fresh+stale and updates cache cleanly
  clockMs += 900_000;
  const fastOriginRes = await fetchWithEdgeCache(
    new Request(previewUrl),
    previewUrl,
    fastTestRule,
    async () => Response.json({ preview: true, kind: "d", seq: 4 }),
    { cache: slowCache, ctx: slowCtx, now: () => clockMs },
  );
  await Promise.all(slowBg.splice(0));
  assert.equal(fastOriginRes.status, 200);
  assert.equal(fastOriginRes.headers.get("x-edge-cache"), "MISS");
  assert.equal((await fastOriginRes.json()).seq, 4);

  // Fast throwing origin under staleIfSlowMs clears timer and rescues with STALE-IF-ERROR
  clockMs += 900_000;
  const fastThrowRes = await fetchWithEdgeCache(
    new Request(previewUrl),
    previewUrl,
    fastTestRule,
    async () => { throw new Error("do reset"); },
    { cache: slowCache, ctx: slowCtx, now: () => clockMs },
  );
  assert.equal(fastThrowRes.status, 200);
  assert.equal(fastThrowRes.headers.get("x-edge-cache"), "STALE-IF-ERROR");
  assert.equal((await fastThrowRes.json()).seq, 4);

  // Profile /p/ lookups preserve Base58 case in /v1/page-preview query string
  calls.length = 0;
  await handleWebRequest(new Request("https://poadomains.link/p/poa1CaseSensitiveAddr123456789012345678901234"), env, ctx, mockCache);
  await Promise.all(pending.splice(0));
  assert.ok(
    calls.some((p) => p === "/v1/page-preview?kind=p&name=poa1CaseSensitiveAddr123456789012345678901234"),
    "profile /p/ preview preserves Base58 case",
  );

  // Tabbed view URLs serve tailored X/OG meta tags and 1200x630 PNGs on /og/view/<slug>.png
  const subTabHtml = await (await handleWebRequest(
    new Request("https://poadomains.link/?tab=listings&listings=subdomains"),
    env,
    ctx,
    mockCache,
  )).text();
  await Promise.all(pending.splice(0));
  assert.match(subTabHtml, /<title>Subdomains · Listings · PoA domains<\/title>/);
  assert.match(subTabHtml, /property="og:image" content="https:\/\/poadomains\.link\/og\/view\/listings-subdomains\.png\?v=[0-9a-f]{10}"/);
  assert.match(subTabHtml, /name="twitter:image" content="https:\/\/poadomains\.link\/og\/view\/listings-subdomains\.png\?v=[0-9a-f]{10}"/);

  const subTabOg = await handleWebRequest(
    new Request("https://poadomains.link/og/view/listings-subdomains.png"),
    env,
    ctx,
    mockCache,
  );
  assert.equal(subTabOg.status, 200);
  assert.equal(subTabOg.headers.get("content-type"), "image/png");
  assert.equal(subTabOg.headers.get("access-control-allow-origin"), "*");
  const badTabOg = await handleWebRequest(
    new Request("https://poadomains.link/og/view/nonexistent-tab.png"),
    env,
    ctx,
    mockCache,
  );
  assert.equal(badTabOg.status, 404);
});

test("emoji deep links emit pure-ASCII /og/dx/ cards, unify cache keys across encodings, set UTF-8 charset, and survive DO overload without amplification", async () => {
  const owner = "poa1AE4vpyNh7yu1hmzStd8qAeAwLkvCVqxTjakgRcgRh25d";
  const heartDeed = {
    id: "d-heart",
    name: "❤️",
    owner,
    retired: false,
    metadata: [{ cid: "bafyheart", document: { schema: "poa-domains.profile.v1", version: 1, description: "❤️ Pure love 💦" } }],
  };
  const heartPreview = {
    preview: true,
    kind: "d",
    withheld: false,
    parentExists: true,
    state: { names: { "❤️": { activeId: "d-heart" } }, deeds: { "d-heart": heartDeed } },
    nameLookup: null,
    escrow: { market: [], subnames: [] },
  };
  const store = new Map();
  const mockCache = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    },
  };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const calls = [];
  let previewOverloaded = false;

  const { env } = makeEnv({
    ASSETS: {
      async fetch() {
        // Deliberately omit charset like Cloudflare Workers Static Assets to verify explicit utf-8 injection
        return new Response(
          "<!doctype html><html><head><title>PoA domains</title></head><body>ok</body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      },
    },
    REGISTRY_API: {
      async fetch(req) {
        const u = new URL(req.url);
        calls.push(u.pathname + u.search);
        if (u.pathname === "/v1/page-preview") {
          if (previewOverloaded) return Response.json({ code: "DO_OVERLOADED" }, { status: 503 });
          return Response.json(heartPreview);
        }
        if (u.pathname === "/v1/state") {
          return Response.json({ state: heartPreview.state, stateHash: "a".repeat(64) });
        }
        return Response.json({ code: "NOT_FOUND" }, { status: 404 });
      },
    },
  });

  // 1. Human visit to /d/%E2%9D%A4%EF%B8%8F returns text/html; charset=utf-8, pure-ASCII /og/dx/ image, and pre-warms edge cache
  const r1 = await handleWebRequest(new Request("https://poadomains.link/d/%E2%9D%A4%EF%B8%8F"), env, ctx, mockCache);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("content-type"), "text/html; charset=utf-8");
  const html1 = await r1.text();
  const imgM = /property="og:image" content="https:\/\/poadomains\.link(\/og\/dx\/e29da4efb88f\.png\?v=[0-9a-f]{10})"/.exec(html1);
  assert.ok(imgM, `expected pure-ASCII /og/dx/ image in ${html1}`);
  assert.equal(pending.length > 0, true, "human visit queues warmOgImage");
  await Promise.all(pending.splice(0));

  // 2. Stripped FE0F (/d/%E2%9D%A4), lowercase (/d/%e2%9d%a4%ef%b8%8f), and double-encoded (/d/%25E2%259D%25A4%25EF%25B8%258F) all share ONE page-preview cache entry
  const previewCallsBefore = calls.filter((c) => c.startsWith("/v1/page-preview")).length;
  assert.equal(previewCallsBefore, 1);
  for (const variant of ["/d/%E2%9D%A4", "/d/%e2%9d%a4%ef%b8%8f", "/d/%25E2%259D%25A4%25EF%25B8%258F"]) {
    const rv = await handleWebRequest(new Request(`https://poadomains.link${variant}`, { headers: { "user-agent": "Twitterbot/1.0" } }), env, ctx, mockCache);
    assert.equal(rv.status, 200, variant);
    assert.equal(rv.headers.get("content-type"), "text/html; charset=utf-8");
    const hv = await rv.text();
    assert.ok(hv.includes(imgM[1]), `variant ${variant} should emit identical /og/dx/ URL`);
  }
  assert.equal(calls.filter((c) => c.startsWith("/v1/page-preview")).length, 1, "all encoding variants share 1 cached page-preview");

  // 3. Canonical OG PNG cache key unifies /og/dx/e29da4efb88f.png, /og/d/%E2%9D%A4%EF%B8%8F.png, lowercase, stripped FE0F, and double-encoded
  const vParam = imgM[1].split("?")[1];
  for (const imgPath of [
    `/og/dx/e29da4efb88f.png?${vParam}`,
    `/og/d/%E2%9D%A4%EF%B8%8F.png?${vParam}`,
    `/og/d/%e2%9d%a4%ef%b8%8f.png?${vParam}`,
    `/og/d/%E2%9D%A4.png?${vParam}`,
    `/og/d/%25E2%259D%25A4%25EF%25B8%258F.png?${vParam}`,
  ]) {
    const ir = await handleWebRequest(new Request(`https://poadomains.link${imgPath}`, { headers: { "user-agent": "Twitterbot/1.0" } }), env, ctx, mockCache);
    assert.equal(ir.status, 200, imgPath);
    assert.equal(ir.headers.get("x-edge-cache"), "HIT", `expected shared HIT for ${imgPath}`);
  }

  // 4. Twitterbot visit on cold OG PNG does NOT enqueue redundant parallel warmOgImage
  store.clear();
  pending.length = 0;
  const botRes = await handleWebRequest(
    new Request("https://poadomains.link/d/%E2%9D%A4%EF%B8%8F", { headers: { "user-agent": "Twitterbot/1.0" } }),
    env,
    ctx,
    mockCache,
  );
  assert.equal(botRes.status, 200);
  await Promise.all(pending.splice(0));
  assert.equal([...store.keys()].some((k) => k.includes("/og/dx/")), false, "Twitterbot HTML visit avoids duplicate parallel PNG decode");

  // 5. DO overload (503 on /v1/page-preview) NEVER amplifies into /v1/state, /v1/escrow/*, or /v1/names/*
  store.clear();
  calls.length = 0;
  previewOverloaded = true;
  const coldFailPage = await handleWebRequest(
    new Request("https://poadomains.link/d/%E2%9D%A4%EF%B8%8F", { headers: { "user-agent": "Twitterbot/1.0" } }),
    env,
    ctx,
    mockCache,
  );
  assert.equal(coldFailPage.status, 200);
  const coldFailHtml = await coldFailPage.text();
  assert.match(coldFailHtml, /<title>❤️ \(red heart\) · PoA domains<\/title>/);
  assert.match(coldFailHtml, /property="og:image" content="https:\/\/poadomains\.link\/og\/dx\/e29da4efb88f\.png"/);
  assert.equal(calls.some((c) => c.startsWith("/v1/state") || c.startsWith("/v1/escrow/") || c.startsWith("/v1/names/")), false, "must not amplify DO overload into fallback origin calls");
  const coldFailImg = await handleWebRequest(new Request("https://poadomains.link/og/dx/e29da4efb88f.png"), env, ctx, mockCache);
  assert.equal(coldFailImg.status, 503);
  assert.equal(coldFailImg.headers.get("retry-after"), "5");

  // 6. When /v1/state IS already warm in edge cache during a DO overload, serves full real domain bio with zero extra origin calls
  await handleWebRequest(new Request("https://poadomains.link/v1/state"), env, ctx, mockCache);
  await Promise.all(pending.splice(0));
  calls.length = 0;
  const warmRescue = await handleWebRequest(
    new Request("https://poadomains.link/d/%E2%9D%A4%EF%B8%8F", { headers: { "user-agent": "Twitterbot/1.0" } }),
    env,
    ctx,
    mockCache,
  );
  assert.equal(warmRescue.status, 200);
  const warmHtml = await warmRescue.text();
  assert.match(warmHtml, /Pure love 💦/);
  assert.equal(calls.some((c) => c.startsWith("/v1/state")), false, "rescued strictly from edge cache with zero /v1/state DO hop");

  // 7. robots.txt explicitly allows Twitterbot
  const robots = await (await handleWebRequest(new Request("https://poadomains.link/robots.txt"), env, ctx, mockCache)).text();
  assert.match(robots, /^User-agent: Twitterbot\nAllow: \/$/m);
});

test("edge cache caches /v1/stats with CORS, rejects query params, and keeps ETag stable across observedServerTime", async () => {
  const statsUrl = new URL("https://poadomains.link/v1/stats");
  const statsRule = edgeCachePolicy(statsUrl, new Request(statsUrl));
  assert.equal(statsRule?.id, "stats");
  assert.equal(edgeCachePolicy(new URL("https://poadomains.link/v1/stats?foo=1"), new Request("https://poadomains.link/v1/stats?foo=1")), null);

  const store = new Map();
  const mockCache = {
    async match(req) { const r = store.get(req.url); return r ? r.clone() : undefined; },
    async put(req, res) { store.set(req.url, res.clone()); },
  };
  let calls = 0;
  let clock = 1_798_000_000_000;
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const origin = async () => {
    calls++;
    return Response.json({ schema: "poa-domains.stats.v1", sequence: 42, observedServerTime: clock, totalActive: 100 });
  };

  const r1 = await fetchWithEdgeCache(new Request(statsUrl, { headers: { Origin: "https://maximusmaximus.github.io" } }), statsUrl, statsRule, origin, { cache: mockCache, ctx, now: () => clock });
  await Promise.all(pending.splice(0));
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("access-control-allow-origin"), "*");
  assert.equal(r1.headers.get("x-edge-cache"), "MISS");
  const etag1 = r1.headers.get("etag");

  clock += 60_000; // past freshMs + staleMs, only observedServerTime changed
  const r2 = await fetchWithEdgeCache(new Request(statsUrl, { headers: { "if-none-match": etag1 } }), statsUrl, statsRule, origin, { cache: mockCache, ctx, now: () => clock });
  await Promise.all(pending.splice(0));
  assert.equal(r2.status, 304);
  assert.equal(r2.headers.get("etag"), etag1);
  assert.equal(calls, 2);
});

test("prize pool share URLs inject tailored OG/X meta tags, resolve sponsor primary domains, and serve /og/pool/<slug>.png", async () => {
  const sponsor = "poa15kUYz7V59rd1zY12bp1Kvnx5HWjYhTeS6o74uu9KUXCC";
  const poolAddr = "poa1AmK96rvAK5c3NXrwToA3Kpf19MuPgu4cZJguN8gKMLJi";
  const calls = [];
  const store = new Map();
  const mockCache = {
    async match(req) { const r = store.get(req.url); return r ? r.clone() : undefined; },
    async put(req, res) { store.set(req.url, res.clone()); },
  };
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const env = {
    BACKEND_HOST: "poadomains-registry.example.workers.dev",
    PUBLIC_EXPLORER_URL: "https://poadomains.link",
    REGISTRY_API: {
      async fetch(req) {
        const u = new URL(req.url);
        calls.push(u.pathname + u.search);
        if (u.pathname === "/v1/page-preview" && u.searchParams.get("kind") === "site") {
          return Response.json({ preview: true, kind: "site", activeCount: 540, uniqueOwners: 120, sequence: 99 });
        }
        if (u.pathname === "/v1/page-preview" && u.searchParams.get("kind") === "p") {
          const who = u.searchParams.get("name");
          if (who === sponsor) {
            return Response.json({
              preview: true,
              kind: "p",
              owner: sponsor,
              state: { names: { ai: { activeId: "d1" } }, deeds: { d1: { id: "d1", name: "ai", owner: sponsor, retired: false } } },
            });
          }
          return Response.json({ preview: true, kind: "p", owner: who, state: { names: {}, deeds: {} } });
        }
        if (u.pathname === "/v1/prize-pools") {
          return Response.json({
            configured: true,
            depositsEnabled: true,
            depositAddress: poolAddr,
            minContribution: "10.000000",
            pools: {
              daily: {
                kind: "daily",
                periodId: "daily:2026-12-25",
                communityTotal: "0.000000",
                namedBonuses: "10000.000000",
                grandTotal: "10000.000000",
                contributorCount: 1,
                sponsors: [{ contributor: sponsor, amount: "10000.000000", board: "combined", category: "all", rank: "split", label: "POA HOMIES" }],
              },
              weekly: {
                kind: "weekly",
                periodId: "weekly:2026-12-21",
                communityTotal: "0.000000",
                namedBonuses: "0.000000",
                grandTotal: "0.000000",
                contributorCount: 0,
                sponsors: [],
              },
            },
          });
        }
        return Response.json({ ok: true });
      },
    },
    ASSETS: {
      async fetch() {
        return new Response("<!doctype html><html><head><title>PoA domains</title></head><body>ok</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
  };

  const htmlRes = await handleWebRequest(
    new Request("https://poadomains.link/?tab=leaderboard&pool=daily-combined-all-split"),
    env,
    ctx,
    mockCache,
  );
  await Promise.all(pending.splice(0));
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /<title>Daily Combined All Sales Prize Pool \(10,000 POA\) · PoA domains<\/title>/);
  assert.match(html, /property="og:image" content="https:\/\/poadomains\.link\/og\/pool\/daily-combined-all-split\.png\?v=[0-9a-f]{10}"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /AI \(10,000 POA\)/);

  const imgRes = await handleWebRequest(
    new Request("https://poadomains.link/og/pool/daily-combined-all-split.png"),
    env,
    ctx,
    mockCache,
  );
  await Promise.all(pending.splice(0));
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("content-type"), "image/png");
  const bytes = new Uint8Array(await imgRes.arrayBuffer());
  assert.equal(bytes[0], 0x89);
  assert.equal(bytes[1], 0x50);
  assert.ok(calls.includes("/v1/prize-pools"));

  const badRes = await handleWebRequest(
    new Request("https://poadomains.link/og/pool/invalid-pool.png"),
    env,
    ctx,
    mockCache,
  );
  assert.equal(badRes.status, 404);
});
