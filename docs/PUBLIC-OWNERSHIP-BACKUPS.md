# Public Domain Ownership List & GitHub Backups

PoA Domains publishes an automated, **public**, independently verifiable backup of every registered root domain, subdomain, current `poa1…` holder, Main (primary) domain assignment, and attached profile/metadata record on GitHub and GitHub Pages.

- **Interactive Public Directory (GitHub Pages):** https://maximusmaximus.github.io/poa-domains/registry/
- **GitHub Backup Branch (`registry-backups`):** https://github.com/maximusmaximus/poa-domains/tree/registry-backups
- **Searchable Ownership Table on GitHub (CSV):** https://github.com/maximusmaximus/poa-domains/blob/registry-backups/ownership.csv
- **Direct Mirror Downloads (GitHub Pages):**
  - [`ownership.json`](https://maximusmaximus.github.io/poa-domains/registry/ownership.json) — complete canonical ownership & metadata snapshot
  - [`ownership.csv`](https://maximusmaximus.github.io/poa-domains/registry/ownership.csv) — flat spreadsheet export
  - [`holders.json`](https://maximusmaximus.github.io/poa-domains/registry/holders.json) — ownership grouped by `poa1…` holder address
  - [`manifest.json`](https://maximusmaximus.github.io/poa-domains/registry/manifest.json) — `sequence`, `stateHash`, `coreSha256`, and per-file SHA-256 checksums

---

## How the Two-Layer Backup Architecture Works

| Layer | Location | Visibility | Contents | Purpose |
| --- | --- | --- | --- | --- |
| **Layer 1: Public Ownership & Metadata Archive** *(this document)* | GitHub `registry-backups` branch + GitHub Pages `/registry/` | **Public** | Every root domain & subdomain, current `poa1…` holder, Main domain map, active profiles, full metadata version history (JSON + avatar URIs/CIDs), and attached records | Transparent public record of ownership & profiles, independent of Cloudflare, with full Git commit history per domain |
| **Layer 2: Encrypted Registry Journal Backup** ([`docs/cloudflare-backups.md`](cloudflare-backups.md)) | Private Cloudflare R2 (`poadomains-registry-backups`) | **Private** | Full signed Durable Object SQLite `journal`, immutable bootstrap config, and RSA-OAEP-4096 encrypted role keys | Exact Durable Object disaster recovery and cryptographic replay |

---

## Automated Update Schedule & Pipeline

The workflow [`.github/workflows/public-ownership-backup.yml`](../.github/workflows/public-ownership-backup.yml) runs **every 6 hours** (`cron: "15 */6 * * *"`) and can also be triggered manually (`workflow_dispatch`):

1. **Read-only public fetch:** Requests only unauthenticated `GET https://poadomains.link/v1/state` and `GET https://poadomains.link/v1/capabilities`. Never accesses private keys, admin tokens, user IPs, or search logs.
2. **Canonical export:** Runs [`scripts/public-ownership-backup.mjs`](../scripts/public-ownership-backup.mjs) to build deterministically sorted JSON, CSV, holder index, per-domain files, and SHA-256 `manifest.json`.
3. **Fail-closed safety guards:**
   - Rejects malformed JSON, missing `stateHash`, or non-integer `sequence`.
   - Enforces **monotonicity** (`next.sequence >= prev.sequence`) — refuses to commit if an upstream read regresses.
   - Enforces a **non-regression drop guard** — aborts if active deed count unexpectedly drops by more than 10% compared to the prior verified snapshot.
   - Screens all generated output for secret/credential patterns (`assertNoSecretText`).
   - **Skips committing when `(sequence, stateHash)` is unchanged**, preventing noisy empty commits.
4. **Orphan branch isolation:** Commits strictly to the dedicated `registry-backups` branch so `main` code history and PR workflows stay clean.
5. **Automatic GitHub Pages sync:** When `public-ownership-backup` completes, [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) verifies `origin/registry-backups` against `manifest.json` SHA-256 checksums and embeds the fresh `manifest.json`, `ownership.json`, `ownership.csv`, and `holders.json` into `https://maximusmaximus.github.io/poa-domains/registry/`.

---

## Archive Structure & Schemas

```text
registry-backups/
├── README.md                  # Human-readable summary of latest sequence, stateHash & counts
├── manifest.json              # Integrity root (sequence, stateHash, coreSha256, per-file SHA-256)
├── ownership.json             # Complete canonical JSON of all domains, subdomains, holders & metadata
├── ownership.csv              # Spreadsheet-friendly table (renders searchable directly on GitHub)
├── holders.json               # Reverse index grouped by poa1… holder address
└── domains/
    ├── _index.json            # O(1) lookup map: name -> { owner, parent, deedId, latestCid, file }
    └── <bucket>/<key>.json    # 1 pretty-printed JSON file per domain/subdomain with full Git history
```

### Per-Domain File Paths & Sharding
- ASCII domains shard by the first 2 characters of their root label (subdomains shard alongside their parent root so every directory stays well below GitHub's 1,000-entry display cap):
  - `ai` → `domains/ai/ai.json`
  - `shop.ai` → `domains/ai/shop.ai.json`
- Non-ASCII / emoji domains use deterministic Unicode code-point filenames under `domains/_emoji/<first-hex-2>/` (preventing macOS NFD normalization or Windows filename collisions):
  - `🚀` → `domains/_emoji/1f/u1f680.json`
  - `shop.🚀` → `domains/_emoji/1f/shop.u1f680.json`

### Domain Entry Schema (`poa-domains.public-ownership.v1`)

Every entry in `ownership.json` (`domains[]`) and each individual file under `domains/` includes:

| Field | Description |
| --- | --- |
| `name`, `kind`, `parent`, `parentId` | Canonical domain name, `"root"` or `"subdomain"`, parent root name, and parent deed ID |
| `deedId`, `generation`, `version`, `retired` | Deed identity, registration generation, state version, and retirement status |
| `owner`, `ownerVersion`, `isPrimary` | Current `poa1…` holder address, ownership transfer counter, and whether this name is the holder's Main (primary) domain |
| `rights`, `rightsHash`, `expiry`, `renewals`, `lock` | Deed permanence (`"permanent"`), cryptographic rights hash, expiry (`null` for permanent), and active escrow lock if listed/auctioned |
| `profileResetAt`, `latestCid`, `activeCid` | Transfer profile boundary (entries before `profileResetAt` belong to prior holders and are marked `archived: true` in `metadataHistory`) |
| `currentProfile` | Active profile/metadata summary (`schema`, `version`, `cid`, `description`, `poa`, `btc`, `eth`, `image` URI/CID, and any `extra` fields); `null` if reset after transfer |
| `metadataHistory[]` | Complete ordered array of all metadata versions (`version`, `cid`, `archived`, `document`) |
| `records[]`, `recordsVersion`, `previousFields[]` | Attached deed records (`service`, `wallet`, `ipfs`) and archived pre-transfer snapshots |
| `file` | Relative path under `domains/` on the `registry-backups` branch |

> **Media policy:** Profile metadata JSON and `image` URIs/CIDs (`ipfs://…` or `https://…`) are archived in full. Binary image files are intentionally not stored in Git to keep repository clones lightweight.

---

## Local Export & Independent Verification

Anyone can clone the `registry-backups` branch and verify every SHA-256 digest, cross-file count, and `coreSha256` locally with zero external dependencies (Node.js 22.15+):

```sh
# 1. Verify an existing checkout of the registry-backups branch
git clone --branch registry-backups --single-branch https://github.com/maximusmaximus/poa-domains.git poa-backups
node scripts/public-ownership-backup.mjs verify --dir poa-backups

# 2. Cross-check stateHash & sequence directly against live poadomains.link
curl -s https://poadomains.link/v1/state | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log({ sequence: d.state.sequence, stateHash: d.stateHash });'

# 3. Run a local on-demand export to a temporary folder
node scripts/public-ownership-backup.mjs export --source https://poadomains.link --out ./tmp-backup
```
