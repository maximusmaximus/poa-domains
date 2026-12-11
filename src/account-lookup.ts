/**
 * Shared account-lookup shaping and PoA Domains identity display standard helpers.
 * Zero runtime dependencies; reused by the Durable Object view, HTTP Worker gateway,
 * Remote/stdio MCP server, and reference tests.
 */
import { API_ORIGIN } from "./api-contract.js";
import { Fault, need } from "./core.js";
import { extractLatestProfile, type ProfileDocumentV1 } from "./profile.js";
import { DOMAIN_FONT_FILE } from "./ui-policy.js";

export const ACCOUNT_BATCH_MAX = 50;
export const ACCOUNT_BATCH_DEFAULT_MAX_NAMES = 25;
export const ACCOUNT_QUERY_MAX_LEN = 256;
export const ACCOUNT_BATCH_RAW_MAX_LEN = 3500;
export const ACCOUNT_AVATAR_THUMB_WIDTH = 512;
export const ACCOUNT_AVATAR_TONE_COUNT = 6;
export const ACCOUNT_IDENTITY_FONT_URL = `${API_ORIGIN}/${DOMAIN_FONT_FILE}`;
export const ACCOUNT_PRINCIPAL_RE = /^(poa1[1-9A-HJ-NP-Za-km-z]{32,50}|ed25519:[a-f0-9]{64})$/;

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export interface AvatarFallback {
  glyph: string;
  tone: number;
}

export interface AvatarUrls {
  hasAvatar: boolean;
  avatarUrl: string | null;
  avatarOriginalUrl: string | null;
  avatarCidUrl: string | null;
}

export interface QueriedDomainIdentity extends AvatarUrls {
  name: string;
  label: string;
  deedId: string;
  avatarFallback: AvatarFallback;
  domainUrl: string;
  profile: ProfileDocumentV1 | null;
}

export interface AccountLookupRecord extends AvatarUrls {
  query: string;
  found: boolean;
  owner: string | null;
  resolvedFromDomain: string | null;
  primaryName: string | null;
  primaryDeedId: string | null;
  label: string | null;
  labelKind: "primary" | "address" | "none";
  shortAddress: string | null;
  accountAvatarUrl: string | null;
  avatarFallback: AvatarFallback | null;
  profileUrl: string | null;
  domainUrl: string | null;
  queriedDomain: QueriedDomainIdentity | null;
  primaryProfile: ProfileDocumentV1 | null;
  domainCount: number;
  names: string[];
  namesTruncated: boolean;
  sequence: number;
  withheld?: boolean;
  error?: string;
}

export interface AccountLookupBatchResult {
  items: AccountLookupRecord[];
  byQuery: Record<string, AccountLookupRecord>;
  count: number;
  sequence: number;
}

export function isAccountPrincipal(value: string): boolean {
  return ACCOUNT_PRINCIPAL_RE.test(value);
}

/** Matches reference-web's shortenPoaAddress rule: `poa1x...abcd` (or `ed25519:abcdef...1234`). */
export function shortenPrincipal(principal: string): string {
  if (principal.startsWith("poa1") && principal.length > 12) {
    return `${principal.slice(0, 5)}...${principal.slice(-4)}`;
  }
  if (principal.startsWith("ed25519:") && principal.length > 20) {
    return `${principal.slice(0, 14)}...${principal.slice(-4)}`;
  }
  return principal;
}

/**
 * Standard PoA Domains visual label text: ASCII letters uppercased without locale folding or
 * mutating Unicode 17 emoji sequences, and with no synthetic `.poa` TLD suffix.
 */
export function formatDomainDisplayLabel(canonicalName: string): string {
  return canonicalName.replace(/[a-z]/g, (ch) => ch.toUpperCase());
}

/**
 * Deterministic fallback avatar glyph + tone index (0..5), matching reference-web's explorer badge.
 * Uses Intl.Segmenter grapheme clustering when available so multi-codepoint emoji stay intact.
 */
export function avatarFallbackForName(canonicalName: string): AvatarFallback {
  const trimmed = String(canonicalName ?? "").trim();
  let glyph = "?";
  if (trimmed) {
    const Seg = (Intl as { Segmenter?: new (loc: string, opts: { granularity: string }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter;
    const first = typeof Seg === "function"
      ? new Seg("en", { granularity: "grapheme" }).segment(trimmed)[Symbol.iterator]().next().value?.segment
      : [...trimmed][0];
    if (first) glyph = /^[a-z]$/i.test(first) ? first.toUpperCase() : first;
  }
  let hash = 0;
  for (let i = 0; i < canonicalName.length; i++) {
    hash = (hash * 31 + canonicalName.charCodeAt(i)) >>> 0;
  }
  return { glyph, tone: hash % ACCOUNT_AVATAR_TONE_COUNT };
}

/** Build canonical HTTPS avatar URLs served by PoA Domains for a committed profile.image URI. */
export function buildDomainAvatarUrls(
  canonicalName: string,
  image: string | null | undefined,
  origin: string = API_ORIGIN,
): AvatarUrls {
  const base = origin.replace(/\/+$/, "");
  const hasAvatar = typeof image === "string" && image.length > 0;
  if (!hasAvatar) {
    return { hasAvatar: false, avatarUrl: null, avatarOriginalUrl: null, avatarCidUrl: null };
  }
  const encoded = encodeURIComponent(canonicalName);
  const avatarOriginalUrl = `${base}/v1/media/domain/${encoded}`;
  const avatarUrl = `${avatarOriginalUrl}?w=${ACCOUNT_AVATAR_THUMB_WIDTH}`;
  const avatarCidUrl = image.startsWith("ipfs://") && /^bafkrei[a-z2-7]{52}$/.test(image.slice(7))
    ? `${base}/v1/media/${image.slice(7)}?w=${ACCOUNT_AVATAR_THUMB_WIDTH}`
    : null;
  return { hasAvatar: true, avatarUrl, avatarOriginalUrl, avatarCidUrl };
}

export function buildQueriedDomainIdentity(
  deed: any,
  origin: string = API_ORIGIN,
): QueriedDomainIdentity {
  const base = origin.replace(/\/+$/, "");
  const name = String(deed.name);
  const extracted = extractLatestProfile(deed);
  const profile = extracted && !extracted.isDefault ? extracted.profile : null;
  const avatar = buildDomainAvatarUrls(name, profile?.image, base);
  return {
    name,
    label: formatDomainDisplayLabel(name),
    deedId: String(deed.id),
    ...avatar,
    avatarFallback: avatarFallbackForName(name),
    domainUrl: `${base}/d/${encodeURIComponent(name)}`,
    profile,
  };
}

export function buildAccountLookupRecord(input: {
  query: string;
  owner: string | null;
  resolvedFromDomain: string | null;
  primaryDeed: any | null;
  queriedDeed?: any | null;
  names: string[];
  domainCount: number;
  maxNames?: number;
  includeNames?: boolean;
  sequence: number;
  origin?: string;
  error?: string;
  withheld?: boolean;
}): AccountLookupRecord {
  const base = (input.origin ?? API_ORIGIN).replace(/\/+$/, "");
  const owner = input.owner;
  if (!owner) {
    return {
      query: input.query,
      found: false,
      owner: null,
      resolvedFromDomain: null,
      primaryName: null,
      primaryDeedId: null,
      label: null,
      labelKind: "none",
      shortAddress: null,
      hasAvatar: false,
      avatarUrl: null,
      avatarOriginalUrl: null,
      avatarCidUrl: null,
      accountAvatarUrl: null,
      avatarFallback: null,
      profileUrl: null,
      domainUrl: null,
      queriedDomain: null,
      primaryProfile: null,
      domainCount: 0,
      names: [],
      namesTruncated: false,
      sequence: input.sequence,
      ...(input.withheld ? { withheld: true } : {}),
      ...(input.error ? { error: input.error } : {}),
    };
  }
  const primaryDeed = input.primaryDeed;
  const primaryName = primaryDeed ? String(primaryDeed.name) : null;
  const extracted = primaryDeed ? extractLatestProfile(primaryDeed) : null;
  const primaryProfile = extracted && !extracted.isDefault ? extracted.profile : null;
  const avatar = primaryName
    ? buildDomainAvatarUrls(primaryName, primaryProfile?.image, base)
    : { hasAvatar: false, avatarUrl: null, avatarOriginalUrl: null, avatarCidUrl: null };
  const shortAddress = shortenPrincipal(owner);
  const includeNames = input.includeNames !== false;
  let names: string[];
  let namesTruncated: boolean;
  if (!includeNames) {
    names = [];
    namesTruncated = input.domainCount > 0;
  } else if (typeof input.maxNames === "number" && input.names.length > input.maxNames) {
    names = input.names.slice(0, input.maxNames);
    namesTruncated = true;
  } else {
    names = input.names;
    namesTruncated = input.names.length < input.domainCount;
  }
  const encodedPrimary = primaryName ? encodeURIComponent(primaryName) : null;
  const encodedOwner = encodeURIComponent(owner);
  return {
    query: input.query,
    found: true,
    owner,
    resolvedFromDomain: input.resolvedFromDomain,
    primaryName,
    primaryDeedId: primaryDeed ? String(primaryDeed.id) : null,
    label: primaryName ? formatDomainDisplayLabel(primaryName) : shortAddress,
    labelKind: primaryName ? "primary" : "address",
    shortAddress,
    ...avatar,
    accountAvatarUrl: `${base}/v1/media/account/${encodedOwner}?w=${ACCOUNT_AVATAR_THUMB_WIDTH}`,
    avatarFallback: primaryName ? avatarFallbackForName(primaryName) : null,
    profileUrl: `${base}/p/${encodedPrimary ?? encodedOwner}`,
    domainUrl: encodedPrimary ? `${base}/d/${encodedPrimary}` : null,
    queriedDomain: input.queriedDeed ? buildQueriedDomainIdentity(input.queriedDeed, base) : null,
    primaryProfile,
    domainCount: input.domainCount,
    names,
    namesTruncated,
    sequence: input.sequence,
  };
}

/** Build a safe plain-object `byQuery` index (omitting prototype-polluting keys). */
export function indexAccountLookupItems(items: readonly AccountLookupRecord[]): Record<string, AccountLookupRecord> {
  const byQuery: Record<string, AccountLookupRecord> = {};
  for (const item of items) {
    if (!item.query || UNSAFE_OBJECT_KEYS.has(item.query)) continue;
    if (!Object.hasOwn(byQuery, item.query)) byQuery[item.query] = item;
  }
  return byQuery;
}

export function parseIncludeNamesFlag(raw: string | undefined | null): boolean {
  if (raw === undefined || raw === null) return true;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Fault("QUERY_NOT_ALLOWED");
}

export function parseAccountBatchQueryParam(raw: string | undefined | null): string[] {
  need(typeof raw === "string" && raw.length > 0 && raw.length <= ACCOUNT_BATCH_RAW_MAX_LEN, "QUERY_NOT_ALLOWED");
  const parts = raw.split(",").map((part) => part.trim());
  need(parts.length >= 1 && parts.length <= ACCOUNT_BATCH_MAX, "QUERY_NOT_ALLOWED");
  for (const part of parts) {
    need(part.length >= 1 && part.length <= ACCOUNT_QUERY_MAX_LEN, "QUERY_NOT_ALLOWED");
  }
  return parts;
}

/** Build AccountLookupRecord array directly from a public `/v1/state` object (fallback for local stdio MCP). */
export function lookupAccountsFromSnapshot(
  state: any,
  rawQueries: readonly string[],
  normalizeDomain: (raw: string) => string,
  options: { includeNames?: boolean; maxNames?: number; origin?: string } = {},
): AccountLookupRecord[] {
  const namesMap: Record<string, any> = state?.names ?? {};
  const deedsMap: Record<string, any> = state?.deeds ?? {};
  const primaryNames: Record<string, string> = state?.primaryNames ?? {};
  const sequence = Number(state?.sequence ?? 0);
  const resolvedInputs = rawQueries.map((raw) => {
    const query = String(raw ?? "").trim();
    if (!query || query.length > ACCOUNT_QUERY_MAX_LEN) {
      return { query, owner: null as string | null, resolvedFromDomain: null as string | null, queriedDeed: null as any, error: "NAME" };
    }
    if (isAccountPrincipal(query)) {
      return { query, owner: query, resolvedFromDomain: null, queriedDeed: null, error: undefined };
    }
    let canonical: string;
    try {
      canonical = normalizeDomain(query);
    } catch {
      return { query, owner: null, resolvedFromDomain: null, queriedDeed: null, error: "NAME" };
    }
    const entry = namesMap[canonical];
    const deed = entry?.activeId ? deedsMap[entry.activeId] ?? null : null;
    if (deed && !deed.retired && typeof deed.owner === "string") {
      return { query, owner: deed.owner, resolvedFromDomain: String(deed.name), queriedDeed: deed, error: undefined };
    }
    return { query, owner: null, resolvedFromDomain: null, queriedDeed: null, error: undefined };
  });
  const targets = new Set<string>();
  for (const r of resolvedInputs) if (r.owner) targets.add(r.owner);
  const ownedBy = new Map<string, string[]>();
  const countBy = new Map<string, number>();
  const includeNames = options.includeNames !== false;
  if (targets.size > 0) {
    for (const entry of Object.values(namesMap)) {
      if (!entry?.activeId) continue;
      const deed = deedsMap[entry.activeId];
      if (!deed || deed.retired || typeof deed.owner !== "string" || !targets.has(deed.owner)) continue;
      countBy.set(deed.owner, (countBy.get(deed.owner) ?? 0) + 1);
      if (includeNames) {
        let list = ownedBy.get(deed.owner);
        if (!list) {
          list = [];
          ownedBy.set(deed.owner, list);
        }
        list.push(String(deed.name));
      }
    }
  }
  const sortedByOwner = new Map<string, string[]>();
  const primaryDeedByOwner = new Map<string, any | null>();
  for (const owner of targets) {
    const rawPrimary = primaryNames[owner];
    const pEntry = typeof rawPrimary === "string" ? namesMap[rawPrimary] : null;
    const pDeed = pEntry?.activeId ? deedsMap[pEntry.activeId] ?? null : null;
    const validPrimary = pDeed && !pDeed.retired && pDeed.owner === owner ? pDeed : null;
    primaryDeedByOwner.set(owner, validPrimary);
    if (includeNames) {
      const list = (ownedBy.get(owner) ?? []).slice().sort((a, b) =>
        validPrimary && a === validPrimary.name ? -1 : validPrimary && b === validPrimary.name ? 1 : a.localeCompare(b),
      );
      sortedByOwner.set(owner, list);
    }
  }
  return resolvedInputs.map((r) =>
    buildAccountLookupRecord({
      query: r.query,
      owner: r.owner,
      resolvedFromDomain: r.resolvedFromDomain,
      primaryDeed: r.owner ? primaryDeedByOwner.get(r.owner) ?? null : null,
      queriedDeed: r.queriedDeed,
      names: r.owner && includeNames ? sortedByOwner.get(r.owner) ?? [] : [],
      domainCount: r.owner ? countBy.get(r.owner) ?? 0 : 0,
      includeNames,
      maxNames: options.maxNames,
      sequence,
      origin: options.origin,
      error: r.error,
    }),
  );
}
