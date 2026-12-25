/** Deterministic Open Graph / X Card metadata builder and HTML injector for PoA Domains. */
import { createHash } from "node:crypto";
import { API_ORIGIN } from "./api-contract.js";
import { principal } from "./auth.js";
import { EMOJI17_TEST_ROWS, normalizeName } from "./names.js";
import { POA_NEW_NAME_PRICES } from "./new-name-prices.js";
import {
  OG_HEIGHT,
  OG_WIDTH,
  POA_EMOJI_BANNER_GLYPHS,
  type OgBadge,
  type OgHeroRun,
  type OgPrizePanelRow,
  type OgRenderCard,
} from "./og-png.js";
import { PROFILE_SCHEMA_V1, stripProfileMarkdown } from "./profile.js";
import { DEFAULT_RESERVED_NAMES } from "./reserved.js";

export const OG_SCHEMA_VERSION = "og-v3";
const MAX_OG_SEGMENT_CHARS = 256;
const RESERVED_ROOT_SET = new Set<string>(DEFAULT_RESERVED_NAMES);

export interface OgEscrowSnapshot {
  market?: readonly any[];
  subnames?: readonly any[];
}

export interface OgPreviewBuildOptions {
  /** Set when upstream registry reads failed transiently; prevents synthesizing false UNREGISTERED/AVAILABLE cards. */
  lookupFailed?: boolean;
}

export interface OgPreviewSpec {
  kind: "site" | "domain" | "owner";
  /** True for nonexistent/unmintable/invalid routes (serve HTTP 404 + noindex + omit OG/X cards). */
  notFound?: boolean;
  /** True when registry state could not be loaded (never cache degraded fallback in edge/social caches). */
  lookupFailed?: boolean;
  title: string;
  description: string;
  canonicalUrl: string;
  imagePath: string;
  imageUrl: string;
  imageAlt: string;
  version: string;
  card: OgRenderCard;
  emojiGraphemes: string[];
  avatarDomain: string | null;
  /** Committed profile image URI (e.g. ipfs://<cid> or https://...) for zero-DO media loading. */
  avatarImageUri?: string | null;
}

const EMOJI_SHORT_NAMES: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const row of EMOJI17_TEST_ROWS) {
    const [, status, shortName, , , , fullyQualifiedHex] = row;
    if (status === "component" || !fullyQualifiedHex || !shortName) continue;
    try {
      const canonical = String.fromCodePoint(...fullyQualifiedHex.split(" ").map((h) => parseInt(h, 16)));
      if (!map.has(canonical)) map.set(canonical, shortName);
    } catch {}
  }
  return map;
})();

export function emojiShortName(grapheme: string): string | null {
  return EMOJI_SHORT_NAMES.get(grapheme) ?? null;
}

/** Converts an emoji grapheme to Google Noto Color Emoji 128px PNG URL (strips FE0F, pads <4-digit hex). */
export function notoEmojiPngUrl(grapheme: string): string | null {
  const parts: string[] = [];
  for (const ch of [...grapheme]) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp === 0xfe0f) continue;
    parts.push(cp.toString(16).padStart(4, "0"));
  }
  if (!parts.length) return null;
  const hex = parts.join("_");
  if (!/^[0-9a-f]{4,6}(?:_[0-9a-f]{4,6})*$/.test(hex)) return null;
  return `https://fonts.gstatic.com/s/e/notoemoji/latest/${hex}/128.png`;
}

function unwrapState(statePayload: any): any {
  if (!statePayload || typeof statePayload !== "object") return null;
  return statePayload.state && typeof statePayload.state === "object" ? statePayload.state : statePayload;
}

const SAFE_ASCII_OG_SEGMENT_RE = /^[a-z0-9._-]+$/i;
const OG_HEX_SEGMENT_RE = /^(?:[0-9a-f]{2}){1,256}$/i;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_STRICT = new TextDecoder("utf-8", { fatal: true });

/** Safely decodes a URL path segment (handles accidental double-encoding like %25E2%259D%25A4%25EF%25B8%258F -> ❤️). */
export function decodeUrlSegmentSafe(raw: string): string {
  let out = String(raw ?? "");
  for (let pass = 0; pass < 2; pass++) {
    if (!/%[0-9a-f]{2}/i.test(out)) break;
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}

/** Encodes a UTF-8 string into lowercase ASCII hex for crawler-safe /og/dx/ and /og/px/ image URLs (zero % escapes). */
export function encodeOgHexSegment(value: string): string {
  const bytes = UTF8_ENCODER.encode(value);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Decodes a lowercase/uppercase UTF-8 hex segment back to text, returning null on invalid hex or invalid UTF-8. */
export function decodeOgHexSegment(hex: string): string | null {
  const clean = String(hex ?? "").trim();
  if (!OG_HEX_SEGMENT_RE.test(clean)) return null;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  try {
    return UTF8_DECODER_STRICT.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Builds a pure-ASCII OG/X image path. Plain ASCII names keep `/og/d/<name>.png`; non-ASCII / emoji names
 * use `/og/dx/<utf8-hex>.png` (and `/og/px/<utf8-hex>.png`) so X/Twitterbot and media proxies never choke on
 * or double-encode percent-escaped multi-byte UTF-8 / variation-selector (`%EF%B8%8F`) filenames.
 */
export function ogEntityImagePath(kind: "d" | "p", value: string, version?: string | null): string {
  const clean = value || (kind === "d" ? "domain" : "owner");
  const qs = version ? `?v=${version}` : "";
  if (SAFE_ASCII_OG_SEGMENT_RE.test(clean)) {
    return `/og/${kind}/${clean}.png${qs}`;
  }
  const hex = encodeOgHexSegment(clean);
  if (hex.length > 0 && hex.length <= 512) {
    return `/og/${kind}x/${hex}.png${qs}`;
  }
  return `/og/${kind}/${encodeURIComponent(clean)}.png${qs}`;
}

function cleanText(raw: unknown, maxLen = 200): string {
  const normalized = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Slice by Unicode code points (never splitting a UTF-16 surrogate pair mid-emoji) and strip unpaired surrogates.
  const cps = Array.from(normalized);
  const clipped = cps.length > maxLen ? cps.slice(0, maxLen).join("") : normalized;
  return clipped.replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "");
}

export function formatPoaShort(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(s)) return s;
  const [intPart, fracPart = ""] = s.split(".");
  const trimmedFrac = fracPart.replace(/0+$/, "");
  const formattedInt = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return trimmedFrac ? `${formattedInt}.${trimmedFrac}` : formattedInt;
}

function shortenAddress(addr: string): string {
  const s = cleanText(addr, 128);
  return s.length > 18 ? `${s.slice(0, 8)}…${s.slice(-5)}` : s;
}

function primaryNameFor(state: any, owner: string): string | null {
  if (!state || !owner) return null;
  const primaries = state.primaryNames;
  if (primaries && typeof primaries === "object") {
    const direct = primaries[owner];
    if (typeof direct === "string" && direct) return direct;
  }
  return null;
}

function asciiSafeLabel(value: string): string {
  // Replaces non-ASCII emoji with Unicode short name or removes them for pure-ASCII sub-captions/URLs.
  let out = "";
  for (const ch of [...value]) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp <= 0x7e) {
      out += ch;
    } else if (cp === 0xb7 || cp === 0x2013 || cp === 0x2014 || cp === 0x2026 || cp === 0x2022 || cp === 0x2192) {
      out += ch;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function buildHeroFromNormalized(
  canonical: string,
  labels: { canonical: string; tokens: string[] }[],
): { runs: OgHeroRun[]; emojis: string[]; singleEmojiCaption: string | null } {
  const runs: OgHeroRun[] = [];
  const emojis: string[] = [];

  const pushLabel = (label: { canonical: string; tokens: string[] }, accent: boolean) => {
    let textBuf = "";
    const flush = () => {
      if (textBuf) {
        runs.push({ kind: "text", value: textBuf, accent });
        textBuf = "";
      }
    };
    // Reconstruct each token's exact substring from tokens
    for (const tok of label.tokens) {
      if (tok.startsWith("a")) {
        textBuf += tok.slice(1);
      } else if (tok.startsWith("u")) {
        flush();
        const cps = tok
          .slice(1)
          .split("-")
          .map((h) => parseInt(h, 16))
          .filter((n) => Number.isFinite(n));
        if (cps.length) {
          const g = String.fromCodePoint(...cps);
          runs.push({ kind: "emoji", value: g, accent });
          if (!emojis.includes(g)) emojis.push(g);
        }
      }
    }
    flush();
  };

  if (labels.length === 2) {
    pushLabel(labels[0]!, false);
    runs.push({ kind: "text", value: ".", accent: true });
    pushLabel(labels[1]!, true);
  } else if (labels.length === 1) {
    pushLabel(labels[0]!, false);
  } else {
    runs.push({ kind: "text", value: asciiSafeLabel(canonical) || "domain" });
  }

  let singleEmojiCaption: string | null = null;
  if (labels.length === 1 && runs.length === 1 && runs[0]!.kind === "emoji") {
    singleEmojiCaption = emojiShortName(runs[0]!.value) ?? "EMOJI";
  }

  return { runs, emojis, singleEmojiCaption };
}

function classifyNameBadge(
  labels: { canonical: string; tokens: string[] }[],
  tier: "standard" | "premium",
): string {
  const isSub = labels.length === 2;
  const first = labels[0]!;
  let emojis = 0;
  let letters = 0;
  let digits = 0;
  for (const tok of first.tokens) {
    if (tok.startsWith("u")) emojis++;
    else if (/^a[0-9]$/.test(tok)) digits++;
    else letters++;
  }
  if (isSub) {
    const parentAscii = asciiSafeLabel(labels[1]!.canonical);
    if (parentAscii === "coupon") return "DOMAIN COUPON";
    return parentAscii ? `SUBDOMAIN · .${parentAscii.toUpperCase()}` : "SUBDOMAIN";
  }
  if (emojis > 0 && !letters && !digits) {
    return emojis === 1 && tier === "premium" ? "PREMIUM EMOJI" : `MULTI-EMOJI (${emojis})`;
  }
  if (digits > 0 && !letters && !emojis) return "NUMBER · STANDARD";
  if (letters > 0 && !digits && !emojis) return "WORD · STANDARD";
  if (emojis > 0) return "HYBRID · EMOJI";
  return "HYBRID · ALPHANUMERIC";
}

function computeVersionHash(payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update(OG_SCHEMA_VERSION + "\0" + JSON.stringify(payload))
    .digest("hex")
    .slice(0, 10);
}

function normalizeOrigin(origin?: string): string {
  const clean = String(origin || API_ORIGIN).replace(/\/+$/, "");
  return /^https?:\/\//i.test(clean) ? clean : API_ORIGIN;
}

export const OG_TAB_VIEW_SLUGS = [
  "auctions-current",
  "auctions-upcoming",
  "auctions-past",
  "listings-domains",
  "listings-subdomains",
  "listings-coupons",
  "explore-names",
  "leaderboard",
  "explore-leaderboard",
  "explore-actions",
  "explore-offers",
  "explore-history",
  "explore-balances",
  "explore-resources",
  "explore-raw",
  "manage-all",
  "manage-listed-sale",
  "manage-listed-auction",
  "manage-subdomains",
  "handoff",
] as const;

export type OgTabViewSlug = (typeof OG_TAB_VIEW_SLUGS)[number];

const OG_TAB_VIEW_SET = new Set<string>(OG_TAB_VIEW_SLUGS);
const TAB_ALIASES: Record<string, string> = { advanced: "handoff", listings: "market", manage: "escrow" };
const VALID_AUCTION_TABS = new Set(["current", "upcoming", "past"]);
const VALID_LISTING_TABS = new Set(["domains", "subdomains", "coupons"]);
const VALID_EXPLORE_TABS = new Set(["names", "leaderboard", "actions", "offers", "history", "balances", "resources", "raw"]);
const VALID_MANAGE_TABS = new Set(["all", "listed", "subdomains"]);
const VALID_LISTED_SUBTABS = new Set(["sale", "auction"]);

export function parseOgViewSlug(raw: string): OgTabViewSlug | null {
  const s = String(raw || "").trim().toLowerCase();
  return OG_TAB_VIEW_SET.has(s) ? (s as OgTabViewSlug) : null;
}

/** Parses URL query parameters into a canonical tabbed-view OG slug, or null for the default home Find view. */
export function parseSiteTabView(search: string | URLSearchParams): OgTabViewSlug | null {
  const sp = typeof search === "string" ? new URLSearchParams(search) : search;
  const rawTab = (sp.get("tab") ?? "").trim().toLowerCase();
  const aliased = TAB_ALIASES[rawTab] ?? rawTab;
  const au = (sp.get("auctions") ?? "").trim().toLowerCase();
  const mk = (sp.get("listings") ?? sp.get("market") ?? sp.get("sub") ?? "").trim().toLowerCase();
  const exRaw = (sp.get("explore") ?? "").trim().toLowerCase();
  const ex = exRaw === "activity" ? "actions" : exRaw;
  const mg = (sp.get("manage") ?? "").trim().toLowerCase();
  const ls = (sp.get("listed") ?? "").trim().toLowerCase();

  const hasAu = VALID_AUCTION_TABS.has(au);
  const hasMk = VALID_LISTING_TABS.has(mk);
  const hasEx = VALID_EXPLORE_TABS.has(ex);
  const hasMg = VALID_MANAGE_TABS.has(mg);
  const hasLs = VALID_LISTED_SUBTABS.has(ls);

  const tab =
    aliased === "auctions" || aliased === "market" || aliased === "explore" || aliased === "leaderboard" || aliased === "escrow" || aliased === "handoff"
      ? aliased
      : !rawTab && hasAu
        ? "auctions"
        : !rawTab && hasMk
          ? "market"
          : !rawTab && hasEx
            ? "explore"
            : !rawTab && (hasMg || hasLs)
              ? "escrow"
              : "find";

  if (tab === "find") return null;
  if (tab === "leaderboard") return "leaderboard";
  if (tab === "auctions") return `auctions-${hasAu ? au : "current"}` as OgTabViewSlug;
  if (tab === "market") return `listings-${hasMk ? mk : "domains"}` as OgTabViewSlug;
  if (tab === "explore") return ex === "leaderboard" ? "leaderboard" : (`explore-${hasEx ? ex : "names"}` as OgTabViewSlug);
  if (tab === "escrow") {
    const m = hasMg ? mg : hasLs ? "listed" : "all";
    if (m === "listed") return `manage-listed-${hasLs ? ls : "sale"}` as OgTabViewSlug;
    return `manage-${m}` as OgTabViewSlug;
  }
  return "handoff";
}

function poaMicrosSafe(raw: unknown): bigint {
  const s = String(raw ?? "").trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) return 0n;
  const [i, f = ""] = s.split(".");
  return BigInt(i!) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}

function formatMicrosShort(micros: bigint): string {
  const whole = micros / 1_000_000n;
  const frac = String(micros % 1_000_000n).padStart(6, "0").replace(/0+$/, "");
  const intStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${intStr}.${frac}` : intStr;
}

function extractSiteCounts(statePayload: any): {
  activeCount: number;
  rootCount: number;
  subCount: number;
  uniqueOwners: number;
  sequence: number;
  offersCount: number;
  auctionsCount: number;
  receiptsCount: number;
} {
  const state = unwrapState(statePayload);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : null);
  let activeCount = num(statePayload?.activeCount) ?? 0;
  let rootCount = num(statePayload?.rootCount) ?? 0;
  let subCount = num(statePayload?.subCount) ?? 0;
  let uniqueOwners = num(statePayload?.uniqueOwners) ?? 0;
  let sequence = num(statePayload?.sequence) ?? num(state?.sequence) ?? 0;
  let offersCount = num(statePayload?.offersCount) ?? 0;
  let auctionsCount = num(statePayload?.auctionsCount) ?? 0;
  let receiptsCount = num(statePayload?.receiptsCount) ?? 0;

  if (state?.names && state?.deeds && (!activeCount || (!rootCount && !subCount))) {
    const owners = new Set<string>();
    activeCount = 0;
    rootCount = 0;
    subCount = 0;
    for (const [name, entry] of Object.entries<any>(state.names)) {
      const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
      if (!deed || deed.retired) continue;
      activeCount++;
      if (name.includes(".") || deed.parentId) subCount++;
      else rootCount++;
      if (typeof deed.owner === "string" && deed.owner) owners.add(deed.owner);
    }
    uniqueOwners = owners.size;
    if (!offersCount && state.offers && typeof state.offers === "object") {
      offersCount = Object.values<any>(state.offers).filter((o) => o && !o.cancelled && o.uses < o.maxUses).length;
    }
    if (!auctionsCount && state.auctions && typeof state.auctions === "object") {
      auctionsCount = Object.keys(state.auctions).length;
    }
    if (!receiptsCount && state.receipts && typeof state.receipts === "object") {
      receiptsCount = Object.keys(state.receipts).length;
    }
  }
  return { activeCount, rootCount, subCount, uniqueOwners, sequence, offersCount, auctionsCount, receiptsCount };
}

function summarizeEscrowForTabs(escrow?: OgEscrowSnapshot | null) {
  const market = Array.isArray(escrow?.market) ? escrow!.market : [];
  const subnames = Array.isArray(escrow?.subnames) ? escrow!.subnames : [];

  let openDomainListings = 0;
  let domainFloor: bigint | null = null;
  let openSubListings = 0;
  let subFloor: bigint | null = null;
  let openCouponListings = 0;
  let couponFloor: bigint | null = null;
  let liveAuctions = 0;
  let highLiveBid: bigint | null = null;
  let upcomingAuctions = 0;
  let minUpcomingReserve: bigint | null = null;
  let pastAuctions = 0;
  let topPastAuction: bigint | null = null;

  for (const item of market) {
    if (!item) continue;
    const name = String(item.name || "");
    const isCoupon = name.endsWith(".coupon");
    const isSub = name.includes(".") && !isCoupon;
    if (item.status === "OPEN") {
      if (item.kind === "auction") {
        if (item.high?.amount) {
          liveAuctions++;
          const hb = poaMicrosSafe(item.high.amount);
          if (hb > 0n && (highLiveBid === null || hb > highLiveBid)) highLiveBid = hb;
        } else {
          upcomingAuctions++;
          const rv = poaMicrosSafe(item.price);
          if (rv > 0n && (minUpcomingReserve === null || rv < minUpcomingReserve)) minUpcomingReserve = rv;
        }
      } else {
        const p = poaMicrosSafe(item.price);
        if (isCoupon) {
          openCouponListings++;
          if (p > 0n && (couponFloor === null || p < couponFloor)) couponFloor = p;
        } else if (isSub) {
          openSubListings++;
          if (p > 0n && (subFloor === null || p < subFloor)) subFloor = p;
        } else {
          openDomainListings++;
          if (p > 0n && (domainFloor === null || p < domainFloor)) domainFloor = p;
        }
      }
    } else if (item.kind === "auction" && (item.status === "COMPLETE" || item.status === "SETTLED" || item.status === "SOLD" || item.status === "SETTLING")) {
      pastAuctions++;
      const w = poaMicrosSafe(item.settledPrice || item.high?.amount || item.price);
      if (w > 0n && (topPastAuction === null || w > topPastAuction)) topPastAuction = w;
    }
  }

  let openSubPrograms = 0;
  for (const s of subnames) {
    if (!s || s.status !== "OPEN") continue;
    openSubPrograms++;
    const p = poaMicrosSafe(s.price);
    if (p > 0n && (subFloor === null || p < subFloor)) subFloor = p;
  }

  return {
    openDomainListings,
    domainFloor,
    openSubListings,
    openSubPrograms,
    subFloor,
    openCouponListings,
    couponFloor,
    liveAuctions,
    highLiveBid,
    upcomingAuctions,
    minUpcomingReserve,
    pastAuctions,
    topPastAuction,
  };
}

export function buildSiteTabOgPreview(
  slug: OgTabViewSlug,
  statePayload?: any,
  escrow?: OgEscrowSnapshot | null,
  origin?: string,
): OgPreviewSpec {
  const baseOrigin = normalizeOrigin(origin);
  const c = extractSiteCounts(statePayload);
  const e = summarizeEscrowForTabs(escrow);

  let queryPath = "/";
  let headerLink = "poadomains.link";
  let title = "PoA domains";
  let description = "Permanent POA domains, emoji names, auctions, and subdomains on poadomains.link.";
  let statusText = "POA DOMAINS";
  let accent: OgRenderCard["accent"] = "cyan";
  let emoji = "🌐";
  let heroTitle = "PoA domains";
  const badges: OgBadge[] = [];
  let subtitle = "Permanent POA domains, emoji names, auctions & subdomains.";
  let footerLeft = "PERMANENT POA REGISTRY";
  let footerRight = "NO RENEWALS · NATIVE POA ESCROW";

  switch (slug) {
    case "listings-subdomains": {
      queryPath = "/?tab=listings&listings=subdomains";
      headerLink = "poadomains.link · listings / subdomains";
      accent = "emerald";
      statusText = "LISTINGS · SUBDOMAINS";
      emoji = "🌿";
      heroTitle = "Subdomains";
      title = "Subdomains · Listings · PoA domains";
      const totalOpts = e.openSubPrograms + e.openSubListings;
      description =
        totalOpts > 0
          ? `Mint permanent subdomains under ${e.openSubPrograms} open parent ${e.openSubPrograms === 1 ? "domain" : "domains"}${e.openSubListings ? ` or buy ${e.openSubListings} listed subdomains` : ""}${e.subFloor ? ` starting at ${formatMicrosShort(e.subFloor)} POA` : ""} on poadomains.link.`
          : "Explore open subdomain mint programs and permanent subdomains listed for sale in POA on poadomains.link.";
      if (e.openSubPrograms > 0) badges.push({ text: `${e.openSubPrograms} OPEN ${e.openSubPrograms === 1 ? "PARENT" : "PARENTS"}`, tone: "emerald" });
      if (e.openSubListings > 0) badges.push({ text: `${e.openSubListings} ${e.openSubListings === 1 ? "RESALE" : "RESALES"}`, tone: "cyan" });
      if (e.subFloor) badges.push({ text: `FROM ${formatMicrosShort(e.subFloor)} POA`, tone: "amber" });
      if (!badges.length) badges.push({ text: "OPEN SUBDOMAIN MINTING", tone: "emerald" });
      badges.push({ text: "PERMANENT DEEDS", tone: "muted" });
      subtitle = "Mint directly under *.parent domains or buy listed subdomains with instant POA escrow.";
      footerLeft = "SUBDOMAIN MARKETPLACE";
      footerRight = "AUTOMATIC POA ESCROW · NO RENEWALS";
      break;
    }
    case "listings-domains": {
      queryPath = "/?tab=listings";
      headerLink = "poadomains.link · listings / domains";
      accent = "emerald";
      statusText = "LISTINGS · DOMAINS";
      emoji = "🌐";
      heroTitle = "Domain Listings";
      title = "Domain Listings · PoA domains";
      description =
        e.openDomainListings > 0
          ? `Browse ${e.openDomainListings} permanent root domains for sale${e.domainFloor ? ` from ${formatMicrosShort(e.domainFloor)} POA` : ""} with instant POA escrow on poadomains.link.`
          : "Browse permanent text and emoji domains listed for fixed-price sale in POA on poadomains.link.";
      if (e.openDomainListings > 0) badges.push({ text: `${e.openDomainListings} FOR SALE`, tone: "emerald" });
      if (e.domainFloor) badges.push({ text: `FLOOR ${formatMicrosShort(e.domainFloor)} POA`, tone: "amber" });
      badges.push({ text: "INSTANT POA ESCROW", tone: "cyan" });
      subtitle = "Fixed-price root domain marketplace with automatic on-chain title settlement.";
      footerLeft = "POA MARKETPLACE";
      footerRight = "INSTANT AUTOMATIC SETTLEMENT";
      break;
    }
    case "listings-coupons": {
      queryPath = "/?tab=listings&listings=coupons";
      headerLink = "poadomains.link · listings / coupons";
      accent = "emerald";
      statusText = "LISTINGS · COUPONS";
      emoji = "🎟️";
      heroTitle = "Domain Coupons";
      title = "Coupons · Listings · PoA domains";
      description =
        e.openCouponListings > 0
          ? `Shop ${e.openCouponListings} transferable *.coupon vouchers${e.couponFloor ? ` starting at ${formatMicrosShort(e.couponFloor)} POA` : ""} — each redeems for 1 free permanent Standard domain.`
          : "Buy and trade transferable *.coupon vouchers redeemable for 1 free permanent Standard PoA domain.";
      if (e.openCouponListings > 0) badges.push({ text: `${e.openCouponListings} FOR SALE`, tone: "emerald" });
      if (e.couponFloor) badges.push({ text: `FROM ${formatMicrosShort(e.couponFloor)} POA`, tone: "amber" });
      badges.push({ text: "1 FREE STANDARD DOMAIN", tone: "cyan" });
      subtitle = "Transferable *.coupon deeds redeemable for any available 100 POA Standard root domain.";
      footerLeft = "COUPON MARKETPLACE";
      footerRight = "REDEEM OR TRADE ANYTIME";
      break;
    }
    case "auctions-current": {
      queryPath = "/?tab=auctions&auctions=current";
      headerLink = "poadomains.link · auctions / current";
      accent = "amber";
      statusText = "AUCTIONS · LIVE";
      emoji = "🏷️";
      heroTitle = "Live Auctions";
      title = "Live Auctions · PoA domains";
      description =
        e.liveAuctions > 0
          ? `${e.liveAuctions} live POA domain ${e.liveAuctions === 1 ? "auction" : "auctions"} underway${e.highLiveBid ? ` (top bid ${formatMicrosShort(e.highLiveBid)} POA)` : ""}. Outbids credit back automatically.`
          : "Bid on live POA domain auctions with 3-hour timers, >10% bid increments, and automatic settlement.";
      badges.push({ text: `${e.liveAuctions} LIVE NOW`, tone: "amber" });
      if (e.highLiveBid) badges.push({ text: `TOP BID ${formatMicrosShort(e.highLiveBid)} POA`, tone: "emerald" });
      badges.push({ text: "3H TIMER · >10% STEP", tone: "cyan" });
      subtitle = "Active first-bid POA auctions with instant outbid credits and automatic title handover.";
      footerLeft = "POA AUCTION HOUSE";
      footerRight = "AUTOMATIC ESCROW SETTLEMENT";
      break;
    }
    case "auctions-upcoming": {
      queryPath = "/?tab=auctions&auctions=upcoming";
      headerLink = "poadomains.link · auctions / upcoming";
      accent = "amber";
      statusText = "AUCTIONS · UPCOMING";
      emoji = "⏳";
      heroTitle = "Upcoming Auctions";
      title = "Upcoming Auctions · PoA domains";
      description =
        e.upcomingAuctions > 0
          ? `${e.upcomingAuctions} queued POA ${e.upcomingAuctions === 1 ? "auction" : "auctions"} waiting for the first bid${e.minUpcomingReserve ? ` from ${formatMicrosShort(e.minUpcomingReserve)} POA reserve` : ""}. First bid starts the 3h clock.`
          : "Browse upcoming POA domain auctions — place the opening bid to start the 3-hour countdown.";
      badges.push({ text: `${e.upcomingAuctions} QUEUED`, tone: "amber" });
      if (e.minUpcomingReserve) badges.push({ text: `FROM ${formatMicrosShort(e.minUpcomingReserve)} POA`, tone: "emerald" });
      badges.push({ text: "FIRST BID STARTS 3H CLOCK", tone: "cyan" });
      subtitle = "Queued inventory and holder auctions ready to launch as soon as the opening reserve is met.";
      footerLeft = "POA AUCTION QUEUE";
      footerRight = "FIRST BID TRIGGERS 3H COUNTDOWN";
      break;
    }
    case "auctions-past": {
      queryPath = "/?tab=auctions&auctions=past";
      headerLink = "poadomains.link · auctions / past";
      accent = "slate";
      statusText = "AUCTIONS · PAST";
      emoji = "🏛️";
      heroTitle = "Past Auctions";
      title = "Past Auctions · PoA domains";
      description =
        e.pastAuctions > 0
          ? `Review ${e.pastAuctions} settled POA domain auctions${e.topPastAuction ? ` (top sale ${formatMicrosShort(e.topPastAuction)} POA)` : ""} with verifiable escrow history on poadomains.link.`
          : "Review completed POA domain auctions, final winning bids, and verified title settlements.";
      if (e.pastAuctions > 0) badges.push({ text: `${e.pastAuctions} SETTLED`, tone: "cyan" });
      if (e.topPastAuction) badges.push({ text: `TOP WIN ${formatMicrosShort(e.topPastAuction)} POA`, tone: "amber" });
      badges.push({ text: "VERIFIED SETTLEMENTS", tone: "muted" });
      subtitle = "Completed POA domain auctions with verifiable winning bids and permanent on-chain deeds.";
      footerLeft = "AUCTION ARCHIVE";
      footerRight = "VERIFIED ON-CHAIN SETTLEMENTS";
      break;
    }
    case "explore-names": {
      queryPath = "/?tab=explore";
      headerLink = "poadomains.link · explore / names";
      accent = "cyan";
      statusText = "EXPLORE · NAMES";
      emoji = "🧭";
      heroTitle = "Registered Names";
      title = "Registered Names · Explore · PoA domains";
      description =
        c.activeCount > 0
          ? `Explore ${c.activeCount.toLocaleString("en-US")} active permanent PoA domains and subdomains across ${c.uniqueOwners.toLocaleString("en-US")} holders on poadomains.link.`
          : "Explore every registered permanent text domain, emoji name, and subdomain on poadomains.link.";
      if (c.activeCount > 0) badges.push({ text: `${c.activeCount.toLocaleString("en-US")} ACTIVE NAMES`, tone: "cyan" });
      if (c.uniqueOwners > 0) badges.push({ text: `${c.uniqueOwners.toLocaleString("en-US")} HOLDERS`, tone: "emerald" });
      if (c.subCount > 0) badges.push({ text: `${c.subCount.toLocaleString("en-US")} SUBDOMAINS`, tone: "amber" });
      subtitle = "Filter registered domains, emoji names, subdomains, coupons, and custom profiles live.";
      footerLeft = "PUBLIC REGISTRY EXPLORER";
      footerRight = c.sequence > 0 ? `SEQUENCE #${c.sequence.toLocaleString("en-US")}` : "PERMANENT ON-CHAIN DEEDS";
      break;
    }
    case "leaderboard":
    case "explore-leaderboard": {
      queryPath = "/?tab=leaderboard";
      headerLink = "poadomains.link · leaderboard & prize pools";
      accent = "amber";
      statusText = "LEADERBOARD · PRIZE POOLS";
      emoji = "🏆";
      heroTitle = "Leaderboard";
      title = "Leaderboard & Prize Pools · PoA domains";
      description =
        c.uniqueOwners > 0
          ? `Daily & weekly POA prize pools and top buyers/sellers across ${c.activeCount.toLocaleString("en-US")} active names and ${c.uniqueOwners.toLocaleString("en-US")} permanent holders.`
          : "Live daily & weekly POA prize pools and rankings of top buyers and sellers on poadomains.link.";
      if (c.uniqueOwners > 0) badges.push({ text: `${c.uniqueOwners.toLocaleString("en-US")} HOLDERS`, tone: "amber" });
      if (c.activeCount > 0) badges.push({ text: `${c.activeCount.toLocaleString("en-US")} ACTIVE NAMES`, tone: "cyan" });
      badges.push({ text: "50 / 30 / 20 PRIZE SPLIT", tone: "emerald" });
      subtitle = "Top buyers, sellers, and combined volume across every sales category with escrow-verified daily & weekly prize pools.";
      footerLeft = "POA DOMAINS LEADERBOARD";
      footerRight = "DAILY & WEEKLY UTC POOLS";
      break;
    }
    case "explore-actions": {
      queryPath = "/?tab=explore&explore=actions";
      headerLink = "poadomains.link · explore / activity";
      accent = "cyan";
      statusText = "EXPLORE · ACTIVITY";
      emoji = "⚡";
      heroTitle = "Live Activity";
      title = "Activity · Explore · PoA domains";
      description =
        c.receiptsCount > 0
          ? `Real-time feed of ${c.receiptsCount.toLocaleString("en-US")} committed registrations, sales, bids, transfers, and profile updates on poadomains.link.`
          : "Real-time feed of committed domain mints, POA sales, bids, transfers, and profile updates.";
      if (c.receiptsCount > 0) badges.push({ text: `${c.receiptsCount.toLocaleString("en-US")} COMMITTED ACTIONS`, tone: "cyan" });
      badges.push({ text: "MINTS · SALES · TRANSFERS", tone: "emerald" });
      badges.push({ text: "AGENT POLLING READY", tone: "muted" });
      subtitle = "Every committed registry receipt and escrow event streamed newest-first with agent poll URLs.";
      footerLeft = "LIVE ACTIVITY FEED";
      footerRight = "COMMITTED PROTOCOL RECEIPTS";
      break;
    }
    case "explore-offers": {
      queryPath = "/?tab=explore&explore=offers";
      headerLink = "poadomains.link · explore / offers";
      accent = "emerald";
      statusText = "EXPLORE · OFFERS";
      emoji = "🤝";
      heroTitle = "Standing Offers";
      title = "Offers · Explore · PoA domains";
      description = "Inspect standing registry offers, subdomain minting terms, and public offer conditions on poadomains.link.";
      if (c.offersCount > 0) badges.push({ text: `${c.offersCount.toLocaleString("en-US")} OPEN OFFERS`, tone: "emerald" });
      if (e.openSubPrograms > 0) badges.push({ text: `${e.openSubPrograms} SUBDOMAIN PROGRAMS`, tone: "cyan" });
      badges.push({ text: "PUBLIC REGISTRY", tone: "muted" });
      subtitle = "Standing registry offers and open subdomain terms verified directly against live state.";
      footerLeft = "PUBLIC REGISTRY OFFERS";
      footerRight = "VERIFIABLE ON-CHAIN TERMS";
      break;
    }
    case "explore-history": {
      queryPath = "/?tab=explore&explore=history";
      headerLink = "poadomains.link · explore / history";
      accent = "violet";
      statusText = "EXPLORE · HISTORY";
      emoji = "📜";
      heroTitle = "Auction History";
      title = "Auction History · Explore · PoA domains";
      description = "Browse complete auction records, bids, and historical settlement events on PoA domains.";
      if (c.auctionsCount > 0) badges.push({ text: `${c.auctionsCount.toLocaleString("en-US")} RECORDS`, tone: "cyan" });
      badges.push({ text: "BIDS & SETTLEMENTS", tone: "amber" });
      badges.push({ text: "IMMUTABLE JOURNAL", tone: "muted" });
      subtitle = "Full historical log of registry auctions, bids, and committed ownership transitions.";
      footerLeft = "REGISTRY HISTORY";
      footerRight = "VERIFIABLE JOURNAL LOG";
      break;
    }
    case "explore-balances": {
      queryPath = "/?tab=explore&explore=balances";
      headerLink = "poadomains.link · explore / balances";
      accent = "cyan";
      statusText = "EXPLORE · BALANCES";
      emoji = "💰";
      heroTitle = "Registry Balances";
      title = "Balances · Explore · PoA domains";
      description = "Inspect public registry balance accounts and verifiable ledger state on poadomains.link.";
      if (c.uniqueOwners > 0) badges.push({ text: `${c.uniqueOwners.toLocaleString("en-US")} HOLDERS`, tone: "cyan" });
      badges.push({ text: "PUBLIC LEDGER VIEW", tone: "emerald" });
      subtitle = "Transparent read-only inspection of public registry account balances and state snapshots.";
      footerLeft = "PUBLIC LEDGER";
      footerRight = "ZERO PRIVATE KEYS · READ-ONLY";
      break;
    }
    case "explore-resources": {
      queryPath = "/?tab=explore&explore=resources";
      headerLink = "poadomains.link · explore / resources";
      accent = "violet";
      statusText = "EXPLORE · RESOURCES";
      emoji = "📚";
      heroTitle = "Agent & API Docs";
      title = "Resources · Explore · PoA domains";
      description = "Connect AI agents and tools via Remote MCP, OpenAPI, llms.txt, and verified GitHub ownership backups.";
      badges.push({ text: "REMOTE MCP", tone: "cyan" });
      badges.push({ text: "OPENAPI · LLMS.TXT", tone: "emerald" });
      badges.push({ text: "LOCAL ED25519 SIGNING", tone: "amber" });
      subtitle = "Machine-readable discovery endpoints, schemas, and public backups for humans and AI agents.";
      footerLeft = "DEVELOPER & AGENT DOCS";
      footerRight = "MCP · OPENAPI · GITHUB ARCHIVE";
      break;
    }
    case "explore-raw": {
      queryPath = "/?tab=explore&explore=raw";
      headerLink = "poadomains.link · explore / raw";
      accent = "slate";
      statusText = "EXPLORE · RAW STATE";
      emoji = "🧾";
      heroTitle = "Raw Registry State";
      title = "Raw State · Explore · PoA domains";
      description = "Inspect the verifiable raw JSON registry state, sequence number, and state hash directly on poadomains.link.";
      if (c.sequence > 0) badges.push({ text: `SEQ #${c.sequence.toLocaleString("en-US")}`, tone: "cyan" });
      if (c.activeCount > 0) badges.push({ text: `${c.activeCount.toLocaleString("en-US")} ACTIVE NAMES`, tone: "emerald" });
      badges.push({ text: "VERIFIABLE JSON", tone: "muted" });
      subtitle = "Direct canonical JSON projection of the live PoA Domains registry state.";
      footerLeft = "CANONICAL STATE";
      footerRight = "CRYPTOGRAPHIC STATE HASH";
      break;
    }
    case "manage-all": {
      queryPath = "/?tab=manage";
      headerLink = "poadomains.link · manage";
      accent = "cyan";
      statusText = "MANAGE · DOMAINS";
      emoji = "⚙️";
      heroTitle = "Manage Domains";
      title = "Manage Domains · PoA domains";
      description = "Build unsigned agent handoffs to edit profiles, set your Main domain, sell, auction, transfer, or launch subdomains — zero keys in browser.";
      badges.push({ text: "ZERO KEYS IN BROWSER", tone: "emerald" });
      badges.push({ text: "PROFILES · TRANSFERS", tone: "cyan" });
      badges.push({ text: "UNSIGNED HANDOFFS", tone: "amber" });
      subtitle = "Select any public poa1 address or domain to prepare signed-locally agent actions safely.";
      footerLeft = "MANAGE DOMAIN BUILDER";
      footerRight = "UNSIGNED AGENT HANDOFFS";
      break;
    }
    case "manage-listed-sale": {
      queryPath = "/?tab=manage&manage=listed";
      headerLink = "poadomains.link · manage / for sale";
      accent = "emerald";
      statusText = "MANAGE · LISTED FOR SALE";
      emoji = "🏷️";
      heroTitle = "Listed For Sale";
      title = "Listed For Sale · Manage · PoA domains";
      description = "View, reprice, or cancel your active fixed-price POA domain listings with unsigned agent handoffs.";
      badges.push({ text: "FIXED-PRICE LISTINGS", tone: "emerald" });
      badges.push({ text: "REPRICE OR UNLIST", tone: "cyan" });
      badges.push({ text: "ZERO KEYS", tone: "muted" });
      subtitle = "Manage your open fixed-price POA escrow listings and prepare local-signed updates.";
      footerLeft = "MANAGE LISTINGS";
      footerRight = "NATIVE POA ESCROW";
      break;
    }
    case "manage-listed-auction": {
      queryPath = "/?tab=manage&manage=listed&listed=auction";
      headerLink = "poadomains.link · manage / auctions";
      accent = "amber";
      statusText = "MANAGE · FOR AUCTION";
      emoji = "🔥";
      heroTitle = "Listed For Auction";
      title = "Listed For Auction · Manage · PoA domains";
      description = "Track bids, reserves, and timers on your active POA domain auctions in Manage Domain Builder.";
      badges.push({ text: "HOLDER AUCTIONS", tone: "amber" });
      badges.push({ text: "TRACK BIDS & RESERVES", tone: "cyan" });
      badges.push({ text: "ZERO KEYS", tone: "muted" });
      subtitle = "Monitor live and queued POA auctions for your owned domains with automatic escrow payout.";
      footerLeft = "MANAGE AUCTIONS";
      footerRight = "AUTOMATIC ESCROW PAYOUT";
      break;
    }
    case "manage-subdomains": {
      queryPath = "/?tab=manage&manage=subdomains";
      headerLink = "poadomains.link · manage / subdomains";
      accent = "emerald";
      statusText = "MANAGE · SUBDOMAINS";
      emoji = "🌿";
      heroTitle = "Manage Subdomains";
      title = "Subdomains · Manage · PoA domains";
      description = "Open public *.yourdomain subdomain minting, set fixed POA prices, and receive automatic holder payouts.";
      badges.push({ text: "OPEN *.DOMAIN MINTING", tone: "emerald" });
      badges.push({ text: "SET FIXED POA PRICE", tone: "amber" });
      badges.push({ text: "AUTOMATIC PAYOUTS", tone: "cyan" });
      subtitle = "Turn any owned root domain into an open subdomain mint program settled via POA escrow.";
      footerLeft = "SUBDOMAIN BUILDER";
      footerRight = "AUTOMATIC HOLDER PAYOUTS";
      break;
    }
    case "handoff": {
      queryPath = "/?tab=handoff";
      headerLink = "poadomains.link · agent handoff";
      accent = "violet";
      statusText = "ADVANCED · HANDOFF";
      emoji = "🤖";
      heroTitle = "Agent Handoff";
      title = "Agent Handoff · PoA domains";
      description = "Build canonical unsigned JSON registry intents with deterministic digests for local Ed25519 agent signing.";
      badges.push({ text: "CANONICAL UNSIGNED JSON", tone: "cyan" });
      badges.push({ text: "LOCAL ED25519 SIGNING", tone: "emerald" });
      badges.push({ text: "ZERO KEYS", tone: "muted" });
      subtitle = "Inspect exact parameters, caps, and digests before your agent signs and submits locally.";
      footerLeft = "UNSIGNED INTENT BUILDER";
      footerRight = "LOCAL ED25519 SIGNING ONLY";
      break;
    }
  }

  const isLeaderboard = slug === "leaderboard" || slug === "explore-leaderboard";
  const card: OgRenderCard = {
    accent,
    statusText,
    headerLink,
    ...(isLeaderboard ? { brandBanner: "poa-emoji" as const } : {}),
    heroRuns: [
      { kind: "emoji", value: emoji },
      { kind: "text", value: heroTitle },
    ],
    badges: badges.slice(0, 4),
    subtitle,
    footerLeft,
    footerRight,
  };

  const version = computeVersionHash({
    kind: "tab",
    slug,
    title,
    description,
    badges: card.badges,
    footerRight,
    ...(isLeaderboard ? { brandBanner: "poa-emoji" } : {}),
  });
  const imagePath = `/og/view/${slug}.png?v=${version}`;
  return {
    kind: "site",
    title,
    description,
    canonicalUrl: `${baseOrigin}${queryPath}`,
    imagePath,
    imageUrl: `${baseOrigin}${imagePath}`,
    imageAlt: `${heroTitle} — PoA domains`,
    version,
    card,
    emojiGraphemes: isLeaderboard ? [...POA_EMOJI_BANNER_GLYPHS, emoji] : [emoji],
    avatarDomain: null,
    avatarImageUri: null,
  };
}

export type PrizePoolKind = "daily" | "weekly";
export type PrizePoolBoard = "buyers" | "sellers" | "combined";
export type PrizePoolCategory = "all" | "mint" | "fixed" | "auction" | "subdomain" | "coupon" | "emoji" | "premium" | "short";
export type PrizePoolRank = "split" | "1" | "2" | "3";

export interface ParsedPrizePoolSlug {
  slug: string;
  kind: PrizePoolKind;
  board: PrizePoolBoard | null;
  category: PrizePoolCategory | null;
  rank: PrizePoolRank | null;
  isOverview: boolean;
}

const POOL_SLUG_RE =
  /^(daily|weekly)(?:-(buyers|sellers|combined)-(all|mint|fixed|auction|subdomain|coupon|emoji|premium|short)-(split|1|2|3))?$/;

const POOL_BOARD_LABELS: Record<PrizePoolBoard, string> = {
  buyers: "Buyers",
  sellers: "Sellers",
  combined: "Combined",
};

const POOL_CAT_LABELS: Record<PrizePoolCategory, string> = {
  all: "All Sales",
  mint: "New Mints",
  fixed: "Fixed Sales",
  auction: "Auctions",
  subdomain: "Subdomains",
  coupon: "Coupons",
  emoji: "Emoji",
  premium: "1-Emoji",
  short: "Short (<=4)",
};

const POOL_SPLIT_BPS = [5000n, 3000n, 2000n] as const;

export function parsePrizePoolSlug(raw: string | null | undefined): ParsedPrizePoolSlug | null {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean) return null;
  const m = POOL_SLUG_RE.exec(clean);
  if (!m) return null;
  const kind = m[1] as PrizePoolKind;
  if (!m[2]) {
    return { slug: kind, kind, board: null, category: null, rank: null, isOverview: true };
  }
  const board = m[2] as PrizePoolBoard;
  const category = m[3] as PrizePoolCategory;
  const rank = m[4] as PrizePoolRank;
  return { slug: `${kind}-${board}-${category}-${rank}`, kind, board, category, rank, isOverview: false };
}

export function formatPrizePoolSlug(
  kind: string,
  board?: string | null,
  category?: string | null,
  rank?: string | null,
): string {
  const k = kind === "daily" ? "daily" : "weekly";
  if (!board || !category || !rank) return k;
  const parsed = parsePrizePoolSlug(`${k}-${board}-${category}-${rank}`);
  return parsed ? parsed.slug : k;
}

function shortPoolAddr(addr: string): string {
  const s = String(addr || "").trim();
  return s.length > 14 ? `${s.slice(0, 8)}...${s.slice(-4)}` : s;
}

/** Collects up to 3 top unique sponsor addresses plus depositAddress for lightweight primary-domain lookup. */
export function collectPrizePoolLookupAddresses(
  parsed: ParsedPrizePoolSlug,
  prizePoolsPayload?: any,
): string[] {
  const pool = prizePoolsPayload?.pools?.[parsed.kind];
  const out: string[] = [];
  const seen = new Set<string>();
  const addAddr = (v: unknown) => {
    const s = typeof v === "string" ? v.trim() : "";
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  const sponsors: any[] = Array.isArray(pool?.sponsors) ? pool.sponsors : [];
  const filtered = parsed.isOverview
    ? sponsors
    : sponsors.filter(
        (s) =>
          (s?.board || "buyers") === parsed.board &&
          (s?.category || "all") === parsed.category &&
          String(s?.rank || "split") === parsed.rank,
      );
  const bySponsor = new Map<string, bigint>();
  for (const s of filtered) {
    const addr = typeof s?.contributor === "string" ? s.contributor.trim() : "";
    if (!addr) continue;
    bySponsor.set(addr, (bySponsor.get(addr) ?? 0n) + poaMicrosSafe(s?.amount));
  }
  const ranked = [...bySponsor.entries()].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0].localeCompare(b[0])));
  for (const [addr] of ranked.slice(0, 3)) addAddr(addr);
  if (prizePoolsPayload?.depositAddress) addAddr(prizePoolsPayload.depositAddress);
  return out;
}

/** Extracts an owner's primary domain label from a /v1/page-preview?kind=p response or full state snapshot. */
export function extractPrimaryNameFromPreview(owner: string, payload: any): string | null {
  if (!owner || !payload || typeof payload !== "object") return null;
  if (typeof payload.primary === "string" && payload.primary.trim()) return payload.primary.trim();
  if (typeof payload.primaryName === "string" && payload.primaryName.trim()) return payload.primaryName.trim();
  const state = unwrapState(payload);
  const direct = state?.primaryNames?.[owner];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (state?.names && state?.deeds) {
    let best: string | null = null;
    for (const [name, entry] of Object.entries<any>(state.names)) {
      const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
      if (!deed || deed.retired || deed.owner !== owner) continue;
      if (best === null || name.length < best.length || (name.length === best.length && name < best)) best = name;
    }
    if (best) return best;
  }
  return null;
}

export function buildPrizePoolOgPreview(
  slugOrParsed: string | ParsedPrizePoolSlug,
  statePayload?: any,
  prizePoolsPayload?: any,
  origin?: string,
  resolvedNames?: ReadonlyMap<string, string> | Record<string, string>,
): OgPreviewSpec {
  const parsed = typeof slugOrParsed === "string" ? parsePrizePoolSlug(slugOrParsed) : slugOrParsed;
  const baseOrigin = normalizeOrigin(origin);
  if (!parsed) {
    return buildSiteTabOgPreview("leaderboard", statePayload, null, baseOrigin);
  }

  const lookupPrimary = (addr: string): string | null => {
    if (!addr) return null;
    if (resolvedNames) {
      const hit = resolvedNames instanceof Map
        ? resolvedNames.get(addr)
        : (resolvedNames as Record<string, string>)[addr];
      if (typeof hit === "string" && hit.trim()) return hit.trim();
    }
    return extractPrimaryNameFromPreview(addr, statePayload);
  };

  const pool = prizePoolsPayload?.pools?.[parsed.kind] ?? null;
  const periodId = typeof pool?.periodId === "string" && pool.periodId ? pool.periodId : `${parsed.kind}`;
  const periodTag = periodId.includes(":") ? periodId.split(":")[1]!.toUpperCase() : parsed.kind.toUpperCase();
  const minMicros = poaMicrosSafe(prizePoolsPayload?.minContribution ?? "10");
  const minStr = formatMicrosShort(minMicros > 0n ? minMicros : 10_000_000n);
  const poolWallet = typeof prizePoolsPayload?.depositAddress === "string" ? prizePoolsPayload.depositAddress.trim() : "";
  const poolPrimary = poolWallet ? lookupPrimary(poolWallet) : null;
  const poolFootLabel = poolPrimary ? `POOL: ${poolPrimary.toUpperCase()} · MIN ${minStr} POA` : `DIRECT MEMO · MIN ${minStr} POA`;

  const allSponsors: any[] = Array.isArray(pool?.sponsors) ? pool.sponsors : [];
  const matchingSponsors = parsed.isOverview
    ? allSponsors
    : allSponsors.filter(
        (s) =>
          (s?.board || "buyers") === parsed.board &&
          (s?.category || "all") === parsed.category &&
          String(s?.rank || "split") === parsed.rank,
      );

  const sponsorTotals = new Map<string, bigint>();
  const sponsorLabels: string[] = [];
  let matchingMicros = 0n;
  for (const s of matchingSponsors) {
    const amt = poaMicrosSafe(s?.amount);
    matchingMicros += amt;
    const addr = typeof s?.contributor === "string" ? s.contributor.trim() : "";
    if (addr) sponsorTotals.set(addr, (sponsorTotals.get(addr) ?? 0n) + amt);
    const lbl = typeof s?.label === "string" ? s.label.trim().slice(0, 40) : "";
    if (lbl && !sponsorLabels.includes(lbl)) sponsorLabels.push(lbl);
  }
  const rankedSponsors = [...sponsorTotals.entries()].sort((a, b) =>
    b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0].localeCompare(b[0]),
  );

  const grandMicros = parsed.isOverview ? poaMicrosSafe(pool?.grandTotal ?? matchingMicros.toString()) : matchingMicros;
  const commMicros = poaMicrosSafe(pool?.communityTotal ?? "0");
  const bonusMicros = poaMicrosSafe(pool?.namedBonuses ?? "0");
  const sponsorCount = parsed.isOverview
    ? Math.max(Number(pool?.contributorCount || 0) || 0, rankedSponsors.length)
    : rankedSponsors.length;
  const totalStr = `${formatMicrosShort(grandMicros)} POA`;

  const kindLabel = parsed.kind === "daily" ? "Daily" : "Weekly";
  const kindEmoji = parsed.kind === "daily" ? "☀️" : "📅";
  const resetNote = parsed.kind === "daily" ? "Resets daily at 00:00 UTC" : "Resets Mondays at 00:00 UTC";

  let statusText: string;
  let title: string;
  let headerLink: string;
  let panelTitle: string;
  let panelRows: OgPrizePanelRow[];
  const badges: OgBadge[] = [];

  if (parsed.isOverview) {
    statusText = `${kindLabel.toUpperCase()} PRIZE POOL · ${periodTag} UTC`;
    title = `${kindLabel} Prize Pool (${totalStr}) · PoA domains`;
    headerLink = `poadomains.link · ${parsed.kind} pool`;
    if (commMicros === 0n && bonusMicros > 0n) {
      panelTitle = "ACTIVE BONUS POOLS";
      const groups = new Map<string, { board: PrizePoolBoard; category: PrizePoolCategory; rank: PrizePoolRank; total: bigint; sponsors: Set<string>; label: string }>();
      for (const s of allSponsors) {
        const b = (s?.board || "buyers") as PrizePoolBoard;
        const c = (s?.category || "all") as PrizePoolCategory;
        const r = String(s?.rank || "split") as PrizePoolRank;
        const k = `${b}|${c}|${r}`;
        let g = groups.get(k);
        if (!g) {
          g = { board: b, category: c, rank: r, total: 0n, sponsors: new Set(), label: "" };
          groups.set(k, g);
        }
        g.total += poaMicrosSafe(s?.amount);
        if (s?.contributor) g.sponsors.add(String(s.contributor));
        if (!g.label && typeof s?.label === "string" && s.label.trim()) g.label = s.label.trim().slice(0, 32);
      }
      const sortedGroups = [...groups.values()].sort((a, b) => (b.total > a.total ? 1 : b.total < a.total ? -1 : 0));
      const maxG = sortedGroups[0]?.total ?? 1n;
      const tones: OgPrizePanelRow["tone"][] = ["gold", "cyan", "emerald", "bronze"];
      if (sortedGroups.length === 1) {
        const g = sortedGroups[0]!;
        if (g.rank === "split") {
          const s1 = (g.total * POOL_SPLIT_BPS[0]) / 10_000n;
          const s2 = (g.total * POOL_SPLIT_BPS[1]) / 10_000n;
          const s3 = g.total - s1 - s2;
          panelTitle = `${POOL_BOARD_LABELS[g.board].toUpperCase()} · ${POOL_CAT_LABELS[g.category].toUpperCase()} SPLIT`;
          panelRows = [
            { label: "1ST · 50%", amount: `${formatMicrosShort(s1)} POA`, frac: 1, tone: "gold" },
            { label: "2ND · 30%", amount: `${formatMicrosShort(s2)} POA`, frac: 0.6, tone: "silver" },
            { label: "3RD · 20%", amount: `${formatMicrosShort(s3)} POA`, frac: 0.4, tone: "bronze" },
          ];
        } else {
          panelTitle = `${POOL_BOARD_LABELS[g.board].toUpperCase()} · RANK #${g.rank} BONUS`;
          panelRows = [
            {
              label: `RANK #${g.rank} · 100%`,
              sub: g.label || `${g.sponsors.size} ${g.sponsors.size === 1 ? "sponsor" : "sponsors"}`,
              amount: `${formatMicrosShort(g.total)} POA`,
              frac: 1,
              tone: "gold",
            },
          ];
        }
      } else {
        panelRows = sortedGroups.slice(0, 3).map((g, i) => ({
          label: `${POOL_BOARD_LABELS[g.board]} · ${POOL_CAT_LABELS[g.category]}`,
          sub: `${g.rank === "split" ? "50/30/20 split" : `Rank #${g.rank}`} · ${g.sponsors.size} ${g.sponsors.size === 1 ? "sponsor" : "sponsors"}`,
          amount: `${formatMicrosShort(g.total)} POA`,
          frac: maxG > 0n ? Number((g.total * 1000n) / maxG) / 1000 : 0,
          tone: tones[i] ?? "cyan",
        }));
      }
    } else {
      panelTitle = bonusMicros > 0n ? "MAIN POOL 50 / 30 / 20 SPLIT" : "50 / 30 / 20 PODIUM SPLIT";
      const s1 = (commMicros * POOL_SPLIT_BPS[0]) / 10_000n;
      const s2 = (commMicros * POOL_SPLIT_BPS[1]) / 10_000n;
      const s3 = commMicros - s1 - s2;
      panelRows = [
        { label: "1ST · 50%", amount: `${formatMicrosShort(s1)} POA`, frac: s1 > 0n ? 1 : 0, tone: "gold" },
        { label: "2ND · 30%", amount: `${formatMicrosShort(s2)} POA`, frac: s2 > 0n ? 0.6 : 0, tone: "silver" },
        { label: "3RD · 20%", amount: `${formatMicrosShort(s3)} POA`, frac: s3 > 0n ? 0.4 : 0, tone: "bronze" },
      ];
    }
    badges.push({
      text: `${sponsorCount} ${sponsorCount === 1 ? "SPONSOR" : "SPONSORS"}`,
      tone: sponsorCount > 0 ? "emerald" : "muted",
    });
    if (bonusMicros > 0n && commMicros > 0n) {
      badges.push({ text: `${formatMicrosShort(bonusMicros)} BONUS`, tone: "cyan" });
    } else if (bonusMicros > 0n) {
      badges.push({ text: "BONUS POOL LIVE", tone: "amber" });
    } else {
      badges.push({ text: "50 / 30 / 20 SPLIT", tone: "amber" });
    }
  } else {
    const bLbl = POOL_BOARD_LABELS[parsed.board!];
    const cLbl = POOL_CAT_LABELS[parsed.category!];
    const rLbl = parsed.rank === "split" ? "50/30/20" : `Rank #${parsed.rank}`;
    statusText = `${kindLabel.toUpperCase()} · ${bLbl.toUpperCase()} · ${cLbl.toUpperCase()} · ${rLbl.toUpperCase()}`;
    title = `${kindLabel} ${bLbl} ${cLbl} Prize Pool (${totalStr}) · PoA domains`;
    headerLink = `poadomains.link · ${parsed.kind} bonus`;
    if (parsed.rank === "split") {
      const s1 = (grandMicros * POOL_SPLIT_BPS[0]) / 10_000n;
      const s2 = (grandMicros * POOL_SPLIT_BPS[1]) / 10_000n;
      const s3 = grandMicros - s1 - s2;
      panelTitle = "50 / 30 / 20 PODIUM SPLIT";
      panelRows = [
        { label: "1ST · 50%", amount: `${formatMicrosShort(s1)} POA`, frac: s1 > 0n ? 1 : 0, tone: "gold" },
        { label: "2ND · 30%", amount: `${formatMicrosShort(s2)} POA`, frac: s2 > 0n ? 0.6 : 0, tone: "silver" },
        { label: "3RD · 20%", amount: `${formatMicrosShort(s3)} POA`, frac: s3 > 0n ? 0.4 : 0, tone: "bronze" },
      ];
    } else {
      panelTitle = `100% RANK #${parsed.rank} AWARD`;
      panelRows = [
        {
          label: `RANK #${parsed.rank} · 100%`,
          sub: `${bLbl} · ${cLbl} (${periodTag} UTC)`,
          amount: totalStr,
          frac: grandMicros > 0n ? 1 : 0,
          tone: parsed.rank === "1" ? "gold" : parsed.rank === "2" ? "silver" : "bronze",
        },
      ];
    }
    badges.push({
      text: `${sponsorCount} ${sponsorCount === 1 ? "SPONSOR" : "SPONSORS"}`,
      tone: sponsorCount > 0 ? "emerald" : "muted",
    });
    badges.push({ text: parsed.rank === "split" ? "50 / 30 / 20 SPLIT" : `RANK #${parsed.rank} BONUS`, tone: "amber" });
  }

  if (rankedSponsors.length > 0) {
    const firstAddr = rankedSponsors[0]![0];
    const firstLabel = lookupPrimary(firstAddr)?.toUpperCase() || shortPoolAddr(firstAddr).toUpperCase();
    badges.push({
      text: rankedSponsors.length > 1 ? `LED BY ${firstLabel} +${rankedSponsors.length - 1}` : `BY ${firstLabel}`,
      tone: "cyan",
    });
  } else {
    badges.push({ text: `MIN ${minStr} POA`, tone: "cyan" });
  }

  const sponsorPreviewList = rankedSponsors.slice(0, 2).map(([addr, amt]) => {
    const name = lookupPrimary(addr);
    return `${name ? name.toUpperCase() : shortPoolAddr(addr)} (${formatMicrosShort(amt)} POA)`;
  });
  const subtitle = sponsorPreviewList.length
    ? `Funded by ${sponsorPreviewList.join(", ")}${rankedSponsors.length > 2 ? ` +${rankedSponsors.length - 2} more` : ""}. ${resetNote}.`
    : `No sponsors yet — be the first to fund this pool. ${resetNote}.`;

  const description = sponsorPreviewList.length
    ? `${totalStr} live in the ${kindLabel}${parsed.isOverview ? "" : ` ${POOL_BOARD_LABELS[parsed.board!]} ${POOL_CAT_LABELS[parsed.category!]}`} PoA Domains prize pool (${sponsorCount} ${sponsorCount === 1 ? "sponsor" : "sponsors"}: ${sponsorPreviewList.join(", ")}). ${resetNote}.`
    : `${kindLabel} PoA Domains prize pool on poadomains.link — escrow-verified payouts, min ${minStr} POA. ${resetNote}.`;

  const heroEmoji = parsed.isOverview ? kindEmoji : "🔥";
  const card: OgRenderCard = {
    accent: parsed.kind === "daily" ? "amber" : "cyan",
    statusText,
    headerLink,
    brandBanner: "poa-emoji",
    heroRuns: [
      { kind: "emoji", value: heroEmoji },
      { kind: "text", value: totalStr },
    ],
    badges: badges.slice(0, 4),
    subtitle,
    prizePanel: {
      title: panelTitle,
      rows: panelRows,
      foot: poolFootLabel,
    },
    footerLeft: `${kindLabel.toUpperCase()} POOL · ${periodTag} UTC`,
    footerRight: prizePoolsPayload?.depositsEnabled === false ? "RANKINGS LIVE · DEPOSITS PAUSED" : "ESCROW-VERIFIED PRIZE PAYOUTS",
  };

  const version = computeVersionHash({
    kind: "prize-pool",
    slug: parsed.slug,
    periodId,
    totalStr,
    sponsorCount,
    sponsorPreviewList,
    panelRows,
    poolFootLabel,
    footerRight: card.footerRight,
  });
  const queryPath = `/?tab=leaderboard&pool=${encodeURIComponent(parsed.slug)}`;
  const imagePath = `/og/pool/${parsed.slug}.png?v=${version}`;
  return {
    kind: "site",
    title,
    description,
    canonicalUrl: `${baseOrigin}${queryPath}`,
    imagePath,
    imageUrl: `${baseOrigin}${imagePath}`,
    imageAlt: `${title} — PoA domains`,
    version,
    card,
    emojiGraphemes: [...POA_EMOJI_BANNER_GLYPHS, heroEmoji],
    avatarDomain: null,
    avatarImageUri: null,
  };
}

export function buildSiteOgPreview(
  pageKind: "home" | "terms" = "home",
  statePayload?: any,
  origin?: string,
): OgPreviewSpec {
  const baseOrigin = normalizeOrigin(origin);
  const state = unwrapState(statePayload);
  let activeCount = 0;
  if (typeof statePayload?.activeCount === "number" && Number.isFinite(statePayload.activeCount)) {
    activeCount = Math.max(0, Math.trunc(statePayload.activeCount));
  } else if (state?.names && state?.deeds) {
    for (const entry of Object.values<any>(state.names)) {
      const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
      if (deed && !deed.retired) activeCount++;
    }
  }
  const isTerms = pageKind === "terms";
  const title = isTerms ? "Terms · PoA domains" : "PoA domains — Permanent POA Domains & Emoji Names";
  const description = isTerms
    ? "Terms of service and public registry rules for PoA domains."
    : activeCount > 0
      ? `Register, trade, and auction permanent domains, Unicode emoji names, and subdomains in POA. ${activeCount.toLocaleString("en-US")} active names on poadomains.link.`
      : "Register, trade, and auction permanent domains, Unicode emoji names, and subdomains in POA on poadomains.link.";
  const canonicalUrl = isTerms ? `${baseOrigin}/terms` : `${baseOrigin}/`;

  const badges: OgBadge[] = [
    { text: `STANDARD ${formatPoaShort(POA_NEW_NAME_PRICES.standard)} POA`, tone: "emerald" },
    { text: `EMOJI ${formatPoaShort(POA_NEW_NAME_PRICES.premium)} POA`, tone: "amber" },
  ];
  if (activeCount > 0) {
    badges.push({ text: `${activeCount.toLocaleString("en-US")} ACTIVE NAMES`, tone: "cyan" });
  }

  const card: OgRenderCard = {
    accent: "cyan",
    statusText: isTerms ? "REGISTRY TERMS" : "LIVE POA REGISTRY",
    headerLink: isTerms ? "poadomains.link/terms" : "poadomains.link",
    heroRuns: [{ kind: "text", value: isTerms ? "Terms of Use" : "poadomains.link" }],
    badges,
    subtitle: isTerms
      ? "Public registry rules, escrow settlement, and local Ed25519 signing."
      : "Permanent domains, single-emoji names, auctions & subdomains paid in POA.",
    footerLeft: "PERMANENT POA REGISTRY",
    footerRight: isTerms ? "LOCAL ED25519 SIGNING" : "NO RENEWALS · NATIVE POA ESCROW",
  };
  const version = computeVersionHash({ kind: pageKind, activeCount, title, description });
  const imagePath = `/og/site.png?v=${version}`;
  return {
    kind: "site",
    title,
    description,
    canonicalUrl,
    imagePath,
    imageUrl: `${baseOrigin}${imagePath}`,
    imageAlt: title,
    version,
    card,
    emojiGraphemes: [],
    avatarDomain: null,
  };
}

function extractActiveDeedDoc(deed: any): { description: string | null; image: string | null; cid: string | null } {
  if (!deed || !Array.isArray(deed.metadata) || deed.metadata.length === 0) {
    return { description: null, image: null, cid: null };
  }
  const list = deed.metadata;
  const rawReset = Number(deed.profileResetAt);
  const resetAt = Number.isSafeInteger(rawReset) && rawReset > 0 ? Math.min(rawReset, list.length) : 0;
  for (let i = list.length - 1; i >= resetAt; i--) {
    const entry = list[i];
    if (entry?.document?.schema === PROFILE_SCHEMA_V1) {
      const doc = entry.document;
      return {
        description: typeof doc.description === "string" ? doc.description : null,
        image: typeof doc.image === "string" && doc.image.trim().length > 0 ? doc.image.trim() : null,
        cid: typeof entry.cid === "string" ? entry.cid : null,
      };
    }
  }
  // If profileResetAt > 0 and no new profile was published after transfer, never leak the previous owner's profile.
  if (resetAt > 0) return { description: null, image: null, cid: null };
  const last = list[list.length - 1];
  const doc = last?.document && typeof last.document === "object" ? last.document : null;
  return {
    description: typeof doc?.description === "string" ? doc.description : null,
    image: typeof doc?.image === "string" && doc.image.trim().length > 0 ? doc.image.trim() : null,
    cid: typeof last?.cid === "string" ? last.cid : null,
  };
}

function isValidPoaPrincipal(value: string): boolean {
  if (!value) return false;
  try {
    principal(value);
    return true;
  } catch {
    return false;
  }
}

export function buildDomainOgPreview(
  rawName: string,
  statePayload?: any,
  nameLookup?: { status?: number; body?: any } | null,
  escrow?: OgEscrowSnapshot | null,
  origin?: string,
  options?: OgPreviewBuildOptions,
): OgPreviewSpec {
  const baseOrigin = normalizeOrigin(origin);
  const safeInput = cleanText(rawName, MAX_OG_SEGMENT_CHARS);
  const withheld = nameLookup?.body?.code === "PUBLIC_RECORD_WITHHELD";

  let normalized: ReturnType<typeof normalizeName> | null = null;
  try {
    if (safeInput) normalized = normalizeName(safeInput, "emoji17-full");
  } catch {}

  const displayName = normalized?.canonical ?? (safeInput || "domain");
  const encoded = encodeURIComponent(displayName);
  const canonicalUrl = `${baseOrigin}/d/${encoded}`;
  const isPureAsciiName = /^[a-z0-9.]+$/i.test(displayName);
  const asciiUrlTail = isPureAsciiName ? `poadomains.link/d/${displayName}` : `poadomains.link/d/${encoded}`;

  if (withheld) {
    const title = "Unavailable · PoA domains";
    const description = "No public ownership record for this name on PoA domains.";
    const card: OgRenderCard = {
      accent: "slate",
      statusText: "UNAVAILABLE",
      headerLink: "poadomains.link",
      heroRuns: [{ kind: "text", value: "Unavailable" }],
      badges: [{ text: "RESERVED / WITHHELD", tone: "muted" }],
      subtitle: "No public ownership record is published for this name.",
      footerLeft: "PERMANENT POA REGISTRY",
      footerRight: "PUBLIC RECORD WITHHELD",
    };
    const version = computeVersionHash({ withheld: true, encoded });
    const imagePath = ogEntityImagePath("d", displayName, version);
    return {
      kind: "domain",
      title,
      description,
      canonicalUrl,
      imagePath,
      imageUrl: `${baseOrigin}${imagePath}`,
      imageAlt: title,
      version,
      card,
      emojiGraphemes: [],
      avatarDomain: null,
      avatarImageUri: null,
    };
  }

  const state = unwrapState(statePayload);
  const entry = state?.names?.[displayName] ?? state?.names?.[safeInput];
  const stateDeed = entry?.activeId ? state?.deeds?.[entry.activeId] : null;
  const lookupDeed = nameLookup?.status === 200 && nameLookup?.body?.deed ? nameLookup.body.deed : null;
  const rawDeed = stateDeed && !stateDeed.retired ? stateDeed : lookupDeed && !lookupDeed.retired ? lookupDeed : null;

  const marketList = Array.isArray(escrow?.market) ? escrow!.market : [];
  const activeMarket =
    marketList.find(
      (m) => m && m.name === displayName && (m.status === "OPEN" || m.status === "SETTLING"),
    ) ?? null;

  const subnameList = Array.isArray(escrow?.subnames) ? escrow!.subnames : [];
  const isSubdomain = normalized ? normalized.labels.length === 2 : displayName.includes(".");
  const parentName = normalized && normalized.labels.length === 2 ? normalized.labels[1]!.canonical : isSubdomain ? displayName.split(".")[1] ?? null : null;

  const ownSubOffer =
    !isSubdomain
      ? subnameList.find((s) => s && s.parent === displayName && s.status === "OPEN") ?? null
      : null;
  const parentSubOffer =
    isSubdomain && parentName
      ? subnameList.find((s) => s && s.parent === parentName && s.status === "OPEN") ?? null
      : null;

  // Never synthesize a fake UNREGISTERED/AVAILABLE card when all upstream registry lookups transiently failed.
  if (options?.lookupFailed && !activeMarket && !rawDeed && !stateDeed) {
    const siteFallback = buildSiteOgPreview("home", null, baseOrigin);
    if (normalized) {
      const fbHero = buildHeroFromNormalized(displayName, normalized.labels);
      const fbLabel = fbHero.singleEmojiCaption ? `${displayName} (${fbHero.singleEmojiCaption})` : displayName;
      const fbTitle = `${fbLabel} · PoA domains`;
      const fbDesc = `Explore ${displayName} on PoA domains — permanent domains, emoji names, auctions, and subdomains in POA.`;
      const fbImgPath = ogEntityImagePath("d", displayName);
      return {
        ...siteFallback,
        kind: "domain",
        lookupFailed: true,
        title: fbTitle,
        description: fbDesc,
        canonicalUrl,
        imagePath: fbImgPath,
        imageUrl: `${baseOrigin}${fbImgPath}`,
        imageAlt: fbTitle,
        emojiGraphemes: fbHero.emojis,
        avatarDomain: null,
        avatarImageUri: null,
      };
    }
    return {
      ...siteFallback,
      kind: "domain",
      lookupFailed: true,
      canonicalUrl,
      avatarImageUri: null,
    };
  }

  const heroBuilt = normalized
    ? buildHeroFromNormalized(displayName, normalized.labels)
    : {
        runs: [{ kind: "text" as const, value: asciiSafeLabel(displayName) || "PoA domain" }],
        emojis: [] as string[],
        singleEmojiCaption: null as string | null,
      };
  const typeBadge = normalized ? classifyNameBadge(normalized.labels, normalized.tier) : "POA DOMAIN";
  const emojiTitleLabel =
    heroBuilt.singleEmojiCaption ? `${displayName} (${heroBuilt.singleEmojiCaption})` : displayName;

  let title = `${emojiTitleLabel} · PoA domains`;
  let description = `Explore ${displayName} on PoA domains — permanent domains, emoji names, auctions, and subdomains in POA.`;
  let statusText = "POA DOMAINS";
  let accent: OgRenderCard["accent"] = "cyan";
  const badges: OgBadge[] = [];
  let subtitle = "Permanent PoA domain registry · Native POA escrow";
  let avatarDomain: string | null = null;
  let avatarImageUri: string | null = null;
  let avatarMarker = "";
  let footerLeft = "PERMANENT POA REGISTRY";
  let footerRight = "NO RENEWALS · ON-CHAIN DEED";
  let notFound = false;

  // Extract active domain avatar respecting profileResetAt (so transferred domains never leak old avatars or bios).
  const activeDoc = extractActiveDeedDoc(rawDeed);
  if (activeDoc.image) {
    avatarDomain = displayName;
    avatarImageUri = activeDoc.image;
    avatarMarker = String(activeDoc.cid || activeDoc.image).slice(0, 32);
  }

  if (activeMarket) {
    const isAuction = activeMarket.kind === "auction";
    const isSettling = activeMarket.status === "SETTLING";
    const highAmt = activeMarket.high?.amount ? formatPoaShort(activeMarket.high.amount) : "";
    const baseAmt = activeMarket.price ? formatPoaShort(activeMarket.price) : "";
    const activeAmt = highAmt || baseAmt;
    footerLeft = "NATIVE POA ESCROW";
    footerRight = "AUTOMATIC ESCROW SETTLEMENT";

    if (isSettling) {
      accent = "cyan";
      statusText = "SOLD · SETTLING";
      title = `${emojiTitleLabel} — Sold (${activeAmt} POA) · PoA domains`;
      description = `${displayName} sold for ${activeAmt} POA on PoA domains (automatic escrow settlement in progress).`;
      if (activeAmt) badges.push({ text: `SOLD · ${activeAmt} POA`, tone: "cyan" });
      badges.push({ text: typeBadge, tone: "muted" });
      subtitle = "Paid via POA escrow · Automatic title handover in progress";
    } else if (isAuction) {
      accent = "amber";
      if (highAmt) {
        statusText = "LIVE AUCTION";
        title = `${emojiTitleLabel} — Live Auction (${highAmt} POA) · PoA domains`;
        description = `Live POA auction for ${displayName}. Current high bid: ${highAmt} POA${baseAmt ? ` (reserve ${baseAmt} POA)` : ""}. Bid on PoA domains.`;
        badges.push({ text: `HIGH BID ${highAmt} POA`, tone: "amber" });
        if (baseAmt && baseAmt !== highAmt) badges.push({ text: `RESERVE ${baseAmt} POA`, tone: "muted" });
        badges.push({ text: typeBadge, tone: "muted" });
        const bidder = activeMarket.high?.payer ? primaryNameFor(state, activeMarket.high.payer) || shortenAddress(activeMarket.high.payer) : "";
        subtitle = bidder
          ? `Leading bid by ${asciiSafeLabel(bidder) || shortenAddress(activeMarket.high.payer)} · Automatic escrow settlement`
          : "Live bidding open · Automatic POA escrow settlement";
      } else {
        statusText = "AUCTION · OPEN";
        title = `${emojiTitleLabel} — Auction (${baseAmt} POA) · PoA domains`;
        description = `POA auction for ${displayName} starting at ${baseAmt} POA reserve. Timer starts on first bid at PoA domains.`;
        if (baseAmt) badges.push({ text: `RESERVE ${baseAmt} POA`, tone: "amber" });
        badges.push({ text: typeBadge, tone: "muted" });
        subtitle = "Timer starts on first bid · Automatic POA escrow settlement";
      }
    } else {
      accent = "emerald";
      statusText = "FOR SALE";
      title = `${emojiTitleLabel} — For Sale (${baseAmt} POA) · PoA domains`;
      description = `${displayName} is listed for ${baseAmt} POA on PoA domains. Buy instantly with automatic POA escrow settlement.`;
      if (baseAmt) badges.push({ text: `BUY NOW · ${baseAmt} POA`, tone: "emerald" });
      badges.push({ text: typeBadge, tone: "muted" });
      const seller = activeMarket.seller ? primaryNameFor(state, activeMarket.seller) || shortenAddress(activeMarket.seller) : "";
      subtitle = seller
        ? `Listed by ${asciiSafeLabel(seller) || shortenAddress(activeMarket.seller)} · Instant automatic escrow`
        : "Fixed-price POA listing · Instant automatic escrow";
    }
  } else if (rawDeed) {
    const isCoupon = isSubdomain && parentName === "coupon";
    accent = isCoupon ? "emerald" : normalized?.tier === "premium" && !isSubdomain ? "violet" : "cyan";
    statusText = isCoupon ? "DOMAIN COUPON" : "REGISTERED";
    const ownerAddr = typeof rawDeed.owner === "string" ? rawDeed.owner : "";
    const ownerPrimary = ownerAddr ? primaryNameFor(state, ownerAddr) : null;
    const ownerLabel = ownerPrimary ? `${ownerPrimary} (${shortenAddress(ownerAddr)})` : shortenAddress(ownerAddr);
    const ownerAscii = ownerPrimary && asciiSafeLabel(ownerPrimary)
      ? `${asciiSafeLabel(ownerPrimary)} (${shortenAddress(ownerAddr)})`
      : shortenAddress(ownerAddr);

    const rawBio = activeDoc.description ? cleanText(stripProfileMarkdown(activeDoc.description), 160) : "";
    const bio = /^PoA Domains metadata for\b/i.test(rawBio) ? "" : rawBio;

    badges.push({ text: typeBadge, tone: isCoupon ? "emerald" : "primary" });
    if (isCoupon) {
      badges.push({ text: "1 FREE STANDARD DOMAIN", tone: "cyan" });
    }
    if (ownSubOffer?.price) {
      const subPrice = formatPoaShort(ownSubOffer.price);
      badges.push({ text: `SUBDOMAINS ${subPrice} POA`, tone: "emerald" });
    }
    if (ownerPrimary === displayName) {
      badges.push({ text: "MAIN DOMAIN", tone: "cyan" });
    }

    const subDesc = ownSubOffer?.price ? ` Subdomains open to mint at ${formatPoaShort(ownSubOffer.price)} POA.` : "";
    description = bio
      ? `${bio}${subDesc}`
      : `Permanent PoA domain owned by ${ownerLabel || "registered holder"}.${subDesc}`;
    subtitle =
      (bio && asciiSafeLabel(bio)) ||
      (ownerAscii ? `Owned by ${ownerAscii} · Permanent deed` : "Registered permanent PoA domain");
  } else if (stateDeed?.retired && isSubdomain && parentName === "coupon") {
    const lastMeta = Array.isArray(stateDeed.metadata) && stateDeed.metadata.length ? stateDeed.metadata[stateDeed.metadata.length - 1] : null;
    const desc = typeof lastMeta?.document?.description === "string" ? cleanText(lastMeta.document.description, 120) : "Redeemed";
    accent = "slate";
    statusText = "COUPON · REDEEMED";
    title = `${emojiTitleLabel} — Redeemed · PoA domains`;
    description = `${displayName} has already been redeemed (${desc}) on PoA domains.`;
    badges.push({ text: "REDEEMED COUPON", tone: "muted" });
    subtitle = asciiSafeLabel(desc) || "Redeemed for a permanent Standard PoA domain";
  } else if (normalized) {
    if (!isSubdomain && RESERVED_ROOT_SET.has(displayName)) {
      accent = "slate";
      statusText = "RESERVED";
      title = `${emojiTitleLabel} — Reserved · PoA domains`;
      description = `${displayName} is a reserved root domain on PoA domains and is not open for public registration.`;
      badges.push({ text: "RESERVED NAME", tone: "muted" });
      badges.push({ text: typeBadge, tone: "muted" });
      subtitle = "Reserved root catalog · Not open for public registration";
      footerLeft = "PERMANENT POA REGISTRY";
      footerRight = "RESERVED ROOT CATALOG";
    } else if (!isSubdomain) {
      const regPrice = formatPoaShort(POA_NEW_NAME_PRICES[normalized.tier]);
      accent = "emerald";
      statusText = "AVAILABLE";
      title = `${emojiTitleLabel} — Available (${regPrice} POA) · PoA domains`;
      description = `${displayName} is available to register permanently on PoA domains for ${regPrice} POA.`;
      badges.push({ text: `REGISTER · ${regPrice} POA`, tone: "emerald" });
      badges.push({ text: typeBadge, tone: "muted" });
      subtitle = "Permanent deed · No renewals · Native POA checkout";
      footerLeft = "POA CHECKOUT";
      footerRight = "NO RENEWALS · PERMANENT DEED";
    } else if (parentSubOffer?.price) {
      const subPrice = formatPoaShort(parentSubOffer.price);
      accent = "emerald";
      statusText = "AVAILABLE SUBDOMAIN";
      title = `${emojiTitleLabel} — Available (${subPrice} POA) · PoA domains`;
      description = `${displayName} is available to mint under .${parentName} for ${subPrice} POA on PoA domains.`;
      badges.push({ text: `MINT · ${subPrice} POA`, tone: "emerald" });
      badges.push({ text: typeBadge, tone: "muted" });
      subtitle = `Open subdomain registration under .${asciiSafeLabel(parentName || "") || "parent"} · Permanent deed`;
      footerLeft = "POA CHECKOUT";
      footerRight = "PERMANENT SUBDOMAIN DEED";
    } else {
      // Nonexistent/unmintable subdomain (parent missing or minting closed): return 404 + no OG/X card.
      notFound = true;
      accent = "slate";
      statusText = "NOT FOUND";
      title = "Domain not found · PoA domains";
      description = "This domain is not registered on PoA domains.";
      badges.push({ text: "DOMAIN NOT FOUND", tone: "muted" });
      subtitle =
        statePayload?.parentExists === false
          ? "Parent domain is not registered on PoA domains."
          : "This subdomain is not registered on PoA domains.";
      footerLeft = "PERMANENT POA REGISTRY";
      footerRight = "DOMAIN NOT FOUND";
    }
  } else {
    // Invalid domain syntax (e.g. a.b.c or bad characters): return 404 + no OG/X card.
    notFound = true;
    accent = "slate";
    statusText = "NOT FOUND";
    title = "Domain not found · PoA domains";
    description = "This domain is not registered on PoA domains.";
    badges.push({ text: "DOMAIN NOT FOUND", tone: "muted" });
    subtitle = "Check the domain name and try searching on poadomains.link.";
    footerLeft = "PERMANENT POA REGISTRY";
    footerRight = "DOMAIN NOT FOUND";
  }

  const card: OgRenderCard = {
    accent,
    statusText,
    headerLink: notFound ? "poadomains.link" : asciiUrlTail,
    heroRuns: notFound ? [{ kind: "text", value: "Not found" }] : heroBuilt.runs,
    heroCaption: notFound ? undefined : heroBuilt.singleEmojiCaption ?? undefined,
    badges,
    subtitle,
    footerLeft,
    footerRight,
  };

  const version = computeVersionHash({
    displayName: notFound ? "not-found" : displayName,
    statusText,
    title,
    description,
    badges,
    subtitle,
    avatarMarker,
  });
  const imagePath = ogEntityImagePath("d", displayName, version);
  return {
    kind: "domain",
    ...(notFound ? { notFound: true } : {}),
    title,
    description,
    canonicalUrl,
    imagePath,
    imageUrl: `${baseOrigin}${imagePath}`,
    imageAlt: notFound ? title : `${displayName} — ${statusText} on PoA domains`,
    version,
    card,
    emojiGraphemes: notFound ? [] : heroBuilt.emojis,
    avatarDomain: notFound ? null : avatarDomain,
    avatarImageUri: notFound ? null : avatarImageUri,
  };
}

export function buildOwnerOgPreview(
  rawQuery: string,
  statePayload?: any,
  nameLookup?: { status?: number; body?: any } | null,
  escrow?: OgEscrowSnapshot | null,
  origin?: string,
  options?: OgPreviewBuildOptions,
): OgPreviewSpec {
  const baseOrigin = normalizeOrigin(origin);
  const safeQuery = cleanText(rawQuery, MAX_OG_SEGMENT_CHARS);
  const withheld = nameLookup?.body?.code === "PUBLIC_RECORD_WITHHELD";
  const encodedQuery = encodeURIComponent(safeQuery || "owner");
  const canonicalUrl = `${baseOrigin}/p/${encodedQuery}`;

  if (withheld) {
    const title = "Unavailable · Owner · PoA domains";
    const description = "No public owner profile is available on PoA domains.";
    const card: OgRenderCard = {
      accent: "slate",
      statusText: "UNAVAILABLE",
      headerLink: "poadomains.link",
      heroRuns: [{ kind: "text", value: "Unavailable" }],
      badges: [{ text: "WITHHELD", tone: "muted" }],
      subtitle: "No public registry names or listings are published for this account.",
      footerLeft: "PERMANENT POA REGISTRY",
      footerRight: "PUBLIC RECORD WITHHELD",
    };
    const version = computeVersionHash({ kind: "owner", withheld: true, encodedQuery });
    const imagePath = ogEntityImagePath("p", safeQuery || "owner", version);
    return {
      kind: "owner",
      title,
      description,
      canonicalUrl,
      imagePath,
      imageUrl: `${baseOrigin}${imagePath}`,
      imageAlt: title,
      version,
      card,
      emojiGraphemes: [],
      avatarDomain: null,
      avatarImageUri: null,
    };
  }

  const state = unwrapState(statePayload);
  let owner = typeof statePayload?.owner === "string" && statePayload.owner ? statePayload.owner : safeQuery;
  let resolvedFromDeed = false;
  if (state?.names?.[safeQuery]?.activeId) {
    const deed = state.deeds?.[state.names[safeQuery].activeId];
    if (deed && !deed.retired && typeof deed.owner === "string") {
      owner = deed.owner;
      resolvedFromDeed = true;
    }
  } else if (nameLookup?.status === 200 && nameLookup?.body?.deed?.owner) {
    owner = String(nameLookup.body.deed.owner);
    resolvedFromDeed = true;
  }
  const primary = owner ? primaryNameFor(state, owner) : null;
  let heldCount = 0;
  if (typeof statePayload?.heldCount === "number" && Number.isFinite(statePayload.heldCount)) {
    heldCount = Math.max(0, Math.trunc(statePayload.heldCount));
  } else if (state?.names && state?.deeds && owner) {
    for (const entry of Object.values<any>(state.names)) {
      const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
      if (deed && !deed.retired && deed.owner === owner) heldCount++;
    }
  }
  const marketList = Array.isArray(escrow?.market) ? escrow!.market : [];
  const activeListings = marketList.filter((m) => m && m.seller === owner && m.status === "OPEN").length;
  const subOffers = (Array.isArray(escrow?.subnames) ? escrow!.subnames : []).filter(
    (s) => s && s.seller === owner && s.status === "OPEN",
  ).length;

  if (options?.lookupFailed && !resolvedFromDeed && !primary && heldCount === 0 && activeListings === 0 && subOffers === 0) {
    const siteFallback = buildSiteOgPreview("home", null, baseOrigin);
    return {
      ...siteFallback,
      kind: "owner",
      lookupFailed: true,
      canonicalUrl,
      avatarImageUri: null,
    };
  }

  const validOwnerAddress = isValidPoaPrincipal(owner);
  if (!validOwnerAddress && !resolvedFromDeed && !primary && heldCount === 0 && activeListings === 0 && subOffers === 0) {
    const title = "Owner not found · PoA domains";
    const description = "This owner profile was not found on PoA domains.";
    const card: OgRenderCard = {
      accent: "slate",
      statusText: "NOT FOUND",
      headerLink: "poadomains.link",
      heroRuns: [{ kind: "text", value: "Not found" }],
      badges: [{ text: "OWNER NOT FOUND", tone: "muted" }],
      subtitle: "No public PoA Domains owner profile matches this link.",
      footerLeft: "PERMANENT POA REGISTRY",
      footerRight: "OWNER NOT FOUND",
    };
    const version = computeVersionHash({ kind: "owner", notFound: true });
    const imagePath = `/og/p/${encodedQuery}.png?v=${version}`;
    return {
      kind: "owner",
      notFound: true,
      title,
      description,
      canonicalUrl,
      imagePath,
      imageUrl: `${baseOrigin}${imagePath}`,
      imageAlt: title,
      version,
      card,
      emojiGraphemes: [],
      avatarDomain: null,
      avatarImageUri: null,
    };
  }

  let avatarDomain: string | null = null;
  let avatarImageUri: string | null = null;
  let avatarMarker = "";
  if (primary && state?.names?.[primary]?.activeId) {
    const pDeed = state.deeds?.[state.names[primary].activeId];
    const pDoc = extractActiveDeedDoc(pDeed);
    if (pDoc.image) {
      avatarDomain = primary;
      avatarImageUri = pDoc.image;
      avatarMarker = String(pDoc.cid || pDoc.image).slice(0, 32);
    }
  }

  let heroRuns: OgHeroRun[] = [{ kind: "text", value: shortenAddress(owner || "Owner") }];
  let emojiGraphemes: string[] = [];
  let heroCaption: string | undefined;
  if (primary) {
    try {
      const n = normalizeName(primary, "emoji17-full");
      const built = buildHeroFromNormalized(n.canonical, n.labels);
      heroRuns = built.runs;
      emojiGraphemes = built.emojis;
      heroCaption = built.singleEmojiCaption ?? undefined;
    } catch {
      heroRuns = [{ kind: "text", value: asciiSafeLabel(primary) || shortenAddress(owner) }];
    }
  }

  const label = primary || shortenAddress(owner || "Owner");
  const title = `${label} · Owner · PoA domains`;
  const parts: string[] = [`${heldCount} permanent ${heldCount === 1 ? "domain" : "domains"}`];
  if (activeListings > 0) parts.push(`${activeListings} active ${activeListings === 1 ? "listing" : "listings"}`);
  if (subOffers > 0) parts.push(`${subOffers} subdomain ${subOffers === 1 ? "offer" : "offers"}`);
  const description = `${label} on PoA domains — ${parts.join(", ")}.`;

  const badges: OgBadge[] = [{ text: `${heldCount} ${heldCount === 1 ? "DOMAIN" : "DOMAINS"}`, tone: "cyan" }];
  if (activeListings > 0) badges.push({ text: `${activeListings} LISTED`, tone: "emerald" });
  if (subOffers > 0) badges.push({ text: `${subOffers} SUBDOMAIN ${subOffers === 1 ? "OFFER" : "OFFERS"}`, tone: "amber" });

  const card: OgRenderCard = {
    accent: "cyan",
    statusText: primary ? "MAIN DOMAIN" : "OWNER PROFILE",
    headerLink: `poadomains.link/p/${asciiSafeLabel(primary || shortenAddress(owner)) || "owner"}`,
    heroRuns,
    heroCaption,
    badges,
    subtitle: owner ? `Account ${shortenAddress(owner)} · Permanent PoA domains` : "PoA Domains account profile",
    footerLeft: "PERMANENT POA REGISTRY",
    footerRight: "OWNER PORTFOLIO",
  };
  const version = computeVersionHash({ kind: "owner", owner, primary, heldCount, activeListings, subOffers, avatarMarker });
  const imagePath = ogEntityImagePath("p", owner || safeQuery || "owner", version);
  return {
    kind: "owner",
    title,
    description,
    canonicalUrl,
    imagePath,
    imageUrl: `${baseOrigin}${imagePath}`,
    imageAlt: title,
    version,
    card,
    emojiGraphemes,
    avatarDomain,
    avatarImageUri,
  };
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function renderOgMetaTags(spec: OgPreviewSpec): string {
  const d = escapeHtmlAttr(spec.description);
  if (spec.notFound) {
    // Nonexistent / unmintable routes emit no OG or X Card tags so crawlers never render fake cards.
    return [
      `<meta name="robots" content="noindex, nofollow" />`,
      `<meta name="description" content="${d}" />`,
    ].join("\n    ");
  }
  const t = escapeHtmlAttr(spec.title);
  const u = escapeHtmlAttr(spec.canonicalUrl);
  const img = escapeHtmlAttr(spec.imageUrl);
  const alt = escapeHtmlAttr(spec.imageAlt);
  return [
    `<meta name="description" content="${d}" />`,
    `<link rel="canonical" href="${u}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="PoA domains" />`,
    `<meta property="og:url" content="${u}" />`,
    `<meta property="og:title" content="${t}" />`,
    `<meta property="og:description" content="${d}" />`,
    `<meta property="og:image" content="${img}" />`,
    `<meta property="og:image:secure_url" content="${img}" />`,
    `<meta property="og:image:type" content="image/png" />`,
    `<meta property="og:image:width" content="${OG_WIDTH}" />`,
    `<meta property="og:image:height" content="${OG_HEIGHT}" />`,
    `<meta property="og:image:alt" content="${alt}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${t}" />`,
    `<meta name="twitter:description" content="${d}" />`,
    `<meta name="twitter:image" content="${img}" />`,
    `<meta name="twitter:image:alt" content="${alt}" />`,
  ].join("\n    ");
}

/** Replaces <title> and injects Open Graph + X Card tags right before </head>. Leaves fragments without </head> intact. */
export function injectOgMetaIntoHtml(html: string, spec: OgPreviewSpec): string {
  const closeIdx = html.search(/<\/head>/i);
  if (closeIdx < 0) return html;
  const escapedTitle = escapeHtmlAttr(spec.title);
  let head = html.slice(0, closeIdx);
  const tail = html.slice(closeIdx);
  if (/<title>[\s\S]*?<\/title>/i.test(head)) {
    head = head.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapedTitle}</title>`);
  } else {
    head += `    <title>${escapedTitle}</title>\n`;
  }
  const tags = renderOgMetaTags(spec);
  return `${head}    ${tags}\n  ${tail}`;
}
