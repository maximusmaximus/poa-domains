// Public PoA Domains ownership & profile metadata backup generator and verifier.
// Reads ONLY public unauthenticated state (/v1/state + /v1/capabilities), never secrets or private keys.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OWNERSHIP_SCHEMA_VERSION = "poa-domains.public-ownership.v1";
export const HOLDERS_SCHEMA_VERSION = "poa-domains.public-holders.v1";
export const INDEX_SCHEMA_VERSION = "poa-domains.public-domain-index.v1";
export const MANIFEST_SCHEMA_VERSION = "poa-domains.public-backup-manifest.v1";
export const DEFAULT_SOURCE_ORIGIN = "https://poadomains.link";
export const REPO_SLUG = "maximusmaximus/poa-domains";
export const BACKUP_BRANCH = "registry-backups";
export const PAGES_ORIGIN = "https://maximusmaximus.github.io/poa-domains";

const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function assertNoSecretText(text, label = "output") {
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) {
      throw new Error(`SECRET_PATTERN_REJECTED:${label}`);
    }
  }
}

export function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) out[key] = sortKeysDeep(v);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value), null, 2) + "\n";
}

/**
 * Formats an object with top-level keys indented 2 spaces, while formatting each
 * entry of selected large collection keys (`domains`, `holders`, `files`) as a
 * single deterministic sorted-key JSON line for compact size and clean 1-line git diffs.
 */
export function canonicalLineCollectionJson(obj, collectionKeys = []) {
  const sorted = sortKeysDeep(obj);
  const colSet = new Set(collectionKeys);
  const keys = Object.keys(sorted);
  const parts = ["{"];
  keys.forEach((k, idx) => {
    const comma = idx < keys.length - 1 ? "," : "";
    const val = sorted[k];
    if (colSet.has(k) && Array.isArray(val)) {
      if (val.length === 0) {
        parts.push(`  ${JSON.stringify(k)}: []${comma}`);
      } else {
        parts.push(`  ${JSON.stringify(k)}: [`);
        val.forEach((item, j) => {
          const ic = j < val.length - 1 ? "," : "";
          parts.push(`    ${JSON.stringify(item)}${ic}`);
        });
        parts.push(`  ]${comma}`);
      }
    } else if (colSet.has(k) && val && typeof val === "object") {
      const subKeys = Object.keys(val);
      if (subKeys.length === 0) {
        parts.push(`  ${JSON.stringify(k)}: {}${comma}`);
      } else {
        parts.push(`  ${JSON.stringify(k)}: {`);
        subKeys.forEach((sk, j) => {
          const ic = j < subKeys.length - 1 ? "," : "";
          parts.push(`    ${JSON.stringify(sk)}: ${JSON.stringify(val[sk])}${ic}`);
        });
        parts.push(`  }${comma}`);
      }
    } else {
      const rendered = JSON.stringify(val, null, 2).replace(/\n/g, "\n  ");
      parts.push(`  ${JSON.stringify(k)}: ${rendered}${comma}`);
    }
  });
  parts.push("}");
  return parts.join("\n") + "\n";
}

function encodeLabelSafe(label) {
  if (/^[a-z0-9]+$/.test(label)) {
    return WINDOWS_RESERVED.has(label) ? `_${label}` : label;
  }
  const cps = [...label].map((ch) => ch.codePointAt(0).toString(16));
  return "u" + cps.join("-");
}

/**
 * Deterministic, collision-free, cross-platform relative path under `domains/`.
 * Subdomains shard alongside their parent root so every bucket stays well below
 * GitHub's 1,000-entry directory display cap and emoji names avoid NFD/NTFS issues.
 */
export function safeDomainFilePath(name) {
  const raw = String(name ?? "").trim();
  if (!raw || raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
    throw new Error(`INVALID_DOMAIN_NAME:${raw}`);
  }
  const parts = raw.split(".");
  if (parts.length > 2 || parts.some((p) => !p)) {
    throw new Error(`UNSUPPORTED_DOMAIN_DEPTH:${raw}`);
  }
  const isSub = parts.length === 2;
  const rootLabel = isSub ? parts[1] : parts[0];
  const encodedParts = parts.map(encodeLabelSafe);
  const fileName = `${encodedParts.join(".")}.json`;
  if (/^[a-z0-9]+$/.test(rootLabel)) {
    const rawBucket = rootLabel.length >= 2 ? rootLabel.slice(0, 2) : `${rootLabel}_`;
    const bucket = WINDOWS_RESERVED.has(rawBucket) ? `_${rawBucket}` : rawBucket;
    return `domains/${bucket}/${fileName}`;
  }
  const firstHex = rootLabel.codePointAt(0).toString(16).padStart(4, "0").slice(0, 2);
  return `domains/_emoji/${firstHex}/${fileName}`;
}

export function csvEscape(value, { neutralizeFormula = false } = {}) {
  let text = value == null ? "" : String(value);
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (neutralizeFormula && /^[=+\-@\t]/.test(text)) {
    text = "'" + text;
  }
  if (/[",\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function extractCurrentProfile(deed) {
  const metadata = Array.isArray(deed?.metadata) ? deed.metadata : [];
  const resetAt = Number.isInteger(deed?.profileResetAt) && deed.profileResetAt >= 0 ? deed.profileResetAt : 0;
  const activeEntry = metadata.length > resetAt ? metadata[metadata.length - 1] : null;
  if (!activeEntry || typeof activeEntry !== "object") {
    return {
      latestCid: metadata.length ? (metadata[metadata.length - 1]?.cid ?? null) : null,
      activeCid: null,
      currentProfile: null,
    };
  }
  const doc = activeEntry.document && typeof activeEntry.document === "object" ? activeEntry.document : {};
  const schema = typeof doc.schema === "string" ? doc.schema : null;
  const knownKeys = new Set(["schema", "version", "name", "rightsHash", "description", "poa", "btc", "eth", "image"]);
  const extra = {};
  for (const [k, v] of Object.entries(doc)) {
    if (!knownKeys.has(k) && v !== undefined) extra[k] = v;
  }
  return {
    latestCid: activeEntry.cid ?? null,
    activeCid: activeEntry.cid ?? null,
    currentProfile: {
      schema,
      version: typeof doc.version === "number" ? doc.version : null,
      cid: activeEntry.cid ?? null,
      description: typeof doc.description === "string" ? doc.description : null,
      poa: typeof doc.poa === "string" ? doc.poa : null,
      btc: typeof doc.btc === "string" ? doc.btc : null,
      eth: typeof doc.eth === "string" ? doc.eth : null,
      image: typeof doc.image === "string" ? doc.image : null,
      extra: Object.keys(extra).length ? sortKeysDeep(extra) : null,
    },
  };
}

export function toOwnershipCsv(domains) {
  const header = [
    "name",
    "kind",
    "parent",
    "owner",
    "is_primary",
    "retired",
    "generation",
    "deed_id",
    "metadata_schema",
    "latest_cid",
    "description",
    "poa",
    "btc",
    "eth",
    "image",
    "records_count",
    "file",
  ];
  const lines = [header.join(",")];
  for (const d of domains) {
    const p = d.currentProfile;
    const row = [
      csvEscape(d.name),
      csvEscape(d.kind),
      csvEscape(d.parent ?? ""),
      csvEscape(d.owner),
      d.isPrimary ? "true" : "false",
      d.retired ? "true" : "false",
      String(d.generation ?? 0),
      csvEscape(d.deedId),
      csvEscape(p?.schema ?? ""),
      csvEscape(d.latestCid ?? ""),
      csvEscape(p?.description ?? "", { neutralizeFormula: true }),
      csvEscape(p?.poa ?? ""),
      csvEscape(p?.btc ?? ""),
      csvEscape(p?.eth ?? ""),
      csvEscape(p?.image ?? ""),
      String(Array.isArray(d.records) ? d.records.length : 0),
      csvEscape(d.file),
    ];
    lines.push(row.join(","));
  }
  return lines.join("\n") + "\n";
}

function buildBranchReadme({ capturedAt, sourceUrl, sequence, stateHash, counts }) {
  const ghBase = `https://github.com/${REPO_SLUG}`;
  const rawBase = `https://raw.githubusercontent.com/${REPO_SLUG}/${BACKUP_BRANCH}`;
  return [
    "# PoA Domains — Public Ownership & Metadata Backup",
    "",
    "Automated public snapshot of every registered root domain, subdomain, current `poa1…` holder, Main (primary) domain assignment, and attached profile/metadata record on [poadomains.link](https://poadomains.link).",
    "",
    "## Latest Snapshot",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| **Captured (UTC)** | \`${capturedAt}\` |`,
    `| **Registry Sequence** | \`${sequence}\` |`,
    `| **State Hash** | \`${stateHash}\` |`,
    `| **Active Domains** | **${counts.active}** (${counts.roots} roots · ${counts.subdomains} subdomains) |`,
    `| **Retired Deeds** | ${counts.retired} |`,
    `| **Unique Holders** | **${counts.uniqueHolders}** (${counts.primaryNames} Main domains) |`,
    `| **Custom Profiles** | ${counts.withProfile} (${counts.withImageUri} with avatar URI/CID) |`,
    `| **Total Metadata Versions** | ${counts.metadataVersions} |`,
    `| **Source** | \`${sourceUrl}\` |`,
    "",
    "## Browse & Download",
    "",
    `- **Interactive Public Directory (GitHub Pages):** ${PAGES_ORIGIN}/registry/`,
    `- **Searchable Ownership Table (GitHub CSV):** [\`ownership.csv\`](${ghBase}/blob/${BACKUP_BRANCH}/ownership.csv) · [Raw CSV](${rawBase}/ownership.csv)`,
    `- **Full Canonical Ownership & Metadata JSON:** [\`ownership.json\`](${ghBase}/blob/${BACKUP_BRANCH}/ownership.json) · [Raw JSON](${rawBase}/ownership.json)`,
    `- **Holders Index (by \`poa1…\` address):** [\`holders.json\`](${ghBase}/blob/${BACKUP_BRANCH}/holders.json) · [Raw JSON](${rawBase}/holders.json)`,
    `- **Integrity Manifest (SHA-256 checksums):** [\`manifest.json\`](${ghBase}/blob/${BACKUP_BRANCH}/manifest.json) · [Raw JSON](${rawBase}/manifest.json)`,
    `- **Per-Domain Files & Git History:** [\`domains/\`](${ghBase}/tree/${BACKUP_BRANCH}/domains) (indexed by [\`domains/_index.json\`](${ghBase}/blob/${BACKUP_BRANCH}/domains/_index.json))`,
    `- **Documentation & Verification Guide:** [\`docs/PUBLIC-OWNERSHIP-BACKUPS.md\`](${ghBase}/blob/main/docs/PUBLIC-OWNERSHIP-BACKUPS.md)`,
    "",
    "## Verify Locally",
    "",
    "```sh",
    "git clone --branch registry-backups --single-branch https://github.com/maximusmaximus/poa-domains.git poa-backups",
    "node scripts/public-ownership-backup.mjs verify --dir poa-backups",
    "```",
    "",
    "*Public read-only mirror snapshot. No private keys, admin credentials, search logs, or private R2 backup keys are ever included.*",
    "",
  ].join("\n");
}

export function buildPublicOwnershipBackup(statePayload, options = {}) {
  const sourceUrl = String(options.sourceUrl || `${DEFAULT_SOURCE_ORIGIN}/v1/state`);
  const chainId = String(options.chainId || "poa-mainnet-1");
  const capturedAt = String(options.capturedAt || new Date().toISOString());

  if (!statePayload || typeof statePayload !== "object") {
    throw new Error("INVALID_STATE_PAYLOAD");
  }
  const state = statePayload.state && typeof statePayload.state === "object" ? statePayload.state : statePayload;
  const sequence = state.sequence;
  const stateHash = statePayload.stateHash || state.stateHash || null;
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new Error("INVALID_STATE_SEQUENCE");
  }
  if (typeof stateHash !== "string" || !/^[0-9a-f]{64}$/i.test(stateHash)) {
    throw new Error("INVALID_STATE_HASH");
  }
  if (!state.names || typeof state.names !== "object" || !state.deeds || typeof state.deeds !== "object") {
    throw new Error("MISSING_NAMES_OR_DEEDS");
  }

  const deedsById = state.deeds;
  const primaryNamesRaw = state.primaryNames && typeof state.primaryNames === "object" ? state.primaryNames : {};
  const primaryNames = {};
  for (const owner of Object.keys(primaryNamesRaw).sort()) {
    const val = primaryNamesRaw[owner];
    if (typeof val === "string" && val.trim()) primaryNames[owner] = val.trim();
  }

  // Collect all active deeds referenced by `state.names`, plus any retired deeds in `state.deeds`
  // so nothing owned or previously registered is silently omitted.
  const activeDeedIds = new Set();
  const recordsList = [];
  const usedPaths = new Set();

  const sortedNames = Object.keys(state.names).sort((a, b) => a.localeCompare(b, "en"));
  for (const name of sortedNames) {
    const nameEntry = state.names[name];
    const deedId = nameEntry?.activeId;
    if (!deedId) continue;
    const deed = deedsById[deedId];
    if (!deed || typeof deed !== "object") continue;
    activeDeedIds.add(deedId);
    const parentDeed = deed.parentId ? deedsById[deed.parentId] : null;
    const isSub = name.includes(".");
    const parentName = parentDeed?.name ?? (isSub ? name.slice(name.indexOf(".") + 1) : null);
    const { latestCid, activeCid, currentProfile } = extractCurrentProfile(deed);
    const resetAt = Number.isInteger(deed.profileResetAt) && deed.profileResetAt >= 0 ? deed.profileResetAt : 0;
    const metadataRaw = Array.isArray(deed.metadata) ? deed.metadata : [];
    const metadataHistory = metadataRaw.map((entry, idx) => ({
      version: idx + 1,
      cid: entry?.cid ?? null,
      archived: idx < resetAt,
      document: sortKeysDeep(entry?.document ?? null),
    }));
    const records = Array.isArray(deed.records) ? sortKeysDeep(deed.records) : [];
    const previousFields = Array.isArray(deed.previousFields) ? sortKeysDeep(deed.previousFields) : [];
    const file = safeDomainFilePath(name);
    if (usedPaths.has(file)) throw new Error(`DUPLICATE_DOMAIN_FILE_PATH:${file}`);
    usedPaths.add(file);

    recordsList.push({
      name,
      kind: isSub ? "subdomain" : "root",
      parent: parentName,
      parentId: deed.parentId ?? null,
      deedId: deed.id ?? deedId,
      generation: typeof deed.generation === "number" ? deed.generation : (nameEntry?.generation ?? 1),
      retired: Boolean(deed.retired),
      owner: String(deed.owner ?? ""),
      ownerVersion: typeof deed.ownerVersion === "number" ? deed.ownerVersion : 1,
      isPrimary: primaryNames[deed.owner] === name,
      rights: deed.rights ?? null,
      rightsHash: deed.rightsHash ?? null,
      expiry: deed.expiry ?? null,
      renewals: typeof deed.renewals === "number" ? deed.renewals : 0,
      version: typeof deed.version === "number" ? deed.version : 1,
      lock: deed.lock ?? null,
      encumbranceVersion: typeof deed.encumbranceVersion === "number" ? deed.encumbranceVersion : 0,
      profileResetAt: resetAt,
      metadataCount: metadataHistory.length,
      latestCid,
      activeCid,
      currentProfile,
      metadataHistory,
      records,
      recordsVersion: typeof deed.recordsVersion === "number" ? deed.recordsVersion : 0,
      previousFields,
      file,
    });
  }

  let retiredCount = 0;
  for (const [deedId, deed] of Object.entries(deedsById)) {
    if (activeDeedIds.has(deedId) || !deed || typeof deed !== "object") continue;
    if (deed.retired) retiredCount++;
  }

  const holdersMap = new Map();
  let roots = 0;
  let subdomains = 0;
  let withProfile = 0;
  let withImageUri = 0;
  let withRecords = 0;
  let metadataVersions = 0;

  for (const d of recordsList) {
    if (!d.retired) {
      if (d.kind === "subdomain") subdomains++;
      else roots++;
      if (!holdersMap.has(d.owner)) {
        holdersMap.set(d.owner, {
          owner: d.owner,
          primaryName: primaryNames[d.owner] ?? null,
          totalCount: 0,
          rootCount: 0,
          subdomainCount: 0,
          roots: [],
          subdomains: [],
        });
      }
      const h = holdersMap.get(d.owner);
      h.totalCount++;
      if (d.kind === "subdomain") {
        h.subdomainCount++;
        h.subdomains.push(d.name);
      } else {
        h.rootCount++;
        h.roots.push(d.name);
      }
    }
    metadataVersions += d.metadataCount;
    if (d.currentProfile?.schema === "poa-domains.profile.v1") withProfile++;
    if (d.currentProfile?.image) withImageUri++;
    if (d.records.length > 0) withRecords++;
  }

  const holdersList = [...holdersMap.values()].sort(
    (a, b) => b.totalCount - a.totalCount || a.owner.localeCompare(b.owner, "en"),
  );

  const counts = {
    total: recordsList.length,
    active: roots + subdomains,
    retired: retiredCount,
    roots,
    subdomains,
    uniqueHolders: holdersList.length,
    primaryNames: Object.keys(primaryNames).length,
    withProfile,
    withImageUri,
    withRecords,
    metadataVersions,
  };

  const ownership = {
    schemaVersion: OWNERSHIP_SCHEMA_VERSION,
    capturedAt,
    sourceUrl,
    chainId,
    sequence,
    stateHash: stateHash.toLowerCase(),
    configHash: state.configHash ?? null,
    revision: state.revision ?? null,
    observedServerTime: statePayload.observedServerTime ?? state.time ?? null,
    counts,
    primaryNames,
    domains: recordsList,
  };

  const holders = {
    schemaVersion: HOLDERS_SCHEMA_VERSION,
    capturedAt,
    sourceUrl,
    chainId,
    sequence,
    stateHash: stateHash.toLowerCase(),
    totalHolders: holdersList.length,
    holders: holdersList,
  };

  const indexEntries = {};
  const domainFiles = {};
  for (const d of recordsList) {
    indexEntries[d.name] = {
      kind: d.kind,
      parent: d.parent,
      owner: d.owner,
      isPrimary: d.isPrimary,
      retired: d.retired,
      deedId: d.deedId,
      latestCid: d.latestCid,
      schema: d.currentProfile?.schema ?? null,
      hasProfile: d.currentProfile?.schema === "poa-domains.profile.v1",
      hasImage: Boolean(d.currentProfile?.image),
      file: d.file,
    };
    const perDomainDoc = {
      schemaVersion: OWNERSHIP_SCHEMA_VERSION,
      capturedAt,
      sequence,
      stateHash: stateHash.toLowerCase(),
      ...d,
    };
    domainFiles[d.file] = canonicalJson(perDomainDoc);
  }

  const index = {
    schemaVersion: INDEX_SCHEMA_VERSION,
    capturedAt,
    sequence,
    stateHash: stateHash.toLowerCase(),
    count: recordsList.length,
    domains: indexEntries,
  };

  const ownershipJson = canonicalLineCollectionJson(ownership, ["domains", "primaryNames"]);
  const holdersJson = canonicalLineCollectionJson(holders, ["holders"]);
  const indexJson = canonicalLineCollectionJson(index, ["domains"]);
  const csv = toOwnershipCsv(recordsList);
  const readme = buildBranchReadme({
    capturedAt,
    sourceUrl,
    sequence,
    stateHash: stateHash.toLowerCase(),
    counts,
  });

  const allFiles = {
    "ownership.json": ownershipJson,
    "ownership.csv": csv,
    "holders.json": holdersJson,
    "domains/_index.json": indexJson,
    ...domainFiles,
  };

  const fileDigests = {};
  for (const rel of Object.keys(allFiles).sort()) {
    const content = allFiles[rel];
    assertNoSecretText(content, rel);
    fileDigests[rel] = {
      bytes: Buffer.byteLength(content, "utf8"),
      sha256: sha256Hex(content),
    };
  }
  assertNoSecretText(readme, "README.md");

  const coreFiles = ["ownership.json", "ownership.csv", "holders.json", "domains/_index.json"];
  const coreDigestInput = coreFiles.map((f) => `${f}:${fileDigests[f].sha256}`).join("\n");

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    capturedAt,
    sourceUrl,
    chainId,
    sequence,
    stateHash: stateHash.toLowerCase(),
    configHash: state.configHash ?? null,
    counts,
    coreSha256: sha256Hex(coreDigestInput),
    fileCount: Object.keys(fileDigests).length,
    files: fileDigests,
  };

  const manifestJson = canonicalLineCollectionJson(manifest, ["files"]);

  return {
    manifest,
    manifestJson,
    ownership,
    ownershipJson,
    holders,
    holdersJson,
    index,
    indexJson,
    csv,
    readme,
    domainFiles,
    allFiles: {
      "README.md": readme,
      "manifest.json": manifestJson,
      ...allFiles,
    },
  };
}

export function checkMonotonicity(prevManifest, nextManifest, { allowDrop = false, force = false } = {}) {
  if (!prevManifest) {
    return { action: "write", reason: "initial-snapshot" };
  }
  const prevSeq = Number(prevManifest.sequence ?? 0);
  const nextSeq = Number(nextManifest.sequence ?? 0);
  const prevHash = String(prevManifest.stateHash ?? "").toLowerCase();
  const nextHash = String(nextManifest.stateHash ?? "").toLowerCase();

  if (nextSeq < prevSeq) {
    throw new Error(`SEQUENCE_REGRESSION:${nextSeq}<${prevSeq}`);
  }
  if (!force && nextSeq === prevSeq && prevHash && prevHash === nextHash) {
    return { action: "skip", reason: "unchanged" };
  }
  const prevActive = Number(prevManifest.counts?.active ?? 0);
  const nextActive = Number(nextManifest.counts?.active ?? 0);
  if (!allowDrop && prevActive >= 20 && nextActive < Math.floor(prevActive * 0.9)) {
    throw new Error(`UNEXPECTED_ACTIVE_DROP:${nextActive}<${prevActive}`);
  }
  return { action: "write", reason: nextSeq === prevSeq ? "forced-or-hash-update" : "sequence-advanced" };
}

export function writePublicOwnershipBackup(outDir, bundle) {
  const root = path.resolve(outDir);
  fs.mkdirSync(root, { recursive: true });

  // Remove any previously written domain files that are no longer in the manifest (keeps branch exact)
  const domainsDir = path.join(root, "domains");
  if (fs.existsSync(domainsDir)) {
    fs.rmSync(domainsDir, { recursive: true, force: true });
  }

  for (const [rel, content] of Object.entries(bundle.allFiles)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content.replace(/\r\n/g, "\n"), "utf8");
  }

  return verifyPublicOwnershipBackup(root);
}

export function verifyPublicOwnershipBackup(dir) {
  const root = path.resolve(dir);
  const manifestPath = path.join(root, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error("MISSING_MANIFEST");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(`UNEXPECTED_MANIFEST_SCHEMA:${manifest.schemaVersion}`);
  }
  if (!manifest.files || typeof manifest.files !== "object") {
    throw new Error("INVALID_MANIFEST_FILES");
  }

  const expectedFiles = new Set(Object.keys(manifest.files));
  for (const required of ["ownership.json", "ownership.csv", "holders.json", "domains/_index.json"]) {
    if (!expectedFiles.has(required)) throw new Error(`MISSING_REQUIRED_MANIFEST_ENTRY:${required}`);
  }

  for (const [rel, meta] of Object.entries(manifest.files)) {
    if (rel.includes("..") || path.isAbsolute(rel)) throw new Error(`UNSAFE_MANIFEST_PATH:${rel}`);
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) throw new Error(`MISSING_BACKUP_FILE:${rel}`);
    const raw = fs.readFileSync(full, "utf8");
    if (raw.includes("\r\n")) throw new Error(`CRLF_IN_BACKUP_FILE:${rel}`);
    assertNoSecretText(raw, rel);
    const bytes = Buffer.byteLength(raw, "utf8");
    const digest = sha256Hex(raw);
    if (bytes !== meta.bytes) throw new Error(`BYTE_LENGTH_MISMATCH:${rel}:${bytes}!=${meta.bytes}`);
    if (digest !== meta.sha256) throw new Error(`SHA256_MISMATCH:${rel}`);
  }

  // Ensure no unindexed files exist under domains/
  const domainsDir = path.join(root, "domains");
  if (fs.existsSync(domainsDir)) {
    for (const entry of fs.readdirSync(domainsDir, { recursive: true })) {
      const norm = String(entry).replaceAll("\\", "/");
      const full = path.join(domainsDir, norm);
      if (fs.lstatSync(full).isDirectory()) continue;
      const rel = `domains/${norm}`;
      if (!expectedFiles.has(rel)) throw new Error(`UNINDEXED_DOMAIN_FILE:${rel}`);
    }
  }

  // Cross-check core digest & ownership count consistency
  const coreFiles = ["ownership.json", "ownership.csv", "holders.json", "domains/_index.json"];
  const recomputedCore = sha256Hex(coreFiles.map((f) => `${f}:${manifest.files[f].sha256}`).join("\n"));
  if (recomputedCore !== manifest.coreSha256) {
    throw new Error("CORE_SHA256_MISMATCH");
  }
  const ownership = JSON.parse(fs.readFileSync(path.join(root, "ownership.json"), "utf8"));
  const index = JSON.parse(fs.readFileSync(path.join(root, "domains/_index.json"), "utf8"));
  const holders = JSON.parse(fs.readFileSync(path.join(root, "holders.json"), "utf8"));
  if (ownership.sequence !== manifest.sequence || ownership.stateHash !== manifest.stateHash) {
    throw new Error("OWNERSHIP_MANIFEST_HEAD_MISMATCH");
  }
  if (ownership.domains.length !== index.count || Object.keys(index.domains).length !== ownership.domains.length) {
    throw new Error("INDEX_COUNT_MISMATCH");
  }
  if (holders.totalHolders !== manifest.counts.uniqueHolders) {
    throw new Error("HOLDERS_COUNT_MISMATCH");
  }

  return {
    status: "verified",
    sequence: manifest.sequence,
    stateHash: manifest.stateHash,
    fileCount: Object.keys(manifest.files).length,
    counts: manifest.counts,
  };
}

async function fetchJsonWithRetry(url, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { accept: "application/json", "x-poa-fresh": "1" },
        redirect: "error",
      });
      if (!res.ok) throw new Error(`HTTP_${res.status}:${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i++; }
    }
  }
  return { cmd, flags };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "verify") {
    const dir = flags.dir;
    if (!dir) throw new Error("Usage: verify --dir <backup-dir>");
    const result = verifyPublicOwnershipBackup(dir);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (cmd === "export") {
    const origin = String(flags.source || DEFAULT_SOURCE_ORIGIN).replace(/\/+$/, "");
    const outDir = flags.out;
    if (!outDir) throw new Error("Usage: export --out <dir> [--source <origin>] [--prev-manifest <path>]");
    const stateUrl = `${origin}/v1/state`;
    const capsUrl = `${origin}/v1/capabilities`;
    const [statePayload, capsPayload] = await Promise.all([
      fetchJsonWithRetry(stateUrl),
      fetchJsonWithRetry(capsUrl).catch(() => null),
    ]);
    const bundle = buildPublicOwnershipBackup(statePayload, {
      sourceUrl: stateUrl,
      chainId: capsPayload?.chainId || "poa-mainnet-1",
    });

    let prevManifest = null;
    const prevPath = flags["prev-manifest"];
    if (prevPath && fs.existsSync(prevPath)) {
      prevManifest = JSON.parse(fs.readFileSync(prevPath, "utf8"));
    }
    const decision = checkMonotonicity(prevManifest, bundle.manifest, {
      allowDrop: Boolean(flags["allow-drop"]),
      force: Boolean(flags.force),
    });

    if (decision.action === "skip") {
      console.log(JSON.stringify({
        status: "unchanged",
        changed: false,
        sequence: bundle.manifest.sequence,
        stateHash: bundle.manifest.stateHash,
        counts: bundle.manifest.counts,
      }, null, 2));
      return;
    }

    const verified = writePublicOwnershipBackup(outDir, bundle);
    console.log(JSON.stringify({
      status: "exported",
      changed: true,
      reason: decision.reason,
      ...verified,
    }, null, 2));
    return;
  }
  throw new Error("Usage: node scripts/public-ownership-backup.mjs <export|verify> [options]");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
