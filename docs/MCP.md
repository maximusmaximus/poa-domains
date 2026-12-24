# Shared MCP core and stateless Streamable HTTP

**Live after the separately approved first gated deployment, November 9, 2026 (PST).**
Main `16108c8894e7fad8588af4b41053d5183208332f` was deployed by workflow
`42754711881` attempt 2 as version `d4fc3995-7a2a-4a49-85ff-41b3c554667f`.
Read-only checks verified the workers.dev endpoint and the existing Grok Build
proxy's POST/body/Accept/protocol forwarding, tool discovery and security guards.
Escrow remained enabled, unpaused and on the same wallet. **Each later release
requires Max's separate approval** through the production environment; merging
source is not deploy approval. Cart v2 is a later source change, not part of that
first release. No escrow signing/account/reconcile action was performed.

## Registry profile

The live Worker endpoint is `https://poadomains.link/mcp`.
The local `reference-cli.js mcp --url ORIGIN` stdio profile uses the same core,
tool definitions, schemas, errors, resources and prompts. Native-only `cli.js mcp`
uses that protocol core but **retains only** `registry_status`, `native_network`
and `native_receipt`: it never gains a reference registry or signing fallback.

Registry & POA tools include `read_state`, `read_capabilities`, `lookup_account`, `resolve_domain`,
`get_domain_profile`, `get_owner_profile`, `build_metadata_witness`, `build_profile_witness`,
`quote_domain`, `simulate_intent`, `submit_intent`, `get_receipt`, `get_nonce`,
plus POA escrow & terms helpers (`get_escrow_capabilities`, `list_poa_auctions`,
`get_escrow_intent`, `submit_escrow_command`, `get_terms`, `agree_terms`). `get_escrow_capabilities`
reports `instantSettlement: true` and `list_poa_auctions` reports `autoSettle: true` when
zero-handover automatic settlement is enabled (fixed-price `buy` and closed won auctions pay
seller + fee on-chain to finality and commit the permanent title transfer automatically with
no second seller `settle` step). All publish object-root
`outputSchema` and return `structuredContent` as well as the legacy text JSON. `src/mcp-schema.ts` is the
single input-schema source: action-tagged `oneOf` with 16 enabled actions (including `setPrimaryName`
to bind or clear an owner's default/main domain address, and `transfer`, which automatically resets
attached profile fields/records and clears any prior main-domain binding),
exact required params, enums, formats and examples. `renewLease`/`expireLease`
and new lease rights are excluded; legacy replay Engine semantics are unchanged.
Schema key parity with the Engine action table is tested. Runtime validation is
bounded and eval-free, cross-checked against Ajv 2020 in tests (no Ajv/SDK ships
in the Worker). Signatures and Engine validation remain authoritative.

`lookup_account` accepts either `{ query }` (single principal or domain) or `{ queries }` (1–50 items in one scan), with optional `includeNames: false`, returning `{ account, items, count, sequence }` where each record follows [IDENTITY-STANDARD.md](IDENTITY-STANDARD.md) (authoritative `owner`, bound `primaryName`, standardized ASCII-uppercase `label` or shortened address fallback, `?w=512`/original/CID/`accountAvatarUrl` HTTPS avatar links, 6-tone monogram `avatarFallback`, `queriedDomain`, `primaryProfile`, `domainCount`, `names`, and `namesTruncated`).

`get_owner_profile` accepts either a public key (`poa1…` / `ed25519:…`) or a registered domain name,
returning `{ owner, resolvedFromDomain, primaryName, primaryDeedId, primaryProfile, names, sequence }`.

`read_capabilities` returns typed enabled `actionSchemas` and defaults to small
capabilities; `includeEmoji:true` explicitly asks for the full tables. It never
claims native-chain finality; registry `livePoA:false` is separate from the
existing live escrow service. No escrow signing or admin/reconcile calls are added.

### POA auction browsing (`list_poa_auctions`)

`list_poa_auctions` reads `GET /v1/escrow/market` with the same optional parameters and response shape:

- Filters: `name`, `status` (`OPEN` | `SETTLING` | `COMPLETE` | `CANCELLED`), `kind` (`auction` | `fixed`), `phase` (`live` | `queued` | `closed` | `all`), `tier` (`standard` | `premium`), `minPrice` / `maxPrice` (POA decimal strings compared against high bid or reserve), `closesBefore` (unix seconds; live auctions only), `since` (escrow sequence number; returns only auctions changed after it).
- Sorting: `sort` (`closes` | `price` | `created`, default `closes`; queued auctions with `closes=0` sort last for `closes`) and `order` (`asc` | `desc`, default `asc`).
- Paging: `limit` (`1`–`100`, default `50`) and `cursor` (opaque token from the previous page's `nextCursor`). Each response returns `items`, `total`, `counts`, `nextCursor` (`null` when done), `hasMore`, `sequence`, and `serverTime`. Invalid schema inputs return JSON-RPC `-32602` (`MCP_BAD_PARAMS`), and invalid cursors or inverted price bounds return a tool error envelope (`PAGE_CURSOR` or `ESCROW_AMOUNT`).

Paging example (`tools/call`):

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_poa_auctions","arguments":{"phase":"live","tier":"standard","sort":"closes","order":"asc","limit":25}}}
```

Pass the returned `structuredContent.nextCursor` back as `cursor` with the same `sort` and `order` while `hasMore` is `true`, and pass `structuredContent.sequence` as `since` on later polls to read only changed auctions:

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_poa_auctions","arguments":{"phase":"live","tier":"standard","sort":"closes","order":"asc","limit":25,"cursor":"<nextCursor>"}}}
```

Resources: `poa://capabilities`, templates `poa://names/{name}`, `poa://accounts/{query}`, and
`poa://receipts/{id}`. Prompts: `buy_a_domain`, `accept_cart_handoff`,
`sell_or_auction_domain`, `update_domain_profile`, and `set_primary_name`.
Cart text is explicitly untrusted task data, never signing/spending permission.
See [Cart Handoff v2](AGENT-CART.md) for the source-ready client contract.

## HTTP contract

- Stateless: no session ID, persistent connection or initialize state. Initialize
  negotiates `2025-11-25`; that is the only supported version. Subsequent POSTs
  require `MCP-Protocol-Version: 2025-11-25`. Missing header is allowed only on
  initialize. Unknown/invalid versions return 400 rather than silently guessing.
- Send `Accept: application/json, text/event-stream` and JSON UTF-8. Requests
  receive `application/json`; accepted notifications get empty 202. Notifications
  cannot invoke tools or submit anything. Unsolicited responses are rejected.
- GET (and other methods) returns 405 with `Allow: POST`: no SSE stream is offered.
- Any Origin or Sec-Fetch-Site is rejected with 403, including same-origin browser
  requests. No browser CORS exemption, signing service or private-key field exists.
- Maximum body 64 KiB, streamed with a running bound; invalid UTF-8, duplicate
  keys, deep/oversized JSON, encoded bodies and query strings are rejected.
- `MCP_RATE_LIMITER` binding: 60 requests per minute per connecting IP, namespace
  `2026110908`. The key is scoped to this endpoint and uses Cloudflare's
  `CF-Connecting-IP`, never caller-chosen signer or X-Forwarded-For. Missing IP
  shares one restricted bucket. Missing/failing limiter fails closed (503).
  A rejected bucket returns 429 / Retry-After 60. Cloudflare binding limits are
  approximate and per location, **not a strict global financial limit**.
- Preserve the proxy's method/body, Accept, protocol and content headers. Continue checking
  trusted client-IP behavior for the production proxy: shared proxy egress can
  legitimately share a bucket. No Grok Build proxy configuration is changed here.

JSON-RPC: -32700 parse error, -32600 invalid envelope/lifecycle, -32601 unknown
method, -32602 bad params/unknown tool. `error.data` carries the shared PR6 error
envelope. Valid tool operation failures are `isError:true` tool results, not
mislabelled JSON-RPC protocol errors. Success results include structured data.

## Financial safety and retry rule

`simulate_intent` and `submit_intent` accept only complete signed packets,
with matching signer/co-signer signatures. They never accept or derive a key.
Preview calls only the existing isolated Engine preview and read-only title
admission guard: no nonce/sequence/journal/balance/receipt mutation. Submit uses
the **same** Durable Object route, title reservation guard, synchronous commit,
network hold and idempotency as `/v1/intents`; it does not bypass escrow locks.

Quote → locally prepare/sign an explicitly approved cap → simulate → submit →
get_receipt. **Resending the exact same packet is safe.** Unknown submission
outcomes stay `accepted:"unknown"`; keep original signed bytes, requestId and
nonce and query/resend only those bytes. Preview/read transport failures remain
`accepted:false`, never an unknown financial acceptance. Even a hypothetical
successful preview is not acceptance or authorization to spend.

## Tests and pinned sources

CI retains every prior escrow suite/coverage job. New tests validate discovery,
results and errors against the official 2025-11-25 JSON schema, lock a golden
stdio/HTTP transcript, use the official SDK 1.32.2 against local workerd, exercise
signed preview/submission/idempotent resend/receipts, simulate lost responses,
and check Origin/version/body/real rate-binding guards. All actors/ledger writes
are disposable local fixtures; no upstream node, real PoA write or deployment.

Official schema: `test/fixtures/mcp-official-2025-11-25.schema.json`, retrieved from
https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/schema/2025-11-25/schema.json
(SHA-256 `268a5f82ba70fd7e4b6dc4aa1e64f116f74b4d0edcb69dc046829c79dd4e97e7`).

Sources opened for this implementation:
- https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
- https://modelcontextprotocol.io/specification/2025-11-25/schema
- https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/

For the exact first-deployment policy values and gate, see
[Worker deployment](worker-deploy.md#first-gated-mcp-deploy-non-secret-expected-policy).
