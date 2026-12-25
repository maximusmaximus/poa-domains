# PoA Domains — Public Ownership & Metadata Backup

Automated public snapshot of every registered root domain, subdomain, current `poa1…` holder, Main (primary) domain assignment, and attached profile/metadata record on [poadomains.link](https://poadomains.link).

## Latest Snapshot

| Metric | Value |
| --- | --- |
| **Captured (UTC)** | `2026-12-25T13:36:05.392Z` |
| **Registry Sequence** | `12197` |
| **State Hash** | `624a2f27490d1afe13c27f63b14095ea91534997abd3e5765325fdb8e0c78c7d` |
| **Active Domains** | **14959** (10296 roots · 4663 subdomains) |
| **Retired Deeds** | 0 |
| **Unique Holders** | **4509** (51 Main domains) |
| **Custom Profiles** | 33 (29 with avatar URI/CID) |
| **Total Metadata Versions** | 15014 |
| **Source** | `https://poadomains.link/v1/state` |

## Browse & Download

- **Interactive Public Directory (GitHub Pages):** https://maximusmaximus.github.io/poa-domains/registry/
- **Searchable Ownership Table (GitHub CSV):** [`ownership.csv`](https://github.com/maximusmaximus/poa-domains/blob/registry-backups/ownership.csv) · [Raw CSV](https://raw.githubusercontent.com/maximusmaximus/poa-domains/registry-backups/ownership.csv)
- **Full Canonical Ownership & Metadata JSON:** [`ownership.json`](https://github.com/maximusmaximus/poa-domains/blob/registry-backups/ownership.json) · [Raw JSON](https://raw.githubusercontent.com/maximusmaximus/poa-domains/registry-backups/ownership.json)
- **Holders Index (by `poa1…` address):** [`holders.json`](https://github.com/maximusmaximus/poa-domains/blob/registry-backups/holders.json) · [Raw JSON](https://raw.githubusercontent.com/maximusmaximus/poa-domains/registry-backups/holders.json)
- **Integrity Manifest (SHA-256 checksums):** [`manifest.json`](https://github.com/maximusmaximus/poa-domains/blob/registry-backups/manifest.json) · [Raw JSON](https://raw.githubusercontent.com/maximusmaximus/poa-domains/registry-backups/manifest.json)
- **Per-Domain Files & Git History:** [`domains/`](https://github.com/maximusmaximus/poa-domains/tree/registry-backups/domains) (indexed by [`domains/_index.json`](https://github.com/maximusmaximus/poa-domains/blob/registry-backups/domains/_index.json))
- **Documentation & Verification Guide:** [`docs/PUBLIC-OWNERSHIP-BACKUPS.md`](https://github.com/maximusmaximus/poa-domains/blob/main/docs/PUBLIC-OWNERSHIP-BACKUPS.md)

## Verify Locally

```sh
git clone --branch registry-backups --single-branch https://github.com/maximusmaximus/poa-domains.git poa-backups
node scripts/public-ownership-backup.mjs verify --dir poa-backups
```

*Public read-only mirror snapshot. No private keys, admin credentials, search logs, or private R2 backup keys are ever included.*
