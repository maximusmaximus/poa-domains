import { createHash, type KeyObject } from "node:crypto";
import { Body, DOMAIN, Packet, signBody } from "./auth.js";
import { need } from "./core.js";
import { Engine } from "./engine.js";
import { cidFor, Metadata } from "./metadata.js";
import { Deed, Receipt, rightsHash } from "./model.js";
import { COUPON_ROOT_NAME } from "./new-name-prices.js";
import { buildProfileWitness, extractLatestProfile } from "./profile.js";
import { BootableSystemClock } from "./seed.js";

/** Strictly > 1,000,000.000000 POA mined in mainnet epochs (1 POA = 1,000,000 micros). */
export const COUPON_MIN_MINED_MICROS = 1_000_000_000_000n;
export const COUPON_MIN_MINED_POA = "1000000.000000";
export const COUPON_MAX_BATCH_SIZE = 250;

export const COUPON_ROOT_REQUEST_ID = "treasury-coupon-root-v1";
export const COUPON_ROOT_PROFILE_REQUEST_ID = "treasury-coupon-root-profile-v3";
export const COUPON_ROOT_IMAGE =
  "ipfs://bafkreigg3jdnjph2txuumsosqy3yog3dk4ncx4bhkhhf34drbwtvnmr2ey";

export interface CouponRootProfileStats {
  totalIssued: number;
  activeCoupons: number;
  redeemedCoupons: number;
  uniqueHolders: number;
  closedThroughEpoch?: number | null;
}

function fmtInt(n: number): string {
  return Math.max(0, Math.floor(Number.isFinite(n) ? n : 0)).toLocaleString("en-US");
}

export function computeCouponRootStats(
  engine: Engine,
  closedThroughEpoch?: number | null,
): CouponRootProfileStats {
  const snap = engine.peekState();
  const treasury = engine.config.treasury;
  const rootId = snap.names[COUPON_ROOT_NAME]?.activeId ?? null;
  const rootDeed = rootId ? snap.deeds[rootId] ?? null : null;
  let activeCoupons = 0;
  let redeemedCoupons = 0;
  const holders = new Set<string>();
  if (rootDeed && !rootDeed.retired && rootDeed.owner === treasury && rootDeed.parentId === null) {
    for (const d of Object.values(snap.deeds)) {
      if (d.parentId === rootDeed.id) {
        if (d.retired) {
          redeemedCoupons++;
        } else {
          activeCoupons++;
          if (d.owner) holders.add(d.owner);
        }
      }
    }
  }
  return {
    totalIssued: activeCoupons + redeemedCoupons,
    activeCoupons,
    redeemedCoupons,
    uniqueHolders: holders.size,
    closedThroughEpoch: typeof closedThroughEpoch === "number" && closedThroughEpoch >= 0
      ? Math.floor(closedThroughEpoch)
      : null,
  };
}

/**
 * Builds the rich Markdown + safe MDX profile showcase for `/d/coupon`,
 * staying strictly within profile limits (<= 2,000 chars, <= 40 lines) and MDX caps.
 */
export function buildCouponRootDescription(stats?: CouponRootProfileStats | null): string {
  const hasStats = Boolean(stats && stats.totalIssued > 0);
  const epochSuffix = hasStats && typeof stats!.closedThroughEpoch === "number" && stats!.closedThroughEpoch >= 0
    ? ` · **Synced:** Epoch ${fmtInt(stats!.closedThroughEpoch)}`
    : "";
  const statsLines = hasStats
    ? [
        `- **Issued:** ${fmtInt(stats!.totalIssued)} (**${fmtInt(stats!.activeCoupons)}** active · **${fmtInt(stats!.redeemedCoupons)}** redeemed) · **${fmtInt(stats!.uniqueHolders)}** holders`,
        `- **Value:** ${fmtInt(stats!.totalIssued * 100)} POA (\`100 POA\` each)${epochSuffix}`,
        "- **Eligibility:** > 1M POA mined · **Min Sale:** 50 POA · **Expiry:** Never",
      ]
    : [
        "- **Value:** 100 POA per coupon (1 free Standard root, **0 POA** redeem)",
        "- **Eligibility:** Verified PoA miners (**> 1,000,000 POA** mined)",
        "- **Secondary Market:** **50 POA** minimum listing · **Expiry:** Never",
      ];
  return [
    "# 🎟️ PoA Domains Coupons",
    '<Badge tone="mint">1 Free Root</Badge> <Badge tone="gold">100 POA Value</Badge> <Badge tone="mint">0 POA Redeem</Badge> <Badge tone="gold">50 POA Min Sale</Badge> <Badge tone="muted">No Expiry</Badge>',
    "Permanent `<word>.coupon` deeds minted by /d/treasury for PoA miners (**> 1M POA** mined).",
    '<Callout type="tip" title="📊 Live Program Stats">',
    ...statsLines,
    "</Callout>",
    '<Grid cols="3">',
    '<Card title="🎁 How It Works">',
    "- Permanent `<word>.coupon` deed",
    "- Transferable to any `poa1...` wallet",
    "- Retires on redeem; never expires",
    "</Card>",
    '<Card title="⚡ Redeem (0 POA)">',
    "- Any available **Standard** root",
    "- Sign `redeemCoupon` (**0 POA**)",
    "- Atomic swap in Manage or CLI/MCP",
    "</Card>",
    '<Card title="💰 Sell or Trade">',
    "- List via /d/escrow from **50 POA**",
    "- Run an auction or `transfer` free",
    "- Current holder claims the domain",
    "</Card>",
    "</Grid>",
    "> *Agent tip:* `GET /v1/coupons/eligibility?address=poa1...` returns eligibility and held coupons.",
    "---",
    "## 🤖 Quick Start",
    "1. **Check:** Open Manage or query `/v1/coupons/eligibility`.",
    "2. **Target:** Confirm a Standard root at `/v1/quote?name=<target>`.",
    "3. **Act:** Sign `redeemCoupon` (**0 POA**) or list for **50+ POA**.",
    "```bash",
    "GET /v1/coupons/eligibility?address=poa1...",
    "GET /v1/quote?name=<word>.coupon&action=redeemCoupon",
    "```",
    '<Callout type="warn" title="🛡️ Rules">',
    "- **Standard roots only** — no Premium (`1–4` chars / 1 emoji), reserved, subnames, or auctions.",
    "- **Cancel escrow first** before redeeming; always sign locally.",
    "</Callout>",
    '<Link href="https://poadomains.link/?tab=manage">Manage & Redeem</Link> <Link href="https://poadomains.link/?tab=listings">Listings</Link> <Link href="https://poadomains.link/llms.txt">Agent Docs</Link>',
  ].join("\n");
}

export const COUPON_ROOT_DESCRIPTION = buildCouponRootDescription();
export const COUPON_DEED_DESCRIPTION =
  "PoA Domains coupon: redeem for 1 free Standard root domain.";

export function couponDeedMetadata(fullName: string, parentDeedId: string): Metadata {
  const document = {
    schema: "poa-domains.metadata.v1",
    name: fullName,
    rightsHash: rightsHash({ kind: "permanent" }, parentDeedId),
    description: COUPON_DEED_DESCRIPTION,
  };
  return { cid: cidFor(document), document };
}

export function redeemedCouponMetadata(fullName: string, parentDeedId: string, targetName: string): Metadata {
  const document = {
    schema: "poa-domains.metadata.v1",
    name: fullName,
    rightsHash: rightsHash({ kind: "permanent" }, parentDeedId),
    description: `Redeemed for ${targetName}`,
  };
  return { cid: cidFor(document), document };
}

export function extractCouponRedemptionTarget(deed: Pick<Deed, "retired" | "metadata"> | null | undefined): string | null {
  if (!deed?.retired || !Array.isArray(deed.metadata)) return null;
  for (let i = deed.metadata.length - 1; i >= 0; i--) {
    const desc = (deed.metadata[i]?.document as { description?: unknown } | undefined)?.description;
    if (typeof desc === "string") {
      const m = /^Redeemed for (\S+)$/.exec(desc.trim());
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

export interface ProvisionedCouponRoot {
  packet: Packet;
  receipt: Receipt;
}

/**
 * Idempotently claim the root domain "coupon" under the registry's treasury principal
 * so only Treasury can issue verified <word>.coupon subdomains.
 */
export function provisionCouponRoot(
  engine: Engine,
  clock: BootableSystemClock,
  treasuryKey: KeyObject,
): ProvisionedCouponRoot | null {
  const treasury = engine.config.treasury;
  const snap = engine.peekState();
  if (snap.names[COUPON_ROOT_NAME]?.activeId || snap.names[COUPON_ROOT_NAME]?.auctionId) return null;
  if (snap.requests[`${treasury}:${COUPON_ROOT_REQUEST_ID}`]) return null;
  const rootRightsHash = rightsHash({ kind: "permanent" }, null);
  const prevOverride = clock.overrideTime;
  try {
    const nowSec = Math.max(Math.floor(Date.now() / 1000), snap.time);
    clock.overrideTime = nowSec;
    const profileWitness = buildProfileWitness({
      name: COUPON_ROOT_NAME,
      rightsHash: rootRightsHash,
      poa: treasury,
      description: COUPON_ROOT_DESCRIPTION,
      image: COUPON_ROOT_IMAGE,
    });
    const body: Body = {
      domain: DOMAIN,
      revision: engine.config.revision,
      chainId: engine.config.chainId,
      genesisHash: engine.config.genesisHash,
      registryId: engine.registryId,
      policyHash: engine.policyHash,
      normalizationHash: engine.config.normalizationHash,
      signer: treasury,
      coSigners: [],
      requestId: COUPON_ROOT_REQUEST_ID,
      nonce: engine.nextNonce(treasury),
      notBefore: 0,
      deadline: nowSec + 600,
      maxTotal: "0",
      maxNetworkFee: "0",
      action: "issueTreasuryInventory",
      params: {
        name: COUPON_ROOT_NAME,
        expectedVersion: 0,
        expectedDeedId: null,
        metadata: profileWitness,
      },
    };
    const packet = signBody(body, [treasuryKey]);
    const receipt = engine.submit(packet);
    need(receipt.status === "succeeded", receipt.code);
    return { packet, receipt };
  } finally {
    clock.overrideTime = prevOverride;
  }
}

/**
 * Idempotently publish or refresh the rich MDX showcase profile on the Treasury-owned
 * `coupon` root domain with live program statistics.
 */
export function ensureCouponRootProfile(
  engine: Engine,
  clock: BootableSystemClock,
  treasuryKey: KeyObject,
  opts?: { closedThroughEpoch?: number | null; requestId?: string; force?: boolean },
): ProvisionedCouponRoot | null {
  const treasury = engine.config.treasury;
  const snap = engine.peekState();
  const rootId = snap.names[COUPON_ROOT_NAME]?.activeId ?? null;
  const root = rootId ? snap.deeds[rootId] ?? null : null;
  if (!root || root.retired || root.owner !== treasury || root.parentId !== null) return null;
  const requestId = opts?.force
    ? (opts.requestId ?? `${COUPON_ROOT_PROFILE_REQUEST_ID}-v${root.version + 1}`)
    : (opts?.requestId ?? COUPON_ROOT_PROFILE_REQUEST_ID);
  if (snap.requests[`${treasury}:${requestId}`]) return null;
  const stats = computeCouponRootStats(engine, opts?.closedThroughEpoch);
  const description = buildCouponRootDescription(stats);
  const latest = extractLatestProfile(root);
  if (
    latest &&
    !latest.isDefault &&
    latest.profile.description === description &&
    latest.profile.poa === treasury &&
    latest.profile.image === COUPON_ROOT_IMAGE
  ) {
    return null;
  }
  const prevOverride = clock.overrideTime;
  try {
    const nowSec = Math.max(Math.floor(Date.now() / 1000), snap.time);
    clock.overrideTime = nowSec;
    const profileWitness = buildProfileWitness({
      name: COUPON_ROOT_NAME,
      rightsHash: root.rightsHash,
      poa: treasury,
      description,
      image: COUPON_ROOT_IMAGE,
    });
    const body: Body = {
      domain: DOMAIN,
      revision: engine.config.revision,
      chainId: engine.config.chainId,
      genesisHash: engine.config.genesisHash,
      registryId: engine.registryId,
      policyHash: engine.policyHash,
      normalizationHash: engine.config.normalizationHash,
      signer: treasury,
      coSigners: [],
      requestId,
      nonce: engine.nextNonce(treasury),
      notBefore: 0,
      deadline: nowSec + 600,
      maxTotal: "0",
      maxNetworkFee: "0",
      action: "setMetadata",
      params: {
        name: COUPON_ROOT_NAME,
        expectedDeedId: root.id,
        expectedVersion: root.version,
        metadata: profileWitness,
      },
    };
    const packet = signBody(body, [treasuryKey]);
    const receipt = engine.submit(packet);
    need(receipt.status === "succeeded", receipt.code);
    return { packet, receipt };
  } finally {
    clock.overrideTime = prevOverride;
  }
}

export interface CouponBatchItem {
  label: string;
  recipient: string;
}

export function buildCouponBatchPacket(
  engine: Engine,
  clock: BootableSystemClock,
  treasuryKey: KeyObject,
  batchRequestId: string,
  items: readonly CouponBatchItem[],
): Packet {
  need(items.length >= 1 && items.length <= COUPON_MAX_BATCH_SIZE, "COUPON_BATCH_LIMIT");
  const snap = engine.peekState();
  const treasury = engine.config.treasury;
  const rootId = snap.names[COUPON_ROOT_NAME]?.activeId;
  const root = rootId ? snap.deeds[rootId] : null;
  need(root && !root.retired && root.owner === treasury && root.parentId === null, "NOT_COUPON");
  const nowSec = Math.max(Math.floor(Date.now() / 1000), snap.time);
  clock.overrideTime = nowSec;
  const body: Body = {
    domain: DOMAIN,
    revision: engine.config.revision,
    chainId: engine.config.chainId,
    genesisHash: engine.config.genesisHash,
    registryId: engine.registryId,
    policyHash: engine.policyHash,
    normalizationHash: engine.config.normalizationHash,
    signer: treasury,
    coSigners: [],
    requestId: batchRequestId,
    nonce: engine.nextNonce(treasury),
    notBefore: 0,
    deadline: nowSec + 600,
    maxTotal: "0",
    maxNetworkFee: "0",
    action: "issueCouponBatch",
    params: {
      parentDeedId: root.id,
      parentOwnerVersion: root.ownerVersion,
      items: items.map((x) => ({ label: x.label, recipient: x.recipient })),
    },
  };
  return signBody(body, [treasuryKey]);
}

export function parsePoaMicros(value: unknown): bigint {
  const s = String(value ?? "0").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return 0n;
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [whole = "0", frac = ""] = body.split(".");
  const micros = BigInt(whole) * 1_000_000n + BigInt((frac + "000000").slice(0, 6));
  return neg ? -micros : micros;
}

export function formatPoaMicros(micros: bigint): string {
  const neg = micros < 0n;
  const abs = neg ? -micros : micros;
  return `${neg ? "-" : ""}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, "0")}`;
}

export function isEligibleMinedMicros(micros: bigint): boolean {
  return micros > COUPON_MIN_MINED_MICROS;
}

export function extractSystemAddresses(snapshotParams: Record<string, unknown> | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!snapshotParams || typeof snapshotParams !== "object") return out;
  for (const key of ["system_grader_accounts", "trusted_graders", "g0_countersigners"]) {
    const arr = snapshotParams[key];
    if (Array.isArray(arr)) {
      for (const a of arr) if (typeof a === "string" && a.startsWith("poa1")) out.add(a);
    }
  }
  if (typeof snapshotParams.swap_fee_wallet === "string" && snapshotParams.swap_fee_wallet.startsWith("poa1")) {
    out.add(snapshotParams.swap_fee_wallet);
  }
  return out;
}

/**
 * Cryptographically verifies an epoch payload against its snapshot SHA-256 and extracts
 * positive mining reward micro-POA amounts per non-system address.
 */
export function verifyAndExtractEpochRewards(
  rawBytes: Uint8Array,
  expectedSha256: string,
  systemAddresses: ReadonlySet<string>,
): { epoch: number; rewards: Array<[address: string, micros: bigint]> } {
  const actualSha = createHash("sha256").update(rawBytes).digest("hex");
  need(actualSha === expectedSha256.toLowerCase(), "SHA256_MISMATCH");
  const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as {
    epoch?: unknown;
    rewards?: Record<string, unknown>;
  };
  const epoch = Number(parsed?.epoch);
  need(Number.isSafeInteger(epoch) && epoch >= 0, "SCHEMA");
  const rawRewards = parsed?.rewards && typeof parsed.rewards === "object" ? parsed.rewards : {};
  const rewards: Array<[string, bigint]> = [];
  for (const [addr, amt] of Object.entries(rawRewards)) {
    if (!addr.startsWith("poa1") || systemAddresses.has(addr)) continue;
    const m = parsePoaMicros(amt);
    if (m > 0n) rewards.push([addr, m]);
  }
  return { epoch, rewards };
}
