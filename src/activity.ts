/** Public pollable Activity feed builder & query validator (pure, zero I/O). */
import { API_ORIGIN } from "./api-contract.js";
import { need } from "./core.js";

export const ACTIVITY_SCHEMA = "poa-domains.activity.v1";
export const MAX_ACTIVITY_ITEMS = 500;
export const DEFAULT_ACTIVITY_LIMIT = 100;
export const ACTIVITY_POLL_AFTER_MS = 5000;
export const ACTIVITY_CATEGORIES = Object.freeze(["all", "domain", "market", "other"] as const);
export const ACTIVITY_SORTS = Object.freeze(["newest", "oldest", "amount-desc", "amount-asc", "name-asc"] as const);

export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];
export type ActivitySort = (typeof ACTIVITY_SORTS)[number];

export interface ActivityQueryOptions {
  category: ActivityCategory;
  sort: ActivitySort;
  q: string;
  limit: number;
  sinceMs: number | null;
  sinceSequence: number | null;
}

export interface ActivityItem {
  id: string;
  kind: string;
  category: "domain" | "market" | "other";
  verb: string;
  icon: string;
  name: string;
  actor: string;
  actorPrimary: string | null;
  recipient: string;
  recipientPrimary: string | null;
  amount: string;
  amountPoa: string | null;
  sequence: number;
  atMs: number;
  atIso: string | null;
  detail: string;
  label: string;
  url: string | null;
}

export interface ActivityFeedResponse {
  schema: typeof ACTIVITY_SCHEMA;
  endpoint: string;
  sequence: number;
  stateHash: string | null;
  observedServerTime: number | null;
  serverTimeMs: number;
  pollAfterMs: number;
  total: number;
  matched: number;
  returned: number;
  filters: {
    category: ActivityCategory;
    sort: ActivitySort;
    q: string | null;
    sinceMs: number | null;
    sinceSequence: number | null;
    limit: number;
  };
  nextPollUrl: string;
  items: ActivityItem[];
}

const ALLOWED_KEYS = new Set(["category", "sort", "q", "limit", "sinceMs", "sinceSequence"]);

function parseUint(raw: string): number {
  need(/^[0-9]{1,16}$/.test(raw), "QUERY_NOT_ALLOWED");
  const n = Number(raw);
  need(Number.isSafeInteger(n) && n >= 0, "QUERY_NOT_ALLOWED");
  return n;
}

export function parseActivityQuery(query: Record<string, string> = {}): ActivityQueryOptions {
  for (const key of Object.keys(query)) need(ALLOWED_KEYS.has(key), "QUERY_NOT_ALLOWED");
  const category = (query.category ?? "all") as ActivityCategory;
  need((ACTIVITY_CATEGORIES as readonly string[]).includes(category), "QUERY_NOT_ALLOWED");
  const sort = (query.sort ?? "newest") as ActivitySort;
  need((ACTIVITY_SORTS as readonly string[]).includes(sort), "QUERY_NOT_ALLOWED");
  const q = String(query.q ?? "").trim();
  need(q.length <= 128, "QUERY_NOT_ALLOWED");
  let limit = DEFAULT_ACTIVITY_LIMIT;
  if (query.limit !== undefined) {
    limit = parseUint(query.limit);
    need(limit >= 1 && limit <= MAX_ACTIVITY_ITEMS, "QUERY_NOT_ALLOWED");
  }
  const sinceMs = query.sinceMs !== undefined ? parseUint(query.sinceMs) : null;
  const sinceSequence = query.sinceSequence !== undefined ? parseUint(query.sinceSequence) : null;
  return { category, sort, q, limit, sinceMs, sinceSequence };
}

function toMs(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
}

function poaShort(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(s)) return s;
  const [whole, frac = ""] = s.split(".");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole!;
}

function poaToMicros(raw: unknown): bigint {
  const s = String(raw ?? "").trim();
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(s)) return 0n;
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

function normalizeExactPoa(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  return `${whole}.${frac.padEnd(6, "0")}`;
}

function primaryNameFor(state: any, owner: string): string | null {
  if (!owner || !state?.primaryNames) return null;
  const name = state.primaryNames[owner];
  if (typeof name !== "string" || !name) return null;
  const activeId = state?.names?.[name]?.activeId;
  const deed = activeId ? state?.deeds?.[activeId] : null;
  if (!deed || deed.retired || deed.owner !== owner) return null;
  return name;
}

function categoryOf(kind: string): "domain" | "market" | "other" {
  if (!kind) return "other";
  return /^escrow-|auction|offer|bid/.test(kind) ? "market" : "domain";
}

function receiptMeta(receipt: any, state: any, fallbackName = "", hist: any = null) {
  const res = receipt?.result;
  const reqId = String(receipt?.requestId ?? "");
  const name = String(hist?.name || fallbackName || "");
  if (receipt?.status === "succeeded" && res && typeof res === "object") {
    if (typeof res.primaryName === "string" && res.primaryName) {
      return {
        icon: "⭐",
        verb: "Main domain",
        name: res.primaryName,
        actor: String(res.signer || receipt.signer || ""),
        recipient: "",
        detail: hist?.replacedPrimary ? `Replaced ${hist.replacedPrimary}` : "",
      };
    }
    if (Object.prototype.hasOwnProperty.call(res, "primaryName") && res.primaryName === null) {
      return { icon: "⭐", verb: "Main domain cleared", name, actor: String(receipt.signer || ""), recipient: "", detail: "" };
    }
    if (res.metadataVersion != null) {
      const fields = Array.isArray(hist?.profileFields) && hist.profileFields.length ? hist.profileFields.join(", ") : "";
      return {
        icon: "🪪",
        verb: "Profile updated",
        name,
        actor: String(receipt.signer || ""),
        recipient: "",
        detail: fields ? `Updated ${fields} (v${res.metadataVersion})` : `v${res.metadataVersion}`,
      };
    }
    if (res.recordsVersion != null) {
      const count = typeof hist?.recordsCount === "number" ? hist.recordsCount : null;
      return {
        icon: "🗂️",
        verb: "Records updated",
        name,
        actor: String(receipt.signer || ""),
        recipient: "",
        detail:
          count === 0
            ? `Cleared (v${res.recordsVersion})`
            : count !== null
              ? `${count} ${count === 1 ? "record" : "records"} (v${res.recordsVersion})`
              : `v${res.recordsVersion}`,
      };
    }
    if (res.offerId) {
      return { icon: "🤝", verb: "Offer published", name, actor: String(receipt.signer || ""), recipient: "", detail: "" };
    }
    if (res.deedId) {
      const deed = state?.deeds?.[res.deedId];
      const dName = String(res.name ?? deed?.name ?? name ?? "");
      const owner = String(res.owner || deed?.owner || "");
      if (reqId.startsWith("treasury-inventory-")) {
        return { icon: "🏛️", verb: "Treasury minted", name: dName, actor: owner || String(receipt.signer || ""), recipient: "", detail: "" };
      }
      if (reqId.startsWith("protocol-domain-")) {
        return { icon: "🏛️", verb: "Protocol minted", name: dName, actor: owner || String(receipt.signer || ""), recipient: "", detail: "" };
      }
      const seller =
        hist?.action === "escrowSettle"
          ? String(hist.actor || res.seller || receipt.signer || "")
          : String(res.seller || receipt.signer || "");
      if (seller && owner && seller !== owner) {
        const isHandover =
          /^(?:treasury-(?:settle|repair)-|escrow-settle-)/.test(reqId) ||
          Boolean(res.seller) ||
          hist?.action === "escrowSettle";
        return { icon: "🤝", verb: isHandover ? "Handover" : "Transferred", name: dName, actor: seller, recipient: owner, detail: "" };
      }
      if (res.name && (deed?.parentId || String(res.name).includes("."))) {
        return { icon: "🌱", verb: "Child purchase", name: dName, actor: owner || String(receipt.signer || ""), recipient: "", detail: "" };
      }
      return { icon: "🎉", verb: "Registered", name: dName, actor: owner || String(receipt.signer || ""), recipient: "", detail: "" };
    }
    if (res.auctionId) {
      return { icon: "🔨", verb: "Auction announced", name, actor: String(receipt.signer || ""), recipient: "", detail: "" };
    }
  }
  return {
    icon: receipt?.status === "rejected" ? "⚠️" : "🧾",
    verb: receipt?.status === "rejected" ? "Rejected" : "Registry action",
    name,
    actor: String(receipt?.signer || ""),
    recipient: "",
    detail: "",
  };
}

interface InternalItem extends ActivityItem {
  _micros: bigint;
}

export function buildActivityFeed(
  statePayload: any,
  escrowMarketItems: readonly any[] = [],
  options: Partial<ActivityQueryOptions> & { origin?: string; serverTimeMs?: number } = {},
): ActivityFeedResponse {
  const origin = String(options.origin || API_ORIGIN).replace(/\/+$/, "");
  const serverTimeMs = Number.isSafeInteger(options.serverTimeMs) ? Number(options.serverTimeMs) : Date.now();
  const category: ActivityCategory = options.category ?? "all";
  const sort: ActivitySort = options.sort ?? "newest";
  const q = String(options.q ?? "").trim();
  const limit = Math.min(MAX_ACTIVITY_ITEMS, Math.max(1, Number(options.limit ?? DEFAULT_ACTIVITY_LIMIT) || DEFAULT_ACTIVITY_LIMIT));
  const sinceMs = options.sinceMs ?? null;
  const sinceSequence = options.sinceSequence ?? null;

  const state = statePayload?.state && typeof statePayload.state === "object" ? statePayload.state : statePayload ?? {};
  const history = Array.isArray(statePayload?.history) ? statePayload.history : [];
  const histBySeq = new Map<number, any>();
  for (const h of history) {
    if (h && Number(h.sequence) > 0) histBySeq.set(Number(h.sequence), h);
  }
  const receiptsById = new Map<string, any>();
  const timeBySeq = new Map<number, number>();
  for (const r of Object.values(state?.receipts ?? {}) as any[]) {
    if (!r) continue;
    receiptsById.set("receipt:" + (r.intentId ?? r.sequence), r);
    if (r.sequence != null && Number(r.time) > 0) timeBySeq.set(Number(r.sequence), Number(r.time));
  }

  const makeUrl = (name: string, actor: string): string | null => {
    if (name) return `${origin}/d/${encodeURIComponent(name)}`;
    if (actor) {
      const p = primaryNameFor(state, actor) ?? actor;
      return `${origin}/p/${encodeURIComponent(p)}`;
    }
    return null;
  };

  const rawItems: InternalItem[] = [];
  const pushItem = (item: Omit<InternalItem, "actorPrimary" | "recipientPrimary" | "atIso" | "url">) => {
    const actorPrimary = item.actor ? primaryNameFor(state, item.actor) : null;
    const recipientPrimary = item.recipient ? primaryNameFor(state, item.recipient) : null;
    rawItems.push({
      ...item,
      actorPrimary,
      recipientPrimary,
      atIso: item.atMs > 0 ? new Date(item.atMs).toISOString() : null,
      url: makeUrl(item.name, item.actor || item.recipient),
    });
  };

  // Registry auctions
  const nowSec = Number(state?.time ?? 0);
  for (const a of Object.values(state?.auctions ?? {}) as any[]) {
    if (!a) continue;
    const openAt = Number(a.openAt ?? 0);
    const closeAt = a.high ? Math.max(openAt + Number(a.window ?? 0), Number(a.high.at ?? 0) + Number(a.quiet ?? 0)) : openAt + Number(a.window ?? 0);
    const seq = Number(a.sequence ?? 0);
    if (a.status !== "live") {
      const atMs = toMs(openAt || timeBySeq.get(seq) || 0);
      pushItem({
        id: `auction:${a.id}:final`,
        kind: "auction-final",
        category: "market",
        verb: "Auction closed",
        icon: "🔨",
        name: String(a.name ?? ""),
        actor: String(a.seller ?? ""),
        recipient: "",
        amount: "",
        amountPoa: null,
        sequence: seq,
        atMs,
        detail: String(a.status ?? ""),
        label: `${a.name} · ${a.status}`,
        _micros: 0n,
      });
    } else if (nowSec > 0 && nowSec < openAt) {
      const atMs = toMs(timeBySeq.get(seq) ?? 0);
      pushItem({
        id: `auction:${a.id}:upcoming`,
        kind: "auction-upcoming",
        category: "market",
        verb: "Auction scheduled",
        icon: "🔨",
        name: String(a.name ?? ""),
        actor: String(a.seller ?? ""),
        recipient: "",
        amount: "",
        amountPoa: null,
        sequence: seq,
        atMs,
        detail: "",
        label: `${a.name} · scheduled`,
        _micros: 0n,
      });
    } else {
      const atMs = toMs(a.high?.at ?? openAt ?? timeBySeq.get(seq) ?? 0);
      const isLive = !(nowSec > 0 && nowSec >= closeAt);
      pushItem({
        id: `auction:${a.id}:live`,
        kind: "auction-live",
        category: "market",
        verb: isLive ? "Auction live" : "Auction closed",
        icon: "🔨",
        name: String(a.name ?? ""),
        actor: String(a.high?.payer || a.seller || ""),
        recipient: "",
        amount: "",
        amountPoa: null,
        sequence: seq,
        atMs,
        detail: "",
        label: `${a.name} · ${a.high ? `high ${a.high.amount}` : `reserve ${a.reserve}`}`,
        _micros: 0n,
      });
    }
  }

  // Registry bids
  for (const b of Object.values(state?.bids ?? {}) as any[]) {
    if (!b) continue;
    const name = String(state?.auctions?.[b.auctionId]?.name ?? "");
    const seq = Number(b.sequence ?? 0);
    pushItem({
      id: `bid:${b.id ?? seq}`,
      kind: "bid",
      category: "market",
      verb: "Bid",
      icon: "🏷️",
      name,
      actor: String(b.payer ?? ""),
      recipient: "",
      amount: "",
      amountPoa: null,
      sequence: seq,
      atMs: toMs(b.at ?? timeBySeq.get(seq) ?? 0),
      detail: String(b.status ?? ""),
      label: `${name || String(b.auctionId ?? "").slice(0, 12)} · bid ${b.amount} · ${b.status}`,
      _micros: 0n,
    });
  }

  // Registry offers
  for (const o of Object.values(state?.offers ?? {}) as any[]) {
    if (!o) continue;
    const targetName = String(state?.deeds?.[o.parentId]?.name ?? "");
    const seq = Number(o.sequence ?? 0);
    const active = !o.cancelled && Number(o.uses ?? 0) < Number(o.maxUses ?? 0) && (nowSec <= 0 || nowSec < Number(o.validUntil ?? 0));
    pushItem({
      id: `offer:${o.id}`,
      kind: active ? "offer-active" : "offer",
      category: "market",
      verb: "Offer",
      icon: "🤝",
      name: targetName,
      actor: String(o.owner ?? ""),
      recipient: "",
      amount: "",
      amountPoa: null,
      sequence: seq,
      atMs: toMs(timeBySeq.get(seq) ?? 0),
      detail: `${o.kind} · ${active ? "active" : "closed"}`,
      label: `${targetName || String(o.parentId ?? "").slice(0, 12)} · ${o.kind} offer`,
      _micros: 0n,
    });
  }

  // Registry receipts
  for (const [id, r] of receiptsById) {
    const seq = Number(r.sequence ?? 0);
    const hist = seq > 0 ? histBySeq.get(seq) : null;
    const fallbackName = String(
      hist?.name ??
        r.result?.name ??
        (typeof r.result?.primaryName === "string" ? r.result.primaryName : "") ??
        (r.result?.deedId && state?.deeds?.[r.result.deedId]?.name) ??
        "",
    );
    const meta = receiptMeta(r, state, fallbackName, hist);
    const kind = r.result?.offerId
      ? "offer"
      : r.result?.auctionId
        ? "auction"
        : r.status === "rejected"
          ? "rejected"
          : "receipt";
    const cat =
      kind === "offer" || kind === "auction"
        ? "market"
        : r.result &&
            (r.result.primaryName !== undefined ||
              r.result.metadataVersion != null ||
              r.result.recordsVersion != null ||
              r.result.deedId)
          ? "domain"
          : "other";
    const label = [meta.icon, meta.verb, meta.name].filter(Boolean).join(" · ");
    pushItem({
      id,
      kind,
      category: cat,
      verb: meta.verb,
      icon: meta.icon,
      name: meta.name,
      actor: meta.actor,
      recipient: meta.recipient,
      amount: "",
      amountPoa: null,
      sequence: seq,
      atMs: toMs(r.time ?? hist?.time ?? 0),
      detail: meta.detail,
      label,
      _micros: 0n,
    });
  }

  // POA escrow market activity
  const pushEscrow = (
    id: string,
    kind: string,
    name: string,
    at: number,
    icon: string,
    verb: string,
    rawAmount: unknown,
    actor: unknown,
  ) => {
    const exact = normalizeExactPoa(rawAmount);
    const short = poaShort(rawAmount);
    const amount = short ? `${short} POA` : "";
    pushItem({
      id,
      kind,
      category: categoryOf(kind),
      verb,
      icon,
      name,
      actor: String(actor ?? ""),
      recipient: "",
      amount,
      amountPoa: exact,
      sequence: 0,
      atMs: toMs(at),
      detail: "",
      label: `${icon} ${verb} · ${name}${amount ? ` · ${amount}` : ""}`,
      _micros: poaToMicros(rawAmount),
    });
  };

  for (const e of Array.isArray(escrowMarketItems) ? escrowMarketItems : []) {
    if (!e || !e.name) continue;
    const eName = String(e.name);
    if (e.kind === "fixed") {
      if (e.status === "COMPLETE" && e.high) {
        const at = Number(e.history?.at?.(-1)?.at || e.closes || e.createdAt || 0);
        pushEscrow(`escrow-sold:${e.id}`, "escrow-sold", eName, at, "✅", "Sold", e.high.amount, e.high.payer || e.seller);
      } else if (e.status === "OPEN") {
        const firstHistAt = Array.isArray(e.history) ? e.history.find((t: any) => t && t.at)?.at : 0;
        const at = Number(firstHistAt || e.createdAt || 0);
        if (at > 0) pushEscrow(`escrow-listed:${e.id}`, "escrow-listed", eName, at, "🏷️", "Listed", e.price, e.seller);
      }
      continue;
    }
    const awaiting = e.status === "OPEN" && !e.high && (!e.closes || Number(e.closes) === 0);
    if (awaiting) continue;
    if (e.status === "OPEN" && e.high) {
      const histArr = Array.isArray(e.history) ? e.history : [];
      const firstBid =
        histArr.find((s: any) => s && s.amount && /first bid|started/i.test(String(s.event ?? ""))) ??
        histArr.find((s: any) => s && s.amount);
      const startAt = Number(e.startedAt || firstBid?.at || e.createdAt || 0);
      const startAmt = firstBid?.amount || e.high.amount;
      const latestBid = [...histArr].reverse().find((s: any) => s && s.amount);
      const latestAt = Number(latestBid?.at || startAt);
      if (latestBid && startAmt !== e.high.amount) {
        pushEscrow(`escrow-bid:${e.id}:${e.high.amount}`, "escrow-bid", eName, latestAt, "🏷️", "High bid", e.high.amount, e.high.payer);
      }
      pushEscrow(`escrow-started:${e.id}`, "escrow-auction-started", eName, startAt, "🔥", "Auction started", startAmt, firstBid?.payer || e.high.payer || e.seller);
    } else if (e.status === "COMPLETE" && e.high) {
      const at = Number(e.history?.at?.(-1)?.at || e.closes || e.createdAt || 0);
      pushEscrow(`escrow-complete:${e.id}`, "escrow-auction-complete", eName, at, "✅", "Auction won", e.high.amount, e.high.payer);
    }
  }

  // Canonical newest-first cap at MAX_ACTIVITY_ITEMS (500)
  const newestCmp = (a: InternalItem, b: InternalItem) =>
    b.atMs - a.atMs || b.sequence - a.sequence || b.id.localeCompare(a.id);
  rawItems.sort(newestCmp);
  const capped = rawItems.slice(0, MAX_ACTIVITY_ITEMS);

  // Track latest watermark across the full capped feed for incremental nextPollUrl
  let latestMs = sinceMs ?? 0;
  for (const it of capped) if (it.atMs > latestMs) latestMs = it.atMs;
  const headSeq = Number(state?.sequence ?? 0);

  // Filter
  const qLower = q.toLowerCase();
  const filtered = capped.filter((it) => {
    if (sinceMs !== null && sinceSequence !== null) {
      if (!(it.atMs > sinceMs || (it.sequence > 0 && it.sequence > sinceSequence))) return false;
    } else if (sinceMs !== null) {
      if (!(it.atMs > sinceMs)) return false;
    } else if (sinceSequence !== null) {
      if (!(it.sequence > sinceSequence)) return false;
    }
    if (category !== "all" && it.category !== category) return false;
    if (qLower) {
      const hay = `${it.name} ${it.verb} ${it.label} ${it.actor} ${it.actorPrimary ?? ""} ${it.recipient} ${it.recipientPrimary ?? ""} ${it.detail} ${it.amount} ${it.kind}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  // Sort
  const sorted = [...filtered];
  if (sort === "oldest") {
    sorted.sort((a, b) => a.atMs - b.atMs || a.sequence - b.sequence || a.id.localeCompare(b.id));
  } else if (sort === "amount-desc") {
    sorted.sort((a, b) => {
      const aHas = a._micros > 0n ? 1 : 0;
      const bHas = b._micros > 0n ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      if (a._micros !== b._micros) return b._micros > a._micros ? 1 : -1;
      return newestCmp(a, b);
    });
  } else if (sort === "amount-asc") {
    sorted.sort((a, b) => {
      const aHas = a._micros > 0n ? 1 : 0;
      const bHas = b._micros > 0n ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      if (a._micros !== b._micros) return a._micros < b._micros ? -1 : 1;
      return newestCmp(a, b);
    });
  } else if (sort === "name-asc") {
    sorted.sort((a, b) => {
      const aHas = a.name ? 1 : 0;
      const bHas = b.name ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      return a.name.localeCompare(b.name) || newestCmp(a, b);
    });
  }

  const items: ActivityItem[] = sorted.slice(0, limit).map(({ _micros: _, ...pub }) => pub);

  const nextParams = new URLSearchParams();
  if (category !== "all") nextParams.set("category", category);
  if (sort !== "newest") nextParams.set("sort", sort);
  if (q) nextParams.set("q", q);
  if (limit !== DEFAULT_ACTIVITY_LIMIT) nextParams.set("limit", String(limit));
  if (latestMs > 0) nextParams.set("sinceMs", String(latestMs));
  if (headSeq > 0) nextParams.set("sinceSequence", String(headSeq));
  const nextQs = nextParams.toString();

  return {
    schema: ACTIVITY_SCHEMA,
    endpoint: `${origin}/v1/activity`,
    sequence: headSeq,
    stateHash: typeof statePayload?.stateHash === "string" ? statePayload.stateHash : null,
    observedServerTime: Number.isFinite(Number(statePayload?.observedServerTime ?? state?.time))
      ? Number(statePayload?.observedServerTime ?? state?.time)
      : null,
    serverTimeMs,
    pollAfterMs: ACTIVITY_POLL_AFTER_MS,
    total: capped.length,
    matched: filtered.length,
    returned: items.length,
    filters: {
      category,
      sort,
      q: q || null,
      sinceMs,
      sinceSequence,
      limit,
    },
    nextPollUrl: `${origin}/v1/activity${nextQs ? `?${nextQs}` : ""}`,
    items,
  };
}
