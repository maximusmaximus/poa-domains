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

export interface AgentStaticDeps {
  security: Record<string, string>;
  fail: (status: number, body: unknown) => Response;
  readState: () => Promise<any>;
}

export interface NegotiablePageDeps {
  security: Record<string, string>;
  fetchAsset: (request: Request) => Promise<Response>;
  readState: () => Promise<any>;
  readName: (encodedSegment: string) => Promise<{ status: number; body: any } | null>;
  readEscrow?: (segment: string, kind: "d" | "p") => Promise<{ market?: any[]; subnames?: any[] } | null>;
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
      names = extractPublicDomainNames(await deps.readState());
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
  const mRes = await fetchEscrow(new Request(new URL("/v1/escrow/market", origin), { method: "GET" }));
  const sRes =
    kind === "d"
      ? await fetchEscrow(new Request(new URL("/v1/escrow/subnames?parent=" + encodeURIComponent(segment), origin), { method: "GET" }))
      : null;
  return { market: await toItems(mRes), subnames: await toItems(sRes) };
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
    headers.set("link", AGENT_LINK_HEADER);
    headers.set("vary", "Accept");
    headers.set("cache-control", "no-cache, no-store, must-revalidate");
    return new Response(request.method === "HEAD" ? null : assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  }
  const deepMatch = /^\/(d|p)\/([^/]+)\/?$/.exec(u.pathname);
  if (!deepMatch) return null;
  const kind = deepMatch[1] as "d" | "p";
  if (wantMarkdown) {
    let segment = deepMatch[2]!;
    try {
      segment = decodeURIComponent(segment);
    } catch {
      /* Preserve raw segment when malformed percent-encoding is sent. */
    }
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
  headers.set("cache-control", "no-cache, no-store, must-revalidate");
  headers.set("link", AGENT_LINK_HEADER);
  headers.set("vary", "Accept");
  return new Response(request.method === "HEAD" ? null : shell.body, { status: 200, headers });
}
