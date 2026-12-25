import { searchLog } from "./search-log.js";
import { backupCommittedProfile, handleDomainAvatarGet, handleMediaGet, handleMediaUpload } from "./profiles-storage.js";
import { handleTreasuryRequest } from "./treasury.js";
import { parseAccountBatchQueryParam, parseIncludeNamesFlag } from "../src/account-lookup.js";
import { parseActivityQuery } from "../src/activity.js";
import { handleFeedbackCaptcha, handleFeedbackChallenge, handleFeedbackSubmit } from "./feedback.js";
import { handleTermsAgree, handleTermsInfo, handleTermsStatus } from "./terms.js";
import { UI_SECURITY, secureUiResponse } from "../src/ui-policy.js";
import { discoveryDocument } from "../src/discovery.js";
import { handleAgentReadinessStatic, handleNegotiablePage, readEscrowSnapshot } from "./agent-readiness-http.js";
import { handleOgImageRequest, warmOgImage } from "./og-http.js";
import {mcpHttp} from "./mcp-http.js";
import { correlationId, errorReply, envelopeResponse } from '../src/errors.js';
import { escrowHttp, type EscrowHttpErrorInfo } from "./escrow-http.js";
import { prizePoolsHttp, type PrizePoolHttpErrorInfo } from "./prize-pools.js";
import { Fault, need, parseJSON } from "../src/core.js";
import { parseRestoreInput, RESTORE_INPUT_LIMIT } from "./restore-input.js";
import { SINGLETON } from "./registry.js";
import { networkStatusMonitor } from "./network-status.js";
import { BackupKind, RETENTION_DAYS, backupObjectKey, kindForCron } from "./backup-codec.js";
export { PoaRegistry } from "./registry.js";

const SECURITY: Record<string, string> = { "cache-control": "no-store", ...UI_SECURITY };
let cachedTreasuryAddrs: {
  key: string;
  value: { escrow: string | null; treasury: string | null };
} | null = null;
function json(status: number, body: unknown, read = false): Response {
  return Response.json(body, { status, headers: { ...SECURITY, ...(read ? { "access-control-allow-origin": "*" } : {}) } });
}
async function readPacket(request: Request): Promise<unknown> {
  need(!request.headers.has("origin") && !request.headers.has("sec-fetch-site"), "BROWSER_WRITES_DISABLED");
  need(request.headers.get("content-type") === "application/json", "CONTENT_TYPE");
  need(!request.headers.has("content-encoding"), "ENCODING");
  const length = request.headers.get("content-length");
  if (length !== null) need(/^[0-9]+$/.test(length) && Number(length) <= 65536, "BODY_TOO_LARGE");
  const reader = request.body?.getReader();
  need(reader, "EMPTY_BODY");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); throw new Fault("BODY_TOO_LARGE"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  return parseJSON(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
const RESTORE_TARGET = /^restore-[a-z0-9-]{1,48}$/;
async function readLimited(request: Request, limit: number): Promise<string> {
  const reader = request.body?.getReader(); need(reader, "EMPTY_BODY");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Fault("BODY_TOO_LARGE"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, expected].map((v) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))));
  const x = new Uint8Array(a!), y = new Uint8Array(b!); let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
export interface BackupResult { key: string; size: number; sha256: string; sequence: number; stateHash: string; createdAt: string; kind: BackupKind; created: boolean; }
/** Export the live registry and write one immutable, checksummed object to the private R2 bucket. */
export async function runBackup(env: Env, kind: BackupKind): Promise<BackupResult> {
  const stub = env.REGISTRY.getByName(SINGLETON);
  let result: BackupResult;
  if (typeof (stub as { writeBackupToR2?: unknown }).writeBackupToR2 === "function") {
    // Stream directly from PoaRegistry to R2 so multi-MB backup JSON never crosses JSRPC structured clone.
    result = await stub.writeBackupToR2(kind);
  } else {
    const exp = await stub.exportBackup(kind);
    const key = backupObjectKey(kind, exp.createdAt, exp.sequence, exp.sha256);
    const existing = await env.BACKUPS.head(key);
    if (!existing) {
      await env.BACKUPS.put(key, exp.bodyText, {
        sha256: exp.sha256,
        httpMetadata: { contentType: "application/json" },
        customMetadata: { format: "poadomains-registry-backup/v1", kind, sha256: exp.sha256, sequence: String(exp.sequence),
          stateHash: exp.stateHash, createdAt: exp.createdAt, retentionDays: String(RETENTION_DAYS[kind]) },
      });
    }
    result = { key, size: exp.size, sha256: exp.sha256, sequence: exp.sequence, stateHash: exp.stateHash, createdAt: exp.createdAt, kind, created: !existing };
  }
  // Small pointer for operators (metadata only, no registry contents or secrets).
  await env.BACKUPS.put(`v1/latest-${kind}.json`, JSON.stringify(result), { httpMetadata: { contentType: "application/json" } });
  console.log(JSON.stringify({ event: "registry-backup", ...result }));
  return result;
}
async function admin(request: Request, env: Env, u: URL): Promise<Response> {
  if (request.method !== "POST") return json(405, { code: "METHOD_NOT_ALLOWED" });
  need(!request.headers.has("origin") && !request.headers.has("sec-fetch-site"), "BROWSER_WRITES_DISABLED");
  if (u.pathname === "/v1/admin/escrow") {
    const expected = env.ESCROW_ADMIN_TOKEN ?? "", auth = request.headers.get("authorization") ?? "";
    if (String(env.POA_ESCROW_ENABLED) !== "true" || expected.length < 32 || !auth.startsWith("Bearer ") || !(await tokenMatches(auth.slice(7), expected)))
      return json(404, { code: "NOT_FOUND" });
    need(u.search === "", "QUERY_NOT_ALLOWED");
    // The strict parser returns null-prototype records, which workerd RPC cannot
    // clone. Keep duplicate/key validation at HTTP ingress, then transport JSON
    // bytes to the DO exactly like the other signed-command RPC boundaries.
    const packetText = JSON.stringify(await readPacket(request));
    const reply = await env.REGISTRY.getByName(SINGLETON).escrowAdmin(packetText);
    return new Response(reply.jsonText, { status: reply.status, headers: { ...SECURITY, "content-type": "application/json" } });
  }
  if (u.pathname === "/v1/admin/coupons") {
    const expected = env.ESCROW_ADMIN_TOKEN ?? "", auth = request.headers.get("authorization") ?? "";
    if (expected.length < 32 || !auth.startsWith("Bearer ") || !(await tokenMatches(auth.slice(7), expected)))
      return json(404, { code: "NOT_FOUND" });
    need(u.search === "", "QUERY_NOT_ALLOWED");
    const packetText = JSON.stringify(await readPacket(request));
    const reply = await env.REGISTRY.getByName(SINGLETON).couponAdmin(packetText);
    return new Response(reply.jsonText, { status: reply.status, headers: { ...SECURITY, "content-type": "application/json" } });
  }
  if (u.pathname === "/v1/admin/backup") {
    const expected = env.BACKUP_ADMIN_TOKEN ?? "";
    const auth = request.headers.get("authorization") ?? "";
    if (expected.length < 32 || !auth.startsWith("Bearer ") || !(await tokenMatches(auth.slice(7), expected)))
      return json(404, { code: "NOT_FOUND" });
    need(u.search === "", "QUERY_NOT_ALLOWED");
    return json(200, await runBackup(env, "manual"));
  }
  if (u.pathname === "/v1/admin/restore") {
    const host = u.hostname.toLowerCase();
    if (env.BACKUP_RESTORE_ENABLED !== "local-only" || (host !== "127.0.0.1" && host !== "localhost")) return json(404, { code: "NOT_FOUND" });
    const target = u.searchParams.get("target") ?? "";
    need(RESTORE_TARGET.test(target) && target !== SINGLETON, "RESTORE_TARGET");
    need(request.headers.get("content-type") === "application/json", "CONTENT_TYPE");
    need(!request.headers.has("content-encoding"), "ENCODING");
    const body = parseRestoreInput(await readLimited(request, RESTORE_INPUT_LIMIT));
    const result = await env.REGISTRY.getByName(target).restoreBackup(body.backup, body.keys, body.escrow as import("./registry.js").EscrowExport | undefined);
    return json(200, { target, ...result });
  }
  return json(404, { code: "NOT_FOUND" });
}
const gateway = {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runBackup(env, kindForCron(controller.cron)).then(() => undefined, (error: unknown) => {
      const code = error instanceof Error && /^[A-Z0-9_]{1,64}$/.test(error.message) ? error.message : "BACKUP_FAILED";
      console.error(JSON.stringify({ event: "registry-backup-failed", cron: controller.cron, code }));
      throw error;
    }));
  },
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const requestId=correlationId(request.headers.get("x-request-id"));
    const fail=(status:number,body:unknown)=>{const reply=errorReply(status,body,requestId);const r=json(reply.status,reply.body);if(reply.body.code==="NETWORK_HELD"||reply.body.code==="NETWORK_HOLD")r.headers.set("retry-after","30");return r;};
    let submitting = false, dispatched = false;
    try {
      need(request.url.length <= 8192, "URL_SIZE");
      const u = new URL(request.url);
      need((u.pathname + u.search).length <= 4096, "URL_SIZE");
      const host = u.hostname.toLowerCase();
      need(host === "localhost" || host === "127.0.0.1" || host === env.BACKEND_HOST || host === "poadomains.link" ||
        host === new URL(env.PUBLIC_EXPLORER_URL).hostname, "HOST");

      const discovery=discoveryDocument(u.pathname);
      if(discovery){if(request.method!=="GET"&&request.method!=="HEAD")return fail(405,{code:"METHOD_NOT_ALLOWED"});return new Response(request.method==="HEAD"?null:discovery.text,{headers:{...SECURITY,"content-type":discovery.type,"access-control-allow-origin":"*"}});}
      const readPublicState = async () => {
        const stub = env.REGISTRY.getByName(SINGLETON);
        if (typeof (stub as { fetch?: unknown }).fetch === "function") {
          const res = await stub.fetch(new Request("https://registry.internal/v1/state", { method: "GET", headers: { "x-request-id": requestId } }));
          return res.status === 200 ? await res.json() : null;
        }
        const reply = await stub.handle({ method: "GET", path: "/v1/state", query: {}, requestId });
        return reply.status === 200 ? JSON.parse(reply.jsonText) : null;
      };
      const readSitemapNames = async () => {
        const stub = env.REGISTRY.getByName(SINGLETON);
        if (typeof (stub as { fetch?: unknown }).fetch !== "function") return null;
        try {
          const res = await stub.fetch(new Request("https://registry.internal/v1/sitemap-names", { method: "GET", headers: { "x-request-id": requestId } }));
          if (res.status !== 200) return null;
          const data = await res.json() as { names?: unknown };
          return Array.isArray(data?.names) ? data.names.filter((n): n is string => typeof n === "string") : null;
        } catch {
          return null;
        }
      };
      const agentStatic = await handleAgentReadinessStatic(request, u, {
        security: SECURITY,
        fail,
        readState: readPublicState,
        readSitemapNames,
      });
      if (agentStatic) return agentStatic;
      if(u.pathname === "/v1/search-log") return searchLog(request,env);
      if(u.pathname === "/v1/media/upload") return handleMediaUpload(request,env,undefined,undefined,ctx);
      // GET/HEAD /v1/accounts (batch via ?q=id1,id2,...) and GET/HEAD /v1/accounts/:query
      if (u.pathname === "/v1/accounts" || u.pathname.startsWith("/v1/accounts/")) {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const keys = [...u.searchParams.keys()];
        need(new Set(keys).size === keys.length, "DUPLICATE_QUERY");
        const publicOrigin = env.PUBLIC_EXPLORER_URL || u.origin;
        const accountHeaders = {
          ...SECURITY,
          "cache-control": "public, max-age=15, stale-while-revalidate=45",
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        };
        const stub = env.REGISTRY.getByName(SINGLETON);
        const sendAccountReply = async (reply: { status: number; jsonText: string }) => {
          const out = await envelopeResponse(
            new Response(reply.jsonText, {
              status: reply.status,
              headers: reply.status >= 400 ? { ...SECURITY, "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" } : accountHeaders,
            }),
            requestId,
          );
          return request.method === "HEAD" ? new Response(null, { status: out.status, headers: out.headers }) : out;
        };
        if (u.pathname === "/v1/accounts") {
          need(keys.every((k) => k === "q" || k === "includeNames"), "QUERY_NOT_ALLOWED");
          const queries = parseAccountBatchQueryParam(u.searchParams.get("q"));
          const includeNames = parseIncludeNamesFlag(u.searchParams.get("includeNames"));
          dispatched = true;
          return sendAccountReply(await stub.accountLookupBatch(queries, includeNames, undefined, publicOrigin, requestId));
        }
        const rawSeg = u.pathname.slice("/v1/accounts/".length);
        if (!rawSeg || rawSeg.includes("/")) return fail(404, { code: "NOT_FOUND" });
        need(keys.every((k) => k === "includeNames"), "QUERY_NOT_ALLOWED");
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawSeg);
        } catch {
          return fail(400, { code: "NAME" });
        }
        const includeNames = parseIncludeNamesFlag(u.searchParams.get("includeNames"));
        dispatched = true;
        return sendAccountReply(await stub.accountLookup(decoded, includeNames, publicOrigin, requestId));
      }
      // GET/HEAD /v1/media/account/:query
      if (u.pathname.startsWith("/v1/media/account/")) {
        const rawQuery = u.pathname.slice("/v1/media/account/".length);
        const stub = env.REGISTRY.getByName(SINGLETON);
        return handleDomainAvatarGet(request, env, rawQuery, async (querySeg, reqId) => {
          const reply = await stub.accountAvatarDeed(querySeg, reqId);
          const parsed = JSON.parse(reply.jsonText);
          return reply.status >= 400 ? { status: reply.status, code: parsed?.code } : { status: 200, deed: parsed?.deed };
        }, undefined, ctx);
      }
      // GET/HEAD /v1/media/domain/:name
      if(u.pathname.startsWith("/v1/media/domain/")) {
        const rawName = u.pathname.slice("/v1/media/domain/".length);
        const stub = env.REGISTRY.getByName(SINGLETON);
        return handleDomainAvatarGet(request, env, rawName, async (nameSeg, reqId) => {
          const reply =
            typeof (stub as { domainAvatarDeed?: unknown }).domainAvatarDeed === "function"
              ? await stub.domainAvatarDeed(nameSeg, reqId)
              : await stub.handle({ method: "GET", path: "/v1/names/" + nameSeg, query: {}, requestId: reqId });
          const parsed = JSON.parse(reply.jsonText);
          return reply.status >= 400 ? { status: reply.status, code: parsed?.code } : { status: 200, deed: parsed?.deed };
        }, undefined, ctx);
      }
      // GET/HEAD /v1/media/:cid
      if(u.pathname.startsWith("/v1/media/")) return handleMediaGet(request,env,u.pathname.slice("/v1/media/".length),ctx);
      if(u.pathname === "/v1/treasury") {
        const stub = env.REGISTRY.getByName(SINGLETON);
        const cacheKey = `${String(env.POA_ESCROW_ENABLED) === "true"}|${env.POA_ESCROW_ADDRESS ?? ""}`;
        return handleTreasuryRequest(request, env, async () => {
          if (cachedTreasuryAddrs && cachedTreasuryAddrs.key === cacheKey) return cachedTreasuryAddrs.value;
          const addrs = await stub.treasuryAddresses();
          const plain = { escrow: addrs.escrow, treasury: addrs.treasury };
          if (plain.treasury || plain.escrow) cachedTreasuryAddrs = { key: cacheKey, value: plain };
          return plain;
        });
      }
      if(u.pathname === "/v1/page-preview") {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const keys = [...u.searchParams.keys()];
        need(new Set(keys).size === keys.length, "DUPLICATE_QUERY");
        need(keys.every((k) => k === "kind" || k === "name"), "QUERY_NOT_ALLOWED");
        const kind = u.searchParams.get("kind") ?? "";
        const name = u.searchParams.get("name") ?? "";
        need(kind === "site" || kind === "d" || kind === "p", "QUERY_NOT_ALLOWED");
        if (request.method === "HEAD") {
          return new Response(null, { status: 200, headers: { ...SECURITY, "content-type": "application/json", "access-control-allow-origin": "*" } });
        }
        const reply = await env.REGISTRY.getByName(SINGLETON).pagePreview(kind, name);
        return new Response(reply.jsonText, {
          status: reply.status,
          headers: { ...SECURITY, "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" },
        });
      }
      if(u.pathname === "/v1/activity") {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const opts = parseActivityQuery(Object.fromEntries(u.searchParams.entries()));
        if (request.method === "HEAD") {
          return new Response(null, { status: 200, headers: { ...SECURITY, "content-type": "application/json", "access-control-allow-origin": "*" } });
        }
        const reply = await env.REGISTRY.getByName(SINGLETON).activityFeed(opts, u.origin);
        return new Response(reply.jsonText, {
          status: reply.status,
          headers: { ...SECURITY, "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" },
        });
      }
      if(u.pathname === "/v1/terms" || u.pathname === "/v1/terms/status" || u.pathname === "/v1/terms/agree") {
        if (u.pathname === "/v1/terms") return handleTermsInfo(request, env);
        const stub = env.REGISTRY.getByName(SINGLETON);
        const termsStore = {
          getTermsAgreement: (actor: string, termsVersion: string) => stub.getTermsAgreement(actor, termsVersion),
          recordTermsAgreement: (row: Parameters<typeof stub.recordTermsAgreement>[0]) => stub.recordTermsAgreement(row),
        };
        if (u.pathname === "/v1/terms/status") return handleTermsStatus(request, env, termsStore);
        return handleTermsAgree(request, env, termsStore);
      }
      // GET/HEAD /v1/feedback/captcha/:id
      if(u.pathname === "/v1/feedback/challenge" || u.pathname.startsWith("/v1/feedback/captcha/") || u.pathname === "/v1/feedback") {
        const stub = env.REGISTRY.getByName(SINGLETON);
        const feedbackStore = {
          createFeedbackChallenge: (row: Parameters<typeof stub.createFeedbackChallenge>[0]) => stub.createFeedbackChallenge(row),
          getFeedbackChallengeMeta: (id: string, now: number) => stub.getFeedbackChallengeMeta(id, now),
          consumeFeedbackChallenge: (input: Parameters<typeof stub.consumeFeedbackChallenge>[0]) => stub.consumeFeedbackChallenge(input),
        };
        if (u.pathname === "/v1/feedback/challenge") return handleFeedbackChallenge(request, env, feedbackStore);
        if (u.pathname.startsWith("/v1/feedback/captcha/")) return handleFeedbackCaptcha(request, env, feedbackStore, u.pathname.slice("/v1/feedback/captcha/".length));
        return handleFeedbackSubmit(request, env, feedbackStore);
      }
      if(u.pathname === "/mcp") return mcpHttp(request,env,ctx);

      // Public read-only coupon eligibility & campaign summary endpoints.
      if (u.pathname === "/v1/coupons/summary") {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        need(u.search === "", "QUERY_NOT_ALLOWED");
        const summary = await env.REGISTRY.getByName(SINGLETON).couponSummary();
        return json(200, summary, true);
      }
      if (u.pathname === "/v1/coupons/eligibility") {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const keys = [...u.searchParams.keys()];
        need(new Set(keys).size === keys.length, "DUPLICATE_QUERY");
        need(keys.every((k) => k === "address"), "QUERY_NOT_ALLOWED");
        const addr = u.searchParams.get("address") ?? "";
        const reply = await env.REGISTRY.getByName(SINGLETON).couponEligibility(addr);
        return envelopeResponse(
          new Response(reply.jsonText, {
            status: reply.status,
            headers: { ...SECURITY, "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" },
          }),
          requestId,
        );
      }

      // Same-origin network status: Worker probes minepoa.com; browser never needs a PoA key.
      if (u.pathname === "/v1/network-status") {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const stub = env.REGISTRY.getByName(SINGLETON);
        const status = await networkStatusMonitor.getStatus({
          shared: { load: async () => await stub.lastNetworkStatus(), save: async (at, value) => { await stub.saveNetworkStatus(at, value); } },
          waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined,
        });
        return json(200, status, true);
      }

      if (u.pathname !== "/healthz" && !u.pathname.startsWith("/v1/")) {
        const readName = async (encoded: string) => {
          const reply = await env.REGISTRY.getByName(SINGLETON).handle({ method: "GET", path: "/v1/names/" + encoded, query: {}, requestId });
          return { status: reply.status, body: JSON.parse(reply.jsonText) };
        };
        const readEscrowAll = async () => {
          if (String(env.POA_ESCROW_ENABLED) !== "true") return null;
          const toItems = async (res: Response) => {
            if (res.status !== 200) return [];
            const data: any = await res.json();
            return Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
          };
          const [mRes, sRes] = await Promise.all([
            escrowHttp(new Request(new URL("/v1/escrow/market", u.origin), { method: "GET" }), env, () => env.REGISTRY.getByName(SINGLETON)),
            escrowHttp(new Request(new URL("/v1/escrow/subnames", u.origin), { method: "GET" }), env, () => env.REGISTRY.getByName(SINGLETON)),
          ]);
          return { market: await toItems(mRes), subnames: await toItems(sRes) };
        };
        const readMediaByCid = async (cid: string) => {
          const res = await handleMediaGet(
            new Request(new URL("/v1/media/" + encodeURIComponent(cid) + "?w=512", u.origin), { method: "GET" }),
            env,
            cid,
            ctx,
          );
          if (res.status >= 500) throw new Error(`MEDIA_HTTP_${res.status}`);
          if (res.status !== 200) return null;
          const contentType = res.headers.get("content-type") ?? "";
          if (!/^image\/(?:png|jpe?g|gif|webp)\b/i.test(contentType)) return null;
          return { contentType, bytes: new Uint8Array(await res.arrayBuffer()) };
        };
        const readDomainAvatar = async (encoded: string) => {
          const stub = env.REGISTRY.getByName(SINGLETON);
          const res = await handleDomainAvatarGet(
            new Request(new URL("/v1/media/domain/" + encoded + "?w=512", u.origin), { method: "GET" }),
            env,
            encoded,
            async (nameSeg, reqId) => {
              const reply =
                typeof (stub as { domainAvatarDeed?: unknown }).domainAvatarDeed === "function"
                  ? await stub.domainAvatarDeed(nameSeg, reqId)
                  : await stub.handle({ method: "GET", path: "/v1/names/" + nameSeg, query: {}, requestId: reqId });
              const parsed = JSON.parse(reply.jsonText);
              return reply.status >= 400 ? { status: reply.status, code: parsed?.code } : { status: 200, deed: parsed?.deed };
            },
            undefined,
            ctx,
          );
          if (res.status >= 500) throw new Error(`MEDIA_HTTP_${res.status}`);
          if (res.status !== 200) return null;
          const contentType = res.headers.get("content-type") ?? "";
          if (!/^image\/(?:png|jpe?g|gif|webp)\b/i.test(contentType)) return null;
          return { contentType, bytes: new Uint8Array(await res.arrayBuffer()) };
        };
        const readPagePreview = async (kind: "site" | "d" | "p", segment?: string) => {
          const stub = env.REGISTRY.getByName(SINGLETON);
          if (typeof (stub as { pagePreview?: unknown }).pagePreview !== "function") return null;
          const reply = await stub.pagePreview(kind, segment ?? "");
          if (reply.status >= 500) return { __previewError: true };
          return reply.status === 200 ? JSON.parse(reply.jsonText) : null;
        };
        const readPrizePools = async () => {
          const stub = env.REGISTRY.getByName(SINGLETON) as {
            prizePoolsRead?: (path: string, query: Record<string, string>) => Promise<unknown>;
          };
          if (typeof stub.prizePoolsRead !== "function") return null;
          return await stub.prizePoolsRead("", {}).catch(() => null);
        };
        const ogDeps = {
          security: SECURITY,
          fail,
          publicOrigin: env.PUBLIC_EXPLORER_URL,
          readState: readPublicState,
          readName,
          readEscrow: readEscrowAll,
          readPrizePools,
          readPagePreview,
          readMediaByCid,
          readDomainAvatar,
          fetchEmoji: host === "localhost" || host === "127.0.0.1" ? null : fetch,
          ctx,
        };
        if (u.pathname.startsWith("/og/")) {
          const ogRes = await handleOgImageRequest(request, u, ogDeps);
          if (ogRes) return ogRes;
        }
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const pageRes = await handleNegotiablePage(request, u, {
          security: SECURITY,
          fetchAsset: (req) => env.ASSETS.fetch(req),
          readState: readPublicState,
          readName,
          readEscrow: (segment, kind) =>
            readEscrowSnapshot(
              String(env.POA_ESCROW_ENABLED) === "true",
              u.origin,
              segment,
              kind,
              (req) => escrowHttp(req, env, () => env.REGISTRY.getByName(SINGLETON)),
            ),
          readEscrowAll,
          readPrizePools,
          readPagePreview,
          publicOrigin: env.PUBLIC_EXPLORER_URL,
          onOgSpec: (spec) => {
            if (ctx?.waitUntil) ctx.waitUntil(warmOgImage(spec, ogDeps));
          },
        });
        return pageRes ?? env.ASSETS.fetch(request);
      }
      if (u.pathname === "/v1/prize-pools" || u.pathname.startsWith("/v1/prize-pools/")) {
        dispatched = true;
        let lastError: PrizePoolHttpErrorInfo | null = null;
        const res = await envelopeResponse(
          await prizePoolsHttp(request, env, () => env.REGISTRY.getByName(SINGLETON), {
            onError: (info) => { lastError = info; },
          }),
          requestId,
        );
        if (res.status >= 400) {
          let code: string | null = null;
          try {
            const body = await res.clone().json() as { code?: unknown };
            if (typeof body?.code === "string") code = body.code;
          } catch {}
          const diag = lastError as PrizePoolHttpErrorInfo | null;
          if (res.status >= 500) {
            console.error(JSON.stringify({
              event: "prize-pools-http-error",
              part: diag?.part ?? u.pathname,
              status: res.status,
              code,
              requestId,
              ...(diag ? {
                dispatched: diag.dispatched,
                readingRpc: diag.readingRpc,
                retried: diag.retried,
                errorName: diag.errorName,
                ...(diag.errorCode ? { errorCode: diag.errorCode } : {}),
                ...(diag.errorMessage ? { errorMessage: diag.errorMessage } : {}),
                ...(diag.httpStatus !== undefined ? { httpStatus: diag.httpStatus } : {}),
              } : {}),
            }));
          } else {
            console.warn(JSON.stringify({
              event: "prize-pools-http-reject",
              part: diag?.part ?? u.pathname,
              status: res.status,
              code,
              requestId,
            }));
          }
        }
        return res;
      }
      if (u.pathname.startsWith("/v1/escrow/")) {
        const part=u.pathname.slice("/v1/escrow/".length);
        if(String(env.POA_ESCROW_ENABLED)!=="true"&&["capabilities","market","domain","subnames","intent","withdraw","command","account"].includes(part)&&!(part==="capabilities"&&request.method==="GET"))
          return fail(503,{code:"ESCROW_DISABLED",accepted:false});
        dispatched = true;
        let lastError: EscrowHttpErrorInfo | null = null;
        const res = await envelopeResponse(
          await escrowHttp(request, env, () => env.REGISTRY.getByName(SINGLETON), (info) => { lastError = info; }),
          requestId,
        );
        if (res.status >= 400) {
          let code: string | null = null;
          let registryCode: string | null = null;
          try {
            const body = await res.clone().json() as { code?: unknown; registryCode?: unknown };
            if (typeof body?.code === "string") code = body.code;
            if (typeof body?.registryCode === "string") registryCode = body.registryCode;
          } catch {}
          if (res.status >= 500) {
            const diag = lastError as EscrowHttpErrorInfo | null;
            console.error(JSON.stringify({
              event: "escrow-http-error",
              part,
              status: res.status,
              code,
              requestId,
              ...(diag ? {
                dispatched: diag.dispatched,
                readingRpc: diag.readingRpc,
                parsed: diag.parsed,
                errorName: diag.errorName,
                ...(diag.errorCode ? { errorCode: diag.errorCode } : {}),
                ...(diag.errorMessage ? { errorMessage: diag.errorMessage } : {}),
                ...(diag.httpStatus !== undefined ? { httpStatus: diag.httpStatus } : {}),
              } : {}),
            }));
          } else {
            console.warn(JSON.stringify({ event: "escrow-http-reject", part, status: res.status, code, ...(registryCode ? { registryCode } : {}), requestId }));
          }
        }
        return res;
      }
      if (u.pathname.startsWith("/v1/admin/")) return envelopeResponse(await admin(request, env, u),requestId);
      const isStreamReadPath =
        u.pathname === "/v1/state" ||
        u.pathname === "/v1/ui-state" ||
        u.pathname === "/v1/stats" ||
        u.pathname === "/v1/sitemap-names" ||
        /^\/v1\/names\/[^/]+\/subdomains$/.test(u.pathname);
      if (isStreamReadPath) {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, { code: "METHOD_NOT_ALLOWED" });
        const stub = env.REGISTRY.getByName(SINGLETON);
        if (typeof (stub as { fetch?: unknown }).fetch === "function") {
          dispatched = true;
          const doRes = await stub.fetch(
            new Request("https://registry.internal" + u.pathname + u.search, {
              method: request.method,
              headers: { "x-request-id": requestId },
            }),
          );
          const outHeaders = new Headers({
            ...SECURITY,
            "content-type": doRes.headers.get("content-type") || "application/json; charset=utf-8",
            "access-control-allow-origin": "*",
          });
          const len = doRes.headers.get("content-length");
          if (len) outHeaders.set("content-length", len);
          const streamed = new Response(request.method === "HEAD" ? null : doRes.body, {
            status: doRes.status,
            headers: outHeaders,
          });
          return doRes.status >= 400 ? envelopeResponse(streamed, requestId) : streamed;
        }
        if (u.pathname !== "/v1/state") return fail(404, { code: "NOT_FOUND" });
      }
      if (request.method !== "GET" && !(request.method === "POST" && (u.pathname === "/v1/intents" || u.pathname === "/v1/intents/preview"))) return fail(405, { code: "METHOD_NOT_ALLOWED" });

      // Hold state-changing writes while the public PoA network is Down (2 consecutive failures).
      if (request.method === "POST" && u.pathname === "/v1/intents") {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        const net = networkStatusMonitor.peekStatus();
        if (net.hold) {
          return fail(503, {
            code: "NETWORK_HELD",
            accepted: false,
            hold: true,
            level: net.level,
            message: net.message,
            livePoA: false,
          });
        }
      }

      if(request.method === "POST") need(u.search === "", "QUERY_NOT_ALLOWED");
      if (request.method === "GET" && u.pathname === "/v1/quote" && !u.searchParams.has("action")) {
        const keys = [...u.searchParams.keys()];
        need(new Set(keys).size === keys.length, "DUPLICATE_QUERY");
        const query = Object.fromEntries(u.searchParams);
        dispatched = true;
        const stub = env.REGISTRY.getByName(SINGLETON);
        const net = networkStatusMonitor.peekStatus();
        const reply =
          typeof (stub as { liveQuote?: unknown }).liveQuote === "function"
            ? await stub.liveQuote(query, { networkHold: net.hold, networkHoldReason: net.message }, requestId)
            : await stub.handle({ method: "GET", path: u.pathname, query, requestId });
        return envelopeResponse(
          new Response(reply.jsonText, {
            status: reply.status,
            headers: { ...SECURITY, "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" },
          }),
          requestId,
        );
      }
      const packet = request.method === "POST" ? await readPacket(request) : undefined;
      submitting = request.method === "POST" && u.pathname === "/v1/intents";
      dispatched = true;
      const reply = await env.REGISTRY.getByName(SINGLETON).handle({ method: request.method, path: u.pathname,
        query: Object.fromEntries(u.searchParams), requestId, ...(packet!==undefined ? { packet: JSON.stringify(packet) } : {}) });
      if (submitting && reply.status < 400 && (packet as any)?.body?.action === "setMetadata") {
        const backupTask = backupCommittedProfile(env, packet, JSON.parse(reply.jsonText));
        if (ctx) ctx.waitUntil(backupTask);
        else await backupTask;
      }
      return envelopeResponse(new Response(reply.jsonText, { status: reply.status, headers: { ...SECURITY, "content-type": "application/json; charset=utf-8", ...(request.method === "GET" ? { "access-control-allow-origin": "*" } : {}) } }),requestId);
    } catch (error) {
      if (error instanceof Fault) return fail(error.code === "BODY_TOO_LARGE" ? 413 : 400, { code: error.code, accepted: false });
      if (!dispatched && error instanceof TypeError) return fail(400, { code: "INVALID_REQUEST", accepted: false });
      let path = "/";
      try { path = new URL(request.url).pathname; } catch {}
      console.error(JSON.stringify({
        event: "registry-rpc-error",
        path,
        method: request.method,
        requestId,
        submitting,
        code: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      }));
      if (submitting) return fail(503, { code: "DURABILITY_UNKNOWN_RESTART_AND_QUERY", accepted: "unknown" });
      return fail(503, { code: "REGISTRY_UNAVAILABLE", accepted: false });
    }
  },
} satisfies ExportedHandler<Env>;

// A header-only boundary covers generated API/MCP/escrow/error responses as well as
// Worker-first deep links. Assets served before the Worker use matching _headers.
export default {
  scheduled: gateway.scheduled,
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    return secureUiResponse(await gateway.fetch(request, env, ctx), new URL(request.url));
  },
} satisfies ExportedHandler<Env>;
