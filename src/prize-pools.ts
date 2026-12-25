/**
 * Shared pure analytics, sales categories, UTC period math, anti-gaming filters,
 * podium splits, and unsigned agent prompts for PoA Domains Leaderboard & Prize Pools.
 *
 * Uses strict integer micros (bigint) throughout. Zero network I/O, zero private keys.
 */
import { normalizeName } from "./names.js";
import { poaNewNamePriceMicros } from "./new-name-prices.js";

export const POA_MICROS = 1_000_000n;
export const PRIZE_MIN_CONTRIBUTION_MICROS = 10n * POA_MICROS;
export const PRIZE_MIN_CONTRIBUTION = "10.000000";
export const PRIZE_MEMO_MAX_BYTES = 160;
export const PRIZE_INTENT_MEMO_FORMAT = "poa-prize:<intentId>";
export const PRIZE_DIRECT_MEMO_FORMAT = "prize:<daily|weekly>[:<buyers|sellers|combined>[:<category>[:<split|1|2|3>[:<label>]]]]";
export const PRIZE_DIRECT_MEMO_EXAMPLE = "prize:daily:combined:all:split:POA HOMIES ANNON";
export const PRIZE_SETTLE_GRACE_MS = 60_000;
export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

export const PRIZE_BOARDS = ["buyers", "sellers", "combined"] as const;
export type PrizeBoard = (typeof PRIZE_BOARDS)[number];

export const PRIZE_WINDOWS = ["daily", "weekly", "all"] as const;
export type PrizeWindow = (typeof PRIZE_WINDOWS)[number];

export const PRIZE_PERIOD_KINDS = ["daily", "weekly"] as const;
export type PrizePeriodKind = (typeof PRIZE_PERIOD_KINDS)[number];

export const PRIZE_CATEGORIES = [
  "all",
  "mint",
  "fixed",
  "auction",
  "subdomain",
  "coupon",
  "emoji",
  "premium",
  "short",
] as const;
export type PrizeCategory = (typeof PRIZE_CATEGORIES)[number];

export const PRIZE_CATEGORY_META: Record<PrizeCategory, { label: string; emoji: string }> = {
  all: { label: "All", emoji: "✨" },
  mint: { label: "New Mints", emoji: "🆕" },
  fixed: { label: "Fixed Sales", emoji: "🏷️" },
  auction: { label: "Auctions", emoji: "🔨" },
  subdomain: { label: "Subdomains", emoji: "🧩" },
  coupon: { label: "Coupons", emoji: "🎟️" },
  emoji: { label: "Emoji", emoji: "🎨" },
  premium: { label: "1-Emoji", emoji: "💎" },
  short: { label: "Short (≤4)", emoji: "⚡" },
};

/** Default podium payout split: 50% / 30% / 20% (10,000 bps total). */
export const PODIUM_SPLIT_BPS = [5000n, 3000n, 2000n] as const;

export interface PeriodBounds {
  kind: PrizePeriodKind;
  periodId: string;
  label: string;
  startsAt: number;
  endsAt: number;
}

export interface SaleEvent {
  id: string;
  kind: "mint" | "fixed" | "auction" | "subdomain";
  name: string;
  buyer: string;
  seller: string;
  amountMicros: bigint;
  settledAt: number;
  isCoupon: boolean;
  isSubdomain: boolean;
  isEmoji: boolean;
  isSingleEmoji: boolean;
  tokenCount: number;
}

export interface LeaderboardEntry {
  owner: string;
  count: number;
  mintCount: number;
  marketCount: number;
  amountMicros: bigint;
  amount: string;
  avgMicros: bigint;
  avg: string;
  topName: string;
  topAmountMicros: bigint;
  topAmount: string;
  lastTxAt: number;
}

export interface CategorySummary {
  category: PrizeCategory;
  label: string;
  emoji: string;
  salesCount: number;
  volumeMicros: bigint;
  volume: string;
}

export interface PrizeLeaderboardResult {
  window: PrizeWindow;
  period: PeriodBounds | null;
  category: PrizeCategory;
  salesCount: number;
  totalVolumeMicros: bigint;
  totalVolume: string;
  excludedSelfCount: number;
  excludedProtocolCount: number;
  excludedRoundTripCount: number;
  excludedRoundTripMicros: bigint;
  buyers: LeaderboardEntry[];
  sellers: LeaderboardEntry[];
  combined: LeaderboardEntry[];
  categories: CategorySummary[];
}

export interface PodiumAllocation {
  rank: 1 | 2 | 3;
  bps: number;
  winner: string | null;
  amountMicros: bigint;
  amount: string;
}

export interface PodiumSplitResult {
  totalMicros: bigint;
  payouts: PodiumAllocation[];
  rolloverMicros: bigint;
}

const POA_DECIMAL_RE = /^(0|[1-9][0-9]{0,12})\.([0-9]{6})$/;
const ASCII_NAME_RE = /^[a-z0-9]+$/;
const graphemeSeg = typeof Intl?.Segmenter === "function"
  ? new Intl.Segmenter("en", { granularity: "grapheme" })
  : null;

export function parsePoaMicrosStrict(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value !== "string") return null;
  const s = value.trim();
  const m = POA_DECIMAL_RE.exec(s);
  if (!m) return null;
  return BigInt(m[1]!) * POA_MICROS + BigInt(m[2]!);
}

export function formatPoaMicros6(micros: bigint): string {
  const safe = micros < 0n ? 0n : micros;
  const whole = safe / POA_MICROS;
  const frac = (safe % POA_MICROS).toString().padStart(6, "0");
  return `${whole}.${frac}`;
}

export function formatPoaDisplay(micros: bigint): string {
  const safe = micros < 0n ? 0n : micros;
  const whole = (safe / POA_MICROS).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fracRaw = (safe % POA_MICROS).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${fracRaw ? `.${fracRaw.slice(0, 2)}` : ""} POA`;
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Returns the UTC midnight-to-midnight daily period containing `nowMs`. */
export function utcDayBounds(nowMs: number): PeriodBounds {
  const d = new Date(nowMs);
  const startsAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const day = isoDate(startsAt);
  return {
    kind: "daily",
    periodId: `daily:${day}`,
    label: `Daily · ${day} UTC`,
    startsAt,
    endsAt: startsAt + DAY_MS,
  };
}

/** Returns the Monday 00:00 UTC weekly period containing `nowMs`. */
export function utcWeekBounds(nowMs: number): PeriodBounds {
  const d = new Date(nowMs);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dow = d.getUTCDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
  const daysSinceMon = (dow + 6) % 7;
  const startsAt = midnight - daysSinceMon * DAY_MS;
  const day = isoDate(startsAt);
  return {
    kind: "weekly",
    periodId: `weekly:${day}`,
    label: `Weekly · ${day} UTC`,
    startsAt,
    endsAt: startsAt + WEEK_MS,
  };
}

export function periodBoundsForKind(kind: PrizePeriodKind, nowMs: number): PeriodBounds {
  return kind === "daily" ? utcDayBounds(nowMs) : utcWeekBounds(nowMs);
}

export function parsePeriodId(periodId: string): PeriodBounds | null {
  const m = /^(daily|weekly):(\d{4}-\d{2}-\d{2})$/.exec(String(periodId || "").trim());
  if (!m) return null;
  const kind = m[1] as PrizePeriodKind;
  const dateStr = m[2]!;
  const ts = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(ts) || isoDate(ts) !== dateStr) return null;
  if (kind === "daily") return utcDayBounds(ts);
  const wb = utcWeekBounds(ts);
  return wb.periodId === periodId ? wb : null;
}

export function nextPeriodBounds(period: PeriodBounds): PeriodBounds {
  return periodBoundsForKind(period.kind, period.endsAt);
}

/** Exact integer 50% / 30% / 20% split with zero dust lost when filled and full rollover for unfilled slots. */
export function splitPodiumMicros(totalMicros: bigint, winners: readonly (string | null | undefined)[]): PodiumSplitResult {
  const pool = totalMicros > 0n ? totalMicros : 0n;
  const s1 = (pool * PODIUM_SPLIT_BPS[0]) / 10_000n;
  const s2 = (pool * PODIUM_SPLIT_BPS[1]) / 10_000n;
  const s3 = pool - s1 - s2;
  const shares = [s1, s2, s3] as const;
  let rolloverMicros = 0n;
  const payouts: PodiumAllocation[] = [];
  for (let i = 0; i < 3; i++) {
    const rawWinner = winners[i];
    const winner = typeof rawWinner === "string" && rawWinner.length > 0 ? rawWinner : null;
    const share = shares[i]!;
    if (!winner) rolloverMicros += share;
    payouts.push({
      rank: (i + 1) as 1 | 2 | 3,
      bps: Number(PODIUM_SPLIT_BPS[i]!),
      winner,
      amountMicros: share,
      amount: formatPoaMicros6(share),
    });
  }
  return { totalMicros: pool, payouts, rolloverMicros };
}

function nameTraits(name: string): { isCoupon: boolean; isSubdomain: boolean; isEmoji: boolean; isSingleEmoji: boolean; tokenCount: number } {
  const s = String(name || "");
  const dot = s.indexOf(".");
  const isSubdomain = dot > 0;
  const parent = isSubdomain ? s.slice(dot + 1) : "";
  const label = isSubdomain ? s.slice(0, dot) : s;
  const isCoupon = isSubdomain && parent === "coupon";
  const tokens = graphemeSeg ? [...graphemeSeg.segment(label)].map((x) => x.segment) : [...label];
  const tokenCount = tokens.length;
  const isEmoji = !ASCII_NAME_RE.test(label);
  const isSingleEmoji = !isSubdomain && isEmoji && tokenCount === 1;
  return { isCoupon, isSubdomain, isEmoji, isSingleEmoji, tokenCount };
}

export function eventMatchesCategory(ev: SaleEvent, category: PrizeCategory): boolean {
  switch (category) {
    case "all": return true;
    case "mint": return ev.kind === "mint";
    case "fixed": return ev.kind === "fixed";
    case "auction": return ev.kind === "auction";
    case "subdomain": return ev.isSubdomain && !ev.isCoupon;
    case "coupon": return ev.isCoupon;
    case "emoji": return ev.isEmoji;
    case "premium": return ev.isSingleEmoji;
    case "short": return ev.tokenCount > 0 && ev.tokenCount <= 4;
  }
}

export interface ExtractSaleEventsInput {
  state?: {
    names?: Record<string, { activeId?: string | null }>;
    deeds?: Record<string, { id?: string; name?: string; owner?: string; parentId?: string | null }>;
    receipts?: Record<string, {
      status?: string;
      sequence?: number;
      time?: number;
      signer?: string;
      result?: { deedId?: string; owner?: string; name?: string; auctionId?: string };
    }>;
  } | null;
  escrowMarket?: readonly {
    id?: string;
    name?: string;
    seller?: string;
    kind?: string;
    status?: string;
    closes?: number;
    createdAt?: number;
    high?: { payer?: string; amount?: string } | null;
    history?: readonly { event?: string; at?: number }[];
  }[];
  escrowSubnames?: readonly {
    id?: string;
    parent?: string;
    seller?: string;
    price?: string;
    sold?: readonly { name?: string; buyer?: string; at?: number }[];
  }[];
  emojiManifest?: unknown;
}

function settledTimestampMs(item: {
  closes?: number;
  createdAt?: number;
  history?: readonly { event?: string; at?: number }[];
}): number {
  const hist = Array.isArray(item.history) ? item.history : [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i];
    if (h && typeof h.event === "string" && /complete/i.test(h.event) && Number.isFinite(h.at) && (h.at ?? 0) > 0) {
      return Number(h.at);
    }
  }
  if (Number.isFinite(item.closes) && (item.closes ?? 0) > 0) return Number(item.closes);
  if (Number.isFinite(item.createdAt) && (item.createdAt ?? 0) > 0) return Number(item.createdAt);
  return 0;
}

/** Extracts normalized, settled sale events from committed registry state + escrow market/subname feeds. */
export function extractSettledSaleEvents(input: ExtractSaleEventsInput): SaleEvent[] {
  const events: SaleEvent[] = [];
  const state = input.state ?? null;

  for (const item of input.escrowMarket ?? []) {
    if (!item || item.status !== "COMPLETE" || !item.high?.payer || !item.high?.amount) continue;
    const amountMicros = parsePoaMicrosStrict(item.high.amount);
    if (amountMicros === null || amountMicros <= 0n) continue;
    const name = String(item.name || "");
    const traits = nameTraits(name);
    events.push({
      id: `mkt:${item.id ?? name}`,
      kind: item.kind === "fixed" ? "fixed" : "auction",
      name,
      buyer: String(item.high.payer),
      seller: String(item.seller ?? ""),
      amountMicros,
      settledAt: settledTimestampMs(item),
      ...traits,
    });
  }

  for (const sub of input.escrowSubnames ?? []) {
    if (!sub || !Array.isArray(sub.sold)) continue;
    const priceMicros = parsePoaMicrosStrict(sub.price);
    if (priceMicros === null || priceMicros <= 0n) continue;
    for (let idx = 0; idx < sub.sold.length; idx++) {
      const s = sub.sold[idx];
      if (!s?.buyer) continue;
      const name = String(s.name || sub.parent || "");
      const traits = nameTraits(name);
      events.push({
        id: `sub:${sub.id ?? sub.parent}:${idx}:${s.name ?? ""}`,
        kind: "subdomain",
        name,
        buyer: String(s.buyer),
        seller: String(sub.seller ?? ""),
        amountMicros: priceMicros,
        settledAt: Number.isFinite(s.at) && (s.at ?? 0) > 0 ? Number(s.at) : 0,
        ...traits,
      });
    }
  }

  // Primary root mints from succeeded registry receipts (deduped by deedId, excluding parent-issued children).
  const seenDeeds = new Set<string>();
  const receipts = Object.values(state?.receipts ?? {})
    .filter((r) => r && r.status === "succeeded" && typeof r.result?.deedId === "string")
    .sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0));

  for (const r of receipts) {
    const deedId = r.result!.deedId!;
    if (seenDeeds.has(deedId)) continue;
    seenDeeds.add(deedId);
    if (typeof r.result?.owner !== "string" || r.result?.name !== undefined || r.result?.auctionId !== undefined) continue;
    if (typeof r.signer !== "string" || r.signer !== r.result.owner) continue;
    const deed = state?.deeds?.[deedId];
    if (deed?.parentId) continue;
    const name = String(deed?.name || "");
    const traits = nameTraits(name);
    let tier: "standard" | "premium" = traits.isSingleEmoji ? "premium" : "standard";
    // Under emoji17-full, only single-emoji root names can be premium; skip full normalization for pure ASCII/subdomains.
    if (name && traits.isEmoji && !traits.isSubdomain) {
      try {
        tier = normalizeName(name, "emoji17-full").tier === "premium" ? "premium" : "standard";
      } catch {
        // Keep grapheme heuristic for names outside strict mode.
      }
    }
    const mintMicros = BigInt(poaNewNamePriceMicros(tier));
    const settledAt = Number.isFinite(r.time) && (r.time ?? 0) > 0 ? Number(r.time) * 1000 : 0;
    events.push({
      id: `mint:${deedId}`,
      kind: "mint",
      name,
      buyer: r.signer,
      seller: "",
      amountMicros: mintMicros,
      settledAt,
      ...traits,
    });
  }

  return events;
}

/**
 * Computes anti-gamed leaderboard rankings and site-wide sales category totals for a window.
 * Excludes treasury/protocol wallets, self-trades, and unordered wallet pairs executing
 * opposing-direction round-trip trades inside the same window.
 */
export function computePrizeLeaderboard(
  events: readonly SaleEvent[],
  opts: {
    window?: PrizeWindow;
    period?: PeriodBounds | null;
    category?: PrizeCategory;
    excludedAddresses?: Iterable<string>;
    nowMs?: number;
    limit?: number;
  } = {},
): PrizeLeaderboardResult {
  const window: PrizeWindow = opts.window ?? "all";
  const nowMs = opts.nowMs ?? Date.now();
  const period = window === "all"
    ? null
    : (opts.period ?? periodBoundsForKind(window, nowMs));
  const category: PrizeCategory = opts.category ?? "all";
  const limit = opts.limit ?? 50;
  const excludedSet = new Set<string>();
  for (const a of opts.excludedAddresses ?? []) {
    if (typeof a === "string" && a.trim()) excludedSet.add(a.trim());
  }

  // 1. Filter to requested UTC window.
  const inWindow = period
    ? events.filter((e) => e.settledAt >= period.startsAt && e.settledAt < period.endsAt)
    : [...events];

  // 2. Remove treasury/protocol wallets (for mints, seller is empty protocol issuer so only check buyer).
  let excludedProtocolCount = 0;
  let excludedSelfCount = 0;
  const cleanEvents: SaleEvent[] = [];
  for (const ev of inWindow) {
    if (!ev.buyer || excludedSet.has(ev.buyer) || (ev.kind !== "mint" && ev.seller && excludedSet.has(ev.seller))) {
      excludedProtocolCount++;
      continue;
    }
    if (ev.kind !== "mint" && ev.seller && ev.seller === ev.buyer) {
      excludedSelfCount++;
      continue;
    }
    cleanEvents.push(ev);
  }

  // 3. Detect round-trip flips within the window (unordered pair {a, b} with both a->b and b->a settled sales).
  const directedPairs = new Map<string, Set<string>>();
  for (const ev of cleanEvents) {
    if (ev.kind === "mint" || !ev.seller) continue;
    const [u, v] = ev.seller < ev.buyer ? [ev.seller, ev.buyer] : [ev.buyer, ev.seller];
    const key = `${u}|${v}`;
    const dir = `${ev.seller}->${ev.buyer}`;
    let dirs = directedPairs.get(key);
    if (!dirs) {
      dirs = new Set();
      directedPairs.set(key, dirs);
    }
    dirs.add(dir);
  }

  let excludedRoundTripCount = 0;
  let excludedRoundTripMicros = 0n;
  const eligibleEvents: SaleEvent[] = [];
  for (const ev of cleanEvents) {
    if (ev.kind !== "mint" && ev.seller) {
      const [u, v] = ev.seller < ev.buyer ? [ev.seller, ev.buyer] : [ev.buyer, ev.seller];
      const dirs = directedPairs.get(`${u}|${v}`);
      if (dirs && dirs.size >= 2) {
        excludedRoundTripCount++;
        excludedRoundTripMicros += ev.amountMicros;
        continue;
      }
    }
    eligibleEvents.push(ev);
  }

  // 4. Site-wide category totals across eligible events in window.
  const categories: CategorySummary[] = PRIZE_CATEGORIES.map((cat) => {
    let salesCount = 0;
    let volumeMicros = 0n;
    for (const ev of eligibleEvents) {
      if (eventMatchesCategory(ev, cat)) {
        salesCount++;
        volumeMicros += ev.amountMicros;
      }
    }
    const meta = PRIZE_CATEGORY_META[cat];
    return {
      category: cat,
      label: meta.label,
      emoji: meta.emoji,
      salesCount,
      volumeMicros,
      volume: formatPoaMicros6(volumeMicros),
    };
  });

  // 5. Rank requested category.
  const filtered = eligibleEvents.filter((ev) => eventMatchesCategory(ev, category));
  type Acc = {
    owner: string;
    count: number;
    mintCount: number;
    marketCount: number;
    amountMicros: bigint;
    topName: string;
    topAmountMicros: bigint;
    lastTxAt: number;
  };
  const add = (map: Map<string, Acc>, owner: string, ev: SaleEvent) => {
    if (!owner) return;
    let acc = map.get(owner);
    if (!acc) {
      acc = { owner, count: 0, mintCount: 0, marketCount: 0, amountMicros: 0n, topName: "", topAmountMicros: 0n, lastTxAt: 0 };
      map.set(owner, acc);
    }
    acc.count++;
    if (ev.kind === "mint") acc.mintCount++;
    else acc.marketCount++;
    acc.amountMicros += ev.amountMicros;
    if (ev.amountMicros >= acc.topAmountMicros && ev.name) {
      acc.topAmountMicros = ev.amountMicros;
      acc.topName = ev.name;
    }
    if (ev.settledAt > acc.lastTxAt) acc.lastTxAt = ev.settledAt;
  };

  const buyersMap = new Map<string, Acc>();
  const sellersMap = new Map<string, Acc>();
  const combinedMap = new Map<string, Acc>();
  let totalVolumeMicros = 0n;
  for (const ev of filtered) {
    totalVolumeMicros += ev.amountMicros;
    add(buyersMap, ev.buyer, ev);
    add(combinedMap, ev.buyer, ev);
    if (ev.kind !== "mint" && ev.seller) {
      add(sellersMap, ev.seller, ev);
      add(combinedMap, ev.seller, ev);
    }
  }

  const finalize = (map: Map<string, Acc>): LeaderboardEntry[] =>
    [...map.values()]
      .sort((a, b) => {
        if (b.amountMicros !== a.amountMicros) return b.amountMicros > a.amountMicros ? 1 : -1;
        if (b.count !== a.count) return b.count - a.count;
        if (a.lastTxAt !== b.lastTxAt) return a.lastTxAt - b.lastTxAt;
        return a.owner.localeCompare(b.owner);
      })
      .slice(0, limit)
      .map((a) => {
        const avgMicros = a.count > 0 ? a.amountMicros / BigInt(a.count) : 0n;
        return {
          owner: a.owner,
          count: a.count,
          mintCount: a.mintCount,
          marketCount: a.marketCount,
          amountMicros: a.amountMicros,
          amount: formatPoaMicros6(a.amountMicros),
          avgMicros,
          avg: formatPoaMicros6(avgMicros),
          topName: a.topName,
          topAmountMicros: a.topAmountMicros,
          topAmount: formatPoaMicros6(a.topAmountMicros),
          lastTxAt: a.lastTxAt,
        };
      });

  return {
    window,
    period,
    category,
    salesCount: filtered.length,
    totalVolumeMicros,
    totalVolume: formatPoaMicros6(totalVolumeMicros),
    excludedSelfCount,
    excludedProtocolCount,
    excludedRoundTripCount,
    excludedRoundTripMicros,
    buyers: finalize(buyersMap),
    sellers: finalize(sellersMap),
    combined: finalize(combinedMap),
    categories,
  };
}

export function sanitizeSponsorLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64);
}

export interface ParsedDirectPrizeMemo {
  periodKind: PrizePeriodKind;
  board: PrizeBoard;
  category: PrizeCategory;
  rank: "split" | "1" | "2" | "3";
  label: string;
  memo: string;
}

const DIRECT_MEMO_ENCODER = new TextEncoder();

/**
 * Parses a 1-step direct prize contribution memo so agents can send a single POA transfer
 * without pre-registering a signed `prize-intent` or sending a second `prize-detect` signature.
 *
 * Format: `prize:<daily|weekly>[:<buyers|sellers|combined>[:<category>[:<split|1|2|3>[:<label>]]]]`
 * Never matches `poa-prize:<intentId>`. Returns `null` on any invalid segment or length > 160 bytes.
 */
export function parseDirectPrizeMemo(raw: unknown): ParsedDirectPrizeMemo | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > PRIZE_MEMO_MAX_BYTES) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  if (DIRECT_MEMO_ENCODER.encode(raw).byteLength > PRIZE_MEMO_MAX_BYTES) return null;
  if (raw !== raw.trim()) return null;
  if (!/^prize:/i.test(raw)) return null;

  const rest = raw.slice("prize:".length);
  const segs = rest.split(":");
  const periodRaw = (segs[0] ?? "").trim().toLowerCase();
  if (!(PRIZE_PERIOD_KINDS as readonly string[]).includes(periodRaw)) return null;

  const boardRaw = segs.length > 1 ? (segs[1] ?? "").trim().toLowerCase() : "";
  const board = boardRaw === "" ? "buyers" : boardRaw;
  if (!(PRIZE_BOARDS as readonly string[]).includes(board)) return null;

  const catRaw = segs.length > 2 ? (segs[2] ?? "").trim().toLowerCase() : "";
  const category = catRaw === "" ? "all" : catRaw;
  if (!(PRIZE_CATEGORIES as readonly string[]).includes(category)) return null;

  const rankRaw = segs.length > 3 ? (segs[3] ?? "").trim().toLowerCase() : "";
  const rank = rankRaw === "" ? "split" : rankRaw;
  if (rank !== "split" && rank !== "1" && rank !== "2" && rank !== "3") return null;

  const rawLabel = segs.length > 4 ? segs.slice(4).join(":") : "";
  const label = sanitizeSponsorLabel(rawLabel);

  return {
    periodKind: periodRaw as PrizePeriodKind,
    board: board as PrizeBoard,
    category: category as PrizeCategory,
    rank: rank as "split" | "1" | "2" | "3",
    label,
    memo: raw,
  };
}
