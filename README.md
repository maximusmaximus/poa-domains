# PoA Domains — Public Ownership & Metadata Backup

Automated public snapshot of every registered root domain, subdomain, current `poa1…` holder, Main (primary) domain assignment, and attached profile/metadata record on [poadomains.link](https://poadomains.link).

## Latest Snapshot

| Metric | Value |
| --- | --- |
| **Captured (UTC)** | `2026-12-03T19:29:44.566Z` |
| **Registry Sequence** | `4971` |
| **State Hash** | `0a12df45bbc1d1df68d9035ba93d2b3df75e32555ee20eb0b5a46590f4c36e25` |
| **Active Domains** | **8912** (4282 roots · 4630 subdomains) |
| **Retired Deeds** | 0 |
| **Unique Holders** | **4492** (24 Main domains) |
| **Custom Profiles** | 30 (27 with avatar URI/CID) |
| **Total Metadata Versions** | 8948 |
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
