/** Public projection only. Never passed to Engine, persistence, escrow or backups. */
import { OWNERSHIP_TOKEN } from "../src/emoji-ownership.js";
import { Engine, POA_ONLY_CLOSED_ACTIONS, poaOnlyRegistry } from "../src/engine.js";
import { COUPON_ROOT_NAME, POA_NEW_NAME_PRICES } from "../src/new-name-prices.js";
import { PUBLIC_VIEW_POLICY } from "../src/api-contract.js";
import { normalizeName } from "../src/names.js";
import { Fault, parseJSON } from "../src/core.js";
import { errorReply } from "../src/errors.js";
import { registryRoute, RegistryCall, RegistryReply, RegistryRouteOptions } from "../src/registry-routes.js";
import { parseLiveQuoteTarget } from "../src/registry-reads.js";
import { PUBLIC_PROTOCOL_DOMAIN_NAMES } from "../src/protocol-domains.js";
import { TREASURY_CRYPTO_AI_AUCTION_NAMES } from "../src/treasury-auctions.js";
import { extractLatestProfile, PROFILE_SCHEMA_V1 } from "../src/profile.js";
import {
  ACCOUNT_BATCH_DEFAULT_MAX_NAMES,
  ACCOUNT_BATCH_MAX,
  ACCOUNT_QUERY_MAX_LEN,
  buildAccountLookupRecord,
  indexAccountLookupItems,
  isAccountPrincipal,
  type AccountLookupBatchResult,
  type AccountLookupRecord,
} from "../src/account-lookup.js";
export const AUDITED_REGISTRY = "4c27c2d05c20f03e3ca1dfe90bb2cea4eb24c57b72a6a5d4074dbf15b6bbbed3";
const protocolDomainSet = new Set<string>([
  ...PUBLIC_PROTOCOL_DOMAIN_NAMES,
  ...TREASURY_CRYPTO_AI_AUCTION_NAMES,
  COUPON_ROOT_NAME,
]);
// Explicit inventory approved for hiding on 2026-11-10. IDs are not record bodies.
export const HIDDEN = {
  "deeds": [
    "f2bf13c7ebf4795d5ed2ed936cc55e432ef85cd353558c2054e38724a69310af",
    "60051831a27f81e737950cefd2e029214a954e6aa45a31237f7cd765e27a7a66",
    "6b21ae296aebc53921272a0d2cef85bdf8b5ef5b013fa5ba8343f6d3012e00ed",
    "1565f901db075890dacc6656802e361bfdce6cbf77010ac1d98a6d622efcb370"
  ],
  "auctions": [
    "f23ad3b1526be897abfd8bfefe92b4fc41772c429f99d4b3b29c4a9ad49b0b85",
    "2e3077a6c5bd7574f0e2e57eb3cbacc0fc9da8d8cc77b863cd69dd000e61e2ff",
    "14aede4789d968b3f16eb560d0e1f80d32e9d50db5535007fa159372acbea59d",
    "73684d7f6494b6f4d7925f191691153658e9553d8edeadba076345a086286b73"
  ],
  "offers": [
    "aad935460fab9b8187efdbf938b5994034c4a01f80b9954fd837191032cb27bf",
    "4737a746c22c9367f20a5fcaec219b58e2a1dd3fb4512b4fa3b30820314cbe14",
    "fa7d1d191a672ad177d866640564d2dac6ab2ceceb4dae78baa41d5afe22f8a9"
  ],
  "receipts": [
    "b584efa28491f84351d0cc7b25e408300386ae44ddf09158cab41f5a4ebc7b51",
    "6012306381d8f9df6ecb42aac936786dc715530da767dee7656a7eea1991bb79",
    "e9ca489f9e9cee1363a6cee0f7843d1f143f80da96873d7f2395692611a34cca",
    "a4736ca83a6d8db77b9f260d5a93d156e16ad5350491ca0f0a7bf504137d894c",
    "62baf7c2f943acf4e27a8d5ed7172bc16e4c3b131b90a37cfd6e205b1b6790fd",
    "c5ebe18b942a67cbf73bdb751d3b903bbb3ba42f2fb1ce8ffe249b30fb21aa12",
    "796ff0102ca73f6984675f5382e879ce4dc4684a8bf6efaa5736cf0913c10381",
    "abba1884c297c50fb3ad7a6909a4cebfb7698061fd5c1ad8e5d23b74dd271294",
    "757db19a6a7fa8dd8bb2a08d73c9fdeafcecc3f2a406ab122f0f8a87cda710e9",
    "ebe9f16fbdb69defc713658d0e9c17d0bdf9f7206e29c4e7821cca4bc958e7e2",
    "ce38482edae3e6ea07f0cceb685da8844246ad4f9ee4d4e41a9bd35b8457bfe5",
    "ad178cb4d1fa3118b3cc21023a3f46c0c5fe553714de4e43aa18ad2352c0b7c9",
    "5d86598d1aa962263bb2b1b62b78d17206d1d853ace170d1e135b9751d4ce539",
    "b3dd828d18f2ea650cb3fe40d563c53deab0d32386c8e85843adb97c496da6fc",
    "63f7548f7f38b2c45ef5ffd0259b5e715e20bf212a43dbc311e3ed97be5cd507",
    "7fe71c20478d788cff02caf2b56febc92d2446ddad3af37e5f8ec1ce2cd6b663"
  ],
  "names": [
    "👩‍🦰",
    "nexus",
    "🌐",
    "🚀🚀",
    "🫪.👩‍🦰",
    "🏃test20261109.nexus"
  ],
  "accounts": [
    "poa1EkE7P9EgiRrUGw9NXiTJ6eGSMCqhgwVGNZQqb82tFBLT",
    "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
    "poa1HhdsEoUsj88sk3FqJrP2TcNmC4NCen2xMU6QXP1vh2EX",
    "poa1FMe2rfdiMPbghwihQbrne98uagyJYZ2tv8mVks7udPxg",
    "poa15CHvGV1fq18ovkcrR2VdZCoEDQANNZTnH3rFuPiGJ1LT",
    "poa1EggzAygVv3KecpT3fCrBVjCMf45TxQkxupe4aeCPkqmE"
  ],
  "requests": [
    "seed-1",
    "seed-2",
    "seed-3",
    "seed-4",
    "seed-5",
    "seed-6",
    "seed-7",
    "seed-8",
    "seed-9",
    "seed-10",
    "seed-11",
    "seed-12",
    "seed-13",
    "seed-14",
    "seed-15",
    "approved-practice-emoji-20261109"
  ]
} as const;
/** Production pricing: everything is POA through POA checkout. Shown on every public registry reply. */
export const POA_PRICING = Object.freeze({
  currency: "POA", decimals: 6, payWith: "POA checkout",
  newNames: Object.freeze({ standard: POA_NEW_NAME_PRICES.standard, premium: POA_NEW_NAME_PRICES.premium }),
  checkout: "/v1/escrow/capabilities", market: "/v1/escrow/market", account: "/v1/escrow/account", command: "/v1/escrow/command",
  closedRegistryActions: POA_ONLY_CLOSED_ACTIONS,
  notice: "🪙 Prices, bids, purchases, resales and refunds are in POA through POA checkout. New names: 100 POA (common) or 1000 POA (premium). Read /v1/escrow/capabilities for live status before paying.",
});
/** Every closed action still answers a quote, but with the POA price and checkout path instead of a signable plan. */
function poaQuote(data: any, e: Engine): any {
  const tier = (()=>{ try { return normalizeName(data.name, e.normalizationMode).tier; } catch { return "standard"; } })();
  return { name: data.name, action: data.action, asset: "POA", currency: "POA", available: data.available,
    ownershipConflict: data.ownershipConflict ?? null, owner: data.owner ?? null,
    poaPrice: data.poaPrice ?? null, tier: tier === "premium" ? "premium" : "standard",
    reserve: null, minimumNextBid: null, price: null, fee: null, requiredMaxTotal: null, expectedVersion: null,
    params: null, requiredInputs: [], blockedBy: "POA_ONLY", payWith: POA_PRICING,
    requiresSignedPreview: true, observedServerTime: data.observedServerTime, registryTime: data.registryTime,
    sequence: data.sequence, stateHash: data.stateHash, finality: data.finality };
}
// UI hint only, not an authorization or privacy boundary. Backend checks remain authoritative.
export function unavailableKey(text: string): string { let n=14695981039346656037n; for(const c of text){n=BigInt.asUintN(64,(n^BigInt(c.codePointAt(0)!))*1099511628211n);} return n.toString(16).padStart(16,"0"); }
function hintNameKey(e: Engine, name: string): string {
 return normalizeName(name,e.normalizationMode).labels.map(l=>l.tokens.map(t=>{
   const token=OWNERSHIP_TOKEN.get(t)??t;
   return token.startsWith("u")?String.fromCodePoint(...token.slice(1).split("-").map(x=>parseInt(x,16))):token.slice(1);
 }).join("\u0001")).join(".");
}
const tokens = new Set<string>([...HIDDEN.deeds,...HIDDEN.auctions,...HIDDEN.offers,...HIDDEN.receipts,...HIDDEN.accounts,...HIDDEN.requests]);
const hiddenDeedSet = new Set<string>(HIDDEN.deeds);
const hiddenReceiptSet = new Set<string>(HIDDEN.receipts);
const nonTreasuryTokens = new Set<string>([...HIDDEN.deeds,...HIDDEN.auctions,...HIDDEN.offers,...HIDDEN.receipts,...HIDDEN.requests]);
function hiddenReference(value: unknown, allowAccount?: string): boolean {
  if (typeof value === "string") {
    if (allowAccount && value === allowAccount) return false;
    return tokens.has(value) || HIDDEN.names.some(n => value === n || value.endsWith("."+n));
  }
  if (Array.isArray(value)) return value.some(v => hiddenReference(v, allowAccount));
  return !!value && typeof value === "object" && Object.entries(value).some(([k,v]) => hiddenReference(k, allowAccount)||hiddenReference(v, allowAccount));
}
function isPublicProtocolDeed(e: Engine, value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const d = value as { id?: unknown; name?: unknown; owner?: unknown };
  return (
    typeof d.id === "string" &&
    !hiddenDeedSet.has(d.id) &&
    typeof d.name === "string" &&
    protocolDomainSet.has(d.name) &&
    d.owner === e.config.treasury &&
    !hiddenReference(d, e.config.treasury)
  );
}
function isPublicProtocolReceipt(
  e: Engine,
  value: unknown,
  deedsMap: Record<string, any> | null,
  treasuryPublic: boolean,
): boolean {
  if (!value || typeof value !== "object") return false;
  const r = value as { intentId?: unknown; signer?: unknown; result?: { name?: unknown; deedId?: unknown } };
  if (typeof r.intentId !== "string" || hiddenReceiptSet.has(r.intentId)) return false;
  if (r.signer !== e.config.treasury) return false;
  if (hiddenReference(r, e.config.treasury)) return false;
  if (typeof r.result?.name === "string" && protocolDomainSet.has(r.result.name)) return true;
  if (typeof r.result?.deedId === "string" && !hiddenDeedSet.has(r.result.deedId)) {
    const deed = deedsMap ? deedsMap[r.result.deedId] : e.peekDeed(r.result.deedId);
    if (deed && typeof deed.name === "string" && protocolDomainSet.has(deed.name) && !hiddenReference(deed, e.config.treasury)) {
      return true;
    }
  }
  return treasuryPublic;
}
function isPublicHistoryEntry(e: Engine, value: unknown, treasuryPublic: boolean): boolean {
  if (!value || typeof value !== "object") return false;
  const h = value as { intentId?: unknown; deedId?: unknown };
  if (typeof h.intentId === "string" && hiddenReceiptSet.has(h.intentId)) return false;
  if (typeof h.deedId === "string" && hiddenDeedSet.has(h.deedId)) return false;
  return !hiddenReference(h, treasuryPublic ? e.config.treasury : undefined);
}
function hasPublicProtocolDomains(e: Engine): boolean {
  for (const name of protocolDomainSet) {
    const d = e.peekActiveDeed(name);
    if (d && isPublicProtocolDeed(e, d)) return true;
  }
  return false;
}
function isAllowedProtocolPacket(e: Engine, packet: any): boolean {
  if (!hasPublicProtocolDomains(e) || !packet || typeof packet !== "object") return false;
  const body = packet.body;
  if (!body || typeof body !== "object" || body.signer !== e.config.treasury) return false;
  const targetName = typeof body.params?.name === "string" ? body.params.name : "";
  if (!protocolDomainSet.has(targetName)) return false;
  if (nonTreasuryTokens.has(body.requestId)) return false;
  return !hiddenReference(packet, e.config.treasury);
}
export function hiddenName(e: Engine, raw: string): boolean {
  const name=normalizeName(raw,e.normalizationMode).canonical;
  if(HIDDEN.names.some(n=>name===n||name.endsWith("."+n))) return true;
  // Preserve emoji ownership-class reservations as well as literal spellings.
  const conflict=e.ownershipConflict(name);
  return !!conflict && hiddenReference(conflict);
}
function denied(call: RegistryCall, accepted: boolean | "unknown" = false): RegistryReply {
  const r=errorReply(409,{code:"PUBLIC_RECORD_WITHHELD",accepted},call.requestId??"registry");
  return {status:r.status,jsonText:JSON.stringify(r.body)};
}
export function publicRegistryRoute(e: Engine, call: RegistryCall, options: RegistryRouteOptions): RegistryReply {
  // Other registries/local fixtures have different identities. Never infer a new
  // deployment's provenance from a sequence number or mutable requestId prefix.
  if(e.registryId!==AUDITED_REGISTRY) return registryRoute(e,call,options);
  const q=call.query;
  const treasuryPublic = hasPublicProtocolDomains(e);
  const allowTreasuryQuery =
    treasuryPublic &&
    ((call.path === "/v1/nonce" && q.signer === e.config.treasury) ||
      (call.path === "/v1/quote" && typeof q.name === "string" && protocolDomainSet.has(q.name) && q.signer === e.config.treasury));
  if(call.method==="GET") {
    if(call.path==="/v1/quote" && q.action===undefined) {
      const target = parseLiveQuoteTarget(e, q);
      if(hiddenName(e, target.name) || (target.parent && hiddenName(e, target.parent))) return denied(call);
    } else {
      if(q.name!==undefined && hiddenName(e,q.name)) return denied(call);
      if(call.path.startsWith("/v1/names/") && hiddenName(e,decodeURIComponent(call.path.slice(10)))) return denied(call);
      if(!allowTreasuryQuery && Object.values(q).some(v => hiddenReference(v))) return denied(call);
      const last=call.path.split("/").at(-1)!;
      if(tokens.has(last)) return denied(call,call.path.startsWith("/v1/receipts/")?"unknown":false);
    }
  } else if(call.packet!==undefined) {
    // Guard before preview/submit: no hidden title can become apparently free,
    // mutate through an ID, or return its old receipt through idempotent replay.
    const p=parseJSON(call.packet) as any;
    const allowedProtocolWrite = isAllowedProtocolPacket(e, p);
    if((!allowedProtocolWrite && hiddenReference(p)) || [p?.body?.params?.name,p?.body?.params?.parent].some(n=>typeof n==="string"&&hiddenName(e,n))) return denied(call);
  }
  if(call.method==="GET" && call.path==="/v1/state") {
    const raw = e.peekState();
    const rawDeeds = raw.deeds;
    const rawReceipts = raw.receipts;
    const filteredState: Record<string, unknown> = {
      revision: raw.revision,
      configHash: raw.configHash,
      sequence: raw.sequence,
      time: raw.time,
    };
    for(const key of ["names","deeds","auctions","offers","balances","credits","nonces","receipts","requests","bids"] as const) {
      filteredState[key]=Object.fromEntries(Object.entries(raw[key]??{}).filter(([k,v])=>{
        if (key === "deeds" && isPublicProtocolDeed(e, v)) return true;
        if (key === "receipts" && isPublicProtocolReceipt(e, v, rawDeeds, treasuryPublic)) return true;
        if (key === "requests" && typeof v === "string" && isPublicProtocolReceipt(e, rawReceipts[v], rawDeeds, treasuryPublic)) return true;
        if (key === "nonces" && treasuryPublic && k === e.config.treasury) return true;
        return !hiddenReference(k)&&!hiddenReference(v);
      }));
    }
    const filteredNames = filteredState.names as Record<string, { activeId?: string | null }>;
    const filteredDeeds = filteredState.deeds as Record<string, unknown>;
    if (raw.primaryNames && typeof raw.primaryNames === "object") {
      const filteredPrimary = Object.fromEntries(
        Object.entries(raw.primaryNames).filter(([k, v]) => {
          if (typeof v !== "string") return false;
          const activeId = filteredNames[v]?.activeId;
          if (k === e.config.treasury && activeId && isPublicProtocolDeed(e, filteredDeeds[activeId])) return true;
          return !hiddenReference(k) && !hiddenReference(v) && Boolean(activeId);
        }),
      );
      if (Object.keys(filteredPrimary).length) filteredState.primaryNames = filteredPrimary;
    }
    const history = e.peekHistory().filter((entry: unknown) => isPublicHistoryEntry(e, entry, treasuryPublic));
    return {
      status: 200,
      jsonText: JSON.stringify({
        state: filteredState,
        history,
        stateHash: e.stateHash(),
        observedServerTime: e.observedTime(),
        durability: e.durability(),
        finality: "registry-committed",
        publicView: { filtered: true, policy: PUBLIC_VIEW_POLICY, stateHashScope: "complete-stored-state", sequenceScope: "complete-stored-state" },
        pricing: POA_PRICING,
      }),
    };
  }
  const original=registryRoute(e,call,options);
  if(original.status>=400)return original;
  const data=JSON.parse(original.jsonText);
  if(call.path==="/healthz") delete data.principals;
  if(call.path==="/v1/capabilities") {
    // No internal-unit fields on the production view: new accounts start empty and pay in POA.
    for(const k of ["onboardingGrantPoa","onboardingGrantRegistryUnits","newAccountRegistryUnits"]) delete data[k];
    data.publicView={filtered:true,policy:PUBLIC_VIEW_POLICY,hiddenNamesRemainReserved:true,unavailableNameKeys:HIDDEN.names.map(n=>unavailableKey(hintNameKey(e,n))),unavailableAccountKeys:HIDDEN.accounts.map(unavailableKey)};
    if(poaOnlyRegistry(e.registryId)) {
      data.assets=Object.fromEntries(Object.entries(data.assets).map(([k])=>[k,{decimals:6,kind:"poa",payWith:"POA checkout",newNamePrices:POA_PRICING.newNames}]));
      data.actions=Object.fromEntries(Object.entries(data.actions).filter(([k])=>!POA_ONLY_CLOSED_ACTIONS.includes(k)));
      if(data.surface?.rest) data.surface.rest.enabledSigningActions=data.surface.rest.enabledSigningActions.filter((k:string)=>!POA_ONLY_CLOSED_ACTIONS.includes(k));
      data.poaOnly={status:"on",...POA_PRICING};
    }
  } else if(call.path==="/v1/quote" && poaOnlyRegistry(e.registryId) && typeof data.action==="string" && POA_ONLY_CLOSED_ACTIONS.includes(data.action)) {
    const q=poaQuote(data,e);q.pricing=POA_PRICING;return {status:original.status,jsonText:JSON.stringify(q)};
  } else if(call.path==="/v1/auctions" || call.path==="/v1/offers") {
    // Page over the public collection, not a private page: no hidden-ID cursors.
    const kind=call.path.endsWith("auctions")?"auctions":"offers";
    const values=Object.values(e.peekState()[kind]).filter(v=>!hiddenReference(v)).sort((a,b)=>a.id.localeCompare(b.id));
    if(q.cursor && tokens.has(q.cursor.split(":").at(-1)!)) return denied(call);
    const at=q.cursor?values.findIndex(v=>v.id===q.cursor!.split(":").at(-1))+1:0;
    data.items=values.slice(at,at+data.limit);
    data.nextCursor=at+data.limit<values.length?`v1:${kind}:${data.sequence}:${data.stateHash}:${data.items.at(-1).id}`:null;
  } else if(call.path.startsWith("/v1/names/")) {
    if (Array.isArray(data.history)) {
      data.history = data.history.filter((entry: unknown) => isPublicHistoryEntry(e, entry, treasuryPublic));
    }
    if (hiddenReference(data, treasuryPublic ? e.config.treasury : undefined)) return denied(call);
  } else if(hiddenReference(data)) {
    const allowedProtocolResponse =
      isPublicProtocolDeed(e, data.deed) ||
      isPublicProtocolDeed(e, data) ||
      isPublicProtocolReceipt(e, data, null, treasuryPublic) ||
      (treasuryPublic && call.path === "/v1/nonce" && data.signer === e.config.treasury) ||
      (treasuryPublic && call.path === "/v1/quote" && typeof data.name === "string" && protocolDomainSet.has(data.name) && data.owner === e.config.treasury && !hiddenReference(data, e.config.treasury)) ||
      (treasuryPublic && (call.path === "/v1/intents" || call.path === "/v1/intents/preview") && data.signer === e.config.treasury && !hiddenReference(data, e.config.treasury));
    if (!allowedProtocolResponse) return denied(call);
  }
  data.pricing=POA_PRICING;
  return {status:original.status,jsonText:JSON.stringify(data)};
}

function isPublicDeedForView(e: Engine, deed: any, audited: boolean): boolean {
  if (!deed || typeof deed !== "object") return false;
  if (!audited) return true;
  if (isPublicProtocolDeed(e, deed)) return true;
  return !hiddenReference(deed.id) && !hiddenReference(deed);
}

function resolvePublicPrimaryName(
  e: Engine,
  raw: ReturnType<Engine["peekState"]>,
  owner: string,
  audited: boolean,
): string | null {
  const name = raw.primaryNames?.[owner];
  if (typeof name !== "string" || !name) return null;
  const activeId = raw.names[name]?.activeId;
  if (!activeId) return null;
  const deed = raw.deeds[activeId];
  if (!deed || deed.retired || deed.owner !== owner) return null;
  if (audited) {
    if (owner === e.config.treasury && isPublicProtocolDeed(e, deed)) return name;
    if (hiddenReference(owner) || hiddenReference(name) || !isPublicDeedForView(e, deed, true)) return null;
  }
  return name;
}

/** Compact zero-clone state projection for /v1/activity (avoids serializing or caching 14+ MB deed metadata). */
export function publicActivityState(e: Engine): Record<string, unknown> {
  const raw = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  const treasuryPublic = audited ? hasPublicProtocolDomains(e) : false;

  const slimDeeds: Record<string, { id: string; name: string; owner: string; parentId: string | null; retired: boolean }> = {};
  for (const [id, d] of Object.entries(raw.deeds)) {
    if (!isPublicDeedForView(e, d, audited)) continue;
    slimDeeds[id] = { id: d.id, name: d.name, owner: d.owner, parentId: d.parentId, retired: d.retired };
  }

  const primaryNames: Record<string, string> = {};
  const names: Record<string, { activeId: string | null }> = {};
  if (raw.primaryNames) {
    for (const owner of Object.keys(raw.primaryNames)) {
      const pName = resolvePublicPrimaryName(e, raw, owner, audited);
      if (pName) {
        primaryNames[owner] = pName;
        names[pName] = { activeId: raw.names[pName]?.activeId ?? null };
      }
    }
  }

  const filterMap = <T>(src: Record<string, T>, predicate: (k: string, v: T) => boolean): Record<string, T> => {
    if (!audited) return src;
    return Object.fromEntries(Object.entries(src).filter(([k, v]) => predicate(k, v)));
  };

  const auctions = filterMap(raw.auctions, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const bids = filterMap(raw.bids, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const offers = filterMap(raw.offers, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const receipts = filterMap(raw.receipts, (k, v) =>
    isPublicProtocolReceipt(e, v, raw.deeds, treasuryPublic) || (!hiddenReference(k) && !hiddenReference(v)),
  );
  const history = audited
    ? e.peekHistory().filter((entry) => isPublicHistoryEntry(e, entry, treasuryPublic))
    : e.peekHistory();

  return {
    state: {
      sequence: raw.sequence,
      time: raw.time,
      names,
      deeds: slimDeeds,
      auctions,
      bids,
      offers,
      receipts,
      ...(Object.keys(primaryNames).length ? { primaryNames } : {}),
    },
    history,
    stateHash: e.stateHash(),
    observedServerTime: e.observedTime(),
  };
}

function slimPreviewDeed(deed: any) {
  const list = Array.isArray(deed.metadata) ? deed.metadata : [];
  const rawReset = Number(deed.profileResetAt);
  const resetAt = Number.isSafeInteger(rawReset) && rawReset > 0 ? Math.min(rawReset, list.length) : 0;
  let activeMeta: any = null;
  for (let i = list.length - 1; i >= resetAt; i--) {
    const entry = list[i];
    if (entry?.document?.schema === PROFILE_SCHEMA_V1) {
      activeMeta = entry;
      break;
    }
  }
  if (!activeMeta && resetAt === 0 && list.length > 0) {
    activeMeta = list[list.length - 1];
  }
  return {
    id: deed.id,
    name: deed.name,
    owner: deed.owner,
    rightsHash: deed.rightsHash,
    retired: Boolean(deed.retired),
    metadata: activeMeta ? [activeMeta] : [],
  };
}

/** Fast O(1) public active-deed lookup for /v1/media/domain/:name (no history scan, stateHash, or structuredClone). */
export function publicDomainAvatarDeed(e: Engine, rawName: string, requestId = "registry"): RegistryReply {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    const err = errorReply(400, { code: "NAME" }, requestId);
    return { status: err.status, jsonText: JSON.stringify(err.body) };
  }
  let canonical: string;
  try {
    canonical = normalizeName(decoded, e.normalizationMode).canonical;
  } catch {
    const err = errorReply(400, { code: "NAME" }, requestId);
    return { status: err.status, jsonText: JSON.stringify(err.body) };
  }
  const audited = e.registryId === AUDITED_REGISTRY;
  if (audited) {
    let isHidden = HIDDEN.names.some((n) => canonical === n || canonical.endsWith("." + n));
    if (!isHidden) {
      try { isHidden = hiddenName(e, decoded); } catch {}
    }
    if (isHidden) {
      const err = errorReply(409, { code: "PUBLIC_RECORD_WITHHELD", accepted: false }, requestId);
      return { status: err.status, jsonText: JSON.stringify(err.body) };
    }
  }
  const raw = e.peekState();
  const entry = raw.names[canonical];
  const deed = entry?.activeId ? raw.deeds[entry.activeId] ?? null : null;
  if (!deed || deed.retired) {
    const err = errorReply(404, { code: "RESOURCE_NOT_FOUND", accepted: false }, requestId);
    return { status: err.status, jsonText: JSON.stringify(err.body) };
  }
  if (!isPublicDeedForView(e, deed, audited)) {
    const err = errorReply(409, { code: "PUBLIC_RECORD_WITHHELD", accepted: false }, requestId);
    return { status: err.status, jsonText: JSON.stringify(err.body) };
  }
  return {
    status: 200,
    jsonText: JSON.stringify({
      deed: {
        id: deed.id,
        name: deed.name,
        owner: deed.owner,
        rightsHash: deed.rightsHash,
        retired: false,
        profileResetAt: deed.profileResetAt,
        metadata: deed.metadata,
      },
    }),
  };
}

export interface PagePreviewEscrowInput {
  market?: readonly any[];
  subnames?: readonly any[];
}

/** Tiny (<2 KB) page/OG preview payload built inside the DO without shipping /v1/state to the edge Worker. */
export interface CachedSiteSummary {
  sequence: number;
  count: number;
  rootCount?: number;
  subCount?: number;
  uniqueOwners?: number;
  offersCount?: number;
  auctionsCount?: number;
  receiptsCount?: number;
}

export function publicPagePreview(
  e: Engine,
  kind: "site" | "d" | "p",
  segment = "",
  escrow?: PagePreviewEscrowInput | null,
  cachedSiteCount?: CachedSiteSummary,
): Record<string, unknown> {
  const raw = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  const treasuryPublic = audited ? hasPublicProtocolDomains(e) : false;

  if (kind === "site") {
    let activeCount = 0;
    let rootCount = 0;
    let subCount = 0;
    let uniqueOwners = 0;
    let offersCount = 0;
    let auctionsCount = 0;
    let receiptsCount = 0;
    if (cachedSiteCount && cachedSiteCount.sequence === raw.sequence && typeof cachedSiteCount.uniqueOwners === "number") {
      activeCount = cachedSiteCount.count;
      rootCount = cachedSiteCount.rootCount ?? 0;
      subCount = cachedSiteCount.subCount ?? 0;
      uniqueOwners = cachedSiteCount.uniqueOwners;
      offersCount = cachedSiteCount.offersCount ?? 0;
      auctionsCount = cachedSiteCount.auctionsCount ?? 0;
      receiptsCount = cachedSiteCount.receiptsCount ?? 0;
    } else {
      const owners = new Set<string>();
      for (const [name, entry] of Object.entries(raw.names)) {
        if (!entry?.activeId) continue;
        if (audited && hiddenReference(name) && !protocolDomainSet.has(name)) continue;
        const deed = raw.deeds[entry.activeId];
        if (!deed || deed.retired) continue;
        if (!isPublicDeedForView(e, deed, audited)) continue;
        activeCount++;
        if (name.includes(".") || deed.parentId) subCount++;
        else rootCount++;
        if (typeof deed.owner === "string" && deed.owner) owners.add(deed.owner);
      }
      uniqueOwners = owners.size;
      offersCount = Object.values(raw.offers ?? {}).filter((o: any) => o && !o.cancelled && o.uses < o.maxUses).length;
      auctionsCount = Object.keys(raw.auctions ?? {}).length;
      receiptsCount = Object.keys(raw.receipts ?? {}).length;
    }
    return {
      preview: true,
      kind: "site",
      activeCount,
      rootCount,
      subCount,
      uniqueOwners,
      offersCount,
      auctionsCount,
      receiptsCount,
      sequence: raw.sequence,
    };
  }

  const safeInput = segment.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 256);

  if (kind === "d") {
    let normalized: ReturnType<typeof normalizeName> | null = null;
    try {
      if (safeInput) normalized = normalizeName(safeInput, e.normalizationMode);
    } catch {}
    const displayName = normalized?.canonical ?? safeInput;
    if (audited && safeInput) {
      let isHidden = HIDDEN.names.some((n) => displayName === n || displayName.endsWith("." + n));
      if (!isHidden) {
        try { isHidden = hiddenName(e, safeInput); } catch {}
      }
      if (isHidden) {
        return {
          preview: true,
          kind: "d",
          withheld: true,
          nameLookup: { status: 409, body: { code: "PUBLIC_RECORD_WITHHELD" } },
          state: null,
          escrow: null,
        };
      }
    }
    const entry = raw.names[displayName] ?? raw.names[safeInput];
    const rawDeed = entry?.activeId ? raw.deeds[entry.activeId] ?? null : null;
    if (rawDeed && !isPublicDeedForView(e, rawDeed, audited)) {
      return {
        preview: true,
        kind: "d",
        withheld: true,
        nameLookup: { status: 409, body: { code: "PUBLIC_RECORD_WITHHELD" } },
        state: null,
        escrow: null,
      };
    }

    const isSub = normalized ? normalized.labels.length === 2 : displayName.includes(".");
    const parentName = normalized && normalized.labels.length === 2
      ? normalized.labels[1]!.canonical
      : isSub ? displayName.split(".")[1] ?? null : null;
    const parentEntry = isSub && parentName ? raw.names[parentName] : null;
    const parentDeed = parentEntry?.activeId ? raw.deeds[parentEntry.activeId] ?? null : null;
    const parentExists = Boolean(parentDeed && !parentDeed.retired && isPublicDeedForView(e, parentDeed, audited));

    const marketItems = Array.isArray(escrow?.market)
      ? escrow!.market.filter((m) => m && m.name === displayName && (m.status === "OPEN" || m.status === "SETTLING"))
      : [];
    const subnameItems = Array.isArray(escrow?.subnames)
      ? escrow!.subnames.filter(
          (s) => s && s.status === "OPEN" && ((!isSub && s.parent === displayName) || (isSub && parentName && s.parent === parentName)),
        )
      : [];

    const primaryNames: Record<string, string> = {};
    const addPrimary = (addr: unknown) => {
      if (typeof addr !== "string" || !addr || primaryNames[addr]) return;
      const p = resolvePublicPrimaryName(e, raw, addr, audited);
      if (p) primaryNames[addr] = p;
    };
    if (rawDeed) addPrimary(rawDeed.owner);
    for (const m of marketItems) {
      addPrimary(m.seller);
      addPrimary(m.high?.payer);
    }

    const names: Record<string, { activeId: string | null }> = {};
    const deeds: Record<string, ReturnType<typeof slimPreviewDeed>> = {};
    if (entry?.activeId && rawDeed) {
      names[displayName] = { activeId: entry.activeId };
      deeds[rawDeed.id] = slimPreviewDeed(rawDeed);
    }
    return {
      preview: true,
      kind: "d",
      withheld: false,
      ...(isSub ? { parentExists } : {}),
      state: {
        names,
        deeds,
        ...(Object.keys(primaryNames).length ? { primaryNames } : {}),
      },
      nameLookup: null,
      escrow: { market: marketItems, subnames: subnameItems },
    };
  }

  // kind === "p"
  let owner = safeInput;
  let resolvedFromDeed: any = null;
  if (safeInput) {
    let lookupName = safeInput;
    try { lookupName = normalizeName(safeInput, e.normalizationMode).canonical; } catch {}
    const entry = raw.names[safeInput] ?? raw.names[lookupName];
    const deed = entry?.activeId ? raw.deeds[entry.activeId] ?? null : null;
    if (deed && !deed.retired && typeof deed.owner === "string") {
      resolvedFromDeed = deed;
      owner = deed.owner;
    }
  }
  if (audited && safeInput) {
    let isHidden = false;
    try { isHidden = hiddenName(e, safeInput); } catch {}
    if (!isHidden && resolvedFromDeed && !isPublicDeedForView(e, resolvedFromDeed, true)) isHidden = true;
    if (!isHidden && hiddenReference(owner, treasuryPublic ? e.config.treasury : undefined)) isHidden = true;
    if (isHidden) {
      return {
        preview: true,
        kind: "p",
        withheld: true,
        nameLookup: { status: 409, body: { code: "PUBLIC_RECORD_WITHHELD" } },
        state: null,
        escrow: null,
      };
    }
  }

  let heldCount = 0;
  if (owner) {
    for (const [name, entry] of Object.entries(raw.names)) {
      if (!entry?.activeId) continue;
      if (audited && hiddenReference(name) && !protocolDomainSet.has(name)) continue;
      const deed = raw.deeds[entry.activeId];
      if (!deed || deed.retired || deed.owner !== owner) continue;
      if (!isPublicDeedForView(e, deed, audited)) continue;
      heldCount++;
    }
  }

  const names: Record<string, { activeId: string | null }> = {};
  const deeds: Record<string, ReturnType<typeof slimPreviewDeed>> = {};
  const primaryNames: Record<string, string> = {};
  if (resolvedFromDeed && isPublicDeedForView(e, resolvedFromDeed, audited)) {
    names[safeInput] = { activeId: resolvedFromDeed.id };
    deeds[resolvedFromDeed.id] = slimPreviewDeed(resolvedFromDeed);
  }
  const primary = owner ? resolvePublicPrimaryName(e, raw, owner, audited) : null;
  if (primary) {
    primaryNames[owner] = primary;
    const pId = raw.names[primary]?.activeId;
    const pDeed = pId ? raw.deeds[pId] : null;
    if (pId && pDeed && !pDeed.retired && isPublicDeedForView(e, pDeed, audited)) {
      names[primary] = { activeId: pId };
      deeds[pId] = slimPreviewDeed(pDeed);
    }
  }

  const marketItems = Array.isArray(escrow?.market)
    ? escrow!.market.filter((m) => m && m.seller === owner && m.status === "OPEN").map((m) => ({ seller: m.seller, status: m.status }))
    : [];
  const subnameItems = Array.isArray(escrow?.subnames)
    ? escrow!.subnames.filter((s) => s && s.seller === owner && s.status === "OPEN").map((s) => ({ seller: s.seller, status: s.status }))
    : [];

  return {
    preview: true,
    kind: "p",
    withheld: false,
    owner,
    heldCount,
    state: {
      names,
      deeds,
      ...(Object.keys(primaryNames).length ? { primaryNames } : {}),
    },
    nameLookup: null,
    escrow: { market: marketItems, subnames: subnameItems },
  };
}

const UI_STATE_MAX_HISTORY = 500;
const SLIM_RECEIPT_RESULT_KEYS = [
  "name",
  "deedId",
  "offerId",
  "auctionId",
  "owner",
  "recipient",
  "primaryName",
  "recordsVersion",
  "metadataVersion",
  "amount",
  "price",
  "asset",
] as const;

function hasCustomProfileMetadata(deed: any): boolean {
  if (!Array.isArray(deed?.metadata) || !deed.metadata.length) return false;
  if (deed.retired) return true;
  for (let i = 0; i < deed.metadata.length; i++) {
    if (deed.metadata[i]?.document?.schema === "poa-domains.profile.v1") return true;
  }
  return false;
}

function slimUiDeed(deed: any): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: deed.id,
    name: deed.name,
    generation: deed.generation,
    owner: deed.owner,
    ownerVersion: deed.ownerVersion,
    version: deed.version,
    parentId: deed.parentId,
    rights: deed.rights,
    rightsHash: deed.rightsHash,
    expiry: deed.expiry,
    renewals: deed.renewals,
    retired: Boolean(deed.retired),
    metadata: hasCustomProfileMetadata(deed) ? deed.metadata : [],
    records: Array.isArray(deed.records) ? deed.records : [],
    recordsVersion: deed.recordsVersion,
    lock: deed.lock,
    encumbranceVersion: deed.encumbranceVersion,
  };
  if (deed.profileResetAt !== undefined) out.profileResetAt = deed.profileResetAt;
  if (deed.previousFields !== undefined) out.previousFields = deed.previousFields;
  return out;
}

function slimUiReceipt(r: any): Record<string, unknown> {
  let slimResult: Record<string, unknown> | null = null;
  if (r.result && typeof r.result === "object") {
    slimResult = {};
    for (const k of SLIM_RECEIPT_RESULT_KEYS) {
      if (r.result[k] !== undefined) slimResult[k] = r.result[k];
    }
  }
  return {
    intentId: r.intentId,
    signer: r.signer,
    sequence: r.sequence,
    time: r.time,
    status: r.status,
    result: slimResult,
  };
}

/**
 * Compact browser explorer bootstrap projection (/v1/ui-state).
 * Omits unused requests map, rejected receipts, heavy default boilerplate deed metadata,
 * unused name keys, and trims global history to the latest 500 entries while preserving
 * 100% of UI search, explore, leaderboard, profile, subdomain, and manage functionality.
 */
export function publicUiState(e: Engine): Record<string, unknown> {
  const raw = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  const treasuryPublic = audited ? hasPublicProtocolDomains(e) : false;

  const names: Record<string, { name: string; generation: number; activeId: string | null; auctionId: string | null }> = {};
  for (const [k, v] of Object.entries(raw.names ?? {})) {
    if (audited && (hiddenReference(k) || hiddenReference(v))) continue;
    names[k] = {
      name: v.name,
      generation: v.generation,
      activeId: v.activeId,
      auctionId: v.auctionId,
    };
  }

  const deeds: Record<string, Record<string, unknown>> = {};
  for (const [id, d] of Object.entries(raw.deeds ?? {})) {
    if (!isPublicDeedForView(e, d, audited)) continue;
    deeds[id] = slimUiDeed(d);
  }

  const filterMap = <T>(src: Record<string, T> | undefined, predicate: (k: string, v: T) => boolean): Record<string, T> => {
    const entries = Object.entries(src ?? {});
    if (!audited) return Object.fromEntries(entries);
    return Object.fromEntries(entries.filter(([k, v]) => predicate(k, v)));
  };

  const auctions = filterMap(raw.auctions, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const offers = filterMap(raw.offers, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const balances = filterMap(raw.balances, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const credits = filterMap(raw.credits, (k, v) => !hiddenReference(k) && !hiddenReference(v));
  const nonces = filterMap(raw.nonces, (k, v) => (treasuryPublic && k === e.config.treasury) || (!hiddenReference(k) && !hiddenReference(v)));
  const bids = filterMap(raw.bids, (k, v) => !hiddenReference(k) && !hiddenReference(v));

  const receipts: Record<string, Record<string, unknown>> = {};
  for (const [id, r] of Object.entries(raw.receipts ?? {})) {
    if (!r || r.status !== "succeeded") continue;
    if (audited && !isPublicProtocolReceipt(e, r, raw.deeds, treasuryPublic) && (hiddenReference(id) || hiddenReference(r))) continue;
    receipts[id] = slimUiReceipt(r);
  }

  const state: Record<string, unknown> = {
    revision: raw.revision,
    configHash: raw.configHash,
    sequence: raw.sequence,
    time: raw.time,
    names,
    deeds,
    auctions,
    offers,
    balances,
    credits,
    nonces,
    receipts,
    requests: {},
    bids,
  };

  if (raw.primaryNames && typeof raw.primaryNames === "object") {
    const filteredPrimary: Record<string, string> = {};
    for (const owner of Object.keys(raw.primaryNames)) {
      const pName = resolvePublicPrimaryName(e, raw, owner, audited);
      if (pName && names[pName]?.activeId) filteredPrimary[owner] = pName;
    }
    if (Object.keys(filteredPrimary).length) state.primaryNames = filteredPrimary;
  }

  const allHistory = audited
    ? e.peekHistory().filter((entry: unknown) => isPublicHistoryEntry(e, entry, treasuryPublic))
    : e.peekHistory();
  const history = allHistory.length > UI_STATE_MAX_HISTORY ? allHistory.slice(-UI_STATE_MAX_HISTORY) : allHistory;

  return {
    state,
    history,
    stateHash: e.stateHash(),
    observedServerTime: e.observedTime(),
    durability: e.durability(),
    finality: "registry-committed",
    uiCompact: true,
    publicView: {
      filtered: true,
      policy: audited ? PUBLIC_VIEW_POLICY : "compact-ui-view-v1",
      stateHashScope: "complete-stored-state",
      sequenceScope: "complete-stored-state",
    },
    pricing: POA_PRICING,
  };
}

/** Compact list of active public domain names for /sitemap.xml without shipping /v1/state. */
export function publicSitemapNames(e: Engine): { names: string[]; sequence: number; stateHash: string } {
  const raw = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  const out: string[] = [];
  for (const [name, entry] of Object.entries(raw.names ?? {})) {
    if (!entry?.activeId) continue;
    if (audited && hiddenReference(name) && !protocolDomainSet.has(name)) continue;
    const deed = raw.deeds[entry.activeId];
    if (!deed || deed.retired) continue;
    if (!isPublicDeedForView(e, deed, audited)) continue;
    out.push(name);
  }
  out.sort((a, b) => a.localeCompare(b));
  return { names: out, sequence: raw.sequence, stateHash: e.stateHash() };
}

/** Paginated public subdomains lookup for /v1/names/:name/subdomains so root domain pages resolve cleanly without /v1/state. */
export function publicSubdomainsPage(
  e: Engine,
  rawParent: string,
  query: Record<string, string>,
  requestId = "registry",
): RegistryReply {
  const fail = (status: number, code: string): RegistryReply => {
    const r = errorReply(status, { code, accepted: false }, requestId);
    return { status: r.status, jsonText: JSON.stringify(r.body) };
  };
  if (!Object.keys(query).every((k) => k === "page" || k === "limit")) {
    return fail(400, "QUERY_NOT_ALLOWED");
  }
  const pageRaw = query.page ?? "1";
  const limitRaw = query.limit ?? "50";
  if (!/^[1-9][0-9]{0,5}$/.test(pageRaw)) return fail(400, "QUERY_NOT_ALLOWED");
  if (!/^[1-9][0-9]{0,2}$/.test(limitRaw) || Number(limitRaw) > 100) return fail(400, "PAGE_LIMIT");
  const page = Number(pageRaw);
  const limit = Number(limitRaw);

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawParent);
  } catch {
    return fail(400, "NAME");
  }
  let normalized: ReturnType<typeof normalizeName>;
  try {
    normalized = normalizeName(decoded, e.normalizationMode);
  } catch {
    return fail(400, "NAME");
  }
  if (normalized.labels.length !== 1) return fail(400, "ROOT_ONLY");
  const parent = normalized.canonical;
  const audited = e.registryId === AUDITED_REGISTRY;
  if (audited && hiddenName(e, parent)) {
    return fail(409, "PUBLIC_RECORD_WITHHELD");
  }
  const raw = e.peekState();
  const entry = raw.names[parent];
  if (!entry) return fail(404, "NOT_FOUND");
  const parentDeed = entry.activeId ? raw.deeds[entry.activeId] ?? null : null;
  if (parentDeed && !isPublicDeedForView(e, parentDeed, audited)) {
    return fail(409, "PUBLIC_RECORD_WITHHELD");
  }

  const suffix = "." + parent;
  const all: Array<{ name: string; deed: any }> = [];
  if (parentDeed && !parentDeed.retired) {
    for (const [name, nEntry] of Object.entries(raw.names ?? {})) {
      if (!nEntry?.activeId) continue;
      const deed = raw.deeds[nEntry.activeId];
      if (!deed || deed.retired) continue;
      if (!name.endsWith(suffix) && deed.parentId !== parentDeed.id) continue;
      if (audited && hiddenReference(name)) continue;
      if (!isPublicDeedForView(e, deed, audited)) continue;
      all.push({ name, deed });
    }
    all.sort((a, b) => a.name.localeCompare(b.name));
  }

  const total = all.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const clampedPage = Math.min(page, totalPages);
  const start = (clampedPage - 1) * limit;
  const slice = all.slice(start, start + limit);
  const primaryCache = new Map<string, string | null>();
  const items = slice.map(({ name, deed }) => {
    let ownerPrimary = primaryCache.get(deed.owner);
    if (ownerPrimary === undefined) {
      ownerPrimary = resolvePublicPrimaryName(e, raw, deed.owner, audited);
      primaryCache.set(deed.owner, ownerPrimary);
    }
    return {
      name,
      deedId: deed.id,
      owner: deed.owner,
      ownerPrimary,
      parentId: deed.parentId,
      version: deed.version,
      ownerVersion: deed.ownerVersion,
      retired: false,
      rights: deed.rights,
    };
  });

  return {
    status: 200,
    jsonText: JSON.stringify({
      parent,
      total,
      page: clampedPage,
      limit,
      totalPages,
      items,
      sequence: raw.sequence,
      stateHash: e.stateHash(),
      observedServerTime: e.observedTime(),
      finality: "registry-committed",
    }),
  };
}

const STREAM_CHUNK_CHARS = 65536;
const STREAM_UTF8_ENC = new TextEncoder();

function jsonChunkStreamResponse(
  generatorFactory: () => Generator<string, void, void>,
  method: string,
): Response {
  const headers = { "content-type": "application/json; charset=utf-8" };
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  let gen: Generator<string, void, void> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start() {
      gen = generatorFactory();
    },
    pull(controller) {
      if (!gen) {
        controller.close();
        return;
      }
      const next = gen.next();
      if (next.done) {
        gen = null;
        controller.close();
      } else if (next.value.length > 0) {
        controller.enqueue(STREAM_UTF8_ENC.encode(next.value));
      }
    },
    cancel() {
      gen = null;
    },
  });
  return new Response(stream, { status: 200, headers });
}

function* streamRecordEntries<T>(
  src: Record<string, T> | undefined,
  include: (k: string, v: T) => boolean,
  transform?: (k: string, v: T) => unknown,
  bufRef: { buf: string } = { buf: "" },
): Generator<string, void, void> {
  bufRef.buf += "{";
  let first = true;
  for (const [k, v] of Object.entries(src ?? {})) {
    if (!include(k, v)) continue;
    const outVal = transform ? transform(k, v) : v;
    if (outVal === undefined) continue;
    if (!first) bufRef.buf += ",";
    first = false;
    bufRef.buf += `${JSON.stringify(k)}:${JSON.stringify(outVal)}`;
    if (bufRef.buf.length >= STREAM_CHUNK_CHARS) {
      yield bufRef.buf;
      bufRef.buf = "";
    }
  }
  bufRef.buf += "}";
  if (bufRef.buf.length >= STREAM_CHUNK_CHARS) {
    yield bufRef.buf;
    bufRef.buf = "";
  }
}

/**
 * Backpressure-driven streaming Response for GET/HEAD /v1/state.
 * Produces the exact same JSON as publicRegistryRoute('/v1/state') while holding at most
 * one ~64 KB UTF-8 chunk in DO RAM (eliminating 18+ MB resident buffers and 36+ MB stringify spikes).
 */
export function streamPublicStateResponse(e: Engine, method = "GET"): Response {
  // Capture atomic copy-on-write snapshot references synchronously before returning the stream.
  const raw = e.peekState();
  const rawHistory = e.peekHistory();
  const histLen = rawHistory.length;
  const audited = e.registryId === AUDITED_REGISTRY;
  const treasuryPublic = audited ? hasPublicProtocolDomains(e) : false;
  const stateHash = e.stateHash();
  const observedServerTime = e.observedTime();
  const durability = e.durability();
  const treasury = e.config.treasury;

  return jsonChunkStreamResponse(function* () {
    const b = { buf: "" };
    b.buf += `{"state":{"revision":${JSON.stringify(raw.revision)},"configHash":${JSON.stringify(raw.configHash)},"sequence":${raw.sequence},"time":${raw.time}`;

    const rawDeeds = raw.deeds;
    const rawReceipts = raw.receipts;
    const collections = [
      "names",
      "deeds",
      "auctions",
      "offers",
      "balances",
      "credits",
      "nonces",
      "receipts",
      "requests",
      "bids",
    ] as const;

    for (const key of collections) {
      b.buf += `,"${key}":`;
      yield* streamRecordEntries(
        raw[key] as Record<string, any> | undefined,
        (k, v) => {
          if (!audited) return true;
          if (key === "deeds" && isPublicProtocolDeed(e, v)) return true;
          if (key === "receipts" && isPublicProtocolReceipt(e, v, rawDeeds, treasuryPublic)) return true;
          if (key === "requests" && typeof v === "string" && isPublicProtocolReceipt(e, rawReceipts[v], rawDeeds, treasuryPublic)) return true;
          if (key === "nonces" && treasuryPublic && k === treasury) return true;
          return !hiddenReference(k) && !hiddenReference(v);
        },
        undefined,
        b,
      );
    }

    if (raw.primaryNames && typeof raw.primaryNames === "object") {
      const filteredPrimary: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.primaryNames)) {
        if (typeof v !== "string") continue;
        if (!audited) {
          filteredPrimary[k] = v;
          continue;
        }
        const nEntry = raw.names[v];
        if (!nEntry || hiddenReference(v) || hiddenReference(nEntry)) continue;
        const activeId = nEntry.activeId;
        if (!activeId) continue;
        const deed = rawDeeds[activeId];
        if (k === treasury && deed && isPublicProtocolDeed(e, deed)) {
          filteredPrimary[k] = v;
        } else if (!hiddenReference(k) && !hiddenReference(v)) {
          filteredPrimary[k] = v;
        }
      }
      if (Object.keys(filteredPrimary).length) {
        b.buf += `,"primaryNames":${JSON.stringify(filteredPrimary)}`;
      }
    }

    b.buf += '},"history":[';
    let firstHist = true;
    for (let i = 0; i < histLen; i++) {
      const entry = rawHistory[i];
      if (audited && !isPublicHistoryEntry(e, entry, treasuryPublic)) continue;
      if (!firstHist) b.buf += ",";
      firstHist = false;
      b.buf += JSON.stringify(entry);
      if (b.buf.length >= STREAM_CHUNK_CHARS) {
        yield b.buf;
        b.buf = "";
      }
    }
    b.buf += `],"stateHash":${JSON.stringify(stateHash)},"observedServerTime":${observedServerTime},"durability":${JSON.stringify(durability)},"finality":"registry-committed"`;
    if (audited) {
      b.buf += `,"publicView":${JSON.stringify({
        filtered: true,
        policy: PUBLIC_VIEW_POLICY,
        stateHashScope: "complete-stored-state",
        sequenceScope: "complete-stored-state",
      })},"pricing":${JSON.stringify(POA_PRICING)}`;
    }
    b.buf += "}";
    if (b.buf.length > 0) yield b.buf;
  }, method);
}

/**
 * Backpressure-driven streaming Response for GET/HEAD /v1/ui-state.
 * Produces the exact same JSON as publicUiState(e) without caching 10+ MB in DO RAM
 * or allocating an intermediate 20+ MB UTF-16 JSON string.
 */
export function streamPublicUiStateResponse(e: Engine, method = "GET"): Response {
  const raw = e.peekState();
  const rawHistory = e.peekHistory();
  const histLen = rawHistory.length;
  const audited = e.registryId === AUDITED_REGISTRY;
  const treasuryPublic = audited ? hasPublicProtocolDomains(e) : false;
  const stateHash = e.stateHash();
  const observedServerTime = e.observedTime();
  const durability = e.durability();
  const treasury = e.config.treasury;

  return jsonChunkStreamResponse(function* () {
    const b = { buf: "" };
    b.buf += `{"state":{"revision":${JSON.stringify(raw.revision)},"configHash":${JSON.stringify(raw.configHash)},"sequence":${raw.sequence},"time":${raw.time},"names":`;

    yield* streamRecordEntries(
      raw.names,
      (k, v) => !audited || (!hiddenReference(k) && !hiddenReference(v)),
      (_k, v) => ({
        name: v.name,
        generation: v.generation,
        activeId: v.activeId,
        auctionId: v.auctionId,
      }),
      b,
    );

    b.buf += ',"deeds":';
    yield* streamRecordEntries(
      raw.deeds,
      (_id, d) => isPublicDeedForView(e, d, audited),
      (_id, d) => slimUiDeed(d),
      b,
    );

    const stdMaps = ["auctions", "offers", "balances", "credits"] as const;
    for (const key of stdMaps) {
      b.buf += `,"${key}":`;
      yield* streamRecordEntries(
        raw[key] as Record<string, any> | undefined,
        (k, v) => !audited || (!hiddenReference(k) && !hiddenReference(v)),
        undefined,
        b,
      );
    }

    b.buf += ',"nonces":';
    yield* streamRecordEntries(
      raw.nonces,
      (k, v) => !audited || (treasuryPublic && k === treasury) || (!hiddenReference(k) && !hiddenReference(v)),
      undefined,
      b,
    );

    b.buf += ',"receipts":';
    yield* streamRecordEntries(
      raw.receipts,
      (id, r) => {
        if (!r || r.status !== "succeeded") return false;
        if (!audited) return true;
        if (isPublicProtocolReceipt(e, r, raw.deeds, treasuryPublic)) return true;
        return !hiddenReference(id) && !hiddenReference(r);
      },
      (_id, r) => slimUiReceipt(r),
      b,
    );

    b.buf += ',"requests":{},"bids":';
    yield* streamRecordEntries(
      raw.bids,
      (k, v) => !audited || (!hiddenReference(k) && !hiddenReference(v)),
      undefined,
      b,
    );

    if (raw.primaryNames && typeof raw.primaryNames === "object") {
      const filteredPrimary: Record<string, string> = {};
      for (const owner of Object.keys(raw.primaryNames)) {
        const pName = resolvePublicPrimaryName(e, raw, owner, audited);
        if (!pName) continue;
        const nEntry = raw.names[pName];
        if (!nEntry?.activeId) continue;
        if (audited && (hiddenReference(pName) || hiddenReference(nEntry))) continue;
        filteredPrimary[owner] = pName;
      }
      if (Object.keys(filteredPrimary).length) {
        b.buf += `,"primaryNames":${JSON.stringify(filteredPrimary)}`;
      }
    }

    // Collect up to UI_STATE_MAX_HISTORY most recent public entries by scanning backwards (O(500) vs O(N)).
    const recent: unknown[] = [];
    for (let i = histLen - 1; i >= 0 && recent.length < UI_STATE_MAX_HISTORY; i--) {
      const entry = rawHistory[i];
      if (!audited || isPublicHistoryEntry(e, entry, treasuryPublic)) {
        recent.push(entry);
      }
    }
    recent.reverse();

    b.buf += '},"history":[';
    for (let i = 0; i < recent.length; i++) {
      if (i > 0) b.buf += ",";
      b.buf += JSON.stringify(recent[i]);
      if (b.buf.length >= STREAM_CHUNK_CHARS) {
        yield b.buf;
        b.buf = "";
      }
    }
    b.buf += `],"stateHash":${JSON.stringify(stateHash)},"observedServerTime":${observedServerTime},"durability":${JSON.stringify(durability)},"finality":"registry-committed","uiCompact":true,"publicView":${JSON.stringify({
      filtered: true,
      policy: audited ? PUBLIC_VIEW_POLICY : "compact-ui-view-v1",
      stateHashScope: "complete-stored-state",
      sequenceScope: "complete-stored-state",
    })},"pricing":${JSON.stringify(POA_PRICING)}}`;
    if (b.buf.length > 0) yield b.buf;
  }, method);
}

/**
 * Lightweight O(N_names) in-DO owner profile lookup for MCP get_owner_profile so agents
 * never download or RPC-serialize the 18+ MB /v1/state snapshot.
 */
export function publicOwnerProfile(e: Engine, rawInput: string): Record<string, unknown> {
  const raw = String(rawInput ?? "").trim();
  const snap = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  let owner: string | null = null;
  let resolvedFromDomain: string | null = null;

  if (/^(poa1[1-9A-HJ-NP-Za-km-z]{32,50}|ed25519:[a-f0-9]{64})$/.test(raw)) {
    owner = raw;
  } else {
    if (audited && hiddenName(e, raw)) {
      throw new Fault("PUBLIC_RECORD_WITHHELD");
    }
    const canonical = normalizeName(raw, e.normalizationMode).canonical;
    const entry = snap.names[canonical];
    const d = entry?.activeId ? snap.deeds[entry.activeId] ?? null : null;
    const t = snap.time;
    const active =
      d &&
      !d.retired &&
      (d.rights.kind === "permanent" ||
        t < d.expiry! ||
        (d.rights.resolveDuringGrace && t < d.expiry! + d.rights.graceSeconds));
    if (active && isPublicDeedForView(e, d, audited) && typeof d.owner === "string") {
      owner = d.owner;
      resolvedFromDomain = d.name;
    }
  }

  if (!owner) {
    return {
      owner: null,
      resolvedFromDomain: null,
      primaryName: null,
      primaryDeedId: null,
      primaryProfile: null,
      names: [],
      sequence: snap.sequence,
    };
  }

  const heldDeeds: any[] = [];
  for (const [name, entry] of Object.entries(snap.names ?? {})) {
    if (!entry?.activeId) continue;
    if (audited && (hiddenReference(name) || hiddenReference(entry))) continue;
    const d = snap.deeds[entry.activeId];
    if (!d || d.retired || d.owner !== owner) continue;
    if (!isPublicDeedForView(e, d, audited)) continue;
    heldDeeds.push(d);
  }

  const rawPrimary = resolvePublicPrimaryName(e, snap, owner, audited);
  const primaryDeed = rawPrimary
    ? heldDeeds.find((d) => d.name === rawPrimary) ?? null
    : null;
  const extracted = primaryDeed ? extractLatestProfile(primaryDeed) : null;
  const names = heldDeeds
    .map((d) => String(d.name))
    .sort((x, y) =>
      primaryDeed && x === primaryDeed.name
        ? -1
        : primaryDeed && y === primaryDeed.name
          ? 1
          : x.localeCompare(y),
    );

  return {
    owner,
    resolvedFromDomain,
    primaryName: primaryDeed?.name ?? null,
    primaryDeedId: primaryDeed?.id ?? null,
    primaryProfile: extracted && !extracted.isDefault ? extracted.profile : null,
    names,
    sequence: snap.sequence,
  };
}

function isHiddenAuditedOwner(e: Engine, owner: string, audited: boolean): boolean {
  if (!audited) return false;
  if (owner === e.config.treasury && hasPublicProtocolDomains(e)) return false;
  return hiddenReference(owner);
}

function isHiddenAuditedDomain(e: Engine, raw: string, canonical: string, audited: boolean): boolean {
  if (!audited) return false;
  if (HIDDEN.names.some((n) => canonical === n || canonical.endsWith("." + n))) return true;
  try {
    return hiddenName(e, raw);
  } catch {
    return false;
  }
}

/**
 * Single-pass O(N_names) in-DO account lookup for 1..50 principals (`poa1…` / `ed25519:…`) or domain names.
 * Enforces audited withholding, respects explicit `setPrimaryName` bindings, and caps batch name arrays
 * so multi-account queries stay fast and well under Worker RPC size limits.
 */
function resolvePublicAccountsInternal(
  e: Engine,
  rawQueries: readonly string[],
  options: { includeNames?: boolean; maxNames?: number; origin?: string; throwOnError?: boolean } = {},
): AccountLookupRecord[] {
  const snap = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  const t = snap.time;
  const throwOnError = options.throwOnError === true;

  type ParsedInput = {
    query: string;
    owner: string | null;
    resolvedFromDomain: string | null;
    queriedDeed: any | null;
    withheld?: boolean;
    error?: string;
  };
  const parsed: ParsedInput[] = [];
  const targets = new Set<string>();

  for (const rawInput of rawQueries) {
    const query = String(rawInput ?? "").trim();
    if (!query || query.length > ACCOUNT_QUERY_MAX_LEN) {
      if (throwOnError) throw new Fault("NAME");
      parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, error: "NAME" });
      continue;
    }
    if (isAccountPrincipal(query)) {
      if (isHiddenAuditedOwner(e, query, audited)) {
        if (throwOnError) throw new Fault("PUBLIC_RECORD_WITHHELD");
        parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, withheld: true, error: "PUBLIC_RECORD_WITHHELD" });
        continue;
      }
      targets.add(query);
      parsed.push({ query, owner: query, resolvedFromDomain: null, queriedDeed: null });
      continue;
    }
    let canonical: string;
    try {
      if (audited && hiddenName(e, query)) {
        if (throwOnError) throw new Fault("PUBLIC_RECORD_WITHHELD");
        parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, withheld: true, error: "PUBLIC_RECORD_WITHHELD" });
        continue;
      }
      canonical = normalizeName(query, e.normalizationMode).canonical;
    } catch (error) {
      if (error instanceof Fault && error.code === "PUBLIC_RECORD_WITHHELD") {
        if (throwOnError) throw error;
        parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, withheld: true, error: "PUBLIC_RECORD_WITHHELD" });
        continue;
      }
      if (throwOnError) throw new Fault("NAME");
      parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, error: "NAME" });
      continue;
    }
    if (isHiddenAuditedDomain(e, query, canonical, audited)) {
      if (throwOnError) throw new Fault("PUBLIC_RECORD_WITHHELD");
      parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, withheld: true, error: "PUBLIC_RECORD_WITHHELD" });
      continue;
    }
    const entry = snap.names[canonical];
    const d = entry?.activeId ? snap.deeds[entry.activeId] ?? null : null;
    const active =
      d &&
      !d.retired &&
      (d.rights.kind === "permanent" ||
        t < d.expiry! ||
        (d.rights.resolveDuringGrace && t < d.expiry! + d.rights.graceSeconds));
    if (active && d && typeof d.owner === "string") {
      if (!isPublicDeedForView(e, d, audited) || isHiddenAuditedOwner(e, d.owner, audited)) {
        if (throwOnError) throw new Fault("PUBLIC_RECORD_WITHHELD");
        parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null, withheld: true, error: "PUBLIC_RECORD_WITHHELD" });
        continue;
      }
      targets.add(d.owner);
      parsed.push({ query, owner: d.owner, resolvedFromDomain: String(d.name), queriedDeed: d });
      continue;
    }
    parsed.push({ query, owner: null, resolvedFromDomain: null, queriedDeed: null });
  }

  const includeNames = options.includeNames !== false;
  const ownedNames = new Map<string, string[]>();
  const domainCounts = new Map<string, number>();
  if (targets.size > 0) {
    for (const [name, entry] of Object.entries(snap.names ?? {})) {
      if (!entry?.activeId) continue;
      if (audited && (hiddenReference(name) || hiddenReference(entry))) continue;
      const d = snap.deeds[entry.activeId];
      if (!d || d.retired || typeof d.owner !== "string" || !targets.has(d.owner)) continue;
      if (!isPublicDeedForView(e, d, audited)) continue;
      domainCounts.set(d.owner, (domainCounts.get(d.owner) ?? 0) + 1);
      if (includeNames) {
        let list = ownedNames.get(d.owner);
        if (!list) {
          list = [];
          ownedNames.set(d.owner, list);
        }
        list.push(String(d.name));
      }
    }
  }

  const primaryDeedByOwner = new Map<string, any | null>();
  const sortedNamesByOwner = new Map<string, string[]>();
  for (const owner of targets) {
    const rawPrimary = resolvePublicPrimaryName(e, snap, owner, audited);
    const pEntry = rawPrimary ? snap.names[rawPrimary] : null;
    const pDeed = pEntry?.activeId ? snap.deeds[pEntry.activeId] ?? null : null;
    const validPrimary =
      pDeed && !pDeed.retired && pDeed.owner === owner && isPublicDeedForView(e, pDeed, audited)
        ? pDeed
        : null;
    primaryDeedByOwner.set(owner, validPrimary);
    if (includeNames) {
      const sorted = (ownedNames.get(owner) ?? []).sort((x, y) =>
        validPrimary && x === validPrimary.name
          ? -1
          : validPrimary && y === validPrimary.name
            ? 1
            : x.localeCompare(y),
      );
      sortedNamesByOwner.set(owner, sorted);
    }
  }

  return parsed.map((item) =>
    buildAccountLookupRecord({
      query: item.query,
      owner: item.owner,
      resolvedFromDomain: item.resolvedFromDomain,
      primaryDeed: item.owner ? primaryDeedByOwner.get(item.owner) ?? null : null,
      queriedDeed: item.queriedDeed,
      names: item.owner && includeNames ? sortedNamesByOwner.get(item.owner) ?? [] : [],
      domainCount: item.owner ? domainCounts.get(item.owner) ?? 0 : 0,
      includeNames,
      maxNames: options.maxNames,
      sequence: snap.sequence,
      origin: options.origin,
      withheld: item.withheld,
      error: item.error,
    }),
  );
}

export function publicAccountLookup(
  e: Engine,
  rawQuery: string,
  options: { includeNames?: boolean; origin?: string } = {},
): AccountLookupRecord {
  return resolvePublicAccountsInternal(e, [rawQuery], {
    includeNames: options.includeNames,
    origin: options.origin,
    throwOnError: true,
  })[0]!;
}

export function publicAccountLookupBatch(
  e: Engine,
  rawQueries: readonly string[],
  options: { includeNames?: boolean; maxNames?: number; origin?: string } = {},
): AccountLookupBatchResult {
  if (!Array.isArray(rawQueries) || rawQueries.length < 1 || rawQueries.length > ACCOUNT_BATCH_MAX) {
    throw new Fault("QUERY_NOT_ALLOWED");
  }
  const maxNames = options.maxNames === undefined ? ACCOUNT_BATCH_DEFAULT_MAX_NAMES : options.maxNames;
  const items = resolvePublicAccountsInternal(e, rawQueries, {
    includeNames: options.includeNames,
    maxNames,
    origin: options.origin,
    throwOnError: false,
  });
  return {
    items,
    byQuery: indexAccountLookupItems(items),
    count: items.length,
    sequence: e.peekState().sequence,
  };
}

/** Fast O(1) active primary-domain deed lookup for `/v1/media/account/:query`. */
export function publicAccountAvatarDeed(e: Engine, rawQuery: string, requestId = "registry"): RegistryReply {
  const fail = (status: number, code: string) => {
    const err = errorReply(status, { code, accepted: false }, requestId);
    return { status: err.status, jsonText: JSON.stringify(err.body) };
  };
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawQuery).trim();
  } catch {
    return fail(400, "NAME");
  }
  if (!decoded || decoded.length > ACCOUNT_QUERY_MAX_LEN) return fail(400, "NAME");
  const audited = e.registryId === AUDITED_REGISTRY;
  const raw = e.peekState();
  let owner: string | null = null;
  if (isAccountPrincipal(decoded)) {
    if (isHiddenAuditedOwner(e, decoded, audited)) return fail(409, "PUBLIC_RECORD_WITHHELD");
    owner = decoded;
  } else {
    let canonical: string;
    try {
      if (audited && hiddenName(e, decoded)) return fail(409, "PUBLIC_RECORD_WITHHELD");
      canonical = normalizeName(decoded, e.normalizationMode).canonical;
    } catch {
      return fail(400, "NAME");
    }
    if (isHiddenAuditedDomain(e, decoded, canonical, audited)) return fail(409, "PUBLIC_RECORD_WITHHELD");
    const entry = raw.names[canonical];
    const deed = entry?.activeId ? raw.deeds[entry.activeId] ?? null : null;
    if (!deed || deed.retired) return fail(404, "RESOURCE_NOT_FOUND");
    if (!isPublicDeedForView(e, deed, audited) || isHiddenAuditedOwner(e, String(deed.owner), audited)) {
      return fail(409, "PUBLIC_RECORD_WITHHELD");
    }
    owner = String(deed.owner);
  }
  const primaryName = resolvePublicPrimaryName(e, raw, owner, audited);
  if (!primaryName) return fail(404, "RESOURCE_NOT_FOUND");
  const pEntry = raw.names[primaryName];
  const primaryDeed = pEntry?.activeId ? raw.deeds[pEntry.activeId] ?? null : null;
  if (!primaryDeed || primaryDeed.retired || !isPublicDeedForView(e, primaryDeed, audited)) {
    return fail(404, "RESOURCE_NOT_FOUND");
  }
  return { status: 200, jsonText: JSON.stringify({ deed: primaryDeed }) };
}

const STATS_ASCII_RE = /^[a-z0-9]+$/;
const STATS_DIGITS_RE = /^[0-9]+$/;
const STATS_LETTERS_RE = /^[a-z]+$/;
const STATS_HAS_ASCII_RE = /[a-z0-9]/;
const STATS_STD_MINT_MICROS = 100_000_000n;
const STATS_PREM_MINT_MICROS = 1_000_000_000n;
const statsSegmenter =
  typeof Intl?.Segmenter === "function" ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;

function statsGraphemeLen(str: string): number {
  if (!str) return 0;
  if (statsSegmenter) {
    let n = 0;
    for (const _ of statsSegmenter.segment(str)) n++;
    return n;
  }
  return [...str].length;
}

function classifyStatsName(name: string): {
  category: "word" | "single-emoji" | "multi-emoji" | "number" | "hybrid" | "subdomain" | "coupon";
  isSub: boolean;
  parent: string | null;
  rootLen: number;
  tier: "standard" | "premium";
} {
  if (name.includes(".")) {
    const dot = name.indexOf(".");
    const child = name.slice(0, dot);
    const parent = name.slice(dot + 1);
    if (parent === "coupon") return { category: "coupon", isSub: true, parent, rootLen: 0, tier: "standard" };
    return { category: "subdomain", isSub: true, parent, rootLen: statsGraphemeLen(child), tier: "standard" };
  }
  const len = statsGraphemeLen(name);
  if (STATS_LETTERS_RE.test(name)) return { category: "word", isSub: false, parent: null, rootLen: len, tier: "standard" };
  if (STATS_DIGITS_RE.test(name)) return { category: "number", isSub: false, parent: null, rootLen: len, tier: "standard" };
  if (STATS_ASCII_RE.test(name)) return { category: "hybrid", isSub: false, parent: null, rootLen: len, tier: "standard" };
  if (!STATS_HAS_ASCII_RE.test(name)) {
    return len === 1
      ? { category: "single-emoji", isSub: false, parent: null, rootLen: 1, tier: "premium" }
      : { category: "multi-emoji", isSub: false, parent: null, rootLen: len, tier: "standard" };
  }
  return { category: "hybrid", isSub: false, parent: null, rootLen: len, tier: "standard" };
}

function extractStatsProfile(deed: any): Record<string, any> | null {
  if (!deed || !Array.isArray(deed.metadata) || !deed.metadata.length) return null;
  const rawReset = Number(deed.profileResetAt);
  const resetAt = Number.isSafeInteger(rawReset) && rawReset > 0 ? Math.min(rawReset, deed.metadata.length) : 0;
  for (let i = deed.metadata.length - 1; i >= resetAt; i--) {
    const doc = deed.metadata[i]?.document;
    if (doc && doc.schema === PROFILE_SCHEMA_V1) return doc;
  }
  return null;
}

function computeStatsGini(counts: number[]): number {
  const arr = counts.filter((n) => n > 0).sort((a, b) => a - b);
  const n = arr.length;
  if (n <= 1) return 0;
  let sum = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    sum += arr[i]!;
    weighted += (i + 1) * arr[i]!;
  }
  if (!sum) return 0;
  return Math.max(0, Math.min(1, (2 * weighted) / (n * sum) - (n + 1) / n));
}

function statsMedianNum(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export interface PublicRegistryStatsPayload {
  schema: "poa-domains.stats.v1";
  sequence: number;
  stateHash: string;
  observedServerTime: number;
  totalActive: number;
  rootCount: number;
  subCount: number;
  activeCoupons: number;
  redeemedCoupons: number;
  uniqueHolders: number;
  uniqueUsers: number;
  marketParticipantsIncluded: boolean;
  mintCount: number;
  mintVolumeMicros: string;
  catCounts: Record<"word" | "single-emoji" | "multi-emoji" | "number" | "hybrid" | "subdomain" | "coupon", number>;
  lenBuckets: Record<"1" | "2" | "3" | "4" | "5-8" | "9-15" | "16+", number>;
  actionMix: [string, number][];
  dailyMints: Array<{ day: string; roots: number; emoji: number; subs: number; coupons: number; total: number }>;
  parentCounts: [string, number][];
  holderTiers: Array<{ label: string; count: number }>;
  gini: number;
  nakamoto50: number;
  top1Share: number;
  top5Share: number;
  top10Share: number;
  avgPerHolder: number;
  medianPerHolder: number;
  topHolders: Array<{ owner: string; total: number; roots: number; subs: number; profiles: number }>;
  profileStats: {
    withProfile: number;
    withBio: number;
    withImage: number;
    withWallets: number;
    withRecords: number;
    withPrimary: number;
    totalMetaVersions: number;
    maxMetaVersions: number;
  };
  primaryNames: Record<string, string>;
}

export interface PublicRegistryStatsBase {
  payload: Omit<PublicRegistryStatsPayload, "observedServerTime" | "uniqueUsers" | "marketParticipantsIncluded">;
  registryUsers: Set<string>;
}

/**
 * Zero-clone pre-aggregated projection for GET /v1/stats (~10-20 KB vs 26+ MB /v1/state).
 * Applies the exact same AUDITED_REGISTRY hiding policy as /v1/state and /v1/activity.
 */
export function buildPublicRegistryStatsBase(
  e: Engine,
  options: { escrowAddress?: string | null; treasuryAddress?: string | null } = {},
): PublicRegistryStatsBase {
  const raw = e.peekState();
  const audited = e.registryId === AUDITED_REGISTRY;
  const treasuryPublic = audited ? hasPublicProtocolDomains(e) : false;
  const treasuryAddr = options.treasuryAddress ?? e.config.treasury ?? null;
  const escrowAddr = options.escrowAddress ?? null;

  const primaryNames: Record<string, string> = {};
  if (raw.primaryNames) {
    for (const owner of Object.keys(raw.primaryNames)) {
      const pName = resolvePublicPrimaryName(e, raw, owner, audited);
      if (pName) primaryNames[owner] = pName;
    }
  }

  const catCounts: PublicRegistryStatsPayload["catCounts"] = {
    word: 0,
    "single-emoji": 0,
    "multi-emoji": 0,
    number: 0,
    hybrid: 0,
    subdomain: 0,
    coupon: 0,
  };
  const lenBuckets: PublicRegistryStatsPayload["lenBuckets"] = {
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5-8": 0,
    "9-15": 0,
    "16+": 0,
  };
  const parentCounts = new Map<string, number>();
  const holderMap = new Map<string, { owner: string; total: number; roots: number; subs: number; profiles: number }>();
  const registryUsers = new Set<string>();
  const retiredCoupons = new Set<string>();
  const profileStats = {
    withProfile: 0,
    withBio: 0,
    withImage: 0,
    withWallets: 0,
    withRecords: 0,
    withPrimary: 0,
    totalMetaVersions: 0,
    maxMetaVersions: 0,
  };
  let totalActive = 0;
  let rootCount = 0;
  let subCount = 0;
  let activeCoupons = 0;

  for (const [name, entry] of Object.entries(raw.names || {})) {
    const activeDeed = entry?.activeId ? raw.deeds?.[entry.activeId] : null;
    if (activeDeed && !activeDeed.retired) {
      if (!isPublicDeedForView(e, activeDeed, audited)) continue;
      totalActive++;
      const info = classifyStatsName(name);
      catCounts[info.category] = (catCounts[info.category] || 0) + 1;
      if (info.isSub) {
        subCount++;
        if (info.parent === "coupon") activeCoupons++;
        if (info.parent) parentCounts.set(info.parent, (parentCounts.get(info.parent) || 0) + 1);
      } else {
        rootCount++;
        const l = info.rootLen;
        if (l <= 1) lenBuckets["1"]++;
        else if (l === 2) lenBuckets["2"]++;
        else if (l === 3) lenBuckets["3"]++;
        else if (l === 4) lenBuckets["4"]++;
        else if (l <= 8) lenBuckets["5-8"]++;
        else if (l <= 15) lenBuckets["9-15"]++;
        else lenBuckets["16+"]++;
      }

      const owner = String(activeDeed.owner || "");
      registryUsers.add(owner);
      let h = holderMap.get(owner);
      if (!h) {
        h = { owner, total: 0, roots: 0, subs: 0, profiles: 0 };
        holderMap.set(owner, h);
      }
      h.total++;
      if (info.isSub) h.subs++;
      else h.roots++;

      if (primaryNames[owner] === name) profileStats.withPrimary++;
      const metaLen = Array.isArray(activeDeed.metadata) ? activeDeed.metadata.length : 0;
      profileStats.totalMetaVersions += metaLen;
      if (metaLen > profileStats.maxMetaVersions) profileStats.maxMetaVersions = metaLen;
      if (activeDeed.records && typeof activeDeed.records === "object" && Object.keys(activeDeed.records).length > 0) {
        profileStats.withRecords++;
      }
      const prof = extractStatsProfile(activeDeed);
      if (prof) {
        profileStats.withProfile++;
        h.profiles++;
        const desc = String(prof.description || "").trim();
        if (desc && !/^PoA Domains metadata for\b/i.test(desc)) profileStats.withBio++;
        if (String(prof.image || "").trim()) profileStats.withImage++;
        if (prof.poa || prof.btc || prof.eth) profileStats.withWallets++;
      }
    } else if (name.endsWith(".coupon") && (!audited || !hiddenReference(name))) {
      retiredCoupons.add(name);
    }
  }

  for (const deed of Object.values(raw.deeds || {})) {
    if (deed?.retired && typeof deed.name === "string" && deed.name.endsWith(".coupon")) {
      if (!isPublicDeedForView(e, deed, audited)) continue;
      retiredCoupons.add(deed.name);
    }
  }

  const actionMix = new Map<string, number>();
  const dailyMints = new Map<string, { day: string; roots: number; emoji: number; subs: number; coupons: number; total: number }>();
  const seenMintDeedIds = new Set<string>();
  let mintCount = 0;
  let mintVolumeRaw = 0n;

  const receiptEntries = Object.entries(raw.receipts || {})
    .filter(([k, r]) => {
      if (!r || r.status !== "succeeded") return false;
      if (!audited) return true;
      return isPublicProtocolReceipt(e, r, raw.deeds, treasuryPublic) || (!hiddenReference(k) && !hiddenReference(r));
    })
    .sort(([, a], [, b]) => Number(a?.sequence || 0) - Number(b?.sequence || 0));

  for (const [, r] of receiptEntries) {
    if (r.signer) registryUsers.add(String(r.signer));
    const res = (r.result || {}) as Record<string, any>;
    const act =
      (r as any).action ||
      (res.deedId && !res.name && !res.auctionId && res.owner === r.signer
        ? "register"
        : res.cid
          ? "profile"
          : res.primary !== undefined
            ? "primary"
            : "other");
    actionMix.set(String(act), (actionMix.get(String(act)) || 0) + 1);

    const deedId = res.deedId;
    const tMs = Number(r.time || 0) * 1000;
    if (typeof deedId === "string" && deedId && !seenMintDeedIds.has(deedId)) {
      const deed = raw.deeds?.[deedId];
      if (deed && deed.name && isPublicDeedForView(e, deed, audited)) {
        seenMintDeedIds.add(deedId);
        const info = classifyStatsName(deed.name);
        if (Number.isFinite(tMs) && tMs > 0) {
          const day = new Date(tMs).toISOString().slice(0, 10);
          let b = dailyMints.get(day);
          if (!b) {
            b = { day, roots: 0, emoji: 0, subs: 0, coupons: 0, total: 0 };
            dailyMints.set(day, b);
          }
          if (info.category === "coupon") b.coupons++;
          else if (info.isSub) b.subs++;
          else if (info.category === "single-emoji") b.emoji++;
          else b.roots++;
          b.total++;
        }
        if (
          !deed.parentId &&
          typeof res.owner === "string" &&
          res.name === undefined &&
          res.auctionId === undefined &&
          r.signer === res.owner &&
          (!escrowAddr || r.signer !== escrowAddr) &&
          (!treasuryAddr || r.signer !== treasuryAddr)
        ) {
          mintCount++;
          mintVolumeRaw += info.tier === "premium" ? STATS_PREM_MINT_MICROS : STATS_STD_MINT_MICROS;
        }
      }
    }
  }

  const holders = [...holderMap.values()].sort((a, b) => b.total - a.total || a.owner.localeCompare(b.owner));
  const gini = computeStatsGini(holders.map((h) => h.total));
  let cum = 0;
  let nakamoto50 = 0;
  for (const h of holders) {
    cum += h.total;
    nakamoto50++;
    if (cum >= totalActive * 0.5) break;
  }
  const sumTop = (k: number) => holders.slice(0, k).reduce((acc, h) => acc + h.total, 0);
  const holderTiers = [
    { label: "1 domain", count: 0 },
    { label: "2 – 5 domains", count: 0 },
    { label: "6 – 20 domains", count: 0 },
    { label: "21 – 100 domains", count: 0 },
    { label: "100+ domains (whales)", count: 0 },
  ];
  for (const h of holders) {
    if (h.total === 1) holderTiers[0]!.count++;
    else if (h.total <= 5) holderTiers[1]!.count++;
    else if (h.total <= 20) holderTiers[2]!.count++;
    else if (h.total <= 100) holderTiers[3]!.count++;
    else holderTiers[4]!.count++;
  }

  return {
    payload: {
      schema: "poa-domains.stats.v1",
      sequence: raw.sequence,
      stateHash: e.stateHash(),
      totalActive,
      rootCount,
      subCount,
      activeCoupons,
      redeemedCoupons: retiredCoupons.size,
      uniqueHolders: holders.length,
      mintCount,
      mintVolumeMicros: mintVolumeRaw.toString(),
      catCounts,
      lenBuckets,
      actionMix: [...actionMix.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
      dailyMints: [...dailyMints.values()].sort((a, b) => a.day.localeCompare(b.day)),
      parentCounts: [...parentCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      holderTiers,
      gini,
      nakamoto50,
      top1Share: sumTop(1),
      top5Share: sumTop(5),
      top10Share: sumTop(10),
      avgPerHolder: holders.length ? totalActive / holders.length : 0,
      medianPerHolder: statsMedianNum(holders.map((h) => h.total)),
      topHolders: holders.slice(0, 25),
      profileStats,
      primaryNames,
    },
    registryUsers,
  };
}

export function publicRegistryStats(
  e: Engine,
  options: {
    escrowAddress?: string | null;
    treasuryAddress?: string | null;
    extraUsers?: Iterable<string>;
    marketParticipantsIncluded?: boolean;
  } = {},
): PublicRegistryStatsPayload {
  const base = buildPublicRegistryStatsBase(e, options);
  const allUsers = new Set(base.registryUsers);
  if (options.extraUsers) {
    for (const addr of options.extraUsers) {
      if (addr) allUsers.add(addr);
    }
  }
  return {
    ...base.payload,
    observedServerTime: e.observedTime(),
    uniqueUsers: allUsers.size,
    marketParticipantsIncluded: Boolean(options.marketParticipantsIncluded),
  };
}
