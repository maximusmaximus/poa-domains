// Registry backup codec. Streaming node:crypto + WebCrypto RSA-OAEP so it runs in Workers (nodejs_compat) and Node
// without materializing duplicate multi-MB plaintext, JSON, or base64 copies in Worker RAM.
// Public registry records are stored in plaintext. Private role keys are only ever
// written as an RSA-OAEP-wrapped AES-256-GCM envelope; the decryption key is never
// stored in the bucket or in the Worker.

import { createCipheriv, createHash, randomBytes, type Hash } from "node:crypto";

export const BACKUP_FORMAT = "poadomains-registry-backup/v1";
export const SECRET_SCHEME = "rsa-oaep-4096-sha256+aes-256-gcm/v1";
export const BACKUP_BUCKET = "poadomains-registry-backups";
export const HOURLY_CRON = "17 * * * *";
export const DAILY_CRON = "47 8 * * *"; // 00:47 America/Los_Angeles during PST
export type BackupKind = "hourly" | "daily" | "manual";
export const RETENTION_DAYS: Record<BackupKind, number> = { hourly: 2, daily: 14, manual: 90 };

export interface JournalRow { sequence: number; record: string; }
export interface BackupHead { sequence: number; stateHash: string; journalHead: string | null; }
export interface SecretEnvelope {
  scheme: string; publicKeySha256: string; wrappedKey: string; iv: string; ciphertext: string; aad: string;
}
/** Equivalent to SecretEnvelope, holding 3-byte-aligned base64 ciphertext chunks to avoid one giant UTF-16 string. */
export interface ChunkedSecretEnvelope {
  scheme: string; publicKeySha256: string; wrappedKey: string; iv: string; ciphertextChunks: string[]; aad: string;
}
export interface BackupRegistryMeta {
  singleton: string; bootstrapFormat: string; config: unknown; policyHash: string; principals: Record<string, string>;
}
export interface RegistryBackup {
  format: string;
  createdAt: string;
  kind: BackupKind;
  registry: BackupRegistryMeta;
  head: BackupHead;
  journalSha256: string;
  journal: JournalRow[];
  secrets: SecretEnvelope;
  integrity: { contentSha256: string };
}
export interface StreamingBackupMeta {
  createdAt: string;
  kind: BackupKind;
  registry: BackupRegistryMeta;
  head: BackupHead;
  secrets: ChunkedSecretEnvelope;
}
export interface StreamingBackupDigest {
  journalSha256: string;
  contentSha256: string;
  sha256: string;
  size: number;
}

const enc = new TextEncoder();
const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
/** Multiple of 3 bytes (48 KiB = 16,384 × 3) so intermediate base64 chunks carry zero padding. */
const B64_RAW_CHUNK_BYTES = 49_152;
const toB64 = (b: ArrayBuffer | Uint8Array): string => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  return Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString("base64");
};
type Bytes = Uint8Array<ArrayBuffer>;
const fromB64 = (s: string): Bytes => {
  const buf = Buffer.from(s, "base64");
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out as Bytes;
};
const utf8 = (s: string): Bytes => enc.encode(s) as Bytes;
const fail = (code: string): never => { throw new Error(code); };

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return createHash("sha256").update(data).digest("hex");
}

/** Deterministic JSON: sorted object keys, no whitespace. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ":" + stableStringify(o[k])).join(",") + "}";
}

/** Feed the exact byte sequence of stableStringify(v) into a streaming SHA-256 Hash without building a giant string. */
export function updateStableHash(hash: Hash, v: unknown): void {
  if (v === null || typeof v !== "object") {
    hash.update(String(JSON.stringify(v)));
    return;
  }
  if (Array.isArray(v)) {
    hash.update("[");
    for (let i = 0; i < v.length; i++) {
      if (i > 0) hash.update(",");
      updateStableHash(hash, v[i]);
    }
    hash.update("]");
    return;
  }
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  hash.update("{");
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) hash.update(",");
    const k = keys[i]!;
    hash.update(JSON.stringify(k) + ":");
    updateStableHash(hash, o[k]);
  }
  hash.update("}");
}

export function stableSha256Hex(v: unknown): string {
  const hash = createHash("sha256");
  updateStableHash(hash, v);
  return hash.digest("hex");
}

export function secretAad(policyHash: string, head: BackupHead): string {
  return `${BACKUP_FORMAT}|${policyHash}|${head.sequence}|${head.stateHash}|${head.journalHead ?? "genesis"}`;
}

export function journalRecordChecksum(record: string): string {
  const parsed = JSON.parse(record) as { checksum?: unknown };
  return typeof parsed.checksum === "string" ? parsed.checksum : fail("BACKUP_JOURNAL_RECORD");
}

export function journalHeadOf(rows: JournalRow[]): string | null {
  if (rows.length === 0) return null;
  return journalRecordChecksum(rows[rows.length - 1]!.record);
}

/** Pre-wrap a fresh random AES-256-GCM DEK to spkiB64 asynchronously so callers can subsequently
 * run seal() synchronously with zero awaits between capturing storage state and encrypting it. */
export async function prepareSecretCipher(spkiB64: string): Promise<{
  seal(aad: string, writePlaintext: (emit: (chunk: string | Uint8Array) => void) => void): ChunkedSecretEnvelope;
  dispose(): void;
}> {
  if (!spkiB64) fail("BACKUP_PUBLIC_KEY_MISSING");
  const spki = fromB64(spkiB64);
  const pub = await subtle().importKey("spki", spki, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const dek = randomBytes(32);
  const iv = randomBytes(12);
  let wrapped: ArrayBuffer;
  try {
    wrapped = await subtle().encrypt({ name: "RSA-OAEP" }, pub, dek);
  } catch (error) {
    dek.fill(0);
    throw error;
  }
  const publicKeySha256 = createHash("sha256").update(spki).digest("hex");
  const wrappedKey = toB64(wrapped);
  const ivB64 = toB64(iv);
  let sealed = false;
  const dispose = () => {
    sealed = true;
    dek.fill(0);
  };
  return {
    seal(aad, writePlaintext) {
      if (sealed) fail("BACKUP_SECRET_ENVELOPE");
      const ciphertextChunks: string[] = [];
      const staging = Buffer.allocUnsafe(B64_RAW_CHUNK_BYTES);
      let staged = 0;
      const pushRaw = (chunk: Uint8Array) => {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const take = Math.min(B64_RAW_CHUNK_BYTES - staged, chunk.byteLength - offset);
          staging.set(chunk.subarray(offset, offset + take), staged);
          staged += take;
          offset += take;
          if (staged === B64_RAW_CHUNK_BYTES) {
            ciphertextChunks.push(staging.toString("base64"));
            staged = 0;
          }
        }
      };
      try {
        const cipher = createCipheriv("aes-256-gcm", dek, iv);
        cipher.setAAD(Buffer.from(aad, "utf8"));
        writePlaintext((chunk) => {
          if (typeof chunk === "string") {
            if (!chunk.length) return;
            const out = cipher.update(chunk, "utf8");
            if (out.byteLength) pushRaw(out);
          } else if (chunk.byteLength) {
            const out = cipher.update(chunk);
            if (out.byteLength) pushRaw(out);
          }
        });
        const finalOut = cipher.final();
        if (finalOut.byteLength) pushRaw(finalOut);
        // WebCrypto AES-GCM appends the 16-byte authentication tag right after the ciphertext.
        pushRaw(cipher.getAuthTag());
        if (staged > 0) ciphertextChunks.push(staging.subarray(0, staged).toString("base64"));
        return { scheme: SECRET_SCHEME, publicKeySha256, wrappedKey, iv: ivB64, ciphertextChunks, aad };
      } finally {
        staging.fill(0);
        dispose();
      }
    },
    dispose,
  };
}

export async function encryptSecrets(secrets: unknown, spkiB64: string, aad: string): Promise<SecretEnvelope> {
  const prep = await prepareSecretCipher(spkiB64);
  const env = prep.seal(aad, (emit) => emit(JSON.stringify(secrets)));
  return {
    scheme: env.scheme,
    publicKeySha256: env.publicKeySha256,
    wrappedKey: env.wrappedKey,
    iv: env.iv,
    ciphertext: env.ciphertextChunks.join(""),
    aad: env.aad,
  };
}

export async function decryptSecrets<T = unknown>(env: SecretEnvelope, pkcs8: Uint8Array, expectedAad: string): Promise<T> {
  if (env.scheme !== SECRET_SCHEME) fail("BACKUP_SECRET_SCHEME");
  if (env.aad !== expectedAad) fail("BACKUP_SECRET_AAD");
  const priv = await subtle().importKey("pkcs8", pkcs8 as Bytes, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["unwrapKey"]);
  const dek = await subtle().unwrapKey("raw", fromB64(env.wrappedKey), priv, { name: "RSA-OAEP" }, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: fromB64(env.iv), additionalData: utf8(expectedAad) }, dek, fromB64(env.ciphertext));
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pt)) as T;
}

/** Deterministic wire serialization matching stableStringify(partial) without its closing brace. */
export function formatCanonicalJournalRow(row: JournalRow): string {
  return `{"record":${JSON.stringify(row.record)},"sequence":${JSON.stringify(row.sequence)}}`;
}

export function backupCanonicalHeader(meta: StreamingBackupMeta): string {
  return `{"createdAt":${stableStringify(meta.createdAt)},"format":${stableStringify(BACKUP_FORMAT)},"head":${stableStringify(meta.head)},"journal":[`;
}

export function emitBackupCanonicalMiddle(meta: StreamingBackupMeta, journalSha256: string, emit: (chunk: string) => void): void {
  const s = meta.secrets;
  emit(`],"journalSha256":${JSON.stringify(journalSha256)},"kind":${stableStringify(meta.kind)},"registry":${stableStringify(meta.registry)},"secrets":{"aad":${JSON.stringify(s.aad)},"ciphertext":"`);
  for (const chunk of s.ciphertextChunks) emit(chunk);
  emit(`","iv":${JSON.stringify(s.iv)},"publicKeySha256":${JSON.stringify(s.publicKeySha256)},"scheme":${JSON.stringify(s.scheme)},"wrappedKey":${JSON.stringify(s.wrappedKey)}}`);
}

export function backupCanonicalFooter(contentSha256: string): string {
  return `,"integrity":{"contentSha256":${JSON.stringify(contentSha256)}}}`;
}

/** Compute journalSha256, contentSha256, exact wire body sha256, and UTF-8 byte size in O(1) extra RAM. */
export function computeStreamingBackupDigest(
  meta: StreamingBackupMeta,
  iterateJournal: () => Iterable<JournalRow>,
): StreamingBackupDigest {
  const header = backupCanonicalHeader(meta);
  if (/PRIVATE KEY/.test(header) || /PRIVATE KEY/.test(stableStringify(meta.registry))) {
    fail("BACKUP_PLAINTEXT_SECRET");
  }
  const jHash = createHash("sha256");
  jHash.update("[");
  let count = 0;
  let lastRecord: string | null = null;
  for (const row of iterateJournal()) {
    if (row.sequence !== count + 1 || typeof row.record !== "string") fail("BACKUP_JOURNAL_GAP");
    if (/PRIVATE KEY/.test(row.record)) fail("BACKUP_PLAINTEXT_SECRET");
    if (count > 0) jHash.update(",");
    jHash.update(formatCanonicalJournalRow(row));
    lastRecord = row.record;
    count++;
  }
  jHash.update("]");
  if (count !== meta.head.sequence) fail("BACKUP_SEQUENCE_MISMATCH");
  const expectedHead = lastRecord === null ? null : journalRecordChecksum(lastRecord);
  if (expectedHead !== meta.head.journalHead) fail("BACKUP_HEAD_CHECKSUM");
  const journalSha256 = jHash.digest("hex");

  const cHash = createHash("sha256");
  const bHash = createHash("sha256");
  let size = 0;
  const feed = (chunk: string) => {
    const buf = Buffer.from(chunk, "utf8");
    cHash.update(buf);
    bHash.update(buf);
    size += buf.byteLength;
  };
  feed(header);
  let idx = 0;
  for (const row of iterateJournal()) {
    if (row.sequence !== idx + 1 || typeof row.record !== "string") fail("BACKUP_JOURNAL_GAP");
    if (idx > 0) feed(",");
    feed(formatCanonicalJournalRow(row));
    idx++;
  }
  if (idx !== count) fail("BACKUP_SEQUENCE_MISMATCH");
  emitBackupCanonicalMiddle(meta, journalSha256, feed);
  cHash.update("}");
  const contentSha256 = cHash.digest("hex");
  const footerBuf = Buffer.from(backupCanonicalFooter(contentSha256), "utf8");
  bHash.update(footerBuf);
  size += footerBuf.byteLength;
  return { journalSha256, contentSha256, sha256: bHash.digest("hex"), size };
}

export async function buildBackup(input: Omit<RegistryBackup, "format" | "journalSha256" | "integrity">):
  Promise<{ backup: RegistryBackup; bodyText: string; sha256: string; size: number }> {
  const partial = { ...input, format: BACKUP_FORMAT, journalSha256: stableSha256Hex(input.journal) };
  const backup: RegistryBackup = { ...partial, integrity: { contentSha256: stableSha256Hex(partial) } };
  const bodyText = JSON.stringify(backup);
  const sha256 = createHash("sha256").update(bodyText, "utf8").digest("hex");
  return { backup, bodyText, sha256, size: Buffer.byteLength(bodyText, "utf8") };
}

/** Structural and checksum verification. Signature/hash-chain replay is done by the restore target. */
export async function verifyBackup(value: unknown): Promise<RegistryBackup> {
  const b = value as RegistryBackup;
  if (!b || typeof b !== "object" || b.format !== BACKUP_FORMAT) fail("BACKUP_FORMAT");
  const { integrity, ...content } = b;
  if (!integrity || integrity.contentSha256 !== stableSha256Hex(content)) fail("BACKUP_CONTENT_CHECKSUM");
  if (b.journalSha256 !== stableSha256Hex(b.journal)) fail("BACKUP_JOURNAL_CHECKSUM");
  if (!Array.isArray(b.journal)) fail("BACKUP_JOURNAL");
  b.journal.forEach((row, i) => { if (row.sequence !== i + 1 || typeof row.record !== "string") fail("BACKUP_JOURNAL_GAP"); });
  if (b.head.sequence !== b.journal.length) fail("BACKUP_HEAD_SEQUENCE");
  if (b.head.journalHead !== journalHeadOf(b.journal)) fail("BACKUP_HEAD_CHECKSUM");
  if (b.secrets?.scheme !== SECRET_SCHEME || b.secrets.aad !== secretAad(b.registry.policyHash, b.head)) fail("BACKUP_SECRET_ENVELOPE");
  if (/PRIVATE KEY/.test(JSON.stringify({ ...b, journal: null, secrets: null }))) fail("BACKUP_PLAINTEXT_SECRET");
  for (const row of b.journal) {
    if (/PRIVATE KEY/.test(row.record)) fail("BACKUP_PLAINTEXT_SECRET");
  }
  return b;
}

/** Immutable, sortable object key: kind/date/time-sequence-checksum. */
export function backupObjectKey(kind: BackupKind, createdAt: string, sequence: number, sha256: string): string {
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime()) || !/^[0-9a-f]{64}$/.test(sha256)) fail("BACKUP_KEY_INPUT");
  const iso = d.toISOString().replace(/[:.]/g, "-");
  const [y, m, day] = [d.getUTCFullYear(), String(d.getUTCMonth() + 1).padStart(2, "0"), String(d.getUTCDate()).padStart(2, "0")];
  return `v1/${kind}/${y}/${m}/${day}/${iso}-seq${String(sequence).padStart(9, "0")}-${sha256.slice(0, 16)}.json`;
}

export function kindForCron(cron: string): BackupKind {
  if (cron !== DAILY_CRON) fail("BACKUP_CRON_DISABLED");
  return "daily";
}
