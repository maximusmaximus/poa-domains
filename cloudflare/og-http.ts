/** Cloudflare Worker HTTP handler & edge-cache pre-warmer for 1200x630 Open Graph / X Card PNGs. */
import { API_ORIGIN } from "../src/api-contract.js";
import { normalizeName } from "../src/names.js";
import { decodeImage, decodePng, renderOgCardPng, type OgRenderAssets, type RgbaImage } from "../src/og-png.js";
import {
  buildDomainOgPreview,
  buildOwnerOgPreview,
  buildSiteOgPreview,
  notoEmojiPngUrl,
  type OgEscrowSnapshot,
  type OgPreviewSpec,
} from "../src/og-preview.js";
import { etagMatches, type EdgeCacheContext, type EdgeCacheLike } from "./edge-cache.js";

const MAX_EMOJI_CACHE = 256;
const MAX_EMOJIS_PER_CARD = 8;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const EMOJI_FETCH_TIMEOUT_MS = 1500;
const VERSION_PARAM_RE = /^[0-9a-f]{8,16}$/;

const emojiMemoryCache = new Map<string, RgbaImage>();

export interface OgDeps {
  security: Record<string, string>;
  fail: (status: number, body: unknown) => Response;
  publicOrigin?: string;
  readState: () => Promise<any>;
  readName: (encodedSegment: string) => Promise<{ status: number; body: any } | null>;
  readEscrow?: () => Promise<OgEscrowSnapshot | null>;
  readPagePreview?: (kind: "site" | "d" | "p", segment?: string) => Promise<any | null>;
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

export async function loadOgAssets(
  spec: OgPreviewSpec,
  deps: Pick<OgDeps, "readDomainAvatar" | "fetchEmoji" | "cache" | "publicOrigin">,
): Promise<OgRenderAssets> {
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
  if (spec.avatarDomain && deps.readDomainAvatar) {
    tasks.push(
      deps
        .readDomainAvatar(encodeURIComponent(spec.avatarDomain))
        .then((res) => {
          if (!res || res.bytes.byteLength === 0 || res.bytes.byteLength > MAX_AVATAR_BYTES) return;
          if (!/^image\/(?:png|jpe?g)\b/i.test(res.contentType)) return;
          avatar = decodeImage(res.bytes, res.contentType);
        })
        .catch(() => {}),
    );
  }

  if (tasks.length) await Promise.all(tasks);
  return { emojis, avatar };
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

/** Resolves domain OG preview from compact /v1/page-preview when available, falling back to state + escrow + name. */
export async function resolveDomainOgSpec(
  segment: string,
  deps: Pick<OgDeps, "readState" | "readName" | "readEscrow" | "readPagePreview" | "publicOrigin">,
): Promise<OgPreviewSpec> {
  if (deps.readPagePreview) {
    const preview = await deps.readPagePreview("d", segment).catch(() => null);
    if (preview && preview.preview === true) {
      return buildDomainOgPreview(
        segment,
        preview.state ?? null,
        preview.nameLookup ?? null,
        preview.escrow ?? null,
        deps.publicOrigin || API_ORIGIN,
      );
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
  return buildDomainOgPreview(segment, statePayload, nameLookup, escrow, deps.publicOrigin || API_ORIGIN);
}

export async function resolveOwnerOgSpec(
  segment: string,
  deps: Pick<OgDeps, "readState" | "readName" | "readEscrow" | "readPagePreview" | "publicOrigin">,
): Promise<OgPreviewSpec> {
  if (deps.readPagePreview) {
    const preview = await deps.readPagePreview("p", segment).catch(() => null);
    if (preview && preview.preview === true) {
      return buildOwnerOgPreview(
        segment,
        preview,
        preview.nameLookup ?? null,
        preview.escrow ?? null,
        deps.publicOrigin || API_ORIGIN,
      );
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
  return buildOwnerOgPreview(segment, statePayload, nameLookup, escrow, deps.publicOrigin || API_ORIGIN);
}

function buildPngResponse(
  png: Uint8Array,
  spec: OgPreviewSpec,
  security: Record<string, string>,
  hasVersion: boolean,
  method: string,
): Response {
  const cacheControl = hasVersion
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

/** Pre-warms the exact versioned OG PNG in Cloudflare Edge Cache on page visit (intended for ctx.waitUntil). */
export async function warmOgImage(
  spec: OgPreviewSpec,
  deps: Pick<OgDeps, "security" | "readDomainAvatar" | "fetchEmoji" | "cache" | "publicOrigin">,
): Promise<void> {
  const cache = defaultEdgeCache(deps.cache);
  if (!cache) return;
  const origin = deps.publicOrigin || API_ORIGIN;
  const pathOnly = spec.imagePath.split("?")[0]!;
  const cacheKey = ogCacheKey(origin, pathOnly, spec.version);
  try {
    const existing = await cache.match(cacheKey);
    if (existing && existing.status === 200) return;
    const assets = await loadOgAssets(spec, deps);
    const png = renderOgCardPng(spec.card, assets);
    const res = buildPngResponse(png, spec, deps.security, true, "GET");
    await cache.put(cacheKey, res);
  } catch {}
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
  const entityMatch = /^\/og\/(d|p)\/([^/]+?)(?:\.png)?$/.exec(u.pathname);
  if (!siteMatch && !entityMatch) {
    return deps.fail(404, { code: "NOT_FOUND" });
  }

  const origin = deps.publicOrigin || API_ORIGIN;
  const cache = defaultEdgeCache(deps.cache);
  const rawV = u.searchParams.get("v");
  const versionParam = rawV && VERSION_PARAM_RE.test(rawV) ? rawV : null;
  const cacheKey = ogCacheKey(origin, u.pathname, versionParam);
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
  } else {
    const kind = entityMatch![1] as "d" | "p";
    let segment = entityMatch![2]!;
    try {
      segment = decodeURIComponent(segment);
    } catch {}
    spec =
      kind === "d"
        ? await resolveDomainOgSpec(segment, deps)
        : await resolveOwnerOgSpec(segment, deps);
  }

  const etag = `W/"og-${spec.version}"`;
  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    const h304 = new Headers(deps.security);
    h304.set("etag", etag);
    h304.set("cache-control", versionParam ? "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800" : "public, max-age=120, s-maxage=300, stale-while-revalidate=3600");
    h304.set("access-control-allow-origin", "*");
    return new Response(null, { status: 304, headers: h304 });
  }

  const assets = await loadOgAssets(spec, deps);
  const png = renderOgCardPng(spec.card, assets);
  const res = buildPngResponse(png, spec, deps.security, Boolean(versionParam), request.method);

  if (cache && request.method === "GET") {
    const toStore = buildPngResponse(png, spec, deps.security, Boolean(versionParam), "GET");
    const putPromise = cache.put(cacheKey, toStore).catch(() => {});
    if (deps.ctx?.waitUntil) deps.ctx.waitUntil(putPromise);
    else await putPromise;
  }

  res.headers.set("x-edge-cache", bypass ? "BYPASS" : "MISS");
  return res;
}
