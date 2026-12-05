import {
  Body,
  Packet,
  authenticate,
  intentId,
  principal,
  DOMAIN,
} from "./auth.js";
import {
  ACTIONS,
  Action,
  ESCROW_ISSUE_ACTIONS,
  ESCROW_ONLY_ACTIONS,
  TREASURY_ONLY_ACTIONS,
} from "./actions.js";
import {
  Config,
  validateConfig,
  policyHash,
  registryId,
  minimumNext,
} from "./config.js";
import { COUPON_ROOT_NAME, poaNewNamePriceMicros } from "./new-name-prices.js";
import {
  amount,
  bounded,
  canonical,
  exact,
  Fault,
  hash,
  integer,
  need,
  Obj,
  text,
} from "./core.js";
import { Clock } from "./clock.js";
import { ownershipKey } from "./emoji-ownership.js";
import {
  canonicalName,
  nameKey,
  normalizeLabel,
  NormalizationMode,
  normalizationModeForHash,
} from "./names.js";
import { cidFor, Metadata, metadata, validCid } from "./metadata.js";
import { PROFILE_SCHEMA_V1 } from "./profile.js";

import {
  State,
  Deed,
  Auction,
  Offer,
  Receipt,
  RegistryHistoryEntry,
  Rights,
  rights,
  rightsHash,
  canManage,
  leaseEnd,
  records,
} from "./model.js";

export const AUCTION_WINDOWS = Object.freeze({
  premium: Object.freeze({ window: 86400, quiet: 86400 }),
  standard: Object.freeze({ window: 3600, quiet: 3600 }),
});

export interface Commit {
  packet: Packet;
  time: number;
  sequence: number;
  stateHash: string;
}
export interface Persistence {
  append(commit: Commit): void;
  onCommitted?(commit: Commit): void;
  close(): void;
}
export interface AdmissionPolicy {
  /** Reject new lease rights, renewLease and expireLease submissions. */
  permanentOnly: boolean;
  /** Reject a new name whose emoji ownership class is already owned or in auction. */
  emojiOwnership: boolean;
}
/** Live practice registry policy. */
export const PRACTICE_POLICY: Readonly<AdmissionPolicy> = Object.freeze({ permanentOnly: true, emojiOwnership: true });
/** Legacy semantics, kept so lease-era engine behaviour stays tested for replay. */
export const LEGACY_LEASE_POLICY: Readonly<AdmissionPolicy> = Object.freeze({ permanentOnly: false, emojiOwnership: true });
/** Production registry approved by Max on Nov 11 2026: no internal-unit onboarding grant after sequence 16. */
export const PRODUCTION_REGISTRY_ID = "4c27c2d05c20f03e3ca1dfe90bb2cea4eb24c57b72a6a5d4074dbf15b6bbbed3";
export const ONBOARDING_GRANT_FINAL_SEQUENCE = 16;
/** Forward-only activation timestamp (Unix sec) on PRODUCTION_REGISTRY_ID so pre-existing transfer commits replay byte-identically. */
export const TRANSFER_FIELD_RESET_TIME = 1795553000;
/** Forward-only: commits applied at sequence 0..15 (history #1..#16) replay exactly as before. */
export function onboardingGrantOpen(registry: string, sequenceBefore: number): boolean {
  return registry !== PRODUCTION_REGISTRY_ID || sequenceBefore < ONBOARDING_GRANT_FINAL_SEQUENCE;
}
/**
 * Production registry is POA-only (Max, Nov 13 2026). Every price, bid, purchase, resale and refund
 * goes through POA checkout (/v1/escrow). Registry-unit actions that would create or move internal
 * units are refused for NEW submissions only; replay of recorded history never runs admission, so
 * policyHash, registryId, journal and every old record stay byte-identical. Title-only actions
 * (transfer, records, metadata, revoke) and closing old offers/auctions stay open.
 */
export const POA_ONLY_CLOSED_ACTIONS: readonly string[] = Object.freeze([
  "announceAuction", "bid", "finalize", "withdrawRefund",
  "createChildOffer", "fillChildOffer", "sellFixed", "buyFixed",
]);
export function poaOnlyRegistry(registry: string): boolean {
  return registry === PRODUCTION_REGISTRY_ID;
}

export class Engine {
  readonly config: Config;
  readonly policyHash: string;
  readonly registryId: string;
  readonly normalizationMode: NormalizationMode;
  private readonly reservedSet: Set<string>;
  private state: State;
  private storage?: Persistence;
  private stopped = false;
  private historyLog: RegistryHistoryEntry[] = [];
  constructor(
    config: unknown,
    private clock: Clock,
    readonly admission: Readonly<AdmissionPolicy> = PRACTICE_POLICY,
  ) {
    this.config = validateConfig(config);
    freeze(this.config);
    this.normalizationMode = normalizationModeForHash(
      this.config.normalizationHash,
    );
    this.reservedSet = new Set(this.config.reserved);
    this.policyHash = policyHash(this.config);
    this.registryId = registryId(this.config);
    this.state = {
      revision: this.config.revision,
      configHash: this.policyHash,
      sequence: 0,
      time: 0,
      names: {},
      deeds: {},
      auctions: {},
      offers: {},
      balances: structuredClone(this.config.balances),
      credits: {},
      nonces: {},
      receipts: {},
      requests: {},
      bids: {},
    };
    this.assertInvariants(this.state);
  }
  attach(storage: Persistence): void {
    need(!this.storage && !this.stopped, "STORAGE");
    this.storage = storage;
  }
  close(): void {
    this.storage?.close();
    this.stopped = true;
  }
  /** Current committed sequence (cheap public read). */
  get sequence(): number { return this.state.sequence; }
  /** Current committed registry timestamp in seconds (cheap public read). */
  get time(): number { return this.state.time; }
  /** Zero-clone read-only view of committed state for trusted internal projections/queries. Never mutate. */
  peekState(): Readonly<State> { return this.state; }
  /** Zero-clone read-only view of derived chronological history. Never mutate. */
  peekHistory(): readonly RegistryHistoryEntry[] { return this.historyLog; }
  /** Cheap O(1) read of one active deed by canonical name (avoids full-state clone). */
  peekActiveDeed(name: string): Deed | null {
    const id = this.state.names[name]?.activeId;
    const d = id ? this.state.deeds[id] : undefined;
    return d ? structuredClone(d) : null;
  }
  /** Cheap O(1) read of one deed by ID (avoids full-state clone). */
  peekDeed(id: string): Deed | null {
    const d = this.state.deeds[id];
    return d ? structuredClone(d) : null;
  }
  snapshot(): State {
    return structuredClone(this.state);
  }
  /** Side-effect-free admission/economic check used before reserving a signed escrow transfer. */
  preview(packet: unknown): Receipt {
    this.admit(packet);
    return this.execute(packet, integer(this.clock.now()), false, true);
  }
  private cachedStateHash?: { sequence: number; value: string };
  stateHash(): string {
    if (this.cachedStateHash?.sequence === this.state.sequence) return this.cachedStateHash.value;
    const value = hash("local-state/v1", this.state);
    this.cachedStateHash = { sequence: this.state.sequence, value };
    return value;
  }
  durability(): string {
    return this.storage ? "fsynced-journal" : "volatile-memory";
  }
  observedTime(): number {
    return integer(this.clock.now());
  }
  receipt(id: string): Receipt | null {
    return structuredClone(this.state.receipts[id] ?? null);
  }
  /** Derived chronological history of committed succeeded actions (newest-last; non-consensus). */
  history(): RegistryHistoryEntry[] {
    return structuredClone(this.historyLog);
  }
  /** Derived committed history entries involving a canonical domain name (as subject or parent). */
  historyForName(name: string): RegistryHistoryEntry[] {
    return structuredClone(this.historyLog.filter((h) => h.name === name || h.parent === name));
  }
  private deriveHistoryEntry(
    prev: State,
    next: State,
    b: Body,
    receipt: Receipt,
  ): RegistryHistoryEntry {
    const p = b.params as Obj;
    const res = receipt.result as Record<string, any>;
    const base: RegistryHistoryEntry = {
      sequence: receipt.sequence,
      time: receipt.time,
      intentId: receipt.intentId,
      requestId: receipt.requestId,
      action: b.action,
      name: null,
      deedId: null,
      actor: b.signer,
      recipient: null,
      amount: null,
      asset: null,
    };
    switch (b.action as Action | keyof typeof ESCROW_ONLY_ACTIONS | keyof typeof TREASURY_ONLY_ACTIONS) {
      case "issueFromTreasury": {
        const deed = next.deeds[res.deedId]!;
        return { ...base, name: deed.name, deedId: deed.id, recipient: res.owner, amount: p.price, asset: p.asset, isPoaMicros: true };
      }
      case "issueSubname": {
        const parentDeed = prev.deeds[p.parentDeedId]!;
        return { ...base, name: res.name, parent: parentDeed.name, deedId: res.deedId, recipient: res.owner, amount: p.price, asset: p.asset, isPoaMicros: true };
      }
      case "issueTreasuryInventory":
      case "issueReserved":
        return { ...base, name: res.name, deedId: res.deedId, recipient: res.owner };
      case "issueCouponBatch":
        return { ...base, name: COUPON_ROOT_NAME, deedId: res.parentDeedId, couponCount: res.count };
      case "redeemCoupon":
        return { ...base, name: res.name, deedId: res.deedId, recipient: res.owner, couponName: res.couponName };
      case "escrowSettle":
        return { ...base, name: res.name, deedId: res.deedId, actor: res.seller, recipient: res.owner, amount: p.price, asset: "POA", isPoaMicros: true, auctionId: res.auctionId };
      case "transfer": {
        const deed = next.deeds[res.deedId]!;
        return { ...base, name: deed.name, deedId: deed.id, recipient: res.owner };
      }
      case "setMetadata": {
        const prevDeed = prev.deeds[p.expectedDeedId]!;
        const nextDeed = next.deeds[p.expectedDeedId]!;
        const doc = p.metadata.document as Record<string, unknown>;
        const profileFields: string[] = [];
        if (doc.schema === PROFILE_SCHEMA_V1) {
          const resetAt = prevDeed.profileResetAt ?? 0;
          let prevDoc: Record<string, unknown> | null = null;
          for (let i = prevDeed.metadata.length - 1; i >= resetAt; i--) {
            const d0 = prevDeed.metadata[i]!.document as unknown as Record<string, unknown>;
            if (d0.schema === PROFILE_SCHEMA_V1) { prevDoc = d0; break; }
          }
          const checks: [string, string][] = [["image", "avatar"], ["description", "bio"], ["poa", "POA"], ["btc", "BTC"], ["eth", "ETH"]];
          if (prevDoc) {
            for (const [k, label] of checks) if (doc[k] !== prevDoc[k]) profileFields.push(label);
          }
          if (!profileFields.length) {
            for (const [k, label] of checks) if (doc[k]) profileFields.push(label);
          }
        }
        return { ...base, name: nextDeed.name, deedId: nextDeed.id, metadataVersion: res.metadataVersion, ...(profileFields.length ? { profileFields } : {}) };
      }
      case "setRecords": {
        const nextDeed = next.deeds[p.expectedDeedId]!;
        const recs = p.records as { type: string }[];
        const recordTypes = [...new Set(recs.map((r) => r.type))].sort();
        return { ...base, name: nextDeed.name, deedId: nextDeed.id, recordsVersion: res.recordsVersion, recordsCount: recs.length, ...(recordTypes.length ? { recordTypes } : {}) };
      }
      case "setPrimaryName": {
        const prevPrimary = prev.primaryNames?.[b.signer] ?? null;
        if (p.name === null) {
          const prevDeedId = prevPrimary ? prev.names[prevPrimary]!.activeId : null;
          return { ...base, name: prevPrimary, deedId: prevDeedId, clearedPrimary: true };
        }
        return {
          ...base,
          name: res.primaryName,
          deedId: res.deedId,
          clearedPrimary: false,
          ...(prevPrimary && prevPrimary !== res.primaryName ? { replacedPrimary: prevPrimary } : {}),
        };
      }
      case "announceAuction": {
        const auc = next.auctions[res.auctionId]!;
        return { ...base, name: auc.name, deedId: auc.deedId, amount: p.reserve, asset: p.asset, auctionId: auc.id };
      }
      case "bid": {
        const auc = next.auctions[p.auctionId]!;
        return { ...base, name: auc.name, deedId: auc.deedId, recipient: p.beneficiary !== b.signer ? p.beneficiary : null, amount: p.amount, asset: p.asset, auctionId: auc.id };
      }
      case "finalize": {
        const prevAuc = prev.auctions[p.auctionId]!;
        return { ...base, name: prevAuc.name, deedId: res.deedId, actor: prevAuc.seller, recipient: res.owner, amount: prevAuc.high!.amount, asset: prevAuc.asset, auctionId: prevAuc.id };
      }
      case "closeNoBid":
      case "cancelAuction": {
        const prevAuc = prev.auctions[p.auctionId]!;
        return { ...base, name: prevAuc.name, deedId: prevAuc.deedId, auctionId: prevAuc.id };
      }
      case "withdrawRefund": {
        const auc = next.auctions[p.auctionId]!;
        return { ...base, name: auc.name, amount: res.amount, asset: res.asset, auctionId: auc.id };
      }
      case "createChildOffer": {
        const parentDeed = next.deeds[p.parentDeedId]!;
        return { ...base, name: parentDeed.name, deedId: parentDeed.id, amount: p.price, asset: p.asset, offerId: res.offerId };
      }
      case "fillChildOffer": {
        const prevOffer = prev.offers[p.offerId]!;
        const parentDeed = prev.deeds[prevOffer.parentId]!;
        return { ...base, name: res.name, parent: parentDeed.name, deedId: res.deedId, actor: prevOffer.owner, recipient: b.signer, amount: p.amount, asset: p.asset, offerId: prevOffer.id };
      }
      case "sellFixed": {
        const deed = next.deeds[p.expectedDeedId]!;
        return { ...base, name: deed.name, deedId: deed.id, amount: p.price, asset: p.asset, offerId: res.offerId };
      }
      case "buyFixed": {
        const prevOffer = prev.offers[p.offerId]!;
        const deed = next.deeds[res.deedId]!;
        return { ...base, name: deed.name, deedId: deed.id, actor: prevOffer.owner, recipient: b.signer, amount: p.amount, asset: p.asset, offerId: prevOffer.id };
      }
      case "cancelOffer": {
        const prevOffer = prev.offers[p.offerId]!;
        const parentDeed = prev.deeds[prevOffer.parentId]!;
        return { ...base, name: parentDeed.name, deedId: parentDeed.id, offerId: prevOffer.id };
      }
      case "renewLease": {
        const deed = next.deeds[p.expectedDeedId]!;
        return { ...base, name: deed.name, deedId: deed.id, amount: p.amount, asset: p.asset, expiry: res.expiry };
      }
      case "expireLease":
      case "revokeChild": {
        const deed = next.deeds[p.expectedDeedId]!;
        const parentDeed = deed.parentId ? prev.deeds[deed.parentId]! : null;
        return { ...base, name: deed.name, ...(parentDeed ? { parent: parentDeed.name } : {}), deedId: deed.id };
      }
    }
  }
  nextNonce(id: string): number {
    principal(id);
    return this.state.nonces[id] ?? 0;
  }
  // Replay checks the same signatures/guards/economics, using recorded authoritative time.
  replay(commit: Commit): void {
    need(!this.storage, "STORAGE");
    need(
      commit.sequence === this.state.sequence + 1 &&
        commit.time >= this.state.time,
      "REPLAY_ORDER",
    );
    const r = this.execute(commit.packet, integer(commit.time));
    need(
      r.sequence === commit.sequence && this.stateHash() === commit.stateHash,
      "REPLAY_MISMATCH",
    );
  }
  /** Batch replay verifies every signature, guard, economic transition, and final stateHash without O(N^2) per-row full-state hashing. */
  replayBatch(commits: readonly Commit[]): void {
    need(!this.storage, "STORAGE");
    if (!commits.length) return;
    const baseState = this.state.sequence > 0 ? this.state : undefined;
    for (const commit of commits) {
      need(
        commit.sequence === this.state.sequence + 1 &&
          commit.time >= this.state.time,
        "REPLAY_ORDER",
      );
      const r = this.execute(commit.packet, integer(commit.time), true);
      need(r.sequence === commit.sequence, "REPLAY_MISMATCH");
    }
    this.assertInvariants(this.state, baseState);
    need(
      this.stateHash() === commits[commits.length - 1]!.stateHash,
      "REPLAY_MISMATCH",
    );
  }
  /** Restores a cached snapshot only after cryptographic SHA-256 verification against a journal-committed stateHash. */
  restoreVerifiedSnapshot(
    state: State,
    history: RegistryHistoryEntry[],
    expectedStateHash: string,
  ): void {
    need(!this.storage, "STORAGE");
    need(this.state.sequence === 0, "REPLAY_ORDER");
    need(
      state.revision === this.config.revision &&
        state.configHash === this.policyHash &&
        Array.isArray(history),
      "REPLAY_MISMATCH",
    );
    need(hash("local-state/v1", state) === expectedStateHash, "REPLAY_MISMATCH");
    this.assertInvariants(state);
    this.state = state;
    this.historyLog = history;
    this.cachedStateHash = { sequence: state.sequence, value: expectedStateHash };
    this.ownershipKeys.clear();
    this.ownershipIndex = undefined;
  }
  submit(packet: unknown): Receipt {
    this.admit(packet);
    return this.execute(packet, integer(this.clock.now()));
  }
  // POA new-name checkout: the escrow ledger has already verified, debited and booked the buyer's POA
  // in the SAME storage transaction. Public submit/preview refuse issueFromTreasury (ESCROW_ONLY).
  private escrowIssue = false;
  private asEscrowIssue<T>(packet: unknown, run: () => T): T {
    const action = (packet as { body?: { action?: unknown } } | null)?.body?.action;
    need(typeof action === "string" && ESCROW_ISSUE_ACTIONS.includes(action), "ESCROW_ISSUE_ACTION");
    this.escrowIssue = true;
    try { return run(); } finally { this.escrowIssue = false; }
  }
  submitEscrowIssue(packet: unknown): Receipt { return this.asEscrowIssue(packet, () => this.submit(packet)); }
  previewEscrowIssue(packet: unknown): Receipt {
    return this.asEscrowIssue(packet, () => this.preview(packet));
  }
  // Admission policy for NEW submissions only. Replay of recorded commits never runs it,
  // so history recorded under earlier rules replays byte-for-byte.
  //  - Ownership is permanent: no leases, renewals or lease expiry. Names change hands
  //    only by resale or transfer.
  //  - Emoji ownership classes: a new name may not be registered while another spelling
  //    in the same ownership class is owned or in auction.
  private admit(value: unknown): void {
    const body = (value as { body?: { action?: unknown; params?: any } } | null)?.body;
    if (!body || typeof body !== "object") return;
    const { action, params: p } = body;
    if (typeof action === "string" && ESCROW_ISSUE_ACTIONS.includes(action) && !this.escrowIssue) throw new Fault("ESCROW_ONLY");
    if (action === "issueReserved" && (body as { signer?: unknown }).signer !== this.config.treasury)
      throw new Fault("RESERVED_NAME");
    if (action === "issueTreasuryInventory" && (body as { signer?: unknown }).signer !== this.config.treasury)
      throw new Fault("NOT_OWNER");
    if (action === "issueCouponBatch" && (body as { signer?: unknown }).signer !== this.config.treasury)
      throw new Fault("NOT_OWNER");
    if (typeof action === "string" && poaOnlyRegistry(this.registryId) && POA_ONLY_CLOSED_ACTIONS.includes(action))
      throw new Fault("POA_ONLY");
    if (this.admission.permanentOnly && (action === "renewLease" || action === "expireLease"))
      throw new Fault("PERMANENT_OWNERSHIP_ONLY");
    if (this.admission.permanentOnly && action === "createChildOffer" && p && typeof p === "object" &&
        (p.rights === null || typeof p.rights !== "object" || p.rights.kind !== "permanent"))
      throw new Fault("PERMANENT_OWNERSHIP_ONLY");
    let name: string | null = null;
    if ((action === "announceAuction" || action === "issueFromTreasury" || action === "issueSubname" || action === "issueReserved" || action === "issueTreasuryInventory") && typeof p?.name === "string") name = p.name;
    if (action === "redeemCoupon" && typeof p?.targetName === "string") name = p.targetName;
    if (action === "fillChildOffer" && typeof p?.label === "string" && typeof p?.offerId === "string") {
      const o = this.state.offers[p.offerId];
      if (this.admission.permanentOnly && o?.rights?.kind === "lease")
        throw new Fault("PERMANENT_OWNERSHIP_ONLY");
      const root = o ? this.state.deeds[o.parentId] : undefined;
      if (root) name = p.label + "." + root.name;
    }
    if (name !== null && this.admission.emojiOwnership) {
      const holder = this.ownershipConflict(name);
      if (holder !== null) throw new Fault("OWNERSHIP_CLASS_TAKEN");
    }
  }
  private ownershipKeys = new Map<string, string>();
  private keyOf(name: string): string | null {
    let k = this.ownershipKeys.get(name);
    if (k === undefined) {
      try { k = ownershipKey(name, this.normalizationMode); }
      catch { return null; } // invalid names are rejected by normal execution
      this.ownershipKeys.set(name, k);
    }
    return k;
  }
  private ownershipIndex?: { sequence: number; byKey: Map<string, string[]> };
  /** Another owned or auctioned name in the same ownership class, or null (O(1) via sequence-keyed index). */
  ownershipConflict(name: string): string | null {
    const key = this.keyOf(name);
    if (key === null) return null;
    if (this.ownershipIndex?.sequence !== this.state.sequence) {
      const byKey = new Map<string, string[]>();
      for (const [other, e] of Object.entries(this.state.names)) {
        if (!e.activeId && !e.auctionId) continue;
        const ok = this.keyOf(other);
        if (ok === null) continue;
        const list = byKey.get(ok);
        if (list) list.push(other);
        else byKey.set(ok, [other]);
      }
      this.ownershipIndex = { sequence: this.state.sequence, byKey };
    }
    const matches = this.ownershipIndex.byKey.get(key);
    if (!matches) return null;
    for (const other of matches) {
      if (other !== name) return other;
    }
    return null;
  }
  /** Copy-on-write state clone: shallow-clones large immutable-by-default maps (names/deeds/receipts/requests) and clones touched entries on write via mutName/mutDeed. */
  private cloneState(s: State): State {
    return {
      revision: s.revision,
      configHash: s.configHash,
      sequence: s.sequence,
      time: s.time,
      names: { ...s.names },
      deeds: { ...s.deeds },
      auctions: structuredClone(s.auctions),
      offers: structuredClone(s.offers),
      balances: structuredClone(s.balances),
      credits: structuredClone(s.credits),
      nonces: { ...s.nonces },
      receipts: { ...s.receipts },
      requests: { ...s.requests },
      bids: structuredClone(s.bids),
      ...(s.primaryNames ? { primaryNames: { ...s.primaryNames } } : {}),
    };
  }
  private mutName(s: State, name: string): State["names"][string] {
    const existing = s.names[name];
    if (existing) {
      if (existing !== this.state.names[name]) return existing;
      const copy = { ...existing };
      s.names[name] = copy;
      return copy;
    }
    const created: State["names"][string] = {
      name,
      key: nameKey(this.registryId, name, this.normalizationMode),
      generation: 0,
      activeId: null,
      auctionId: null,
    };
    s.names[name] = created;
    return created;
  }
  private mutDeed(s: State, id: string): Deed {
    const existing = s.deeds[id]!;
    if (!existing || existing !== this.state.deeds[id]) return existing;
    const copy = structuredClone(existing);
    s.deeds[id] = copy;
    return copy;
  }
  private execute(value: unknown, time: number, batch = false, dryRun = false): Receipt {
    if (!dryRun) need(!this.stopped, "ENGINE_STOPPED");
    const packet = structuredClone(authenticate(value));
    const b = packet.body;
    need(
      b.domain === DOMAIN &&
        b.revision === this.config.revision &&
        b.chainId === this.config.chainId &&
        b.genesisHash === this.config.genesisHash &&
        b.registryId === this.registryId &&
        b.policyHash === this.policyHash &&
        b.normalizationHash === this.config.normalizationHash,
      "DOMAIN",
    );
    const id = intentId(b),
      requestKey = b.signer + ":" + b.requestId;
    const previous = this.state.requests[requestKey];
    if (previous) {
      need(previous === id, "IDEMPOTENCY_CONFLICT");
      return structuredClone(this.state.receipts[previous]!);
    }
    need(b.nonce === this.nextNonce(b.signer), "NONCE");
    need(b.nonce < Number.MAX_SAFE_INTEGER, "NONCE_OVERFLOW");
    need(time >= this.state.time, "CLOCK_BACKWARD");
    need(this.state.sequence < Number.MAX_SAFE_INTEGER, "SEQUENCE_OVERFLOW");
    let next = this.cloneState(this.state);
    next.time = time;
    let result: any = null,
      code = "OK",
      status: Receipt["status"] = "succeeded";
    try {
      amount(b.maxTotal);
      need(b.maxNetworkFee === "0", "NETWORK_FEE_POLICY");
      need(time >= b.notBefore && time < b.deadline, "INTENT_EXPIRED");
      need(
        Object.hasOwn(ACTIONS, b.action) ||
          Object.hasOwn(ESCROW_ONLY_ACTIONS, b.action) ||
          Object.hasOwn(TREASURY_ONLY_ACTIONS, b.action),
        "UNSUPPORTED_ACTION",
      );
      exact(
        b.params,
        [
          ...(Object.hasOwn(ACTIONS, b.action)
            ? ACTIONS[b.action as Action]
            : Object.hasOwn(ESCROW_ONLY_ACTIONS, b.action)
              ? ESCROW_ONLY_ACTIONS[b.action as keyof typeof ESCROW_ONLY_ACTIONS]
              : TREASURY_ONLY_ACTIONS[b.action as keyof typeof TREASURY_ONLY_ACTIONS]),
        ],
      );
      result = this.apply(next, b, id, time);
      if (!batch) this.assertInvariants(next, this.state);
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      // Business rejections consume only replay bookkeeping. Economic state rolls back.
      code = e.code;
      result = null;
      status = "rejected";
      next = this.cloneState(this.state);
      next.time = time;
    }
    next.sequence++;
    next.nonces[b.signer] = b.nonce + 1;
    const receipt: Receipt = {
      intentId: id,
      requestId: b.requestId,
      signer: b.signer,
      sequence: next.sequence,
      time,
      status,
      code,
      result,
    };
    next.receipts[id] = receipt;
    next.requests[requestKey] = id;
    if (dryRun) {
      return structuredClone(receipt);
    }
    let committed: Commit | null = null;
    if (this.storage) {
      committed = {
        packet,
        time,
        sequence: next.sequence,
        stateHash: hash("local-state/v1", next),
      };
      try {
        this.storage.append(committed);
      } catch {
        this.stopped = true;
        throw new Fault("DURABILITY_UNKNOWN_RESTART_AND_QUERY");
      }
    }
    const prev = this.state;
    this.state = next;
    this.cachedStateHash = committed ? { sequence: next.sequence, value: committed.stateHash } : undefined;
    this.ownershipIndex = undefined;
    if (status === "succeeded") {
      this.historyLog.push(this.deriveHistoryEntry(prev, next, b, receipt));
    }
    if (committed && this.storage?.onCommitted) {
      try {
        this.storage.onCommitted(committed);
      } catch {}
    }
    return structuredClone(receipt);
  }
  private asset(id: unknown): string {
    const s = text(id, 16);
    need(Object.hasOwn(this.config.assets, s), "UNSUPPORTED_ASSET");
    return s;
  }
  private wallet(s: State, p: string, a: string): bigint {
    return amount(s.balances[p]?.[a] ?? "0");
  }
  private credit(s: State, p: string, a: string, n: bigint): void {
    (s.balances[p] ??= {})[a] = bounded(this.wallet(s, p, a) + n);
  }
  private debit(s: State, b: Body, a: string, n: bigint): void {
    need(n <= amount(b.maxTotal), "AMOUNT_CAP");
    need(this.wallet(s, b.signer, a) >= n, "INSUFFICIENT_FUNDS");
    this.credit(s, b.signer, a, -n);
  }
  private sale(s: State, b: Body, a: string, n: bigint, payee: string): void {
    this.debit(s, b, a, n);
    this.distribute(s, a, n, payee);
  }
  private distribute(s: State, a: string, n: bigint, payee: string): void {
    const fee = (n * BigInt(this.config.feeBps)) / 10000n;
    this.credit(s, payee, a, n - fee);
    this.credit(s, this.config.treasury, a, fee);
  }
  private entry(s: State, name: unknown) {
    const n = canonicalName(name, this.normalizationMode);
    need(!this.reservedSet.has(n.canonical), "RESERVED_NAME");
    return { n, e: s.names[n.canonical] };
  }
  private deed(s: State, p: Obj): Deed {
    const n = canonicalName(p.name, this.normalizationMode);
    const e = s.names[n.canonical];
    if (!e?.activeId) need(!this.reservedSet.has(n.canonical), "RESERVED_NAME");
    need(e?.activeId, "NOT_FOUND");
    const d = this.mutDeed(s, e.activeId);
    need(p.expectedDeedId === d.id, "DEED_GENERATION");
    need(integer(p.expectedVersion) === d.version, "STALE_VERSION");
    return d;
  }
  private owner(d: Deed, b: Body, time: number, unlocked = true): void {
    need(d.owner === b.signer, "NOT_OWNER");
    need(canManage(d, time), "LEASE_INACTIVE");
    if (unlocked) need(!d.lock, "TITLE_LOCKED");
  }
  private co(b: Body, p: string): void {
    need(b.coSigners.includes(p), "CONSENT_REQUIRED");
  }
  private auction(s: State, p: Obj): Auction {
    const a = s.auctions[text(p.auctionId, 64)];
    need(a, "AUCTION_NOT_FOUND");
    need(integer(p.expectedVersion) === a.version, "STALE_VERSION");
    need(a.status === "live", "AUCTION_TERMINAL");
    return a;
  }
  private offer(s: State, p: Obj): Offer {
    const o = s.offers[text(p.offerId, 64)];
    need(o, "OFFER_NOT_FOUND");
    need(integer(p.expectedVersion) === o.version, "STALE_VERSION");
    need(!o.cancelled && o.uses < o.maxUses, "OFFER_CLOSED");
    return o;
  }
  private clearPrimaryIfMatches(s: State, owner: string, name: string): void {
    if (s.primaryNames?.[owner] === name) {
      delete s.primaryNames[owner];
      if (Object.keys(s.primaryNames).length === 0) delete s.primaryNames;
    }
  }
  private transferDeed(s: State, d: Deed, to: string, time: number): void {
    this.clearPrimaryIfMatches(s, d.owner, d.name);
    const dropFields =
      this.registryId !== PRODUCTION_REGISTRY_ID ||
      time >= TRANSFER_FIELD_RESET_TIME;
    if (dropFields) {
      const resetAt = d.profileResetAt ?? 0;
      let latestProfile: Metadata | null = null;
      for (let i = d.metadata.length - 1; i >= resetAt; i--) {
        const entry = d.metadata[i];
        if ((entry?.document as { schema?: unknown } | undefined)?.schema === PROFILE_SCHEMA_V1) {
          latestProfile = structuredClone(entry!);
          break;
        }
      }
      if (d.records.length > 0 || latestProfile !== null) {
        (d.previousFields ??= []).push({
          owner: d.owner,
          ownerVersion: d.ownerVersion,
          transferredAt: time,
          records: structuredClone(d.records),
          profile: latestProfile,
        });
      }
      if (d.records.length > 0) {
        d.records = [];
        d.recordsVersion = integer(d.recordsVersion + 1);
      }
      d.profileResetAt = d.metadata.length;
    }
    d.owner = principal(to);
    d.ownerVersion = integer(d.ownerVersion + 1);
    d.version = integer(d.version + 1);
  }
  private mint(
    s: State,
    name: string,
    to: string,
    r: Rights,
    parentId: string | null,
    m: Metadata,
    time: number,
    expectedGeneration?: number,
  ): Deed {
    const n = canonicalName(name, this.normalizationMode);
    const e = this.mutName(s, name);
    need(!e.activeId, "NAME_TAKEN");
    need(!e.auctionId, "NAME_RESERVED");
    const generation = integer(e.generation + 1);
    if (expectedGeneration !== undefined)
      need(generation === integer(expectedGeneration, 1), "DEED_GENERATION");
    const id = hash("deed-id/v1", [e.key, generation]);
    const rh = rightsHash(r, parentId);
    metadata(m, name, rh);
    const d: Deed = {
      id,
      name,
      generation,
      owner: principal(to),
      ownerVersion: 1,
      version: 1,
      parentId,
      rights: structuredClone(r),
      rightsHash: rh,
      expiry: r.kind === "lease" ? r.expiresAt : null,
      renewals: 0,
      retired: false,
      metadata: [structuredClone(m)],
      records: [],
      recordsVersion: 0,
      lock: null,
      encumbranceVersion: 0,
    };
    e.generation = generation;
    e.activeId = id;
    s.deeds[id] = d;
    return d;
  }
  closeEligible(a: Auction): number {
    return a.high
      ? integer(
          Math.max(integer(a.openAt + a.window), integer(a.high.at + a.quiet)),
        )
      : integer(a.openAt + a.window);
  }
  private apply(s: State, b: Body, id: string, time: number): any {
    if (
      this.config.revision === "poa-mainnet-v1" &&
      onboardingGrantOpen(this.registryId, s.sequence) &&
      !Object.hasOwn(s.balances, b.signer) &&
      b.signer !== this.config.issuer &&
      b.signer !== this.config.treasury &&
      this.wallet(s, this.config.issuer, "POA") >= 10000000n
    ) {
      this.credit(s, this.config.issuer, "POA", -10000000n);
      this.credit(s, b.signer, "POA", 10000000n);
    }
    const p = b.params;
    switch (b.action as Action | keyof typeof ESCROW_ONLY_ACTIONS | keyof typeof TREASURY_ONLY_ACTIONS) {
      case "announceAuction": {
        const { n, e } = this.entry(s, p.name);
        need(n.labels.length === 1, "ROOT_ONLY");
        const asset = this.asset(p.asset);
        const reserve = amount(p.reserve, true);
        const minOpenAt =
          this.config.revision === "poa-mainnet-v1" ? time : time + 86400;
        // Zero explicitly requests the earliest policy-permitted start at execution.
        // An absolute quoted "now" can otherwise expire in transit at a second boundary.
        const requestedOpenAt = integer(p.openAt);
        const openAt = requestedOpenAt === 0 ? minOpenAt : integer(requestedOpenAt, minOpenAt);
        integer(openAt + AUCTION_WINDOWS[n.tier].window);
        need(!e?.auctionId, "NAME_RESERVED");
        let d: Deed | null = null;
        if (e?.activeId) {
          d = this.deed(s, p);
          this.owner(d, b, time);
          need(d.parentId === null && !d.retired, "ROOT_ONLY");
        } else {
          if (this.config.revision === "local-reference-v1") {
            need(b.signer === this.config.issuer, "NOT_ISSUER");
          } else {
            need(b.signer !== this.config.treasury, "SELLER_SELF_BID");
          }
          need(
            p.expectedDeedId === null && p.expectedVersion === 0,
            "STALE_VERSION",
          );
          const a = this.config.assets[asset]!;
          need(
            reserve ===
              amount(
                n.tier === "premium" ? a.premiumReserve : a.standardReserve,
              ),
            "RESERVE_POLICY",
          );
        }
        const rh = d?.rightsHash ?? rightsHash({ kind: "permanent" }, null);
        const m = metadata(p.metadata, n.canonical, rh);
        if (d)
          need(
            canonical(m) === canonical(d.metadata[d.metadata.length - 1]),
            "METADATA_VERSION",
          );
        const auctionId = hash("auction-id/v1", [
          this.registryId,
          n.canonical,
          id,
        ]);
        s.auctions[auctionId] = {
          id: auctionId,
          name: n.canonical,
          deedId: d?.id ?? null,
          seller: d?.owner ?? this.config.treasury,
          asset,
          reserve: reserve.toString(),
          openAt,
          announcedAt: time,
          window: AUCTION_WINDOWS[n.tier].window,
          quiet: AUCTION_WINDOWS[n.tier].quiet,
          version: 1,
          metadata: m,
          encumbranceVersion: d?.encumbranceVersion ?? 0,
          high: null,
          status: "live",
        };
        const row = this.mutName(s, n.canonical);
        row.auctionId = auctionId;
        if (d) d.lock = auctionId;
        return { auctionId };
      }
      case "bid": {
        const a = this.auction(s, p);
        need(this.asset(p.asset) === a.asset, "AUCTION_ASSET");
        const n = amount(p.amount, true);
        const beneficiary = principal(p.beneficiary);
        need(
          time >= a.openAt && time < this.closeEligible(a),
          "AUCTION_CLOSED",
        );
        need(
          b.signer !== a.seller && beneficiary !== a.seller,
          "SELLER_SELF_BID",
        );
        if (a.high) {
          need(a.high.payer !== b.signer, "HIGH_SELF_RAISE");
          need(
            n >= minimumNext(amount(a.high.amount), this.config.increment),
            "MIN_RAISE",
          );
        } else need(n >= amount(a.reserve), "RESERVE");
        this.debit(s, b, a.asset, n);
        if (a.high) {
          const old = a.high;
          const key = hash("refund-key/v1", [a.id, a.asset, old.payer]);
          const c = (s.credits[key] ??= {
            auctionId: a.id,
            asset: a.asset,
            payer: old.payer,
            amount: "0",
            version: 0,
          });
          c.amount = bounded(amount(c.amount) + amount(old.amount));
          c.version++;
          s.bids[old.bidId].status = "outbid";
        }
        const bidId = hash("bid-id/v1", [a.id, id]);
        a.high = {
          payer: b.signer,
          beneficiary,
          amount: n.toString(),
          at: time,
          bidId,
        };
        a.version++;
        s.bids[bidId] = {
          ...a.high,
          auctionId: a.id,
          sequence: s.sequence + 1,
          status: "high",
        };
        return { bidId, closeEligible: this.closeEligible(a) };
      }
      case "withdrawRefund": {
        const a = s.auctions[text(p.auctionId, 64)];
        need(a, "AUCTION_NOT_FOUND");
        need(this.asset(p.asset) === a.asset, "AUCTION_ASSET");
        const key = hash("refund-key/v1", [a.id, a.asset, b.signer]);
        const c = s.credits[key];
        need(c, "NO_REFUND");
        need(integer(p.expectedVersion) === c.version, "STALE_VERSION");
        const n = amount(p.amount, true);
        need(n <= amount(c.amount), "REFUND_EXCEEDED");
        c.amount = bounded(amount(c.amount) - n);
        c.version++;
        this.credit(s, b.signer, a.asset, n);
        return { amount: n.toString(), asset: a.asset };
      }
      case "finalize": {
        const a = this.auction(s, p);
        need(a.high, "NO_BID");
        need(time >= this.closeEligible(a), "QUIET_PERIOD");
        const high = a.high;
        const e = this.mutName(s, a.name);
        need(e.auctionId === a.id, "TITLE_LOCKED");
        let d: Deed;
        if (a.deedId) {
          d = this.mutDeed(s, a.deedId);
          need(
            d.lock === a.id &&
              d.owner === a.seller &&
              d.encumbranceVersion === a.encumbranceVersion,
            "TITLE_LOCKED",
          );
          d.lock = null;
          this.transferDeed(s, d, high.beneficiary, time);
        } else {
          e.auctionId = null;
          d = this.mint(
            s,
            a.name,
            high.beneficiary,
            { kind: "permanent" },
            null,
            a.metadata,
            time,
          );
        }
        e.auctionId = null;
        this.distribute(s, a.asset, amount(high.amount), a.seller);
        s.bids[high.bidId].status = "won";
        a.status = "finalized";
        a.version++;
        a.high = null;
        return { deedId: d.id, owner: d.owner };
      }
      case "closeNoBid":
      case "cancelAuction": {
        const a = this.auction(s, p);
        need(!a.high, "HAS_BIDS");
        if (b.action === "closeNoBid")
          need(time >= this.closeEligible(a), "QUIET_PERIOD");
        else {
          need(time < a.openAt, "CANCEL_WINDOW");
          need(
            b.signer === (a.deedId ? a.seller : this.config.issuer),
            "NOT_SELLER",
          );
        }
        a.status = b.action === "closeNoBid" ? "no-bid" : "cancelled";
        a.version++;
        this.mutName(s, a.name).auctionId = null;
        if (a.deedId) this.mutDeed(s, a.deedId).lock = null;
        return { status: a.status };
      }
      case "createChildOffer": {
        const { n, e } = this.entry(s, p.parent);
        need(n.labels.length === 1 && e?.activeId, "ROOT_ONLY");
        const d = s.deeds[e.activeId]!;
        this.owner(d, b, time);
        need(
          p.parentDeedId === d.id &&
            integer(p.expectedOwnerVersion) === d.ownerVersion,
          "STALE_VERSION",
        );
        const asset = this.asset(p.asset);
        const price = amount(p.price, true).toString();
        const r = rights(p.rights, time);
        const validUntil = integer(p.validUntil, time + 1);
        if (r.kind === "lease") {
          need(validUntil <= r.expiresAt, "OFFER_EXPIRY");
          need(r.settlementAsset === asset, "LEASE_ASSET");
        }
        need(
          p.labels === null ||
            (Array.isArray(p.labels) &&
              p.labels.length > 0 &&
              p.labels.length <= 256),
          "LABELS",
        );
        const labels =
          p.labels === null
            ? null
            : (p.labels as any[]).map((x: unknown) => {
                const label = normalizeLabel(
                  x,
                  this.normalizationMode,
                ).canonical;
                need(label === x, "NON_CANONICAL_NAME");
                return label;
              });
        if (labels) need(new Set(labels).size === labels.length, "LABELS");
        const maxUses = integer(p.maxUses, 1, 1000000);
        const offerId = hash("offer-id/v1", [d.id, id]);
        s.offers[offerId] = {
          id: offerId,
          kind: "child",
          parentId: d.id,
          owner: d.owner,
          ownerVersion: d.ownerVersion,
          deedVersion: d.version,
          encumbranceVersion: d.encumbranceVersion,
          asset,
          price,
          validUntil,
          version: 1,
          rights: r,
          labels,
          maxUses,
          uses: 0,
          cancelled: false,
        };
        return { offerId, rightsHash: rightsHash(r, d.id) };
      }
      case "fillChildOffer": {
        const o = this.offer(s, p);
        need(o.kind === "child", "OFFER_TYPE");
        need(time < o.validUntil, "OFFER_EXPIRED");
        const root = this.mutDeed(s, o.parentId);
        need(
          root.owner === o.owner && root.ownerVersion === o.ownerVersion,
          "STALE_OFFER",
        );
        need(!root.lock, "TITLE_LOCKED");
        const label = normalizeLabel(p.label, this.normalizationMode).canonical;
        need(
          label === p.label && (o.labels === null || o.labels.includes(label)),
          "LABELS",
        );
        const name = label + "." + root.name;
        this.entry(s, name);
        need(
          this.asset(p.asset) === o.asset &&
            amount(p.amount, true) === amount(o.price),
          "OFFER_PRICE",
        );
        const m = metadata(p.metadata, name, rightsHash(o.rights!, root.id));
        const d = this.mint(
          s,
          name,
          b.signer,
          o.rights!,
          root.id,
          m,
          time,
          integer(p.expectedGeneration, 1),
        );
        this.sale(s, b, o.asset, amount(o.price), o.owner);
        root.encumbranceVersion++;
        root.version++;
        o.uses++;
        o.version++;
        return { deedId: d.id, name };
      }
      case "sellFixed": {
        const d = this.deed(s, p);
        this.owner(d, b, time);
        const asset = this.asset(p.asset);
        need(asset === "POA", "RESALE_POA_ONLY");
        const offerId = hash("offer-id/v1", [d.id, id]);
        s.offers[offerId] = {
          id: offerId,
          kind: "resale",
          parentId: d.id,
          owner: d.owner,
          ownerVersion: d.ownerVersion,
          deedVersion: d.version,
          encumbranceVersion: d.encumbranceVersion,
          asset,
          price: amount(p.price, true).toString(),
          validUntil: integer(p.validUntil, time + 1),
          version: 1,
          rights: null,
          labels: null,
          maxUses: 1,
          uses: 0,
          cancelled: false,
        };
        return { offerId };
      }
      case "buyFixed": {
        const o = this.offer(s, p);
        need(o.kind === "resale", "OFFER_TYPE");
        need(time < o.validUntil, "OFFER_EXPIRED");
        const d = this.mutDeed(s, o.parentId);
        need(
          s.names[d.name]?.activeId === d.id &&
            d.owner === o.owner &&
            d.ownerVersion === o.ownerVersion &&
            d.version === o.deedVersion &&
            d.encumbranceVersion === o.encumbranceVersion,
          "STALE_OFFER",
        );
        need(canManage(d, time), "LEASE_INACTIVE");
        need(!d.lock, "TITLE_LOCKED");
        need(
          this.asset(p.asset) === o.asset &&
            amount(p.amount, true) === amount(o.price),
          "OFFER_PRICE",
        );
        need(b.signer !== d.owner, "SELF_SALE");
        this.sale(s, b, o.asset, amount(o.price), o.owner);
        this.transferDeed(s, d, b.signer, time);
        o.uses++;
        o.version++;
        return { deedId: d.id };
      }
      case "cancelOffer": {
        const o = this.offer(s, p);
        need(b.signer === o.owner, "NOT_SELLER");
        o.cancelled = true;
        o.version++;
        return { cancelled: true };
      }
      case "issueFromTreasury": {
        // Primary issuance paid in POA via escrow. Price is the explicit POA checkout schedule
        // (100 POA standard, 1000 POA premium), not the immutable registry auction reserve.
        // No internal-unit debit, so the signed cap must be 0.
        need(this.config.revision === "poa-mainnet-v1", "ESCROW_ISSUE_POLICY");
        const { n, e } = this.entry(s, p.name);
        need(n.labels.length === 1, "ROOT_ONLY");
        need(!e?.activeId, "NAME_TAKEN");
        need(!e?.auctionId, "NAME_RESERVED");
        need(p.expectedDeedId === null && p.expectedVersion === 0, "STALE_VERSION");
        need(b.signer !== this.config.treasury, "SELLER_SELF_BID");
        need(b.maxTotal === "0", "AMOUNT_CAP");
        const asset = this.asset(p.asset);
        need(asset === "POA", "ASSET");
        need(amount(p.price, true) === amount(poaNewNamePriceMicros(n.tier === "premium" ? "premium" : "standard")), "RESERVE_POLICY");
        const m = metadata(p.metadata, n.canonical, rightsHash({ kind: "permanent" }, null));
        const d = this.mint(s, n.canonical, b.signer, { kind: "permanent" }, null, m, time);
        return { deedId: d.id, owner: d.owner };
      }
      case "issueSubname": {
        // POA subname sale through escrow: the parent holder listed it in escrow and the buyer's POA is
        // already debited there in the SAME storage transaction. No internal units, so the cap is 0.
        need(this.config.revision === "poa-mainnet-v1", "ESCROW_ISSUE_POLICY");
        const { n } = this.entry(s, p.name);
        need(n.labels.length === 2 && n.canonical === p.name, "NON_CANONICAL_NAME");
        const parent = this.entry(s, n.canonical.slice(n.canonical.indexOf(".") + 1));
        need(parent.e?.activeId, "NOT_FOUND");
        const root = this.mutDeed(s, parent.e.activeId);
        need(root.id === p.parentDeedId && integer(p.parentOwnerVersion) === root.ownerVersion, "STALE_VERSION");
        need(!root.parentId && !root.retired && root.rights.kind === "permanent", "ROOT_ONLY");
        need(!root.lock, "TITLE_LOCKED");
        need(b.signer !== root.owner, "SELLER_SELF_BID");
        need(b.maxTotal === "0", "AMOUNT_CAP");
        need(this.asset(p.asset) === "POA", "ASSET");
        amount(p.price, true);
        const r: Rights = { kind: "permanent" };
        const m = metadata(p.metadata, n.canonical, rightsHash(r, root.id));
        const d = this.mint(s, n.canonical, b.signer, r, root.id, m, time, integer(p.expectedGeneration, 1));
        root.encumbranceVersion++;
        root.version++;
        return { deedId: d.id, name: d.name, owner: d.owner };
      }
      case "escrowSettle": {
        // Automatic zero-handover POA escrow settlement: seller previously signed list/open in escrow,
        // and escrow verified final seller + fee payouts before committing this transfer in the same storage tx.
        need(this.config.revision === "poa-mainnet-v1", "ESCROW_ISSUE_POLICY");
        need(b.signer === this.config.treasury, "NOT_OWNER");
        need(b.maxTotal === "0", "AMOUNT_CAP");
        const d = this.deed(s, p);
        const seller = principal(p.seller);
        const recipient = principal(p.recipient);
        need(d.owner === seller && !d.retired && !d.lock && d.rights.kind === "permanent", "NOT_OWNER");
        need(integer(p.expectedOwnerVersion) === d.ownerVersion, "STALE_VERSION");
        need(seller !== recipient, "SELF_SALE");
        need(typeof p.auctionId === "string" && /^[0-9a-f]{64}$/.test(p.auctionId), "SCHEMA");
        amount(p.price, true);
        this.transferDeed(s, d, recipient, time);
        return { deedId: d.id, name: d.name, seller, owner: d.owner, auctionId: p.auctionId };
      }
      case "issueReserved": {
        // Treasury-only claim of a reserved protocol root name under the registry's treasury principal.
        need(b.signer === this.config.treasury, "RESERVED_NAME");
        const n = canonicalName(p.name, this.normalizationMode);
        need(n.labels.length === 1 && n.canonical === p.name, "ROOT_ONLY");
        need(this.reservedSet.has(n.canonical), "RESERVED_NAME");
        const e = s.names[n.canonical];
        need(!e?.activeId, "NAME_TAKEN");
        need(!e?.auctionId, "NAME_RESERVED");
        need(p.expectedDeedId === null && p.expectedVersion === 0, "STALE_VERSION");
        need(b.maxTotal === "0", "AMOUNT_CAP");
        const m = metadata(p.metadata, n.canonical, rightsHash({ kind: "permanent" }, null));
        const d = this.mint(s, n.canonical, this.config.treasury, { kind: "permanent" }, null, m, time);
        return { deedId: d.id, name: d.name, owner: d.owner };
      }
      case "issueTreasuryInventory": {
        // Treasury-only acquisition of an unclaimed, non-reserved root name for Treasury auction inventory.
        need(b.signer === this.config.treasury, "NOT_OWNER");
        const n = canonicalName(p.name, this.normalizationMode);
        need(n.labels.length === 1 && n.canonical === p.name, "ROOT_ONLY");
        need(!this.reservedSet.has(n.canonical), "RESERVED_NAME");
        const e = s.names[n.canonical];
        need(!e?.activeId, "NAME_TAKEN");
        need(!e?.auctionId, "NAME_RESERVED");
        need(p.expectedDeedId === null && p.expectedVersion === 0, "STALE_VERSION");
        need(b.maxTotal === "0", "AMOUNT_CAP");
        const m = metadata(p.metadata, n.canonical, rightsHash({ kind: "permanent" }, null));
        const d = this.mint(s, n.canonical, this.config.treasury, { kind: "permanent" }, null, m, time);
        return { deedId: d.id, name: d.name, owner: d.owner };
      }
      case "issueCouponBatch": {
        // Treasury-only batched airdrop of verified <word>.coupon permanent subdomains (1..250 per commit).
        need(b.signer === this.config.treasury, "NOT_OWNER");
        need(b.maxTotal === "0", "AMOUNT_CAP");
        const rootId = s.names[COUPON_ROOT_NAME]?.activeId;
        const root = rootId ? this.mutDeed(s, rootId) : null;
        need(
          root &&
            root.id === p.parentDeedId &&
            integer(p.parentOwnerVersion) === root.ownerVersion &&
            !root.parentId &&
            !root.retired &&
            root.owner === this.config.treasury &&
            root.rights.kind === "permanent",
          "NOT_COUPON",
        );
        need(!root.lock, "TITLE_LOCKED");
        need(Array.isArray(p.items) && p.items.length >= 1 && p.items.length <= 250, "COUPON_BATCH_LIMIT");
        const r: Rights = { kind: "permanent" };
        const rh = rightsHash(r, root.id);
        const minted: string[] = [];
        const seen = new Set<string>();
        for (const rawItem of p.items as unknown[]) {
          const item = exact(rawItem, ["label", "recipient"]);
          const recipient = principal(item.recipient);
          const lbl = text(item.label, 64);
          const fullName = `${lbl}.${COUPON_ROOT_NAME}`;
          const n = canonicalName(fullName, this.normalizationMode);
          need(n.labels.length === 2 && n.canonical === fullName && n.labels[1]!.canonical === COUPON_ROOT_NAME, "NON_CANONICAL_NAME");
          need(!seen.has(fullName), "NAME_TAKEN");
          seen.add(fullName);
          const doc = {
            schema: "poa-domains.metadata.v1",
            name: fullName,
            rightsHash: rh,
            description:
              "PoA Domains coupon: redeem for 1 free Standard root domain.",
          };
          const m: Metadata = { cid: cidFor(doc), document: doc };
          this.mint(s, fullName, recipient, r, root.id, m, time);
          minted.push(fullName);
        }
        root.encumbranceVersion++;
        root.version++;
        return { count: minted.length, parentDeedId: root.id, first: minted[0], last: minted[minted.length - 1] };
      }
      case "redeemCoupon": {
        // Public 0-POA redemption: atomically retires holder's active *.coupon deed and mints 1 Standard root domain.
        need(b.maxTotal === "0", "AMOUNT_CAP");
        const cn = canonicalName(p.couponName, this.normalizationMode);
        const cEntry = s.names[cn.canonical];
        const couponDeed = cEntry?.activeId ? this.mutDeed(s, cEntry.activeId) : null;
        need(couponDeed, "DEED_NOT_FOUND");
        need(
          couponDeed.id === p.expectedCouponDeedId && integer(p.expectedCouponVersion) === couponDeed.version,
          "STALE_VERSION",
        );
        need(couponDeed.owner === b.signer, "NOT_OWNER");
        need(!couponDeed.retired && couponDeed.rights.kind === "permanent" && couponDeed.parentId !== null, "NOT_COUPON");
        need(!couponDeed.lock, "TITLE_LOCKED");
        need(
          !Object.values(s.offers).some((o) => o.parentId === couponDeed.id && !o.cancelled && o.uses < o.maxUses),
          "TITLE_LOCKED",
        );
        const parent = s.deeds[couponDeed.parentId] ? this.mutDeed(s, couponDeed.parentId) : undefined;
        need(
          parent &&
            !parent.retired &&
            parent.parentId === null &&
            parent.name === COUPON_ROOT_NAME &&
            parent.owner === this.config.treasury,
          "NOT_COUPON",
        );
        const tn = canonicalName(p.targetName, this.normalizationMode);
        need(tn.labels.length === 1 && tn.canonical === p.targetName, "ROOT_ONLY");
        need(!this.reservedSet.has(tn.canonical), "RESERVED_NAME");
        need(tn.tier === "standard", "COUPON_STANDARD_ONLY");
        const tEntry = s.names[tn.canonical];
        need(!tEntry?.activeId, "NAME_TAKEN");
        need(!tEntry?.auctionId, "NAME_RESERVED");
        need(p.expectedTargetDeedId === null && integer(p.expectedTargetVersion) === 0, "STALE_VERSION");
        const m = metadata(p.metadata, tn.canonical, rightsHash({ kind: "permanent" }, null));
        this.clearPrimaryIfMatches(s, couponDeed.owner, couponDeed.name);
        const rdDoc = {
          schema: "poa-domains.metadata.v1",
          name: couponDeed.name,
          rightsHash: couponDeed.rightsHash,
          description: `Redeemed for ${tn.canonical}`,
        };
        couponDeed.metadata.push({ cid: cidFor(rdDoc), document: rdDoc });
        couponDeed.retired = true;
        couponDeed.version++;
        parent.encumbranceVersion++;
        parent.version++;
        const minted = this.mint(s, tn.canonical, b.signer, { kind: "permanent" }, null, m, time);
        return {
          deedId: minted.id,
          name: minted.name,
          owner: minted.owner,
          couponName: couponDeed.name,
          couponDeedId: couponDeed.id,
        };
      }
      case "transfer": {
        const d = this.deed(s, p);
        this.owner(d, b, time);
        this.transferDeed(s, d, principal(p.recipient), time);
        return { deedId: d.id, owner: d.owner };
      }
      case "setRecords": {
        const d = this.deed(s, p);
        this.owner(d, b, time);
        const values = records(p.records);
        for (const r of values) if (r.type === "ipfs") validCid(r.cid);
        d.records = values;
        d.recordsVersion++;
        d.version++;
        return { recordsVersion: d.recordsVersion };
      }
      case "setMetadata": {
        const d = this.deed(s, p);
        this.owner(d, b, time);
        const m = metadata(p.metadata, d.name, d.rightsHash);
        d.metadata.push(m);
        d.version++;
        return { metadataVersion: d.metadata.length };
      }
      case "setPrimaryName": {
        if (p.name === null) {
          need(
            p.expectedDeedId === null && integer(p.expectedVersion) === 0,
            "STALE_VERSION",
          );
          if (s.primaryNames && Object.hasOwn(s.primaryNames, b.signer)) {
            delete s.primaryNames[b.signer];
            if (Object.keys(s.primaryNames).length === 0) delete s.primaryNames;
          }
          return { signer: b.signer, primaryName: null, deedId: null };
        }
        const d = this.deed(s, p);
        this.owner(d, b, time);
        (s.primaryNames ??= {})[b.signer] = d.name;
        return { signer: b.signer, primaryName: d.name, deedId: d.id };
      }
      case "renewLease": {
        const d = this.deed(s, p);
        need(
          d.owner === b.signer && !d.retired && d.rights.kind === "lease",
          "NOT_LEASE_HOLDER",
        );
        const r = d.rights;
        const root = this.mutDeed(s, d.parentId!);
        const asset = this.asset(p.asset);
        const n = amount(p.amount, true);
        const term = integer(p.termSeconds, 1, 315360000);
        const renewal = r.renewal;
        need(asset === r.settlementAsset, "LEASE_ASSET");
        if (renewal.kind === "guaranteed") {
          need(
            d.renewals < renewal.maxRenewals &&
              time >= d.expiry! - renewal.windowSeconds &&
              time < renewal.optionUntil,
            "RENEWAL_WINDOW",
          );
          need(
            n === amount(renewal.price) && term === renewal.termSeconds,
            "RENEWAL_TERMS",
          );
        } else {
          need(time < d.expiry! + r.graceSeconds, "RENEWAL_WINDOW");
          need(!root.lock, "TITLE_LOCKED");
          this.co(b, root.owner);
        }
        this.sale(s, b, asset, n, root.owner);
        d.expiry = integer(Math.max(d.expiry!, time) + term);
        d.renewals++;
        d.version++;
        if (renewal.kind === "negotiated") {
          root.encumbranceVersion++;
          root.version++;
        }
        return { expiry: d.expiry };
      }
      case "expireLease": {
        const d = this.deed(s, p);
        need(d.rights.kind === "lease", "PERMANENT_DEED");
        need(time >= leaseEnd(d), "LEASE_OBLIGATION");
        this.mutName(s, d.name).activeId = null;
        this.clearPrimaryIfMatches(s, d.owner, d.name);
        d.retired = true;
        d.version++;
        return { expired: true };
      }
      case "revokeChild": {
        const d = this.deed(s, p);
        need(
          d.parentId && d.owner === b.signer && !d.retired,
          "NOT_CHILD_HOLDER",
        );
        const root = this.mutDeed(s, d.parentId);
        need(
          integer(p.parentOwnerVersion) === root.ownerVersion,
          "STALE_VERSION",
        );
        need(!root.lock, "TITLE_LOCKED");
        this.co(b, root.owner);
        this.clearPrimaryIfMatches(s, d.owner, d.name);
        d.retired = true;
        d.version++;
        root.encumbranceVersion++;
        root.version++;
        return { retired: true, pathReserved: d.rights.kind === "permanent" };
      }
    }
  }
  resolve(value: unknown): any {
    const { canonical: name } = canonicalName(value, this.normalizationMode);
    const e = this.state.names[name];
    const d = e?.activeId ? this.state.deeds[e.activeId] : null;
    const t = this.state.time;
    const active =
      d &&
      !d.retired &&
      (d.rights.kind === "permanent" ||
        t < d.expiry! ||
        (d.rights.resolveDuringGrace && t < d.expiry! + d.rights.graceSeconds));
    return {
      mode: "registry-committed",
      asOf: t,
      sequence: this.state.sequence,
      stateHash: this.stateHash(),
      name,
      deed: active ? structuredClone(d) : null,
      ownership: "permanent",
      ownershipConflict: this.ownershipConflict(name),
      reserved: !name.includes(".") && this.reservedSet.has(name),
    };
  }
  assertInvariants(s: State = this.state, prev?: State): void {
    const totals: Record<string, bigint> = {};
    const add = (asset: string, n: bigint) => {
      need(Object.hasOwn(this.config.assets, asset), "INVARIANT_ASSET");
      totals[asset] = (totals[asset] ?? 0n) + n;
    };
    for (const wallet of Object.values(s.balances))
      for (const [a, n] of Object.entries(wallet)) add(a, amount(n));
    for (const c of Object.values(s.credits)) {
      amount(c.amount);
      need(s.auctions[c.auctionId]?.asset === c.asset, "INVARIANT_CREDIT");
      add(c.asset, amount(c.amount));
    }
    for (const a of Object.values(s.auctions)) {
      if (a.high) {
        need(
          a.status === "live" && s.bids[a.high.bidId]?.status === "high",
          "INVARIANT_ESCROW",
        );
        add(a.asset, amount(a.high.amount));
      }
      if (a.status === "live") {
        const e = s.names[a.name];
        need(e?.auctionId === a.id, "INVARIANT_LOCK");
        if (a.deedId) need(s.deeds[a.deedId]?.lock === a.id, "INVARIANT_LOCK");
      }
    }
    for (const a of Object.keys(this.config.assets)) {
      let initial = 0n;
      for (const w of Object.values(this.config.balances))
        initial += amount(w[a] ?? "0");
      need((totals[a] ?? 0n) === initial, "INVARIANT_CONSERVATION");
    }
    const active = new Set<string>();
    for (const e of Object.values(s.names))
      if (e.activeId) {
        const d = s.deeds[e.activeId];
        need(
          d &&
            d.name === e.name &&
            d.generation === e.generation &&
            !active.has(d.id),
          "INVARIANT_TITLE",
        );
        active.add(d.id);
      }
    for (const d of Object.values(s.deeds)) {
      if (prev && prev.deeds[d.id] === d) {
        if (d.parentId)
          need(s.deeds[d.parentId]?.parentId === null, "INVARIANT_DEPTH");
        continue;
      }
      principal(d.owner);
      need(
        d.rightsHash === rightsHash(d.rights, d.parentId),
        "INVARIANT_RIGHTS",
      );
      need(d.metadata.length > 0, "INVARIANT_METADATA");
      for (const m of d.metadata) metadata(m, d.name, d.rightsHash);
      if (d.parentId)
        need(s.deeds[d.parentId]?.parentId === null, "INVARIANT_DEPTH");
    }
    if (s.primaryNames !== undefined) {
      for (const [owner, name] of Object.entries(s.primaryNames)) {
        principal(owner);
        const e = s.names[name];
        const d = e?.activeId ? s.deeds[e.activeId] : null;
        need(d && !d.retired && d.owner === owner, "INVARIANT_PRIMARY");
      }
    }
  }
}

function freeze(value: any): void {
  if (value && typeof value === "object") {
    for (const x of Object.values(value)) freeze(x);
    Object.freeze(value);
  }
}
