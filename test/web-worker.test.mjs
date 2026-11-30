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
    "/v1/escrow/subnames",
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
    "/v1/escrow/capabilities",
    "/v1/escrow/account",
    "/v1/escrow/domain",
    "/v1/quote?name=alpha",
    "/v1/nonce?signer=poa1abc",
    "/v1/network-status",
    "/v1/treasury",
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
  assert.equal(marketOriginCalls, 2);

  // Coalescing: 3 simultaneous cold requests trigger only 1 origin fetch
  store.clear();
  let capCalls = 0;
  const capRule = edgeCachePolicy(new URL("https://poadomains.link/v1/capabilities"), new Request("https://poadomains.link/v1/capabilities"));
  const slowCap = () => new Promise((resolve) => setTimeout(() => { capCalls++; resolve(Response.json({ revision: "v1" })); }, 15));
  const [c1, c2, c3] = await Promise.all([1, 2, 3].map(() =>
    fetchWithEdgeCache(new Request("https://poadomains.link/v1/capabilities"), new URL("https://poadomains.link/v1/capabilities"), capRule, slowCap, { cache: mockCache, ctx, now: () => nowMs }),
  ));
  await Promise.all(pendingBg.splice(0));
  assert.equal(capCalls, 1);
  assert.equal(c1.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal((await c2.json()).revision, "v1");
  assert.equal((await c3.json()).revision, "v1");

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
