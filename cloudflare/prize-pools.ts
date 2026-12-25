/**
 * Dedicated SQLite ledger & HTTP boundary for Daily / Weekly Leaderboard Prize Pools.
 *
 * Keeps pinned cloudflare/escrow.ts (POA_ESCROW_ENGINE_SHA256) and domain-sale escrow funds
 * completely untouched by isolating prize-pool deposits, rollovers, and payouts in dedicated
 * SQLite tables and an optional dedicated POA_PRIZE_POOL_ADDRESS / POA_PRIZE_POOL_KEY wallet.
 *
 * Reuses escrow-codec.ts (verifyCommand, verifyTransfer, WorkerSecretSigner, exact integer micros)
 * and escrow-network.ts (PoaHttpNetwork) for cryptographic command & on-chain verification.
 */
import { exact, Fault, need, parseJSON } from "../src/core.js";
import {
  computePrizeLeaderboard,
  extractSettledSaleEvents,
  type ExtractSaleEventsInput,
  formatPoaMicros6,
  nextPeriodBounds,
  parseDirectPrizeMemo,
  parsePeriodId,
  parsePoaMicrosStrict,
  periodBoundsForKind,
  PRIZE_BOARDS,
  PRIZE_CATEGORIES,
  PRIZE_DIRECT_MEMO_EXAMPLE,
  PRIZE_DIRECT_MEMO_FORMAT,
  PRIZE_INTENT_MEMO_FORMAT,
  PRIZE_MEMO_MAX_BYTES,
  PRIZE_MIN_CONTRIBUTION,
  PRIZE_MIN_CONTRIBUTION_MICROS,
  PRIZE_PERIOD_KINDS,
  PRIZE_SETTLE_GRACE_MS,
  sanitizeSponsorLabel,
  splitPodiumMicros,
  type PrizeBoard,
  type PrizeCategory,
  type PrizePeriodKind,
} from "../src/prize-pools.js";
import {
  address,
  CHAIN,
  decimal,
  digest,
  micros,
  txid,
  verifyCommand,
  verifyTransfer,
  WorkerSecretSigner,
  type Signer,
  type Transfer,
} from "./escrow-codec.js";
import type { Network } from "./escrow.js";
import { sanitizeErrorForLog, type SanitizedErrorLog } from "./escrow-http.js";
import { poascanAddressUrl } from "./treasury.js";

const POASCAN_TX_URL = (id: string) => `https://poascan.io/tx/${encodeURIComponent(id)}`;
const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_BODY_BYTES = 65_536;
const INTENT_TTL_MS = 24 * 60 * 60 * 1000;
const PRIZE_FINAL_ATTESTATIONS = 5;
const SWEEP_INTERVAL_MS = 30_000;
const MAX_SWEEP_LOOKUPS = 8;
const SWEEP_SKIP_MAX = 256;
const KNOWN_CODE_RE = /^(?:(?:Fault|Error):\s*)?((?:PRIZE|ESCROW)_[A-Z0-9_]+|BODY_TOO_LARGE|METHOD_NOT_ALLOWED|DUPLICATE_QUERY|QUERY_NOT_ALLOWED|ORIGIN|CONTENT_TYPE|EMPTY_BODY|INVALID_JSON)\b/;
const PERMANENT_SWEEP_CODES = new Set([
  "PRIZE_TX_MEMO",
  "PRIZE_TX_RECIPIENT",
  "PRIZE_TX_SENDER",
  "PRIZE_TX_AMOUNT",
  "PRIZE_MIN_CONTRIBUTION",
  "PRIZE_INTENT_NOT_FOUND",
  "PRIZE_TX_ALREADY_CREDITED",
  "ESCROW_SIGNATURE",
  "ESCROW_AMOUNT",
  "ESCROW_CHAIN",
  "ESCROW_ADDRESS",
  "ESCROW_PARENTS",
]);
const CLAIM_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const LIVE_READ_HEADERS = {
  ...CLAIM_HEADERS,
  "access-control-allow-origin": "*",
};

/** Extracts known PRIZE_* / ESCROW_* / HTTP error codes even after DO RPC strips Fault prototypes. */
export function parsePrizeErrorCode(e: unknown): string {
  if (e instanceof Fault) return e.code;
  if (e && typeof e === "object") {
    const rec = e as { code?: unknown; message?: unknown };
    if (typeof rec.code === "string") {
      const m = KNOWN_CODE_RE.exec(rec.code.trim());
      if (m) return m[1]!;
    }
    if (typeof rec.message === "string") {
      const m = KNOWN_CODE_RE.exec(rec.message.trim());
      if (m) return m[1]!;
    }
  }
  return "PRIZE_UNAVAILABLE";
}
const READ_HEADERS = {
  "cache-control": "public, max-age=10, stale-while-revalidate=30",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "access-control-allow-origin": "*",
};

export interface PrizePoolSql {
  exec<T extends Record<string, any> = Record<string, any>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[]; one(): T };
}

export interface PrizePoolHttpErrorInfo extends SanitizedErrorLog {
  part: string;
  status: number;
  code: string;
  dispatched: boolean;
  readingRpc: boolean;
  retried: boolean;
}

export interface PrizePoolHttpOptions {
  onError?: (info: PrizePoolHttpErrorInfo) => void;
  retryDelayMs?: number;
}

const DO_RESET_ERROR_RE = /exceeded its memory limit|durable object.{0,24}reset|network connection lost|internal error;\s*reference/i;

/** Returns true only for Cloudflare Durable Object isolate resets / dropped RPC connections. */
export function isTransientDoResetError(e: unknown): boolean {
  const msg = e instanceof Error
    ? e.message
    : (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string"
      ? (e as { message: string }).message
      : "");
  return DO_RESET_ERROR_RE.test(msg);
}

export interface PrizePoolConfig {
  registryId: string;
  depositAddress: string | null;
  signer: Signer | null;
  network: Network | null;
  excludedAddresses: () => string[];
  loadEvents: () => ExtractSaleEventsInput;
  eventsVersion?: () => string;
  now?: () => number;
}

export interface PrizePoolEnv {
  PUBLIC_EXPLORER_URL: string;
  POA_PRIZE_POOL_ADDRESS?: string;
  POA_PRIZE_POOL_KEY?: string;
  POA_API_TOKEN?: string;
}

export interface PrizePoolRpc {
  prizePoolsRead(path: string, query: Record<string, string>): Promise<unknown>;
  prizePoolsCommand(packet: string, endpoint: string): Promise<unknown>;
}

type IntentRow = {
  intent_id: string;
  actor: string;
  req_key?: string;
  period_id: string;
  period_kind: string;
  amount_micros: string;
  board: string;
  category: string;
  target_rank: string;
  sponsor_label: string;
  memo: string;
  status: string;
  txid: string | null;
  created_at: number;
  expires_at: number;
};

type ContributionRow = {
  id: string;
  intent_id: string;
  txid: string;
  period_id: string;
  period_kind: string;
  contributor: string;
  amount_micros: string;
  board: string;
  category: string;
  target_rank: string;
  sponsor_label: string;
  height: number;
  created_at: number;
};

type PeriodRow = {
  period_id: string;
  period_kind: string;
  starts_at: number;
  ends_at: number;
  rollover_in_micros: string;
  rollover_out_micros: string;
  status: string;
  settled_at: number | null;
};

type ClaimRow = {
  claim_id: string;
  period_id: string;
  period_kind: string;
  board: string;
  category: string;
  rank: number;
  winner: string;
  amount_micros: string;
  bonus_label: string;
  status: string;
  txid: string | null;
  claimed_at: number | null;
  paid_at: number | null;
  created_at: number;
};

function validBoard(v: unknown): PrizeBoard {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "buyers";
  need((PRIZE_BOARDS as readonly string[]).includes(s), "PRIZE_BOARD");
  return s as PrizeBoard;
}

function validCategory(v: unknown): PrizeCategory {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "all";
  need((PRIZE_CATEGORIES as readonly string[]).includes(s), "PRIZE_CATEGORY");
  return s as PrizeCategory;
}

function validPeriodKind(v: unknown): PrizePeriodKind {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  need((PRIZE_PERIOD_KINDS as readonly string[]).includes(s), "PRIZE_PERIOD");
  return s as PrizePeriodKind;
}

function validTargetRank(v: unknown): "split" | "1" | "2" | "3" {
  if (v === undefined || v === null || v === "" || v === "split") return "split";
  const s = String(v);
  need(s === "1" || s === "2" || s === "3", "PRIZE_RANK");
  return s;
}

function serializeBoardEntries(entries: ReturnType<typeof computePrizeLeaderboard>["buyers"]) {
  return entries.slice(0, 15).map((e) => ({
    owner: e.owner,
    count: e.count,
    mintCount: e.mintCount,
    marketCount: e.marketCount,
    amount: e.amount,
    avg: e.avg,
    topName: e.topName,
    topAmount: e.topAmount,
    lastTxAt: e.lastTxAt,
  }));
}

type SerializedLeaderboard = {
  salesCount: number;
  totalVolume: string;
  excludedSelfCount: number;
  excludedProtocolCount: number;
  excludedRoundTripCount: number;
  buyers: ReturnType<typeof serializeBoardEntries>;
  sellers: ReturnType<typeof serializeBoardEntries>;
  combined: ReturnType<typeof serializeBoardEntries>;
  categories: Array<Omit<ReturnType<typeof computePrizeLeaderboard>["categories"][number], "volumeMicros"> & { volumeMicros: undefined }>;
};

function serializeLeaderboardView(lb: ReturnType<typeof computePrizeLeaderboard>): SerializedLeaderboard {
  return {
    salesCount: lb.salesCount,
    totalVolume: lb.totalVolume,
    excludedSelfCount: lb.excludedSelfCount,
    excludedProtocolCount: lb.excludedProtocolCount,
    excludedRoundTripCount: lb.excludedRoundTripCount,
    buyers: serializeBoardEntries(lb.buyers),
    sellers: serializeBoardEntries(lb.sellers),
    combined: serializeBoardEntries(lb.combined),
    categories: lb.categories.map((c) => ({ ...c, volumeMicros: undefined })),
  };
}

export class PrizePoolService {
  private readonly now: () => number;
  private lastSweepAt = 0;
  private sweepInFlight = false;
  private readonly sweepSkip = new Set<string>();
  private cachedLeaderboards?: {
    version: string;
    dayKey: string;
    byCategory: Map<PrizeCategory, { daily: SerializedLeaderboard; weekly: SerializedLeaderboard; all: SerializedLeaderboard }>;
  };
  constructor(private readonly sql: PrizePoolSql, private readonly cfg: PrizePoolConfig) {
    this.now = cfg.now ?? Date.now;
    this.ensureSchema();
  }

  private rememberSweepSkip(id: string): void {
    if (this.sweepSkip.size >= SWEEP_SKIP_MAX) {
      const first = this.sweepSkip.values().next().value;
      if (first) this.sweepSkip.delete(first);
    }
    this.sweepSkip.add(id);
  }

  private discoveryMeta(configured: boolean, payoutsEnabled: boolean) {
    const disabledReason = !configured
      ? "POA_PRIZE_POOL_ADDRESS is not configured on this server yet."
      : !this.cfg.network
        ? "Prize pool network verifier is unavailable."
        : null;
    return {
      registryId: this.cfg.registryId,
      chainId: CHAIN,
      configured,
      depositsEnabled: configured && Boolean(this.cfg.network),
      payoutsEnabled,
      disabledReason,
      commandDomain: "poa-domains.escrow.v1",
      expiresUnit: "unix_ms",
      memoFormat: PRIZE_INTENT_MEMO_FORMAT,
      directMemoFormat: PRIZE_DIRECT_MEMO_FORMAT,
      directMemoExample: PRIZE_DIRECT_MEMO_EXAMPLE,
      memoMaxBytes: PRIZE_MEMO_MAX_BYTES,
      detectRequired: false,
      endpoints: {
        intent: "/v1/prize-pools/intent",
        intentStatus: "/v1/prize-pools/intent?id=<intentId>",
        check: "/v1/prize-pools/check?txid=<txid>",
        detect: "/v1/prize-pools/detect",
        claim: "/v1/prize-pools/claim",
      },
    };
  }

  private formatContributionResult(row: ContributionRow, alreadyCredited: boolean) {
    const isDirect = row.intent_id.startsWith("direct:");
    return {
      mode: isDirect ? "direct" : "intent",
      intent: isDirect ? null : row.intent_id,
      contributionId: row.id,
      status: "CREDITED",
      ...(alreadyCredited ? { alreadyCredited: true } : {}),
      txid: row.txid,
      contributor: row.contributor,
      periodId: row.period_id,
      periodKind: row.period_kind,
      board: row.board,
      category: row.category,
      rank: row.target_rank,
      label: row.sponsor_label,
      amount: formatPoaMicros6(BigInt(row.amount_micros)),
      poascanUrl: POASCAN_TX_URL(row.txid),
    };
  }

  private formatIntentStatus(row: IntentRow) {
    return {
      intent: row.intent_id,
      depositAddress: this.cfg.depositAddress,
      periodId: row.period_id,
      periodKind: row.period_kind,
      amount: formatPoaMicros6(BigInt(row.amount_micros)),
      memo: row.memo,
      board: row.board,
      category: row.category,
      rank: row.target_rank,
      label: row.sponsor_label,
      status: row.status,
      txid: row.txid ?? null,
      poascanUrl: row.txid ? POASCAN_TX_URL(row.txid) : null,
      expiresAt: row.expires_at,
      expiresUnit: "unix_ms",
    };
  }

  private creditObservedContribution(
    txId: string,
    obs: Awaited<ReturnType<Network["lookup"]>>,
    opts: { intent?: IntentRow; expectedActor?: string; allowDirect?: boolean; allowIdempotentSame?: boolean },
    nowMs: number,
  ) {
    const existing = this.sql.exec<ContributionRow>(
      "SELECT * FROM prize_pool_contributions WHERE txid = ?",
      txId,
    ).toArray()[0];
    if (existing) {
      if (opts.allowIdempotentSame && (!opts.intent || existing.intent_id === opts.intent.intent_id)) {
        return this.formatContributionResult(existing, true);
      }
      need(false, "PRIZE_TX_ALREADY_CREDITED");
    }

    const hasAnchoredCheckpoint = Boolean(
      obs?.checkpoint?.anchored === true &&
        obs.checkpoint.quorum === PRIZE_FINAL_ATTESTATIONS &&
        Number.isSafeInteger(obs.checkpoint.height) &&
        obs.checkpoint.height >= 0 &&
        HEX64_RE.test(obs.checkpoint.root),
    );
    const hasPeerFinality = Boolean(
      obs && Number.isSafeInteger(obs.attestations) && obs.attestations >= PRIZE_FINAL_ATTESTATIONS,
    );
    need(
      Boolean(
        obs &&
          obs.valid === true &&
          obs.chain === CHAIN &&
          obs.body &&
          (hasPeerFinality || hasAnchoredCheckpoint),
      ),
      "PRIZE_TX_NOT_FINAL",
    );
    const body = obs!.body;
    verifyTransfer(body, CHAIN);
    need(obs!.id === txId && txid(body) === txId, "ESCROW_TX_BINDING");
    need(body.to === this.cfg.depositAddress, "PRIZE_TX_RECIPIENT");
    const paidMicros = parsePoaMicrosStrict(body.amount);
    const observedHeight = hasAnchoredCheckpoint ? obs!.checkpoint!.height : 0;

    let intentRow = opts.intent ?? null;
    if (!intentRow && typeof body.memo === "string" && body.memo.startsWith("poa-prize:")) {
      const refId = body.memo.slice("poa-prize:".length);
      need(HEX64_RE.test(refId), "PRIZE_TX_MEMO");
      const found = this.sql.exec<IntentRow>(
        "SELECT * FROM prize_pool_intents WHERE intent_id = ?",
        refId,
      ).toArray()[0];
      need(Boolean(found), "PRIZE_INTENT_NOT_FOUND");
      intentRow = found!;
    }

    if (intentRow) {
      const latestIntent = this.sql.exec<IntentRow>(
        "SELECT * FROM prize_pool_intents WHERE intent_id = ?",
        intentRow.intent_id,
      ).toArray()[0];
      need(Boolean(latestIntent), "PRIZE_INTENT_NOT_FOUND");
      if (latestIntent!.status === "CREDITED") {
        if (opts.allowIdempotentSame && latestIntent!.txid === txId) {
          const hit = this.sql.exec<ContributionRow>(
            "SELECT * FROM prize_pool_contributions WHERE txid = ?",
            txId,
          ).toArray()[0];
          if (hit) return this.formatContributionResult(hit, true);
        }
        need(false, "PRIZE_TX_ALREADY_CREDITED");
      }
      const actor = opts.expectedActor ?? latestIntent!.actor;
      need(body.from === actor && body.from === latestIntent!.actor, "PRIZE_TX_SENDER");
      need(body.memo === latestIntent!.memo, "PRIZE_TX_MEMO");
      need(paidMicros !== null && paidMicros === BigInt(latestIntent!.amount_micros), "PRIZE_TX_AMOUNT");

      const pRow = this.ensurePeriodRow(latestIntent!.period_id);
      const targetPeriod = pRow.status === "OPEN"
        ? latestIntent!.period_id
        : periodBoundsForKind(latestIntent!.period_kind as PrizePeriodKind, nowMs).periodId;
      this.ensurePeriodRow(targetPeriod);

      const contribId = digest({ intentId: latestIntent!.intent_id, txId });
      this.sql.exec(
        "INSERT INTO prize_pool_contributions (id, intent_id, txid, period_id, period_kind, contributor, amount_micros, board, category, target_rank, sponsor_label, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        contribId,
        latestIntent!.intent_id,
        txId,
        targetPeriod,
        latestIntent!.period_kind,
        body.from,
        paidMicros!.toString(),
        latestIntent!.board,
        latestIntent!.category,
        latestIntent!.target_rank,
        latestIntent!.sponsor_label,
        observedHeight,
        nowMs,
      );
      this.sql.exec(
        "UPDATE prize_pool_intents SET status = 'CREDITED', txid = ? WHERE intent_id = ?",
        txId,
        latestIntent!.intent_id,
      );
      return {
        mode: "intent",
        intent: latestIntent!.intent_id,
        contributionId: contribId,
        status: "CREDITED",
        txid: txId,
        contributor: body.from,
        periodId: targetPeriod,
        periodKind: latestIntent!.period_kind,
        board: latestIntent!.board,
        category: latestIntent!.category,
        rank: latestIntent!.target_rank,
        label: latestIntent!.sponsor_label,
        amount: formatPoaMicros6(paidMicros!),
        poascanUrl: POASCAN_TX_URL(txId),
      };
    }

    need(Boolean(opts.allowDirect), "PRIZE_TX_MEMO");
    const direct = parseDirectPrizeMemo(body.memo);
    need(direct !== null, "PRIZE_TX_MEMO");
    need(paidMicros !== null && paidMicros >= PRIZE_MIN_CONTRIBUTION_MICROS, "PRIZE_MIN_CONTRIBUTION");
    const targetPeriod = periodBoundsForKind(direct!.periodKind, nowMs).periodId;
    this.ensurePeriodRow(targetPeriod);
    const contribId = digest({ mode: "direct", txId });
    this.sql.exec(
      "INSERT INTO prize_pool_contributions (id, intent_id, txid, period_id, period_kind, contributor, amount_micros, board, category, target_rank, sponsor_label, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      contribId,
      `direct:${txId}`,
      txId,
      targetPeriod,
      direct!.periodKind,
      body.from,
      paidMicros!.toString(),
      direct!.board,
      direct!.category,
      direct!.rank,
      direct!.label,
      observedHeight,
      nowMs,
    );
    return {
      mode: "direct",
      intent: null,
      contributionId: contribId,
      status: "CREDITED",
      txid: txId,
      contributor: body.from,
      periodId: targetPeriod,
      periodKind: direct!.periodKind,
      board: direct!.board,
      category: direct!.category,
      rank: direct!.rank,
      label: direct!.label,
      amount: formatPoaMicros6(paidMicros!),
      poascanUrl: POASCAN_TX_URL(txId),
    };
  }

  /** Best-effort throttled incoming sweep to auto-credit finalized intent & direct-memo transfers. */
  async sweepIncoming(nowMs = this.now(), force = false): Promise<number> {
    if (!this.cfg.depositAddress || !this.cfg.network?.incoming) return 0;
    if (this.sweepInFlight) return 0;
    if (!force && this.lastSweepAt > 0 && nowMs - this.lastSweepAt < SWEEP_INTERVAL_MS) return 0;
    this.sweepInFlight = true;
    this.lastSweepAt = nowMs;
    let credited = 0;
    try {
      const incomingIds = await this.cfg.network.incoming(this.cfg.depositAddress);
      let checked = 0;
      for (const txId of incomingIds) {
        if (checked >= MAX_SWEEP_LOOKUPS) break;
        if (!HEX64_RE.test(txId) || this.sweepSkip.has(txId)) continue;
        const dup = this.sql.exec<{ id: string }>(
          "SELECT id FROM prize_pool_contributions WHERE txid = ?",
          txId,
        ).toArray()[0];
        if (dup) continue;
        checked++;
        try {
          const obs = await this.cfg.network.lookup(txId);
          if (!obs) continue;
          this.creditObservedContribution(txId, obs, { allowDirect: true, allowIdempotentSame: true }, this.now());
          credited++;
        } catch (err) {
          const code = parsePrizeErrorCode(err);
          if (PERMANENT_SWEEP_CODES.has(code)) this.rememberSweepSkip(txId);
        }
      }
    } catch {
      // Best-effort only: never fail leaderboard reads if upstream explorer is unavailable.
    } finally {
      this.sweepInFlight = false;
    }
    return credited;
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS prize_pool_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prize_pool_intents (
        intent_id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        req_key TEXT NOT NULL,
        period_id TEXT NOT NULL,
        period_kind TEXT NOT NULL,
        amount_micros TEXT NOT NULL,
        board TEXT NOT NULL,
        category TEXT NOT NULL,
        target_rank TEXT NOT NULL,
        sponsor_label TEXT NOT NULL,
        memo TEXT NOT NULL,
        status TEXT NOT NULL,
        txid TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        UNIQUE(actor, req_key)
      );
      CREATE TABLE IF NOT EXISTS prize_pool_contributions (
        id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL,
        txid TEXT NOT NULL UNIQUE,
        period_id TEXT NOT NULL,
        period_kind TEXT NOT NULL,
        contributor TEXT NOT NULL,
        amount_micros TEXT NOT NULL,
        board TEXT NOT NULL,
        category TEXT NOT NULL,
        target_rank TEXT NOT NULL,
        sponsor_label TEXT NOT NULL,
        height INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prize_pool_periods (
        period_id TEXT PRIMARY KEY,
        period_kind TEXT NOT NULL,
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        rollover_in_micros TEXT NOT NULL DEFAULT '0',
        rollover_out_micros TEXT NOT NULL DEFAULT '0',
        status TEXT NOT NULL DEFAULT 'OPEN',
        settled_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS prize_pool_claims (
        claim_id TEXT PRIMARY KEY,
        period_id TEXT NOT NULL,
        period_kind TEXT NOT NULL,
        board TEXT NOT NULL,
        category TEXT NOT NULL,
        rank INTEGER NOT NULL,
        winner TEXT NOT NULL,
        amount_micros TEXT NOT NULL,
        bonus_label TEXT NOT NULL,
        status TEXT NOT NULL,
        txid TEXT,
        claimed_at INTEGER,
        paid_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private getMeta(key: string): string | null {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM prize_pool_meta WHERE key = ?", key).toArray()[0];
    return row ? row.value : null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT OR REPLACE INTO prize_pool_meta (key, value) VALUES (?, ?)", key, value);
  }

  private ensurePeriodRow(periodId: string): PeriodRow {
    const parsed = parsePeriodId(periodId);
    need(parsed !== null, "PRIZE_PERIOD");
    this.sql.exec(
      "INSERT OR IGNORE INTO prize_pool_periods (period_id, period_kind, starts_at, ends_at, rollover_in_micros, rollover_out_micros, status) VALUES (?, ?, ?, ?, '0', '0', 'OPEN')",
      parsed!.periodId,
      parsed!.kind,
      parsed!.startsAt,
      parsed!.endsAt,
    );
    return this.sql.exec<PeriodRow>("SELECT * FROM prize_pool_periods WHERE period_id = ?", parsed!.periodId).one();
  }

  private poolTotals(periodId: string): {
    rolloverIn: bigint;
    contributed: bigint;
    communityTotal: bigint;
    namedBonuses: bigint;
    grandTotal: bigint;
    contributions: ContributionRow[];
  } {
    const pRow = this.sql.exec<PeriodRow>("SELECT * FROM prize_pool_periods WHERE period_id = ?", periodId).toArray()[0];
    const rolloverIn = pRow ? BigInt(pRow.rollover_in_micros) : 0n;
    const contributions = this.sql.exec<ContributionRow>(
      "SELECT * FROM prize_pool_contributions WHERE period_id = ? ORDER BY created_at DESC LIMIT 200",
      periodId,
    ).toArray();
    let contributed = 0n;
    let namedBonuses = 0n;
    for (const c of contributions) {
      const amt = BigInt(c.amount_micros);
      contributed += amt;
      if (c.target_rank !== "split" || c.category !== "all" || c.board !== "buyers") {
        namedBonuses += amt;
      }
    }
    const communityTotal = rolloverIn + (contributed - namedBonuses);
    return {
      rolloverIn,
      contributed,
      communityTotal,
      namedBonuses,
      grandTotal: rolloverIn + contributed,
      contributions,
    };
  }

  /** Idempotently closes any OPEN periods whose UTC window + grace period has elapsed. */
  settleExpiredPeriods(nowMs = this.now()): number {
    const due = this.sql.exec<PeriodRow>(
      "SELECT * FROM prize_pool_periods WHERE status = 'OPEN' AND ends_at + ? <= ? ORDER BY ends_at ASC",
      PRIZE_SETTLE_GRACE_MS,
      nowMs,
    ).toArray();
    if (!due.length) return 0;

    const events = extractSettledSaleEvents(this.cfg.loadEvents());
    const excluded = this.cfg.excludedAddresses();
    let settledCount = 0;

    for (const row of due) {
      const parsed = parsePeriodId(row.period_id);
      if (!parsed) continue;
      const totals = this.poolTotals(row.period_id);
      const lbCache = new Map<string, ReturnType<typeof computePrizeLeaderboard>>();
      const getLb = (cat: PrizeCategory) => {
        let hit = lbCache.get(cat);
        if (!hit) {
          hit = computePrizeLeaderboard(events, {
            window: parsed.kind,
            period: parsed,
            category: cat,
            excludedAddresses: excluded,
            nowMs,
          });
          lbCache.set(cat, hit);
        }
        return hit;
      };

      let rolloverOut = 0n;
      const insertClaim = (
        board: PrizeBoard,
        category: PrizeCategory,
        rank: 1 | 2 | 3,
        winner: string,
        amountMicros: bigint,
        bonusLabel: string,
        keyTag: string,
      ) => {
        if (amountMicros <= 0n) return;
        const claimId = digest({ p: row.period_id, board, category, rank, winner, keyTag });
        this.sql.exec(
          "INSERT OR IGNORE INTO prize_pool_claims (claim_id, period_id, period_kind, board, category, rank, winner, amount_micros, bonus_label, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLAIMABLE', ?)",
          claimId,
          row.period_id,
          parsed.kind,
          board,
          category,
          rank,
          winner,
          amountMicros.toString(),
          bonusLabel,
          nowMs,
        );
      };

      // 1. Main community pool (default buyers board, category all, 50/30/20 split).
      if (totals.communityTotal > 0n) {
        const lb = getLb("all");
        const top3 = [lb.buyers[0]?.owner ?? null, lb.buyers[1]?.owner ?? null, lb.buyers[2]?.owner ?? null];
        const split = splitPodiumMicros(totals.communityTotal, top3);
        for (const p of split.payouts) {
          if (p.winner) {
            insertClaim("buyers", "all", p.rank, p.winner, p.amountMicros, "", "community");
          }
        }
        rolloverOut += split.rolloverMicros;
      }

      // 2. Named / targeted sponsor bonuses (each credited to its chosen board, category, and rank/split).
      for (const c of totals.contributions) {
        if (c.target_rank === "split" && c.category === "all" && c.board === "buyers") continue;
        const amt = BigInt(c.amount_micros);
        const board = (PRIZE_BOARDS as readonly string[]).includes(c.board) ? (c.board as PrizeBoard) : "buyers";
        const cat = (PRIZE_CATEGORIES as readonly string[]).includes(c.category) ? (c.category as PrizeCategory) : "all";
        const lb = getLb(cat);
        const list = board === "sellers" ? lb.sellers : board === "combined" ? lb.combined : lb.buyers;
        if (c.target_rank === "split") {
          const split = splitPodiumMicros(amt, [list[0]?.owner ?? null, list[1]?.owner ?? null, list[2]?.owner ?? null]);
          for (const p of split.payouts) {
            if (p.winner) insertClaim(board, cat, p.rank, p.winner, p.amountMicros, c.sponsor_label, `bonus:${c.id}`);
          }
          rolloverOut += split.rolloverMicros;
        } else {
          const rank = Number(c.target_rank) as 1 | 2 | 3;
          const winner = list[rank - 1]?.owner ?? null;
          if (winner) insertClaim(board, cat, rank, winner, amt, c.sponsor_label, `bonus:${c.id}`);
          else rolloverOut += amt;
        }
      }

      // Roll any unfilled podium funds into the next UTC period of the same kind.
      if (rolloverOut > 0n) {
        const next = nextPeriodBounds(parsed);
        const nextRow = this.ensurePeriodRow(next.periodId);
        const updatedRollover = BigInt(nextRow.rollover_in_micros) + rolloverOut;
        this.sql.exec(
          "UPDATE prize_pool_periods SET rollover_in_micros = ? WHERE period_id = ?",
          updatedRollover.toString(),
          next.periodId,
        );
      }

      this.sql.exec(
        "UPDATE prize_pool_periods SET status = 'SETTLED', rollover_out_micros = ?, settled_at = ? WHERE period_id = ?",
        rolloverOut.toString(),
        nowMs,
        row.period_id,
      );
      settledCount++;
    }
    return settledCount;
  }

  private buildPoolCard(kind: PrizePeriodKind, nowMs: number) {
    const bounds = periodBoundsForKind(kind, nowMs);
    this.ensurePeriodRow(bounds.periodId);
    const totals = this.poolTotals(bounds.periodId);
    const split = splitPodiumMicros(totals.communityTotal, ["1st", "2nd", "3rd"]);
    return {
      kind,
      periodId: bounds.periodId,
      label: bounds.label,
      startsAt: bounds.startsAt,
      endsAt: bounds.endsAt,
      remainingMs: Math.max(0, bounds.endsAt - nowMs),
      rolloverIn: formatPoaMicros6(totals.rolloverIn),
      contributed: formatPoaMicros6(totals.contributed),
      communityTotal: formatPoaMicros6(totals.communityTotal),
      namedBonuses: formatPoaMicros6(totals.namedBonuses),
      grandTotal: formatPoaMicros6(totals.grandTotal),
      podiumSplitBps: [5000, 3000, 2000],
      podiumPreview: split.payouts.map((p) => ({ rank: p.rank, bps: p.bps, amount: p.amount })),
      contributorCount: new Set(totals.contributions.map((c) => c.contributor)).size,
      sponsors: totals.contributions.slice(0, 25).map((c) => ({
        id: c.id,
        contributor: c.contributor,
        amount: formatPoaMicros6(BigInt(c.amount_micros)),
        board: c.board,
        category: c.category,
        rank: c.target_rank,
        label: c.sponsor_label,
        txid: c.txid,
        poascanUrl: POASCAN_TX_URL(c.txid),
        at: c.created_at,
      })),
    };
  }

  read(path: string, query: Record<string, string> = {}): unknown {
    const nowMs = this.now();
    this.settleExpiredPeriods(nowMs);
    const configured = Boolean(this.cfg.depositAddress);
    const payoutsEnabled = Boolean(configured && this.cfg.signer && this.cfg.network);

    if (path === "history") {
      const periods = this.sql.exec<PeriodRow>(
        "SELECT * FROM prize_pool_periods WHERE status = 'SETTLED' ORDER BY ends_at DESC LIMIT 30",
      ).toArray();
      const claims = this.sql.exec<ClaimRow>(
        "SELECT * FROM prize_pool_claims ORDER BY created_at DESC LIMIT 120",
      ).toArray();
      return {
        serverTime: nowMs,
        periods: periods.map((p) => ({
          periodId: p.period_id,
          kind: p.period_kind,
          startsAt: p.starts_at,
          endsAt: p.ends_at,
          rolloverIn: formatPoaMicros6(BigInt(p.rollover_in_micros)),
          rolloverOut: formatPoaMicros6(BigInt(p.rollover_out_micros)),
          settledAt: p.settled_at,
          winners: claims
            .filter((c) => c.period_id === p.period_id)
            .sort((a, b) => a.rank - b.rank)
            .map((c) => ({
              claimId: c.claim_id,
              board: c.board,
              category: c.category,
              rank: c.rank,
              winner: c.winner,
              amount: formatPoaMicros6(BigInt(c.amount_micros)),
              bonusLabel: c.bonus_label,
              status: c.status,
              txid: c.txid,
              poascanUrl: c.txid ? POASCAN_TX_URL(c.txid) : null,
            })),
        })),
      };
    }

    if (path === "receipts") {
      const receipts = this.sql.exec<ClaimRow>(
        "SELECT * FROM prize_pool_claims WHERE status IN ('PAID','PAYING','CLAIMABLE') ORDER BY created_at DESC LIMIT 100",
      ).toArray();
      const contributions = this.sql.exec<ContributionRow>(
        "SELECT * FROM prize_pool_contributions ORDER BY created_at DESC LIMIT 100",
      ).toArray();
      return {
        serverTime: nowMs,
        payouts: receipts.map((c) => ({
          claimId: c.claim_id,
          periodId: c.period_id,
          board: c.board,
          category: c.category,
          rank: c.rank,
          winner: c.winner,
          amount: formatPoaMicros6(BigInt(c.amount_micros)),
          bonusLabel: c.bonus_label,
          status: c.status,
          txid: c.txid,
          poascanUrl: c.txid ? POASCAN_TX_URL(c.txid) : null,
          paidAt: c.paid_at,
        })),
        contributions: contributions.map((c) => ({
          id: c.id,
          periodId: c.period_id,
          contributor: c.contributor,
          amount: formatPoaMicros6(BigInt(c.amount_micros)),
          board: c.board,
          category: c.category,
          rank: c.target_rank,
          label: c.sponsor_label,
          txid: c.txid,
          poascanUrl: POASCAN_TX_URL(c.txid),
          at: c.created_at,
        })),
      };
    }

    need(path === "" || path === "summary", "PRIZE_ROUTE");
    const cat = validCategory(query.category);
    const dayKey = periodBoundsForKind("daily", nowMs).periodId;
    const version = this.cfg.eventsVersion ? this.cfg.eventsVersion() : null;
    let cached =
      version !== null &&
      this.cachedLeaderboards?.version === version &&
      this.cachedLeaderboards.dayKey === dayKey
        ? this.cachedLeaderboards.byCategory.get(cat)
        : undefined;
    if (!cached) {
      const events = extractSettledSaleEvents(this.cfg.loadEvents());
      const excluded = this.cfg.excludedAddresses();
      const dailyLb = computePrizeLeaderboard(events, { window: "daily", category: cat, excludedAddresses: excluded, nowMs });
      const weeklyLb = computePrizeLeaderboard(events, { window: "weekly", category: cat, excludedAddresses: excluded, nowMs });
      const allLb = computePrizeLeaderboard(events, { window: "all", category: cat, excludedAddresses: excluded, nowMs });
      cached = {
        daily: serializeLeaderboardView(dailyLb),
        weekly: serializeLeaderboardView(weeklyLb),
        all: serializeLeaderboardView(allLb),
      };
      if (version !== null) {
        if (
          !this.cachedLeaderboards ||
          this.cachedLeaderboards.version !== version ||
          this.cachedLeaderboards.dayKey !== dayKey
        ) {
          this.cachedLeaderboards = { version, dayKey, byCategory: new Map() };
        }
        this.cachedLeaderboards.byCategory.set(cat, cached);
      }
    }
    const openClaims = this.sql.exec<ClaimRow>(
      "SELECT * FROM prize_pool_claims WHERE status = 'CLAIMABLE' ORDER BY created_at DESC LIMIT 60",
    ).toArray();
    const recentPaid = this.sql.exec<ClaimRow>(
      "SELECT * FROM prize_pool_claims WHERE status = 'PAID' ORDER BY paid_at DESC LIMIT 20",
    ).toArray();

    return {
      schema: "poa-domains.prize-pools.v1",
      serverTime: nowMs,
      ...this.discoveryMeta(configured, payoutsEnabled),
      depositAddress: this.cfg.depositAddress,
      depositPoascanUrl: this.cfg.depositAddress ? poascanAddressUrl(this.cfg.depositAddress) : null,
      minContribution: PRIZE_MIN_CONTRIBUTION,
      pools: {
        daily: this.buildPoolCard("daily", nowMs),
        weekly: this.buildPoolCard("weekly", nowMs),
      },
      category: cat,
      leaderboards: cached,
      claimableAwards: openClaims.map((c) => ({
        claimId: c.claim_id,
        periodId: c.period_id,
        board: c.board,
        category: c.category,
        rank: c.rank,
        winner: c.winner,
        amount: formatPoaMicros6(BigInt(c.amount_micros)),
        bonusLabel: c.bonus_label,
        status: c.status,
      })),
      recentPayouts: recentPaid.map((c) => ({
        claimId: c.claim_id,
        periodId: c.period_id,
        rank: c.rank,
        winner: c.winner,
        amount: formatPoaMicros6(BigInt(c.amount_micros)),
        txid: c.txid,
        poascanUrl: c.txid ? POASCAN_TX_URL(c.txid) : null,
        paidAt: c.paid_at,
      })),
    };
  }

  /** Async read entry point supporting unsigned auto-detect (`intent`, `check`) and throttled incoming sweeps. */
  async readAsync(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const nowMs = this.now();
    if (path === "" || path === "summary") {
      await this.sweepIncoming(nowMs);
      return this.read(path, query);
    }

    if (path === "intent") {
      this.settleExpiredPeriods(nowMs);
      const intentId = String(query.id ?? "");
      need(HEX64_RE.test(intentId), "PRIZE_INTENT");
      const intent = this.sql.exec<IntentRow>(
        "SELECT * FROM prize_pool_intents WHERE intent_id = ?",
        intentId,
      ).toArray()[0];
      need(Boolean(intent), "PRIZE_INTENT_NOT_FOUND");
      const txId = query.txid;
      if (intent!.status === "CREDITED" || txId === undefined) {
        return this.formatIntentStatus(intent!);
      }
      need(HEX64_RE.test(txId), "PRIZE_TXID");
      need(Boolean(this.cfg.depositAddress && this.cfg.network), "PRIZE_POOL_NOT_CONFIGURED");
      const existing = this.sql.exec<ContributionRow>(
        "SELECT * FROM prize_pool_contributions WHERE txid = ?",
        txId,
      ).toArray()[0];
      if (existing) {
        need(existing.intent_id === intentId, "PRIZE_TX_ALREADY_CREDITED");
        return this.formatContributionResult(existing, true);
      }
      const obs = await this.cfg.network!.lookup(txId);
      return this.creditObservedContribution(
        txId,
        obs,
        { intent: intent!, allowIdempotentSame: true },
        this.now(),
      );
    }

    if (path === "check") {
      this.settleExpiredPeriods(nowMs);
      const txId = String(query.txid ?? "");
      need(HEX64_RE.test(txId), "PRIZE_TXID");
      const existing = this.sql.exec<ContributionRow>(
        "SELECT * FROM prize_pool_contributions WHERE txid = ?",
        txId,
      ).toArray()[0];
      if (existing) return this.formatContributionResult(existing, true);
      need(Boolean(this.cfg.depositAddress && this.cfg.network), "PRIZE_POOL_NOT_CONFIGURED");
      const obs = await this.cfg.network!.lookup(txId);
      return this.creditObservedContribution(
        txId,
        obs,
        { allowDirect: true, allowIdempotentSame: true },
        this.now(),
      );
    }

    return this.read(path, query);
  }

  async command(packet: string, endpoint: string): Promise<unknown> {
    const nowMs = this.now();
    const parsed = parseJSON(packet);
    const cmd = verifyCommand(parsed, this.cfg.registryId, nowMs);
    this.settleExpiredPeriods(nowMs);

    if (endpoint === "intent") {
      need(cmd.action === "prize-intent", "PRIZE_ACTION");
      need(Boolean(this.cfg.depositAddress), "PRIZE_POOL_NOT_CONFIGURED");
      const existing = this.sql.exec<{
        intent_id: string;
        period_id: string;
        period_kind: string;
        amount_micros: string;
        board: string;
        category: string;
        target_rank: string;
        sponsor_label: string;
        memo: string;
        status: string;
        expires_at: number;
      }>(
        "SELECT * FROM prize_pool_intents WHERE actor = ? AND req_key = ?",
        cmd.actor,
        cmd.key,
      ).toArray()[0];
      if (existing) {
        return {
          intent: existing.intent_id,
          depositAddress: this.cfg.depositAddress,
          periodId: existing.period_id,
          amount: formatPoaMicros6(BigInt(existing.amount_micros)),
          memo: existing.memo,
          board: existing.board,
          category: existing.category,
          rank: existing.target_rank,
          label: existing.sponsor_label,
          status: existing.status,
          expiresAt: existing.expires_at,
        };
      }

      const periodKind = validPeriodKind(cmd.params.periodKind);
      const amountMicros = micros(cmd.params.amount);
      need(amountMicros >= PRIZE_MIN_CONTRIBUTION_MICROS, "PRIZE_MIN_CONTRIBUTION");
      const board = validBoard(cmd.params.board);
      const category = validCategory(cmd.params.category);
      const rank = validTargetRank(cmd.params.rank);
      const sponsorLabel = sanitizeSponsorLabel(cmd.params.label ?? "");
      const bounds = periodBoundsForKind(periodKind, nowMs);
      this.ensurePeriodRow(bounds.periodId);

      const intentId = digest({
        t: "poa-prize-intent",
        actor: cmd.actor,
        key: cmd.key,
        periodId: bounds.periodId,
        amount: amountMicros.toString(),
        board,
        category,
        rank,
      });
      const memo = `poa-prize:${intentId}`;
      const expiresAt = nowMs + INTENT_TTL_MS;
      this.sql.exec(
        "INSERT INTO prize_pool_intents (intent_id, actor, req_key, period_id, period_kind, amount_micros, board, category, target_rank, sponsor_label, memo, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)",
        intentId,
        cmd.actor,
        cmd.key,
        bounds.periodId,
        periodKind,
        amountMicros.toString(),
        board,
        category,
        rank,
        sponsorLabel,
        memo,
        nowMs,
        expiresAt,
      );
      return {
        intent: intentId,
        depositAddress: this.cfg.depositAddress,
        periodId: bounds.periodId,
        amount: formatPoaMicros6(amountMicros),
        memo,
        board,
        category,
        rank,
        label: sponsorLabel,
        status: "PENDING",
        expiresAt,
      };
    }

    if (endpoint === "detect") {
      need(cmd.action === "prize-detect", "PRIZE_ACTION");
      need(Boolean(this.cfg.depositAddress && this.cfg.network), "PRIZE_POOL_NOT_CONFIGURED");
      const intentId = String(cmd.params.intent ?? "");
      const txId = String(cmd.params.txid ?? "");
      need(HEX64_RE.test(intentId), "PRIZE_INTENT");
      need(HEX64_RE.test(txId), "PRIZE_TXID");
      const intent = this.sql.exec<IntentRow>(
        "SELECT * FROM prize_pool_intents WHERE intent_id = ?",
        intentId,
      ).toArray()[0];
      need(Boolean(intent), "PRIZE_INTENT_NOT_FOUND");
      need(intent!.actor === cmd.actor, "PRIZE_ACTOR");
      if (intent!.status === "CREDITED") {
        return { intent: intentId, status: "CREDITED", txid: intent!.txid ?? txId, periodId: intent!.period_id };
      }

      const dup = this.sql.exec<{ id: string }>(
        "SELECT id FROM prize_pool_contributions WHERE txid = ?",
        txId,
      ).toArray()[0];
      need(!dup, "PRIZE_TX_ALREADY_CREDITED");

      const obs = await this.cfg.network!.lookup(txId);
      return this.creditObservedContribution(
        txId,
        obs,
        { intent: intent!, expectedActor: cmd.actor, allowIdempotentSame: false },
        nowMs,
      );
    }

    if (endpoint === "claim") {
      need(cmd.action === "prize-claim", "PRIZE_ACTION");
      need(Boolean(this.cfg.depositAddress && this.cfg.signer && this.cfg.network), "PRIZE_PAYOUTS_DISABLED");
      const claimId = String(cmd.params.claimId ?? "");
      need(HEX64_RE.test(claimId), "PRIZE_CLAIM_ID");
      const claim = this.sql.exec<ClaimRow>(
        "SELECT * FROM prize_pool_claims WHERE claim_id = ?",
        claimId,
      ).toArray()[0];
      need(Boolean(claim), "PRIZE_CLAIM_NOT_FOUND");
      need(claim!.winner === cmd.actor, "PRIZE_NOT_WINNER");
      if (claim!.status === "PAID") {
        return {
          claimId,
          status: "PAID",
          txid: claim!.txid,
          amount: formatPoaMicros6(BigInt(claim!.amount_micros)),
          poascanUrl: claim!.txid ? POASCAN_TX_URL(claim!.txid) : null,
        };
      }
      need(claim!.status === "CLAIMABLE", "PRIZE_CLAIM_IN_FLIGHT");

      // Lock claim synchronously before any async network call to prevent double payout races.
      this.sql.exec(
        "UPDATE prize_pool_claims SET status = 'PAYING', claimed_at = ? WHERE claim_id = ? AND status = 'CLAIMABLE'",
        nowMs,
        claimId,
      );
      const locked = this.sql.exec<ClaimRow>("SELECT * FROM prize_pool_claims WHERE claim_id = ?", claimId).one();
      need(locked.status === "PAYING", "PRIZE_CLAIM_IN_FLIGHT");

      try {
        const ctx = await this.cfg.network!.context(this.cfg.depositAddress!);
        const storedNonce = Number(this.getMeta("next_nonce") ?? "1");
        const nonce = Math.max(storedNonce, ctx.nextNonce);
        const amountMicros = BigInt(claim!.amount_micros);
        const unsigned: Transfer = {
          type: "transfer",
          cid: CHAIN,
          from: this.cfg.depositAddress!,
          to: address(claim!.winner),
          amount: decimal(amountMicros),
          memo: `poa-prize-claim:${claimId.slice(0, 32)}`,
          nonce,
          parents: ctx.parents,
          ts: Math.floor(nowMs / 1000),
        };
        const signed = this.cfg.signer!.transfer(unsigned);
        const outTxid = txid(signed);
        this.setMeta("next_nonce", String(nonce + 1));
        this.sql.exec("UPDATE prize_pool_claims SET txid = ? WHERE claim_id = ?", outTxid, claimId);
        await this.cfg.network!.submit(signed);
        this.sql.exec(
          "UPDATE prize_pool_claims SET status = 'PAID', paid_at = ? WHERE claim_id = ?",
          this.now(),
          claimId,
        );
        return {
          claimId,
          status: "PAID",
          txid: outTxid,
          amount: formatPoaMicros6(amountMicros),
          poascanUrl: POASCAN_TX_URL(outTxid),
        };
      } catch (err) {
        // Keep PAYING when txid was already recorded (unknown outcome must never be double-paid).
        const cur = this.sql.exec<ClaimRow>("SELECT * FROM prize_pool_claims WHERE claim_id = ?", claimId).one();
        if (!cur.txid) {
          this.sql.exec("UPDATE prize_pool_claims SET status = 'CLAIMABLE', claimed_at = NULL WHERE claim_id = ?", claimId);
        }
        throw err;
      }
    }

    need(false, "PRIZE_ROUTE");
  }
}

export function createPrizePoolSigner(env: PrizePoolEnv, wallet: string | null): Signer | null {
  if (!wallet) return null;
  const hasKey = typeof env.POA_PRIZE_POOL_KEY === "string" && env.POA_PRIZE_POOL_KEY.trim().length > 0;
  if (!hasKey) return null;
  return new WorkerSecretSigner(
    wallet,
    () => env.POA_PRIZE_POOL_KEY,
    () => Boolean(env.POA_PRIZE_POOL_ADDRESS && env.POA_PRIZE_POOL_KEY),
  );
}

const json = (status: number, body: unknown, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers });

const sleepMs = (ms: number) => ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

export async function prizePoolsHttp(
  request: Request,
  env: PrizePoolEnv,
  rpc: () => PrizePoolRpc,
  opts?: PrizePoolHttpOptions,
): Promise<Response> {
  let part = "invalid";
  let readingRpc = false;
  let dispatched = false;
  let retried = false;
  const retryDelayMs = opts?.retryDelayMs ?? 300;
  const callWithRetry = async <T>(safeToRetry: boolean, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (!safeToRetry || retried || !isTransientDoResetError(err)) throw err;
      retried = true;
      await sleepMs(retryDelayMs);
      return await fn();
    }
  };
  try {
    const u = new URL(request.url);
    part = u.pathname === "/v1/prize-pools"
      ? ""
      : u.pathname.startsWith("/v1/prize-pools/")
        ? u.pathname.slice("/v1/prize-pools/".length)
        : "invalid";
    need(["", "summary", "history", "receipts", "intent", "check", "detect", "claim"].includes(part), "PRIZE_ROUTE");
    const keys = [...u.searchParams.keys()];
    need(new Set(keys).size === keys.length, "DUPLICATE_QUERY");

    if (request.method === "GET" || request.method === "HEAD") {
      if (part === "intent") {
        need(keys.every((k) => k === "id" || k === "txid") && keys.includes("id"), "QUERY_NOT_ALLOWED");
        const query = Object.fromEntries(u.searchParams);
        need(HEX64_RE.test(query.id ?? ""), "PRIZE_INTENT");
        if (query.txid !== undefined) need(HEX64_RE.test(query.txid), "PRIZE_TXID");
        if (request.method === "HEAD") return new Response(null, { status: 200, headers: LIVE_READ_HEADERS });
        readingRpc = true;
        return json(200, await callWithRetry(true, () => rpc().prizePoolsRead(part, query)), LIVE_READ_HEADERS);
      }
      if (part === "check") {
        need(keys.length === 1 && keys[0] === "txid", "QUERY_NOT_ALLOWED");
        const query = Object.fromEntries(u.searchParams);
        need(HEX64_RE.test(query.txid ?? ""), "PRIZE_TXID");
        if (request.method === "HEAD") return new Response(null, { status: 200, headers: LIVE_READ_HEADERS });
        readingRpc = true;
        return json(200, await callWithRetry(true, () => rpc().prizePoolsRead(part, query)), LIVE_READ_HEADERS);
      }
      need(["", "summary", "history", "receipts"].includes(part), "METHOD_NOT_ALLOWED");
      need(keys.every((k) => k === "category"), "QUERY_NOT_ALLOWED");
      const query = Object.fromEntries(u.searchParams);
      readingRpc = true;
      const body = await callWithRetry(true, () => rpc().prizePoolsRead(part, query));
      return request.method === "HEAD"
        ? new Response(null, { status: 200, headers: READ_HEADERS })
        : json(200, body, READ_HEADERS);
    }

    need(request.method === "POST" && ["intent", "detect", "claim"].includes(part), "METHOD_NOT_ALLOWED");
    need(!u.search, "QUERY_NOT_ALLOWED");
    need(!request.headers.has("authorization"), "PRIZE_NO_ADMIN_CREDENTIAL");
    const origin = request.headers.get("origin");
    if (origin) need(origin === u.origin || origin === new URL(env.PUBLIC_EXPLORER_URL).origin, "ORIGIN");
    need(!["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? ""), "ORIGIN");
    need(request.headers.get("content-type") === "application/json" && !request.headers.has("content-encoding"), "CONTENT_TYPE");
    const len = request.headers.get("content-length");
    if (len !== null) need(/^[0-9]+$/.test(len) && Number(len) <= MAX_BODY_BYTES, "BODY_TOO_LARGE");
    const reader = request.body?.getReader();
    need(reader, "EMPTY_BODY");
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { value, done } = await reader!.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
          await reader!.cancel();
          throw new Fault("BODY_TOO_LARGE");
        }
        chunks.push(value);
      }
    } finally {
      reader!.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    exact(parseJSON(text), ["command", "signature"]);
    dispatched = true;
    // Only idempotent intent/detect commands may retry after a DO isolate reset; claim never auto-retries.
    const safePostRetry = part === "intent" || part === "detect";
    return json(200, await callWithRetry(safePostRetry, () => rpc().prizePoolsCommand(text, part)), CLAIM_HEADERS);
  } catch (e) {
    const code = parsePrizeErrorCode(e);
    const status = code === "BODY_TOO_LARGE"
      ? 413
      : code === "METHOD_NOT_ALLOWED"
        ? 405
        : code === "PRIZE_UNAVAILABLE"
          ? 503
          : ["PRIZE_POOL_NOT_CONFIGURED", "PRIZE_PAYOUTS_DISABLED", "PRIZE_CLAIM_IN_FLIGHT", "PRIZE_TX_ALREADY_CREDITED", "PRIZE_TX_NOT_FINAL"].includes(code)
            ? 409
            : 400;
    if (opts?.onError) {
      try {
        opts.onError({
          part,
          status,
          code,
          dispatched,
          readingRpc,
          retried,
          ...sanitizeErrorForLog(e),
        });
      } catch { /* Logging callback must never mask HTTP error replies. */ }
    }
    return json(status, { code, accepted: false }, CLAIM_HEADERS);
  }
}
