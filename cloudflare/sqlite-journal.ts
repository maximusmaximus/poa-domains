import { Commit, Engine, Persistence } from "../src/engine.js";
import { canonical, exact, Fault, hash, need, parseJSON } from "../src/core.js";
import type { RegistryHistoryEntry, State } from "../src/model.js";

const SNAPSHOT_INTERVAL = 25;
export { SNAPSHOT_INTERVAL };
export const SNAPSHOT_CHUNK_CHARS = 262144;

class ChunkedJsonReader {
  private buf = "";
  private pos = 0;
  private done = false;
  constructor(private readonly nextChunk: () => string | null) {}
  private refill(): boolean {
    if (this.pos < this.buf.length) return true;
    while (!this.done) {
      const chunk = this.nextChunk();
      if (chunk === null) {
        this.done = true;
        this.buf = "";
        this.pos = 0;
        return false;
      }
      if (chunk.length > 0) {
        this.buf = chunk;
        this.pos = 0;
        return true;
      }
    }
    return false;
  }
  skipWs(): void {
    while (this.refill()) {
      const c = this.buf.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.pos++;
      else return;
    }
  }
  peek(): string | null {
    this.skipWs();
    return this.refill() ? this.buf[this.pos]! : null;
  }
  expect(ch: string): void {
    this.skipWs();
    need(this.refill() && this.buf[this.pos] === ch, "REPLAY_MISMATCH");
    this.pos++;
  }
  readString(): string {
    return JSON.parse(this.readStringToken()) as string;
  }
  private readStringToken(): string {
    this.skipWs();
    need(this.refill() && this.buf[this.pos] === '"', "REPLAY_MISMATCH");
    const parts: string[] = [];
    let start = this.pos;
    this.pos++;
    if (this.pos >= this.buf.length) {
      parts.push(this.buf.slice(start, this.pos));
      start = 0;
    }
    let escaped = false;
    while (this.refill()) {
      const ch = this.buf[this.pos]!;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        this.pos++;
        parts.push(this.buf.slice(start, this.pos));
        return parts.length === 1 ? parts[0]! : parts.join("");
      }
      this.pos++;
      if (this.pos >= this.buf.length) {
        parts.push(this.buf.slice(start, this.pos));
        start = 0;
      }
    }
    throw new Fault("REPLAY_MISMATCH");
  }
  readValue<T = unknown>(): T {
    this.skipWs();
    need(this.refill(), "REPLAY_MISMATCH");
    const first = this.buf[this.pos]!;
    if (first === '"') return JSON.parse(this.readStringToken()) as T;
    const parts: string[] = [];
    let start = this.pos;
    if (first === "{" || first === "[") {
      let depth = 0;
      let inStr = false;
      let escaped = false;
      while (this.refill()) {
        const ch = this.buf[this.pos]!;
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === "{" || ch === "[") depth++;
          else if (ch === "}" || ch === "]") {
            depth--;
            this.pos++;
            if (depth === 0) {
              parts.push(this.buf.slice(start, this.pos));
              return JSON.parse(parts.length === 1 ? parts[0]! : parts.join("")) as T;
            }
            if (this.pos >= this.buf.length) {
              parts.push(this.buf.slice(start, this.pos));
              start = 0;
            }
            continue;
          }
        }
        this.pos++;
        if (this.pos >= this.buf.length) {
          parts.push(this.buf.slice(start, this.pos));
          start = 0;
        }
      }
      throw new Fault("REPLAY_MISMATCH");
    }
    // Primitive JSON token (number, true, false, null).
    while (this.refill()) {
      const c = this.buf.charCodeAt(this.pos);
      if (c === 44 || c === 125 || c === 93 || c === 32 || c === 9 || c === 10 || c === 13) break;
      this.pos++;
      if (this.pos >= this.buf.length) {
        parts.push(this.buf.slice(start, this.pos));
        start = 0;
      }
    }
    if (this.pos > start) parts.push(this.buf.slice(start, this.pos));
    const raw = parts.length === 1 ? parts[0]! : parts.join("");
    need(raw.length > 0, "REPLAY_MISMATCH");
    return JSON.parse(raw) as T;
  }
  assertEof(): void {
    this.skipWs();
    need(!this.refill(), "REPLAY_MISMATCH");
  }
}

/** Stream-parses `{"state":{...},"history":[...]}` directly from ordered snapshot chunks without
 * materializing the full chunk list or a multi-tens-of-MB UTF-16 JSON string inside the DO isolate. */
export function parseSnapshotChunks(
  chunks: Iterable<{ chunk_index: number; data: string }>,
  expectedChunkCount: number,
): { state: State; history: RegistryHistoryEntry[] } {
  const iter = chunks[Symbol.iterator]();
  let nextIdx = 0;
  const reader = new ChunkedJsonReader(() => {
    const step = iter.next();
    if (step.done) return null;
    need(Number(step.value.chunk_index) === nextIdx, "REPLAY_MISMATCH");
    nextIdx++;
    return String(step.value.data);
  });
  const state: Record<string, unknown> = {};
  let hasState = false;
  let history: RegistryHistoryEntry[] | null = null;
  reader.expect("{");
  if (reader.peek() !== "}") {
    while (true) {
      const topKey = reader.readString();
      reader.expect(":");
      if (topKey === "state") {
        need(!hasState, "REPLAY_MISMATCH");
        hasState = true;
        reader.expect("{");
        if (reader.peek() !== "}") {
          while (true) {
            const field = reader.readString();
            reader.expect(":");
            if (reader.peek() === "{") {
              reader.expect("{");
              const map: Record<string, unknown> = {};
              if (reader.peek() !== "}") {
                while (true) {
                  const entryKey = reader.readString();
                  reader.expect(":");
                  map[entryKey] = reader.readValue();
                  const sep = reader.peek();
                  if (sep === ",") {
                    reader.expect(",");
                    continue;
                  }
                  break;
                }
              }
              reader.expect("}");
              state[field] = map;
            } else {
              state[field] = reader.readValue();
            }
            const sep = reader.peek();
            if (sep === ",") {
              reader.expect(",");
              continue;
            }
            break;
          }
        }
        reader.expect("}");
      } else if (topKey === "history") {
        need(history === null, "REPLAY_MISMATCH");
        history = [];
        reader.expect("[");
        if (reader.peek() !== "]") {
          while (true) {
            history.push(reader.readValue<RegistryHistoryEntry>());
            const sep = reader.peek();
            if (sep === ",") {
              reader.expect(",");
              continue;
            }
            break;
          }
        }
        reader.expect("]");
      } else {
        need(false, "REPLAY_MISMATCH");
      }
      const sep = reader.peek();
      if (sep === ",") {
        reader.expect(",");
        continue;
      }
      break;
    }
  }
  reader.expect("}");
  reader.assertEof();
  need(nextIdx === expectedChunkCount && hasState && history !== null, "REPLAY_MISMATCH");
  return { state: state as unknown as State, history: history! };
}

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
      const chunks = sql.exec<{ chunk_index: number; data: string }>(
        "SELECT chunk_index, data FROM registry_snapshot_chunks ORDER BY chunk_index ASC",
      );
      const parsed = parseSnapshotChunks(chunks, Number(meta.chunk_count));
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
