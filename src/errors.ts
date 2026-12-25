/** Shared, public-safe error contract. Never include exception text, stacks or credentials. */
import { Fault } from './core.js';
export type Acceptance = false | true | 'unknown';
export interface ErrorEnvelope { code:string;message:string;retryable:boolean;accepted:Acceptance;docs:string;requestId:string }
const codes = `
ACTION_AND_PARAMS_REQUIRED
AMOUNT
AMOUNT_CAP
AMOUNT_OVERFLOW
ARTIFACT_DIRECTORY
ARTIFACT_LINK
ASSET
AUCTION_ASSET
AUCTION_CLOSED
AUCTION_NOT_FOUND
AUCTION_TERMINAL
BACKUP_FORMAT
BACKUP_SEQUENCE_MISMATCH
BODY_TOO_LARGE
BOOTSTRAP_FORMAT
BOOTSTRAP_MISSING
BOOTSTRAP_SIZE
BROWSER_WRITES_DISABLED
BUILD_DIRECTORY
CANCEL_WINDOW
CHECKOUT_PAUSED
CID
CID_CONTENT_MISMATCH
CLI_ERROR
CLOCK_BACKWARD
COMMAND
CONFIG
CONFIG_AND_DATA_REQUIRED
CONSENT_REQUIRED
CONTENT_TYPE
COUPON_BATCH_LIMIT
COUPON_STANDARD_ONLY
DEED_GENERATION
DEED_NOT_FOUND
DEPTH
DOMAIN
DUPLICATE_KEY
DUPLICATE_QUERY
DURABILITY_UNKNOWN_RESTART_AND_QUERY
EMOJI17_DATA_CORRUPT
EMOJI_ONLY_LABEL
EMPTY_BODY
ENCODING
ENDPOINT
ENGINE_STOPPED
ESCROW_ACCOUNTING
ESCROW_ACTION
ESCROW_ADDRESS
ESCROW_AMOUNT
ESCROW_AUCTION_CLOSED
ESCROW_BID_INCREMENT
ESCROW_CANCEL_NOT_ALLOWED
ESCROW_CHAIN
ESCROW_CHECKPOINT
ESCROW_CHECKPOINT_DETAILS_REQUIRED
ESCROW_CHECKPOINT_ROLLBACK
ESCROW_COMMAND_EXPIRED
ESCROW_COMMAND_EXPIRY
ESCROW_COMMAND_SCHEMA
ESCROW_CONSENT_EXPIRING
ESCROW_CONTEXT_UNAVAILABLE
ESCROW_CUT
ESCROW_DEPOSIT_BINDING
ESCROW_DEPOSIT_DUPLICATE
ESCROW_DEPOSIT_INTENT
ESCROW_DEPOSIT_MATCHES_INTENT
ESCROW_DISABLED
ESCROW_DISTINCT_WALLET
ESCROW_DOMAIN
ESCROW_DUPLICATE
ESCROW_DUPLICATE_PAYMENT
ESCROW_ENCUMBERED_TITLE
ESCROW_ENDPOINT_ACTION
ESCROW_ENROLLED_SENDER_REQUIRED
ESCROW_FEE_POLICY
ESCROW_FUTURE_CHECKPOINT
ESCROW_HALTED
ESCROW_HELD
ESCROW_IDEMPOTENCY_CONFLICT
ESCROW_IDEMPOTENCY_KEY
ESCROW_INCREMENT_POLICY
ESCROW_INSUFFICIENT_FUNDS
ESCROW_ISSUE_ACTION
ESCROW_ISSUE_COMMIT
ESCROW_ISSUE_CONSENT
ESCROW_ISSUE_NAME
ESCROW_ISSUE_NOT_READY
ESCROW_ISSUE_POLICY
ESCROW_JOURNAL_CAPACITY
ESCROW_JOURNAL_CORRUPT
ESCROW_KEY_IDENTITY
ESCROW_KEY_OR_TRANSFER_INVALID
ESCROW_LIMITS
ESCROW_LOOKUP_HELD
ESCROW_MARKET_KIND
ESCROW_NAME
ESCROW_NAME_TAKEN
ESCROW_NETWORK_HELD
ESCROW_NETWORK_WRITES_DISABLED
ESCROW_NEW_NAMES_OFF
ESCROW_NODE_AUTH
ESCROW_NODE_CHAIN
ESCROW_NODE_HTTP
ESCROW_NODE_REDIRECT
ESCROW_NODE_RESPONSE_LIMIT
ESCROW_NONCE_CONTEXT
ESCROW_NONCE_GAP
ESCROW_NONCE_REUSE
ESCROW_NOT_FINAL
ESCROW_NO_ADMIN_CREDENTIAL
ESCROW_ONLY
ESCROW_OPERATOR_SETUP_HELD
ESCROW_OUTBOX_CORRUPT
ESCROW_OUTBOX_PROOF
ESCROW_OUTBOX_STATE
ESCROW_PARENTS
ESCROW_PAUSE
ESCROW_PAUSED
ESCROW_PAYOUT_LIMIT
ESCROW_POLICY_CHANGED
ESCROW_PRICE
ESCROW_PROTOCOL_CHANGED
ESCROW_PROTOCOL_UNPINNED
ESCROW_RECEIPT_BINDING
ESCROW_RECONCILIATION_MISMATCH
ESCROW_REFUND_DUPLICATE
ESCROW_RESERVE
ESCROW_REVIEW
ESCROW_REVIEW_INTENT
ESCROW_REVIEW_STATE
ESCROW_REVIEW_USED
ESCROW_ROUTE
ESCROW_SECRET_LEAK
ESCROW_SELF_DEPOSIT
ESCROW_SELF_RAISE
ESCROW_SELF_SALE
ESCROW_SETTLE_NOT_ALLOWED
ESCROW_SIGNATURE
ESCROW_SIGNER
ESCROW_SIGNING_DISABLED
ESCROW_STALE
ESCROW_SUBNAMES_OFF
ESCROW_SUB_CLOSED
ESCROW_SUB_COMMIT
ESCROW_SUB_CONSENT
ESCROW_SUB_LISTED
ESCROW_SUB_NAME
ESCROW_SUB_NOT_READY
ESCROW_SUB_STALE
ESCROW_TITLE
ESCROW_TITLE_COMMIT
ESCROW_TITLE_CONSENT
ESCROW_TITLE_NOT_PENDING
ESCROW_TITLE_NOT_READY
ESCROW_TITLE_RESERVED
ESCROW_TXID
ESCROW_TX_BINDING
ESCROW_UNALIGNED_CUT
ESCROW_UNAVAILABLE
ESCROW_UNKNOWN_DEPOSIT
FEEDBACK_CAPTCHA_EXPIRED
FEEDBACK_CAPTCHA_INVALID
FEEDBACK_CONTAINS_SECRET
FEEDBACK_DISABLED
FEEDBACK_DUPLICATE
FEEDBACK_INVALID_INPUT
FEEDBACK_POW_INVALID
FEEDBACK_RATE_LIMITED
FEEDBACK_TOO_FAST
FEEDBACK_UPSTREAM_FAILED
FILE_REQUIRED
HAS_BIDS
HIGH_SELF_RAISE
HOST
HTTP_ERROR
IDEMPOTENCY_CONFLICT
IMAGE_TOO_LARGE
INSUFFICIENT_FUNDS
INTEGER
INTENT_EXPIRED
INTENT_ID
INVALID
INVALID_BTC_ADDRESS
INVALID_ETH_ADDRESS
INVALID_ETH_CHECKSUM
INVALID_IMAGE_FORMAT
INVALID_POA_ADDRESS
INVALID_PROFILE_DESCRIPTION
INVALID_PROFILE_IMAGE
INVALID_REQUEST
INVARIANT_ASSET
INVARIANT_CONSERVATION
INVARIANT_CREDIT
INVARIANT_DEPTH
INVARIANT_ESCROW
INVARIANT_LOCK
INVARIANT_METADATA
INVARIANT_PRIMARY
INVARIANT_RIGHTS
INVARIANT_TITLE
JOURNAL_CORRUPT
JSON
KEYS
KEY_FILE_PERMISSIONS
KEY_FILE_REQUIRED
KEY_IDENTITY_MISMATCH
KEY_SCHEME
LABELS
LABEL_NOT_OFFERED
LEASE_ASSET
LEASE_INACTIVE
LEASE_OBLIGATION
MANIFEST_MISMATCH
MCP_ACCEPT
MCP_ALREADY_INITIALIZED
MCP_BAD_PARAMS
MCP_NOT_INITIALIZED
MCP_ORIGIN
MCP_PARSE_ERROR
MCP_PROTOCOL_VERSION
MCP_RATE_LIMITED
MCP_RATE_UNAVAILABLE
MCP_RESOURCE
MEDIA_HOURLY_LIMITED
MEDIA_RATE_LIMITED
MEDIA_RATE_UNAVAILABLE
MEDIA_STORAGE_DISABLED
MEDIA_UPLOAD_FAILED
METADATA_BINDING
METADATA_VERSION
METHOD_NOT_ALLOWED
METHOD_NOT_FOUND
MIN_RAISE
NAME
NAME_DEPTH
NAME_INVALID
NAME_LENGTH
NAME_REQUIRED
NAME_RESERVED
NAME_SIZE
NAME_TAKEN
NATIVE_ADDRESS
NATIVE_AMOUNT
NATIVE_BASE58
NATIVE_BASE58_LENGTH
NATIVE_BODY
NATIVE_BUSY
NATIVE_CHAIN_MISMATCH
NATIVE_CHECKPOINT_MISMATCH
NATIVE_CHECKPOINT_SIGNATURES
NATIVE_CLOCK
NATIVE_CONTENT_TYPE
NATIVE_DIGEST
NATIVE_DOCUMENT
NATIVE_FUTURE_CHECKPOINT
NATIVE_HTTP
NATIVE_HTTP_HEADERS
NATIVE_INCONSISTENT
NATIVE_NAMING_UNAVAILABLE
NATIVE_PARENTS
NATIVE_PUBLIC_KEY
NATIVE_READ_FAILED
NATIVE_RECEIPT_FLAG
NATIVE_RECEIPT_MISMATCH
NATIVE_RECEIPT_STATUS
NATIVE_REDIRECT
NATIVE_RELEASE_DRIFT
NATIVE_ROLLBACK_DETECTED
NATIVE_ROUTE
NATIVE_SCHEMA
NATIVE_SIGNATURE
NATIVE_SIGNER_MISMATCH
NATIVE_SIGNING_TYPE_UNSUPPORTED
NATIVE_STALE_CACHE
NATIVE_STALE_OBSERVATION
NATIVE_TRANSPORT
NATIVE_TRUST_POLICY
NATIVE_TXID_MISMATCH
NATIVE_TYPE
NATIVE_UNSIGNED_REQUIRED
NETWORK_ERROR
NETWORK_FEE_POLICY
NETWORK_HELD
NETWORK_HOLD
NONCE
NONCE_OVERFLOW
NON_CANONICAL_NAME
NORMALIZATION_HASH
NORMALIZATION_MODE
NORMALIZATION_POLICY
NOT_CHILD_HOLDER
NOT_COUPON
NOT_FOUND
NOT_ISSUER
NOT_LEASE_HOLDER
NOT_OBSERVED
NOT_OWNER
NOT_SELLER
NO_BID
NO_REFUND
OFFER_CLOSED
OFFER_EXPIRED
OFFER_EXPIRY
OFFER_NOT_FOUND
OFFER_PRICE
OFFER_TYPE
ORIGIN
OUTCOME_UNKNOWN
OWNERSHIP_CLASS_TAKEN
PAGE_CURSOR
PAGE_LIMIT
PARAMS
PERMANENT_DEED
PERMANENT_OWNERSHIP_ONLY
POA_ONLY
POLICY_UNSET
PORT
PORT_ONLY_FOR_SERVE
PRINCIPAL
PRIZE_ACTION
PRIZE_ACTOR
PRIZE_BOARD
PRIZE_CATEGORY
PRIZE_CLAIM_ID
PRIZE_CLAIM_IN_FLIGHT
PRIZE_CLAIM_NOT_FOUND
PRIZE_INTENT
PRIZE_INTENT_NOT_FOUND
PRIZE_MIN_CONTRIBUTION
PRIZE_NOT_WINNER
PRIZE_NO_ADMIN_CREDENTIAL
PRIZE_PAYOUTS_DISABLED
PRIZE_PERIOD
PRIZE_POOL_NOT_CONFIGURED
PRIZE_RANK
PRIZE_ROUTE
PRIZE_TXID
PRIZE_TX_ALREADY_CREDITED
PRIZE_TX_AMOUNT
PRIZE_TX_MEMO
PRIZE_TX_NOT_FINAL
PRIZE_TX_RECIPIENT
PRIZE_TX_SENDER
PRIZE_UNAVAILABLE
PRODUCTION_CONFIG_UNSUPPORTED
PRODUCTION_WEB_CONFIG
PROFILE_VERSION
PUBLIC_ARTIFACT
PUBLIC_JSON
PUBLIC_NUMBER
PUBLIC_RECORD_WITHHELD
QUERY_NOT_ALLOWED
QUIET_PERIOD
QUOTE_AMBIGUOUS
QUOTE_INPUT_REQUIRED
RECORDS
REFUND_EXCEEDED
REGISTRY_INITIALIZATION_FAILED
REGISTRY_UNAVAILABLE
RENEWAL_TERMS
RENEWAL_WINDOW
REPLAY_MISMATCH
REPLAY_ORDER
REQUEST_ID
RESALE_POA_ONLY
RESERVE
RESERVED_NAME
RESERVE_POLICY
RESOURCE_ID
RESOURCE_NOT_FOUND
RESTORE_DISABLED
RESTORE_JSON
RESTORE_JSON_LIMIT
RESTORE_KEY_FORMAT
RESTORE_TARGET
RESTORE_TARGET_IS_LIVE
RESTORE_VALIDATION_FAILED
RIGHTS
ROOT_ONLY
RPC
RPC_ERROR
SCHEMA
SEARCH_LOG_DISABLED
SEARCH_LOG_FAILED
SEARCH_LOG_LIMITER_UNAVAILABLE
SEARCH_LOG_RATE_LIMITED
SEARCH_QUERY_PRIVATE
SECRET_FIELD
SELF_SALE
SELLER_SELF_BID
SEQUENCE_OVERFLOW
SERVICE_URL
SHA256_MISMATCH
SIGNATURE
SIGNATURES
SIZE
STALE_CURSOR
STALE_OFFER
STALE_VERSION
STORAGE
STORAGE_CLOSED
STORAGE_PATH
STRING
TERMS_EXPIRED
TERMS_INVALID_INPUT
TERMS_RATE_LIMITED
TERMS_SIGNATURE_INVALID
TERMS_VERSION_MISMATCH
TITLE_LOCKED
TOOL
TOOL_FAILURE
TREASURY_UNAVAILABLE
UNEXPECTED_BUILD_ARTIFACT
UNICODE_PUBLIC_ARTIFACT_IDENTITY
UNKNOWN_OUTCOME
UNSAFE_KEY
UNSUPPORTED_ACTION
UNSUPPORTED_ASSET
UNSUPPORTED_NAME
URL_REQUIRED
URL_SIZE
VALIDITY
WRITER_LOCKED
`.trim().split(/\s+/);
const statuses:Record<string,number> = {
 MCP_ORIGIN:403, MCP_ACCEPT:406, MCP_RATE_UNAVAILABLE:503, MCP_RATE_LIMITED:429,
 PUBLIC_RECORD_WITHHELD:409, POA_ONLY:409, NAME_TAKEN:409, OFFER_NOT_FOUND:404, RESOURCE_NOT_FOUND:404, STALE_CURSOR:409, QUOTE_AMBIGUOUS:409, NOT_FOUND:404, METHOD_NOT_ALLOWED:405, BODY_TOO_LARGE:413, URL_SIZE:414, UNKNOWN_OUTCOME:404,
 NATIVE_NAMING_UNAVAILABLE:503, NATIVE_DIGEST:400, NATIVE_OPTIONS:400,
 ESCROW_ROUTE:404, ESCROW_DISABLED:503, CHECKOUT_PAUSED:503, NETWORK_HELD:503, NETWORK_HOLD:503, REGISTRY_UNAVAILABLE:503, SEARCH_LOG_DISABLED:503, SEARCH_LOG_FAILED:503, SEARCH_LOG_RATE_LIMITED:429, SEARCH_LOG_LIMITER_UNAVAILABLE:503,
 IMAGE_TOO_LARGE:413, MEDIA_HOURLY_LIMITED:429, MEDIA_RATE_LIMITED:429, MEDIA_RATE_UNAVAILABLE:503, MEDIA_STORAGE_DISABLED:503, MEDIA_UPLOAD_FAILED:503,
 FEEDBACK_CAPTCHA_EXPIRED:400, FEEDBACK_CAPTCHA_INVALID:400, FEEDBACK_CONTAINS_SECRET:400, FEEDBACK_DISABLED:503, FEEDBACK_DUPLICATE:409, FEEDBACK_INVALID_INPUT:400, FEEDBACK_POW_INVALID:400, FEEDBACK_RATE_LIMITED:429, FEEDBACK_TOO_FAST:400, FEEDBACK_UPSTREAM_FAILED:502, TREASURY_UNAVAILABLE:503,
 TERMS_EXPIRED:400, TERMS_INVALID_INPUT:400, TERMS_RATE_LIMITED:429, TERMS_SIGNATURE_INVALID:400, TERMS_VERSION_MISMATCH:409,
 DURABILITY_UNKNOWN_RESTART_AND_QUERY:503, OUTCOME_UNKNOWN:503, NETWORK_ERROR:502,
 ESCROW_UNAVAILABLE:503, ESCROW_HELD:503,
 ESCROW_NODE_HTTP:503, ESCROW_NODE_AUTH:503, ESCROW_NODE_REDIRECT:503, ESCROW_NODE_RESPONSE_LIMIT:503, ESCROW_LOOKUP_HELD:503,
 // Deployed financial business-state errors retain their existing status contract.
 ESCROW_PAUSED:409, ESCROW_STALE:409, ESCROW_NETWORK_HELD:409, ESCROW_NOT_FINAL:409, ESCROW_ACTION:409,
 ESCROW_UNALIGNED_CUT:409, ESCROW_CHECKPOINT_DETAILS_REQUIRED:409,
 ESCROW_DEPOSIT_MATCHES_INTENT:409,
 ESCROW_REVIEW:409, ESCROW_REVIEW_INTENT:409, ESCROW_REVIEW_STATE:409, ESCROW_REVIEW_USED:409,
 ESCROW_SUBNAMES_OFF:409, ESCROW_SUB_CLOSED:409, ESCROW_SUB_COMMIT:409, ESCROW_SUB_CONSENT:409, ESCROW_SUB_LISTED:409, ESCROW_SUB_NAME:409, ESCROW_SUB_NOT_READY:409, ESCROW_SUB_STALE:409,
 PRIZE_POOL_NOT_CONFIGURED:409, PRIZE_PAYOUTS_DISABLED:409, PRIZE_CLAIM_IN_FLIGHT:409, PRIZE_TX_ALREADY_CREDITED:409, PRIZE_TX_NOT_FINAL:409, PRIZE_UNAVAILABLE:503,
};
const retry = new Set(['SEARCH_LOG_RATE_LIMITED','SEARCH_LOG_LIMITER_UNAVAILABLE','SEARCH_LOG_DISABLED','SEARCH_LOG_FAILED','MEDIA_HOURLY_LIMITED','MEDIA_RATE_LIMITED','MEDIA_RATE_UNAVAILABLE','MEDIA_STORAGE_DISABLED','MEDIA_UPLOAD_FAILED','FEEDBACK_DISABLED','FEEDBACK_RATE_LIMITED','FEEDBACK_UPSTREAM_FAILED','TERMS_RATE_LIMITED','TREASURY_UNAVAILABLE','NATIVE_READ_FAILED','NATIVE_HTTP','NATIVE_BUSY','NATIVE_STALE_CACHE','NETWORK_ERROR','NETWORK_HELD','NETWORK_HOLD','CHECKOUT_PAUSED','REGISTRY_UNAVAILABLE','ESCROW_DISABLED','ESCROW_UNAVAILABLE','ESCROW_HELD','ESCROW_PAUSED','ESCROW_STALE','ESCROW_NETWORK_HELD','ESCROW_NOT_FINAL','ESCROW_NODE_HTTP','ESCROW_NODE_AUTH','ESCROW_NODE_REDIRECT','ESCROW_NODE_RESPONSE_LIMIT','ESCROW_LOOKUP_HELD','ESCROW_UNALIGNED_CUT','ESCROW_CHECKPOINT_DETAILS_REQUIRED','DURABILITY_UNKNOWN_RESTART_AND_QUERY','UNKNOWN_OUTCOME','OUTCOME_UNKNOWN','PRIZE_UNAVAILABLE','PRIZE_TX_NOT_FINAL','PRIZE_CLAIM_IN_FLIGHT']);
const messages:Record<string,string> = {
 PUBLIC_RECORD_WITHHELD:'This stored record is not public. The name or reference remains unavailable; it is not free to register. No new action was dispatched. Hidden receipts are not reported as missing: keep the original packet and do not replace its nonce or request ID.',
 ESCROW_RESERVE:'Listing price or auction reserve must be at least 100.000000 POA (50.000000 POA for *.coupon deeds) and within the per-transaction escrow limit. No POA was moved.',
 NOT_COUPON:'This domain is not an active, unretired Treasury-issued *.coupon deed.',
 COUPON_STANDARD_ONLY:'Coupons can only be redeemed for an available, unreserved Standard-tier root domain (100 POA tier).',
 COUPON_BATCH_LIMIT:'A coupon batch must contain between 1 and 250 unique valid {label, recipient} entries.',
 PRIZE_ACTION:'Prize pool command action must match the requested endpoint (prize-intent, prize-detect, or prize-claim).',
 PRIZE_ACTOR:'Signed actor must match the prize pool intent creator.',
 PRIZE_BOARD:'Choose a valid leaderboard ranking board: buyers, sellers, or combined.',
 PRIZE_CATEGORY:'Choose a valid sales category: all, mint, fixed, auction, subdomain, coupon, emoji, premium, or short.',
 PRIZE_CLAIM_ID:'Provide a valid 64-character lowercase hex prize claim ID.',
 PRIZE_CLAIM_IN_FLIGHT:'This prize claim is already being paid or settled. Do not submit a duplicate claim.',
 PRIZE_CLAIM_NOT_FOUND:'No prize award exists with that claim ID.',
 PRIZE_INTENT:'Provide a valid 64-character lowercase hex prize contribution intent ID.',
 PRIZE_INTENT_NOT_FOUND:'No prize contribution intent exists with that ID.',
 PRIZE_MIN_CONTRIBUTION:'Prize pool contributions must be at least 10.000000 POA.',
 PRIZE_NOT_WINNER:'Only the winning wallet recorded for this award can claim it.',
 PRIZE_NO_ADMIN_CREDENTIAL:'Do not send an Authorization header to public prize pool endpoints.',
 PRIZE_PAYOUTS_DISABLED:'Prize pool claim payouts are not yet enabled on this server (wallet signing key not configured).',
 PRIZE_PERIOD:'Choose a valid UTC prize pool period (daily or weekly).',
 PRIZE_POOL_NOT_CONFIGURED:'The prize pool deposit wallet is not configured on this server yet.',
 PRIZE_RANK:'Prize target must be split (50/30/20), 1, 2, or 3.',
 PRIZE_ROUTE:'Unknown prize pool endpoint.',
 PRIZE_TXID:'Provide a valid 64-character lowercase hex PoA transaction ID.',
 PRIZE_TX_ALREADY_CREDITED:'This transaction has already been credited to a prize pool.',
 PRIZE_TX_AMOUNT:'On-chain transfer amount must exactly match the signed prize contribution intent.',
 PRIZE_TX_MEMO:'On-chain transfer memo must exactly match the memo returned by prize-intent.',
 PRIZE_TX_NOT_FINAL:'Transaction is not yet finalized on PoA (requires K=5 peer attestations or a quorum-anchored checkpoint). Retry once finalized.',
 PRIZE_TX_RECIPIENT:'On-chain transfer recipient must match the configured prize pool deposit address.',
 PRIZE_TX_SENDER:'On-chain transfer sender must match the signed contributor address.',
 PRIZE_UNAVAILABLE:'Prize pool service is temporarily unavailable. Retry shortly.',
 SHA256_MISMATCH:'Upstream epoch payload SHA-256 did not match the pinned snapshot digest.',
 ESCROW_TITLE:'Seller must hold an unlocked, unretired permanent deed for this name. Use list/open to resell or auction any domain or subdomain you own; use list-sub only on a root domain you own to sell new subdomains. No POA was moved.',
 ESCROW_TITLE_RESERVED:'This domain is currently locked by an open or settling escrow listing/auction (or a legacy non-auto seller handover). Wait for it to finish or cancel it first. No POA was moved.',
 ESCROW_ENCUMBERED_TITLE:'This domain has an active subname listing or registry offer. Cancel that listing or offer before listing or auctioning the parent domain. No POA was moved.',
 ESCROW_TITLE_NOT_READY:'The signed transfer packet failed registry preflight. Check deed ownership, version, nonce, and deadline. No POA was moved.',
 ESCROW_ISSUE_CONSENT:'The embedded issueFromTreasury packet must match the checkout (buyer signer, exact name, asset POA, exact price in micros, expectedDeedId null, expectedVersion 0, maxTotal "0", maxNetworkFee "0", and no coSigners). No POA was moved.',
 ESCROW_ISSUE_NOT_READY:'The embedded issueFromTreasury packet failed registry preflight. Verify name availability, nonce, deadline, and metadata witness. No POA was moved.',
 ESCROW_NODE_HTTP:'The upstream PoA node returned a temporary HTTP error during finality or freshness verification. Keep the exact signed request and retry the same bytes shortly.',
 ESCROW_SUBNAMES_OFF:'POA subname sales are not open right now. No POA was moved.',
 ESCROW_SUB_CLOSED:'This subname listing is closed. Read /v1/escrow/subnames for open listings. No POA was moved.',
 ESCROW_SUB_COMMIT:'The subname registration could not be committed after preflight. No POA was moved.',
 ESCROW_SUB_CONSENT:'The embedded issueSubname packet must match the listing (buyer signer, exact name, asset POA, exact price in micros, parentDeedId, parentOwnerVersion, maxTotal "0", maxNetworkFee "0", and no coSigners). No POA was moved.',
 ESCROW_SUB_LISTED:'This name already has an open subname listing. Cancel it before setting a new price.',
 ESCROW_SUB_NAME:'Choose a subname directly under the listed parent, like label.parent.',
 ESCROW_SUB_NOT_READY:'The embedded issueSubname packet failed registry preflight. Verify nonce, deadline, expectedGeneration, and that metadata.document.rightsHash binds parentDeedId (pass parentId: parentDeedId to build_metadata_witness). No POA was moved.',
 ESCROW_SUB_STALE:'The parent name changed since it was listed, so this listing no longer applies. No POA was moved.',
 POA_ONLY:'This registry is priced in POA. Buy, bid, list and resell names with POA checkout: read /v1/escrow/capabilities. No registry change was made.',
 PAGE_LIMIT:'Choose a whole-number page limit from 1 to 100.',
 PAGE_CURSOR:'Use the unchanged nextCursor from this collection.',
 STALE_CURSOR:'The registry changed. Restart this paginated read without a cursor.',
 QUOTE_AMBIGUOUS:'Several offers match. Read the offers and quote again with an explicit offerId.',
 QUOTE_INPUT_REQUIRED:'Supply each required quote input explicitly before signing.',
 COMMAND:'Choose one documented command. See the CLI examples in README.',
  INVALID_REQUEST:'The request could not be read. Check the documented request shape.',
 MCP_BAD_PARAMS:'MCP tool or method arguments failed schema validation (for example, a missing required field like name or an unsupported action). Check tools/list or /schemas/mcp-tools.json.',
 NOT_FOUND:'This route or resource does not exist.',
 METHOD_NOT_ALLOWED:'Use the documented HTTP method for this route.',
 BODY_TOO_LARGE:'The request body exceeds the documented limit.',
 CONTENT_TYPE:'Send exactly application/json without content encoding.',
 BROWSER_WRITES_DISABLED:'Registry writes must come from an agent with a complete signed packet, not a browser.',
 SIGNATURE:'The packet signature is invalid. Do not submit a different packet blindly.',
 NONCE:'The nonce is not current. Query the existing receipt before preparing another request.',
 IDEMPOTENCY_CONFLICT:'This request ID already belongs to different signed bytes. Query its existing receipt.',
 STALE_VERSION:'The resource version changed. Read or quote again before approving a new intent.',
 MIN_RAISE:'The bid is below the current minimum next bid.',
 AMOUNT_CAP:'The intent exceeds its approved spending cap.',
 ESCROW_DISABLED:'Escrow is switched off. No escrow command was dispatched.',
 CHECKOUT_PAUSED:'POA checkout is currently paused or disabled. Read /v1/escrow/capabilities and try again once checkout reopens.',
 NAME_INVALID:'Invalid domain or parent name. Use lowercase ASCII letters/digits or supported emoji sequences (root or label.parent).',
 NAME_TAKEN:'This domain is already registered and has no open listing or auction.',
 NETWORK_HELD:'The network is held. No registry write was accepted. Try again after recovery.',
 NETWORK_HOLD:'POA checkout is temporarily held while upstream PoA network reads recover. Try again shortly.',
 SEARCH_LOG_RATE_LIMITED:'Search saving is busy. Name checking still works.',
 SEARCH_LOG_LIMITER_UNAVAILABLE:'Search saving is temporarily unavailable. Name checking still works.',
 SEARCH_LOG_DISABLED:'Search saving is not configured. Name checks still work.',
 SEARCH_LOG_FAILED:'Search could not be saved. Name checks still work.',
 SEARCH_QUERY_PRIVATE:'Only name queries without contact, wallet or key-like text can be saved.',
 REGISTRY_UNAVAILABLE:'Registry reads are temporarily unavailable.',
 UNKNOWN_OUTCOME:'No receipt is available. Keep and query the original packet; resend only the exact same signed bytes.',
 OUTCOME_UNKNOWN:'The signed request may have been accepted. Keep it, query its receipt, and resend only the exact same signed bytes.',
 DURABILITY_UNKNOWN_RESTART_AND_QUERY:'Persistence is uncertain. Query the receipt after restart; resend only the exact same signed bytes.',
 NETWORK_ERROR:'The read failed before any signed submission. Check the connection and try again.',
 ESCROW_UNAVAILABLE:'Escrow outcome may be unknown. Keep the exact signed request and query the signed account.',
 ESCROW_HELD:'Escrow is held. Keep the exact signed request and check its account before another action.',
 ESCROW_COMMAND_EXPIRED:'The signed escrow command has expired. Sign a fresh command with a future expiry timestamp.',
 ESCROW_COMMAND_SCHEMA:'The signed escrow command is missing required fields or has an invalid shape. Check the documented schema before signing again.',
 ESCROW_DEPOSIT_BINDING:'The on-chain transfer does not match the deposit intent (sender, recipient, exact amount, and memo must all match). Deposits must be sent from the exact poa1 address that signed intent; third-party or treasury transfers cannot be credited.',
 ESCROW_DEPOSIT_MATCHES_INTENT:'This transfer already satisfies an open deposit intent and must be credited via detect instead of bounced back.',
 ESCROW_SIGNATURE:'The escrow command signature is invalid or malformed. Verify the canonical command payload and Ed25519 base58 signature.',
 INVALID_POA_ADDRESS:'Enter a valid public poa1 address.',
 INVALID_BTC_ADDRESS:'Enter a valid Bitcoin mainnet address (bc1… SegWit/Taproot or legacy 1…/3… with valid checksum).',
 INVALID_ETH_ADDRESS:'Enter a valid Ethereum 0x… address (40 hex characters).',
 INVALID_ETH_CHECKSUM:'The Ethereum address failed EIP-55 checksum verification. Use the mixed-case checksummed 0x… address.',
 INVALID_PROFILE_DESCRIPTION:'Keep the Markdown/MDX profile description to 2,000 characters and 40 lines or fewer without control or bidi-override characters.',
 INVALID_PROFILE_IMAGE:'Use an https:// URL or ipfs:// URI for the profile image.',
 INVALID_IMAGE_FORMAT:'Only PNG, JPG, WebP, or GIF images are supported.',
 IMAGE_TOO_LARGE:'Profile images must be 5 MB or smaller.',
 MEDIA_HOURLY_LIMITED:'The hourly image upload limit was reached. Try again after the time in Retry-After.',
 MEDIA_RATE_LIMITED:'Image uploads are limited to 10 per minute. Wait a moment and try again.',
 MEDIA_RATE_UNAVAILABLE:'Image upload limits could not be checked right now. Try again shortly.',
 MEDIA_STORAGE_DISABLED:'Profile media storage is not enabled on this server.',
 MEDIA_UPLOAD_FAILED:'Could not save the uploaded image. Try again.',
 PROFILE_VERSION:'Unsupported domain profile schema version. Version 1 is currently supported.',
 FEEDBACK_CAPTCHA_EXPIRED:'The verification challenge expired or was already used. Request a new code and try again.',
 FEEDBACK_CAPTCHA_INVALID:'The verification code did not match. A new code is required.',
 FEEDBACK_CONTAINS_SECRET:'Submission rejected because it looks like a private key, seed phrase, or secret token. Remove secrets before submitting.',
 FEEDBACK_DISABLED:'Public feedback submission is not configured on this server yet.',
 FEEDBACK_DUPLICATE:'This feedback was already submitted recently. Avoid duplicate reports.',
 FEEDBACK_INVALID_INPUT:'Check the feedback type, title (5–120 chars), details (15–3000 chars), and optional poa1… address.',
 FEEDBACK_POW_INVALID:'Browser verification check failed. Reload the code and submit again.',
 FEEDBACK_RATE_LIMITED:'Too many feedback submissions right now. Please wait before submitting again.',
 FEEDBACK_TOO_FAST:'Please wait a couple of seconds after loading the form before submitting.',
 FEEDBACK_UPSTREAM_FAILED:'Could not post feedback to the repository right now. Try again shortly.',
 TREASURY_UNAVAILABLE:'Live treasury balance could not be read right now. Check POAScan directly.',
 TERMS_EXPIRED:'The signed Terms statement timestamp is outside the allowed window. Refresh GET /v1/terms and sign again.',
 TERMS_INVALID_INPUT:'Provide a valid signed Terms agreement packet { statement, signature } with agreed: true and a valid public principal.',
 TERMS_RATE_LIMITED:'Too many Terms agreement requests right now. Wait a moment and try again.',
 TERMS_SIGNATURE_INVALID:'The Ed25519 signature does not match the canonical Terms statement and actor public key.',
 TERMS_VERSION_MISMATCH:'The signed Terms version or SHA-256 hash does not match the current Terms. Read GET /v1/terms first.',
};
export const ERROR_CATALOGUE:Record<string,{code:string;httpStatus:number;message:string;retryable:boolean}> = Object.freeze(Object.fromEntries(codes.map(code=>[code,Object.freeze({code,httpStatus:statuses[code]??(code.startsWith('NATIVE_')?502:400),message:messages[code]??(code.charAt(0)+code.slice(1).toLowerCase().replaceAll('_',' ')+'. Check the documented inputs and current state.'),retryable:retry.has(code)})])));
export function correlationId(value:unknown):string {
 return typeof value==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(value)?value:crypto.randomUUID();
}
export function errorEnvelope(code:string,id:string,options:{accepted?:Acceptance;message?:string}={}):ErrorEnvelope {
 const entry=Object.hasOwn(ERROR_CATALOGUE,code)?ERROR_CATALOGUE[code]!:ERROR_CATALOGUE.INVALID_REQUEST!;
 const accepted=options.accepted??false;
 return {code:entry.code,message:options.message??entry.message,retryable:accepted==='unknown'||entry.retryable,accepted,docs:'https://github.com/maximusmaximus/poa-domains/blob/main/docs/ERRORS.md#'+entry.code.toLowerCase(),requestId:id};
}
export function errorReply(status:number,value:unknown,id:string):{status:number;body:Record<string,unknown>} {
 const old=value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
 const code=typeof old.code==='string'&&Object.hasOwn(ERROR_CATALOGUE,old.code)?old.code:'INVALID_REQUEST';
 const accepted=old.accepted===true?true:old.accepted==='unknown'||code==='UNKNOWN_OUTCOME'?'unknown':false;
 const envelope=errorEnvelope(code,id,{accepted,...(typeof old.message==='string'?{message:old.message}:{})});
 return {status:ERROR_CATALOGUE[code]?.httpStatus??status,body:{...old,...envelope}};
}
export async function envelopeResponse(response:Response,id:string):Promise<Response> {
 if(response.status<400)return response; // byte-for-byte live success compatibility
 const old=await response.json();const reply=errorReply(response.status,old,id),headers=new Headers(response.headers);
 headers.delete('content-length');headers.set('content-type','application/json; charset=utf-8');
 if(reply.body.code==='NETWORK_HELD'||reply.body.code==='NETWORK_HOLD'||reply.body.code==='ESCROW_NETWORK_HELD')headers.set('retry-after','30');
 return new Response(JSON.stringify(reply.body),{status:reply.status,headers});
}
export function parseEscrowFault(error:unknown):{code:string;registryCode:string|null}|null {
 const raw=error instanceof Fault?error.code:error instanceof Error?error.message:null;
 if(!raw)return null;
 // need(ok) defaults to INVALID_INPUT (used by obj()/flag()); classify it as a 400 client error
 // instead of letting uncatalogued input faults fall through to 503 ESCROW_HELD (accepted: "unknown").
 if(raw==='INVALID_INPUT')return {code:'INVALID_REQUEST',registryCode:null};
 const sep=raw.indexOf(':');
 if(sep>0){
  const outer=raw.slice(0,sep),inner=raw.slice(sep+1);
  if(outer.startsWith('ESCROW_')&&Object.hasOwn(ERROR_CATALOGUE,outer)&&/^[A-Z0-9_]+$/.test(inner))
   return {code:outer,registryCode:Object.hasOwn(ERROR_CATALOGUE,inner)?inner:null};
  return null;
 }
 return /^ESCROW_[A-Z_]+$/.test(raw)||Object.hasOwn(ERROR_CATALOGUE,raw)?{code:raw,registryCode:null}:null;
}
export function escrowPreflightMessage(code:string,registryCode:string|null):string|undefined {
 if(!registryCode||!Object.hasOwn(ERROR_CATALOGUE,registryCode))return undefined;
 if(code==='ESCROW_SUB_NOT_READY'&&registryCode==='METADATA_BINDING')
  return 'Subname registration failed registry preflight (METADATA_BINDING): for issueSubname, metadata.document.rightsHash must bind parentDeedId — pass parentId: parentDeedId to build_metadata_witness (or omit parentId on MCP to auto-resolve). No POA was moved.';
 const prefix=code==='ESCROW_SUB_NOT_READY'?'Subname registration':code==='ESCROW_ISSUE_NOT_READY'?'New-name registration':'Title transfer';
 return `${prefix} failed registry preflight (${registryCode}): ${ERROR_CATALOGUE[registryCode]!.message} No POA was moved.`;
}
export function faultEnvelope(error:unknown,id=correlationId(undefined)):ErrorEnvelope {
 const e=error as {accepted?:Acceptance;detail?:ErrorEnvelope};
 return errorEnvelope(error instanceof Fault?error.code:'CLI_ERROR',e?.detail?.requestId??id,{accepted:e?.detail?.accepted??false});
}
