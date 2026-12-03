import { createHash, type KeyObject } from "node:crypto";
import { Body, DOMAIN, Packet, signBody } from "./auth.js";
import { need } from "./core.js";
import { Engine } from "./engine.js";
import { cidFor, Metadata } from "./metadata.js";
import { Deed, Receipt, rightsHash } from "./model.js";
import { COUPON_ROOT_NAME } from "./new-name-prices.js";
import { buildProfileWitness } from "./profile.js";
import { BootableSystemClock } from "./seed.js";

/** Strictly > 1,000,000.000000 POA mined in mainnet epochs (1 POA = 1,000,000 micros). */
export const COUPON_MIN_MINED_MICROS = 1_000_000_000_000n;
export const COUPON_MIN_MINED_POA = "1000000.000000";
export const COUPON_MAX_BATCH_SIZE = 250;

export const COUPON_ROOT_REQUEST_ID = "treasury-coupon-root-v1";
export const COUPON_ROOT_DESCRIPTION =
  "Official PoA Domains Coupon root owned by Treasury. Each <word>.coupon subdomain is redeemable by its current holder for 1 free Standard root domain (100 POA value) or tradeable on the marketplace (minimum 50 POA).";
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
