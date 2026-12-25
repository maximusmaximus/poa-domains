/** Cloudflare Worker HTTP adapter for agent-readiness discovery, dynamic sitemap, and Markdown negotiation. */
import {
  AGENT_LINK_HEADER,
  agentReadinessDocument,
  buildDomainMarkdownFromState,
  buildOwnerMarkdownFromState,
  estimateMarkdownTokens,
  extractPublicDomainNames,
  prefersMarkdown,
  renderHomeMarkdown,
  renderSitemapXml,
  renderTermsMarkdown,
} from "../src/agent-readiness.js";
import { API_ORIGIN } from "../src/api-contract.js";
import {
  buildPrizePoolOgPreview,
  buildSiteOgPreview,
  buildSiteTabOgPreview,
  decodeUrlSegmentSafe,
  injectOgMetaIntoHtml,
  parsePrizePoolSlug,
  parseSiteTabView,
  type OgEscrowSnapshot,
  type OgPreviewSpec,
} from "../src/og-preview.js";
import { resolveDomainOgSpec, resolveOwnerOgSpec, resolvePrizePoolSponsorNames } from "./og-http.js";

export interface AgentStaticDeps {
  security: Record<string, string>;
  fail: (status: number, body: unknown) => Response;
  readState: () => Promise<any>;
  readSitemapNames?: () => Promise<string[] | null>;
}

export interface NegotiablePageDeps {
  security: Record<string, string>;
  fetchAsset: (request: Request) => Promise<Response>;
  readState: () => Promise<any>;
  readName: (encodedSegment: string) => Promise<{ status: number; body: any } | null>;
  readEscrow?: (segment: string, kind: "d" | "p") => Promise<{ market?: any[]; subnames?: any[] } | null>;
  readEscrowAll?: () => Promise<OgEscrowSnapshot | null>;
  readPrizePools?: () => Promise<any | null>;
  readPagePreview?: (kind: "site" | "d" | "p", segment?: string) => Promise<any | null>;
  readCachedFallback?: () => Promise<{ state: any; escrow: OgEscrowSnapshot | null } | null>;
  previewTimeoutMs?: number;
  publicOrigin?: string;
  onOgSpec?: (spec: OgPreviewSpec) => void;
}

export async function handleAgentReadinessStatic(
  request: Request,
  u: URL,
  deps: AgentStaticDeps,
): Promise<Response | null> {
  const readiness = agentReadinessDocument(u.pathname);
  if (readiness) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return deps.fail(405, { code: "METHOD_NOT_ALLOWED" });
    }
    const headers: Record<string, string> = {
      ...deps.security,
      "content-type": readiness.type,
      "access-control-allow-origin": "*",
    };
    if (u.pathname === "/auth.md") headers.link = AGENT_LINK_HEADER;
    return new Response(request.method === "HEAD" ? null : readiness.text, { headers });
  }
  if (u.pathname === "/sitemap.xml") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return deps.fail(405, { code: "METHOD_NOT_ALLOWED" });
    }
    let names: string[] = [];
    try {
      const fastNames = deps.readSitemapNames ? await deps.readSitemapNames() : null;
      names = Array.isArray(fastNames) ? fastNames : extractPublicDomainNames(await deps.readState());
    } catch {
      /* Fail closed to canonical core URLs only. */
    }
    const xml = renderSitemapXml(names);
    return new Response(request.method === "HEAD" ? null : xml, {
      headers: {
        ...deps.security,
        "content-type": "application/xml; charset=utf-8",
        "cache-control": "public, max-age=300",
        "access-control-allow-origin": "*",
      },
    });
  }
  return null;
}

function markdownResponse(method: string, md: string, security: Record<string, string>): Response {
  return new Response(method === "HEAD" ? null : md, {
    status: 200,
    headers: {
      ...security,
      "content-type": "text/markdown; charset=utf-8",
      vary: "Accept",
      "x-markdown-tokens": String(estimateMarkdownTokens(md)),
      link: AGENT_LINK_HEADER,
      "access-control-allow-origin": "*",
    },
  });
}

export async function readEscrowSnapshot(
  enabled: boolean,
  origin: string,
  segment: string,
  kind: "d" | "p",
  fetchEscrow: (request: Request) => Promise<Response>,
): Promise<{ market: any[]; subnames: any[] } | null> {
  if (!enabled) return null;
  const toItems = async (res: Response | null) => {
    if (!res || res.status !== 200) return [];
    const data: any = await res.json();
    return Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
  };
  const byId = new Map<string, any>();
  let cursor: string | null = null;
  for (let pageIdx = 0; pageIdx < 50; pageIdx++) {
    const qs = new URLSearchParams({ limit: "100", sort: "closes", order: "asc" });
    if (cursor) qs.set("cursor", cursor);
    const mRes = await fetchEscrow(new Request(new URL(`/v1/escrow/market?${qs.toString()}`, origin), { method: "GET" }));
    if (!mRes || mRes.status !== 200) break;
    const data: any = await mRes.json();
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      byId.set(typeof item?.id === "string" ? item.id : `idx-${pageIdx}-${i}`, item);
    }
    if (!data?.hasMore || typeof data?.nextCursor !== "string" || !data.nextCursor || items.length === 0 || data.nextCursor === cursor) break;
    cursor = data.nextCursor;
  }
  const sRes =
    kind === "d"
      ? await fetchEscrow(new Request(new URL("/v1/escrow/subnames?parent=" + encodeURIComponent(segment), origin), { method: "GET" }))
      : null;
  return { market: [...byId.values()], subnames: await toItems(sRes) };
}

export async function handleNegotiablePage(
  request: Request,
  u: URL,
  deps: NegotiablePageDeps,
): Promise<Response | null> {
  const wantMarkdown = prefersMarkdown(request.headers.get("accept"));
  if (u.pathname === "/" || u.pathname === "/terms") {
    if (wantMarkdown) {
      return markdownResponse(
        request.method,
        u.pathname === "/" ? renderHomeMarkdown() : renderTermsMarkdown(),
        deps.security,
      );
    }
    const assetRes = await deps.fetchAsset(request);
    const headers = new Headers(assetRes.headers);
    headers.set("content-type", "text/html; charset=utf-8");
    headers.set("link", AGENT_LINK_HEADER);
    headers.set("vary", "Accept");
    headers.set("cache-control", "no-cache, no-store, must-revalidate");
    if (request.method === "HEAD") {
      return new Response(null, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    const html = await assetRes.text();
    if (!/<\/head>/i.test(html)) {
      return new Response(html, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    let statePayload: any = null;
    let escrowSnapshot: OgEscrowSnapshot | null = null;
    let prizePoolsPayload: any = null;
    const tabSlug = u.pathname === "/" ? parseSiteTabView(u.searchParams) : null;
    const poolSlug = u.pathname === "/" && tabSlug === "leaderboard" ? parsePrizePoolSlug(u.searchParams.get("pool")) : null;
    if (u.pathname === "/") {
      const bound = typeof deps.previewTimeoutMs === "number" && deps.previewTimeoutMs > 0 ? deps.previewTimeoutMs : 0;
      const timed = async <T,>(p: Promise<T>): Promise<{ ok: true; val: T } | { ok: false }> => {
        if (!bound) {
          try { return { ok: true, val: await p }; } catch { return { ok: false }; }
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = Symbol("timedOut");
        try {
          const settled = await Promise.race([
            p.then(
              (val) => ({ ok: true as const, val }),
              () => ({ ok: false as const }),
            ),
            new Promise<typeof timedOut>((resolve) => { timer = setTimeout(() => resolve(timedOut), bound); }),
          ]);
          return settled === timedOut ? { ok: false } : settled;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      const [previewRes, escrowRes, prizeRes] = await Promise.all([
        deps.readPagePreview ? timed(deps.readPagePreview("site")) : Promise.resolve({ ok: true as const, val: null }),
        tabSlug && !poolSlug && deps.readEscrowAll ? timed(deps.readEscrowAll()) : Promise.resolve({ ok: true as const, val: null }),
        poolSlug && deps.readPrizePools ? timed(deps.readPrizePools()) : Promise.resolve({ ok: true as const, val: null }),
      ]);
      const preview = previewRes.ok ? previewRes.val : null;
      const previewFailed =
        !previewRes.ok || Boolean(preview && typeof preview === "object" && (preview as { __previewError?: boolean }).__previewError === true);
      if (preview && preview.preview === true) {
        statePayload = preview;
      } else if (previewFailed) {
        const cached = deps.readCachedFallback ? await deps.readCachedFallback().catch(() => null) : null;
        statePayload = cached?.state ?? null;
        if (!escrowRes.ok && cached?.escrow) escrowSnapshot = cached.escrow;
      } else {
        statePayload = await deps.readState().catch(() => null);
      }
      if (escrowRes.ok && escrowRes.val) escrowSnapshot = escrowRes.val;
      if (prizeRes.ok && prizeRes.val) prizePoolsPayload = prizeRes.val;
    }
    const sponsorNames = poolSlug
      ? await resolvePrizePoolSponsorNames(
          poolSlug,
          statePayload,
          prizePoolsPayload,
          deps.readPagePreview,
          deps.previewTimeoutMs,
        )
      : undefined;
    const spec =
      u.pathname === "/terms"
        ? buildSiteOgPreview("terms", null, deps.publicOrigin || API_ORIGIN)
        : poolSlug
          ? buildPrizePoolOgPreview(poolSlug, statePayload, prizePoolsPayload, deps.publicOrigin || API_ORIGIN, sponsorNames)
          : tabSlug
            ? buildSiteTabOgPreview(tabSlug, statePayload, escrowSnapshot, deps.publicOrigin || API_ORIGIN)
            : buildSiteOgPreview("home", statePayload, deps.publicOrigin || API_ORIGIN);
    deps.onOgSpec?.(spec);
    headers.delete("content-length");
    return new Response(injectOgMetaIntoHtml(html, spec), {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  }
  const deepMatch = /^\/(d|p)\/([^/]+)\/?$/.exec(u.pathname);
  if (!deepMatch) return null;
  const kind = deepMatch[1] as "d" | "p";
  const segment = decodeUrlSegmentSafe(deepMatch[2]!);
  if (wantMarkdown) {
    let statePayload: any = null;
    let nameLookup: { status?: number; body?: any } | null = null;
    let escrowData: { market?: any[]; subnames?: any[] } | null = null;
    try {
      statePayload = await deps.readState();
    } catch {}
    try {
      nameLookup = await deps.readName(encodeURIComponent(segment));
    } catch {}
    if (deps.readEscrow) {
      try {
        escrowData = await deps.readEscrow(segment, kind);
      } catch {}
    }
    const md =
      kind === "d"
        ? buildDomainMarkdownFromState(segment, statePayload, nameLookup, escrowData)
        : buildOwnerMarkdownFromState(segment, statePayload, nameLookup, escrowData);
    return markdownResponse(request.method, md, deps.security);
  }
  let shell = await deps.fetchAsset(new Request(new URL("/", u.origin), { method: "GET" }));
  if (shell.status >= 300 && shell.status < 400) {
    const loc = shell.headers.get("Location");
    if (loc) shell = await deps.fetchAsset(new Request(new URL(loc, u.origin), { method: "GET" }));
  }
  const headers = new Headers(shell.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-cache, no-store, must-revalidate");
  headers.set("link", AGENT_LINK_HEADER);
  headers.set("vary", "Accept");
  const ogDeps = {
    readState: deps.readState,
    readName: deps.readName,
    readEscrow:
      deps.readEscrowAll ??
      (deps.readEscrow ? () => deps.readEscrow!(segment, kind) : undefined),
    readPagePreview: deps.readPagePreview,
    readCachedFallback: deps.readCachedFallback,
    previewTimeoutMs: deps.previewTimeoutMs,
    publicOrigin: deps.publicOrigin || API_ORIGIN,
  };
  if (request.method === "HEAD") {
    const spec =
      kind === "d"
        ? await resolveDomainOgSpec(segment, ogDeps)
        : await resolveOwnerOgSpec(segment, ogDeps);
    return new Response(null, { status: spec.notFound ? 404 : 200, headers });
  }
  const html = await shell.text();
  if (!/<\/head>/i.test(html)) {
    return new Response(html, { status: 200, headers });
  }
  const spec =
    kind === "d"
      ? await resolveDomainOgSpec(segment, ogDeps)
      : await resolveOwnerOgSpec(segment, ogDeps);
  const status = spec.notFound ? 404 : 200;
  if (!spec.notFound && !spec.lookupFailed) {
    deps.onOgSpec?.(spec);
  }
  headers.delete("content-length");
  return new Response(injectOgMetaIntoHtml(html, spec), { status, headers });
}
