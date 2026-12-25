# Production boundary

The default executable is `dist/src/cli.js`. `status` and `capabilities` report `mode:production-only`, `operational:false`, `nativeNamingVerified:false`, `backend:null`, `actions:[]`, `accepted:false`, `submitted:false` and `code:NATIVE_NAMING_UNAVAILABLE`. `ready` returns the same document with exit 1. This is static application availability metadata, not a live chain capability check.

`serve` starts a loopback read-only HTTP server. `/healthz` is process liveness (200; registryReady false); `/readyz` is registry readiness (503). `/v1/status` and `/v1/capabilities` return availability metadata (200). Except for the explicit native read routes described below, every other `/v1/` path, including state, resolve, nonce, receipts and intent submission, returns HTTP 503 with the unavailable document. No request body is used for settlement. No naming receipt or ownership data exists here.

Configuration/ledger injection into the production server is rejected; only a numeric listening port is accepted. The production CLI rejects config/data options without reading files, and rejects supplied URLs, key/input/output paths and all registry/signing/handoff commands. There is no environment-based reference fallback.

`cli.js mcp` supports the initialization handshake, read-only `registry_status`, ping and empty resources/prompts. The additional `native_network` and `native_receipt` tools use fixed public read-only routes; no caller-selected endpoint is accepted. Reference tool names such as `read_state` and `submit_intent` return `isError:true` with the unavailable document plus shared error metadata; no caller-selected provider, fixture, local ledger or signer is loaded.

Public Pages serves a fixed availability interface and explicit current read-only native-node observations on load and refresh, with no snapshot fallback. It has no API, state explorer, wallet, unsigned-body builder or transaction form. Browser configuration is exactly `mode:production-only`, `publicApiBase:null`, `statusFile:./status.json`; any demo mode, provider override or simulated state fails closed.

## Native public reads (not naming)

| Interface | Network report | Native receipt report |
| --- | --- | --- |
| CLI | `native-network` | `native-receipt --id TXID` |
| HTTP GET | `/v1/native/network` | `/v1/native/receipts/TXID` |
| MCP | `native_network {}` | `native_receipt {"txid":"64_lowercase_hex"}` |

These only contact documented HTTPS routes on the pinned official origin/network. No credentials, POST, redirects, arbitrary endpoints or automatic retries are accepted. Network observations have `verification:node-reported-unverified`, `registryReady:false`, `finalityVerified:false`, local `observedAt`/`expiresAt`, reported checkpoint/counters and engine/parameter hashes. The observation timestamp is local read time, not authoritative consensus time. API network reads coalesce/cache for 10 seconds; long-running API/MCP monitoring latches rollback/release drift in memory.

Native receipt `reportedStatus` is `included`, `rejected` or `unknown` (upstream 404). Any checkpoint/open-window flags are explicitly only reported. `finalityVerified:false`, `safeToResubmit:false`, `submitted:false` are invariant. No server hint, unknown receipt or HTTP flag authorizes retry, spend or settlement. Invalid IDs return HTTP 400 before external access; upstream failure/invalid data returns HTTP 502 with a bounded error code, never an upstream body. Query parameters, extra MCP arguments and provider/config/key options do not select another source.

The wire verification and offline transfer-signer library interfaces are described in [NATIVE.md](NATIVE.md); they are not HTTP/CLI/MCP signing endpoints.

## Isolated reference protocol — tests/local research only

Everything below applies only to `dist/src/reference-cli.js`, `src/reference-server.ts`, `src/reference-mcp.ts` and `reference-web/`. These are not production or live PoA interfaces. Production entry points deliberately reject their configuration and transaction packets.

# Implemented local interface

All paths are under an explicitly allowlisted `http://127.0.0.1:PORT`. No API key or cookies. GET is read-only. POST is for a complete previously authorized Ed25519 packet from a local signer; browser POSTs are refused.

| Method/path                  | Result                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET /v1/capabilities`       | Exact policies, identity and required keys; `?include=emoji` explicitly adds emoji tables    |
| `GET /v1/state`              | Complete committed local state/hash/sequence/time plus observed local server time and durability            |
| `GET /v1/resolve?name=...`   | Canonical name and deed only if resolvable as of last commit; no pending owner                              |
| `GET /v1/nonce?signer=...`   | Next logical nonce                                                                                          |
| `GET /v1/receipts/INTENT_ID` | Durable local receipt, or 404 `UNKNOWN_OUTCOME` (not proof of rejection)                                    |
| `POST /v1/intents`           | Atomic local success/business-rejection receipt after journal fsync (or explicitly volatile in memory mode) |

## Envelope

Packet: `{ "body": BODY, "signatures": { "ed25519:PUBLIC_HEX": "SIGNATURE_HEX" } }`.

The body requires every field below, with no unknown keys:

```
domain revision chainId genesisHash registryId policyHash normalizationHash
signer coSigners requestId nonce notBefore deadline
maxTotal maxNetworkFee action params
```

- Capability fields bind the exact local configuration/registry; `domain=poa-domains.local.intent.v1`.
- Principal is `ed25519:` plus 64 lowercase hex digits; signatures are 128 lowercase hex digits. No private bytes are accepted. `coSigners` is sorted/unique and excludes the primary signer; every listed signer must sign the same body.
- `nonce`, versions, generation and times are nonnegative safe integers. `requestId` is 1–64 ASCII letters/digits/underscore/hyphen. Validity is `[notBefore, deadline)` in authoritative local seconds.
- Amounts/caps are canonical nonnegative decimal strings, up to `2^127-1`; prices/bids/payments must be positive. `maxTotal` caps the exact signer debit; `maxNetworkFee` must be string `"0"` in this profile. No floating point token conversion.
- `expectedDeedId` plus version protects generation/ownership. An initial root announcement uses `expectedDeedId:null, expectedVersion:0`. Current deed IDs/versions, parent owner version, offer version, auction version and refund-credit version come from committed state, never guessed defaults.
- Names in a signed body must already be canonical. CLI preparation/UI normalize supported inputs, show the result and preserve exact operation fields. All 18 actions are available through `submit`; there are no privileged alternative mutation routes.

## Actions

`GET /v1/capabilities` exposes the exact required-key list. Additional keys are rejected, not ignored.

| Action             | Required payload / execution rule                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `announceAuction`  | `name,asset,reserve,openAt,expectedVersion,expectedDeedId,metadata`; root only, authorized fixture issuer or root holder, 24h notice; immutable terms              |
| `bid`              | `auctionId,expectedVersion,asset,amount,beneficiary`; open/current funded ladder, signed cap; refund to payer, title to beneficiary                                |
| `finalize`         | `auctionId,expectedVersion`; any signer at/after eligibility, high exists; mint/transfer + proceeds once                                                           |
| `closeNoBid`       | `auctionId,expectedVersion`; any signer after empty minimum window; no sale                                                                                        |
| `cancelAuction`    | `auctionId,expectedVersion`; issuer/seller only before open and without bids; not an outage mechanism                                                              |
| `withdrawRefund`   | `auctionId,asset,expectedVersion,amount`; available credit only, same payer and asset, no fee                                                                      |
| `createChildOffer` | `parent,parentDeedId,expectedOwnerVersion,asset,price,validUntil,rights,labels,maxUses`; parent signs; `labels:null` is open, or an explicit canonical label list  |
| `fillChildOffer`   | `offerId,expectedVersion,expectedGeneration,label,asset,amount,metadata`; valid original parent authority, available label, fixed price; no fresh parent signature |
| `cancelOffer`      | `offerId,expectedVersion`; original seller cancels unsold standing/fixed offer                                                                                     |
| `sellFixed`        | `name,expectedDeedId,expectedVersion,asset,price,validUntil`; current unlocked holder; root/child resale                                                           |
| `buyFixed`         | `offerId,expectedVersion,asset,amount`; checks original owner, deed and encumbrance versions before payment                                                        |
| `transfer`         | `name,expectedDeedId,expectedVersion,recipient`; holder, unchanged terms; resets attached profile fields & records (archived as read-only history) and clears prior holder's default/main domain if set; no fresh parent approval for child |
| `setRecords`       | `name,expectedDeedId,expectedVersion,records`; holder; HTTPS service, wallet chain/address, raw-CID IPFS only                                                      |
| `setMetadata`      | `name,expectedDeedId,expectedVersion,metadata`; holder; verified new witness appends history, cannot rewrite rights                                                |
| `setPrimaryName`   | `name,expectedDeedId,expectedVersion`; holder binds one held domain as their public key's default/main domain (`state.primaryNames[signer]`), or clears it with `name:null, expectedDeedId:null, expectedVersion:0` |
| `renewLease`       | Off. New submissions are refused with `PERMANENT_OWNERSHIP_ONLY` (names are owned forever)                                                                      |
| `expireLease`      | Off. New submissions are refused with `PERMANENT_OWNERSHIP_ONLY` (names never expire)                                                                           |
| `revokeChild`      | `name,expectedDeedId,expectedVersion,parentOwnerVersion`; current child holder primary + current parent co-signature; permanent path remains reserved              |

### Ownership, rights and metadata

Ownership is permanent: names are owned forever, with no renewals or expiry. A name changes
hands only by resale (`sellFixed`/`buyFixed`, or an auction announced by its owner) or by
`transfer`. Child offers must use `{kind:"permanent"}` rights; lease rights, `renewLease` and
`expireLease` are refused at submission with `PERMANENT_OWNERSHIP_ONLY`, without consuming a
nonce. Lease rules remain in the engine only so that previously recorded history replays
exactly.

Emoji ownership classes: each emoji spelling belongs to one ownership class (mapping
`poa-emoji-ownership-selected-20261108-v1`, manifest SHA-256
`ac09d59266426b0b50b854e7eee304f9503ea9487929902c3c50822131f30a89`: 5216 spellings,
3944 fully-qualified forms, 1704 classes; 1-32 tokens per label). A new auction or child
label whose ownership key (each emoji replaced by its class representative) matches another
owned or auctioned name is refused with `OWNERSHIP_CLASS_TAKEN`. `/v1/resolve` reports
`ownershipConflict` and `/v1/capabilities` publishes `ownership` and `emojiOwnership`
(the multi-member classes).

Metadata is `{cid,document:{schema:"poa-domains.metadata.v1",name,rightsHash,description}}` or public profile v1 `{cid,document:{schema:"poa-domains.profile.v1",version:1,name,rightsHash,poa,btc,eth,description,image}}`. Use `rightsHash(rights,parentDeedIdOrNull)` and `cidFor(document)` from the SDK. CIDv1 raw SHA-256 addresses exact canonical JSON bytes. Both witnesses and hashes are verified without fetching/pinning. Descriptions are inert untrusted public data. Current ownership/derived expiry/records cannot be overridden by a CID.

### Default / main domain address and transfer field reset

- **Default domain address (`setPrimaryName`)**: Any holder can bind one active domain they hold to their public key (`state.primaryNames[signer]`). Owner Profile (`/p/<principal>` and `/p/<domain>`) then displays that domain's name, avatar icon, public profile fields, and all names the owner holds, and owner links across the UI resolve to that main domain. Pass `{ name: null, expectedDeedId: null, expectedVersion: 0 }` to clear it.
- **Transfer field reset**: Transferring a domain (`transfer`, `buyFixed`, `finalize`, or POA escrow settlement) automatically clears active `records`, advances `profileResetAt` so prior profile fields are no longer active for the new holder (archiving them in `previousFields` as read-only history on `/d/<name>`), and clears `state.primaryNames[oldOwner]` if the transferred name was the prior holder's main domain.
- **Listing/auction pause**: Listing or auctioning a domain pauses active profile fields on `/d/<name>` and `/p/<owner>` until unlisted or transferred, and drops them on transfer.

### Receipts and errors

Business receipt: `intentId,requestId,signer,sequence,time,status,code,result`, plus HTTP `accepted:true`, explicit durability/finality label. Status is `succeeded` or `rejected`. Rejections such as `STALE_VERSION`, `MIN_RAISE`, `AMOUNT_CAP`, `LEASE_OBLIGATION` make no economic/title changes; admitted nonce/outcome bookkeeping still advances. Invalid authentication/domain/nonce is a bounded nonadmission error `{code,message,retryable,accepted:false,docs,requestId}`. Durability failure returns HTTP 503 with `accepted:"unknown"`, halts writes and requires restart/query. Unknown receipt is not permission to change nonce or generate a new request.

## Reference CLI / MCP / static interface

`node dist/src/reference-cli.js prepare --url ORIGIN --file PUBLIC_INPUT.json` requires all non-capability body fields explicitly; it fills only pinned capability identity and canonicalizes names. `handoff --file unsigned.json` returns inert instructions, body/digest and API/CLI/MCP material. `sign --file unsigned.json --key-file /private/runtime/signer.pem --out signed.json` is a local signer utility; repeat `--key-file` for co-signers. Output files are created exclusively, mode 0600. `submit --url ORIGIN --file signed.json` sends the exact packet; `receipt`, `nonce`, `state`, `export`, `resolve`, `capabilities` are read-only. No automatic retry or spend escalation.

The isolated `reference-cli.js mcp --url ORIGIN` stdio MCP adapter uses the shared **2025-11-25** core: nine typed registry tools, capability/name/receipt resources, and buy-domain/cart-handoff prompts. Enabled actions use one action-tagged packet schema under `simulate_intent` and `submit_intent`; disabled lease actions are not advertised. See [MCP](MCP.md) for discovery and the bounded JSON-only transport contract. The Worker source now also includes stateless Streamable HTTP `/mcp`, pending Max’s separate production-deploy approval; see [MCP](MCP.md). No signing service is exposed.

The isolated reference UI lists all 18 reference actions and builds unsigned local test handoffs. It lives in `reference-web/`, not in the production Pages artifact. Its static fixture variant is exercised only in a temporary test directory. Production CLI/MCP/API do not consume these bodies, states, receipts or fixture capabilities.

## Local emoji spelling check

The read-only web checker recognizes exact emoji-only Unicode 17 spellings and counts 1–32 whole emoji sequences. It runs locally with fixed options and does not transmit, persist, trim or normalize the entered spelling. Results describe format only, not name availability, ownership, pricing or registration. Native registry operations remain disabled. The bundle contains only the pinned public Unicode runtime, data, license and source provenance plus the checker module and external stylesheet; candidate equivalence data is not included.

The local `web/emoji17.mjs` module exports `getDataInfo()` and `tokenizeEmojiLabel(input, { qualification: "listed", presentation: "emoji-test-only" })`. This is exact spelling recognition, not a registry API. `canonicalizeOwnershipLabel` always rejects with `CANONICAL_POLICY_UNAPPROVED`; display qualification must not be used as an ownership key.

### Shared error envelope and safe retries

The Worker and Node registry adapters, public/admin escrow ingress, and MCP error
data use `{code,message,retryable,accepted,docs,requestId}`. The complete generated
[catalogue](ERRORS.md) and [`errors.json`](../errors.json) define status and retry
policy for every bounded source error code. Send `X-Request-Id` (1–128 safe ASCII
identifier characters) to correlate an ingress error; invalid IDs are replaced.
Committed business-rejection receipts retain HTTP 200 and `accepted:true` because
the nonce/bookkeeping was committed. A missing receipt stays HTTP 404 with
`accepted:"unknown"`; it is not a rejected transaction.

The client validates a complete public signed packet before fetch. Local endpoint,
serialization/schema/signature failures have never been sent. Transport loss or a
malformed acknowledgement after signed dispatch is **unknown**, never a false
rejection. CLI exits are 2 usage, 3 rejected, 4 unknown, 5 network/read failure.
An unknown CLI submission includes `retry.body`: save those exact signed request
bytes, query its receipt, and only resend those bytes. Never create a new request
ID/nonce as a retry. No automatic write retries occur. Keys never enter retry data.

Enabled escrow success bytes, addresses and signed request shapes are unchanged.
Only the production gateway adapts its errors; the internal escrow facade, sender,
reconcile and all existing escrow tests remain untouched. Neutral disabled
capabilities remain 200; other valid public escrow routes return
`503 ESCROW_DISABLED` **only when off**. Hidden admin authorization remains 404.
`NETWORK_HELD` includes `Retry-After: 30`. The native-only read guard's availability
document is intentionally unchanged: it is not an operational naming API.


## Quotes, previews and targeted reads

These naming routes are shared by the production Worker registry and the local
reference server. They do not change the separate native-only availability app.
They do not call minepoa, submit a PoA transaction or change escrow behavior.
The registry continues to report `livePoA:false`. The deployment workflow remains
disarmed; adding these routes to source does not deploy them.

| Route | Result |
| --- | --- |
| `GET /v1/time` | Observed server time, committed registry time, sequence and state hash |
| `GET /v1/names/:name` | Canonical name, name entry, current deed/auction and ownership-class conflict |
| `GET /v1/auctions/:id` | Auction and its computed close-eligible time |
| `GET /v1/offers/:id` | Offer and its parent deed (including rights/metadata context) |
| `GET /v1/auctions?limit=50&cursor=...` | Deterministic ID-sorted legacy registry-unit `items` and `nextCursor` |
| `GET /v1/offers?limit=50&cursor=...` | Same paging contract, including historical offers |
| `GET /v1/escrow/market?...` | Filtered, sorted, keyset-paged POA escrow auctions and fixed-price listings |
| `GET /v1/quote?name=NAME[&parent=PARENT]` | Live POA price quote (new root, new subname, open listing, or open auction) with availability, `pricePoa`, `priceSource`, and `checkoutEnabled`; pass `&action=ACTION` for an unsigned title-action params template |
| `POST /v1/intents/preview` | Hypothetical receipt for a complete signed packet, without committing it |

Targeted missing resources return 404. Collection limits are whole numbers 1–100
(default 50). Treat `nextCursor` as opaque; pass it unchanged until it is null.
For `/v1/auctions` and `/v1/offers`, `nextCursor` is bound to collection, sequence
and state hash; any committed mutation makes it stale (409 `STALE_CURSOR`) so you
restart without a cursor. No offset parameter, silent page mixing or implicit
active-only filter is used. Reads do not advance time, sequence, nonce or state.
`observedServerTime` is separate from committed time.

### POA auction market paging (`GET /v1/escrow/market`)

`GET /v1/escrow/market` (and MCP `list_poa_auctions`) exposes POA escrow auctions and fixed-price listings with optional filtering, sorting, delta reads, and stable keyset paging:

- Filters: `name`, `status` (`OPEN` | `SETTLING` | `COMPLETE` | `CANCELLED`), `kind` (`auction` | `fixed`), `phase` (`live` | `queued` | `closed` | `all`), `tier` (`standard` | `premium`), `minPrice` and `maxPrice` (POA decimal strings compared against the current high bid, or reserve if no bids), `closesBefore` (unix seconds; live auctions closing before that time), and `since` (sequence number; returns only auctions changed after it).
- Sorting: `sort` (`closes` | `price` | `created`, default `closes` with queued `closes=0` auctions sorted last) and `order` (`asc` | `desc`, default `asc`).
- Paging: `limit` (`1`–`100`, default `50`) and `cursor` (opaque token encoding sort key and auction ID, bound to `sort` and `order`, so pages stay stable while new bids arrive).
- Response: `items` (existing item fields unchanged), `total`, `counts`, `nextCursor` (`null` when done), `hasMore`, `sequence` (pass back as `since`), and `serverTime`. Invalid inputs or cursors return HTTP `400` using the shared error envelope (see [ERRORS.md](ERRORS.md)).

Example:

```bash
# First page of standard auctions priced 100–500 POA, lowest price first
curl -s "https://poadomains.link/v1/escrow/market?tier=standard&minPrice=100&maxPrice=500&sort=price&order=asc&limit=50"

# Next page using the previous response's nextCursor
curl -s "https://poadomains.link/v1/escrow/market?tier=standard&minPrice=100&maxPrice=500&sort=price&order=asc&limit=50&cursor=<nextCursor>"

# Subsequent delta check using the returned sequence
curl -s "https://poadomains.link/v1/escrow/market?since=<sequence>"
```

### Quote contract

#### Live POA price quotes (`GET /v1/quote?name=<name>[&parent=<parent>]` & MCP `quote_domain`)

Omitting `action` returns the current live POA price quote from the **same source
as `GET /v1/escrow/capabilities`** (so prices, pause state, and hold status can
never disagree):

- **New root name** (`?name=freshname` or `?name=🦊`): HTTP `200`, `available: true`,
  `purchasable: true`, `priceSource: "treasury"`, `pricePoa` / `poaPrice` (`100.000000`
  standard or `1000.000000` single-emoji premium), `priceMicros`, `checkoutEnabled: true`.
- **New subname** (`?name=shop&parent=ai` or `?name=shop.ai`): HTTP `200`,
  `available: true`, `priceSource: "subname_offer"`, `pricePoa`, `subnameOffer`,
  `checkoutEnabled: true` when the parent holds an open POA subname listing;
  otherwise HTTP `404 OFFER_NOT_FOUND`.
- **Existing listing or auction** (`?name=listedname`): HTTP `200`, `available: false`,
  `purchasable: true`, `priceSource: "listing"` (with `listing`) or `"auction"`
  (with `auction`, `pricePoa` set to `minimumNextBidPoa`), `checkoutEnabled: true`.
- **Clear error responses**:
  - `400 NAME_INVALID`: missing, malformed, or mismatched `name` / `parent` on REST, or malformed `name` / `parent` syntax on MCP. On MCP, omitting required `name` or passing wrong types fails JSON-RPC schema validation with `-32602` (`data.code: "MCP_BAD_PARAMS"`), matching every other MCP tool.
  - `404 OFFER_NOT_FOUND`: subname parent is unregistered or has no open subname offer.
  - `409 NAME_TAKEN`: domain is already registered (or reserved / emoji ownership-class
    taken) with no open listing or auction (includes `owner`, `ownershipConflict`,
    `listing`, `auction`, and any open `subnameOffer` on that root). On MCP, this
    returns `isError: true` with the same payload in `structuredContent` — inspect
    `structuredContent.code === "NAME_TAKEN"` rather than treating it as a transport failure.
  - `409 PUBLIC_RECORD_WITHHELD`: hidden stored record; remains unavailable.
  - `503 CHECKOUT_PAUSED`: checkout is paused/disabled/off (retryable; includes
    `checkoutEnabled: false`, `pauseReason`, and the quoted `pricePoa` / `priceSource`).
  - `503 NETWORK_HOLD`: upstream PoA network reads are held (retryable, `Retry-After: 30`).

#### Title-action templates (`&action=<action>`)

Passing `action` for one of the five enabled production title actions (`transfer`,
`setRecords`, `setMetadata`, `setPrimaryName`, `revokeChild`) returns the unsigned
action-params template (`expectedVersion`, `params`, `requiredInputs`, and read
context). All marketplace purchases, auctions, bids, listings, and subname sales
use POA checkout (`/v1/escrow/*`) rather than registry `action` quotes; quoting
or submitting closed unit-moving actions returns `POA_ONLY` (`409` on submit;
`blockedBy: "POA_ONLY"` with `params: null` on legacy REST quotes).

Quotes with `action` return `available` (unowned/unreserved for new registration), `owner`,
`ownershipConflict`, `reserve`, `minimumNextBid`, `price`, `fee`, `feeBps`,
`requiredMaxTotal`, `expectedVersion`, `params`, `requiredInputs`, and read
context. An emoji ownership-class conflict returns `blockedBy`, the conflicting
name, null params/cap and `available:false`; it is never a purchasable quote.
Unapplicable prices are null. Existing-resource/time failures use the shared
error catalogue. Seller-chosen prices/expiry, recipients, records and metadata
updates remain null template slots listed in `requiredInputs`; they are never
invented. An existing root owner's resale-auction reserve is likewise a seller
choice; a **new root reserve is fixed to capability policy**.

`requiredMaxTotal` is the required **gross debit**, not price plus fee. The fee
is floor(gross × feeBps / 10000) and comes out of that gross amount. A bid debits
the bid now and distributes the included fee at finalization (`feeChargedNow`
is false); finalization itself requires maxTotal 0. Refund withdrawals are
credits, not debits. Unknown negotiated legacy terms remain explicit required
inputs and null fee/cap; production lease actions remain disabled.

A quote is not authorization, a balance check, a signature check or a promise
that a later submission will succeed. Always prepare a complete signed packet,
preview it, re-check its approved cap and submit the **same** packet. No private
key is accepted by these HTTP routes.

### Preview contract

Preview enforces the same 64 KiB, JSON/UTF-8, no-query, no-content-encoding and
browser-Origin/Sec-Fetch rejection as signed intent ingress. It runs the existing
read-only title admission guard, then `Engine.preview()` on an isolated candidate.
It never calls durable submit, journal append or the escrow reservation/write
path. A public-network hold still gates actual submission, not this read-only
simulation. Timing, signatures, nonce, versions and balances are evaluated at the
observed server time and can change before submission.

The result is `{previewOnly:true, accepted:false, committed:false,
wouldSucceed, receipt, ...readContext}`. The nested receipt is hypothetical;
a rejected preview's error also has `accepted:false`. Even a successful preview
leaves the real nonce, sequence, state hash, balances, receipts and journal
unchanged. Transport failure during preview is a failed read, not an unknown
financial submission. Only actual `/v1/intents` can produce accepted/unknown
submission outcomes. Disabled lease actions cannot be enabled through preview.

The browser asks explicitly for full emoji capabilities, as does the existing
local MCP `read_capabilities` tool. Internal engine capability consumers retain
their full in-process manifest. CLI `quote --name NAME --action ACTION` and
`time` are read-only; CLI `act` pins current quoted identity/version fields,
preserves explicit spending choices and uses targeted offer reads for child
metadata. The second half of `announceAuction+bid` is quoted again, including
when another bid has advanced the auction beyond version 1. There is still no
automatic retry or signing service. HTTP MCP is live after its
separately approved production deployment; see [MCP](MCP.md).

### Lightweight registry stats (`GET /v1/stats`)

`GET` / `HEAD /v1/stats` returns a compact, pre-aggregated registry snapshot (`schema: "poa-domains.stats.v1"`, typically ~9 KB vs 26+ MB `/v1/state`) built inside `PoaRegistry` with the exact same `AUDITED_REGISTRY` hiding rules as `/v1/state` and `/v1/activity`.

- Query parameters: none permitted (`400 QUERY_NOT_ALLOWED` if any query string is supplied).
- Caching & CORS: `access-control-allow-origin: *`, `cache-control: public, max-age=10, stale-while-revalidate=30`, edge SWR (`12s` fresh / `30s` stale / `300s` stale-if-error), weak ETag computed after stripping volatile `observedServerTime`.
- Fields: `schema`, `sequence`, `stateHash`, `observedServerTime`, `totalActive`, `rootCount`, `subCount`, `activeCoupons`, `redeemedCoupons`, `uniqueHolders`, `uniqueUsers`, `marketParticipantsIncluded`, `mintCount`, `mintVolumeMicros`, `catCounts` (`word`, `single-emoji`, `multi-emoji`, `number`, `hybrid`, `subdomain`, `coupon`), `lenBuckets`, `actionMix`, `dailyMints`, `parentCounts`, `holderTiers`, `gini`, `nakamoto50`, `top1Share`, `top5Share`, `top10Share`, `avgPerHolder`, `medianPerHolder`, `topHolders` (top 25), `profileStats`, and public `primaryNames`.
- The GitHub Pages analytics site (`https://maximusmaximus.github.io/poa-domains/stats/`) prefers `/v1/stats`, falling back to `/v1/state` and then the static archive only if unavailable.

### Standalone leaderboard & prize pools (`/v1/prize-pools*`)

Daily and Weekly leaderboard rankings and optional community prize pools live in isolated SQLite tables inside `PoaRegistry` (`cloudflare/prize-pools.ts`), leaving pinned `cloudflare/escrow.ts` (`POA_ESCROW_ENGINE_SHA256`) and domain-sale escrow funds untouched.

Public read endpoints (`GET` / `HEAD`, `access-control-allow-origin: *`, `cache-control: public, max-age=10, stale-while-revalidate=30`, edge SWR):

| Route | Result |
| --- | --- |
| `GET /v1/prize-pools[?category=CAT]` | Full snapshot: `registryId`, `chainId`, `configured`, `depositsEnabled`, `payoutsEnabled`, `disabledReason`, `commandDomain`, `expiresUnit` (`"unix_ms"`), `memoFormat`, `directMemoFormat`, `directMemoExample`, `memoMaxBytes` (`160`), `detectRequired` (`false`), `endpoints`, `depositAddress`, `minContribution` (`"10.000000"`), active `daily` & `weekly` pools, `leaderboards` (`daily`, `weekly`, `all`), `claimableAwards`, and `recentPayouts` |
| `GET /v1/prize-pools/summary[?category=CAT]` | Summary view using the same optional `?category=` filter and discovery metadata |
| `GET /v1/prize-pools/history` | Up to 30 most recent settled UTC daily/weekly prize periods |
| `GET /v1/prize-pools/receipts` | Up to 100 most recent `PAID`, `PAYING`, and `CLAIMABLE` award receipts with POAScan links |
| `GET /v1/prize-pools/intent?id=<intentId>[&txid=<txid>]` | Uncached (`no-store`) unsigned intent status; when `txid` is passed for a `PENDING` intent, verifies and credits the finalized deposit without requiring a `prize-detect` signature |
| `GET /v1/prize-pools/check?txid=<txid>` | Uncached (`no-store`) unsigned deposit check & auto-credit for either `poa-prize:<intentId>` intents or 1-step direct memos |

- **1-step direct memo (recommended when `depositsEnabled: true`):** send `>= 10.000000 POA` to `depositAddress` with memo `prize:<daily|weekly>[:<buyers|sellers|combined>[:<category>[:<split|1|2|3>[:<label>]]]]` (e.g., `prize:daily:combined:all:split:POA HOMIES ANNON`, max `160` bytes). No pre-registered `prize-intent` or `prize-detect` signature is required; finalized transfers are credited on `GET /v1/prize-pools/check?txid=<txid>` or via throttled incoming auto-sweep.
- **Categories (`?category=`):** `all`, `mint`, `fixed`, `auction`, `subdomain`, `coupon`, `emoji`, `premium`, `short`.
- **Windows & split:** UTC daily (`00:00` UTC) and Monday weekly (`00:00` UTC) periods; default podium split is `50% / 30% / 20%` (`5000 / 3000 / 2000` bps) in exact integer micros, with unfilled slots rolling over into the next period.
- **Anti-gaming exclusions:** settled sales only; excludes treasury, escrow, and prize-pool protocol addresses, self-trades, and opposing-direction round-trip flips within the same UTC window.
- **Unconfigured mode:** when `POA_PRIZE_POOL_ADDRESS` or `POA_PRIZE_POOL_KEY` are unset, read routes return `200` with `configured: false`, `depositsEnabled: false`, `payoutsEnabled: false`, and `disabledReason`; `POST /v1/prize-pools/intent` returns non-retryable `409 PRIZE_POOL_NOT_CONFIGURED`.

Signed command endpoints (`POST`, strict `application/json`, `<= 65,536` bytes, no query string, no `Authorization` header, same-origin check, `cache-control: no-store`, body strictly `{ "command": ..., "signature": ... }`, `command.expires` in **Unix milliseconds `unix_ms`**):

| Route | Action | Purpose |
| --- | --- | --- |
| `POST /v1/prize-pools/intent` | `prize-intent` | Creates a deposit intent (`>= 10.000000 POA`) bound to period, optional board/category/rank target, and sponsor label |
| `POST /v1/prize-pools/detect` | `prize-detect` | Optional signed verification of an on-chain finalized (K=5 peer-final or checkpoint-anchored) deposit transfer against an existing intent (unsigned `GET /intent?id=&txid=` and `GET /check?txid=` also work) |
| `POST /v1/prize-pools/claim` | `prize-claim` | Submits a winner's signed claim for a `CLAIMABLE` award (atomic `CLAIMABLE -> PAYING` lock before broadcast) |

See [worker-deploy.md](worker-deploy.md#dailyweekly-prize-pool-wallet-setup) for provisioning the dedicated prize-pool wallet bindings.

## Discovery

The Worker publishes [OpenAPI 3.1](https://poadomains.link/openapi.json),
[agent card](https://poadomains.link/.well-known/agent.json) and
[llms.txt](https://poadomains.link/llms.txt). See [schemas, limits and safety](DISCOVERY.md).
Pages mirrors these documents but does not host their API.


### Immediate / earliest-policy auction start

An `announceAuction` quote uses integer `openAt: 0` to mean the earliest start
permitted **at execution time**: now in `poa-mainnet-v1`, or a full 24 hours after
execution in the delayed local-reference profile. The committed auction records
that resolved integer start; replaying the exact signed packet cannot move it.
Explicit nonzero timestamps retain the existing minimum-start checks. Negative,
fractional and string timestamps are rejected. This avoids quoting an absolute
“now” that becomes invalid while a signed announcement is in transit; no retry,
amount rounding or grace period is involved. Reserve, amount and spending-cap
rules are unchanged.
