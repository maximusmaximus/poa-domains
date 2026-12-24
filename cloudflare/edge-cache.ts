/**
 * Stateless Cloudflare Edge Cache (SWR + ETag/304 + in-isolate coalescing) for `poadomains-web`.
 * Only caches strictly allowlisted public read-only endpoints; every write, nonce, quote, receipt,
 * escrow checkout/account/domain, network-status, and MCP request bypasses edge cache completely.
 */

export interface EdgeCacheRule {
  readonly id:
    | "capabilities"
    | "state"
    | "ui-state"
    | "stats"
    | "sitemap-names"
    | "subdomains"
    | "market"
    | "subnames"
    | "activity"
    | "escrow-capabilities"
    | "treasury"
    | "prize-pools"
    | "network-status"
    | "page-preview"
    | "accounts"
    | "media"
    | "media-domain";
  /** Served immediately without background refresh while age <= freshMs. */
  readonly freshMs: number;
  /** Served immediately with async ctx.waitUntil() refresh while freshMs < age <= freshMs + staleMs. */
  readonly staleMs: number;
  /** Additional grace window during which a cached 200 rescues a 5xx/throwing origin fetch. */
  readonly staleIfErrorMs?: number;
  /** When a stale-if-error copy exists and origin exceeds this latency, rescue immediately and refresh in background. */
  readonly staleIfSlowMs?: number;
  /** Client-facing Cache-Control header. */
  readonly clientCacheControl: string;
}

export interface EdgeCacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface EdgeCacheContext {
  waitUntil?(promise: Promise<unknown>): void;
}

export interface EdgeCacheOptions {
  cache?: EdgeCacheLike | null;
  ctx?: EdgeCacheContext;
  now?: () => number;
}

const CAPABILITIES_RULE: EdgeCacheRule = Object.freeze({
  id: "capabilities",
  freshMs: 300_000, // 5 min fresh (static per deploy)
  staleMs: 600_000, // 10 min SWR window
  staleIfErrorMs: 3_600_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "public, max-age=60, stale-while-revalidate=300",
});

const STATE_RULE: EdgeCacheRule = Object.freeze({
  id: "state",
  freshMs: 8_000, // 8s fresh
  staleMs: 25_000, // 25s SWR window
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 4_000,
  clientCacheControl: "no-cache",
});

const UI_STATE_RULE: EdgeCacheRule = Object.freeze({
  id: "ui-state",
  freshMs: 8_000,
  staleMs: 25_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 4_000,
  clientCacheControl: "no-cache",
});

const STATS_RULE: EdgeCacheRule = Object.freeze({
  id: "stats",
  freshMs: 12_000,
  staleMs: 30_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "public, max-age=10, stale-while-revalidate=30",
});

const SITEMAP_NAMES_RULE: EdgeCacheRule = Object.freeze({
  id: "sitemap-names",
  freshMs: 60_000,
  staleMs: 300_000,
  staleIfErrorMs: 3_600_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "public, max-age=60",
});

const SUBDOMAINS_RULE: EdgeCacheRule = Object.freeze({
  id: "subdomains",
  freshMs: 8_000,
  staleMs: 25_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const MARKET_RULE: EdgeCacheRule = Object.freeze({
  id: "market",
  freshMs: 8_000,
  staleMs: 25_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const SUBNAMES_RULE: EdgeCacheRule = Object.freeze({
  id: "subnames",
  freshMs: 8_000,
  staleMs: 25_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const ACTIVITY_RULE: EdgeCacheRule = Object.freeze({
  id: "activity",
  freshMs: 6_000,
  staleMs: 20_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const ESCROW_CAPABILITIES_RULE: EdgeCacheRule = Object.freeze({
  id: "escrow-capabilities",
  freshMs: 8_000,
  staleMs: 25_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const TREASURY_RULE: EdgeCacheRule = Object.freeze({
  id: "treasury",
  freshMs: 30_000,
  staleMs: 120_000,
  staleIfErrorMs: 600_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const NETWORK_STATUS_RULE: EdgeCacheRule = Object.freeze({
  id: "network-status",
  freshMs: 8_000,
  staleMs: 25_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "no-cache",
});

const PRIZE_POOLS_RULE: EdgeCacheRule = Object.freeze({
  id: "prize-pools",
  freshMs: 12_000,
  staleMs: 30_000,
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "public, max-age=10, stale-while-revalidate=30",
});

const PAGE_PREVIEW_RULE: EdgeCacheRule = Object.freeze({
  id: "page-preview",
  freshMs: 60_000, // 1 min fresh (zero DO hops for crawler bursts)
  staleMs: 600_000, // 10 min SWR window (instant <50ms edge reply + background refresh)
  staleIfErrorMs: 3_600_000, // 1 hr stale-if-error / stale-if-slow grace
  staleIfSlowMs: 2_500, // Rescue X/OG crawlers in <=2.5s when a DO tick stalls origin
  clientCacheControl: "no-cache",
});

const ACCOUNTS_RULE: EdgeCacheRule = Object.freeze({
  id: "accounts",
  freshMs: 15_000, // 15s fresh for third-party site badges and batch lookups
  staleMs: 45_000, // 45s SWR window
  staleIfErrorMs: 300_000,
  staleIfSlowMs: 2_500,
  clientCacheControl: "public, max-age=15, stale-while-revalidate=45",
});

const MEDIA_CID_RULE: EdgeCacheRule = Object.freeze({
  id: "media",
  freshMs: 86_400_000,
  staleMs: 604_800_000,
  staleIfErrorMs: 2_592_000_000,
  clientCacheControl: "public, max-age=31536000, immutable",
});

const MEDIA_DOMAIN_RULE: EdgeCacheRule = Object.freeze({
  id: "media-domain",
  freshMs: 60_000,
  staleMs: 300_000,
  staleIfErrorMs: 3_600_000,
  clientCacheControl: "public, max-age=300, stale-while-revalidate=3600",
});

const STORED_AT_HEADER = "x-poa-edge-at";
const EXPOSE_HEADERS = "ETag, X-Edge-Cache, X-Edge-Age";
// Kept in sync with MARKET_QUERY_KEYS in cloudflare/escrow-public.ts (tested in test/web-worker.test.mjs)
// without pulling escrow runtime code into the stateless poadomains-web edge bundle.
const MARKET_CACHE_KEYS = new Set([
  "name", "status", "kind", "phase",
  "sort", "order", "minPrice", "maxPrice",
  "closesBefore", "tier", "limit", "cursor", "since",
]);

/** Returns the edge caching rule for a request, or null if it MUST bypass edge cache. */
export function edgeCachePolicy(url: URL, request: Request): EdgeCacheRule | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (request.headers.has("authorization")) return null;
  switch (url.pathname) {
    case "/v1/capabilities":
      return CAPABILITIES_RULE;
    case "/v1/state":
      return url.search === "" ? STATE_RULE : null;
    case "/v1/ui-state":
      return url.search === "" ? UI_STATE_RULE : null;
    case "/v1/stats":
      return url.search === "" ? STATS_RULE : null;
    case "/v1/sitemap-names":
      return url.search === "" ? SITEMAP_NAMES_RULE : null;
    case "/v1/escrow/market": {
      if (url.search === "") return MARKET_RULE;
      for (const key of url.searchParams.keys()) {
        if (!MARKET_CACHE_KEYS.has(key)) return null;
      }
      return MARKET_RULE;
    }
    case "/v1/escrow/subnames":
      return url.search === "" ? SUBNAMES_RULE : null;
    case "/v1/escrow/capabilities":
      return url.search === "" ? ESCROW_CAPABILITIES_RULE : null;
    case "/v1/treasury":
      return url.search === "" ? TREASURY_RULE : null;
    case "/v1/prize-pools":
    case "/v1/prize-pools/summary":
    case "/v1/prize-pools/history":
    case "/v1/prize-pools/receipts": {
      if (url.search === "") return PRIZE_POOLS_RULE;
      if ((url.pathname === "/v1/prize-pools" || url.pathname === "/v1/prize-pools/summary") && url.searchParams.size === 1 && url.searchParams.has("category")) {
        return PRIZE_POOLS_RULE;
      }
      return null;
    }
    case "/v1/network-status":
      return url.search === "" ? NETWORK_STATUS_RULE : null;
    case "/v1/page-preview":
      return url.search !== "" ? PAGE_PREVIEW_RULE : null;
    case "/v1/activity":
      return ACTIVITY_RULE;
    case "/v1/accounts":
      return url.search !== "" ? ACCOUNTS_RULE : null;
    default:
      if (/^\/v1\/accounts\/[^/]+$/.test(url.pathname)) return ACCOUNTS_RULE;
      if (/^\/v1\/names\/[^/]+\/subdomains$/.test(url.pathname)) return SUBDOMAINS_RULE;
      if ((url.search === "" || url.search === "?w=512") && /^\/v1\/media\/bafkrei[a-z2-7]{52}$/.test(url.pathname)) return MEDIA_CID_RULE;
      if ((url.search === "" || url.search === "?w=512") && /^\/v1\/media\/(?:domain|account)\/[^/]+$/.test(url.pathname)) return MEDIA_DOMAIN_RULE;
      return null;
  }
}

export function shouldBypassEdgeCache(request: Request): boolean {
  const fresh = request.headers.get("x-poa-fresh");
  return fresh === "1" || fresh === "true";
}

/** Stable cache-key URL with sorted query parameters and cache schema tag. */
export function canonicalEdgeCacheKey(url: URL): Request {
  const params = [...url.searchParams.entries()].sort(
    ([ka, va], [kb, vb]) => ka.localeCompare(kb) || va.localeCompare(vb),
  );
  const qs = new URLSearchParams(params);
  qs.set("__ec", "v1");
  return new Request(`${url.origin}${url.pathname}?${qs.toString()}`, { method: "GET" });
}

function normalizeEtagToken(tag: string): string {
  const t = tag.trim();
  return t.startsWith("W/") || t.startsWith("w/") ? t.slice(2).trim() : t;
}

/** RFC 9110 §13.1.2 weak ETag comparison for If-None-Match. */
export function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = normalizeEtagToken(etag);
  if (!target) return false;
  for (const part of trimmed.split(",")) {
    if (normalizeEtagToken(part) === target) return true;
  }
  return false;
}

function toHex(buf: ArrayBuffer, maxBytes = 12): string {
  const bytes = new Uint8Array(buf);
  const len = Math.min(bytes.length, maxBytes);
  let out = "";
  for (let i = 0; i < len; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Computes a stable weak ETag without hashing multi-MB bodies on every /v1/state or /v1/ui-state request. */
export async function computeEdgeEtag(rule: EdgeCacheRule, body: ArrayBuffer): Promise<string> {
  if (rule.id === "state" || rule.id === "ui-state" || rule.id === "sitemap-names") {
    const head = new TextDecoder().decode(new Uint8Array(body, 0, Math.min(body.byteLength, 2048)));
    const tailOffset = Math.max(0, body.byteLength - 2048);
    const tail = new TextDecoder().decode(new Uint8Array(body, tailOffset));
    const seq = /"sequence":(\d+)/.exec(head)?.[1] ?? /"sequence":(\d+)/.exec(tail)?.[1];
    const hash = /"stateHash":"([0-9a-f]{16,64})"/i.exec(tail)?.[1] ?? /"stateHash":"([0-9a-f]{16,64})"/i.exec(head)?.[1];
    const prefix = rule.id === "ui-state" ? "u" : rule.id === "sitemap-names" ? "m" : "s";
    if (seq && hash) return `W/"${prefix}-${seq}-${hash.slice(0, 16)}"`;
  }
  let hashBytes: Uint8Array = new Uint8Array(body);
  if (
    rule.id === "stats" ||
    rule.id === "market" ||
    rule.id === "subnames" ||
    rule.id === "subdomains" ||
    rule.id === "activity" ||
    rule.id === "escrow-capabilities" ||
    rule.id === "treasury" ||
    rule.id === "network-status"
  ) {
    // Strip volatile server-clock/timing fields so unchanged payloads keep the exact same ETag across refreshes.
    const text = new TextDecoder()
      .decode(hashBytes)
      .replace(/"(?:serverTime|serverTimeMs|observedServerTime|checkedAt|durationMs|statusMs|factsMs|totalMs|latencyMs)":\d+/g, "");
    hashBytes = new TextEncoder().encode(text);
  }
  const digest = await crypto.subtle.digest("SHA-256", hashBytes as BufferSource);
  return `W/"${rule.id[0]}-${toHex(digest, 12)}"`;
}

function resolveDefaultCache(override?: EdgeCacheLike | null): EdgeCacheLike | null {
  if (override !== undefined) return override;
  const g = globalThis as unknown as { caches?: { default?: EdgeCacheLike } };
  return g.caches?.default ?? null;
}

function buildClientResponse(
  body: ArrayBuffer | null,
  status: number,
  sourceHeaders: Headers,
  rule: EdgeCacheRule,
  etag: string,
  cacheState: "HIT" | "STALE" | "STALE-IF-ERROR" | "MISS" | "BYPASS",
  ageSec: number,
  method: string,
  ifNoneMatch: string | null,
  bypass: boolean,
): Response {
  const headers = new Headers(sourceHeaders);
  headers.delete(STORED_AT_HEADER);
  headers.delete("set-cookie");
  headers.set("cache-control", rule.clientCacheControl);
  headers.set("etag", etag);
  headers.set("x-edge-cache", cacheState);
  headers.set("x-edge-age", String(Math.max(0, Math.floor(ageSec))));
  headers.set("access-control-expose-headers", EXPOSE_HEADERS);
  if (!headers.has("access-control-allow-origin")) {
    headers.set("access-control-allow-origin", "*");
  }
  if (!bypass && etagMatches(ifNoneMatch, etag)) {
    headers.delete("content-length");
    return new Response(null, { status: 304, headers });
  }
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

interface OriginPayload {
  status: number;
  headers: Headers;
  body: ArrayBuffer;
  etag: string | null;
}

/**
 * Executes a single request-scoped origin fetch and updates Cloudflare's POP Cache API.
 * Never shares I/O Promises across separate Worker requests in a module-global map: in Cloudflare
 * Workers, awaiting a Promise created by an already-ended/canceled request throws
 * `handle_cross_request_promise_resolution` and can permanently poison a global map entry.
 */
async function fetchOriginOnce(
  keyUrl: string,
  rule: EdgeCacheRule,
  fetchOrigin: () => Promise<Response>,
  cache: EdgeCacheLike | null,
  nowMs: number,
  ctx?: EdgeCacheContext,
): Promise<OriginPayload> {
  const res = await fetchOrigin();
  const body = await res.arrayBuffer();
  const headers = new Headers(res.headers);
  if (res.status !== 200) {
    return { status: res.status, headers, body, etag: null };
  }
  const etag = await computeEdgeEtag(rule, body);
  if (cache) {
    const storeHeaders = new Headers(headers);
    storeHeaders.delete("set-cookie");
    const maxAgeSec = Math.max(1, Math.ceil((rule.freshMs + rule.staleMs + (rule.staleIfErrorMs ?? 0)) / 1000));
    storeHeaders.set("cache-control", `public, max-age=${maxAgeSec}`);
    storeHeaders.set("etag", etag);
    storeHeaders.set(STORED_AT_HEADER, String(nowMs));
    const putPromise = cache
      .put(new Request(keyUrl, { method: "GET" }), new Response(body, { status: 200, headers: storeHeaders }))
      .catch(() => undefined);
    if (ctx?.waitUntil) ctx.waitUntil(putPromise);
    else await putPromise;
  }
  return { status: 200, headers, body, etag };
}

/**
 * Fetches an allowlisted public read route through Cloudflare's per-POP edge cache with
 * Stale-While-Revalidate, Stale-If-Error, and ETag/304 support. Falls back transparently when Cache API is unavailable.
 */
export async function fetchWithEdgeCache(
  request: Request,
  url: URL,
  rule: EdgeCacheRule,
  fetchOrigin: () => Promise<Response>,
  options: EdgeCacheOptions = {},
): Promise<Response> {
  const cache = resolveDefaultCache(options.cache);
  const now = options.now ?? Date.now;
  const nowMs = now();
  const bypass = shouldBypassEdgeCache(request);
  const ifNoneMatch = request.headers.get("if-none-match");
  const cacheKey = canonicalEdgeCacheKey(url);
  let staleFallback: { cached: Response; ageMs: number; etag: string } | null = null;

  if (cache && !bypass) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached && cached.status === 200) {
        const storedAt = Number(cached.headers.get(STORED_AT_HEADER) || 0);
        const ageMs = storedAt > 0 ? Math.max(0, nowMs - storedAt) : 0;
        const etag = cached.headers.get("etag") ?? "";
        if (ageMs <= rule.freshMs + rule.staleMs && etag) {
          const isStale = ageMs > rule.freshMs;
          if (isStale) {
            const bg = fetchOriginOnce(cacheKey.url, rule, fetchOrigin, cache, nowMs, options.ctx).catch(() => undefined);
            if (options.ctx?.waitUntil) options.ctx.waitUntil(bg);
            else void bg;
          }
          const body = request.method === "HEAD" || etagMatches(ifNoneMatch, etag) ? null : await cached.arrayBuffer();
          return buildClientResponse(
            body,
            200,
            cached.headers,
            rule,
            etag,
            isStale ? "STALE" : "HIT",
            ageMs / 1000,
            request.method,
            ifNoneMatch,
            false,
          );
        }
        if (etag && rule.staleIfErrorMs && ageMs <= rule.freshMs + rule.staleMs + rule.staleIfErrorMs) {
          staleFallback = { cached, ageMs, etag };
        }
      }
    } catch {
      /* Cache API read errors fail open to authoritative origin */
    }
  }

  if (request.method === "HEAD") {
    return await fetchOrigin();
  }

  const originPromise = fetchOriginOnce(cacheKey.url, rule, fetchOrigin, cache, nowMs, options.ctx);
  let origin: OriginPayload | null = null;
  let originError: unknown = null;
  if (staleFallback && rule.staleIfSlowMs && rule.staleIfSlowMs > 0) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const slowRace = new Promise<"SLOW">((resolve) => {
      timer = setTimeout(() => resolve("SLOW"), rule.staleIfSlowMs);
    });
    try {
      const winner = await Promise.race([
        originPromise.then((payload) => ({ kind: "ORIGIN" as const, payload })),
        slowRace,
      ]);
      if (timer !== null) clearTimeout(timer);
      if (winner === "SLOW") {
        const bg = originPromise.catch(() => undefined);
        if (options.ctx?.waitUntil) options.ctx.waitUntil(bg);
        else void bg;
      } else {
        origin = winner.payload;
      }
    } catch (err) {
      if (timer !== null) clearTimeout(timer);
      originError = err;
    }
  } else {
    try {
      origin = await originPromise;
    } catch (err) {
      originError = err;
    }
  }

  if (staleFallback && (!origin || origin.status >= 500)) {
    const body = etagMatches(ifNoneMatch, staleFallback.etag) ? null : await staleFallback.cached.arrayBuffer();
    return buildClientResponse(
      body,
      200,
      staleFallback.cached.headers,
      rule,
      staleFallback.etag,
      "STALE-IF-ERROR",
      staleFallback.ageMs / 1000,
      request.method,
      ifNoneMatch,
      false,
    );
  }
  if (originError !== null) {
    throw originError;
  }
  if (origin!.status !== 200 || !origin!.etag) {
    return new Response(request.method === "HEAD" ? null : origin!.body, {
      status: origin!.status,
      headers: origin!.headers,
    });
  }
  return buildClientResponse(
    origin!.body,
    200,
    origin!.headers,
    rule,
    origin!.etag,
    bypass ? "BYPASS" : "MISS",
    0,
    request.method,
    ifNoneMatch,
    bypass,
  );
}
