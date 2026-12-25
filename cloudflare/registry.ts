import {
  AUDITED_REGISTRY,
  buildPublicRegistryStatsBase,
  hiddenName,
  type PublicRegistryStatsBase,
  publicActivityState,
  publicAccountAvatarDeed,
  publicAccountLookup,
  publicAccountLookupBatch,
  publicDomainAvatarDeed,
  publicOwnerProfile,
  publicPagePreview,
  publicRegistryRoute,
  publicSitemapNames,
  publicSubdomainsPage,
  streamPublicStateResponse,
  streamPublicUiStateResponse,
} from "./public-registry-view.js";
import { buildActivityFeed, type ActivityQueryOptions } from "../src/activity.js";
import { registryRoute, type RegistryCall, type RegistryReply } from "../src/registry-routes.js";
import {
  type LiveQuoteContext,
  type LiveQuoteEscrowCapabilities,
  type LiveQuoteMarketItem,
  type LiveQuoteSubnameOffer,
  parseLiveQuoteTarget,
} from "../src/registry-reads.js";
import { sanitizeErrorForLog } from "./escrow-http.js";
import { createPrizePoolSigner, PrizePoolService } from "./prize-pools.js";
import type { ExtractSaleEventsInput } from "../src/prize-pools.js";
import { marketPage, marketView, publicCommand, subnameView, waitTimeTelemetry } from "./escrow-public.js";
import { escrowPacketBlocked, registryTitles, STANDARD_POA_AUCTION_MS } from "./escrow-titles.js";
import { backupCommittedProfile } from "./profiles-storage.js";
import { validPoaAddr } from "./treasury.js";
import { DurableObject } from "cloudflare:workers";
import { createPrivateKey, generateKeyPairSync, KeyObject } from "node:crypto";
import { Escrow, Policy, SQLiteEscrowJournal, EscrowArchive, TRANSIENT_ALARM_HOLD_CODES, nextEscrowAlarmDelayMs, restoreEscrow, reviewedCredit, replay as replayEscrow, streamEscrowArchiveJson, type SurplusStore, type SurplusWatermark } from "./escrow.js";
import { CHAIN, WorkerSecretSigner, decimal, verifyCommand, digest } from "./escrow-codec.js";
import { PoaHttpNetwork, MAINNET_ENGINE_SHA256, MAINNET_PARAMS_SHA256, PILOT_PER_TX, PILOT_DAILY, type CoveredTxCache } from "./escrow-network.js";
import { nativePrincipal } from "../src/auth.js";
import { mainnetConfig, Config } from "../src/config.js";
import {
  COUPON_ROOT_NAME,
  isTreasuryCouponDeed,
  POA_COUPON_MIN_LISTING_PRICE,
  POA_MIN_LISTING_PRICE,
  POA_NEW_NAME_PRICE_RULE,
  POA_NEW_NAME_PRICES,
} from "../src/new-name-prices.js";
import { allocateCouponLabels } from "../src/coupon-words.js";
import {
  buildCouponBatchPacket,
  COUPON_MAX_BATCH_SIZE,
  COUPON_MIN_MINED_POA,
  COUPON_ROOT_PROFILE_REQUEST_ID,
  ensureCouponRootProfile,
  extractCouponRedemptionTarget,
  extractSystemAddresses,
  formatPoaMicros,
  isEligibleMinedMicros,
  provisionCouponRoot,
  verifyAndExtractEpochRewards,
} from "../src/coupons.js";
import { Engine } from "../src/engine.js";
import { Fault, exact, need, parseJSON } from "../src/core.js";
import { errorReply, parseEscrowFault } from "../src/errors.js";
import { capabilities } from "../src/interface.js";
import { normalizeName } from "../src/names.js";
import { PUBLIC_PROTOCOL_DOMAIN_NAMES, provisionProtocolDomains, type ProvisionedProtocolDomain } from "../src/protocol-domains.js";
import { buildTreasuryAutoHandover, provisionTreasuryAuctionDomains, treasuryAuctionReservePoa, TREASURY_CRYPTO_AI_AUCTION_NAMES } from "../src/treasury-auctions.js";
import { BootableSystemClock, seedRegistry } from "../src/seed.js";
import { clearSQLiteSnapshot, SQLiteJournal } from "./sqlite-journal.js";
import {
  BACKUP_FORMAT,
  BackupKind,
  JournalRow,
  RETENTION_DAYS,
  StreamingBackupMeta,
  backupCanonicalFooter,
  backupCanonicalHeader,
  backupObjectKey,
  computeStreamingBackupDigest,
  emitBackupCanonicalMiddle,
  formatCanonicalJournalRow,
  journalHeadOf,
  journalRecordChecksum,
  prepareSecretCipher,
  secretAad,
  verifyBackup,
} from "./backup-codec.js";
import type { FeedbackChallengeRow, FeedbackConsumeInput, FeedbackConsumeResult } from "./feedback.js";
import type { TermsAgreementRecord } from "./terms.js";

export interface BackupExport { bodyText: string; sha256: string; size: number; sequence: number; stateHash: string; createdAt: string; }
export interface BackupWriteResult { key: string; size: number; sha256: string; sequence: number; stateHash: string; createdAt: string; kind: BackupKind; created: boolean; }
export type EscrowExport = EscrowArchive;
export interface RestoreResult { escrowSourceHead?: string; sequence: number; stateHash: string; journalHead: string | null; principals: Record<string, string>; }

const BACKUP_JOURNAL_PAGE_SIZE = 128;
const BACKUP_STREAM_FLUSH_BYTES = 65_536;

export const DURABILITY = "durable-object-sqlite";
export const SINGLETON = "poa-mainnet-registry-v1"; // Never include a build/version id here.
const ROLES = ["issuer", "treasury", "alice", "bob", "carol"] as const;
class CloudflareEngine extends Engine {
  override durability(): string { return DURABILITY; }
}
interface Bootstrap {
  format: "poa-do-sqlite-v1";
  config: Config;
  policyHash: string;
  principals: Record<string, string>;
  keys: Record<string, string>;
}
export type { RegistryCall, RegistryReply } from "../src/registry-routes.js";

/** POA new-name checkout (primary issuance via escrow). */
export const NEW_NAME_PRICE_RULE=POA_NEW_NAME_PRICE_RULE;
export function subnameSales(env:{POA_ESCROW_SUBNAMES?:string}):{status:"on"|"off";minPrice:string;rule:string}{
  return {status:String(env.POA_ESCROW_SUBNAMES)==="approved-v1"?"on":"off",minPrice:POA_MIN_LISTING_PRICE,rule:"Parent holders set one fixed POA price (minimum 100 POA) for new subnames; buyers pay through POA checkout; holder proceeds are paid out from escrow"};
}
export function newNameCheckout(env:{POA_ESCROW_NEW_NAMES?:string}):{status:"on"|"off";priceRule:string;prices:typeof POA_NEW_NAME_PRICES}{
  return {status:String(env.POA_ESCROW_NEW_NAMES)==="approved-v1"?"on":"off",priceRule:NEW_NAME_PRICE_RULE,prices:POA_NEW_NAME_PRICES};
}

const UTF8_ENC = new TextEncoder();

export class PoaRegistry extends DurableObject<Env> {
  private engine!: CloudflareEngine;
  private escrowService?: Escrow;
  private prizePoolService?: PrizePoolService;
  private alarmHoldStreak = 0;
  private principals!: Record<string, string>;
  private pendingProtocolBackups: Array<Pick<ProvisionedProtocolDomain, "packet" | "receipt">> = [];
  private cachedSitemapNames?: { sequence: number; body: Uint8Array };
  private cachedStats?: { sequence: number; escrowAddress: string | null; base: PublicRegistryStatsBase };
  private cachedSiteActiveCount?: {
    sequence: number;
    count: number;
    rootCount?: number;
    subCount?: number;
    uniqueOwners?: number;
    offersCount?: number;
    auctionsCount?: number;
    receiptsCount?: number;
  };
  #clearReadCaches(): void {
    this.cachedSitemapNames = undefined;
    this.cachedStats = undefined;
    this.cachedSiteActiveCount = undefined;
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      try { this.#initialize(); }
      catch {
        // Private bootstrap/parser exceptions must never expose storage/key contents.
        console.error(JSON.stringify({ event: "registry-initialization-failed", code: "PRIVATE_STORAGE_INVALID" }));
        throw new Error("REGISTRY_INITIALIZATION_FAILED");
      }
      if (this.pendingProtocolBackups.length) {
        const queued = this.pendingProtocolBackups.splice(0);
        ctx.waitUntil(
          Promise.all(queued.map(({ packet, receipt }) => backupCommittedProfile(env, packet, receipt))).then(
            () => undefined,
            () => undefined,
          ),
        );
      }
      if (String(env.POA_ESCROW_ENABLED) === "true" && String(env.POA_ESCROW_NETWORK_WRITES) === "approved-v1") {
        const existingAlarm = await ctx.storage.getAlarm();
        if (existingAlarm === null || existingAlarm > Date.now() + 15000) {
          await ctx.storage.setAlarm(Date.now() + 2000);
        }
      }
    });
  }
  /** Display-only last known PoA network status. Separate table: never registry state, journal, hash, sequence or backup. */
  lastNetworkStatus(): { at: number; value: string } | null {
    const sql = this.ctx.storage.sql;
    if (!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='network_status_cache'").toArray().length) return null;
    return sql.exec<{ at: number; value: string }>("SELECT at, value FROM network_status_cache WHERE id=1").toArray()[0] ?? null;
  }
  saveNetworkStatus(at: number, value: string): void {
    if (!Number.isSafeInteger(at) || at < 0 || typeof value !== "string" || value.length > 4096) throw new TypeError("invalid network status row");
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS network_status_cache (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL, value TEXT NOT NULL)");
    // Newest observation wins across isolates.
    sql.exec("INSERT INTO network_status_cache(id, at, value) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET at=excluded.at, value=excluded.value WHERE excluded.at >= network_status_cache.at", at, value);
  }
  /** Read-only public addresses for the Domains Treasury footer balance aggregator. */
  treasuryAddresses(): { escrow: string | null; treasury: string | null } {
    const escrow = typeof this.env.POA_ESCROW_ADDRESS === "string" && this.env.POA_ESCROW_ADDRESS.trim()
      ? this.env.POA_ESCROW_ADDRESS.trim()
      : null;
    const treasury = typeof this.engine?.config?.treasury === "string" && this.engine.config.treasury.trim()
      ? this.engine.config.treasury.trim()
      : null;
    return { escrow, treasury };
  }
  #ensureTermsTable(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS terms_agreements (actor TEXT NOT NULL, terms_version TEXT NOT NULL, terms_hash TEXT NOT NULL, agreed_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL, signature TEXT NOT NULL, statement_json TEXT NOT NULL, PRIMARY KEY (actor, terms_version));",
    );
  }
  /** Isolated Terms acceptance table for signed agent attestations; never part of registry state, journal, or backups. */
  getTermsAgreement(actor: string, termsVersion: string): TermsAgreementRecord | null {
    this.#ensureTermsTable();
    const row = this.ctx.storage.sql.exec<{
      actor: string;
      terms_version: string;
      terms_hash: string;
      agreed_at: number;
      recorded_at: number;
      signature: string;
      statement_json: string;
    }>(
      "SELECT actor, terms_version, terms_hash, agreed_at, recorded_at, signature, statement_json FROM terms_agreements WHERE actor = ? AND terms_version = ?",
      actor,
      termsVersion,
    ).toArray()[0];
    if (!row) return null;
    return {
      actor: String(row.actor),
      termsVersion: String(row.terms_version),
      termsHash: String(row.terms_hash),
      agreedAt: Number(row.agreed_at),
      recordedAt: Number(row.recorded_at),
      signature: String(row.signature),
      statementJson: String(row.statement_json),
    };
  }
  recordTermsAgreement(row: TermsAgreementRecord): { record: TermsAgreementRecord; alreadyAgreed: boolean } {
    this.#ensureTermsTable();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.getTermsAgreement(row.actor, row.termsVersion);
      if (existing && existing.termsHash === row.termsHash) {
        return { record: existing, alreadyAgreed: true };
      }
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO terms_agreements(actor, terms_version, terms_hash, agreed_at, recorded_at, signature, statement_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        row.actor,
        row.termsVersion,
        row.termsHash,
        row.agreedAt,
        row.recordedAt,
        row.signature,
        row.statementJson,
      );
      return { record: row, alreadyAgreed: false };
    });
  }
  #ensureFeedbackTables(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS feedback_challenges (id TEXT PRIMARY KEY, answer_hash TEXT NOT NULL, svg TEXT NOT NULL, pow_salt TEXT NOT NULL, pow_bits INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip_hash TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE IF NOT EXISTS feedback_events (id TEXT PRIMARY KEY, ip_hash TEXT NOT NULL, poa_hash TEXT, content_hash TEXT NOT NULL, created_at INTEGER NOT NULL);",
    );
  }
  /** Ephemeral side table for single-use CAPTCHA challenges; never part of registry state, journal, or backups. */
  createFeedbackChallenge(row: FeedbackChallengeRow): { ok: true } | { ok: false; code: string } {
    this.#ensureFeedbackTables();
    const sql = this.ctx.storage.sql;
    const now = row.createdAt;
    sql.exec("DELETE FROM feedback_challenges WHERE expires_at <= ? OR used = 1", now);
    const recentIp = sql.exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM feedback_challenges WHERE ip_hash = ? AND created_at > ?",
      row.ipHash,
      now - 10 * 60_000,
    ).one().n;
    if (recentIp >= 15) return { ok: false, code: "FEEDBACK_RATE_LIMITED" };
    const totalActive = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM feedback_challenges").one().n;
    if (totalActive >= 500) {
      sql.exec("DELETE FROM feedback_challenges WHERE id IN (SELECT id FROM feedback_challenges ORDER BY created_at ASC LIMIT 100)");
    }
    sql.exec(
      "INSERT INTO feedback_challenges(id, answer_hash, svg, pow_salt, pow_bits, created_at, expires_at, ip_hash, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
      row.id,
      row.answerHash,
      row.svg,
      row.powSalt,
      row.powBits,
      row.createdAt,
      row.expiresAt,
      row.ipHash,
    );
    return { ok: true };
  }
  getFeedbackChallengeMeta(id: string, now: number): { powSalt: string; powBits: number; svg: string } | null {
    this.#ensureFeedbackTables();
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ pow_salt: string; pow_bits: number; svg: string }>(
      "SELECT pow_salt, pow_bits, svg FROM feedback_challenges WHERE id = ? AND used = 0 AND expires_at > ?",
      id,
      now,
    ).toArray()[0];
    if (!row) return null;
    return { powSalt: row.pow_salt, powBits: Number(row.pow_bits), svg: row.svg };
  }
  consumeFeedbackChallenge(input: FeedbackConsumeInput): FeedbackConsumeResult {
    this.#ensureFeedbackTables();
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync((): FeedbackConsumeResult => {
      sql.exec("DELETE FROM feedback_events WHERE created_at <= ?", input.now - 24 * 60 * 60_000);
      const row = sql.exec<{
        answer_hash: string;
        pow_salt: string;
        pow_bits: number;
        created_at: number;
        expires_at: number;
        ip_hash: string;
        used: number;
      }>(
        "SELECT answer_hash, pow_salt, pow_bits, created_at, expires_at, ip_hash, used FROM feedback_challenges WHERE id = ?",
        input.id,
      ).toArray()[0];
      if (!row || row.used !== 0 || row.expires_at <= input.now || row.ip_hash !== input.ipHash) {
        return { ok: false, code: "FEEDBACK_CAPTCHA_EXPIRED" };
      }
      if (input.now - Number(row.created_at) < input.minDwellMs) {
        return { ok: false, code: "FEEDBACK_TOO_FAST" };
      }
      // Single-use burn on any attempt so callers get strictly one guess per challenge.
      sql.exec("UPDATE feedback_challenges SET used = 1, svg = '' WHERE id = ?", input.id);
      let diff = row.answer_hash.length ^ input.answerHash.length;
      const len = Math.min(row.answer_hash.length, input.answerHash.length);
      for (let i = 0; i < len; i++) diff |= row.answer_hash.charCodeAt(i) ^ input.answerHash.charCodeAt(i);
      if (diff !== 0) {
        return { ok: false, code: "FEEDBACK_CAPTCHA_INVALID" };
      }
      const ipHour = sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM feedback_events WHERE ip_hash = ? AND created_at > ?",
        input.ipHash,
        input.now - 60 * 60_000,
      ).one().n;
      if (ipHour >= 3) return { ok: false, code: "FEEDBACK_RATE_LIMITED", retryAfterSec: 1800 };
      const ipDay = sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM feedback_events WHERE ip_hash = ?",
        input.ipHash,
      ).one().n;
      if (ipDay >= 6) return { ok: false, code: "FEEDBACK_RATE_LIMITED", retryAfterSec: 3600 };
      if (input.poaHash) {
        const poaDay = sql.exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM feedback_events WHERE poa_hash = ?",
          input.poaHash,
        ).one().n;
        if (poaDay >= 5) return { ok: false, code: "FEEDBACK_RATE_LIMITED", retryAfterSec: 3600 };
      }
      const globalDay = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM feedback_events").one().n;
      if (globalDay >= 25) return { ok: false, code: "FEEDBACK_RATE_LIMITED", retryAfterSec: 3600 };
      const dup = sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM feedback_events WHERE content_hash = ?",
        input.contentHash,
      ).one().n;
      if (dup > 0) return { ok: false, code: "FEEDBACK_DUPLICATE" };
      sql.exec(
        "INSERT INTO feedback_events(id, ip_hash, poa_hash, content_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        input.id,
        input.ipHash,
        input.poaHash,
        input.contentHash,
        input.now,
      );
      return { ok: true, powSalt: row.pow_salt, powBits: Number(row.pow_bits) };
    });
  }
  #initialize(): void {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS bootstrap (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS journal (sequence INTEGER PRIMARY KEY, record TEXT NOT NULL)");
    const saved = sql.exec<{ value: string }>("SELECT value FROM bootstrap WHERE id=1").toArray();
    const clock = new BootableSystemClock();
    if (saved.length === 0) {
      need(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM journal").one().n === 0, "BOOTSTRAP_MISSING");
      // Keys, immutable config, and all 15 seed intents commit atomically.
      this.ctx.storage.transactionSync(() => {
        const keys: Record<string, KeyObject> = {}, pem: Record<string, string> = {}, principals: Record<string, string> = {};
        for (const role of ROLES) {
          keys[role] = generateKeyPairSync("ed25519").privateKey;
          principals[role] = nativePrincipal(keys[role]!);
          pem[role] = keys[role]!.export({ format: "pem", type: "pkcs8" }).toString();
        }
        const config = mainnetConfig(principals.issuer!, principals.treasury!, [principals.alice!, principals.bob!, principals.carol!]);
        const engine = new CloudflareEngine(config, clock);
        const bootstrap: Bootstrap = { format: "poa-do-sqlite-v1", config, policyHash: engine.policyHash, principals, keys: pem };
        sql.exec("INSERT INTO bootstrap(id, value) VALUES (1, ?)", JSON.stringify(bootstrap));
        engine.attach(new SQLiteJournal(this.ctx.storage, engine));
        seedRegistry(engine, clock, principals, keys);
        this.engine = engine;
        this.principals = principals;
      });
    } else {
      // Private bootstrap contains multiline PEMs; the public intent parser deliberately
      // forbids such strings. Bound and validate this private storage codec separately.
      need(new TextEncoder().encode(saved[0]!.value).byteLength <= 262144, "BOOTSTRAP_SIZE");
      const b = exact(JSON.parse(saved[0]!.value), ["format", "config", "policyHash", "principals", "keys"]) as unknown as Bootstrap;
      need(b.format === "poa-do-sqlite-v1", "BOOTSTRAP_FORMAT");
      exact(b.principals, [...ROLES]); exact(b.keys, [...ROLES]);
      for (const role of ROLES) need(nativePrincipal(createPrivateKey(b.keys[role]!)) === b.principals[role], "KEY_IDENTITY_MISMATCH");
      need(b.config.issuer === b.principals.issuer && b.config.treasury === b.principals.treasury, "MANIFEST_MISMATCH");
      this.engine = new CloudflareEngine(b.config, clock);
      need(this.engine.policyHash === b.policyHash, "MANIFEST_MISMATCH");
      this.engine.attach(new SQLiteJournal(this.ctx.storage, this.engine));
      this.principals = b.principals;
      const escrowAddress = validPoaAddr(this.env.POA_ESCROW_ADDRESS);
      const isLiveSingleton =
        this.engine.registryId === AUDITED_REGISTRY &&
        (!this.env.REGISTRY || this.ctx.id.equals(this.env.REGISTRY.idFromName(SINGLETON)));
      if (isLiveSingleton && escrowAddress) {
        const escrowOn = String(this.env.POA_ESCROW_ENABLED) === "true";
        const provisionSignature = digest([
          "provision-v1",
          escrowAddress,
          escrowOn,
          PUBLIC_PROTOCOL_DOMAIN_NAMES,
          TREASURY_CRYPTO_AI_AUCTION_NAMES,
          "treasury-inventory-auction-v2",
          "treasury-coupon-root-v1",
          COUPON_ROOT_PROFILE_REQUEST_ID,
        ]);
        sql.exec("CREATE TABLE IF NOT EXISTS provision_state (id INTEGER PRIMARY KEY CHECK(id=1), signature TEXT NOT NULL)");
        const cachedProvision = sql.exec<{ signature: string }>("SELECT signature FROM provision_state WHERE id=1").toArray()[0]?.signature;
        if (cachedProvision !== provisionSignature) {
          const treasuryKey = createPrivateKey(b.keys.treasury!);
          const provisioned = provisionProtocolDomains(
            this.engine,
            clock,
            treasuryKey,
            escrowAddress,
          );
          if (provisioned.length) {
            this.pendingProtocolBackups.push(...provisioned);
          }
          const couponRoot = provisionCouponRoot(this.engine, clock, treasuryKey);
          if (couponRoot) {
            console.log(JSON.stringify({ event: "treasury-coupon-root-provisioned", deedId: couponRoot.receipt.result?.deedId ?? null }));
          }
          const hasCouponMeta = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='miner_coupon_meta'").toArray().length > 0;
          const closedThroughEpoch = hasCouponMeta
            ? Number(sql.exec<{ closed_through: number }>("SELECT closed_through FROM miner_coupon_meta WHERE id=1").toArray()[0]?.closed_through ?? -1)
            : -1;
          const couponProfile = ensureCouponRootProfile(this.engine, clock, treasuryKey, {
            closedThroughEpoch: closedThroughEpoch >= 0 ? closedThroughEpoch : null,
          });
          if (couponProfile) {
            this.pendingProtocolBackups.push(couponProfile);
            console.log(JSON.stringify({
              event: "treasury-coupon-root-profile-updated",
              deedId: couponProfile.receipt.result?.deedId ?? null,
              metadataVersion: couponProfile.receipt.result?.metadataVersion ?? null,
            }));
          }
          const mintedInventory = provisionTreasuryAuctionDomains(
            this.engine,
            clock,
            treasuryKey,
          );
          if (mintedInventory.length) {
            console.log(JSON.stringify({ event: "treasury-inventory-provisioned", count: mintedInventory.length }));
          }
          let escrowSeedComplete = !escrowOn;
          if (escrowOn) {
            try {
              const specs = TREASURY_CRYPTO_AI_AUCTION_NAMES.map((name) => ({
                name,
                reserve: treasuryAuctionReservePoa(name),
              }));
              const esc = this.escrow();
              const opened = [
                ...esc.seedInventoryAuctions(this.engine.config.treasury, specs),
                // Idempotently re-open any Treasury catalog name whose v1 auction expired while still Treasury-owned.
                ...esc.seedInventoryAuctions(this.engine.config.treasury, specs, "treasury-inventory-auction-v2"),
              ];
              if (opened.length) {
                console.log(JSON.stringify({ event: "treasury-auctions-seeded", count: opened.length }));
              }
              escrowSeedComplete = !esc.state().halt;
            } catch (error) {
              const code = error instanceof Error && /^ESCROW_[A-Z_]+$/.test(error.message) ? error.message : "ESCROW_SEED_SKIPPED";
              console.error(JSON.stringify({ event: "treasury-auctions-seed-skipped", code }));
            }
          }
          if (escrowSeedComplete) {
            sql.exec("INSERT OR REPLACE INTO provision_state(id, signature) VALUES (1, ?)", provisionSignature);
          }
        }
      }
    }
    console.log(JSON.stringify({ event: "registry-ready", sequence: this.engine.sequence,
      durability: DURABILITY, livePoA: false, principals: this.principals }));
  }
  /** Capture one consistent backup snapshot + encrypted secret envelope without loading full journal or redundant escrow rows in RAM. */
  async #prepareStreamingBackup(kind: BackupKind): Promise<{
    meta: StreamingBackupMeta;
    digest: { journalSha256: string; contentSha256: string; sha256: string; size: number };
    sequence: number;
    stateHash: string;
    createdAt: string;
  }> {
    // Wrap the fresh AES-256-GCM DEK asynchronously BEFORE capturing storage state so sealing is
    // strictly synchronous with zero awaits between head capture and escrow encryption.
    const cipherPrep = await prepareSecretCipher(this.env.BACKUP_PUBLIC_KEY_SPKI ?? "");
    const sql = this.ctx.storage.sql;
    let meta: StreamingBackupMeta;
    let sequence: number;
    let stateHash: string;
    let createdAt: string;
    try {
      const saved = JSON.parse(sql.exec<{ value: string }>("SELECT value FROM bootstrap WHERE id=1").one().value) as Bootstrap;
      sequence = this.engine.sequence;
      stateHash = this.engine.stateHash();
      const rowCount = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM journal").one().n);
      need(rowCount === sequence, "BACKUP_SEQUENCE_MISMATCH");
      const lastRow = sequence > 0
        ? sql.exec<{ record: string }>("SELECT record FROM journal WHERE sequence = ?", sequence).toArray()[0]
        : undefined;
      if (sequence > 0) need(Boolean(lastRow), "BACKUP_SEQUENCE_MISMATCH");
      const head = { sequence, stateHash, journalHead: lastRow ? journalRecordChecksum(String(lastRow.record)) : null };
      createdAt = new Date().toISOString();
      const aad = secretAad(saved.policyHash, head);
      // Escrow financial records belong inside the encrypted envelope, never the public journal.
      // Compact to verified tip checkpoint inside the backup archive so we never duplicate 32+ full State snapshots.
      const secrets = cipherPrep.seal(aad, (emit) => {
        emit(`{"keys":${JSON.stringify(saved.keys)}`);
        let wroteEscrowPrefix = false;
        streamEscrowArchiveJson(
          this.ctx.storage,
          (chunk) => {
            if (!wroteEscrowPrefix) {
              wroteEscrowPrefix = true;
              emit(',"escrow":');
            }
            emit(chunk);
          },
          { compactToTip: true },
        );
        emit("}");
      });
      meta = {
        createdAt,
        kind,
        head,
        secrets,
        registry: { singleton: SINGLETON, bootstrapFormat: saved.format, config: saved.config, policyHash: saved.policyHash, principals: saved.principals },
      };
    } catch (error) {
      cipherPrep.dispose();
      throw error;
    }
    // Registry journal rows 1..sequence are strictly append-only and immutable once committed.
    const iterateJournal = function* (): Iterable<JournalRow> {
      let cursor = 0;
      while (cursor < sequence) {
        let count = 0;
        for (const r of sql.exec<{ sequence: number; record: string }>(
          "SELECT sequence, record FROM journal WHERE sequence > ? AND sequence <= ? ORDER BY sequence ASC LIMIT ?",
          cursor,
          sequence,
          BACKUP_JOURNAL_PAGE_SIZE,
        )) {
          const seq = Number(r.sequence);
          cursor = seq;
          count++;
          yield { sequence: seq, record: String(r.record) };
        }
        if (count < BACKUP_JOURNAL_PAGE_SIZE) break;
      }
    };
    const digest = computeStreamingBackupDigest(meta, iterateJournal);
    return { meta, digest, sequence, stateHash, createdAt };
  }
  /** Export and stream one immutable, checksummed backup straight to R2 without crossing the JSRPC clone limit. */
  async writeBackupToR2(kind: BackupKind): Promise<BackupWriteResult> {
    const { meta, digest, sequence, stateHash, createdAt } = await this.#prepareStreamingBackup(kind);
    const key = backupObjectKey(kind, createdAt, sequence, digest.sha256);
    const existing = await this.env.BACKUPS.head(key);
    if (!existing) {
      const sql = this.ctx.storage.sql;
      const stream = new FixedLengthStream(digest.size);
      const writer = stream.writable.getWriter();
      const pump = async () => {
        const pending: Uint8Array[] = [];
        let pendingBytes = 0;
        const flush = async () => {
          if (pendingBytes === 0) return;
          if (pending.length === 1) {
            const single = pending.pop()!;
            pendingBytes = 0;
            await writer.write(single);
            return;
          }
          const combined = new Uint8Array(pendingBytes);
          let off = 0;
          for (const part of pending) {
            combined.set(part, off);
            off += part.byteLength;
          }
          pending.length = 0;
          pendingBytes = 0;
          await writer.write(combined);
        };
        const pushStr = async (chunk: string) => {
          if (!chunk.length) return;
          const bytes = UTF8_ENC.encode(chunk);
          pending.push(bytes);
          pendingBytes += bytes.byteLength;
          if (pendingBytes >= BACKUP_STREAM_FLUSH_BYTES) await flush();
        };
        try {
          await pushStr(backupCanonicalHeader(meta));
          let cursor = 0;
          let emitted = 0;
          while (cursor < sequence) {
            // Materialize one small page at a time so no SQLite statement remains open across await writer.write().
            const page = sql.exec<{ sequence: number; record: string }>(
              "SELECT sequence, record FROM journal WHERE sequence > ? AND sequence <= ? ORDER BY sequence ASC LIMIT ?",
              cursor,
              sequence,
              BACKUP_JOURNAL_PAGE_SIZE,
            ).toArray();
            if (page.length === 0) break;
            for (const r of page) {
              const seq = Number(r.sequence);
              need(seq === emitted + 1, "BACKUP_SEQUENCE_MISMATCH");
              if (emitted > 0) await pushStr(",");
              await pushStr(formatCanonicalJournalRow({ sequence: seq, record: String(r.record) }));
              cursor = seq;
              emitted++;
            }
          }
          need(emitted === sequence, "BACKUP_SEQUENCE_MISMATCH");
          const middleParts: string[] = [];
          emitBackupCanonicalMiddle(meta, digest.journalSha256, (c) => middleParts.push(c));
          for (const part of middleParts) await pushStr(part);
          await pushStr(backupCanonicalFooter(digest.contentSha256));
          await flush();
          await writer.close();
        } catch (error) {
          try { await writer.abort(error); } catch {}
          throw error;
        }
      };
      const putPromise = this.env.BACKUPS.put(key, stream.readable, {
        sha256: digest.sha256,
        httpMetadata: { contentType: "application/json" },
        customMetadata: {
          format: BACKUP_FORMAT,
          kind,
          sha256: digest.sha256,
          sequence: String(sequence),
          stateHash,
          createdAt,
          retentionDays: String(RETENTION_DAYS[kind]),
        },
      });
      await Promise.all([pump(), putPromise]);
    }
    return { key, size: digest.size, sha256: digest.sha256, sequence, stateHash, createdAt, kind, created: !existing };
  }
  // Backup export returning JSON text (retained for compatibility/tests; runBackup uses writeBackupToR2).
  // Role keys leave this object only inside an envelope encrypted to BACKUP_PUBLIC_KEY_SPKI.
  async exportBackup(kind: BackupKind): Promise<BackupExport> {
    const { meta, digest, sequence, stateHash, createdAt } = await this.#prepareStreamingBackup(kind);
    const sql = this.ctx.storage.sql;
    const parts: string[] = [backupCanonicalHeader(meta)];
    let cursor = 0;
    let emitted = 0;
    while (cursor < sequence) {
      let count = 0;
      for (const r of sql.exec<{ sequence: number; record: string }>(
        "SELECT sequence, record FROM journal WHERE sequence > ? AND sequence <= ? ORDER BY sequence ASC LIMIT ?",
        cursor,
        sequence,
        BACKUP_JOURNAL_PAGE_SIZE,
      )) {
        const seq = Number(r.sequence);
        if (emitted > 0) parts.push(",");
        parts.push(formatCanonicalJournalRow({ sequence: seq, record: String(r.record) }));
        cursor = seq;
        emitted++;
        count++;
      }
      if (count < BACKUP_JOURNAL_PAGE_SIZE) break;
    }
    need(emitted === sequence, "BACKUP_SEQUENCE_MISMATCH");
    emitBackupCanonicalMiddle(meta, digest.journalSha256, (c) => parts.push(c));
    parts.push(backupCanonicalFooter(digest.contentSha256));
    return { bodyText: parts.join(""), sha256: digest.sha256, size: digest.size, sequence, stateHash, createdAt };
  }
  // Restore into THIS object. Only allowed in local dev (BACKUP_RESTORE_ENABLED=local-only)
  // and never into the production singleton. Full signature/hash-chain replay validates it.
  async restoreBackup(backupText: string, keys: Record<string, string>, escrow?: EscrowExport): Promise<RestoreResult> {
    need(this.env.BACKUP_RESTORE_ENABLED === "local-only", "RESTORE_DISABLED");
    need(!this.ctx.id.equals(this.env.REGISTRY.idFromName(SINGLETON)), "RESTORE_TARGET_IS_LIVE");
    const b = await verifyBackup(JSON.parse(backupText));
    exact(keys, [...ROLES]);
    const bootstrap: Bootstrap = { format: "poa-do-sqlite-v1", config: b.registry.config as Config, policyHash: b.registry.policyHash, principals: b.registry.principals, keys };
    const sql = this.ctx.storage.sql;
    if (escrow) replayEscrow(escrow.rows, escrow.policy, escrow.checkpoint);
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM journal"); sql.exec("DELETE FROM bootstrap");
      clearSQLiteSnapshot(this.ctx.storage);
      sql.exec("DROP TABLE IF EXISTS escrow_covered_tx_cache");
      sql.exec("DROP TABLE IF EXISTS escrow_surplus_watermark");
      sql.exec("DROP TABLE IF EXISTS provision_state");
      sql.exec("DROP TABLE IF EXISTS miner_coupon_meta");
      sql.exec("DROP TABLE IF EXISTS miner_emissions");
      sql.exec("DROP TABLE IF EXISTS miner_coupons");
      sql.exec("INSERT INTO bootstrap(id, value) VALUES (1, ?)", JSON.stringify(bootstrap));
      for (const row of b.journal) sql.exec("INSERT INTO journal(sequence, record) VALUES (?, ?)", row.sequence, row.record);
      restoreEscrow(this.ctx.storage, escrow);
    });
    this.escrowService = undefined;
    this.#clearReadCaches();
    try { this.#initialize(); }
    catch { this.ctx.abort("Restore validation failed"); throw new Error("RESTORE_VALIDATION_FAILED"); }
    const rows = sql.exec<{ sequence: number; record: string }>("SELECT sequence, record FROM journal ORDER BY sequence ASC").toArray()
      .map((r) => ({ sequence: Number(r.sequence), record: String(r.record) }));
    return { sequence: this.engine.sequence, stateHash: this.engine.stateHash(), journalHead: journalHeadOf(rows), principals: this.principals,
      ...(escrow ? { escrowSourceHead: digest(escrow) } : {}) };
  }
  private escrowPolicy(): Policy {
    need(String(this.env.POA_ESCROW_ENABLED) === "true", "ESCROW_DISABLED");
    return { wallet: this.env.POA_ESCROW_ADDRESS ?? "", treasury: this.engine.config.treasury,
      perTx: this.env.POA_ESCROW_PER_TX ?? PILOT_PER_TX, daily: this.env.POA_ESCROW_DAILY ?? PILOT_DAILY,
      feeBps: this.engine.config.feeBps, maxAgeMs: 90000 };
  }
  /** Isolated cache of cryptographically verified checkpoint-covered tx heights (never journal/backup state). */
  private coveredTxCache(): CoveredTxCache {
    const sql = this.ctx.storage.sql;
    const ensure = () => {
      sql.exec("CREATE TABLE IF NOT EXISTS escrow_covered_tx_cache (wallet TEXT NOT NULL, txid TEXT NOT NULL, height INTEGER NOT NULL, PRIMARY KEY (wallet, txid))");
    };
    return {
      get: (wallet, ids) => {
        const out = new Map<string, number>();
        if (!ids.length) return out;
        ensure();
        const rows = sql.exec<{ txid: string; height: number }>("SELECT txid, height FROM escrow_covered_tx_cache WHERE wallet = ?", wallet).toArray();
        const wanted = new Set(ids);
        for (const r of rows) {
          if (wanted.has(r.txid) && Number.isSafeInteger(Number(r.height)) && Number(r.height) >= 0) {
            out.set(r.txid, Number(r.height));
          }
        }
        return out;
      },
      set: (wallet, entries) => {
        if (!entries.length) return;
        ensure();
        for (const [id, height] of entries) {
          if (/^[0-9a-f]{64}$/.test(id) && Number.isSafeInteger(height) && height >= 0) {
            sql.exec("INSERT INTO escrow_covered_tx_cache(wallet, txid, height) VALUES (?, ?, ?) ON CONFLICT(wallet, txid) DO UPDATE SET height = MIN(height, excluded.height)", wallet, id, height);
          }
        }
      },
      clear: () => {
        sql.exec("DROP TABLE IF EXISTS escrow_covered_tx_cache");
      },
    };
  }
  /** Non-journal SQLite watermark tracking checkpoint-aligned unexplained surplus so dust never consumes journal capacity while unexpected surplus drops still halt immediately. */
  private surplusStore(): SurplusStore {
    const sql = this.ctx.storage.sql;
    const ensure = () => {
      sql.exec("CREATE TABLE IF NOT EXISTS escrow_surplus_watermark (wallet TEXT PRIMARY KEY, value TEXT NOT NULL)");
    };
    return {
      read: (wallet) => {
        ensure();
        const row = sql.exec<{ value: string }>("SELECT value FROM escrow_surplus_watermark WHERE wallet = ?", wallet).toArray()[0];
        if (!row) return null;
        try {
          const parsed = JSON.parse(row.value) as SurplusWatermark;
          if (Number.isSafeInteger(parsed?.height) && typeof parsed?.root === "string" && /^(0|[1-9][0-9]*)$/.test(String(parsed?.unexplainedMicros ?? ""))) return parsed;
        } catch {}
        return null;
      },
      write: (wallet, mark) => {
        ensure();
        sql.exec("INSERT OR REPLACE INTO escrow_surplus_watermark(wallet, value) VALUES (?, ?)", wallet, JSON.stringify(mark));
      },
      clear: (wallet) => {
        ensure();
        sql.exec("DELETE FROM escrow_surplus_watermark WHERE wallet = ?", wallet);
      },
    };
  }
  private escrow(): Escrow {
    if (this.escrowService) return this.escrowService;
    const policy = this.escrowPolicy();
    const enabled = () => String(this.env.POA_ESCROW_ENABLED) === "true";
    const signing = () => enabled() && String(this.env.POA_ESCROW_NETWORK_WRITES) === "approved-v1";
    const e = this.engine;
    const savedRow = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM bootstrap WHERE id=1").toArray()[0];
    const treasuryKey = savedRow ? createPrivateKey((JSON.parse(savedRow.value) as Bootstrap).keys.treasury!) : undefined;
    const titles = registryTitles(e, treasuryKey);
    this.escrowService = new Escrow(new SQLiteEscrowJournal(this.ctx.storage, policy), new PoaHttpNetwork(signing, fetch, { engine: this.env.POA_ESCROW_ENGINE_SHA256 ?? MAINNET_ENGINE_SHA256, params: this.env.POA_ESCROW_PARAMS_SHA256 ?? MAINNET_PARAMS_SHA256 }, Date.now, this.env.POA_API_TOKEN, this.coveredTxCache()),
      new WorkerSecretSigner(policy.wallet, () => this.env.POA_ESCROW_KEY, signing), titles, policy, () => Date.now(), enabled,
      undefined, () => newNameCheckout(this.env).status === "on", () => subnameSales(this.env).status === "on", this.surplusStore());
    return this.escrowService;
  }
  private async readEscrowCapabilities(): Promise<{
    publicCaps: Record<string, unknown>;
    quoteCaps: LiveQuoteEscrowCapabilities;
  }> {
    const newNames = newNameCheckout(this.env);
    const subnames = subnameSales(this.env);
    if (String(this.env.POA_ESCROW_ENABLED) !== "true") {
      const publicCaps = {
        enabled: false,
        paused: true,
        held: true,
        holdReason: "POA payments not open",
        address: null,
        limits: {
          perTransaction: this.env.POA_ESCROW_PER_TX ?? PILOT_PER_TX,
          daily: this.env.POA_ESCROW_DAILY ?? PILOT_DAILY,
        },
      };
      return {
        publicCaps,
        quoteCaps: {
          enabled: false,
          paused: true,
          held: true,
          holdReason: "POA payments not open",
          networkFreshnessHeld: false,
          address: null,
          newNameCheckout: { status: newNames.status, prices: newNames.prices },
          subnameSales: { status: subnames.status, minPrice: subnames.minPrice },
        },
      };
    }
    const escrow = this.escrow();
    const freshness = await escrow.readiness(), s = escrow.peekState(), capacity = escrow.capacity();
    const configured = String(this.env.POA_ESCROW_NETWORK_WRITES) === "approved-v1" && !!this.env.POA_ESCROW_KEY && (this.env.ESCROW_ADMIN_TOKEN?.length ?? 0) >= 32;
    const held = s.paused || !!s.halt || freshness.held || !configured || !capacity.admissionOpen;
    const holdReason = s.halt ?? (s.paused ? "POA payments paused" : !configured ? "POA payments held for operator setup" : !capacity.admissionOpen ? "POA checkout temporarily at capacity; withdrawals remain open" : freshness.reason);
    const networkFreshnessHeld = !s.paused && !s.halt && configured && capacity.admissionOpen && freshness.held;
    const publicCaps = {
      enabled: true,
      paused: s.paused,
      held,
      holdReason,
      instantSettlement: escrow.instantSettlement(),
      capacity,
      address: escrow.policy.wallet,
      minListingPrice: POA_MIN_LISTING_PRICE,
      couponMinListingPrice: POA_COUPON_MIN_LISTING_PRICE,
      limits: { perTransaction: escrow.policy.perTx, daily: escrow.policy.daily },
      newNameCheckout: newNames,
      subnameSales: subnames,
      freshness,
      serverTime: Date.now(),
      registryId: this.engine.registryId,
    };
    return {
      publicCaps,
      quoteCaps: {
        enabled: true,
        paused: s.paused,
        held,
        holdReason,
        networkFreshnessHeld,
        address: escrow.policy.wallet,
        newNameCheckout: { status: newNames.status, prices: newNames.prices },
        subnameSales: { status: subnames.status, minPrice: subnames.minPrice },
      },
    };
  }
  private prizePools(): PrizePoolService {
    if (this.prizePoolService) return this.prizePoolService;
    const depositAddress = validPoaAddr(this.env.POA_PRIZE_POOL_ADDRESS);
    const signer = createPrizePoolSigner(this.env, depositAddress);
    const network = depositAddress
      ? new PoaHttpNetwork(
          () => Boolean(depositAddress && signer),
          fetch,
          {
            engine: this.env.POA_ESCROW_ENGINE_SHA256 ?? MAINNET_ENGINE_SHA256,
            params: this.env.POA_ESCROW_PARAMS_SHA256 ?? MAINNET_PARAMS_SHA256,
          },
          Date.now,
          this.env.POA_API_TOKEN,
        )
      : null;
    this.prizePoolService = new PrizePoolService(this.ctx.storage.sql, {
      registryId: this.engine.registryId,
      depositAddress,
      signer,
      network,
      excludedAddresses: () => {
        const out: string[] = [];
        if (this.engine.config.treasury) out.push(this.engine.config.treasury);
        const escAddr = validPoaAddr(this.env.POA_ESCROW_ADDRESS);
        if (escAddr) out.push(escAddr);
        if (depositAddress) out.push(depositAddress);
        return out;
      },
      eventsVersion: () => {
        const regSeq = this.engine.sequence;
        let escSeq = 0;
        if (String(this.env.POA_ESCROW_ENABLED) === "true") {
          const sql = this.ctx.storage.sql;
          try {
            const j = sql.exec<{ seq: number | null }>("SELECT MAX(sequence) AS seq FROM escrow_journal").one().seq;
            const c = sql.exec<{ sequence: number }>("SELECT sequence FROM escrow_checkpoint WHERE id=1").toArray()[0]?.sequence;
            escSeq = Math.max(j === null ? 0 : Number(j), c === undefined ? 0 : Number(c));
          } catch {
            escSeq = 0;
          }
        }
        return `${regSeq}:${escSeq}`;
      },
      loadEvents: () => {
        const snap = this.engine.peekState();
        const escrowEnabled = String(this.env.POA_ESCROW_ENABLED) === "true";
        const es = escrowEnabled ? this.escrow().peekState() : null;
        const escrowMarket: NonNullable<ExtractSaleEventsInput["escrowMarket"]> extends readonly (infer T)[] ? T[] : never = [];
        if (es) {
          for (const a of Object.values(es.auctions)) {
            if (a.status !== "COMPLETE" || !a.high?.payer || !a.high?.amount) continue;
            escrowMarket.push({
              id: a.id,
              kind: a.kind,
              name: a.name,
              seller: a.seller,
              status: a.status,
              closes: a.closes,
              createdAt: a.createdAt,
              high: { payer: a.high.payer, amount: decimal(BigInt(a.high.amount)) },
              history: a.history,
            });
          }
        }
        const escrowSubnames: NonNullable<ExtractSaleEventsInput["escrowSubnames"]> extends readonly (infer T)[] ? T[] : never = [];
        if (es) {
          for (const l of Object.values(es.subListings ?? {})) {
            if (!Array.isArray(l.sold) || l.sold.length === 0) continue;
            escrowSubnames.push({
              id: l.id,
              parent: l.parent,
              seller: l.seller,
              price: decimal(BigInt(l.price)),
              sold: l.sold,
            });
          }
        }
        return {
          state: {
            names: snap.names as Record<string, { activeId?: string | null }>,
            deeds: snap.deeds as Record<string, { id?: string; name?: string; owner?: string; parentId?: string | null }>,
            receipts: snap.receipts as Record<string, { status?: string; sequence?: number; time?: number; signer?: string; result?: { deedId?: string; owner?: string; name?: string; auctionId?: string } }>,
          },
          escrowMarket,
          escrowSubnames,
        };
      },
      now: () => Date.now(),
    });
    return this.prizePoolService;
  }
  async prizePoolsRead(path: string, query: Record<string, string>): Promise<unknown> {
    return this.prizePools().readAsync(path, query);
  }
  async prizePoolsCommand(packet: string, endpoint: string): Promise<unknown> {
    return this.prizePools().command(packet, endpoint);
  }
  async escrowRead(path:string,query:Record<string,string>):Promise<unknown>{
    need(String(this.env.POA_ESCROW_ENABLED)==="true","ESCROW_DISABLED");
    if(path==="capabilities"){
      return (await this.readEscrowCapabilities()).publicCaps;
    }
    const escrow=this.escrow();
    if(path==="intent")return escrow.depositView(query.id!,query.txid);
    if(path==="market"||path==="domain"){
      const es=escrow.peekState();
      if(path==="market"){
        const page=marketPage(es,query,Date.now(),escrow.instantSettlement(),STANDARD_POA_AUCTION_MS);
        const snap=this.engine.peekState();
        return {...page,telemetry:{waitTime:waitTimeTelemetry(es,{treasury:this.engine.config.treasury,receipts:snap.receipts})}};
      }
      return {items:marketView(es,query.name,escrow.instantSettlement(),STANDARD_POA_AUCTION_MS),serverTime:Date.now()};
    }
    if(path==="subnames")return {items:subnameView(escrow.peekState(),query.parent,(l)=>escrow.isSubListingLive(l)),serverTime:Date.now()};
    need(false,"ESCROW_ROUTE");
  }
  /** Live POA price quote shared by REST GET /v1/quote and MCP quote_domain.
   * Reads prices and checkout readiness from the exact same source as GET /v1/escrow/capabilities. */
  async liveQuote(
    query: Record<string, string>,
    opts: { networkHold?: boolean; networkHoldReason?: string | null } = {},
    requestId?: string,
  ): Promise<RegistryReply> {
    const e = this.engine;
    try {
      const target = parseLiveQuoteTarget(e, query);
      if (e.registryId === AUDITED_REGISTRY) {
        if (hiddenName(e, target.name) || (target.parent && hiddenName(e, target.parent))) {
          const r = errorReply(409, { code: "PUBLIC_RECORD_WITHHELD", accepted: false }, requestId ?? "registry");
          return { status: r.status, jsonText: JSON.stringify(r.body) };
        }
      }
      const { quoteCaps } = await this.readEscrowCapabilities();
      const marketItems: LiveQuoteMarketItem[] = [];
      let subnameOffers: LiveQuoteSubnameOffer[] = [];
      if (String(this.env.POA_ESCROW_ENABLED) === "true") {
        const esc = this.escrow();
        const es = esc.peekState();
        const autoSettle = esc.instantSettlement();
        const conflict = e.ownershipConflict(target.name);
        const namesToInspect = conflict ? [target.name, conflict] : [target.name];
        for (const nm of namesToInspect) {
          marketItems.push(...(marketView(es, nm, autoSettle, STANDARD_POA_AUCTION_MS) as LiveQuoteMarketItem[]));
        }
        const subParent = target.isRoot ? target.name : target.parent!;
        subnameOffers = subnameView(es, subParent, (l) => esc.isSubListingLive(l)) as LiveQuoteSubnameOffer[];
      }
      const liveQuote: LiveQuoteContext = {
        escrowCapabilities: quoteCaps,
        marketItems,
        subnameOffers,
        networkHold: Boolean(opts.networkHold),
        networkHoldReason: opts.networkHoldReason ?? null,
        nowMs: Date.now(),
      };
      return publicRegistryRoute(
        e,
        { method: "GET", path: "/v1/quote", query, requestId },
        { liveQuote },
      );
    } catch (error) {
      if (error instanceof Fault) {
        const r = errorReply(400, { code: error.code, accepted: false }, requestId ?? "registry");
        return { status: r.status, jsonText: JSON.stringify(r.body) };
      }
      throw new Error("REGISTRY_UNAVAILABLE");
    }
  }
  async escrowCommand(packet:string,endpoint:string):Promise<unknown>{
    need(String(this.env.POA_ESCROW_ENABLED)==="true","ESCROW_DISABLED");
    try{
      const result=await publicCommand(()=>this.escrow(),packet,this.engine.registryId,endpoint,Date.now(),String(this.env.POA_ESCROW_NETWORK_WRITES)==="approved-v1"&&!!this.env.POA_ESCROW_KEY&&(this.env.ESCROW_ADMIN_TOKEN?.length??0)>=32,this.ctx.storage.sql);
      if(result.action!=="view"&&String(this.env.POA_ESCROW_NETWORK_WRITES)==="approved-v1"){
        this.alarmHoldStreak=0;
        if(this.escrow().hasActiveWork(this.engine.config.treasury))await this.ctx.storage.setAlarm(Date.now()+1000);
        else{
          const existingAlarm=await this.ctx.storage.getAlarm();
          if(existingAlarm===null||existingAlarm>Date.now()+60000)await this.ctx.storage.setAlarm(Date.now()+60000);
        }
      }
      return result;
    }catch(e){
      const parsed=parseEscrowFault(e);
      if(e instanceof Fault||parsed){
        if(!parsed){
          console.error(JSON.stringify({event:"escrow-command-error",endpoint,willAbort:false,...sanitizeErrorForLog(e)}));
        }
        throw e;
      }
      console.error(JSON.stringify({event:"escrow-command-error",endpoint,willAbort:true,...sanitizeErrorForLog(e)}));
      this.ctx.abort("Escrow public command storage failure");throw new Error("ESCROW_UNAVAILABLE");}
  }
  private escrowTitleLocked(packet?: unknown): boolean {
    let state: Readonly<import("./escrow.js").State>;
    if (this.escrowService) {
      state = this.escrowService.peekState();
    } else {
      const sql = this.ctx.storage.sql;
      if (!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='escrow_journal'").toArray().length) return false;
      let row = sql.exec<{record:string}>("SELECT record FROM escrow_journal ORDER BY sequence DESC LIMIT 1").toArray()[0];
      if (!row && sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='escrow_checkpoint'").toArray().length) {
        row = sql.exec<{record:string}>("SELECT record FROM escrow_checkpoint WHERE id=1").toArray()[0];
      }
      if (!row) return false;
      state = JSON.parse(row.record).state as import("./escrow.js").State;
    }
    if (packet === undefined) return Object.values(state.auctions).some(a => a.status === "OPEN" || a.status === "SETTLING");
    return escrowPacketBlocked(state, this.engine, packet);
  }
  private async autoSettleTreasuryAuctions(): Promise<void> {
    if (String(this.env.POA_ESCROW_ENABLED) !== "true" || String(this.env.POA_ESCROW_NETWORK_WRITES) !== "approved-v1") return;
    const escrow = this.escrow(), es = escrow.peekState();
    if (es.paused || es.halt) return;
    const savedRow = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM bootstrap WHERE id=1").toArray()[0];
    if (!savedRow) return;
    const bootstrap = JSON.parse(savedRow.value) as Bootstrap;
    const nowMs = Date.now();
    const planned = buildTreasuryAutoHandover({
      engine: this.engine,
      treasuryKey: createPrivateKey(bootstrap.keys.treasury!),
      auctions: es.auctions,
      settlements: es.settlements,
      nowMs,
      chainId: CHAIN,
    });
    if (!planned) return;
    const nowSec = Math.max(Math.floor(nowMs / 1000), this.engine.time);
    await escrow.command(verifyCommand(planned.packet, this.engine.registryId, nowSec));
  }
  #scheduleStaleSubRetry(delayMs: number): void {
    const task = (async () => {
      const existing = await this.ctx.storage.getAlarm();
      const target = Date.now() + delayMs;
      if (existing === null || existing > target) {
        await this.ctx.storage.setAlarm(target);
      }
    })().catch(() => {});
    this.ctx.waitUntil(task);
  }
  async alarm(): Promise<void> {
    if (String(this.env.POA_ESCROW_ENABLED) !== "true") return;
    // Local zero-POA self-healing sweep: runs independently of minepoa.com freshness and while paused,
    // while strictly honoring halt and admissionLimit headroom inside closeStaleSubListings().
    try {
      const escLocal = this.escrow();
      const closed = escLocal.closeStaleSubListings();
      if (closed.length > 0) {
        console.log(JSON.stringify({ event: "escrow-stale-sub-cleanup", source: "alarm", closedCount: closed.length }));
      } else if (escLocal.hasStaleSubListings()) {
        const reason = escLocal.peekState().halt ? "ESCROW_HALTED" : "ESCROW_JOURNAL_CAPACITY";
        console.error(JSON.stringify({ event: "escrow-stale-sub-cleanup-skipped", source: "alarm", code: reason }));
      }
    } catch (error) {
      const code = error instanceof Error ? error.message.slice(0, 64) : "UNKNOWN";
      console.error(JSON.stringify({ event: "escrow-stale-sub-cleanup-skipped", source: "alarm", code }));
    }
    if (String(this.env.POA_ESCROW_NETWORK_WRITES) !== "approved-v1") return;
    const runStep = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (error) {
        const parsed = parseEscrowFault(error);
        if (parsed) {
          return parsed.code;
        }
        this.ctx.abort("Escrow recovery failure; restart and reconcile");
        throw error;
      }
    };
    const tickHeldCode = await runStep(() => this.escrow().tick());
    if (tickHeldCode === null) {
      this.alarmHoldStreak = 0;
    } else if (TRANSIENT_ALARM_HOLD_CODES.has(tickHeldCode)) {
      this.alarmHoldStreak = Math.min(this.alarmHoldStreak + 1, 3);
    } else {
      this.alarmHoldStreak = 0;
    }
    const autoSettleHeldCode = await runStep(() => this.autoSettleTreasuryAuctions());
    try { await this.#maybeAutoSyncCoupons(); } catch {}
    // Drain active payouts/settlements every 15s (backing off 30s -> 60s -> 120s on consecutive transient
    // upstream holds so sluggish minepoa.com reads do not trigger 429 storms); wake promptly if a funded
    // auction closes sooner while healthy; else 60s.
    const esc = this.escrow();
    const hasActiveWork = esc.hasActiveWork(this.engine.config.treasury);
    let earliestCloseInMs: number | undefined;
    if (!hasActiveWork && this.alarmHoldStreak === 0) {
      const nowMs = Date.now(), s = esc.peekState();
      if (!s.paused && !s.halt) {
        for (const a of Object.values(s.auctions)) {
          if (a.status === "OPEN" && a.high !== null && a.closes > nowMs) {
            const candidate = Math.max(1000, a.closes - nowMs + 500);
            earliestCloseInMs = earliestCloseInMs === undefined ? candidate : Math.min(earliestCloseInMs, candidate);
          }
        }
      }
    }
    const delayMs = nextEscrowAlarmDelayMs(hasActiveWork, this.alarmHoldStreak, earliestCloseInMs);
    if (tickHeldCode !== null) {
      console.error(JSON.stringify({ event: "escrow-alarm-held", step: "tick", code: tickHeldCode, streak: this.alarmHoldStreak, nextAlarmDelayMs: delayMs }));
    }
    if (autoSettleHeldCode !== null) {
      console.error(JSON.stringify({ event: "escrow-alarm-held", step: "auto-settle-fallback", code: autoSettleHeldCode }));
    }
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
  }
  /** Authenticated Worker RPC only. There is no browser signing, key-read, or generic send route. */
  async escrowAdmin(packetText: string): Promise<RegistryReply> {
    try {
      need(String(this.env.POA_ESCROW_ENABLED) === "true", "ESCROW_DISABLED");
      const value = parseJSON(packetText), v = exact(value, ["action"], ["packet", "paused", "review", "txid"]), escrow = this.escrow();
      if (String(this.env.POA_ESCROW_NETWORK_WRITES) === "approved-v1") await this.ctx.storage.setAlarm(Date.now() + 60000);
      switch (v.action) {
        case "status": exact(value, ["action"]); return { status: 200, jsonText: JSON.stringify(escrow.state()) };
        case "uncredited": exact(value, ["action"]); return { status: 200, jsonText: JSON.stringify(await escrow.uncreditedIncoming()) };
        case "pause": exact(value, ["action", "paused"]); this.alarmHoldStreak = 0; await escrow.pause(v.paused); break;
        case "reconcile": exact(value, ["action"]); await escrow.reconcile(); break;
        case "tick": exact(value, ["action"]); await escrow.tick(); this.alarmHoldStreak = 0; break;
        case "rebroadcast": exact(value, ["action"]); this.alarmHoldStreak = 0; await escrow.rebroadcast(); break;
        case "credit-reviewed": exact(value, ["action", "review"]); await escrow.creditReviewed(reviewedCredit(v.review)); break;
        case "refund-uncredited": exact(value, ["action", "txid"]); await escrow.refundUncredited(v.txid); if (String(this.env.POA_ESCROW_NETWORK_WRITES) === "approved-v1" && escrow.hasActiveWork(this.engine.config.treasury)) await this.ctx.storage.setAlarm(Date.now() + 1000); break;
        case "command": exact(value, ["action", "packet"]); await escrow.command(verifyCommand(v.packet, this.engine.registryId, Math.floor(Date.now()/1000))); break;
        default: need(false, "ESCROW_ACTION");
      }
      return { status: 200, jsonText: JSON.stringify(escrow.state()) };
    } catch (error) {
      const parsedErr = parseEscrowFault(error);
      if ((error instanceof Fault && error.code !== "DURABILITY_UNKNOWN_RESTART_AND_QUERY") || (parsedErr && parsedErr.code.startsWith("ESCROW_")))
        return { status: 409, jsonText: JSON.stringify({ code: parsedErr?.code ?? (error as Fault).code, ...(parsedErr?.registryCode ? { registryCode: parsedErr.registryCode } : {}), accepted: "unknown", recovery: "query escrow status" }) };
      // Any unclassified persistence error discards engine caches and stops the sender.
      this.ctx.abort("Escrow storage failure; restart and reconcile"); throw new Error("ESCROW_UNAVAILABLE");
    }
  }
  #ensureCouponTables(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS miner_coupon_meta (id INTEGER PRIMARY KEY CHECK(id=1), closed_through INTEGER NOT NULL, word_cursor INTEGER NOT NULL DEFAULT 0, last_sync_ms INTEGER NOT NULL DEFAULT 0, system_addresses_json TEXT NOT NULL DEFAULT '[]');" +
      "CREATE TABLE IF NOT EXISTS miner_emissions (addr TEXT PRIMARY KEY, mined_micros TEXT NOT NULL, first_epoch INTEGER NOT NULL, last_epoch INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS miner_coupons (mining_addr TEXT PRIMARY KEY, mined_micros TEXT NOT NULL, first_epoch INTEGER NOT NULL, last_epoch INTEGER NOT NULL, label TEXT UNIQUE, coupon_name TEXT UNIQUE, status TEXT NOT NULL, deed_id TEXT, minted_at INTEGER);",
    );
  }
  #treasuryKey(): KeyObject {
    const savedRow = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM bootstrap WHERE id=1").one();
    return createPrivateKey((JSON.parse(savedRow.value) as Bootstrap).keys.treasury!);
  }
  couponSummary(): Record<string, unknown> {
    this.#ensureCouponTables();
    const sql = this.ctx.storage.sql;
    const meta = sql.exec<{ closed_through: number; word_cursor: number; last_sync_ms: number }>(
      "SELECT closed_through, word_cursor, last_sync_ms FROM miner_coupon_meta WHERE id=1",
    ).toArray()[0];
    const totalMiners = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM miner_emissions").one().n);
    const totalQualified = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM miner_coupons").one().n);
    const totalMinted = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM miner_coupons WHERE status = 'minted'").one().n);
    const pendingMint = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM miner_coupons WHERE status = 'pending'").one().n);
    const snap = this.engine.peekState();
    const rootId = snap.names[COUPON_ROOT_NAME]?.activeId ?? null;
    const rootDeed = rootId ? snap.deeds[rootId] ?? null : null;
    let activeCouponsOnRegistry = 0;
    let redeemedCouponsOnRegistry = 0;
    if (rootDeed && !rootDeed.retired && rootDeed.owner === this.engine.config.treasury) {
      for (const d of Object.values(snap.deeds)) {
        if (d.parentId === rootDeed.id) {
          if (d.retired) redeemedCouponsOnRegistry++;
          else activeCouponsOnRegistry++;
        }
      }
    }
    return {
      couponRoot: COUPON_ROOT_NAME,
      couponRootOwner: rootDeed && !rootDeed.retired ? rootDeed.owner : null,
      treasury: this.engine.config.treasury,
      minResalePoa: POA_COUPON_MIN_LISTING_PRICE,
      thresholdPoa: COUPON_MIN_MINED_POA,
      closedThroughEpoch: meta ? Number(meta.closed_through) : -1,
      lastSyncMs: meta ? Number(meta.last_sync_ms) : 0,
      totalMinersTracked: totalMiners,
      totalQualified,
      totalMinted,
      pendingMint,
      activeCouponsOnRegistry,
      redeemedCouponsOnRegistry,
    };
  }
  couponEligibility(address: string): RegistryReply {
    const addr = validPoaAddr(address);
    if (!addr) {
      return { status: 400, jsonText: JSON.stringify({ code: "PRINCIPAL", accepted: false }) };
    }
    this.#ensureCouponTables();
    const sql = this.ctx.storage.sql;
    const meta = sql.exec<{ closed_through: number }>("SELECT closed_through FROM miner_coupon_meta WHERE id=1").toArray()[0];
    const em = sql.exec<{ mined_micros: string; first_epoch: number; last_epoch: number }>(
      "SELECT mined_micros, first_epoch, last_epoch FROM miner_emissions WHERE addr = ?",
      addr,
    ).toArray()[0];
    const mc = sql.exec<{ mined_micros: string; coupon_name: string | null; status: string; deed_id: string | null; minted_at: number | null }>(
      "SELECT mined_micros, coupon_name, status, deed_id, minted_at FROM miner_coupons WHERE mining_addr = ?",
      addr,
    ).toArray()[0];
    const snap = this.engine.peekState();
    const treasury = this.engine.config.treasury;
    const minedMicros = BigInt(em?.mined_micros ?? mc?.mined_micros ?? "0");
    const eligible = isEligibleMinedMicros(minedMicros);
    const deed = mc?.deed_id ? snap.deeds[mc.deed_id] ?? null : (mc?.coupon_name && snap.names[mc.coupon_name]?.activeId ? snap.deeds[snap.names[mc.coupon_name]!.activeId!] ?? null : null);
    const redeemedFor = extractCouponRedemptionTarget(deed);
    const status = redeemedFor || deed?.retired
      ? "redeemed"
      : mc?.status === "minted" || deed
        ? "minted"
        : eligible
          ? "pending"
          : "not_eligible";
    const heldCoupons: Array<{ name: string; deedId: string; version: number }> = [];
    for (const d of Object.values(snap.deeds)) {
      if (d.owner === addr && isTreasuryCouponDeed(d, snap, treasury)) {
        heldCoupons.push({ name: d.name, deedId: d.id, version: d.version });
      }
    }
    heldCoupons.sort((a, b) => a.name.localeCompare(b.name));
    return {
      status: 200,
      jsonText: JSON.stringify({
        address: addr,
        closedThroughEpoch: meta ? Number(meta.closed_through) : -1,
        thresholdPoa: COUPON_MIN_MINED_POA,
        minResalePoa: POA_COUPON_MIN_LISTING_PRICE,
        minedMicros: minedMicros.toString(),
        minedPoa: formatPoaMicros(minedMicros),
        firstEpoch: em ? Number(em.first_epoch) : null,
        lastEpoch: em ? Number(em.last_epoch) : null,
        eligible,
        status,
        couponName: deed?.name ?? mc?.coupon_name ?? null,
        deedId: deed?.id ?? mc?.deed_id ?? null,
        currentOwner: deed ? deed.owner : null,
        redeemedFor,
        heldCoupons,
      }),
    };
  }
  #mintCouponBatch(limitRaw = 200): Record<string, unknown> {
    this.#ensureCouponTables();
    const limit = Math.max(1, Math.min(COUPON_MAX_BATCH_SIZE, Math.floor(Number(limitRaw) || 200)));
    const sql = this.ctx.storage.sql;
    const clock = new BootableSystemClock();
    const treasuryKey = this.#treasuryKey();
    provisionCouponRoot(this.engine, clock, treasuryKey);
    const pending = sql.exec<{ mining_addr: string }>(
      "SELECT mining_addr FROM miner_coupons WHERE status = 'pending' ORDER BY CAST(mined_micros AS INTEGER) DESC, mining_addr ASC LIMIT ?",
      limit,
    ).toArray();
    if (!pending.length) {
      return { minted: 0, remainingPending: 0, sequence: this.engine.sequence };
    }
    const meta = sql.exec<{ word_cursor: number; closed_through: number; last_sync_ms: number; system_addresses_json: string }>(
      "SELECT word_cursor, closed_through, last_sync_ms, system_addresses_json FROM miner_coupon_meta WHERE id=1",
    ).toArray()[0];
    const startCursor = meta ? Number(meta.word_cursor) : 0;
    const snap = this.engine.peekState();
    const taken = new Set<string>(Object.keys(snap.names));
    for (const r of sql.exec<{ coupon_name: string | null }>("SELECT coupon_name FROM miner_coupons WHERE coupon_name IS NOT NULL")) {
      if (r.coupon_name) taken.add(r.coupon_name);
    }
    const { labels, nextCursor } = allocateCouponLabels(taken, pending.length, startCursor);
    const items = pending.map((row, idx) => ({ label: labels[idx]!, recipient: row.mining_addr }));
    const batchRequestId = `treasury-coupon-batch-${this.engine.sequence + 1}-${labels[0]!}`;
    const prevOverride = clock.overrideTime;
    let receipt;
    try {
      const packet = buildCouponBatchPacket(this.engine, clock, treasuryKey, batchRequestId, items);
      receipt = this.engine.submit(packet);
      need(receipt.status === "succeeded", receipt.code);
    } finally {
      clock.overrideTime = prevOverride;
    }
    const afterSnap = this.engine.peekState();
    const nowMs = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const item of items) {
        const fullName = `${item.label}.${COUPON_ROOT_NAME}`;
        const deedId = afterSnap.names[fullName]?.activeId ?? null;
        sql.exec(
          "UPDATE miner_coupons SET label = ?, coupon_name = ?, status = 'minted', deed_id = ?, minted_at = ? WHERE mining_addr = ?",
          item.label,
          fullName,
          deedId,
          nowMs,
          item.recipient,
        );
      }
      if (meta) {
        sql.exec("UPDATE miner_coupon_meta SET word_cursor = ? WHERE id = 1", nextCursor);
      } else {
        sql.exec("INSERT INTO miner_coupon_meta(id, closed_through, word_cursor, last_sync_ms, system_addresses_json) VALUES (1, -1, ?, ?, '[]')", nextCursor, nowMs);
      }
    });
    this.#clearReadCaches();
    const remainingPending = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM miner_coupons WHERE status = 'pending'").one().n);
    return {
      minted: items.length,
      remainingPending,
      first: `${items[0]!.label}.${COUPON_ROOT_NAME}`,
      last: `${items[items.length - 1]!.label}.${COUPON_ROOT_NAME}`,
      sequence: this.engine.sequence,
    };
  }
  async #syncNextEpochs(maxEpochsRaw = 1): Promise<Record<string, unknown>> {
    this.#ensureCouponTables();
    const maxEpochs = Math.max(1, Math.min(3, Math.floor(Number(maxEpochsRaw) || 1)));
    const sql = this.ctx.storage.sql;
    const meta = sql.exec<{ closed_through: number; word_cursor: number; system_addresses_json: string }>(
      "SELECT closed_through, word_cursor, system_addresses_json FROM miner_coupon_meta WHERE id=1",
    ).toArray()[0];
    const startEpoch = meta ? Number(meta.closed_through) : -1;
    const snapRes = await fetch("https://minepoa.com/api/snapshot", { signal: AbortSignal.timeout(15000) });
    need(snapRes.ok, "ESCROW_NODE_HTTP");
    const poaSnap = (await snapRes.json()) as {
      params?: Record<string, unknown>;
      emissions?: Array<{ epoch: number; url: string; sha256: string }>;
    };
    const sysSet = extractSystemAddresses(poaSnap.params);
    if (meta?.system_addresses_json) {
      try {
        for (const a of JSON.parse(meta.system_addresses_json) as string[]) if (typeof a === "string") sysSet.add(a);
      } catch {}
    }
    const pendingEmissions = (poaSnap.emissions ?? [])
      .filter((em) => Number.isSafeInteger(em.epoch) && em.epoch > startEpoch && typeof em.url === "string" && typeof em.sha256 === "string")
      .sort((a, b) => a.epoch - b.epoch)
      .slice(0, maxEpochs);
    let synced = 0;
    let newlyQualified = 0;
    let closedThrough = startEpoch;
    for (const em of pendingEmissions) {
      const epUrl = em.url.startsWith("/") ? `https://minepoa.com${em.url}` : em.url;
      need(epUrl.startsWith("https://minepoa.com/"), "ESCROW_NODE_REDIRECT");
      const epRes = await fetch(epUrl, { signal: AbortSignal.timeout(25000) });
      need(epRes.ok, "ESCROW_NODE_HTTP");
      const raw = new Uint8Array(await epRes.arrayBuffer());
      const { epoch, rewards } = verifyAndExtractEpochRewards(raw, em.sha256, sysSet);
      need(epoch === em.epoch, "SCHEMA");
      this.ctx.storage.transactionSync(() => {
        for (const [addr, addMicros] of rewards) {
          const prev = sql.exec<{ mined_micros: string; first_epoch: number; last_epoch: number }>(
            "SELECT mined_micros, first_epoch, last_epoch FROM miner_emissions WHERE addr = ?",
            addr,
          ).toArray()[0];
          const nextMicros = BigInt(prev?.mined_micros ?? "0") + addMicros;
          const firstEpoch = prev ? Math.min(Number(prev.first_epoch), epoch) : epoch;
          const lastEpoch = prev ? Math.max(Number(prev.last_epoch), epoch) : epoch;
          sql.exec(
            "INSERT INTO miner_emissions(addr, mined_micros, first_epoch, last_epoch) VALUES (?, ?, ?, ?) ON CONFLICT(addr) DO UPDATE SET mined_micros = excluded.mined_micros, first_epoch = excluded.first_epoch, last_epoch = excluded.last_epoch",
            addr,
            nextMicros.toString(),
            firstEpoch,
            lastEpoch,
          );
          if (isEligibleMinedMicros(nextMicros)) {
            const exists = sql.exec<{ mining_addr: string }>("SELECT mining_addr FROM miner_coupons WHERE mining_addr = ?", addr).toArray()[0];
            if (!exists) {
              sql.exec(
                "INSERT INTO miner_coupons(mining_addr, mined_micros, first_epoch, last_epoch, status) VALUES (?, ?, ?, ?, 'pending')",
                addr,
                nextMicros.toString(),
                firstEpoch,
                lastEpoch,
              );
              newlyQualified++;
            } else {
              sql.exec(
                "UPDATE miner_coupons SET mined_micros = ?, last_epoch = ? WHERE mining_addr = ?",
                nextMicros.toString(),
                lastEpoch,
                addr,
              );
            }
          }
        }
        closedThrough = epoch;
        const nowMs = Date.now();
        sql.exec(
          "INSERT INTO miner_coupon_meta(id, closed_through, word_cursor, last_sync_ms, system_addresses_json) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET closed_through = excluded.closed_through, last_sync_ms = excluded.last_sync_ms, system_addresses_json = excluded.system_addresses_json",
          closedThrough,
          meta ? Number(meta.word_cursor) : 0,
          nowMs,
          JSON.stringify([...sysSet]),
        );
      });
      synced++;
    }
    if (!pendingEmissions.length && meta) {
      sql.exec("UPDATE miner_coupon_meta SET last_sync_ms = ? WHERE id = 1", Date.now());
    }
    return { syncedEpochs: synced, closedThrough, newlyQualified };
  }
  async #maybeAutoSyncCoupons(): Promise<void> {
    const sql = this.ctx.storage.sql;
    if (!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='miner_coupon_meta'").toArray().length) return;
    const meta = sql.exec<{ closed_through: number; last_sync_ms: number }>("SELECT closed_through, last_sync_ms FROM miner_coupon_meta WHERE id=1").toArray()[0];
    if (!meta || Number(meta.closed_through) < 0) return;
    if (Date.now() - Number(meta.last_sync_ms) < 3600_000) return;
    await this.#syncNextEpochs(1);
    const pending = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM miner_coupons WHERE status = 'pending'").one().n);
    if (pending > 0) this.#mintCouponBatch(200);
  }
  /** Authenticated Worker RPC only (ESCROW_ADMIN_TOKEN). */
  async couponAdmin(packetText: string): Promise<RegistryReply> {
    try {
      const value = parseJSON(packetText);
      const v = exact(value, ["action"], ["closedThrough", "systemAddresses", "rows", "limit", "maxEpochs"]);
      switch (v.action) {
        case "status":
          exact(value, ["action"]);
          return { status: 200, jsonText: JSON.stringify(this.couponSummary()) };
        case "provision-root": {
          exact(value, ["action"]);
          const clock = new BootableSystemClock();
          const treasuryKey = this.#treasuryKey();
          const res = provisionCouponRoot(this.engine, clock, treasuryKey);
          this.#ensureCouponTables();
          const meta = this.ctx.storage.sql.exec<{ closed_through: number }>("SELECT closed_through FROM miner_coupon_meta WHERE id=1").toArray()[0];
          const prof = ensureCouponRootProfile(this.engine, clock, treasuryKey, {
            closedThroughEpoch: meta && Number(meta.closed_through) >= 0 ? Number(meta.closed_through) : null,
          });
          if (prof) {
            this.ctx.waitUntil(backupCommittedProfile(this.env, prof.packet, prof.receipt).then(() => undefined, () => undefined));
          }
          if (res || prof) { this.#clearReadCaches(); }
          return { status: 200, jsonText: JSON.stringify({ provisioned: Boolean(res), profileUpdated: Boolean(prof), ...this.couponSummary() }) };
        }
        case "refresh-root-profile": {
          exact(value, ["action"]);
          const clock = new BootableSystemClock();
          this.#ensureCouponTables();
          const meta = this.ctx.storage.sql.exec<{ closed_through: number }>("SELECT closed_through FROM miner_coupon_meta WHERE id=1").toArray()[0];
          const prof = ensureCouponRootProfile(this.engine, clock, this.#treasuryKey(), {
            closedThroughEpoch: meta && Number(meta.closed_through) >= 0 ? Number(meta.closed_through) : null,
            force: true,
          });
          if (prof) {
            this.#clearReadCaches();
            this.ctx.waitUntil(backupCommittedProfile(this.env, prof.packet, prof.receipt).then(() => undefined, () => undefined));
          }
          return { status: 200, jsonText: JSON.stringify({ updated: Boolean(prof), ...this.couponSummary() }) };
        }
        case "seed-emissions": {
          this.#ensureCouponTables();
          const closedThrough = Number(v.closedThrough);
          need(Number.isSafeInteger(closedThrough) && closedThrough >= 0, "SCHEMA");
          need(Array.isArray(v.rows) && v.rows.length <= 256, "SCHEMA");
          const sysArr = Array.isArray(v.systemAddresses)
            ? (v.systemAddresses as unknown[]).filter((x): x is string => typeof x === "string" && x.startsWith("poa1"))
            : [];
          const sysSet = new Set(sysArr);
          const sql = this.ctx.storage.sql;
          let inserted = 0;
          let qualified = 0;
          this.ctx.storage.transactionSync(() => {
            for (const row of v.rows as unknown[]) {
              need(Array.isArray(row) && row.length === 4, "SCHEMA");
              const addr = validPoaAddr(String(row[0] ?? ""));
              need(Boolean(addr), "PRINCIPAL");
              if (sysSet.has(addr!)) continue;
              const microsStr = String(row[1] ?? "");
              need(/^[0-9]{1,30}$/.test(microsStr), "AMOUNT");
              const firstEpoch = Number(row[2]);
              const lastEpoch = Number(row[3]);
              need(Number.isSafeInteger(firstEpoch) && firstEpoch >= 0 && Number.isSafeInteger(lastEpoch) && lastEpoch >= firstEpoch, "SCHEMA");
              sql.exec(
                "INSERT INTO miner_emissions(addr, mined_micros, first_epoch, last_epoch) VALUES (?, ?, ?, ?) ON CONFLICT(addr) DO UPDATE SET mined_micros = excluded.mined_micros, first_epoch = excluded.first_epoch, last_epoch = excluded.last_epoch",
                addr!,
                microsStr,
                firstEpoch,
                lastEpoch,
              );
              inserted++;
              if (isEligibleMinedMicros(BigInt(microsStr))) {
                const existing = sql.exec<{ mining_addr: string }>("SELECT mining_addr FROM miner_coupons WHERE mining_addr = ?", addr!).toArray()[0];
                if (!existing) {
                  sql.exec(
                    "INSERT INTO miner_coupons(mining_addr, mined_micros, first_epoch, last_epoch, status) VALUES (?, ?, ?, ?, 'pending')",
                    addr!,
                    microsStr,
                    firstEpoch,
                    lastEpoch,
                  );
                  qualified++;
                } else {
                  sql.exec(
                    "UPDATE miner_coupons SET mined_micros = ?, last_epoch = ? WHERE mining_addr = ?",
                    microsStr,
                    lastEpoch,
                    addr!,
                  );
                }
              }
            }
            const prevMeta = sql.exec<{ word_cursor: number; closed_through: number; system_addresses_json: string }>(
              "SELECT word_cursor, closed_through, system_addresses_json FROM miner_coupon_meta WHERE id=1",
            ).toArray()[0];
            const mergedSys = new Set<string>(sysArr);
            if (prevMeta?.system_addresses_json) {
              try { for (const a of JSON.parse(prevMeta.system_addresses_json) as string[]) mergedSys.add(a); } catch {}
            }
            const nextClosed = prevMeta ? Math.max(Number(prevMeta.closed_through), closedThrough) : closedThrough;
            sql.exec(
              "INSERT INTO miner_coupon_meta(id, closed_through, word_cursor, last_sync_ms, system_addresses_json) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET closed_through = excluded.closed_through, last_sync_ms = excluded.last_sync_ms, system_addresses_json = excluded.system_addresses_json",
              nextClosed,
              prevMeta ? Number(prevMeta.word_cursor) : 0,
              Date.now(),
              JSON.stringify([...mergedSys]),
            );
          });
          return { status: 200, jsonText: JSON.stringify({ inserted, newlyQualified: qualified, ...this.couponSummary() }) };
        }
        case "sync-next-epoch": {
          const out = await this.#syncNextEpochs(v.maxEpochs);
          return { status: 200, jsonText: JSON.stringify({ ...out, ...this.couponSummary() }) };
        }
        case "mint-batch": {
          const out = this.#mintCouponBatch(v.limit);
          return { status: 200, jsonText: JSON.stringify({ ...out, ...this.couponSummary() }) };
        }
        default:
          need(false, "COMMAND");
      }
    } catch (error) {
      if (error instanceof Fault) {
        return { status: 400, jsonText: JSON.stringify({ code: error.code, accepted: false }) };
      }
      return { status: 500, jsonText: JSON.stringify({ code: "REGISTRY_UNAVAILABLE", accepted: false }) };
    }
  }
  /** Builds /v1/activity directly from zero-clone publicActivityState without parsing or caching 14+ MB /v1/state. */
  activityFeed(opts: ActivityQueryOptions, origin: string): RegistryReply {
    const statePayload = publicActivityState(this.engine);
    let marketItems: unknown[] = [];
    let subnameItems: unknown[] = [];
    if (String(this.env.POA_ESCROW_ENABLED) === "true") {
      try {
        const esc = this.escrow();
        const es = esc.state();
        marketItems = marketView(es, undefined, esc.instantSettlement(), STANDARD_POA_AUCTION_MS);
        subnameItems = subnameView(es, undefined, (l) => esc.isSubListingLive(l));
      } catch {}
    }
    return {
      status: 200,
      jsonText: JSON.stringify(buildActivityFeed(statePayload, marketItems, { ...opts, origin, escrowSubnames: subnameItems })),
    };
  }
  /** Builds a tiny (<2 KB) page/OG preview inside the DO so poadomains-web never downloads /v1/state for HTML/OG pages. */
  pagePreview(kind: string, segment = ""): RegistryReply {
    if (kind !== "site" && kind !== "d" && kind !== "p") {
      return { status: 400, jsonText: JSON.stringify({ code: "QUERY_NOT_ALLOWED", accepted: false }) };
    }
    let escrowData: { market?: readonly unknown[]; subnames?: readonly unknown[] } | null = null;
    if (kind !== "site" && String(this.env.POA_ESCROW_ENABLED) === "true") {
      try {
        const esc = this.escrow();
        const es = esc.state();
        if (kind === "d") {
          let canonical = segment.trim();
          try { if (canonical) canonical = normalizeName(canonical, this.engine.normalizationMode).canonical; } catch {}
          const dot = canonical.indexOf(".");
          const subParent = dot > 0 ? canonical.slice(dot + 1) : canonical;
          escrowData = {
            market: marketView(es, canonical || undefined, esc.instantSettlement(), STANDARD_POA_AUCTION_MS),
            subnames: subParent ? subnameView(es, subParent, (l) => esc.isSubListingLive(l)) : [],
          };
        } else {
          escrowData = {
            market: marketView(es, undefined, esc.instantSettlement(), STANDARD_POA_AUCTION_MS),
            subnames: subnameView(es, undefined, (l) => esc.isSubListingLive(l)),
          };
        }
      } catch {}
    }
    const payload = publicPagePreview(this.engine, kind, segment, escrowData, this.cachedSiteActiveCount);
    if (kind === "site" && typeof payload.activeCount === "number") {
      this.cachedSiteActiveCount = {
        sequence: this.engine.sequence,
        count: payload.activeCount,
        rootCount: typeof payload.rootCount === "number" ? payload.rootCount : undefined,
        subCount: typeof payload.subCount === "number" ? payload.subCount : undefined,
        uniqueOwners: typeof payload.uniqueOwners === "number" ? payload.uniqueOwners : undefined,
        offersCount: typeof payload.offersCount === "number" ? payload.offersCount : undefined,
        auctionsCount: typeof payload.auctionsCount === "number" ? payload.auctionsCount : undefined,
        receiptsCount: typeof payload.receiptsCount === "number" ? payload.receiptsCount : undefined,
      };
    }
    return { status: 200, jsonText: JSON.stringify(payload) };
  }
  /** Fast O(1) active-deed lookup for /v1/media/domain/:name (avoids scanning full history or computing stateHash). */
  domainAvatarDeed(rawName: string, requestId = "registry"): RegistryReply {
    return publicDomainAvatarDeed(this.engine, rawName, requestId);
  }
  /** Fast O(1) primary-domain active-deed lookup for /v1/media/account/:query. */
  accountAvatarDeed(rawQuery: string, requestId = "registry"): RegistryReply {
    return publicAccountAvatarDeed(this.engine, rawQuery, requestId);
  }
  /** Fast single account lookup for GET /v1/accounts/:query and MCP lookup_account. */
  accountLookup(rawQuery: string, includeNames = true, origin?: string, requestId = "registry"): RegistryReply {
    try {
      return { status: 200, jsonText: JSON.stringify(publicAccountLookup(this.engine, rawQuery, { includeNames, origin })) };
    } catch (error) {
      if (error instanceof Fault) {
        const status = error.code === "PUBLIC_RECORD_WITHHELD" ? 409 : 400;
        const r = errorReply(status, { code: error.code, accepted: false }, requestId);
        return { status: r.status, jsonText: JSON.stringify(r.body) };
      }
      throw new Error("REGISTRY_UNAVAILABLE");
    }
  }
  /** Single-pass batch account lookup (1..50 principals or domain names) for GET /v1/accounts?q=... and MCP lookup_account. */
  accountLookupBatch(rawQueries: string[], includeNames = true, maxNames?: number, origin?: string, requestId = "registry"): RegistryReply {
    try {
      return { status: 200, jsonText: JSON.stringify(publicAccountLookupBatch(this.engine, rawQueries, { includeNames, maxNames, origin })) };
    } catch (error) {
      if (error instanceof Fault) {
        const status = error.code === "PUBLIC_RECORD_WITHHELD" ? 409 : 400;
        const r = errorReply(status, { code: error.code, accepted: false }, requestId);
        return { status: r.status, jsonText: JSON.stringify(r.body) };
      }
      throw new Error("REGISTRY_UNAVAILABLE");
    }
  }
  /** Fast in-DO owner profile lookup for MCP get_owner_profile (avoids 18+ MB /v1/state RPC). */
  ownerProfile(rawOwnerOrName: string, requestId = "registry"): RegistryReply {
    try {
      return { status: 200, jsonText: JSON.stringify(publicOwnerProfile(this.engine, rawOwnerOrName)) };
    } catch (error) {
      if (error instanceof Fault) {
        const status = error.code === "PUBLIC_RECORD_WITHHELD" ? 409 : 400;
        const r = errorReply(status, { code: error.code, accepted: false }, requestId);
        return { status: r.status, jsonText: JSON.stringify(r.body) };
      }
      throw new Error("REGISTRY_UNAVAILABLE");
    }
  }
  /**
   * Backpressure-driven HTTP streaming interface on the Durable Object for large read-only endpoints.
   * Streams /v1/state and /v1/ui-state in ~64 KB UTF-8 chunks without holding 28+ MB of permanent
   * cached buffers in DO RAM or hitting Cloudflare Workers RPC's 32 MiB return-value ceiling.
   */
  async fetch(request: Request): Promise<Response> {
    const e = this.engine;
    const u = new URL(request.url);
    const requestId = request.headers.get("x-request-id") || "registry";
    const jsonBytesResponse = (status: number, bytes: Uint8Array, method: string) =>
      new Response(method === "HEAD" ? null : (bytes as BodyInit), {
        status,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(bytes.byteLength),
        },
      });
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonBytesResponse(405, UTF8_ENC.encode(JSON.stringify({ code: "METHOD_NOT_ALLOWED", accepted: false })), request.method);
      }
      if (u.pathname === "/v1/state") {
        if (u.search === "") {
          return streamPublicStateResponse(e, request.method);
        }
        const reply = publicRegistryRoute(
          e,
          { method: "GET", path: "/v1/state", query: Object.fromEntries(u.searchParams), requestId },
          {
            health: { livePoA: false, principals: this.principals },
            capabilities: {
              publicExplorerUrl: this.env.PUBLIC_EXPLORER_URL,
              escrow: { enabled: String(this.env.POA_ESCROW_ENABLED) === "true", capabilities: "/v1/escrow/capabilities" },
            },
            beforeSubmit: (packet) => need(!this.escrowTitleLocked(packet), "ESCROW_TITLE_RESERVED"),
          },
        );
        return jsonBytesResponse(reply.status, UTF8_ENC.encode(reply.jsonText), request.method);
      }
      if (u.pathname === "/v1/ui-state") {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        return streamPublicUiStateResponse(e, request.method);
      }
      if (u.pathname === "/v1/stats") {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        const escrowAddress = validPoaAddr(this.env.POA_ESCROW_ADDRESS);
        if (
          !this.cachedStats ||
          this.cachedStats.sequence !== e.sequence ||
          this.cachedStats.escrowAddress !== escrowAddress
        ) {
          this.cachedStats = {
            sequence: e.sequence,
            escrowAddress,
            base: buildPublicRegistryStatsBase(e, { escrowAddress, treasuryAddress: e.config.treasury }),
          };
        }
        const allUsers = new Set(this.cachedStats.base.registryUsers);
        let marketParticipantsIncluded = false;
        if (String(this.env.POA_ESCROW_ENABLED) === "true") {
          try {
            const es = this.escrow().peekState();
            for (const a of Object.values(es.auctions)) {
              if (a.seller) allUsers.add(a.seller);
              if (a.high?.payer) allUsers.add(a.high.payer);
            }
            marketParticipantsIncluded = true;
          } catch {}
        }
        const payload = {
          ...this.cachedStats.base.payload,
          observedServerTime: e.observedTime(),
          uniqueUsers: allUsers.size,
          marketParticipantsIncluded,
        };
        return jsonBytesResponse(200, UTF8_ENC.encode(JSON.stringify(payload)), request.method);
      }
      if (u.pathname === "/v1/sitemap-names") {
        need(u.search === "", "QUERY_NOT_ALLOWED");
        if (!this.cachedSitemapNames || this.cachedSitemapNames.sequence !== e.sequence) {
          this.cachedSitemapNames = {
            sequence: e.sequence,
            body: UTF8_ENC.encode(JSON.stringify(publicSitemapNames(e))),
          };
        }
        return jsonBytesResponse(200, this.cachedSitemapNames.body, request.method);
      }
      const subMatch = /^\/v1\/names\/([^/]+)\/subdomains$/.exec(u.pathname);
      if (subMatch) {
        const keys = [...u.searchParams.keys()];
        need(new Set(keys).size === keys.length, "DUPLICATE_QUERY");
        const reply = publicSubdomainsPage(e, subMatch[1]!, Object.fromEntries(u.searchParams), requestId);
        return jsonBytesResponse(reply.status, UTF8_ENC.encode(reply.jsonText), request.method);
      }
      return jsonBytesResponse(404, UTF8_ENC.encode(JSON.stringify({ code: "NOT_FOUND", accepted: false })), request.method);
    } catch (error) {
      if (error instanceof Fault) {
        const r = errorReply(400, { code: error.code, accepted: false }, requestId);
        return jsonBytesResponse(r.status, UTF8_ENC.encode(JSON.stringify(r.body)), requestId);
      }
      console.error(
        JSON.stringify({
          event: "registry-do-fetch-error",
          path: u.pathname,
          requestId,
          code: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
        }),
      );
      this.ctx.abort("Registry internal failure; restart and query receipt");
      const r = errorReply(503, { code: "REGISTRY_UNAVAILABLE", accepted: false }, requestId);
      return jsonBytesResponse(r.status, UTF8_ENC.encode(JSON.stringify(r.body)), request.method);
    }
  }
  // RPC only; the public Worker bounds/validates HTTP before invoking this method.
  // No await between reading registry state and synchronously appending a commit.
  handle(call: RegistryCall): RegistryReply {
    const e = this.engine;
    const seqBefore = e.sequence;
    try {
      const reply = publicRegistryRoute(e, call, {
        health: { livePoA: false, principals: this.principals },
        capabilities: { publicExplorerUrl: this.env.PUBLIC_EXPLORER_URL, escrow: {enabled:String(this.env.POA_ESCROW_ENABLED)==="true",capabilities:"/v1/escrow/capabilities"} },
        // Scope title/nonce reservation to domains currently in escrow (and settling seller nonces).
        beforeSubmit: (packet) => need(!this.escrowTitleLocked(packet), "ESCROW_TITLE_RESERVED"),
      });
      if (e.sequence !== seqBefore) this.#clearReadCaches();
      if (call.method === "POST" && call.path === "/v1/intents" && reply.status === 200 && String(this.env.POA_ESCROW_ENABLED) === "true") {
        try {
          const parsed = JSON.parse(reply.jsonText) as { status?: string; result?: { deedId?: string } };
          if (parsed.status === "succeeded" && typeof parsed.result?.deedId === "string") {
            const deedName = e.peekDeed(parsed.result.deedId)?.name;
            if (deedName) {
              const esc = this.escrow();
              const closed = esc.closeStaleSubListings(deedName);
              if (closed.length > 0) {
                console.log(JSON.stringify({ event: "escrow-stale-sub-cleanup", source: "intent", closedCount: closed.length }));
              } else if (esc.hasStaleSubListings(deedName)) {
                const reason = esc.state().halt ? "ESCROW_HALTED" : "ESCROW_JOURNAL_CAPACITY";
                console.error(JSON.stringify({ event: "escrow-stale-sub-cleanup-skipped", source: "intent", code: reason }));
                this.#scheduleStaleSubRetry(60000);
              }
            }
          }
        } catch (cleanupErr) {
          /* Never abort an already-committed registry intent if escrow auto-cleanup is unavailable */
          const code = cleanupErr instanceof Error ? cleanupErr.message.slice(0, 64) : "UNKNOWN";
          console.error(JSON.stringify({ event: "escrow-stale-sub-cleanup-skipped", source: "intent", code }));
          this.#scheduleStaleSubRetry(15000);
        }
      }
      return reply;
    } catch (error) {
      if (error instanceof Fault) {
        if (error.code === "DURABILITY_UNKNOWN_RESTART_AND_QUERY") {
          this.ctx.abort("Registry storage failure; restart and query receipt");
          throw new Error("DURABILITY_UNKNOWN_RESTART_AND_QUERY");
        }
        return { status: 400, jsonText: JSON.stringify({ code: error.code, accepted: false }) };
      }
      // Unknown internal/storage failure must discard in-memory state. No details/keys are logged.
      this.ctx.abort("Registry internal failure; restart and query receipt");
      throw new Error("REGISTRY_UNAVAILABLE");
    }
  }
}
