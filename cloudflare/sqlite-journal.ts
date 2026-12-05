import { Commit, Engine, Persistence } from "../src/engine.js";
import { canonical, exact, hash, need, parseJSON } from "../src/core.js";
import type { RegistryHistoryEntry, State } from "../src/model.js";

export const SNAPSHOT_INTERVAL = 25;
export const SNAPSHOT_CHUNK_CHARS = 262144;

export function clearSQLiteSnapshot(storage: DurableObjectStorage): void {
  storage.sql.exec(
    "DROP TABLE IF EXISTS registry_snapshot_meta; DROP TABLE IF EXISTS registry_snapshot_chunks;",
  );
}

// Same hash-chain and replay rules as the Node Journal, backed by SQLite transactions.
// The append-only journal remains authoritative; an optional chunked SQLite snapshot
// cache is accepted only when cryptographically verified against the anchor journal row's
// checksum and committed stateHash (SHA-256), eliminating O(N^2) cold-start timeouts.
export class SQLiteJournal implements Persistence {
  private previous: string;
  private closed = false;
  private readonly engine: Engine;
  private readonly chunkChars: number;
  readonly loadedFromSnapshot: boolean;
  readonly replayedRows: number;
  constructor(
    private storage: DurableObjectStorage,
    engine: Engine,
    chunkChars = SNAPSHOT_CHUNK_CHARS,
  ) {
    this.engine = engine;
    this.chunkChars = chunkChars;
    this.previous = hash("journal-genesis/v1", engine.policyHash);
    this.#ensureSnapshotTables();
    const startSeq = this.#tryLoadSnapshot();
    this.loadedFromSnapshot = startSeq > 0;
    const commits: Commit[] = [];
    for (const row of storage.sql.exec<{ sequence: number; record: string }>(
      "SELECT sequence, record FROM journal WHERE sequence > ? ORDER BY sequence ASC",
      startSeq,
    )) {
      const record = exact(parseJSON(row.record, 131072), ["previous", "commit", "checksum"]);
      exact(record.commit, ["packet", "time", "sequence", "stateHash"]);
      need(
        row.sequence === record.commit.sequence &&
          record.previous === this.previous &&
          record.checksum === hash("journal-record/v1", [record.previous, record.commit]),
        "JOURNAL_CORRUPT",
      );
      commits.push(record.commit as Commit);
      this.previous = record.checksum;
    }
    this.replayedRows = commits.length;
    if (commits.length) {
      engine.replayBatch(commits);
      if (!this.loadedFromSnapshot || commits.length >= SNAPSHOT_INTERVAL) {
        this.#saveSnapshot(commits[commits.length - 1]!.stateHash);
      }
    }
  }
  #ensureSnapshotTables(): void {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS registry_snapshot_meta (id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL, journal_head TEXT NOT NULL, policy_hash TEXT NOT NULL, state_hash TEXT NOT NULL, chunk_count INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS registry_snapshot_chunks (chunk_index INTEGER PRIMARY KEY, data TEXT NOT NULL);",
    );
  }
  #tryLoadSnapshot(): number {
    const sql = this.storage.sql;
    const meta = sql
      .exec<{
        sequence: number;
        journal_head: string;
        policy_hash: string;
        state_hash: string;
        chunk_count: number;
      }>("SELECT sequence, journal_head, policy_hash, state_hash, chunk_count FROM registry_snapshot_meta WHERE id=1")
      .toArray()[0];
    if (!meta || meta.policy_hash !== this.engine.policyHash || !(Number(meta.sequence) > 0)) {
      return 0;
    }
    const seq = Number(meta.sequence);
    const anchorRow = sql
      .exec<{ record: string }>("SELECT record FROM journal WHERE sequence = ?", seq)
      .toArray()[0];
    if (!anchorRow) return 0;
    try {
      const anchor = exact(parseJSON(anchorRow.record, 131072), ["previous", "commit", "checksum"]);
      exact(anchor.commit, ["packet", "time", "sequence", "stateHash"]);
      need(
        anchor.commit.sequence === seq &&
          anchor.checksum === meta.journal_head &&
          anchor.commit.stateHash === meta.state_hash &&
          anchor.checksum === hash("journal-record/v1", [anchor.previous, anchor.commit]),
        "REPLAY_MISMATCH",
      );
      const chunks = sql
        .exec<{ chunk_index: number; data: string }>(
          "SELECT chunk_index, data FROM registry_snapshot_chunks ORDER BY chunk_index ASC",
        )
        .toArray();
      need(chunks.length === Number(meta.chunk_count), "REPLAY_MISMATCH");
      let raw = "";
      for (let i = 0; i < chunks.length; i++) {
        need(Number(chunks[i]!.chunk_index) === i, "REPLAY_MISMATCH");
        raw += String(chunks[i]!.data);
      }
      const parsed = JSON.parse(raw) as { state: State; history: RegistryHistoryEntry[] };
      this.engine.restoreVerifiedSnapshot(parsed.state, parsed.history, meta.state_hash);
      this.previous = meta.journal_head;
      return seq;
    } catch {
      this.previous = hash("journal-genesis/v1", this.engine.policyHash);
      return 0;
    }
  }
  #saveSnapshot(stateHash: string): void {
    const seq = this.engine.sequence;
    if (seq <= 0) return;
    const state = this.engine.peekState();
    const history = this.engine.peekHistory();
    const sql = this.storage.sql;
    const maxChars = this.chunkChars;
    // Stream snapshot JSON directly into bounded SQLite chunks so 18+ MB states never allocate
    // a single multi-tens-of-MB UTF-16 string inside the 128 MB Durable Object isolate.
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM registry_snapshot_chunks");
      let buf = "";
      let count = 0;
      const flushChunk = (chunk: string) => {
        sql.exec(
          "INSERT INTO registry_snapshot_chunks(chunk_index, data) VALUES (?, ?)",
          count++,
          chunk,
        );
      };
      const emit = (s: string) => {
        buf += s;
        while (buf.length >= maxChars) {
          flushChunk(buf.slice(0, maxChars));
          buf = buf.slice(maxChars);
        }
      };
      emit('{"state":{');
      let firstField = true;
      for (const [field, val] of Object.entries(state)) {
        if (val === undefined) continue;
        if (!firstField) emit(",");
        firstField = false;
        emit(JSON.stringify(field));
        emit(":");
        if (val !== null && typeof val === "object" && !Array.isArray(val)) {
          emit("{");
          let firstEntry = true;
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            if (v === undefined) continue;
            if (!firstEntry) emit(",");
            firstEntry = false;
            emit(JSON.stringify(k));
            emit(":");
            emit(JSON.stringify(v));
          }
          emit("}");
        } else {
          emit(JSON.stringify(val));
        }
      }
      emit('},"history":[');
      for (let i = 0; i < history.length; i++) {
        if (i > 0) emit(",");
        emit(JSON.stringify(history[i]));
      }
      emit("]}");
      if (buf.length > 0) flushChunk(buf);
      sql.exec(
        "INSERT OR REPLACE INTO registry_snapshot_meta(id, sequence, journal_head, policy_hash, state_hash, chunk_count) VALUES (1, ?, ?, ?, ?, ?)",
        seq,
        this.previous,
        this.engine.policyHash,
        stateHash,
        count,
      );
    });
  }
  append(commit: Commit): void {
    need(!this.closed, "STORAGE_CLOSED");
    const checksum = hash("journal-record/v1", [this.previous, commit]);
    const record = canonical({ previous: this.previous, commit, checksum });
    this.storage.transactionSync(() => {
      this.storage.sql.exec("INSERT INTO journal(sequence, record) VALUES (?, ?)", commit.sequence, record);
    });
    this.previous = checksum;
    // Output gates remain enabled. RPC cannot acknowledge unconfirmed writes.
  }
  onCommitted(commit: Commit): void {
    if (!this.closed && commit.sequence % SNAPSHOT_INTERVAL === 0) {
      this.#saveSnapshot(commit.stateHash);
    }
  }
  close(): void { this.closed = true; }
}
