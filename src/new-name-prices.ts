/** POA new-name checkout prices. Separate from the immutable registry auction reserve policy. */
export const POA_NEW_NAME_PRICE_MICROS = Object.freeze({
  standard: 100_000_000n, // 100.000000 POA
  premium: 1_000_000_000n, // 1000.000000 POA
});
/** Minimum POA price/reserve for user domain resales, auctions, and subname listings. */
export const POA_MIN_LISTING_PRICE_MICROS = 100_000_000n; // 100.000000 POA
export const POA_MIN_LISTING_PRICE = "100.000000";
/** Official Treasury-owned coupon root domain and minimum resale/auction price for *.coupon deeds. */
export const COUPON_ROOT_NAME = "coupon";
export const POA_COUPON_MIN_LISTING_PRICE_MICROS = 50_000_000n; // 50.000000 POA
export const POA_COUPON_MIN_LISTING_PRICE = "50.000000";

export function isCouponSubdomainName(name: string): boolean {
  const s = String(name ?? "").trim().toLowerCase();
  const dot = s.indexOf(".");
  return dot > 0 && s.slice(dot + 1) === COUPON_ROOT_NAME && s.indexOf(".", dot + 1) === -1;
}

export function isTreasuryCouponDeed(
  deed: { name?: string; parentId?: string | null; retired?: boolean } | null | undefined,
  state: { deeds?: Record<string, { name?: string; owner?: string; parentId?: string | null; retired?: boolean }> } | null | undefined,
  treasury: string | null | undefined,
): boolean {
  if (!deed || deed.retired || !deed.parentId || !treasury || !isCouponSubdomainName(deed.name ?? "")) return false;
  const parent = state?.deeds?.[deed.parentId];
  return Boolean(parent && !parent.retired && parent.parentId === null && parent.name === COUPON_ROOT_NAME && parent.owner === treasury);
}

export function poaNewNamePriceMicros(tier: "premium" | "standard"): string {
  return (tier === "premium" ? POA_NEW_NAME_PRICE_MICROS.premium : POA_NEW_NAME_PRICE_MICROS.standard).toString();
}

export function poaNewNamePriceDecimal(tier: "premium" | "standard"): string {
  const n = tier === "premium" ? POA_NEW_NAME_PRICE_MICROS.premium : POA_NEW_NAME_PRICE_MICROS.standard;
  return `${n / 1_000_000n}.${(n % 1_000_000n).toString().padStart(6, "0")}`;
}

export const POA_NEW_NAME_PRICES = Object.freeze({
  standard: poaNewNamePriceDecimal("standard"),
  premium: poaNewNamePriceDecimal("premium"),
  micros: {
    standard: poaNewNamePriceMicros("standard"),
    premium: poaNewNamePriceMicros("premium"),
  },
});

export const POA_NEW_NAME_PRICE_RULE =
  "Starting POA checkout prices: 100.000000 POA for common/standard names, 1000.000000 POA for premium names";

/** Agent-facing POA checkout steps, shared by MCP, llms.txt and the agent card. */
export const POA_CHECKOUT_STEPS =
  "🪙 Everything here is priced and paid in POA. New names: 100 POA (common) or 1000 POA (premium). " +
  "Buy with POA checkout: 1) sign escrow intent {amount}, send exactly that POA from the same poa1 address that signed intent (third-party/treasury funding fails ESCROW_DEPOSIT_BINDING) with memo poadomains:<intent> to the escrow address it returns, then sign detect {intent, txid}; " +
  "2) sign a registry packet issueFromTreasury {name, asset:\"POA\", price:<micros>, expectedDeedId:null, expectedVersion:0, metadata from build_metadata_witness} with maxTotal \"0\", maxNetworkFee \"0\" and a deadline at least 10 minutes ahead (do not submit it to /v1/intents); " +
  "3) sign escrow issue {name, amount, registration:<that packet>} and POST {command,signature} to /v1/escrow/command. " +
  "Sell or auction any domain or subdomain you own (including label.parent) with escrow list {name, price} / open {name, reserve} (minimum 100 POA); buy or bid with buy/bid; settlement is automatic (zero seller handover step: once purchased or closed, escrow pays the seller + fee on-chain to finality and commits the permanent title transfer automatically); take unused POA back with withdraw (paid only to the original payer). " +
  "Subnames, when /v1/escrow/capabilities shows subnameSales on: only the root parent holder sets one fixed POA mint price (minimum 100 POA) for new subdomains with escrow list-sub {parent, price} (stop with cancel-sub {listing}; changing price via cancel-sub then list-sub applies only to future subdomain mints and never affects already-minted permanent subdomains or past sale prices); open listings are at GET /v1/escrow/subnames?parent=<name> (returns parentDeedId and ownerVersion). " +
  "A buyer pays the same way, builds metadata via build_metadata_witness({name, parentId: parentDeedId}) so rightsHash binds parentDeedId, then signs a registry packet issueSubname {name, parentDeedId, parentOwnerVersion, asset:\"POA\", price:<micros>, expectedGeneration, metadata} with maxTotal \"0\" and escrow buy-sub {listing, name, amount, registration}. The holder's share is paid out from escrow. " +
  "Registry auctions, bids and offers are closed and return POA_ONLY. Read /v1/escrow/capabilities first; if it is held or paused, wait.";
