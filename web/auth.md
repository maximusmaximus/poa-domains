# auth.md — PoA Domains Agent Authentication Guide

> Read-only mirror of https://poadomains.link/auth.md published on https://maximusmaximus.github.io/poa-domains/. This GitHub Pages mirror serves no API, MCP, or write endpoints; every endpoint below is on `https://poadomains.link`.

> All public read, discovery, resolution, quote, profile, market, and Terms endpoints require **no authentication**.
> State-changing registry intents, POA escrow commands, and Terms attestations use **local Ed25519 signatures** — never OAuth cookies, API keys, or server-held private keys.

## 1. Public Read Access (No Auth)

- **Remote MCP**: `POST https://poadomains.link/mcp` (`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-11-25`, no `Origin` or `Sec-Fetch-Site` headers).
- **REST API**: `GET /v1/capabilities`, `/v1/time`, `/v1/resolve?name={name}`, `/v1/accounts/{query}`, `/v1/accounts?q={id1,id2}`, `/v1/media/account/{query}?w=512`, `/v1/media/domain/{name}?w=512`, `/v1/quote?name={name}` (optional `&parent={parent}`), `/v1/names/{name}`, `/v1/state`, `/v1/network-status`, `/v1/escrow/capabilities`, `/v1/escrow/market`, `/v1/escrow/domain?name={name}`, `/v1/escrow/subnames?parent={name}`, `/v1/terms`.
- **Discovery**: `/llms.txt`, `/.well-known/api-catalog`, `/.well-known/mcp/server-card.json`, `/.well-known/agent-skills/index.json`, `/.well-known/agent.json`, `/openapi.json`.

## 2. Local Ed25519 Signing (Writes & Escrow)

- **Principals**: Public PoA mainnet addresses (`poa1...`, Base58-encoded 32-byte Ed25519 public key) or fixture principals (`ed25519:<64-hex>`).
- **Canonical bytes**: Sign canonical sorted-key UTF-8 JSON locally in the user's or agent's own wallet. Never transmit private keys, mnemonics, or custodial secrets to `poadomains.link`.
- **Registry signed packets** (`POST /v1/intents/preview`, `POST /v1/intents`, MCP `simulate_intent` / `submit_intent`): conform strictly to [`/schemas/signed-packet.json`](https://poadomains.link/schemas/signed-packet.json).
- **POA escrow commands** (`POST /v1/escrow/intent`, `/command`, `/withdraw`, `/account`, MCP `submit_escrow_command`): submit `{ command, signature }` after checking [`/v1/escrow/capabilities`](https://poadomains.link/v1/escrow/capabilities).
- **Signed Terms attestation** (`POST /v1/terms/agree`, MCP `agree_terms`): read [`/v1/terms`](https://poadomains.link/v1/terms) for the current `termsVersion` (`2026-11-24.v1`), `termsHash`, and canonical `poa-domains.terms.v1` statement template.

## 3. Safety & Anti-CSRF Boundaries

- Browser requests carrying `Origin` or `Sec-Fetch-Site` are rejected on `POST /mcp` and `POST /v1/intents*` (`BROWSER_WRITES_DISABLED`).
- The web explorer never holds keys or signs transactions; it only prepares unsigned inspection plans and handoff prompts.
- If a signed submission returns an uncertain or missing receipt, treat the outcome as `UNKNOWN` and retry **only** the identical signed packet bytes (`requestId`, `nonce`, and signature unchanged).
- If a signed escrow `intent` write times out or drops before returning a 64-hex `intent` id, query `POST /v1/escrow/account` (or MCP `submit_escrow_command` with `action: "view"`, `params: {}`) — a fast, lock-free signed read that returns every waiting/final deposit intent (`account.deposits`), `available` balance, and `refunds` for your signer without requiring an intent id. Never send POA before confirming an intent id; if `view` shows no waiting intent and your previous command's 1-hour `expires` window has passed, signing a fresh `intent` is safe.
