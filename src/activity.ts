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

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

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
  const q = str(query.q).trim();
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
  const n = num(v);
  if (n <= 0) return 0;
  return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
}

function parsePoa(raw: unknown): { exact: string | null; short: string; micros: bigint } {
  const s = str(raw).trim();
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(s)) return { exact: null, short: "", micros: 0n };
  const [whole, frac = ""] = s.split(".");
  const padded = frac.padEnd(6, "0");
  const trimmed = frac.replace(/0+$/, "");
  return {
    exact: `${whole}.${padded}`,
    short: trimmed ? `${whole}.${trimmed}` : whole!,
    micros: BigInt(whole!) * 1_000_000n + BigInt(padded),
  };
}

function primaryNameFor(state: any, owner: string): string | null {
  if (!owner || !state.primaryNames) return null;
  const name = str(state.primaryNames[owner]);
  if (!name) return null;
  const activeId = state.names?.[name]?.activeId;
  const deed = activeId ? state.deeds?.[activeId] : null;
  return deed && !deed.retired && deed.owner === owner ? name : null;
}

function receiptMeta(receipt: any, state: any, fallbackName: string, hist: any) {
  const res = receipt.result;
  const reqId = str(receipt.requestId);
  const signer = str(receipt.signer);
  const name = str(hist?.name) || fallbackName;
  if (receipt.status === "succeeded" && res && typeof res === "object") {
    if (typeof res.primaryName === "string" && res.primaryName) {
      return {
        icon: "⭐",
        verb: "Main domain",
        name: res.primaryName,
        actor: str(res.signer) || signer,
        recipient: "",
        detail: hist?.replacedPrimary ? `Replaced ${hist.replacedPrimary}` : "",
      };
    }
    if (res.primaryName === null) {
      return { icon: "⭐", verb: "Main domain cleared", name, actor: signer, recipient: "", detail: "" };
    }
    if (res.metadataVersion != null) {
      const fields = Array.isArray(hist?.profileFields) ? hist.profileFields.join(", ") : "";
      return {
        icon: "🪪",
        verb: "Profile updated",
        name,
        actor: signer,
        recipient: "",
        detail: fields ? `Updated ${fields} (v${res.metadataVersion})` : `v${res.metadataVersion}`,
      };
    }
    if (res.recordsVersion != null) {
      const count = typeof hist?.recordsCount === "number" ? hist.recordsCount : null;
      const detail =
        count === 0
          ? `Cleared (v${res.recordsVersion})`
          : count !== null
            ? `${count} ${count === 1 ? "record" : "records"} (v${res.recordsVersion})`
            : `v${res.recordsVersion}`;
      return { icon: "🗂️", verb: "Records updated", name, actor: signer, recipient: "", detail };
    }
    if (res.offerId) {
      return { icon: "🤝", verb: "Offer published", name, actor: signer, recipient: "", detail: "" };
    }
    if (hist?.action === "issueCouponBatch" || (typeof res.count === "number" && res.parentDeedId)) {
      const cnt = Number(hist?.couponCount ?? res.count ?? 0);
      return {
        icon: "🎟️",
        verb: "Coupons airdropped",
        name: "coupon",
        actor: signer,
        recipient: "",
        detail: `${cnt} ${cnt === 1 ? "coupon" : "coupons"}`,
      };
    }
    if (hist?.action === "redeemCoupon" || res.couponName) {
      const cName = str(hist?.couponName) || str(res.couponName);
      const dName = str(res.name) || name;
      return {
        icon: "🎟️",
        verb: "Coupon redeemed",
        name: dName,
        actor: str(res.owner) || signer,
        recipient: "",
        detail: cName ? `via ${cName}` : "",
      };
    }
    if (res.deedId) {
      const deed = state.deeds?.[res.deedId];
      const dName = str(res.name) || str(deed?.name) || name;
      const owner = str(res.owner) || str(deed?.owner);
      if (reqId.startsWith("treasury-inventory-")) {
        return { icon: "🏛️", verb: "Treasury minted", name: dName, actor: owner || signer, recipient: "", detail: "" };
      }
      if (reqId.startsWith("protocol-domain-")) {
        return { icon: "🏛️", verb: "Protocol minted", name: dName, actor: owner || signer, recipient: "", detail: "" };
      }
      const seller =
        hist?.action === "escrowSettle"
          ? str(hist.actor) || str(res.seller) || signer
          : str(res.seller) || signer;
      if (seller && owner && seller !== owner) {
        const isHandover =
          /^(?:treasury-(?:settle|repair)-|escrow-settle-)/.test(reqId) ||
          Boolean(res.seller) ||
          hist?.action === "escrowSettle";
        return { icon: "🤝", verb: isHandover ? "Handover" : "Transferred", name: dName, actor: seller, recipient: owner, detail: "" };
      }
      const isChild = Boolean(res.name && (deed?.parentId || String(res.name).includes(".")));
      return {
        icon: isChild ? "🌱" : "🎉",
        verb: isChild ? "Child purchase" : "Registered",
        name: dName,
        actor: owner || signer,
        recipient: "",
        detail: "",
      };
    }
    if (res.auctionId) {
      return { icon: "🔨", verb: "Auction announced", name, actor: signer, recipient: "", detail: "" };
    }
  }
  const rejected = receipt.status === "rejected";
  return { icon: rejected ? "⚠️" : "🧾", verb: rejected ? "Rejected" : "Registry action", name, actor: signer, recipient: "", detail: "" };
}

interface InternalItem extends ActivityItem {
  _micros: bigint;
}

export function buildActivityFeed(
  statePayload: any,
  escrowMarketItems: readonly any[] = [],
  options: Partial<ActivityQueryOptions> & { origin?: string; serverTimeMs?: number; escrowSubnames?: readonly any[] } = {},
): ActivityFeedResponse {
  const origin = (str(options.origin) || API_ORIGIN).replace(/\/+$/, "");
  const serverTimeMs = Number.isSafeInteger(options.serverTimeMs) ? Number(options.serverTimeMs) : Date.now();
  const category: ActivityCategory = options.category ?? "all";
  const sort: ActivitySort = options.sort ?? "newest";
  const q = str(options.q).trim();
  const limit = Math.min(MAX_ACTIVITY_ITEMS, Math.max(1, num(options.limit) || DEFAULT_ACTIVITY_LIMIT));
  const sinceMs = options.sinceMs ?? null;
  const sinceSequence = options.sinceSequence ?? null;

  const state = statePayload?.state && typeof statePayload.state === "object" ? statePayload.state : statePayload ?? {};
  const history = Array.isArray(statePayload?.history) ? statePayload.history : [];
  const histBySeq = new Map<number, any>();
  for (const h of history) {
    const sq = num(h?.sequence);
    if (sq > 0) histBySeq.set(sq, h);
  }
  const timeBySeq = new Map<number, number>();
  const receipts = Object.values(state.receipts ?? {}) as any[];
  for (const r of receipts) {
    if (r && r.sequence != null && num(r.time) > 0) timeBySeq.set(num(r.sequence), num(r.time));
  }

  const makeUrl = (name: string, actor: string): string | null => {
    if (name) return `${origin}/d/${encodeURIComponent(name)}`;
    if (actor) return `${origin}/p/${encodeURIComponent(primaryNameFor(state, actor) ?? actor)}`;
    return null;
  };

  const rawItems: InternalItem[] = [];
  const pushItem = (item: Omit<InternalItem, "actorPrimary" | "recipientPrimary" | "atIso" | "url">) => {
    rawItems.push({
      ...item,
      actorPrimary: primaryNameFor(state, item.actor),
      recipientPrimary: primaryNameFor(state, item.recipient),
      atIso: item.atMs > 0 ? new Date(item.atMs).toISOString() : null,
      url: makeUrl(item.name, item.actor || item.recipient),
    });
  };

  const nowSec = num(state.time);
  for (const a of Object.values(state.auctions ?? {}) as any[]) {
    if (!a) continue;
    const openAt = num(a.openAt);
    const closeAt = a.high ? Math.max(openAt + num(a.window), num(a.high.at) + num(a.quiet)) : openAt + num(a.window);
    const seq = num(a.sequence);
    const aName = str(a.name);
    if (a.status !== "live") {
      pushItem({
        id: `auction:${a.id}:final`,
        kind: "auction-final",
        category: "market",
        verb: "Auction closed",
        icon: "🔨",
        name: aName,
        actor: str(a.seller),
        recipient: "",
        amount: "",
        amountPoa: null,
        sequence: seq,
        atMs: toMs(openAt || timeBySeq.get(seq)),
        detail: str(a.status),
        label: `${aName} · ${a.status}`,
        _micros: 0n,
      });
    } else if (nowSec > 0 && nowSec < openAt) {
      pushItem({
        id: `auction:${a.id}:upcoming`,
        kind: "auction-upcoming",
        category: "market",
        verb: "Auction scheduled",
        icon: "🔨",
        name: aName,
        actor: str(a.seller),
        recipient: "",
        amount: "",
        amountPoa: null,
        sequence: seq,
        atMs: toMs(timeBySeq.get(seq)),
        detail: "",
        label: `${aName} · scheduled`,
        _micros: 0n,
      });
    } else {
      const isLive = !(nowSec > 0 && nowSec >= closeAt);
      pushItem({
        id: `auction:${a.id}:live`,
        kind: "auction-live",
        category: "market",
        verb: isLive ? "Auction live" : "Auction closed",
        icon: "🔨",
        name: aName,
        actor: str(a.high?.payer) || str(a.seller),
        recipient: "",
        amount: "",
        amountPoa: null,
        sequence: seq,
        atMs: toMs(a.high?.at ?? (openAt || timeBySeq.get(seq))),
        detail: "",
        label: `${aName} · ${a.high ? `high ${a.high.amount}` : `reserve ${a.reserve}`}`,
        _micros: 0n,
      });
    }
  }

  for (const b of Object.values(state.bids ?? {}) as any[]) {
    if (!b) continue;
    const name = str(state.auctions?.[b.auctionId]?.name);
    const seq = num(b.sequence);
    pushItem({
      id: `bid:${b.id ?? seq}`,
      kind: "bid",
      category: "market",
      verb: "Bid",
      icon: "🏷️",
      name,
      actor: str(b.payer),
      recipient: "",
      amount: "",
      amountPoa: null,
      sequence: seq,
      atMs: toMs(b.at ?? timeBySeq.get(seq)),
      detail: str(b.status),
      label: `${name || str(b.auctionId).slice(0, 12)} · bid ${b.amount} · ${b.status}`,
      _micros: 0n,
    });
  }

  for (const o of Object.values(state.offers ?? {}) as any[]) {
    if (!o) continue;
    const targetName = str(state.deeds?.[o.parentId]?.name);
    const seq = num(o.sequence);
    const active = !o.cancelled && num(o.uses) < num(o.maxUses) && (nowSec <= 0 || nowSec < num(o.validUntil));
    pushItem({
      id: `offer:${o.id}`,
      kind: active ? "offer-active" : "offer",
      category: "market",
      verb: "Offer",
      icon: "🤝",
      name: targetName,
      actor: str(o.owner),
      recipient: "",
      amount: "",
      amountPoa: null,
      sequence: seq,
      atMs: toMs(timeBySeq.get(seq)),
      detail: `${o.kind} · ${active ? "active" : "closed"}`,
      label: `${targetName || str(o.parentId).slice(0, 12)} · ${o.kind} offer`,
      _micros: 0n,
    });
  }

  const escrowSubnames = Array.isArray(options.escrowSubnames) ? options.escrowSubnames : [];
  const subSoldPriceByName = new Map<string, string>();
  for (const sub of escrowSubnames) {
    if (!sub || typeof sub.price !== "string" || !Array.isArray(sub.sold)) continue;
    for (const sold of sub.sold) {
      if (sold && typeof sold.name === "string" && sold.name) subSoldPriceByName.set(sold.name, sub.price);
    }
  }

  for (const r of receipts) {
    if (!r) continue;
    const seq = num(r.sequence);
    const hist = histBySeq.get(seq) ?? null;
    const res = r.result;
    const fallbackName =
      str(hist?.name) ||
      str(res?.name) ||
      str(res?.primaryName) ||
      (res?.deedId ? str(state.deeds?.[res.deedId]?.name) : "");
    const meta = receiptMeta(r, state, fallbackName, hist);
    const kind = res?.offerId ? "offer" : res?.auctionId ? "auction" : r.status === "rejected" ? "rejected" : "receipt";
    const cat =
      kind === "offer" || kind === "auction"
        ? "market"
        : res && (res.primaryName !== undefined || res.metadataVersion != null || res.recordsVersion != null || res.deedId)
          ? "domain"
          : "other";
    const subRawPrice = meta.verb === "Child purchase" && meta.name ? subSoldPriceByName.get(meta.name) : undefined;
    const subPoa = subRawPrice ? parsePoa(subRawPrice) : { exact: null, short: "", micros: 0n };
    const subAmount = subPoa.short ? `${subPoa.short} POA` : "";
    pushItem({
      id: `receipt:${r.intentId ?? seq}`,
      kind,
      category: cat,
      verb: meta.verb,
      icon: meta.icon,
      name: meta.name,
      actor: meta.actor,
      recipient: meta.recipient,
      amount: subAmount,
      amountPoa: subPoa.exact,
      sequence: seq,
      atMs: toMs(r.time ?? hist?.time),
      detail: meta.detail,
      label: [meta.icon, meta.verb, meta.name, subAmount].filter(Boolean).join(" · "),
      _micros: subPoa.micros,
    });
  }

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
    const p = parsePoa(rawAmount);
    const amount = p.short ? `${p.short} POA` : "";
    pushItem({
      id,
      kind,
      category: "market",
      verb,
      icon,
      name,
      actor: str(actor),
      recipient: "",
      amount,
      amountPoa: p.exact,
      sequence: 0,
      atMs: toMs(at),
      detail: "",
      label: `${icon} ${verb} · ${name}${amount ? ` · ${amount}` : ""}`,
      _micros: p.micros,
    });
  };

  for (const e of escrowMarketItems) {
    if (!e || !e.name) continue;
    const eName = str(e.name);
    const histArr = Array.isArray(e.history) ? e.history : [];
    if (e.kind === "fixed") {
      if (e.status === "COMPLETE" && e.high) {
        const at = num(histArr.at(-1)?.at || e.closes || e.createdAt);
        pushEscrow(`escrow-sold:${e.id}`, "escrow-sold", eName, at, "✅", "Sold", e.high.amount, e.high.payer || e.seller);
      } else if (e.status === "SETTLING" && e.high) {
        const at = num(histArr.at(-1)?.at || e.closes || e.createdAt);
        pushEscrow(`escrow-settling:${e.id}`, "escrow-settling", eName, at, "⏳", "Sold (settling)", e.high.amount, e.high.payer || e.seller);
      } else if (e.status === "OPEN") {
        const at = num(histArr.find((t: any) => t?.at)?.at || e.createdAt);
        if (at > 0) pushEscrow(`escrow-listed:${e.id}`, "escrow-listed", eName, at, "🏷️", "Listed", e.price, e.seller);
      }
      continue;
    }
    if (e.status === "OPEN" && e.high) {
      const firstBid =
        histArr.find((s: any) => s?.amount && /first bid|started/i.test(str(s.event))) ??
        histArr.find((s: any) => s?.amount);
      const startAt = num(e.startedAt || firstBid?.at || e.createdAt);
      const startAmt = firstBid?.amount || e.high.amount;
      const latestBid = [...histArr].reverse().find((s: any) => s?.amount);
      const latestAt = num(latestBid?.at || startAt);
      if (latestBid && startAmt !== e.high.amount) {
        pushEscrow(`escrow-bid:${e.id}:${e.high.amount}`, "escrow-bid", eName, latestAt, "🏷️", "High bid", e.high.amount, e.high.payer);
      }
      pushEscrow(`escrow-started:${e.id}`, "escrow-auction-started", eName, startAt, "🔥", "Auction started", startAmt, firstBid?.payer || e.high.payer || e.seller);
    } else if (e.status === "COMPLETE" && e.high) {
      const at = num(histArr.at(-1)?.at || e.closes || e.createdAt);
      pushEscrow(`escrow-complete:${e.id}`, "escrow-auction-complete", eName, at, "✅", "Auction won", e.high.amount, e.high.payer);
    }
  }

  for (const s of escrowSubnames) {
    if (!s || s.status !== "OPEN" || !s.parent) continue;
    const at = num(s.createdAt);
    if (at > 0) {
      pushEscrow(`escrow-subname:${s.id}`, "escrow-subname", str(s.parent), at, "🌱", "Subdomains listed", s.price, s.seller);
    }
  }

  const newestCmp = (a: InternalItem, b: InternalItem) =>
    b.atMs - a.atMs || b.sequence - a.sequence || b.id.localeCompare(a.id);
  rawItems.sort(newestCmp);
  const capped = rawItems.slice(0, MAX_ACTIVITY_ITEMS);

  let latestMs = sinceMs ?? 0;
  for (const it of capped) if (it.atMs > latestMs) latestMs = it.atMs;
  const headSeq = num(state.sequence);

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

  const sorted = [...filtered];
  if (sort === "oldest") {
    sorted.sort((a, b) => a.atMs - b.atMs || a.sequence - b.sequence || a.id.localeCompare(b.id));
  } else if (sort === "amount-desc" || sort === "amount-asc") {
    const desc = sort === "amount-desc";
    sorted.sort((a, b) => {
      const ah = a._micros > 0n ? 1 : 0;
      const bh = b._micros > 0n ? 1 : 0;
      if (ah !== bh) return bh - ah;
      if (a._micros !== b._micros) return (desc ? b._micros > a._micros : a._micros > b._micros) ? 1 : -1;
      return newestCmp(a, b);
    });
  } else if (sort === "name-asc") {
    sorted.sort((a, b) => {
      const ah = a.name ? 1 : 0;
      const bh = b.name ? 1 : 0;
      return bh - ah || a.name.localeCompare(b.name) || newestCmp(a, b);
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

  const obsTime = num(statePayload?.observedServerTime ?? state.time);
  return {
    schema: ACTIVITY_SCHEMA,
    endpoint: `${origin}/v1/activity`,
    sequence: headSeq,
    stateHash: typeof statePayload?.stateHash === "string" ? statePayload.stateHash : null,
    observedServerTime: obsTime > 0 ? obsTime : null,
    serverTimeMs,
    pollAfterMs: ACTIVITY_POLL_AFTER_MS,
    total: capped.length,
    matched: filtered.length,
    returned: items.length,
    filters: { category, sort, q: q || null, sinceMs, sinceSequence, limit },
    nextPollUrl: `${origin}/v1/activity${nextQs ? `?${nextQs}` : ""}`,
    items,
  };
}
