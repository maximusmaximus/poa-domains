# Production Cloudflare Hosting

Production runs on a **two-Worker Cloudflare architecture** fronting a single-writer
SQLite Durable Object. `src/app.ts`, the filesystem Node server, and Docker are local
development only. `livePoA:false`, the registry signing domain, state-machine semantics,
and economics are retained. Hosting does not establish native PoA consensus, ownership,
balances, or transaction finality.

## Two-Worker Production Topology

| Worker | Config & Entry | Host / Binding | Role |
| --- | --- | --- | --- |
| **`poadomains-web`** *(Edge Front Door)* | `wrangler.web.jsonc` / `cloudflare/web-worker.ts` | Custom domain `https://poadomains.link` (`poadomains-web.maxinfeld-artshow.workers.dev`) | Serves static Web Explorer assets, immutable `?v=` JS/CSS/font, deep-link HTML shells (`/d/*`, `/p/*`), discovery documents, `Accept: text/markdown` negotiation, and per-POP SWR + `ETag`/`304` edge caching (`cloudflare/edge-cache.ts`). Forwards dynamic API/MCP/health traffic to `poadomains-registry` over the internal Cloudflare Service Binding (`REGISTRY_API`). |
| **`poadomains-registry`** *(Authoritative Backend)* | `wrangler.jsonc` / `cloudflare/worker.ts` | Internal Service Binding `REGISTRY_API` (`https://poadomains-registry.maxinfeld-artshow.workers.dev`) | Hosts the singleton SQLite Durable Object (`PoaRegistry` / `poa-mainnet-registry-v1`), deterministic registry engine, Ed25519/Base58 auth, POA escrow & automatic zero-handover settlement, in-DO `/v1/activity`, `/mcp`, rate limiters, and R2 bindings. |

Health reports `durability: durable-object-sqlite`. Bootstrap Ed25519 role keys are
generated once inside the Durable Object and are never returned by an endpoint.
Private R2 buckets hold scheduled RSA-OAEP-4096 encrypted backups (`BACKUPS`, see
`docs/cloudflare-backups.md`), profile avatars/JSON (`PROFILES`, paired with Pinata
pinning), and search logs (`SEARCH_LOGS`). Escrow has separate live policy variables
and Cloudflare secret bindings; never redeploy the committed disabled defaults over
those live values (see the [reviewed deployment gate](worker-deploy.md)). The existing
Worker `artshow-crypto-cron` is untouched. Configured public explorer URL:
`https://poadomains.link`.

## Design

### Edge UI & Caching (`poadomains-web`)

- Workers Static Assets serves the Web Explorer (`reference-web/`), content-hashed
  `?v=` JS/CSS bundles, and pinned Unicode 17 Xero Emoji COLRv1 font
  (`domain-emoji.a5ec1ef950064a71.woff2`). `_headers` supplies MIME, CSP, and
  `Cache-Control: public, max-age=31536000, immutable` on JS/CSS and the fingerprinted
  font.
- Static assets, deep-link shells, `/llms.txt`, `/.well-known/*`, `/openapi.json`,
  `/robots.txt`, and `/auth.md` are handled directly at the edge with zero Durable
  Object hops.
- `cloudflare/edge-cache.ts` caches strictly allowlisted public read-only JSON feeds
  in per-POP `caches.default` using Stale-While-Revalidate (`ctx.waitUntil`), weak
  `ETag`/`304 Not Modified`, and in-isolate coalescing:
  - `/v1/capabilities`: `5m` fresh / `10m` SWR
  - `/v1/state`, `/v1/escrow/market`, `/v1/escrow/subnames`: `8s` fresh / `25s` SWR
  - `/v1/activity` (with canonicalized query keys): `6s` fresh / `20s` SWR
  - Clients can force an immediate origin refresh with `x-poa-fresh: 1` (used by the
    UI manual Refresh button).
- Every write (`POST`), `Authorization` header, `/mcp`, `/v1/nonce`, `/v1/quote`,
  `/v1/receipts/*`, `/v1/escrow/account`, `/v1/escrow/domain`, `/v1/escrow/intents/*`,
  `/v1/network-status`, `/v1/treasury`, and admin endpoint bypasses edge cache
  completely and hits `poadomains-registry` via `REGISTRY_API`.

### Authoritative Registry & Durable Object (`poadomains-registry`)

- `REGISTRY.getByName("poa-mainnet-registry-v1")` is the sole writer for this entire
  registry. Do not change that name, binding, or class on upgrades without a reviewed
  migration. The global ledger currently requires atomic cross-name/balance operations,
  so it is deliberately not sharded.
- The original Engine is reused unmodified. A subclass reports `durable-object-sqlite`
  consistently in health, capabilities, state, and receipts, not `fsynced-journal`.
- A SQLite transaction stores immutable configuration, all five generated Ed25519 role
  keys/principals, and the 15 showcase seed commits atomically on first initialization.
  Keys are generated once, stored only in private DO storage, checked against the pinned
  principals on restoration, and never returned by an endpoint. Private bootstrap uses a
  bounded private JSON codec (multiline PEMs); public intents and journal records retain
  the strict public JSON parser. Initialization errors are sanitized.
- Hash-chained commits remain the authoritative log. Restoration replays signatures,
  sequence, checksums, policy binding, and state hashes before accepting traffic.
- Public `/v1/state` serialization is cached per committed sequence inside the DO, and
  `/v1/activity` slices directly inside `PoaRegistry.activityFeed()` so polling clients
  do not force multi-MB state transfers over DO RPC.
- The synchronous append seam uses SQLite transactions, with no awaits between version/
  nonce reads and append. RPC output gates are left enabled, preventing successful
  acknowledgment before storage confirmation. Storage faults discard the object; the
  caller gets an unknown outcome and must query its original receipt, not sign a new intent.
- Fixed-size bounded HTTP decoding, exact content type, browser-write rejection,
  Cloudflare Rate Limiters (`MCP_RATE_LIMITER` 60/min, `MEDIA_UPLOAD_LIMITER` 10/min),
  and no-store dynamic responses are retained. Signed requests are not retried by this adapter.
- Logs sample at `1.0` on both Workers so error events are not discarded; traces sample at `0.01`.
- The Workers and CLI allowlist `poadomains.link` and the exact `workers.dev` hostnames
  above (not arbitrary `workers.dev`). The retired `poadomains.grok.me` / `*.grok.me`
  hosts are no longer accepted.

## Local Verification

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm run cf:typecheck
npm run cf:test
npm run cf:dry-run
npm run cf:web:dry-run
npm run cf:dev
```

`cf:test` runs real local workerd/SQLite on `127.0.0.1:18879`, launches a rendered browser,
submits locally generated signed intents, tests concurrent nonce/idempotency/security
rules, fully stops and restarts Wrangler using the same `.local-cf-state` path, and compares
all principals, every state table, state hash, and receipts. It stops its own servers.
Do not run it concurrently with `cf:dev` on the same port or persistence path.
It records public evidence in `cloudflare/test/evidence/`; the directory is ignored.
Browser binaries must be installed locally for the Playwright smoke.

`.local-cf-state/` contains private bootstrap keys. It is ignored and restricted by the
harness; never commit, upload, or expose it. Removing it resets this local registry's
identity and history. Local SQLite persistence is **not proof of replicated cloud
durability or remote PITR**. The identical durability string names the storage backend;
local mode is explicitly declared in test reports.

Do not publish or import local private key data from `.local-cf-state/`.

## Two-Lane Production Deployments

Production upgrades never use an ad-hoc `wrangler deploy`. Changes are classified by
`scripts/deploy-changes.mjs`:

- **Edge UI / Web Worker / Docs (`deploy-web.yml`):** Deploys `poadomains-web` alone
  (`wrangler.web.jsonc`) with **0 ms Durable Object restart** when changes touch only
  `reference-web/`, `docs/`, `README.md`, `SECURITY.md`, or edge-worker files.
- **Authoritative Backend (`deploy-worker.yml`):** Protected `production` environment
  requiring Max's review; verifies green `main` CI and live escrow policy, dry-runs
  locally, and deploys `poadomains-registry` with `--keep-vars --strict` so live escrow
  variables and secrets are preserved. See [Operator prerequisites and safety tests](worker-deploy.md).

## Explorer Host & TLS

`PUBLIC_EXPLORER_URL` is `https://poadomains.link`. The `poadomains.link` zone lives in the
configured account and is bound to **`poadomains-web`** as a Cloudflare Custom Domain via
`routes: [{ pattern: "poadomains.link", custom_domain: true }]` in `wrangler.web.jsonc`.
The zone uses Full (strict) TLS, Always Use HTTPS, minimum TLS 1.2, and Automatic HTTPS
Rewrites; `www.poadomains.link` is a proxied placeholder record with a 301 Single Redirect
to the apex (path and query preserved). `poadomains-web` serves static assets, discovery,
and edge-cached feeds directly and forwards dynamic registry/escrow/MCP requests to
`poadomains-registry` over Cloudflare's internal `REGISTRY_API` Service Binding. The
previous Grok Build `poadomains.grok.me` front door is retired and no longer in the
Worker host allowlist.

## Current Limits

This adapter is a bounded-volume reference registry. A full-state clone, hash, and invariant
scan occur on every write; replay history is unbounded; one Durable Object's CPU/memory and
head-of-line blocking constrain scale. Keep configuration and keys with backups; do not
silently regenerate identities or automatically roll back economic state. Hosting here does
not claim an independent production/security audit or native PoA clearance.

Sources:
- https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/durable-objects/platform/pricing/
- https://developers.cloudflare.com/workers/static-assets/routing/worker-script/
- https://developers.cloudflare.com/workers/runtime-apis/bindings/services/
- https://developers.cloudflare.com/workers/runtime-apis/cache/
- https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/
