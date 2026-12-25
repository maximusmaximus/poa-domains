import { DOMAIN_FONT_FILE, IMMUTABLE_FONT_CACHE, UI_SECURITY } from "./ui-policy.js";
import { discoveryDocument } from "./discovery.js";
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
} from "./agent-readiness.js";
import { correlationId, errorReply } from './errors.js';
import { createServer, Server } from "node:http";
import { readFileSync } from "node:fs";
import { Engine } from "./engine.js";
import { Fault, need } from "./core.js";
import { registryRoute, RegistryRouteOptions } from "./registry-routes.js";
import { principal } from "./auth.js";
import { buildTermsInfo, TERMS_HASH, TERMS_VERSION, verifyTermsAgreement } from "./terms.js";
import { buildActivityFeed, parseActivityQuery } from "./activity.js";
import { parseMcpJSON } from "./mcp-json.js";
import { API_ORIGIN } from "./api-contract.js";
import { buildDomainOgPreview, buildOwnerOgPreview, buildPrizePoolOgPreview, buildSiteOgPreview, buildSiteTabOgPreview, decodeOgHexSegment, decodeUrlSegmentSafe, injectOgMetaIntoHtml, parseOgViewSlug, parsePrizePoolSlug, parseSiteTabView } from "./og-preview.js";
import { renderOgCardPng } from "./og-png.js";
const files: Record<string, [string, string]> = {
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/escrow.js": ["escrow.js", "text/javascript; charset=utf-8"],
  "/agent-cart-v2.schema.json": ["agent-cart-v2.schema.json", "application/schema+json; charset=utf-8"],
  "/shared.js": ["shared.js", "text/javascript; charset=utf-8"],
  "/config.json": ["config.json", "application/json; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/maintenance.css": ["maintenance.css", "text/css; charset=utf-8"],
  "/terms": ["terms.html", "text/html; charset=utf-8"],
  "/terms.css": ["terms.css", "text/css; charset=utf-8"],
  ["/" + DOMAIN_FONT_FILE]: [DOMAIN_FONT_FILE, "font/woff2"],
  "/XeroEmoji-COLRv1.woff2": ["XeroEmoji-COLRv1.woff2", "font/woff2"],
};
// Explicit module allowlist, never arbitrary filesystem paths.
for (const name of ["ideas-generator.js", "ui-copy.js", "ui-help.js", "ui-leaderboard.js", "ui-maintenance.js", "ui-manage.js", "ui-motion.js", "ui-profile-md.js", "ui-search-log.js", "ui-ticker.js", "agent-cart.js", "ui-a11y.js", "ui-cart.js", "ui-core.js", "ui-domain.js", "ui-handoff.js", "ui-ideas.js", "ui-poll.js", "ui-render.js", "ui-router.js", "ui-search.js", "ui-state.js", "ui-webmcp.js"]) files["/"+name] = [name, "text/javascript; charset=utf-8"];
export interface ReferenceServerOptions {
  host?: string;
  publicUrl?: string;
  allowedHosts?: string[];
  routes?: RegistryRouteOptions;
}
export async function startReferenceServer(
  engine: Engine,
  port = 0,
  options: ReferenceServerOptions = {},
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const bindHost = options.host ?? "127.0.0.1";
  const termsAgreements = new Map<string, { actor: string; termsVersion: string; termsHash: string; agreedAt: number; recordedAt: number; signature: string; statementJson: string }>();
  const allowedHostnames = new Set<string>([
    "127.0.0.1",
    "localhost",
    "poadomains.link",
    ...(options.allowedHosts ?? []),
  ]);
  if (options.publicUrl) {
    try {
      allowedHostnames.add(new URL(options.publicUrl).hostname.toLowerCase());
    } catch {
      /* ignore invalid publicUrl override */
    }
  }
  const server = createServer(async (req, res) => {
    const requestId=correlationId(req.headers["x-request-id"]);
    const send = (status: number, data: any) => {
      if(status>=400){const reply=errorReply(status,data,requestId);status=reply.status;data=reply.body;}
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    };
    res.setHeader("cache-control", "no-store");
    for (const [name,value] of Object.entries(UI_SECURITY)) res.setHeader(name,value);
    try {
      need((req.url?.length ?? 0) <= 4096, "URL_SIZE");
      const rawHost = (req.headers.host ?? "").toLowerCase();
      const hostMatch = /^([a-z0-9.-]+)(?::[0-9]+)?$/.exec(rawHost);
      const hostname = hostMatch?.[1] ?? "";
      need(
        Boolean(
          hostname &&
          allowedHostnames.has(hostname),
        ),
        "HOST",
      );
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const discovery=discoveryDocument(u.pathname);
      if(discovery){if(req.method!=="GET"&&req.method!=="HEAD")return send(405,{code:"METHOD_NOT_ALLOWED"});res.setHeader("content-type",discovery.type);res.setHeader("access-control-allow-origin","*");return void res.end(req.method==="HEAD"?undefined:discovery.text);}
      const readiness=agentReadinessDocument(u.pathname);
      if(readiness){if(req.method!=="GET"&&req.method!=="HEAD")return send(405,{code:"METHOD_NOT_ALLOWED"});res.setHeader("content-type",readiness.type);res.setHeader("access-control-allow-origin","*");if(u.pathname==="/auth.md")res.setHeader("link",AGENT_LINK_HEADER);return void res.end(req.method==="HEAD"?undefined:readiness.text);}
      if(u.pathname==="/sitemap.xml"){
        if(req.method!=="GET"&&req.method!=="HEAD")return send(405,{code:"METHOD_NOT_ALLOWED"});
        const stateReply=registryRoute(engine,{method:"GET",path:"/v1/state",query:{},requestId},options.routes);
        const names=stateReply.status===200?extractPublicDomainNames(JSON.parse(stateReply.jsonText)):[];
        const xml=renderSitemapXml(names);
        res.setHeader("content-type","application/xml; charset=utf-8");
        res.setHeader("cache-control","public, max-age=300");
        res.setHeader("access-control-allow-origin","*");
        return void res.end(req.method==="HEAD"?undefined:xml);
      }
      if (req.method === "GET" && u.pathname === "/config.json") return send(200,{mode:"local-reference-only",publicApiBase:""});
      if ((req.method === "GET" || req.method === "HEAD") && u.pathname === "/v1/treasury") {
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "HEAD") { res.statusCode = 200; return void res.end(); }
        return send(200, { total: null, escrow: null, treasury: null, poascanHomeUrl: "https://poascan.io/", checkedAt: Date.now(), stale: false });
      }
      if (u.pathname === "/v1/activity") {
        if (req.method !== "GET" && req.method !== "HEAD") return send(405, { code: "METHOD_NOT_ALLOWED" });
        const opts = parseActivityQuery(Object.fromEntries(u.searchParams.entries()));
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "HEAD") { res.statusCode = 200; return void res.end(); }
        const stateReply = registryRoute(engine, { method: "GET", path: "/v1/state", query: {}, requestId }, options.routes);
        const statePayload = stateReply.status === 200 ? JSON.parse(stateReply.jsonText) : null;
        const origin = options.publicUrl || (req.headers.host ? `http://${req.headers.host}` : u.origin);
        return send(200, buildActivityFeed(statePayload, [], { ...opts, origin }));
      }
      if ((req.method === "GET" || req.method === "HEAD") && u.pathname === "/v1/terms") {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "HEAD") { res.statusCode = 200; return void res.end(); }
        return send(200, buildTermsInfo({ baseUrl: options.publicUrl || "" }));
      }
      if ((req.method === "GET" || req.method === "HEAD") && u.pathname === "/v1/terms/status") {
        const keys = [...u.searchParams.keys()];
        need(keys.length === 1 && keys[0] === "actor", "QUERY_NOT_ALLOWED");
        const actor = principal(u.searchParams.get("actor") ?? "");
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "HEAD") { res.statusCode = 200; return void res.end(); }
        const rec = termsAgreements.get(`${actor}:${TERMS_VERSION}`);
        const agreed = Boolean(rec && rec.termsHash === TERMS_HASH);
        return send(200, { actor, agreed, termsVersion: TERMS_VERSION, termsHash: TERMS_HASH, agreedAt: agreed ? rec!.agreedAt : null, recordedAt: agreed ? rec!.recordedAt : null });
      }
      if (req.method === "POST" && u.pathname === "/v1/terms/agree") {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        const ctype = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
        need(ctype === "application/json", "CONTENT_TYPE");
        need(!req.headers["content-encoding"], "ENCODING");
        let bytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          bytes += chunk.length;
          need(bytes <= 8192, "BODY_TOO_LARGE");
          chunks.push(chunk);
        }
        need(bytes > 0, "EMPTY_BODY");
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        const parsed = parseMcpJSON(raw, 8192, 8);
        const nowMs = Date.now();
        const verified = verifyTermsAgreement(parsed, Math.floor(nowMs / 1000));
        const key = `${verified.statement.actor}:${verified.statement.termsVersion}`;
        const prev = termsAgreements.get(key);
        if (prev && prev.termsHash === verified.statement.termsHash) {
          return send(200, { ok: true, actor: prev.actor, termsVersion: prev.termsVersion, termsHash: prev.termsHash, agreedAt: prev.agreedAt, recordedAt: prev.recordedAt, alreadyAgreed: true });
        }
        const rec = { actor: verified.statement.actor, termsVersion: verified.statement.termsVersion, termsHash: verified.statement.termsHash, agreedAt: verified.statement.agreedAt, recordedAt: nowMs, signature: verified.signature, statementJson: verified.statementJson };
        termsAgreements.set(key, rec);
        return send(201, { ok: true, actor: rec.actor, termsVersion: rec.termsVersion, termsHash: rec.termsHash, agreedAt: rec.agreedAt, recordedAt: rec.recordedAt, alreadyAgreed: false });
      }
      if (u.pathname.startsWith("/v1/escrow/")) {
        if (req.method === "GET" && u.pathname === "/v1/escrow/capabilities") {
          res.setHeader("access-control-allow-origin", "*");
          return send(200, {
            enabled: false,
            paused: true,
            held: true,
            holdReason: "POA payments not open",
            address: null,
            limits: { perTransaction: "250000.000000", daily: "1000000.000000" },
          });
        }
        return send(503, { code: "ESCROW_DISABLED", accepted: false });
      }
      if ((u.pathname === "/v1/prize-pools" || u.pathname === "/v1/prize-pools/summary") && (req.method === "GET" || req.method === "HEAD")) {
        res.setHeader("access-control-allow-origin", "*");
        return send(200, {
          schema: "poa-domains.prize-pools.v1",
          registryId: engine.registryId,
          chainId: "poa-mainnet-1",
          serverTime: Date.now(),
          configured: false,
          depositsEnabled: false,
          payoutsEnabled: false,
          disabledReason: "POA_PRIZE_POOL_ADDRESS is not configured on this server yet.",
          commandDomain: "poa-domains.escrow.v1",
          expiresUnit: "unix_ms",
          memoFormat: "poa-prize:<intentId>",
          directMemoFormat: "prize:<daily|weekly>[:<buyers|sellers|combined>[:<category>[:<split|1|2|3>[:<label>]]]]",
          directMemoExample: "prize:daily:combined:all:split:POA HOMIES ANNON",
          memoMaxBytes: 160,
          detectRequired: false,
          endpoints: {
            intent: "/v1/prize-pools/intent",
            intentStatus: "/v1/prize-pools/intent?id=<intentId>",
            check: "/v1/prize-pools/check?txid=<txid>",
            detect: "/v1/prize-pools/detect",
            claim: "/v1/prize-pools/claim",
          },
          depositAddress: null,
          minContribution: "10.000000",
          pools: {
            daily: { kind: "daily", grandTotal: "0.000000", communityTotal: "0.000000", rolloverIn: "0.000000", contributorCount: 0, sponsors: [] },
            weekly: { kind: "weekly", grandTotal: "0.000000", communityTotal: "0.000000", rolloverIn: "0.000000", contributorCount: 0, sponsors: [] },
          },
          claimableAwards: [],
          recentPayouts: [],
        });
      }
      if (u.pathname.startsWith("/og/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return send(405, { code: "METHOD_NOT_ALLOWED" });
        const siteMatch = /^\/og\/site(?:\.png)?$/.exec(u.pathname);
        const viewMatch = /^\/og\/view\/([a-z0-9-]+?)(?:\.png)?$/.exec(u.pathname);
        const poolMatch = /^\/og\/pool\/([a-z0-9-]+?)(?:\.png)?$/.exec(u.pathname);
        const hexMatch = /^\/og\/(d|p)x\/([0-9a-f]+?)(?:\.png)?$/i.exec(u.pathname);
        const entityMatch = /^\/og\/(d|p)\/([^/]+?)(?:\.png)?$/.exec(u.pathname);
        const tabSlug = viewMatch ? parseOgViewSlug(viewMatch[1]!) : null;
        const poolSlug = poolMatch ? parsePrizePoolSlug(poolMatch[1]!) : null;
        if (!siteMatch && !tabSlug && !poolSlug && !hexMatch && !entityMatch) return send(404, { code: "NOT_FOUND" });
        const publicOrigin = options.publicUrl || API_ORIGIN;
        let statePayload: any = null;
        try {
          const stateReply = registryRoute(engine, { method: "GET", path: "/v1/state", query: {}, requestId }, options.routes);
          if (stateReply.status === 200) statePayload = JSON.parse(stateReply.jsonText);
        } catch {}
        let spec;
        if (siteMatch) {
          spec = buildSiteOgPreview("home", statePayload, publicOrigin);
        } else if (poolSlug) {
          spec = buildPrizePoolOgPreview(poolSlug, statePayload, null, publicOrigin);
        } else if (tabSlug) {
          spec = buildSiteTabOgPreview(tabSlug, statePayload, null, publicOrigin);
        } else {
          const kind = (hexMatch ? hexMatch[1] : entityMatch![1]) as "d" | "p";
          const segment = hexMatch ? decodeOgHexSegment(hexMatch[2]!) : decodeUrlSegmentSafe(entityMatch![2]!);
          if (!segment) return send(404, { code: "NOT_FOUND" });
          let nameLookup: { status?: number; body?: any } | null = null;
          try {
            const nameReply = registryRoute(engine, { method: "GET", path: "/v1/names/" + encodeURIComponent(segment), query: {}, requestId }, options.routes);
            nameLookup = { status: nameReply.status, body: JSON.parse(nameReply.jsonText) };
          } catch {}
          spec = kind === "d"
            ? buildDomainOgPreview(segment, statePayload, nameLookup, null, publicOrigin)
            : buildOwnerOgPreview(segment, statePayload, nameLookup, null, publicOrigin);
        }
        if (spec.notFound) return send(404, { code: "NOT_FOUND" });
        const png = renderOgCardPng(spec.card);
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.setHeader("content-length", String(png.byteLength));
        res.setHeader("cache-control", u.searchParams.has("v") ? "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800" : "public, max-age=120, s-maxage=300, stale-while-revalidate=3600");
        res.setHeader("etag", `W/"og-${spec.version}"`);
        res.setHeader("access-control-allow-origin", "*");
        res.setHeader("x-og-version", spec.version);
        return void res.end(req.method === "HEAD" ? undefined : png);
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const deepMatch = /^\/(d|p)\/([^/]+)\/?$/.exec(u.pathname);
        const negotiable = u.pathname === "/" || u.pathname === "/terms" || Boolean(deepMatch);
        const readStateAndName = (seg: string) => {
          let statePayload: any = null;
          let nameLookup: { status?: number; body?: any } | null = null;
          try {
            const stateReply = registryRoute(engine, { method: "GET", path: "/v1/state", query: {}, requestId }, options.routes);
            if (stateReply.status === 200) statePayload = JSON.parse(stateReply.jsonText);
          } catch {}
          try {
            const nameReply = registryRoute(engine, { method: "GET", path: "/v1/names/" + encodeURIComponent(seg), query: {}, requestId }, options.routes);
            nameLookup = { status: nameReply.status, body: JSON.parse(nameReply.jsonText) };
          } catch {}
          return { statePayload, nameLookup };
        };
        if (negotiable && prefersMarkdown(typeof req.headers.accept === "string" ? req.headers.accept : null)) {
          let md: string;
          if (u.pathname === "/") md = renderHomeMarkdown();
          else if (u.pathname === "/terms") md = renderTermsMarkdown();
          else {
            const segment = decodeUrlSegmentSafe(deepMatch![2]!);
            const { statePayload, nameLookup } = readStateAndName(segment);
            md = deepMatch![1] === "d"
              ? buildDomainMarkdownFromState(segment, statePayload, nameLookup)
              : buildOwnerMarkdownFromState(segment, statePayload, nameLookup);
          }
          res.setHeader("content-type", "text/markdown; charset=utf-8");
          res.setHeader("vary", "Accept");
          res.setHeader("x-markdown-tokens", String(estimateMarkdownTokens(md)));
          res.setHeader("link", AGENT_LINK_HEADER);
          res.setHeader("access-control-allow-origin", "*");
          return void res.end(req.method === "HEAD" ? undefined : md);
        }
        res.setHeader("access-control-allow-origin", "*");
        const assetPath = deepMatch ? "/" : u.pathname;
        if (files[assetPath]) {
          const [path, type] = files[assetPath]!;
          res.setHeader("content-type", type);
          if (type.startsWith("text/html")) {
            res.removeHeader("access-control-allow-origin");
            if (negotiable) {
              res.setHeader("link", AGENT_LINK_HEADER);
              res.setHeader("vary", "Accept");
            }
          }
          if (path === DOMAIN_FONT_FILE) res.setHeader("cache-control", IMMUTABLE_FONT_CACHE);
          if (req.method === "HEAD") return void res.end();
          const rawBuf = readFileSync(new URL("../../reference-web/" + path, import.meta.url));
          if (type.startsWith("text/html") && negotiable) {
            const publicOrigin = options.publicUrl || API_ORIGIN;
            let spec;
            if (u.pathname === "/" || u.pathname === "/terms") {
              let statePayload: any = null;
              if (u.pathname === "/") {
                try {
                  const stateReply = registryRoute(engine, { method: "GET", path: "/v1/state", query: {}, requestId }, options.routes);
                  if (stateReply.status === 200) statePayload = JSON.parse(stateReply.jsonText);
                } catch {}
              }
              const tabSlug = u.pathname === "/" ? parseSiteTabView(u.searchParams) : null;
              const poolSlug = u.pathname === "/" && tabSlug === "leaderboard" ? parsePrizePoolSlug(u.searchParams.get("pool")) : null;
              spec =
                u.pathname === "/terms"
                  ? buildSiteOgPreview("terms", null, publicOrigin)
                  : poolSlug
                    ? buildPrizePoolOgPreview(poolSlug, statePayload, null, publicOrigin)
                    : tabSlug
                      ? buildSiteTabOgPreview(tabSlug, statePayload, null, publicOrigin)
                      : buildSiteOgPreview("home", statePayload, publicOrigin);
            } else {
              const segment = decodeUrlSegmentSafe(deepMatch![2]!);
              const { statePayload, nameLookup } = readStateAndName(segment);
              spec = deepMatch![1] === "d"
                ? buildDomainOgPreview(segment, statePayload, nameLookup, null, publicOrigin)
                : buildOwnerOgPreview(segment, statePayload, nameLookup, null, publicOrigin);
            }
            if (spec.notFound) res.statusCode = 404;
            return void res.end(injectOgMetaIntoHtml(rawBuf.toString("utf8"), spec));
          }
          return void res.end(rawBuf);
        }
        if (req.method === "HEAD") return send(405, { code: "METHOD_NOT_ALLOWED" });
        const reply = registryRoute(engine, {method:"GET",path:u.pathname,query:Object.fromEntries(u.searchParams),requestId},options.routes);
        return send(reply.status,JSON.parse(reply.jsonText));
      }
      if (req.method === "POST" && (u.pathname === "/v1/intents" || u.pathname === "/v1/intents/preview")) {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        need(
          !req.headers.origin && !req.headers["sec-fetch-site"],
          "BROWSER_WRITES_DISABLED",
        );
        need(
          req.headers["content-type"] === "application/json",
          "CONTENT_TYPE",
        );
        need(!req.headers["content-encoding"], "ENCODING");
        const length = req.headers["content-length"];
        if (length)
          need(
            /^[0-9]+$/.test(length) && Number(length) <= 65536,
            "BODY_TOO_LARGE",
          );
        let bytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          bytes += chunk.length;
          need(bytes <= 65536, "BODY_TOO_LARGE");
          chunks.push(chunk);
        }
        need(bytes > 0, "EMPTY_BODY");
        const body = new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(chunks),
        );
        const reply = registryRoute(engine,{method:"POST",path:u.pathname,query:{},packet:body,requestId},options.routes);
        return send(reply.status,JSON.parse(reply.jsonText));
      }
      return send(405, { code: "METHOD_NOT_ALLOWED" });
    } catch (e) {
      const code = e instanceof Fault ? e.code : "INVALID_REQUEST";
      if (!res.headersSent)
        send(
          code === "BODY_TOO_LARGE"
            ? 413
            : code === "DURABILITY_UNKNOWN_RESTART_AND_QUERY"
              ? 503
              : 400,
          {
            code,
            accepted:
              code === "DURABILITY_UNKNOWN_RESTART_AND_QUERY"
                ? "unknown"
                : false,
          },
        );
      else res.end();
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  need(address && typeof address === "object");
  const urlHost =
    bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
  const url = "http://" + urlHost + ":" + address.port;
  let closing: Promise<void> | undefined;
  return {
    server,
    url,
    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      })),
  };
}
