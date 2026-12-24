# Disabled custodial escrow module

This module is **off by default** and keeps the payments UI neutral while disabled and retains the registry’s `livePoA: false` capability. Mock tests are not evidence of mainnet readiness.
It is a bounded, single-custodian implementation, not native naming escrow.

## Boundaries

- One registry SQLite Durable Object coordinates the escrow wallet's outgoing nonce
  lane, ledger, bids, refunds, and title reservations. Practice balances and starter
  grants are never escrow assets. Only verified incoming transfers credit funds.
- The supported market path is fixed-price resale or auction of an existing, unencumbered permanent deed.
  No new-name issuance, leases, renewals, or new dispute rules are introduced.
  The seller chooses a price or reserve of at least `100.000000 POA` (`POA_MIN_LISTING_PRICE`;
  also enforced on subdomain `list-sub` listings); existing premium/standard auction durations,
  quiet windows, strict >10% bid increment, no highest-bidder self-raise, and registry
  fee basis points are retained. Escrow API amounts are six-decimal POA strings;
  internal accounting uses integer micros, not floating point.
- While an escrow listing or auction is open or settling, **only the specific locked domains**
  (plus their emoji ownership classes, active deeds, offers, and parent-mutating child actions,
  and legacy non-auto settling seller nonces) are blocked with `ESCROW_TITLE_RESERVED`.
  Unrelated registry writes and all reads continue normally. Reservations survive disabling the feature.
- An external payout and a registry name transfer are **not atomic**. The durable
  saga is `PAYING -> TITLE_PENDING -> COMPLETE`. Seller/fee payments must be verified
  final before a local SQLite transaction commits the title transfer and settlement
  journal. With **zero-handover automatic settlement** (`instantSettlement: true` on
  `/v1/escrow/capabilities`, `autoSettle: true` on listings), the seller's signed
  `list` or `open` command pins the deed (`deedId` + `ownerVersion`) and authorizes
  automatic settlement: fixed-price `buy` immediately enters `SETTLING`, and closed
  funded auctions automatically enter `SETTLING` on the next `tick()` / alarm —
  paying seller + fee on-chain to finality and then committing the escrow-only
  `escrowSettle` title transfer in the same SQLite transaction with **zero second
  seller step**. Because `escrowSettle` is signed with the registry treasury key at
  commit time, multiple sales by the same seller settle in parallel without pinning
  the seller's own registry nonce. Legacy `settle` and `repair-title` remain supported
  for non-auto listings or rare `TITLE_PENDING` recovery. There is no automatic
  refund after any uncertain or verified payout.
- A custodian/runtime/account compromise can drain held money. Worker secrets do not
  protect against compromised application code. No independent security approval or
  independent consensus-proof verification is implied by this module.

## Gates and credentials

The committed Wrangler configuration has `POA_ESCROW_ENABLED=false` and
`POA_ESCROW_NETWORK_WRITES=false`. Caller inputs cannot override either value.
An enabled instance still starts **paused**, requires an explicit public
`POA_ESCROW_ADDRESS`, positive `POA_ESCROW_PER_TX` / `POA_ESCROW_DAILY` limits, and
an authenticated administrator. The native transport also requires public
`POA_ESCROW_ENGINE_SHA256` and `POA_ESCROW_PARAMS_SHA256` version pins; a different
node-advertised engine/parameter version holds operations. These pins detect changes,
not prove that an engine is safe. Policy changes against an existing ledger fail closed.
Signing and transport submission additionally require the server-side write gate
`POA_ESCROW_NETWORK_WRITES=approved-v1`.

The only signing-key input is the Worker secret `POA_ESCROW_KEY`, a base58-encoded
32-byte Ed25519 seed. It is loaded lazily after both gates and its derived address
must match the configured public escrow address. No key is returned, logged, placed
in SQL, included in application backups, or accepted in HTTP commands. The secret
must never be placed in a query string, repository, local env file, or command argv.
`ESCROW_ADMIN_TOKEN` is a separate Worker secret (at least 32 characters).
There is no wallet creation, enrollment, generic signing, or generic send endpoint.

## Administrative API

`POST /v1/admin/escrow` accepts exact `application/json`, a bearer admin credential,
no browser Origin/fetch metadata, and at most 64 KiB. Disabled/unauthenticated requests
return 404. Never put the bearer value in a URL. Actions:

- `{"action":"status"}`: private ledger state and pending outcomes.
- `{"action":"pause","paused":true}`: immediate administrative hold; false unpauses
  but does not clear a reconciliation or restored-archive halt.
- `{"action":"reconcile"}`: compare checkpoint-aligned observations and liabilities.
- `{"action":"tick"}`: recover known transactions, auto-expire abandoned auctions,
  complete titles, or prepare one eligible outgoing transfer. A recovery alarm does
  the same when the write gate is on.
- `{"action":"rebroadcast"}`: re-transmit the exact retained signed bytes of an
  `UNKNOWN` outgoing transfer if unseen on-chain, still post-cutoff, and the wallet's
  ledger `next_nonce` still matches the transfer's nonce; if a finalized checkpoint
  cutoff has strictly passed `body.ts`, re-signs the exact same `(to, amount, memo, nonce)`
  with fresh `parents` and `ts = max(now, cutoff + 1)` after full reconciliation.
- `{"action":"uncredited"}`: read-only inspection of up to 25 recent incoming wallet
  transfers not yet recorded in `credited` or `uncredited` (classified as `no_intent`,
  `wrong_sender`, `wrong_amount`, `intent_already_used`, or `matches_open_intent`),
  alongside the current unexplained-surplus watermark.
- `{"action":"refund-uncredited","txid":"<64-hex>"}`: strictly sender-bound bounce-back
  for a finalized incoming transfer that cannot satisfy any open deposit intent (e.g.
  unsolicited dust or a wrong-sender/third-party funding mistake). Accepts only `txid`
  (no `to` or `amount` parameters): verifies the on-chain transfer independently,
  refuses transfers that match an open intent (`ESCROW_DEPOSIT_MATCHES_INTENT`), records
  the transfer in `uncredited`, and queues chunked `READY` `refund` payments strictly
  back to the verified on-chain `body.from` on the Worker's managed nonce lane. If the
  escrow was halted with `ASSET_LIABILITY_MISMATCH` and the current checkpoint covers
  that transfer with reconciled balance, it clears that halt without altering `paused`.
- `{"action":"command","packet":{"command":...,"signature":...}}`: a separately
  actor-signed request. The admin credential alone cannot create seller/bidder consent.

The signed command is sorted-key, whitespace-free JSON:

```
{
  "domain": "poa-domains.escrow.v1",
  "chainId": "poa-mainnet-1",
  "registryId": "<exact registry id>",
  "actor": "<payer or seller public poa1 address>",
  "key": "<unique idempotency key>",
  "expires": 2000000000,
  "action": "intent",
  "params": {"amount": "1.000000"}
}
```

The actor signs those exact UTF-8 canonical bytes with Ed25519; signature is base58.
Domain, chain, registry, actor, expiry, and full payload are authenticated. A reused
actor/key with a different payload conflicts. Query private status after any ambiguous
HTTP outcome instead of creating a new payment/request key.

Command parameter schemas (all fields required; no extras):

| Action | Parameters |
|---|---|
| `intent` | `amount` (returns unique intent, exact memo, public recipient, and required `payer` sender address; on-chain funding must come from `payer`) |
| `detect` | `intent`, `txid` (requires `body.from === intent.payer`, exact recipient, amount, and memo) |
| `list` | `name`, `price` (fixed-price escrow resale of any owned domain or subdomain, minimum `100.000000 POA`; pins deed for automatic settlement) |
| `buy` | `auction`, `amount` (exact fixed price; debits credited funds and immediately queues automatic settlement) |
| `view` | no parameters (public signed account read only) |
| `open` | `name`, `reserve` (first-bid auction of any owned domain or subdomain, minimum `100.000000 POA`; pins deed for automatic settlement on close) |
| `bid` | `auction`, `amount` |
| `cancel` / `expire` | `auction` (post-close won auto-settle auctions cannot be snipe-cancelled or expired while ready to settle) |
| `withdraw` | `amount` (original payer only; no redirect) |
| `settle` / `repair-title` | `auction`, `transfer` (legacy seller-signed transfer or rare `TITLE_PENDING` repair; not needed when `instantSettlement: true`) |
| `issue` | `name`, `amount`, `registration` (buyer-signed `issueFromTreasury`; on when `POA_ESCROW_NEW_NAMES=approved-v1`; see NEW-NAME-CHECKOUT.md) |
| `list-sub` | `parent`, `price` (root-domain owner only: fixed POA mint price for new subdomains under an unlocked root deed, minimum `100.000000 POA`; to resell an existing subdomain you own, use `list` instead; on when `POA_ESCROW_SUBNAMES=approved-v1`) |
| `buy-sub` | `listing`, `name`, `amount`, `registration` (buyer-signed `issueSubname` with `metadata` from `build_metadata_witness({name, parentId: parentDeedId})`; debits credited POA, pays parent holder 97.5% + treasury 2.5%, mints permanent subdomain) |
| `cancel-sub` | `listing` (cancels the parent holder's open subdomain price listing; existing minted subdomains stay permanent) |

Outbid/cancel/expiry create original-payer refund obligations. Pausing or a network
hold does not erase liabilities. Expiry without executable seller consent refunds
instead of assuming a sale. New commands other than cancel/expire require fresh
network status and reconciliation. Reconciliation checks checkpoint-aligned wallet
balance against covered `credited` + `uncredited` incoming transfers minus covered
finalized outgoing transfers: any deficit (`actual < expected`) or unexplained drop
in previously observed surplus (`unexplained < watermark`) immediately persists an
`ASSET_LIABILITY_MISMATCH` halt without crediting unexplained funds. New unexplained
on-chain surplus (such as unsolicited dust or a wrong-sender transfer) is logged and
tracked in a monotonic SQLite watermark (`escrow_surplus_watermark`) outside the
2,000-record journal so unsolicited dust cannot DoS escrow operations or exhaust
journal capacity, while still catching any subsequent outflow from that surplus.
There is no generic remote "clear halt" endpoint; only verified `refund-uncredited`
(strictly back to on-chain `body.from`) or reviewed-credit recovery can resolve
quarantined funds.

## Native transport and finality

The narrow codec follows public `https://minepoa.com/go.md` and
`https://minepoa.com/client/poa.mjs`: recursively sorted JSON excluding `sig`, Ed25519,
base58 signatures/address keys, SHA-256 unsigned-body transaction ids, sequential
sender nonces, recent accepted parents, checkpoint-cutoff-aware timestamp, six decimals.
The complete native engine is not imported or executed.

The adapter is fixed to `https://minepoa.com`, bounded responses, timeouts, and no
redirects. It verifies transfer signature/id/chain/body, recipient, original payer,
exact amount and intent memo. It accepts finality via five node-reported peer
attestations or node-reported checkpoint coverage at a matching checkpoint cut.
**This explicitly trusts the node's validity, attestation count and checkpoint/anchor
assertions.** A user-supplied `final` flag or HTTP 202 does not establish finality.
Independent quorum/anchor proof verification is not implemented.

Checkpoint-only balance is compared only with covered known incoming/outgoing
transactions at the same checkpoint cut, not open-window balances. An unsupported
response schema, missing freshness/chain/cutoff/receipt context, stale status, fee
change, inconsistent cut, nonce gap, unavailable node, or asset mismatch holds writes.
The native context reader deliberately refuses oversized snapshots (>8 MB) or an
unestablished sender nonce rather than guessing: a brand-new escrow wallet with zero
prior outgoing transfers may start at `nonce: 1` only when our journal has never
finalized an outgoing transfer and the checkpoint-aligned, funded, non-empty,
untruncated (`< 100` rows) explorer listing shows strictly incoming transactions. These
guards may prevent operation against a node that omits required observations. Source `stale: false`
and a recent valid `as_of` are required; observing a checkpoint locally never
substitutes for source freshness.

Before any network effect, exact signed bytes, tx id, nonce and cap reservation are
durable. `SIGNED` is pre-I/O; `UNKNOWN` is committed before the first submit. Recovery
may send a proven pre-I/O retained payload once. Automatic `UNKNOWN` recovery is
lookup-only while `body.ts` remains in the open window (`body.ts >= cutoff`). Once a
finalized checkpoint cutoff strictly passes `body.ts` (`body.ts < cutoff`) and live
lookup, verified sender `next_nonce === body.nonce`, and full checkpoint reconciliation
all confirm the old transfer never executed, `tick()` and `rebroadcast()` may safely
re-sign the **exact same** `(to, amount, memo, nonce)` with fresh `parents` and
`ts = max(now, cutoff + 1)` through the same two-phase `SIGNED -> UNKNOWN` durability
protocol (never allocating a new nonce or duplicate payout). The explicit admin
`rebroadcast` action resends exact retained signed bytes while still post-cutoff, or
triggers the same pre-cutoff same-nonce recovery once cutoff passes. Unresolved amounts
remain reserved across restart/day change; transaction and daily caps include reservations.

## Persistence and tests

Escrow records are append-only, payload-bound, checksummed and replayed; no mutable
snapshot is independently trusted. Ledger invariants require credited + recorded
uncredited incoming assets to equal available balances + bid holds + non-final
payout/refund liabilities (with `(from, nonce)` unique across both `credited` and
`uncredited`, and deposit memos unique across `credited`). Outbox nonces
cannot be reused. New work atomically reserves its worst-case recovery records
within the 2,000-record admission budget, including pending deposits and capped
withdrawal chunks. A finite drain-only lane may exceed this budget for legacy
backlogs or emergency entries: each permitted transition must strictly reduce
remaining recovery work. It cannot admit new money or no-op entries. Emergency
pause/halt controls remain available beyond that admission cap and repeated
identical controls do not append another record. Near capacity,
withdraw the full available balance or the existing per-transaction maximum, not
arbitrarily small partial amounts. This is not unrestricted-volume storage.

Private financial records are exported only inside the existing RSA-OAEP/AES-GCM
backup envelope, alongside encrypted registry bootstrap keys. The escrow Worker secret
is excluded. Isolated restore validates the escrow journal, forces a pause record, and
sets a permanent `RESTORED_ARCHIVE_READ_ONLY` halt so unpausing a restored archive can
never replay old payouts; live-target restore is refused.

Run `npm run escrow:test`: 63 unit/adversarial/model tests (including 1,200 generated
model transitions) plus 18 real local workerd/SQLite integration checks and 27 real
HTTP admin-boundary workerd/SQLite checks. The admin suite uses synthetic credentials
and intercepts every chain request; it covers strict-parser RPC transport, native
fetch/redirect behavior, freshness holds, and disabled/authentication gates. The runtime
suite uses the real engine/journal/title adapter, a simulated PoA transport, full
process restarts after deposit and payout, and concurrent recovery. It tests no real
wallet, network signature submission, deposit or payout. Existing checks remain
separate. Deterministic public test keys are never operational credentials.

## Public API and agent-first screens

`GET /v1/capabilities` advertises the escrow capability. `GET /v1/escrow/capabilities`
reports enabled/paused/held, the public receiving address, limits and source freshness.
Disabled deployments return a neutral “POA payments not open”; all other escrow routes
are absent, without creating a ledger or contacting the chain.

When enabled, `GET /v1/escrow/market`, `/domain?name=...` and
`/intent?id=...&txid=...` expose bounded sanitized market/history and receipt projections,
never journals, title-consent packets, signing material or administrative credentials.
Receipt previews never credit a deposit: even an observed final transfer remains “seen”
until its payer signs `detect` and the ledger independently verifies and credits it.

`GET /v1/escrow/market` supports filtering, sorting, delta reads, and keyset cursor paging (shared with the MCP `list_poa_auctions` tool):

| Parameter | Values / behavior |
|---|---|
| `name` | Exact domain name (1–256 characters) |
| `status` | `OPEN`, `SETTLING`, `COMPLETE`, or `CANCELLED` |
| `kind` | `auction` or `fixed` |
| `phase` | `live`, `queued`, `closed`, or `all` |
| `tier` | `standard` (1h window / 1h quiet) or `premium` (24h window / 24h quiet) |
| `minPrice`, `maxPrice` | POA decimal strings (up to 6 decimal places), compared against the current high bid or reserve when unbid |
| `closesBefore` | Unix seconds; returns only live auctions with `closes < closesBefore * 1000` |
| `sort` | `closes` (default), `price`, or `created`; queued auctions with `closes=0` always sort last for `closes` |
| `order` | `asc` (default) or `desc` |
| `limit` | Whole number `1`–`100` (default `50`) |
| `cursor` | Opaque cursor from the previous page's `nextCursor` (bound to `sort` and `order`, encoding sort key + auction ID so pages stay stable while bids arrive) |
| `since` | Non-negative escrow sequence number; returns only auctions created or changed after `since` |

Responses keep every item field unchanged (`id`, `name`, `seller`, `kind`, `price`, `minimumNextBid`, `status`, `closes`, `window`, `quiet`, `createdAt`, `startedAt`, `awaitingFirstBid`, `high`, `bidders`, `settlement`, `history`) and include `total`, `counts`, `nextCursor` (`null` on the last page), `hasMore`, `sequence`, and `serverTime`. Invalid parameters or cursors return HTTP `400` in the standard error envelope (`PAGE_LIMIT`, `PAGE_CURSOR`, `ESCROW_AMOUNT`, `INTEGER`, `INVALID_REQUEST`, `QUERY_NOT_ALLOWED`).

Paging and delta example:

```bash
# Page 1: open auctions sorted soonest-closing first (queued closes=0 last)
curl -s "https://poadomains.link/v1/escrow/market?status=OPEN&sort=closes&order=asc&limit=50"
# -> { "items": [...], "total": 99, "counts": {...}, "nextCursor": "<token>", "hasMore": true, "sequence": 350, "serverTime": ... }

# Page 2: pass nextCursor unchanged with the same sort/order until hasMore is false
curl -s "https://poadomains.link/v1/escrow/market?status=OPEN&sort=closes&order=asc&limit=50&cursor=<token>"
# -> { "items": [...], "total": 99, "counts": {...}, "nextCursor": null, "hasMore": false, "sequence": 350, "serverTime": ... }

# Later delta poll: fetch only auctions changed after sequence 350
curl -s "https://poadomains.link/v1/escrow/market?since=350"
```

`POST /v1/escrow/intent`, `/withdraw`, `/account` and `/command` require the exact
`{command,signature}` envelope above, with a valid actor signature and an expiry within
one hour. The first three routes bind the actions `intent`, `withdraw`, and `view`.
The generic command route permits only the documented actor-signed market/deposit actions,
not administrator controls. Unknown post-dispatch/storage outcomes return 503 with
`accepted:"unknown"`; retain/retry the exact packet and query the signed account, never
create a fresh payment or request key. Account reads (`POST /v1/escrow/account` or MCP `submit_escrow_command` with `action: "view"`, `params: {}`) bypass the serial write lane and external chain reads, immediately returning the signed payer's `available` balance, `lockedInAuctions`, recorded waiting/final `deposits` (including every 64-hex `intent` id), and `refunds` without scheduling recovery. JSON envelopes are bounded to 64 KiB with strict
UTF-8, duplicate/prototype-key rejection and no extra fields. Cross-origin browser calls
and admin credentials on public writes are refused. Admin routes remain token-only.

The **My POA** tab supplies copy-prompts for an agent to sign requests externally;
the browser never signs, asks for keys, or saves signed requests to disk/storage. A
payment intent returns the required sender (`payer`), exact recipient, amount, and
unique `poadomains:<intent>` memo; on-chain funding must be sent from `payer`
(third-party or treasury transfers fail `ESCROW_DEPOSIT_BINDING` and display a
`mismatch` diagnostic on `GET /v1/escrow/intent?id=...&txid=...`).
Funding an account is not a bid, reservation, purchase, or title transfer. After final
credit, the payer separately signs `bid` or `buy`. Seller consent is a separately signed
registry transfer inside `settle`, never a direct transfer submitted ahead of payment.
Fixed-price reservations still require seller handover and final seller/fee payments.
Existing registry-only fixed offers are not silently converted; their owner must cancel
the old encumbrance before creating a POA escrow listing. No lease support is added; POA new-name issuance exists behind an OFF flag (NEW-NAME-CHECKOUT.md). Refund requests have no redirect field: payment goes only to the original payer.

`npm run escrow:ui` drives these exact signed public HTTP boundaries and the real
workerd/SQLite ledger/title store against the isolated mock chain: deposit waiting/seen/
final/refund, auction settlement, fixed-price handover, stale/pause holds, and OFF screens.
It checks Chromium/Firefox/WebKit at all seven supported viewports (including 320px),
and captures clearly labeled MOCK screens at 390px and 1280px. No real funds are used.
