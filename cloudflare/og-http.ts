/** Cloudflare Worker HTTP handler & edge-cache pre-warmer for 1200x630 Open Graph / X Card PNGs. */
import { API_ORIGIN } from "../src/api-contract.js";
import { normalizeName } from "../src/names.js";
import { decodeImage, decodePng, renderOgCardPng, type OgRenderAssets, type RgbaImage } from "../src/og-png.js";
import {
  buildDomainOgPreview,
  buildOwnerOgPreview,
  buildPrizePoolOgPreview,
  buildSiteOgPreview,
  buildSiteTabOgPreview,
  collectPrizePoolLookupAddresses,
  decodeOgHexSegment,
  decodeUrlSegmentSafe,
  extractPrimaryNameFromPreview,
  notoEmojiPngUrl,
  ogEntityImagePath,
  parseOgViewSlug,
  parsePrizePoolSlug,
  type OgEscrowSnapshot,
  type OgPreviewSpec,
  type ParsedPrizePoolSlug,
} from "../src/og-preview.js";
import { etagMatches, type EdgeCacheContext, type EdgeCacheLike } from "./edge-cache.js";

const MAX_EMOJI_CACHE = 256;
const MAX_EMOJIS_PER_CARD = 8;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const EMOJI_FETCH_TIMEOUT_MS = 1500;
const AVATAR_RETRY_DELAY_MS = 120;
const VERSION_PARAM_RE = /^[0-9a-f]{8,16}$/;
const IPFS_MEDIA_CID_RE = /^ipfs:\/\/(bafkrei[a-z2-7]{52})$/i;
const DECODABLE_IMAGE_RE = /^image\/(?:png|jpe?g|gif|webp)\b/i;

const emojiMemoryCache = new Map<string, RgbaImage>();

export interface OgAssetLoadResult extends OgRenderAssets {
  avatarMissing: boolean;
  avatarTransientError: boolean;
}

interface RenderedOgOutcome {
  png: Uint8Array;
  avatarMissing: boolean;
  avatarTransientError: boolean;
}

export interface OgDeps {
  security: Record<string, string>;
  fail: (status: number, body: unknown) => Response;
  publicOrigin?: string;
  readState: () => Promise<any>;
  readName: (encodedSegment: string) => Promise<{ status: number; body: any } | null>;
  readEscrow?: () => Promise<OgEscrowSnapshot | null>;
  readPrizePools?: () => Promise<any | null>;
  readPagePreview?: (kind: "site" | "d" | "p", segment?: string) => Promise<any | null>;
  /** Zero-DO cache-only snapshot fallback used when /v1/page-preview transiently times out or fails with 5xx. */
  readCachedFallback?: () => Promise<{ state: any; escrow: OgEscrowSnapshot | null } | null>;
  /** Upper bound (ms) for /v1/page-preview before failing fast so social crawlers like Twitterbot never time out at ~6.8s. */
  previewTimeoutMs?: number;
  readMediaByCid?: (cid: string) => Promise<{ contentType: string; bytes: Uint8Array } | null>;
  readDomainAvatar?: (encodedName: string) => Promise<{ contentType: string; bytes: Uint8Array } | null>;
  fetchEmoji?: typeof fetch | null;
  ctx?: EdgeCacheContext;
  cache?: EdgeCacheLike | null;
}

function defaultEdgeCache(override?: EdgeCacheLike | null): EdgeCacheLike | null {
  if (override !== undefined) return override;
  try {
    const c = (globalThis as unknown as { caches?: { default?: EdgeCacheLike } }).caches?.default;
    return c ?? null;
  } catch {
    return null;
  }
}

function ogCacheKey(origin: string, pathname: string, versionParam: string | null): Request {
  const qs = versionParam && VERSION_PARAM_RE.test(versionParam) ? `?v=${versionParam}` : "";
  return new Request(`${origin.replace(/\/+$/, "")}${pathname}${qs}`, { method: "GET" });
}

function setEmojiMemo(key: string, img: RgbaImage): void {
  if (emojiMemoryCache.size >= MAX_EMOJI_CACHE) {
    const oldest = emojiMemoryCache.keys().next().value;
    if (oldest !== undefined) emojiMemoryCache.delete(oldest);
  }
  emojiMemoryCache.set(key, img);
}

async function loadSingleEmoji(
  grapheme: string,
  fetchImpl: typeof fetch,
  cache: EdgeCacheLike | null,
  origin: string,
): Promise<RgbaImage | null> {
  const cachedMem = emojiMemoryCache.get(grapheme);
  if (cachedMem) return cachedMem;

  const url = notoEmojiPngUrl(grapheme);
  if (!url) return null;

  const cacheKey = new Request(`${origin.replace(/\/+$/, "")}/__og_emoji_v1/${encodeURIComponent(url)}`, {
    method: "GET",
  });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit && hit.status === 200) {
        const dec = decodePng(new Uint8Array(await hit.arrayBuffer()));
        if (dec) {
          setEmojiMemo(grapheme, dec);
          return dec;
        }
      }
    } catch {}
  }

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(EMOJI_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.byteLength === 0 || raw.byteLength > 256 * 1024) return null;
    const dec = decodePng(raw);
    if (!dec) return null;
    setEmojiMemo(grapheme, dec);
    if (cache) {
      try {
        await cache.put(
          cacheKey,
          new Response(raw, {
            status: 200,
            headers: {
              "content-type": "image/png",
              "cache-control": "public, max-age=2592000, immutable",
            },
          }),
        );
      } catch {}
    }
    return dec;
  } catch {
    return null;
  }
}

async function fetchAvatarWithRetry(
  loader: () => Promise<{ contentType: string; bytes: Uint8Array } | null>,
): Promise<{ media: { contentType: string; bytes: Uint8Array } | null; transientError: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return { media: await loader(), transientError: false };
    } catch {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, AVATAR_RETRY_DELAY_MS));
      }
    }
  }
  return { media: null, transientError: true };
}

export async function loadOgAssets(
  spec: OgPreviewSpec,
  deps: Pick<OgDeps, "readMediaByCid" | "readDomainAvatar" | "fetchEmoji" | "cache" | "publicOrigin">,
): Promise<OgAssetLoadResult> {
  const emojis = new Map<string, RgbaImage>();
  const origin = deps.publicOrigin || API_ORIGIN;
  const cache = defaultEdgeCache(deps.cache);
  const fetchImpl = deps.fetchEmoji === undefined ? fetch : deps.fetchEmoji;

  const uniqueEmojis = spec.emojiGraphemes.slice(0, MAX_EMOJIS_PER_CARD);
  const tasks: Promise<void>[] = [];

  if (fetchImpl && uniqueEmojis.length > 0) {
    for (const g of uniqueEmojis) {
      tasks.push(
        loadSingleEmoji(g, fetchImpl, cache, origin).then((img) => {
          if (img) emojis.set(g, img);
        }),
      );
    }
  }

  let avatar: RgbaImage | null = null;
  let avatarTransientError = false;
  const expectsAvatar = Boolean(spec.avatarDomain && (deps.readMediaByCid || deps.readDomainAvatar));
  if (expectsAvatar) {
    const cidMatch = spec.avatarImageUri ? IPFS_MEDIA_CID_RE.exec(spec.avatarImageUri.trim()) : null;
    const cid = cidMatch ? cidMatch[1]!.toLowerCase() : null;
    tasks.push(
      (async () => {
        let res: { contentType: string; bytes: Uint8Array } | null = null;
        if (cid && deps.readMediaByCid) {
          const cidAttempt = await fetchAvatarWithRetry(() => deps.readMediaByCid!(cid));
          if (cidAttempt.transientError) {
            avatarTransientError = true;
            return;
          }
          res = cidAttempt.media;
        }
        if (!res && spec.avatarDomain && deps.readDomainAvatar) {
          const domainAttempt = await fetchAvatarWithRetry(() =>
            deps.readDomainAvatar!(encodeURIComponent(spec.avatarDomain!)),
          );
          if (domainAttempt.transientError) {
            avatarTransientError = true;
            return;
          }
          res = domainAttempt.media;
        }
        if (!res || res.bytes.byteLength === 0 || res.bytes.byteLength > MAX_AVATAR_BYTES) return;
        if (!DECODABLE_IMAGE_RE.test(res.contentType)) return;
        avatar = decodeImage(res.bytes, res.contentType);
      })(),
    );
  }

  if (tasks.length) await Promise.all(tasks);
  return {
    emojis,
    avatar,
    avatarMissing: expectsAvatar && !avatar && !avatarTransientError,
    avatarTransientError,
  };
}

function unwrapState(statePayload: any): any {
  if (!statePayload || typeof statePayload !== "object") return null;
  return statePayload.state && typeof statePayload.state === "object" ? statePayload.state : statePayload;
}

function hasPublicActiveDeed(statePayload: any, rawName: string): boolean {
  const state = unwrapState(statePayload);
  if (!state?.names || !state?.deeds) return false;
  let canonical = rawName;
  try {
    canonical = normalizeName(rawName, "emoji17-full").canonical;
  } catch {}
  const entry = state.names[canonical] ?? state.names[rawName];
  const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
  return Boolean(deed && !deed.retired);
}

const PREVIEW_TIMED_OUT = Symbol("previewTimedOut");

async function fetchPagePreviewBounded(
  readPagePreview: (kind: "site" | "d" | "p", segment?: string) => Promise<any | null>,
  kind: "site" | "d" | "p",
  segment: string | undefined,
  timeoutMs?: number,
): Promise<{ data: any | null; failed: boolean }> {
  const bound = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const task = Promise.resolve().then(() => readPagePreview(kind, segment));
    const settled = bound
      ? await Promise.race([
          task.then(
            (val) => ({ ok: true as const, val }),
            () => ({ ok: false as const }),
          ),
          new Promise<typeof PREVIEW_TIMED_OUT>((resolve) => {
            timer = setTimeout(() => resolve(PREVIEW_TIMED_OUT), bound);
          }),
        ])
      : { ok: true as const, val: await task };
    if (settled === PREVIEW_TIMED_OUT || !settled.ok) {
      return { data: null, failed: true };
    }
    const data = settled.val;
    if (data && typeof data === "object" && (data as { __previewError?: boolean }).__previewError === true) {
      return { data: null, failed: true };
    }
    return { data, failed: false };
  } catch {
    return { data: null, failed: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Resolves domain OG preview from compact /v1/page-preview when available, avoiding DO overload amplification on 5xx/timeout. */
export async function resolveDomainOgSpec(
  segment: string,
  deps: Pick<
    OgDeps,
    "readState" | "readName" | "readEscrow" | "readPagePreview" | "readCachedFallback" | "previewTimeoutMs" | "publicOrigin"
  >,
): Promise<OgPreviewSpec> {
  const origin = deps.publicOrigin || API_ORIGIN;
  if (deps.readPagePreview) {
    const { data: preview, failed } = await fetchPagePreviewBounded(
      deps.readPagePreview,
      "d",
      segment,
      deps.previewTimeoutMs,
    );
    if (preview && preview.preview === true) {
      return buildDomainOgPreview(
        segment,
        preview,
        preview.nameLookup ?? null,
        preview.escrow ?? null,
        origin,
      );
    }
    if (failed) {
      // Never amplify an overloaded/timed-out DO preview into 4 fresh uncached DO calls (/v1/state + escrow + /v1/names).
      const cached = deps.readCachedFallback ? await deps.readCachedFallback().catch(() => null) : null;
      if (cached?.state) {
        return buildDomainOgPreview(segment, cached.state, null, cached.escrow ?? null, origin);
      }
      return buildDomainOgPreview(segment, null, null, null, origin, { lookupFailed: true });
    }
  }
  const [statePayload, escrow] = await Promise.all([
    deps.readState().catch(() => null),
    deps.readEscrow ? deps.readEscrow().catch(() => null) : Promise.resolve(null),
  ]);
  let nameLookup: { status?: number; body?: any } | null = null;
  if (!hasPublicActiveDeed(statePayload, segment)) {
    try {
      nameLookup = await deps.readName(encodeURIComponent(segment));
    } catch {}
  }
  const stateOk = Boolean(statePayload && typeof statePayload === "object");
  const nameOk = Boolean(nameLookup && typeof nameLookup.status === "number" && nameLookup.status < 500);
  const lookupFailed = !stateOk && !nameOk;
  return buildDomainOgPreview(
    segment,
    statePayload,
    nameLookup,
    escrow,
    origin,
    lookupFailed ? { lookupFailed: true } : undefined,
  );
}

export async function resolveOwnerOgSpec(
  segment: string,
  deps: Pick<
    OgDeps,
    "readState" | "readName" | "readEscrow" | "readPagePreview" | "readCachedFallback" | "previewTimeoutMs" | "publicOrigin"
  >,
): Promise<OgPreviewSpec> {
  const origin = deps.publicOrigin || API_ORIGIN;
  if (deps.readPagePreview) {
    const { data: preview, failed } = await fetchPagePreviewBounded(
      deps.readPagePreview,
      "p",
      segment,
      deps.previewTimeoutMs,
    );
    if (preview && preview.preview === true) {
      return buildOwnerOgPreview(
        segment,
        preview,
        preview.nameLookup ?? null,
        preview.escrow ?? null,
        origin,
      );
    }
    if (failed) {
      const cached = deps.readCachedFallback ? await deps.readCachedFallback().catch(() => null) : null;
      if (cached?.state) {
        return buildOwnerOgPreview(segment, cached.state, null, cached.escrow ?? null, origin);
      }
      return buildOwnerOgPreview(segment, null, null, null, origin, { lookupFailed: true });
    }
  }
  const [statePayload, escrow] = await Promise.all([
    deps.readState().catch(() => null),
    deps.readEscrow ? deps.readEscrow().catch(() => null) : Promise.resolve(null),
  ]);
  let nameLookup: { status?: number; body?: any } | null = null;
  try {
    nameLookup = await deps.readName(encodeURIComponent(segment));
  } catch {}
  const stateOk = Boolean(statePayload && typeof statePayload === "object");
  const nameOk = Boolean(nameLookup && typeof nameLookup.status === "number" && nameLookup.status < 500);
  const lookupFailed = !stateOk && !nameOk;
  return buildOwnerOgPreview(
    segment,
    statePayload,
    nameLookup,
    escrow,
    deps.publicOrigin || API_ORIGIN,
    lookupFailed ? { lookupFailed: true } : undefined,
  );
}

function buildPngResponse(
  png: Uint8Array,
  spec: OgPreviewSpec,
  security: Record<string, string>,
  hasVersion: boolean,
  method: string,
  shortCache = false,
): Response {
  const cacheControl = shortCache
    ? "public, max-age=60, s-maxage=60"
    : hasVersion
      ? "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800"
      : "public, max-age=120, s-maxage=300, stale-while-revalidate=3600";
  const headers = new Headers(security);
  headers.set("content-type", "image/png");
  headers.set("content-length", String(png.byteLength));
  headers.set("cache-control", cacheControl);
  headers.set("etag", `W/"og-${spec.version}"`);
  headers.set("access-control-allow-origin", "*");
  headers.set("x-og-version", spec.version);
  return new Response(method === "HEAD" ? null : new Uint8Array(png), { status: 200, headers });
}

async function renderOrJoinOg(
  _coalesceKey: string,
  spec: OgPreviewSpec,
  deps: Pick<OgDeps, "readMediaByCid" | "readDomainAvatar" | "fetchEmoji" | "cache" | "publicOrigin">,
): Promise<RenderedOgOutcome> {
  // Always keep OG asset I/O request-scoped (never share I/O Promises across Worker requests).
  const assets = await loadOgAssets(spec, deps);
  const png = assets.avatarTransientError ? new Uint8Array(0) : renderOgCardPng(spec.card, assets);
  return {
    png,
    avatarMissing: assets.avatarMissing,
    avatarTransientError: assets.avatarTransientError,
  };
}

/** Pre-warms the exact versioned OG PNG in Cloudflare Edge Cache on page visit (intended for ctx.waitUntil). */
export async function warmOgImage(
  spec: OgPreviewSpec,
  deps: Pick<OgDeps, "security" | "readMediaByCid" | "readDomainAvatar" | "fetchEmoji" | "cache" | "publicOrigin">,
): Promise<void> {
  if (spec.notFound || spec.lookupFailed) return;
  const cache = defaultEdgeCache(deps.cache);
  if (!cache) return;
  const origin = deps.publicOrigin || API_ORIGIN;
  const pathOnly = spec.imagePath.split("?")[0]!;
  const cacheKey = ogCacheKey(origin, pathOnly, spec.version);
  try {
    const existing = await cache.match(cacheKey);
    if (existing && existing.status === 200) return;
    const outcome = await renderOrJoinOg(cacheKey.url, spec, deps);
    if (outcome.avatarTransientError || outcome.avatarMissing || outcome.png.byteLength === 0) return;
    const res = buildPngResponse(outcome.png, spec, deps.security, true, "GET");
    await cache.put(cacheKey, res);
  } catch {}
}

/** Best-effort lookup of primary domain labels for top sponsors + deposit wallet (bounded, never fails closed). */
export async function resolvePrizePoolSponsorNames(
  parsed: ParsedPrizePoolSlug,
  statePayload: any,
  prizePoolsPayload: any,
  readPagePreview?: (kind: "site" | "d" | "p", segment?: string) => Promise<any | null>,
  timeoutMs = 1500,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!readPagePreview || !prizePoolsPayload) return out;
  const addrs = collectPrizePoolLookupAddresses(parsed, prizePoolsPayload).filter(
    (addr) => !extractPrimaryNameFromPreview(addr, statePayload),
  );
  if (!addrs.length) return out;
  const bound = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : 0;
  await Promise.all(
    addrs.map(async (addr) => {
      try {
        const p = Promise.resolve().then(() => readPagePreview("p", addr));
        let data: any = null;
        if (bound > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            data = await Promise.race([
              p,
              new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), bound); }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        } else {
          data = await p;
        }
        const primary = extractPrimaryNameFromPreview(addr, data);
        if (primary) out.set(addr, primary);
      } catch {}
    }),
  );
  return out;
}

export async function handleOgImageRequest(
  request: Request,
  u: URL,
  deps: OgDeps,
): Promise<Response | null> {
  if (!u.pathname.startsWith("/og/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return deps.fail(405, { code: "METHOD_NOT_ALLOWED" });
  }

  const siteMatch = /^\/og\/site(?:\.png)?$/.exec(u.pathname);
  const viewMatch = /^\/og\/view\/([a-z0-9-]+?)(?:\.png)?$/.exec(u.pathname);
  const poolMatch = /^\/og\/pool\/([a-z0-9-]+?)(?:\.png)?$/.exec(u.pathname);
  const hexMatch = /^\/og\/(d|p)x\/([0-9a-f]+?)(?:\.png)?$/i.exec(u.pathname);
  const entityMatch = /^\/og\/(d|p)\/([^/]+?)(?:\.png)?$/.exec(u.pathname);
  const tabSlug = viewMatch ? parseOgViewSlug(viewMatch[1]!) : null;
  const poolSlug = poolMatch ? parsePrizePoolSlug(poolMatch[1]!) : null;
  if (!siteMatch && !tabSlug && !poolSlug && !hexMatch && !entityMatch) {
    return deps.fail(404, { code: "NOT_FOUND" });
  }

  let entityKind: "d" | "p" | null = null;
  let entitySegment = "";
  let canonicalCachePath = u.pathname;
  if (hexMatch) {
    entityKind = hexMatch[1] as "d" | "p";
    const decoded = decodeOgHexSegment(hexMatch[2]!);
    if (!decoded) return deps.fail(404, { code: "NOT_FOUND" });
    entitySegment = decoded;
  } else if (entityMatch) {
    entityKind = entityMatch[1] as "d" | "p";
    entitySegment = decodeUrlSegmentSafe(entityMatch[2]!);
  }
  if (entityKind === "d") {
    let norm = entitySegment.trim();
    try {
      if (norm) norm = normalizeName(norm, "emoji17-full").canonical;
    } catch {
      norm = norm.toLowerCase();
    }
    canonicalCachePath = ogEntityImagePath("d", norm);
  } else if (entityKind === "p") {
    canonicalCachePath = ogEntityImagePath("p", entitySegment.trim());
  } else if (siteMatch) {
    canonicalCachePath = "/og/site.png";
  } else if (poolSlug) {
    canonicalCachePath = `/og/pool/${poolSlug.slug}.png`;
  } else if (tabSlug) {
    canonicalCachePath = `/og/view/${tabSlug}.png`;
  }

  const origin = deps.publicOrigin || API_ORIGIN;
  const cache = defaultEdgeCache(deps.cache);
  const rawV = u.searchParams.get("v");
  const versionParam = rawV && VERSION_PARAM_RE.test(rawV) ? rawV : null;
  const cacheKey = ogCacheKey(origin, canonicalCachePath, versionParam);
  const bypass = request.headers.get("x-poa-fresh") === "1";

  if (cache && !bypass) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit && hit.status === 200) {
        const hitEtag = hit.headers.get("etag");
        if (etagMatches(request.headers.get("if-none-match"), hitEtag)) {
          const h304 = new Headers(deps.security);
          if (hitEtag) h304.set("etag", hitEtag);
          const cc = hit.headers.get("cache-control");
          if (cc) h304.set("cache-control", cc);
          h304.set("access-control-allow-origin", "*");
          h304.set("x-edge-cache", "HIT");
          return new Response(null, { status: 304, headers: h304 });
        }
        const headers = new Headers(hit.headers);
        headers.set("x-edge-cache", "HIT");
        return new Response(request.method === "HEAD" ? null : hit.body, { status: 200, headers });
      }
    } catch {}
  }

  let spec: OgPreviewSpec;
  if (siteMatch) {
    const preview = deps.readPagePreview ? await deps.readPagePreview("site").catch(() => null) : null;
    const statePayload = preview && preview.preview === true ? preview : await deps.readState().catch(() => null);
    spec = buildSiteOgPreview("home", statePayload, origin);
  } else if (poolSlug) {
    const [preview, prizePools] = await Promise.all([
      deps.readPagePreview ? deps.readPagePreview("site").catch(() => null) : Promise.resolve(null),
      deps.readPrizePools ? deps.readPrizePools().catch(() => null) : Promise.resolve(null),
    ]);
    const statePayload = preview && preview.preview === true ? preview : await deps.readState().catch(() => null);
    const sponsorNames = await resolvePrizePoolSponsorNames(
      poolSlug,
      statePayload,
      prizePools,
      deps.readPagePreview,
      deps.previewTimeoutMs,
    );
    spec = buildPrizePoolOgPreview(poolSlug, statePayload, prizePools, origin, sponsorNames);
  } else if (tabSlug) {
    const [preview, escrow] = await Promise.all([
      deps.readPagePreview ? deps.readPagePreview("site").catch(() => null) : Promise.resolve(null),
      deps.readEscrow ? deps.readEscrow().catch(() => null) : Promise.resolve(null),
    ]);
    const statePayload = preview && preview.preview === true ? preview : await deps.readState().catch(() => null);
    spec = buildSiteTabOgPreview(tabSlug, statePayload, escrow, origin);
  } else {
    spec =
      entityKind === "d"
        ? await resolveDomainOgSpec(entitySegment, deps)
        : await resolveOwnerOgSpec(entitySegment, deps);
  }

  if (spec.notFound) {
    return deps.fail(404, { code: "NOT_FOUND" });
  }
  if (spec.lookupFailed) {
    const r = deps.fail(503, { code: "REGISTRY_UNAVAILABLE" });
    const h = new Headers(r.headers);
    h.set("retry-after", "5");
    return new Response(request.method === "HEAD" ? null : r.body, { status: 503, headers: h });
  }

  const etag = `W/"og-${spec.version}"`;
  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    const h304 = new Headers(deps.security);
    h304.set("etag", etag);
    h304.set("cache-control", versionParam ? "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800" : "public, max-age=120, s-maxage=300, stale-while-revalidate=3600");
    h304.set("access-control-allow-origin", "*");
    return new Response(null, { status: 304, headers: h304 });
  }

  const outcome = await renderOrJoinOg(cacheKey.url, spec, deps);
  if (outcome.avatarTransientError) {
    const r = deps.fail(503, { code: "MEDIA_UNAVAILABLE" });
    const h = new Headers(r.headers);
    h.set("retry-after", "5");
    return new Response(request.method === "HEAD" ? null : r.body, { status: 503, headers: h });
  }

  const res = buildPngResponse(outcome.png, spec, deps.security, Boolean(versionParam), request.method, outcome.avatarMissing);

  // Never poison long-term edge cache when an expected avatar failed to load or decode.
  if (cache && request.method === "GET" && !outcome.avatarMissing) {
    const toStore = buildPngResponse(outcome.png, spec, deps.security, Boolean(versionParam), "GET");
    const putPromise = cache.put(cacheKey, toStore).catch(() => {});
    if (deps.ctx?.waitUntil) deps.ctx.waitUntil(putPromise);
    else await putPromise;
  }

  res.headers.set("x-edge-cache", bypass ? "BYPASS" : "MISS");
  return res;
}
