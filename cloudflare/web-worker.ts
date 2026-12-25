/**
 * Stateless Edge UI Worker (`poadomains-web`).
 * Serves static UI assets, deep-link HTML shells, and discovery documents at the edge with zero
 * Durable Object cold starts, and forwards `/v1/*`, `/mcp`, `/healthz` (plus agent Markdown/sitemap reads)
 * over the internal Cloudflare Service Binding (`env.REGISTRY_API`) to `poadomains-registry`.
 */
import { UI_SECURITY, secureUiResponse } from "../src/ui-policy.js";
import { discoveryDocument } from "../src/discovery.js";
import { handleAgentReadinessStatic, handleNegotiablePage, readEscrowSnapshot } from "./agent-readiness-http.js";
import { handleOgImageRequest, warmOgImage } from "./og-http.js";
import {
  canonicalEdgeCacheKey,
  computeEdgeEtag,
  edgeCachePolicy,
  etagMatches,
  fetchWithEdgeCache,
  shouldBypassEdgeCache,
  type EdgeCacheContext,
  type EdgeCacheLike,
} from "./edge-cache.js";
export { canonicalEdgeCacheKey, computeEdgeEtag, edgeCachePolicy, etagMatches, fetchWithEdgeCache, shouldBypassEdgeCache };
import { correlationId, errorReply } from "../src/errors.js";
import { Fault, need } from "../src/core.js";
import { normalizeName } from "../src/names.js";

const SOCIAL_CARD_BOT_RE = /\b(?:Twitterbot|facebookexternalhit|Facebot|Discordbot|Slackbot|TelegramBot|WhatsApp|LinkedInBot)\b/i;
const PAGE_PREVIEW_HTML_TIMEOUT_MS = 3_200;
const PAGE_PREVIEW_OG_TIMEOUT_MS = 5_000;

export interface WebEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  REGISTRY_API: { fetch(request: Request): Promise<Response> };
  PUBLIC_EXPLORER_URL: string;
  BACKEND_HOST: string;
  WEB_HOST?: string;
}

const SECURITY: Record<string, string> = { "cache-control": "no-store", ...UI_SECURITY };

function json(status: number, body: unknown, read = false): Response {
  return Response.json(body, {
    status,
    headers: { ...SECURITY, ...(read ? { "access-control-allow-origin": "*" } : {}) },
  });
}

function registryOrigin(u: URL, env: WebEnv): string {
  const host = u.hostname.toLowerCase();
  if (host === "poadomains.link" || host === "localhost" || host === "127.0.0.1" || host === env.BACKEND_HOST.toLowerCase()) {
    return u.origin;
  }
  return `https://${env.BACKEND_HOST}`;
}

function forwardToRegistry(request: Request, u: URL, env: WebEnv): Request {
  const targetOrigin = registryOrigin(u, env);
  if (targetOrigin === u.origin) return request;
  const targetUrl = new URL(u.pathname + u.search, targetOrigin);
  return new Request(targetUrl.toString(), request);
}

export async function handleWebRequest(
  request: Request,
  env: WebEnv,
  ctx?: EdgeCacheContext,
  cache?: EdgeCacheLike | null,
): Promise<Response> {
  const requestId = correlationId(request.headers.get("x-request-id"));
  const fail = (status: number, body: unknown) => {
    const reply = errorReply(status, body, requestId);
    return json(reply.status, reply.body);
  };
  try {
    need(request.url.length <= 8192, "URL_SIZE");
    const u = new URL(request.url);
    need((u.pathname + u.search).length <= 4096, "URL_SIZE");
    const host = u.hostname.toLowerCase();
    const explorerHost = new URL(env.PUBLIC_EXPLORER_URL).hostname.toLowerCase();
    const webHost = env.WEB_HOST?.toLowerCase();
    need(
      host === "localhost" ||
        host === "127.0.0.1" ||
        host === "poadomains.link" ||
        host === env.BACKEND_HOST.toLowerCase() ||
        host === explorerHost ||
        (Boolean(webHost) && host === webHost),
      "HOST",
    );

    const discovery = discoveryDocument(u.pathname);
    if (discovery) {
      if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
      return new Response(request.method === "HEAD" ? null : discovery.text, {
        headers: { ...SECURITY, "content-type": discovery.type, "access-control-allow-origin": "*" },
      });
    }

    const origin = registryOrigin(u, env);
    const fetchRegistry = (req: Request) => env.REGISTRY_API.fetch(req);
    const readCachedRegistryJson = async (path: string) => {
      const targetUrl = new URL(path, u.origin);
      const edgeReq = new Request(targetUrl.toString(), {
        method: "GET",
        headers: { accept: "application/json", "x-request-id": requestId },
      });
      const rule = edgeCachePolicy(targetUrl, edgeReq);
      const originReq = () =>
        fetchRegistry(
          new Request(new URL(path, origin), {
            method: "GET",
            headers: { accept: "application/json", "x-request-id": requestId },
          }),
        );
      const res = rule
        ? await fetchWithEdgeCache(edgeReq, targetUrl, rule, originReq, { ctx, cache })
        : await originReq();
      return res.status === 200 ? await res.json() : null;
    };
    const readPublicState = () => readCachedRegistryJson("/v1/state");
    const readSitemapNames = async () => {
      const data = (await readCachedRegistryJson("/v1/sitemap-names").catch(() => null)) as { names?: unknown } | null;
      return Array.isArray(data?.names) ? data.names.filter((n): n is string => typeof n === "string") : null;
    };
    const readCachedOnlyJson = async (path: string) => {
      const edgeCache =
        cache !== undefined
          ? cache
          : (() => {
              try {
                return (globalThis as unknown as { caches?: { default?: EdgeCacheLike } }).caches?.default ?? null;
              } catch {
                return null;
              }
            })();
      if (!edgeCache) return null;
      try {
        const hit = await edgeCache.match(canonicalEdgeCacheKey(new URL(path, u.origin)));
        if (hit && hit.status === 200) return await hit.json();
      } catch {}
      return null;
    };
    const readCachedFallback = async () => {
      const [state, mData, sData] = await Promise.all([
        readCachedOnlyJson("/v1/state"),
        readCachedOnlyJson("/v1/escrow/market"),
        readCachedOnlyJson("/v1/escrow/subnames"),
      ]);
      if (!state || typeof state !== "object") return null;
      const toItems = (data: any) => (Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : []);
      return {
        state,
        escrow: mData || sData ? { market: toItems(mData), subnames: toItems(sData) } : null,
      };
    };
    const readPagePreview = async (kind: "site" | "d" | "p", segment?: string) => {
      const qs = new URLSearchParams({ kind });
      if (kind !== "site" && segment !== undefined) {
        let normalizedKey = segment.trim();
        if (kind === "d") {
          // Canonicalize domain case and emoji variation selectors (e.g. ❤ / ❤️ / FUCK.AI) onto one edge cache key.
          try {
            if (normalizedKey) normalizedKey = normalizeName(normalizedKey, "emoji17-full").canonical;
          } catch {
            normalizedKey = normalizedKey.toLowerCase();
          }
        }
        qs.set("name", normalizedKey);
      }
      const path = `/v1/page-preview?${qs.toString()}`;
      const targetUrl = new URL(path, u.origin);
      const edgeReq = new Request(targetUrl.toString(), {
        method: "GET",
        headers: { accept: "application/json", "x-request-id": requestId },
      });
      const rule = edgeCachePolicy(targetUrl, edgeReq);
      const originReq = () =>
        fetchRegistry(
          new Request(new URL(path, origin), {
            method: "GET",
            headers: { accept: "application/json", "x-request-id": requestId },
          }),
        );
      try {
        const res = rule
          ? await fetchWithEdgeCache(edgeReq, targetUrl, rule, originReq, { ctx, cache })
          : await originReq();
        if (res.status >= 500) return { __previewError: true };
        return res.status === 200 ? await res.json() : null;
      } catch {
        return { __previewError: true };
      }
    };
    const readEscrowAll = async () => {
      const toItems = (data: any) => (Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : []);
      const [mData, sData] = await Promise.all([
        readCachedRegistryJson("/v1/escrow/market").catch(() => null),
        readCachedRegistryJson("/v1/escrow/subnames").catch(() => null),
      ]);
      return { market: toItems(mData), subnames: toItems(sData) };
    };
    const readPrizePools = () => readCachedRegistryJson("/v1/prize-pools").catch(() => null);
    const readName = async (encoded: string) => {
      const res = await fetchRegistry(
        new Request(new URL("/v1/names/" + encoded, origin), {
          method: "GET",
          headers: { accept: "application/json", "x-request-id": requestId },
        }),
      );
      return { status: res.status, body: await res.json() };
    };
    const readCachedMedia = async (path: string) => {
      const targetUrl = new URL(path, u.origin);
      const edgeReq = new Request(targetUrl.toString(), {
        method: "GET",
        headers: { accept: "image/png,image/jpeg,image/gif,image/webp", "x-request-id": requestId },
      });
      const rule = edgeCachePolicy(targetUrl, edgeReq);
      const originReq = () =>
        fetchRegistry(
          new Request(new URL(path, origin), {
            method: "GET",
            headers: { accept: "image/png,image/jpeg,image/gif,image/webp", "x-request-id": requestId },
          }),
        );
      const res = rule
        ? await fetchWithEdgeCache(edgeReq, targetUrl, rule, originReq, { ctx, cache })
        : await originReq();
      if (res.status >= 500) throw new Error(`MEDIA_HTTP_${res.status}`);
      if (res.status !== 200) return null;
      const contentType = res.headers.get("content-type") ?? "";
      if (!/^image\/(?:png|jpe?g|gif|webp)\b/i.test(contentType)) return null;
      return { contentType, bytes: new Uint8Array(await res.arrayBuffer()) };
    };
    const readMediaByCid = (cid: string) => readCachedMedia("/v1/media/" + encodeURIComponent(cid) + "?w=512");
    const readDomainAvatar = (encoded: string) => readCachedMedia("/v1/media/domain/" + encoded + "?w=512");
    const ogDeps = {
      security: SECURITY,
      fail,
      publicOrigin: env.PUBLIC_EXPLORER_URL,
      readState: readPublicState,
      readName,
      readEscrow: readEscrowAll,
      readPrizePools,
      readPagePreview,
      readCachedFallback,
      previewTimeoutMs: PAGE_PREVIEW_OG_TIMEOUT_MS,
      readMediaByCid,
      readDomainAvatar,
      fetchEmoji: host === "localhost" || host === "127.0.0.1" ? null : fetch,
      ctx,
      cache,
    };

    const agentStatic = await handleAgentReadinessStatic(request, u, {
      security: SECURITY,
      fail,
      readState: readPublicState,
      readSitemapNames,
    });
    if (agentStatic) return agentStatic;

    if (u.pathname.startsWith("/og/")) {
      const ogRes = await handleOgImageRequest(request, u, ogDeps);
      if (ogRes) return ogRes;
    }

    if (u.pathname === "/healthz" || u.pathname === "/mcp" || u.pathname.startsWith("/v1/")) {
      const cacheRule = edgeCachePolicy(u, request);
      if (cacheRule) {
        return await fetchWithEdgeCache(
          request,
          u,
          cacheRule,
          () => fetchRegistry(forwardToRegistry(request, u, env)),
          { ctx, cache },
        );
      }
      return await fetchRegistry(forwardToRegistry(request, u, env));
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return fail(405, { code: "METHOD_NOT_ALLOWED" });
    }

    const pageRes = await handleNegotiablePage(request, u, {
      security: SECURITY,
      fetchAsset: (req) => env.ASSETS.fetch(req),
      readState: readPublicState,
      readName,
      readEscrow: (segment, kind) =>
        readEscrowSnapshot(true, origin, segment, kind, fetchRegistry),
      readEscrowAll,
      readPrizePools,
      readPagePreview,
      readCachedFallback,
      previewTimeoutMs: PAGE_PREVIEW_HTML_TIMEOUT_MS,
      publicOrigin: env.PUBLIC_EXPLORER_URL,
      onOgSpec: (spec) => {
        // Pre-warm OG PNG on human visits so shared links hit warm edge cache; skip duplicate parallel decode on card bots
        // that fetch og:image immediately after reading <head>.
        const ua = request.headers.get("user-agent") ?? "";
        if (ctx?.waitUntil && !SOCIAL_CARD_BOT_RE.test(ua)) ctx.waitUntil(warmOgImage(spec, ogDeps));
      },
    });
    return pageRes ?? (await env.ASSETS.fetch(request));
  } catch (error) {
    if (error instanceof Fault) {
      return fail(error.code === "BODY_TOO_LARGE" ? 413 : 400, { code: error.code, accepted: false });
    }
    let path = "/";
    try { path = new URL(request.url).pathname; } catch {}
    console.error(JSON.stringify({
      event: "web-registry-unavailable",
      path,
      requestId,
      code: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
    }));
    return fail(503, { code: "REGISTRY_UNAVAILABLE", accepted: false });
  }
}

export default {
  async fetch(request: Request, env: WebEnv, ctx?: ExecutionContext): Promise<Response> {
    return secureUiResponse(await handleWebRequest(request, env, ctx), new URL(request.url));
  },
};
