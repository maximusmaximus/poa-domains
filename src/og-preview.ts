/** Deterministic Open Graph / X Card metadata builder and HTML injector for PoA Domains. */
import { createHash } from "node:crypto";
import { API_ORIGIN } from "./api-contract.js";
import { EMOJI17_TEST_ROWS, normalizeName } from "./names.js";
import { POA_NEW_NAME_PRICES } from "./new-name-prices.js";
import { OG_HEIGHT, OG_WIDTH, type OgBadge, type OgHeroRun, type OgRenderCard } from "./og-png.js";
import { stripProfileMarkdown } from "./profile.js";
import { DEFAULT_RESERVED_NAMES } from "./reserved.js";

export const OG_SCHEMA_VERSION = "og-v2";
const MAX_OG_SEGMENT_CHARS = 256;
const RESERVED_ROOT_SET = new Set<string>(DEFAULT_RESERVED_NAMES);

export interface OgEscrowSnapshot {
  market?: readonly any[];
  subnames?: readonly any[];
}

export interface OgPreviewSpec {
  kind: "site" | "domain" | "owner";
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

function cleanText(raw: unknown, maxLen = 200): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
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

export function buildDomainOgPreview(
  rawName: string,
  statePayload?: any,
  nameLookup?: { status?: number; body?: any } | null,
  escrow?: OgEscrowSnapshot | null,
  origin?: string,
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
    const imagePath = `/og/d/${encoded}.png?v=${version}`;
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
  let avatarMarker = "";
  let footerLeft = "PERMANENT POA REGISTRY";
  let footerRight = "NO RENEWALS · ON-CHAIN DEED";

  // Extract domain avatar whenever the deed has a published image (including domains listed for sale or auction)
  const deedLatestMeta =
    rawDeed && Array.isArray(rawDeed.metadata) && rawDeed.metadata.length
      ? rawDeed.metadata[rawDeed.metadata.length - 1]
      : null;
  const deedDoc = deedLatestMeta?.document && typeof deedLatestMeta.document === "object" ? deedLatestMeta.document : null;
  if (typeof deedDoc?.image === "string" && deedDoc.image.trim().length > 0) {
    avatarDomain = displayName;
    avatarMarker = String(deedLatestMeta?.cid || deedDoc.image).slice(0, 32);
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

    const rawBio = typeof deedDoc?.description === "string" ? cleanText(stripProfileMarkdown(deedDoc.description), 160) : "";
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
      accent = "slate";
      statusText = "UNREGISTERED";
      title = `${emojiTitleLabel} · PoA domains`;
      description = `${displayName} is not currently registered on PoA domains.`;
      badges.push({ text: typeBadge, tone: "muted" });
      subtitle = "Subdomain minting is not currently open on this parent domain.";
      footerLeft = "PERMANENT POA REGISTRY";
      footerRight = "SUBDOMAIN MINTING CLOSED";
    }
  } else {
    accent = "slate";
    statusText = "POA DOMAINS";
    badges.push({ text: "PERMANENT REGISTRY", tone: "muted" });
  }

  const card: OgRenderCard = {
    accent,
    statusText,
    headerLink: asciiUrlTail,
    heroRuns: heroBuilt.runs,
    heroCaption: heroBuilt.singleEmojiCaption ?? undefined,
    badges,
    subtitle,
    footerLeft,
    footerRight,
  };

  const version = computeVersionHash({
    displayName,
    statusText,
    title,
    description,
    badges,
    subtitle,
    avatarMarker,
  });
  const imagePath = `/og/d/${encoded}.png?v=${version}`;
  return {
    kind: "domain",
    title,
    description,
    canonicalUrl,
    imagePath,
    imageUrl: `${baseOrigin}${imagePath}`,
    imageAlt: `${displayName} — ${statusText} on PoA domains`,
    version,
    card,
    emojiGraphemes: heroBuilt.emojis,
    avatarDomain,
  };
}

export function buildOwnerOgPreview(
  rawQuery: string,
  statePayload?: any,
  nameLookup?: { status?: number; body?: any } | null,
  escrow?: OgEscrowSnapshot | null,
  origin?: string,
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
    const imagePath = `/og/p/${encodedQuery}.png?v=${version}`;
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
    };
  }

  const state = unwrapState(statePayload);
  let owner = typeof statePayload?.owner === "string" && statePayload.owner ? statePayload.owner : safeQuery;
  if (state?.names?.[safeQuery]?.activeId) {
    const deed = state.deeds?.[state.names[safeQuery].activeId];
    if (deed && !deed.retired && typeof deed.owner === "string") owner = deed.owner;
  } else if (nameLookup?.status === 200 && nameLookup?.body?.deed?.owner) {
    owner = String(nameLookup.body.deed.owner);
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

  let avatarDomain: string | null = null;
  let avatarMarker = "";
  if (primary && state?.names?.[primary]?.activeId) {
    const pDeed = state.deeds?.[state.names[primary].activeId];
    const latestMeta = Array.isArray(pDeed?.metadata) && pDeed.metadata.length ? pDeed.metadata[pDeed.metadata.length - 1] : null;
    if (latestMeta?.document?.image) {
      avatarDomain = primary;
      avatarMarker = String(latestMeta.cid || latestMeta.document.image).slice(0, 32);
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
  const encodedOwner = encodeURIComponent(owner || safeQuery || "owner");
  const imagePath = `/og/p/${encodedOwner}.png?v=${version}`;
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
  const t = escapeHtmlAttr(spec.title);
  const d = escapeHtmlAttr(spec.description);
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
