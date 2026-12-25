/** Sanitized public views and payer-authenticated commands. Never exports a journal or signing material. */
import { Auction, Escrow, EscrowArchiveStore, State, SubListing } from "./escrow.js";
import { verifyCommand, address, decimal, micros } from "./escrow-codec.js";
import { exact, Fault, need, parseJSON } from "../src/core.js";
const PUBLIC_ACTIONS=new Set(["intent","detect","withdraw","open","list","bid","buy","cancel","expire","settle","repair-title","issue","list-sub","cancel-sub","buy-sub","view"]);
const WAIT_TIME_WINDOW_PER_TYPE = 50;
const MAX_PURCHASE_SESSION_MS = 24 * 60 * 60 * 1000;
const MAX_BATCH_REUSE_MS = 30 * 60 * 1000;
const MAX_SALE_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export interface WaitTimeTelemetry {
  averageMs: number | null;
  averageMinutes: number | null;
  purchaseAverageMs: number | null;
  purchaseAverageMinutes: number | null;
  purchaseSamples: number;
  saleAverageMs: number | null;
  saleAverageMinutes: number | null;
  saleSamples: number;
  totalSamples: number;
  windowPerType: number;
}
export interface WaitTimeRegistryInput {
  treasury?: string;
  receipts?: Record<string, { signer?: string; time?: number; status?: string; result?: Record<string, unknown> }>;
}
/** Aggregate purchase & sale completion timing telemetry (sanitized counts & averages only). */
export function waitTimeTelemetry(s: State, registry?: WaitTimeRegistryInput): WaitTimeTelemetry {
  type DepositEntry = { txMs: number | null; intentMs: number | null; sortMs: number; usedCount: number };
  const depositsByPayer = new Map<string, DepositEntry[]>();
  for (const dep of Object.values(s.deposits ?? {})) {
    if (!dep || !dep.tx || typeof dep.payer !== "string" || !dep.payer) continue;
    const tx = s.credited?.[dep.tx];
    const txMs = tx && typeof tx.ts === "number" && Number.isFinite(tx.ts) && tx.ts > 0 ? tx.ts * 1000 : null;
    const intentMs = typeof dep.createdAt === "number" && Number.isFinite(dep.createdAt) && dep.createdAt > 0 ? dep.createdAt : null;
    // A valid deposit transfer embeds the server-created intent hash in its memo, so it cannot precede intentMs.
    const clampedTxMs = txMs !== null && intentMs !== null ? Math.max(txMs, intentMs) : txMs;
    const sortMs = clampedTxMs ?? intentMs;
    if (sortMs === null) continue;
    let list = depositsByPayer.get(dep.payer);
    if (!list) {
      list = [];
      depositsByPayer.set(dep.payer, list);
    }
    list.push({ txMs: clampedTxMs, intentMs, sortMs, usedCount: 0 });
  }
  for (const list of depositsByPayer.values()) list.sort((a, b) => a.sortMs - b.sortMs);

  const purchases: { buyer: string; completedAtMs: number }[] = [];
  const treasury = typeof registry?.treasury === "string" ? registry.treasury : "";
  for (const r of Object.values(registry?.receipts ?? {})) {
    if (!r || r.status !== "succeeded" || !r.result || typeof r.result !== "object") continue;
    if (typeof r.result.deedId !== "string" || typeof r.result.owner !== "string") continue;
    if (r.result.name !== undefined || r.result.auctionId !== undefined) continue;
    if (typeof r.signer !== "string" || r.signer !== r.result.owner) continue;
    if (treasury && r.signer === treasury) continue;
    if (typeof r.time !== "number" || !Number.isFinite(r.time) || r.time <= 0) continue;
    purchases.push({ buyer: r.signer, completedAtMs: r.time * 1000 });
  }
  for (const listing of Object.values(s.subListings ?? {})) {
    for (const sold of listing?.sold ?? []) {
      if (typeof sold?.buyer === "string" && typeof sold.at === "number" && Number.isFinite(sold.at) && sold.at > 0) {
        purchases.push({ buyer: sold.buyer, completedAtMs: sold.at });
      }
    }
  }
  purchases.sort((a, b) => a.completedAtMs - b.completedAtMs);

  const purchaseDurations: number[] = [];
  for (const p of purchases) {
    const list = depositsByPayer.get(p.buyer);
    if (!list || !list.length) continue;
    let matched: { entry: DepositEntry; startMs: number } | null = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i]!;
      const startMs =
        entry.txMs !== null && entry.txMs <= p.completedAtMs
          ? entry.txMs
          : entry.intentMs !== null && entry.intentMs <= p.completedAtMs
            ? entry.intentMs
            : null;
      if (startMs !== null) {
        matched = { entry, startMs };
        break;
      }
    }
    if (!matched) continue;
    const deltaMs = p.completedAtMs - matched.startMs;
    const limitMs = matched.entry.usedCount === 0 ? MAX_PURCHASE_SESSION_MS : MAX_BATCH_REUSE_MS;
    if (deltaMs >= 0 && deltaMs <= limitMs) {
      purchaseDurations.push(deltaMs);
    }
    matched.entry.usedCount++;
  }
  const recentPurchases = purchaseDurations.slice(-WAIT_TIME_WINDOW_PER_TYPE);

  const saleRows: { doneMs: number; durationMs: number }[] = [];
  for (const a of Object.values(s.auctions ?? {})) {
    if (!a || a.status !== "COMPLETE") continue;
    const history = Array.isArray(a.history) ? a.history : [];
    let doneMs: number | null = null;
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (h && typeof h.event === "string" && /complete/i.test(h.event) && typeof h.at === "number" && Number.isFinite(h.at) && h.at > 0) {
        doneMs = h.at;
        break;
      }
    }
    if (doneMs === null) continue;
    let startMs: number | null = null;
    if (a.kind === "fixed") {
      const buyEvent = history.find(
        (h) => h && typeof h.event === "string" && /Purchase paid|Purchase reserved/i.test(h.event) && typeof h.at === "number" && Number.isFinite(h.at) && h.at > 0,
      );
      startMs = buyEvent?.at ?? (typeof a.closes === "number" && Number.isFinite(a.closes) && a.closes > 0 ? a.closes : null);
    } else {
      startMs = typeof a.closes === "number" && Number.isFinite(a.closes) && a.closes > 0 ? a.closes : null;
    }
    if (startMs === null || doneMs < startMs) continue;
    const durationMs = doneMs - startMs;
    if (durationMs <= MAX_SALE_DURATION_MS) saleRows.push({ doneMs, durationMs });
  }
  saleRows.sort((a, b) => a.doneMs - b.doneMs);
  const recentSales = saleRows.slice(-WAIT_TIME_WINDOW_PER_TYPE).map((r) => r.durationMs);

  const meanMs = (arr: number[]): number | null =>
    arr.length ? Math.round(arr.reduce((sum, v) => sum + v, 0) / arr.length) : null;
  const toMinutes = (ms: number | null): number | null =>
    ms === null ? null : Math.round((ms / 60000) * 10) / 10;

  const combined = [...recentPurchases, ...recentSales];
  const averageMs = meanMs(combined);
  const purchaseAverageMs = meanMs(recentPurchases);
  const saleAverageMs = meanMs(recentSales);

  return {
    averageMs,
    averageMinutes: toMinutes(averageMs),
    purchaseAverageMs,
    purchaseAverageMinutes: toMinutes(purchaseAverageMs),
    purchaseSamples: recentPurchases.length,
    saleAverageMs,
    saleAverageMinutes: toMinutes(saleAverageMs),
    saleSamples: recentSales.length,
    totalSamples: combined.length,
    windowPerType: WAIT_TIME_WINDOW_PER_TYPE,
  };
}
export const MARKET_QUERY_KEYS = [
  "name", "status", "kind", "phase",
  "sort", "order", "minPrice", "maxPrice",
  "closesBefore", "tier", "limit", "cursor", "since",
] as const;
const MARKET_QUERY_KEY_SET = new Set<string>(MARKET_QUERY_KEYS);
const STATUS_VALUES = new Set(["OPEN", "SETTLING", "COMPLETE", "CANCELLED"]);
const KIND_VALUES = new Set(["auction", "fixed"]);
const PHASE_VALUES = new Set(["live", "queued", "closed", "all"]);
const SORT_VALUES = new Set(["closes", "price", "created"]);
const ORDER_VALUES = new Set(["asc", "desc"]);
const TIER_VALUES = new Set(["standard", "premium"]);
const PREMIUM_WINDOW_MS = 86400000;
const MAX_CLOSES_BEFORE_SEC = 999999999999;

export type MarketSort = "closes" | "price" | "created";
export type MarketOrder = "asc" | "desc";
export type MarketTier = "standard" | "premium";
interface MarketCursorTuple { bucket: 0 | 1; key: bigint; id: string; }
export interface ParsedMarketQuery {
  name?: string;
  status?: "OPEN" | "SETTLING" | "COMPLETE" | "CANCELLED";
  kind?: "auction" | "fixed";
  phase?: "live" | "queued" | "closed" | "all";
  sort: MarketSort;
  order: MarketOrder;
  minPriceMicros?: bigint;
  maxPriceMicros?: bigint;
  closesBefore?: number;
  tier?: MarketTier;
  limit: number;
  cursorTuple?: MarketCursorTuple;
  since?: number;
}

function parsePoaDecimalMicros(value: unknown): bigint {
  need(typeof value === "string" && /^(0|[1-9][0-9]{0,12})(?:\.([0-9]{1,6}))?$/.test(value), "ESCROW_AMOUNT");
  const dot = value.indexOf(".");
  if (dot < 0) return BigInt(value) * 1000000n;
  return BigInt(value.slice(0, dot)) * 1000000n + BigInt(value.slice(dot + 1).padEnd(6, "0"));
}

function parseNonNegInt(value: unknown, max: number, code: string): number {
  need(typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/.test(value), code);
  const n = Number(value);
  need(Number.isSafeInteger(n) && n >= 0 && n <= max, code);
  return n;
}

function encodeMarketCursor(sort: MarketSort, order: MarketOrder, t: MarketCursorTuple): string {
  const raw = `v1|${sort}|${order}|${t.bucket}|${t.key.toString()}|${t.id}`;
  return Buffer.from(raw, "utf8").toString("base64url");
}

function decodeMarketCursor(token: unknown, expectedSort: MarketSort, expectedOrder: MarketOrder): MarketCursorTuple {
  need(typeof token === "string" && token.length >= 16 && token.length <= 256 && /^[A-Za-z0-9_-]+$/.test(token), "PAGE_CURSOR");
  let decoded: string;
  try {
    const bytes = Buffer.from(token, "base64url");
    need(bytes.toString("base64url") === token, "PAGE_CURSOR");
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (e) {
    if (e instanceof Fault) throw e;
    throw new Fault("PAGE_CURSOR");
  }
  const parts = decoded.split("|");
  need(parts.length === 6 && parts[0] === "v1" && parts[1] === expectedSort && parts[2] === expectedOrder, "PAGE_CURSOR");
  need(parts[3] === "0" || parts[3] === "1", "PAGE_CURSOR");
  const bucket: 0 | 1 = parts[3] === "1" ? 1 : 0;
  need(/^(0|[1-9][0-9]{0,20})$/.test(parts[4]!), "PAGE_CURSOR");
  if (expectedSort === "closes") {
    need(bucket === 1 ? parts[4] === "0" : parts[4] !== "0", "PAGE_CURSOR");
  } else {
    need(bucket === 0, "PAGE_CURSOR");
  }
  need(/^[0-9a-f]{64}$/.test(parts[5]!), "PAGE_CURSOR");
  return { bucket, key: BigInt(parts[4]!), id: parts[5]! };
}

export function parseMarketQuery(query: Record<string, string> = {}): ParsedMarketQuery {
  for (const key of Object.keys(query)) {
    need(MARKET_QUERY_KEY_SET.has(key), "QUERY_NOT_ALLOWED");
  }
  const out: ParsedMarketQuery = { sort: "closes", order: "asc", limit: 50 };
  if (query.name !== undefined) {
    need(typeof query.name === "string" && query.name.length > 0 && query.name.length <= 256, "ESCROW_NAME");
    out.name = query.name;
  }
  if (query.status !== undefined) {
    need(STATUS_VALUES.has(query.status), "INVALID_REQUEST");
    out.status = query.status as ParsedMarketQuery["status"];
  }
  if (query.kind !== undefined) {
    need(KIND_VALUES.has(query.kind), "ESCROW_MARKET_KIND");
    out.kind = query.kind as ParsedMarketQuery["kind"];
  }
  if (query.phase !== undefined) {
    need(PHASE_VALUES.has(query.phase), "INVALID_REQUEST");
    out.phase = query.phase as ParsedMarketQuery["phase"];
  }
  if (query.sort !== undefined) {
    need(SORT_VALUES.has(query.sort), "INVALID_REQUEST");
    out.sort = query.sort as MarketSort;
  }
  if (query.order !== undefined) {
    need(ORDER_VALUES.has(query.order), "INVALID_REQUEST");
    out.order = query.order as MarketOrder;
  }
  if (query.minPrice !== undefined) out.minPriceMicros = parsePoaDecimalMicros(query.minPrice);
  if (query.maxPrice !== undefined) out.maxPriceMicros = parsePoaDecimalMicros(query.maxPrice);
  if (out.minPriceMicros !== undefined && out.maxPriceMicros !== undefined) {
    need(out.minPriceMicros <= out.maxPriceMicros, "ESCROW_AMOUNT");
  }
  if (query.closesBefore !== undefined) out.closesBefore = parseNonNegInt(query.closesBefore, MAX_CLOSES_BEFORE_SEC, "INTEGER");
  if (query.tier !== undefined) {
    need(TIER_VALUES.has(query.tier), "INVALID_REQUEST");
    out.tier = query.tier as MarketTier;
  }
  if (query.limit !== undefined) {
    need(typeof query.limit === "string" && /^[1-9][0-9]{0,2}$/.test(query.limit) && Number(query.limit) <= 100, "PAGE_LIMIT");
    out.limit = Number(query.limit);
  }
  if (query.since !== undefined) out.since = parseNonNegInt(query.since, Number.MAX_SAFE_INTEGER, "INTEGER");
  if (query.cursor !== undefined) out.cursorTuple = decodeMarketCursor(query.cursor, out.sort, out.order);
  return out;
}

function isAwaitingFirstBid(a: Auction): boolean {
  return a.status === "OPEN" && (a.kind ?? "auction") !== "fixed" && a.high === null && a.closes === 0;
}
function auctionPhase(a: Auction, nowMs: number): "live" | "queued" | "closed" {
  if (a.status !== "OPEN") return "closed";
  if (isAwaitingFirstBid(a)) return "queued";
  if (a.closes > 0 && nowMs >= a.closes) return "closed";
  return "live";
}
function auctionTier(a: Auction): MarketTier {
  return (a.window ?? a.quiet) >= PREMIUM_WINDOW_MS ? "premium" : "standard";
}
function effectivePriceMicros(a: Auction): bigint {
  return a.high ? BigInt(a.high.amount) : BigInt(a.reserve);
}
function updatedSequenceOf(a: Auction, stateSeq: number): number {
  return typeof a.updatedSequence === "number" ? a.updatedSequence : (stateSeq > 0 ? 1 : 0);
}
function tupleOf(a: Auction, sort: MarketSort): MarketCursorTuple {
  if (sort === "closes") {
    const closes = a.closes > 0 ? a.closes : 0;
    return { bucket: closes > 0 ? 0 : 1, key: BigInt(closes), id: a.id };
  }
  if (sort === "price") {
    return { bucket: 0, key: effectivePriceMicros(a), id: a.id };
  }
  return { bucket: 0, key: BigInt(a.createdAt && a.createdAt > 0 ? a.createdAt : 0), id: a.id };
}
function compareMarketTuple(a: MarketCursorTuple, b: MarketCursorTuple, order: MarketOrder): number {
  if (a.bucket !== b.bucket) return a.bucket - b.bucket;
  if (a.key !== b.key) {
    const diff = a.key < b.key ? -1 : 1;
    return order === "asc" ? diff : -diff;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function projectMarketItem(s: State, a: Auction, autoSettleDefault = false, minQueuedWindowMs = 0) {
  // Same public item shape as marketView on main (autoSettle, open fixed-price closes=0,
  // queued legacy 1h -> standard window display, COMPLETE settlement fallback).
  const reserveMicros=BigInt(a.reserve);
  const highMicros=a.high?BigInt(a.high.amount):null;
  const minNext=highMicros===null?reserveMicros:(highMicros*11n)/10n+1n;
  const effectiveMin=minNext>reserveMicros?minNext:reserveMicros;
  const kind=a.kind??"auction";
  const awaitingFirstBid=a.status==="OPEN"&&kind!=="fixed"&&a.high===null&&a.closes===0;
  const openFixed=a.status==="OPEN"&&kind==="fixed"&&a.high===null;
  const bidders=[...new Set((a.history??[]).map(h=>h.payer).filter((x):x is string=>typeof x==="string"&&x.length>0))];
  if(a.high?.payer&&!bidders.includes(a.high.payer))bidders.push(a.high.payer);
  const startedAt=a.startedAt??(kind!=="fixed"&&a.high!==null?(a.history?.find(h=>h.amount)?.at??a.createdAt??null):null);
  const st=s.settlements[a.id];
  const autoSettle=Boolean(a.autoSettle||st?.auto||(autoSettleDefault&&a.status==="OPEN"));
  const rawWin=a.window??a.quiet,rawQuiet=a.quiet;
  const bumpQueued=awaitingFirstBid&&minQueuedWindowMs>0&&rawWin===3600000;
  const viewWindow=bumpQueued?Math.max(rawWin,minQueuedWindowMs):rawWin;
  const viewQuiet=bumpQueued?Math.max(rawQuiet,minQueuedWindowMs):rawQuiet;
  return {
    id:a.id,name:a.name,seller:a.seller,kind,price:decimal(reserveMicros),
    minimumNextBid:decimal(effectiveMin),
    status:a.status,closes:openFixed?0:a.closes,window:viewWindow,quiet:viewQuiet,
    createdAt:a.createdAt??null,startedAt,awaitingFirstBid,autoSettle,
    high:a.high?{payer:a.high.payer,amount:decimal(highMicros!)}:null,
    bidders,
    settlement:st?.status??(a.status==="COMPLETE"?"COMPLETE":null),
    history:(a.history??[{event:a.status,at:a.createdAt??0}]).slice(-100).map(h=>({...h,...(h.amount?{amount:decimal(BigInt(h.amount))}:{})})),
  };
}

export function marketPage(s: State, query: Record<string, string> = {}, nowMs = Date.now(), autoSettleDefault = false, minQueuedWindowMs = 0) {
  const q = parseMarketQuery(query);
  const all = Object.values(s.auctions);
  let live = 0, queued = 0, closed = 0, fixed = 0;
  for (const a of all) {
    if ((a.kind ?? "auction") === "fixed") {
      if (a.status === "OPEN") fixed++;
      else closed++;
    } else {
      const ph = auctionPhase(a, nowMs);
      if (ph === "live") live++;
      else if (ph === "queued") queued++;
      else closed++;
    }
  }
  const matched = all.filter(a => {
    const kind = a.kind ?? "auction";
    if (q.name !== undefined && a.name !== q.name) return false;
    if (q.status !== undefined && a.status !== q.status) return false;
    if (q.kind !== undefined && kind !== q.kind) return false;
    if (q.phase !== undefined && q.phase !== "all" && auctionPhase(a, nowMs) !== q.phase) return false;
    if (q.tier !== undefined && auctionTier(a) !== q.tier) return false;
    if (q.minPriceMicros !== undefined || q.maxPriceMicros !== undefined) {
      const eff = effectivePriceMicros(a);
      if (q.minPriceMicros !== undefined && eff < q.minPriceMicros) return false;
      if (q.maxPriceMicros !== undefined && eff > q.maxPriceMicros) return false;
    }
    if (q.closesBefore !== undefined) {
      if (kind === "fixed") return false;
      if (auctionPhase(a, nowMs) !== "live") return false;
      if (!(a.closes > 0 && a.closes < q.closesBefore * 1000)) return false;
    }
    if (q.since !== undefined && updatedSequenceOf(a, s.sequence) <= q.since) return false;
    return true;
  });
  const total = matched.length;
  const decorated = matched.map(a => ({ a, tuple: tupleOf(a, q.sort) }));
  decorated.sort((x, y) => compareMarketTuple(x.tuple, y.tuple, q.order));
  const afterCursor = q.cursorTuple
    ? decorated.filter(x => compareMarketTuple(x.tuple, q.cursorTuple!, q.order) > 0)
    : decorated;
  const hasMore = afterCursor.length > q.limit;
  const slice = afterCursor.slice(0, q.limit);
  const nextCursor = hasMore ? encodeMarketCursor(q.sort, q.order, slice[slice.length - 1]!.tuple) : null;
  return {
    items: slice.map(x => projectMarketItem(s, x.a, autoSettleDefault, minQueuedWindowMs)),
    total,
    counts: { live, queued, closed, fixed },
    nextCursor,
    hasMore,
    sequence: s.sequence,
    serverTime: nowMs,
  };
}
export function marketView(s: State, name?: string, autoSettleDefault = false, minQueuedWindowMs = 0) {
  const filtered = Object.values(s.auctions).filter(a=>name===undefined||a.name===name);
  const active = filtered.filter(a=>a.status==="OPEN"||a.status==="SETTLING");
  const completed = filtered.filter(a=>a.status==="COMPLETE");
  const rest = filtered.filter(a=>a.status!=="OPEN"&&a.status!=="SETTLING"&&a.status!=="COMPLETE");
  const selected = [...active, ...completed.slice(-1500), ...rest.slice(-100)];
  return selected.map(a=>projectMarketItem(s, a, autoSettleDefault, minQueuedWindowMs));
}
export function subnameView(s: State, parent?: string, isLive?: (listing: SubListing) => boolean) {
  const mapped = Object.values(s.subListings??{})
    .filter(l=>parent===undefined||l.parent===parent)
    .map(l=>({
      id:l.id,parent:l.parent,parentDeedId:l.parentDeedId,ownerVersion:l.ownerVersion,seller:l.seller,price:decimal(BigInt(l.price)),
      status:l.status==="OPEN"&&isLive&&!isLive(l)?"CANCELLED":l.status,
      createdAt:l.createdAt,
      sold:l.sold.slice(-100).map(x=>({name:x.name,buyer:x.buyer,at:x.at})),
    }));
  const active = mapped.filter(l=>l.status==="OPEN");
  const soldHistory = mapped.filter(l=>l.status!=="OPEN"&&l.sold.length>0).slice(-1000);
  const emptyClosed = mapped.filter(l=>l.status!=="OPEN"&&l.sold.length===0).slice(-100);
  return [...active,...soldHistory,...emptyClosed];
}
const ORDER_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_ORDER_RESULT_KEYS = ["issued","price","payment","intent","memo","to","payer","auction","listing","ok","alreadyCredited","subname","name","refund","status","amount"] as const;
export interface RequestArchiveSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}
function sanitizeOrderResult(raw: unknown): Record<string, string | number | boolean | null> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: Record<string, string | number | boolean | null> = {};
  for (const k of SAFE_ORDER_RESULT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    const v = src[k];
    if (v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}
function parseViewOrderKeys(params: Record<string, unknown>): string[] {
  const names = Object.keys(params);
  if (names.length === 0) return [];
  if (names.length === 1 && names[0] === "key") {
    const k = params.key;
    need(typeof k === "string" && ORDER_KEY_RE.test(k), "ESCROW_COMMAND_SCHEMA");
    return [k as string];
  }
  if (names.length === 1 && names[0] === "keys") {
    const list = params.keys;
    need(Array.isArray(list) && list.length >= 1 && list.length <= 20, "ESCROW_COMMAND_SCHEMA");
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list as unknown[]) {
      need(typeof item === "string" && ORDER_KEY_RE.test(item), "ESCROW_COMMAND_SCHEMA");
      if (!seen.has(item as string)) { seen.add(item as string); out.push(item as string); }
    }
    return out;
  }
  need(false, "ESCROW_COMMAND_SCHEMA");
}
function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}
export function accountView(
  s:State,
  payer:string,
  archive?:EscrowArchiveStore,
  requestArchiveSql?:RequestArchiveSql,
  orderKeys?:readonly string[],
){
  address(payer);
  const lockedMicros=Object.values(s.auctions).reduce((sum,a)=>a.status==="OPEN"&&a.high?.payer===payer?sum+BigInt(a.high.amount):sum,0n);
  const liveDeposits=Object.entries(s.deposits).filter(([,d])=>d.payer===payer).map(([id,d])=>({intent:id,amount:d.amount,status:d.tx?"final":"waiting",txid:d.tx,createdAt:d.createdAt??null}));
  const liveDepIds=new Set(liveDeposits.map(d=>d.intent));
  const archivedDeposits=archive&&liveDeposits.length<100
    ? archive.listDeposits(payer,100-liveDeposits.length).filter(d=>!liveDepIds.has(d.intent)).map(d=>({intent:d.intent,amount:d.amount,status:"final",txid:d.tx,createdAt:d.createdAt}))
    : [];
  const liveRefunds=Object.values(s.payments).filter(p=>p.kind==="refund"&&p.to===payer).map(p=>({id:p.id,amount:decimal(BigInt(p.amount)),status:p.status,txid:p.txid,day:p.day}));
  const liveRefundIds=new Set(liveRefunds.map(r=>r.id));
  const archivedRefunds=archive&&liveRefunds.length<100
    ? archive.listRefunds(payer,100-liveRefunds.length).filter(r=>!liveRefundIds.has(r.id)).map(r=>({id:r.id,amount:decimal(BigInt(r.amount)),status:r.status,txid:r.txid,day:r.day}))
    : [];
  const prefix=payer+":";
  const seenOrderKeys=new Set<string>();
  const recentOrders:{key:string;status:"COMMITTED";source:"live"|"archive";result:Record<string,string|number|boolean|null>|null}[]=[];
  const liveEntries=Object.entries(s.requests).filter(([rk])=>rk.startsWith(prefix));
  for(let i=liveEntries.length-1;i>=0&&recentOrders.length<50;i--){
    const [rk,rec]=liveEntries[i]!;
    const key=rk.slice(prefix.length);
    if(!ORDER_KEY_RE.test(key)||seenOrderKeys.has(key))continue;
    seenOrderKeys.add(key);
    recentOrders.push({key,status:"COMMITTED",source:"live",result:sanitizeOrderResult(rec?.result)});
  }
  if(requestArchiveSql&&recentOrders.length<50){
    try{
      const rows=requestArchiveSql.exec(
        "SELECT rk, result FROM escrow_request_archive WHERE rk LIKE ? ESCAPE '\\' ORDER BY rk DESC LIMIT 50",
        escapeSqlLike(prefix)+"%",
      ).toArray();
      for(const row of rows){
        if(recentOrders.length>=50)break;
        const rk=String(row.rk??"");
        if(!rk.startsWith(prefix))continue;
        const key=rk.slice(prefix.length);
        if(!ORDER_KEY_RE.test(key)||seenOrderKeys.has(key))continue;
        let parsed:unknown=null;
        try{parsed=JSON.parse(String(row.result??"null"));}catch{parsed=null;}
        seenOrderKeys.add(key);
        recentOrders.push({key,status:"COMMITTED",source:"archive",result:sanitizeOrderResult(parsed)});
      }
    }catch{ /* Table may be absent in synthetic unit-test stores. */ }
  }
  const orderLookups=orderKeys&&orderKeys.length>0
    ? orderKeys.map((key)=>{
      const rk=prefix+key;
      const liveHit=Object.prototype.hasOwnProperty.call(s.requests,rk)?s.requests[rk]:undefined;
      if(liveHit){
        return {key,status:"COMMITTED" as const,source:"live" as const,result:sanitizeOrderResult(liveHit.result)};
      }
      const archHit=archive?.getRequest(rk)??null;
      if(archHit){
        return {key,status:"COMMITTED" as const,source:"archive" as const,result:sanitizeOrderResult(archHit.result)};
      }
      return {key,status:"NOT_FOUND" as const,source:null,result:null};
    })
    : undefined;
  return {
    payer,available:decimal(BigInt(s.available[payer]??"0")),lockedInAuctions:decimal(lockedMicros),
    deposits:[...archivedDeposits,...liveDeposits].slice(-100),
    refunds:[...archivedRefunds,...liveRefunds].slice(-100),
    recentOrders,
    ...(orderLookups?{orderLookups}:{}),
  };
}
export async function publicCommand(getEscrow:()=>Escrow,packetText:string,registryId:string,endpoint:string,now=Date.now(),operational=true,requestArchiveSql?:RequestArchiveSql){
  need(["intent","withdraw","account","command"].includes(endpoint),"ESCROW_ROUTE");
  const packet=parseJSON(packetText),c=verifyCommand(packet,registryId,Math.floor(now/1000));
  need(c.expires<=Math.floor(now/1000)+3600,"ESCROW_COMMAND_EXPIRY");need(PUBLIC_ACTIONS.has(c.action),"ESCROW_ACTION");
  const expected:Record<string,string>={intent:"intent",withdraw:"withdraw",account:"view"};
  if(expected[endpoint])need(c.action===expected[endpoint],"ESCROW_ENDPOINT_ACTION");
  const escrow=getEscrow();
  if(c.action==="view"){const orderKeys=parseViewOrderKeys(c.params);return {action:c.action,account:accountView(escrow.peekState(),c.actor,escrow.journal.archive,requestArchiveSql,orderKeys)};}
  need(operational,"ESCROW_OPERATOR_SETUP_HELD");
  if(c.action==="intent")need(micros(c.params.amount)<=micros(escrow.policy.perTx),"ESCROW_PAYOUT_LIMIT");
  const result=await escrow.command(c);
  return {action:c.action,result,account:accountView(escrow.peekState(),c.actor,escrow.journal.archive,requestArchiveSql)};
}
