/**
 * Stateless Edge UI Worker (`poadomains-web`).
 * Serves static UI assets, deep-link HTML shells, and discovery documents at the edge with zero
 * Durable Object cold starts, and forwards `/v1/*`, `/mcp`, `/healthz` (plus agent Markdown/sitemap reads)
 * over the internal Cloudflare Service Binding (`env.REGISTRY_API`) to `poadomains-registry`.
 */
import { UI_SECURITY, secureUiResponse } from "../src/ui-policy.js";
import { discoveryDocument } from "../src/discovery.js";
import { handleAgentReadinessStatic, handleNegotiablePage, readEscrowSnapshot } from "./agent-readiness-http.js";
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
    const readPublicState = async () => {
      const stateUrl = new URL("/v1/state", u.origin);
      const stateReq = new Request(stateUrl.toString(), {
        method: "GET",
        headers: { accept: "application/json", "x-request-id": requestId },
      });
      const rule = edgeCachePolicy(stateUrl, stateReq);
      const originReq = () =>
        fetchRegistry(
          new Request(new URL("/v1/state", origin), {
            method: "GET",
            headers: { accept: "application/json", "x-request-id": requestId },
          }),
        );
      const res = rule
        ? await fetchWithEdgeCache(stateReq, stateUrl, rule, originReq, { ctx, cache })
        : await originReq();
      return res.status === 200 ? await res.json() : null;
    };

    const agentStatic = await handleAgentReadinessStatic(request, u, {
      security: SECURITY,
      fail,
      readState: readPublicState,
    });
    if (agentStatic) return agentStatic;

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
      readName: async (encoded) => {
        const res = await fetchRegistry(
          new Request(new URL("/v1/names/" + encoded, origin), {
            method: "GET",
            headers: { accept: "application/json", "x-request-id": requestId },
          }),
        );
        return { status: res.status, body: await res.json() };
      },
      readEscrow: (segment, kind) =>
        readEscrowSnapshot(true, origin, segment, kind, fetchRegistry),
    });
    return pageRes ?? (await env.ASSETS.fetch(request));
  } catch (error) {
    if (error instanceof Fault) {
      return fail(error.code === "BODY_TOO_LARGE" ? 413 : 400, { code: error.code, accepted: false });
    }
    return fail(503, { code: "REGISTRY_UNAVAILABLE", accepted: false });
  }
}

export default {
  async fetch(request: Request, env: WebEnv, ctx?: ExecutionContext): Promise<Response> {
    return secureUiResponse(await handleWebRequest(request, env, ctx), new URL(request.url));
  },
};
