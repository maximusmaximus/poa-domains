/** Agent-readiness discovery documents, RFC 8288 links, sitemap XML, and Markdown negotiation helpers.
 * Pure deterministic publication; never calls a backend or reads secrets. */
import { createHash } from "node:crypto";
import { API_LIMITS, API_ORIGIN, API_SCHEMA_VERSION, API_SURFACE } from "./api-contract.js";
import { mcpToolsDocument } from "./discovery.js";
import { normalizeName } from "./names.js";
import { POA_CHECKOUT_STEPS, POA_NEW_NAME_PRICES } from "./new-name-prices.js";
import { DEFAULT_RESERVED_NAMES } from "./reserved.js";
import { TERMS_HASH, TERMS_URL, TERMS_VERSION } from "./terms.js";

const RESERVED_ROOT_SET = new Set<string>(DEFAULT_RESERVED_NAMES);

export interface AgentReadinessDoc {
  type: string;
  text: string;
}

export const AGENT_LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
  '</openapi.json>; rel="service-desc"; type="application/json"',
  '</.well-known/mcp/server-card.json>; rel="service-meta"; type="application/json"',
  '</.well-known/agent-skills/index.json>; rel="describedby"; type="application/json"',
  '</auth.md>; rel="service-doc"; type="text/markdown"',
].join(", ");

export const ROBOTS_TXT = [
  "User-agent: Twitterbot",
  "Allow: /",
  "",
  "User-agent: *",
  "Content-Signal: search=yes, ai-input=yes, ai-train=no",
  "Allow: /",
  "Disallow: /v1/admin/",
  "",
  `Sitemap: ${API_ORIGIN}/sitemap.xml`,
  "",
].join("\n");

export const AUTH_MD = [
  "# auth.md — PoA Domains Agent Authentication Guide",
  "",
  "> All public read, discovery, resolution, quote, profile, market, and Terms endpoints require **no authentication**.",
  "> State-changing registry intents, POA escrow commands, and Terms attestations use **local Ed25519 signatures** — never OAuth cookies, API keys, or server-held private keys.",
  "",
  "## 1. Public Read Access (No Auth)",
  "",
  "- **Remote MCP**: `POST " + API_ORIGIN + "/mcp` (`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-11-25`, no `Origin` or `Sec-Fetch-Site` headers).",
  "- **REST API**: `GET /v1/capabilities`, `/v1/time`, `/v1/resolve?name={name}`, `/v1/accounts/{query}`, `/v1/accounts?q={id1,id2}`, `/v1/media/account/{query}?w=512`, `/v1/media/domain/{name}?w=512`, `/v1/quote?name={name}` (optional `&parent={parent}`), `/v1/names/{name}`, `/v1/state`, `/v1/network-status`, `/v1/escrow/capabilities`, `/v1/escrow/market`, `/v1/escrow/domain?name={name}`, `/v1/escrow/subnames?parent={name}`, `/v1/terms`.",
  "- **Discovery**: `/llms.txt`, `/.well-known/api-catalog`, `/.well-known/mcp/server-card.json`, `/.well-known/agent-skills/index.json`, `/.well-known/agent.json`, `/openapi.json`.",
  "",
  "## 2. Local Ed25519 Signing (Writes & Escrow)",
  "",
  "- **Principals**: Public PoA mainnet addresses (`poa1...`, Base58-encoded 32-byte Ed25519 public key) or fixture principals (`ed25519:<64-hex>`).",
  "- **Canonical bytes**: Sign canonical sorted-key UTF-8 JSON locally in the user's or agent's own wallet. Never transmit private keys, mnemonics, or custodial secrets to `poadomains.link`.",
  "- **Registry signed packets** (`POST /v1/intents/preview`, `POST /v1/intents`, MCP `simulate_intent` / `submit_intent`): conform strictly to [`/schemas/signed-packet.json`](" + API_ORIGIN + "/schemas/signed-packet.json).",
  "- **POA escrow commands** (`POST /v1/escrow/intent`, `/command`, `/withdraw`, `/account`, MCP `submit_escrow_command`): submit `{ command, signature }` after checking [`/v1/escrow/capabilities`](" + API_ORIGIN + "/v1/escrow/capabilities).",
  "- **Signed Terms attestation** (`POST /v1/terms/agree`, MCP `agree_terms`): read [`/v1/terms`](" + API_ORIGIN + "/v1/terms) for the current `termsVersion` (`" + TERMS_VERSION + "`), `termsHash`, and canonical `poa-domains.terms.v1` statement template.",
  "",
  "## 3. Safety & Anti-CSRF Boundaries",
  "",
  "- Browser requests carrying `Origin` or `Sec-Fetch-Site` are rejected on `POST /mcp` and `POST /v1/intents*` (`BROWSER_WRITES_DISABLED`).",
  "- The web explorer never holds keys or signs transactions; it only prepares unsigned inspection plans and handoff prompts.",
  "- If a signed submission returns an uncertain or missing receipt, treat the outcome as `UNKNOWN` and retry **only** the identical signed packet bytes (`requestId`, `nonce`, and signature unchanged).",
  "- If a signed escrow `intent` write times out or drops before returning a 64-hex `intent` id, query `POST /v1/escrow/account` (or MCP `submit_escrow_command` with `action: \"view\"`, `params: {}`) — a fast, lock-free signed read that returns every waiting/final deposit intent (`account.deposits`), `available` balance, and `refunds` for your signer without requiring an intent id. Never send POA before confirming an intent id; if `view` shows no waiting intent and your previous command's 1-hour `expires` window has passed, signing a fresh `intent` is safe.",
  "",
].join("\n");

interface HostedSkill {
  name: string;
  description: string;
  body: string;
}

const HOSTED_SKILLS: readonly HostedSkill[] = Object.freeze([
  {
    name: "poa-domain-lookup",
    description:
      "Resolve PoA Domains names, check availability and POA pricing, inspect public domain profiles, active POA sales/auctions, and subdomain listings.",
    body: [
      "---",
      "name: poa-domain-lookup",
      "description: Resolve PoA Domains names, check availability and POA pricing, inspect public domain profiles, active POA sales/auctions, and subdomain listings.",
      "---",
      "",
      "# PoA Domain Lookup",
      "",
      "Use this skill to read live public state from PoA Domains (`" + API_ORIGIN + "`). No authentication is required.",
      "",
      "## Preferred Transport: Remote MCP",
      "",
      "- Endpoint: `POST " + API_ORIGIN + "/mcp` (`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-11-25`, no `Origin` header).",
      "- Read tools: `read_capabilities`, `lookup_account`, `resolve_domain`, `quote_domain`, `get_domain_profile`, `get_owner_profile`, `list_poa_auctions`, `get_escrow_capabilities`, `get_terms`.",
      "- Account resource template: `poa://accounts/{query}` (accepts a `poa1…` / `ed25519:…` principal or domain name).",
      "",
      "## REST Equivalent",
      "",
      "1. Look up a single account (by `poa1…` address or domain) with display label, avatar URLs, monogram fallback, primary profile, and held domains: `GET " + API_ORIGIN + "/v1/accounts/<query>` (add `?includeNames=false` when rendering badges only).",
      "2. Batch look up 1–50 comma-separated accounts/domains in one request: `GET " + API_ORIGIN + "/v1/accounts?q=<id1,id2,...>` (optional `&includeNames=false`; returns `items[]` and `byQuery{}`).",
      "3. Embed profile avatars cross-origin (`CORS *`, `CORP: cross-origin`): `GET " + API_ORIGIN + "/v1/media/account/<query>?w=512` (bound primary domain avatar) or `GET " + API_ORIGIN + "/v1/media/domain/<name>?w=512` (specific domain avatar; omit `?w=512` for original bytes). Check `hasAvatar` before rendering `<img>` in lists, or fall back to the deterministic 6-tone monogram `{ glyph, tone }`.",
      "4. Display standard: canonical names are lowercase; render visual labels ASCII-UPPERCASE as bare names with no `.poa` suffix (e.g. `COUPON`, `SHOP.AI`, `❤️`), falling back to `poa1x...abcd` when `primaryName` is `null`. Only `primaryName` (explicitly bound via `setPrimaryName`) represents an address badge.",
      "5. Check registry identity and limits: `GET " + API_ORIGIN + "/v1/capabilities`.",
      "6. Quote live POA price, availability, price source (`treasury`, `listing`, `subname_offer`, `auction`), and checkout status: `GET " + API_ORIGIN + "/v1/quote?name=<name>` (add `&parent=<parent>` for subnames).",
      "7. Resolve a domain or check availability: `GET " + API_ORIGIN + "/v1/resolve?name=<name>` and `GET " + API_ORIGIN + "/v1/names/<name>`.",
      "8. Check live POA escrow availability, sales, and auctions: `GET " + API_ORIGIN + "/v1/escrow/capabilities`, `GET " + API_ORIGIN + "/v1/escrow/market`, `GET " + API_ORIGIN + "/v1/escrow/domain?name=<name>`, and `GET " + API_ORIGIN + "/v1/escrow/subnames?parent=<root>`.",
      "9. Request Markdown summaries directly on `/`, `/terms`, `/d/<name>`, or `/p/<owner>` with `Accept: text/markdown` (low-token lookups; the `x-markdown-tokens` response header estimates size).",
      "",
      "## Discovery",
      "",
      "- MCP server card: `" + API_ORIGIN + "/.well-known/mcp/server-card.json`.",
      "- Agent skills index (SHA-256 digests): `" + API_ORIGIN + "/.well-known/agent-skills/index.json`.",
      "- API catalog (RFC 9727): `" + API_ORIGIN + "/.well-known/api-catalog`.",
      "",
      "## Critical Rules",
      "",
      "- `livePoA: false`: this is an application registry with permanent deeds, not a native PoA naming protocol.",
      "- `PUBLIC_RECORD_WITHHELD` means the name is hidden from public lists and **remains reserved** — never treat it as available.",
      "- New-name prices: `" + POA_NEW_NAME_PRICES.standard + " POA` (common/standard) or `" + POA_NEW_NAME_PRICES.premium + " POA` (premium single emoji).",
      "",
    ].join("\n"),
  },
  {
    name: "poa-domain-checkout",
    description:
      "Execute POA escrow checkout to mint new domains, buy fixed-price listings, bid on POA auctions, purchase subdomains, or withdraw unused POA safely.",
    body: [
      "---",
      "name: poa-domain-checkout",
      "description: Execute POA escrow checkout to mint new domains, buy fixed-price listings, bid on POA auctions, purchase subdomains, or withdraw unused POA safely.",
      "---",
      "",
      "# PoA Domain Checkout (Native POA Escrow)",
      "",
      "Use this skill when the user explicitly approves spending POA to mint, buy, bid on, or purchase a subdomain on PoA Domains.",
      "",
      "## Pre-Flight Checks (Required)",
      "",
      "1. Verify `GET " + API_ORIGIN + "/v1/escrow/capabilities` shows `enabled: true`, `paused: false`, and `held: false`.",
      "2. Verify `GET " + API_ORIGIN + "/v1/network-status` shows `hold: false`.",
      "3. Confirm exact price, recipient escrow address, unique memo `poadomains:<intent>`, and user spending cap before signing or sending POA.",
      "4. Never transmit private keys to `" + API_ORIGIN + "`; sign all commands locally with the user's Ed25519 key (`poa1...`).",
      "",
      "## Checkout Flow",
      "",
      POA_CHECKOUT_STEPS,
      "",
      "## Finality & Retry Safety",
      "",
      "- Funding must originate from the exact same `poa1...` address that signed the escrow intent (`ESCROW_DEPOSIT_BINDING`).",
      "- Wait for PoA network finality (`K=5` attestations or checkpoint) before submitting `issue`, `buy`, `bid`, or `buy-sub`.",
      "- If a submission outcome is uncertain, query `POST /v1/escrow/account` (or MCP `submit_escrow_command` with `action: \"view\"`, `params: {}`) to list all recorded waiting/final deposit intents without needing an intent ID, or `GET /v1/escrow/intent?id=<intent>` / `GET /v1/receipts/<intentId>` once you have the ID, and retry **only** the exact same signed command/packet bytes while unexpired.",
      "",
    ].join("\n"),
  },
  {
    name: "poa-domain-manage",
    description:
      "Manage owned permanent PoA Domains deeds: update public profiles and avatars, set a default primary domain, list domains or subdomains for POA sale/auction, or transfer ownership.",
    body: [
      "---",
      "name: poa-domain-manage",
      "description: Manage owned permanent PoA Domains deeds: update public profiles and avatars, set a default primary domain, list domains or subdomains for POA sale/auction, or transfer ownership.",
      "---",
      "",
      "# PoA Domain Management",
      "",
      "Use this skill to inspect and update domains held by a `poa1...` owner using locally signed Ed25519 packets.",
      "",
      "## Supported Management Actions",
      "",
      "1. **Public Domain Profile (`setMetadata`)**: Build a `poa-domains.profile.v1` witness via MCP `build_profile_witness` (POA/BTC/ETH addresses, multi-line Markdown / safe MDX bio using real `\\n` newlines <= 2,000 chars / 40 lines, `https://` or `ipfs://` image). Optionally upload PNG/JPG/WebP/GIF avatars (<= 5 MB) via `POST /v1/media/upload` first. Note: all profile fields and avatars are public, backed up to R2, and pinned to IPFS.",
      "2. **Default / Main Domain (`setPrimaryName`)**: Bind one held domain to the owner address via `{ name, expectedDeedId, expectedVersion }` (or `{ name: null, expectedDeedId: null, expectedVersion: 0 }` to clear).",
      "3. **Sell or Auction (`escrow list` / `escrow open`)**: List an owned domain or subdomain for fixed-price POA sale or POA auction through `/v1/escrow/command` (minimum `100.000000 POA`; settlement is automatic once sold or closed).",
      "4. **Sell Subdomains (`escrow list-sub` / `cancel-sub`)**: Set one fixed POA price (minimum `100.000000 POA`) for new subnames under an unlocked root domain you hold. Updating the price (`cancel-sub` then `list-sub`) applies only to future subdomain mints and never affects already-minted permanent subdomains or past sale prices.",
      "5. **Transfer Title (`transfer`)**: Permanently transfer a deed to a new recipient; transferring resets attached profile fields/records (archived in history) and clears any default-domain binding on it.",
      "",
      "## Safe Execution Order",
      "",
      "- Read current deed version and nonce (`GET /v1/names/<name>`, `GET /v1/nonce?signer=<actor>`).",
      "- Obtain explicit user approval, locally sign the canonical packet conforming to `/schemas/signed-packet.json`, preflight with `POST /v1/intents/preview` (or MCP `simulate_intent`), then submit with `POST /v1/intents` (or MCP `submit_intent`) and poll `GET /v1/receipts/<intentId>`.",
      "",
    ].join("\n"),
  },
]);

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function apiCatalogDocument() {
  return {
    linkset: [
      {
        anchor: `${API_ORIGIN}/v1`,
        "service-desc": [
          { href: `${API_ORIGIN}/openapi.json`, type: "application/openapi+json" },
        ],
        "service-doc": [
          { href: `${API_ORIGIN}/llms.txt`, type: "text/plain" },
          { href: `${API_ORIGIN}/auth.md`, type: "text/markdown" },
        ],
        status: [
          { href: `${API_ORIGIN}/healthz`, type: "application/json" },
          { href: `${API_ORIGIN}/v1/network-status`, type: "application/json" },
        ],
      },
      {
        anchor: `${API_ORIGIN}/mcp`,
        "service-desc": [
          { href: `${API_ORIGIN}/schemas/mcp-tools.json`, type: "application/schema+json" },
        ],
        "service-meta": [
          { href: `${API_ORIGIN}/.well-known/mcp/server-card.json`, type: "application/json" },
        ],
        "service-doc": [
          { href: `${API_ORIGIN}/llms.txt`, type: "text/plain" },
          { href: `${API_ORIGIN}/auth.md`, type: "text/markdown" },
        ],
      },
    ],
  };
}

export function mcpServerCardDocument() {
  const toolsDoc = mcpToolsDocument();
  const tools = Array.isArray(toolsDoc["x-tools"])
    ? toolsDoc["x-tools"].map((t: { name: string; description?: string }) => ({
        name: t.name,
        description: t.description ?? "",
      }))
    : [];
  return {
    serverInfo: {
      name: "poa-domains",
      title: "PoA Domains Registry",
      version: API_SCHEMA_VERSION,
      description:
        "Application registry and POA escrow MCP server for permanent names, public profiles, and subdomains. Native-chain naming is not enabled (livePoA:false).",
    },
    protocolVersion: API_SURFACE.mcp.protocolVersion,
    endpoint: API_SURFACE.mcp.url,
    transport: {
      type: "streamable-http",
      endpoint: "/mcp",
      url: API_SURFACE.mcp.url,
      stateless: true,
      method: "POST",
      accept: "application/json, text/event-stream",
    },
    remotes: [
      {
        type: "streamable-http",
        url: API_SURFACE.mcp.url,
        supportedProtocolVersions: [API_SURFACE.mcp.protocolVersion],
      },
    ],
    authentication: {
      required: false,
      read: "none",
      write: "ed25519-signed-packet",
      documentation: `${API_ORIGIN}/auth.md`,
      schemes: [
        {
          type: "none",
          scope: "Public discovery, resolution, profile, market, quote, and Terms read tools.",
        },
        {
          type: "ed25519-signed-packet",
          scope:
            "Locally signed Ed25519 packets for registry writes, POA escrow commands, and Terms attestations. Never send private keys or custodial secrets.",
          schema: `${API_ORIGIN}/schemas/signed-packet.json`,
        },
      ],
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
    },
    limits: {
      maxBodyBytes: API_LIMITS.bodyBytes,
      rateLimitPerMinutePerIp: 60,
    },
    documentationUrl: `${API_ORIGIN}/llms.txt`,
    schemas: {
      mcpTools: `${API_ORIGIN}/schemas/mcp-tools.json`,
      signedPacket: `${API_ORIGIN}/schemas/signed-packet.json`,
      openApi: `${API_ORIGIN}/openapi.json`,
      agentCard: `${API_ORIGIN}/.well-known/agent.json`,
    },
    tools,
  };
}

export function agentSkillsIndexDocument() {
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: HOSTED_SKILLS.map((skill) => ({
      name: skill.name,
      type: "skill-md",
      description: skill.description,
      url: `/.well-known/agent-skills/${skill.name}/SKILL.md`,
      digest: `sha256:${sha256Hex(skill.body)}`,
    })),
  };
}

export function agentReadinessDocuments(): Record<string, AgentReadinessDoc> {
  const jsonDoc = (value: unknown, type = "application/json; charset=utf-8"): AgentReadinessDoc => ({
    type,
    text: JSON.stringify(value, null, 2) + "\n",
  });
  const serverCard = jsonDoc(mcpServerCardDocument());
  const docs: Record<string, AgentReadinessDoc> = {
    "/robots.txt": { type: "text/plain; charset=utf-8", text: ROBOTS_TXT },
    "/auth.md": { type: "text/markdown; charset=utf-8", text: AUTH_MD },
    "/.well-known/api-catalog": jsonDoc(
      apiCatalogDocument(),
      'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"; charset=utf-8',
    ),
    "/.well-known/mcp/server-card.json": serverCard,
    "/.well-known/mcp.json": serverCard,
    "/.well-known/agent-skills/index.json": jsonDoc(agentSkillsIndexDocument()),
  };
  for (const skill of HOSTED_SKILLS) {
    docs[`/.well-known/agent-skills/${skill.name}/SKILL.md`] = {
      type: "text/markdown; charset=utf-8",
      text: skill.body,
    };
  }
  return docs;
}

/** Read-only GitHub Pages mirror copies of the static discovery documents.
 * Every URL points at the Worker origin; the mirror never serves the API, MCP, or writes. */
export const PAGES_MIRROR_ORIGIN = "https://maximusmaximus.github.io/poa-domains";
export const PAGES_MIRROR_DOC_PATHS = Object.freeze([
  "/auth.md",
  "/.well-known/api-catalog",
  "/.well-known/mcp/server-card.json",
  "/.well-known/agent-skills/index.json",
]);

export function pagesMirrorAgentReadinessDocuments(): Record<string, AgentReadinessDoc> {
  const worker = agentReadinessDocuments();
  const note =
    "> Read-only mirror of " + API_ORIGIN + "/auth.md published on " + PAGES_MIRROR_ORIGIN +
    "/. This GitHub Pages mirror serves no API, MCP, or write endpoints; every endpoint below is on `" + API_ORIGIN + "`.";
  const [heading, ...rest] = AUTH_MD.split("\n");
  const skills = agentSkillsIndexDocument();
  const out: Record<string, AgentReadinessDoc> = {
    "/auth.md": { type: worker["/auth.md"]!.type, text: [heading, "", note, ...rest].join("\n") },
    "/.well-known/api-catalog": worker["/.well-known/api-catalog"]!,
    "/.well-known/mcp/server-card.json": worker["/.well-known/mcp/server-card.json"]!,
    "/.well-known/agent-skills/index.json": {
      type: worker["/.well-known/agent-skills/index.json"]!.type,
      text:
        JSON.stringify(
          { ...skills, skills: skills.skills.map((skill) => ({ ...skill, url: API_ORIGIN + skill.url })) },
          null,
          2,
        ) + "\n",
    },
  };
  return out;
}

const AGENT_DOCS = new Map(Object.entries(agentReadinessDocuments()));

export const AGENT_READINESS_PATHS = Object.freeze([...AGENT_DOCS.keys()]);

export function agentReadinessDocument(pathname: string): AgentReadinessDoc | null {
  return AGENT_DOCS.get(pathname) ?? null;
}

// Returns true iff the HTTP Accept header explicitly prefers text/markdown over text/html.
// Wildcards (*/* or text/*) never trigger Markdown so browsers and generic clients keep HTML.
export function prefersMarkdown(accept: string | null | undefined): boolean {
  if (!accept || typeof accept !== "string") return false;
  let mdQ = -1;
  let htmlQ = -1;
  for (const rawPart of accept.split(",")) {
    const segs = rawPart.split(";").map((s) => s.trim()).filter(Boolean);
    if (!segs.length) continue;
    const media = segs[0]!.toLowerCase();
    if (media !== "text/markdown" && media !== "text/x-markdown" && media !== "text/html" && media !== "application/xhtml+xml") {
      continue;
    }
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = /^q\s*=\s*([0-9]*\.?[0-9]+)$/i.exec(segs[i]!);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed;
        else q = 0;
        break;
      }
    }
    if (media === "text/markdown" || media === "text/x-markdown") {
      if (q > mdQ) mdQ = q;
    } else if (q > htmlQ) {
      htmlQ = q;
    }
  }
  return mdQ > 0 && (htmlQ < 0 || mdQ >= htmlQ);
}

export function estimateMarkdownTokens(markdown: string): number {
  return Math.max(1, Math.ceil(markdown.length / 4));
}

export function renderHomeMarkdown(): string {
  return [
    "# PoA Domains",
    "",
    "> Permanent domain registry, public domain profiles, subdomains, and POA escrow marketplace at `" + API_ORIGIN + "`.",
    "> Standalone application registry (`livePoA: false`); native PoA naming is not enabled.",
    "",
    "## Pricing & Ownership",
    "",
    "- **Permanent ownership**: no renewals or expiry.",
    "- **New domains**: `" + POA_NEW_NAME_PRICES.standard + " POA` (common/standard) or `" + POA_NEW_NAME_PRICES.premium + " POA` (premium single emoji) via native POA escrow checkout.",
    "- **Resales, auctions & subdomains**: minimum `100.000000 POA` for fixed-price domain/subdomain sales (`list`), auctions (`open`), and subdomain offers (`list-sub`, `GET /v1/escrow/subnames?parent=<root>`).",
    "- **Public profiles (v1)**: POA/BTC/ETH receiving addresses, Markdown / safe MDX bio (<= 2,000 chars / 40 lines), and avatar image backed up to R2 and pinned to IPFS.",
    "",
    "## Machine-Readable Discovery",
    "",
    "- **Remote MCP**: `POST " + API_ORIGIN + "/mcp` (Streamable HTTP, protocol `" + API_SURFACE.mcp.protocolVersion + "`, stateless)",
    "- **MCP Server Card**: [`/.well-known/mcp/server-card.json`](" + API_ORIGIN + "/.well-known/mcp/server-card.json)",
    "- **API Catalog (RFC 9727)**: [`/.well-known/api-catalog`](" + API_ORIGIN + "/.well-known/api-catalog)",
    "- **Agent Skills Index**: [`/.well-known/agent-skills/index.json`](" + API_ORIGIN + "/.well-known/agent-skills/index.json)",
    "- **OpenAPI 3.1**: [`/openapi.json`](" + API_ORIGIN + "/openapi.json)",
    "- **Agent Summary (`llms.txt`)**: [`/llms.txt`](" + API_ORIGIN + "/llms.txt)",
    "- **Authentication Guide**: [`/auth.md`](" + API_ORIGIN + "/auth.md)",
    "- **Agent Card**: [`/.well-known/agent.json`](" + API_ORIGIN + "/.well-known/agent.json)",
    "- **Terms & Conditions**: [`/terms`](" + API_ORIGIN + TERMS_URL + ") (`" + TERMS_VERSION + "`)",
    "",
    "## Core Read Endpoints",
    "",
    "- `GET /v1/capabilities` — registry identity, limits, policies, and surface metadata",
    "- `GET /v1/resolve?name={name}` & `GET /v1/names/{name}` — domain availability, deed, and public profile",
    "- `GET /v1/state` — committed public registry state snapshot (withheld names excluded and remain reserved)",
    "- `GET /v1/escrow/capabilities` — live POA checkout status (`enabled`, `paused`, `held`), limits, and escrow address",
    "- `GET /v1/escrow/market` & `GET /v1/escrow/subnames` — active POA fixed-price listings, auctions, and subdomain offers",
    "- `GET /v1/network-status` — live PoA mainnet connectivity status",
    "",
    "## POA Checkout Summary",
    "",
    POA_CHECKOUT_STEPS,
    "",
    "## Safety Boundaries",
    "",
    "- Never send private keys or recovery phrases to `" + API_ORIGIN + "`; all writes and escrow commands are signed locally with Ed25519.",
    "- Hidden records return `PUBLIC_RECORD_WITHHELD` and remain reserved; never treat them as available.",
    "- Discovery documents are informational only, never authorization to spend POA.",
    "",
  ].join("\n");
}

export function renderTermsMarkdown(): string {
  return [
    "# Terms & Conditions — PoA Domains",
    "",
    "- **Version**: `" + TERMS_VERSION + "`",
    "- **SHA-256 (`terms.html`)**: `" + TERMS_HASH + "`",
    "- **Machine-readable attestation endpoint**: `GET " + API_ORIGIN + "/v1/terms` and `POST " + API_ORIGIN + "/v1/terms/agree` (or MCP `get_terms` / `agree_terms`)",
    "",
    "## About",
    "",
    "This is a separate application registry for permanent names and public profiles using custodial POA escrow, not a native PoA naming protocol. These notes summarize the app's current rules and privacy practices. First-time visitors must accept these Terms before using the site, and agents may cryptographically sign and record acceptance.",
    "",
    "## Ownership",
    "",
    "Registry ownership is permanent, with no renewals or expiry. Names can change hands by resale or transfer. Retiring a subdomain requires its holder and parent owner; the retired path stays reserved.",
    "",
    "Domain owners may also publish a versioned public profile (v1) per name containing POA, BTC, and ETH receiving addresses, a short plain-text bio (up to 280 characters), and an avatar image (PNG, JPG, WebP, or GIF up to 5 MB, or an https/ipfs link). All profile fields and uploaded images are public, published in the registry, backed up to Cloudflare R2, and pinned to IPFS.",
    "",
    "## Payments & Fees",
    "",
    "Prices, bids, purchases, resales, subname sales, and refunds are in POA through POA checkout. New names cost 100 POA (common) or 1000 POA (premium). Parent holders may set one fixed POA price for new subnames, with holder proceeds (minus applicable protocol fees) paid out from escrow. Read the current POA checkout status before any payment. Some stored names are hidden from the public view, not deleted. Hidden names remain unavailable. Native naming is not enabled.",
    "",
    "The cart is an unsigned plan, not a payment. POA checkout covers new names, subname sales, resale and auctions of existing names, and refunds. Review the current price, fees, recipient, amount and unique memo before approving a payment. Funding escrow is not a bid, purchase or title transfer. The site footer also displays live read-only Domains Treasury balances (escrow and treasury wallets) with links to POAScan.",
    "",
    "## Refunds",
    "",
    "Eligible outbid, cancellation and expiry refunds go only to the original payer. Pauses do not erase obligations. There is no automatic refund after an uncertain or verified payout; check the recorded status before retrying anything.",
    "",
    "## Agents",
    "",
    "The browser does not sign. Copied requests need separate review and approval. Never share or enter private keys, passwords or recovery phrases on this site. Re-check ownership, prices and versions before signing.",
    "",
    "Agents may inspect and prepare public profile updates via MCP (`get_domain_profile`, `build_profile_witness`) and upload avatar images via `POST /v1/media/upload`. Agents may also read the current Terms version/hash and submit a locally signed Ed25519 attestation via `POST /v1/terms/agree` or MCP (`get_terms`, `agree_terms`).",
    "",
    "## Privacy & Search Logs",
    "",
    "Submitted name searches are stored in private search logs without IP addresses or account identifiers. Query text is saved; do not enter personal information, wallet addresses or keys. Typing alone is not logged.",
    "",
    "- **Public domain profiles & avatar uploads**: Any profile fields you save and any avatar images you upload are published publicly in the registry, backed up in Cloudflare R2, and pinned to public IPFS (Pinata). Rate limiting on uploads uses transient edge IP counters and does not write raw IPs into the registry.",
    "- **Bug reports & feature requests**: Feedback submitted through the Bug / Feature popup is posted publicly as a GitHub issue on `maximusmaximus/poa-domains` (including any optional `poa1...` address and details you enter) and archived in R2. Anti-abuse checks use self-hosted SVG CAPTCHAs, browser Proof-of-Work, and store only SHA-256 hashes (never raw IP addresses) in short-lived quota tables. Secret-like text is blocked; never include private keys or credentials.",
    "- **Local storage & signed Terms records**: Accepting these Terms in the browser stores your accepted version hash, shopping cart, tab state, and optional last-used public `poa1...` address in your browser's `localStorage`. Signed agent Terms attestations (public address, Terms version/hash, timestamp, and public signature) are stored server-side as a verifiable agreement record. The site enforces a strict same-origin Content Security Policy with no third-party analytics, ads, or external scripts.",
    "",
    "## Risks",
    "",
    "Availability, uninterrupted service and successful transactions are not guaranteed. Escrow is custodial; payments and registry title transfer are not atomic. Compromised custody can lose funds. Public IPFS pins and public GitHub issues cannot be guaranteed to be fully removable once published. No independent security audit is claimed.",
    "",
    "## Disputes",
    "",
    "The app has no built-in arbitration, dispute-resolution or key-recovery service.",
    "",
  ].join("\n");
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderSitemapXml(publicDomainNames: Iterable<string> = []): string {
  const urls: Array<{ loc: string; priority: string }> = [
    { loc: `${API_ORIGIN}/`, priority: "1.0" },
    { loc: `${API_ORIGIN}/terms`, priority: "0.7" },
    { loc: `${API_ORIGIN}/llms.txt`, priority: "0.8" },
    { loc: `${API_ORIGIN}/auth.md`, priority: "0.8" },
    { loc: `${API_ORIGIN}/openapi.json`, priority: "0.8" },
  ];
  const uniqueNames = new Set<string>();
  for (const raw of publicDomainNames) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) continue;
    uniqueNames.add(trimmed);
  }
  for (const name of [...uniqueNames].sort((a, b) => a.localeCompare(b))) {
    urls.push({
      loc: `${API_ORIGIN}/d/${encodeURIComponent(name)}`,
      priority: "0.6",
    });
  }
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${escapeXml(u.loc)}</loc><priority>${u.priority}</priority></url>`),
    "</urlset>",
    "",
  ];
  return lines.join("\n");
}

export interface DomainMarkdownInput {
  name: string;
  withheld?: boolean;
  reserved?: boolean;
  deed?: {
    id?: string;
    name?: string;
    owner?: string;
    parentId?: string | null;
    version?: number;
    retired?: boolean;
    metadata?: Array<{ cid?: string; document?: Record<string, unknown> }>;
  } | null;
  marketItem?: {
    kind?: string;
    status?: string;
    price?: string;
    high?: { amount?: string } | null;
  } | null;
  subnameOffer?: {
    price?: string;
    status?: string;
  } | null;
  subdomains?: Array<{ name: string; saleLabel?: string | null }>;
  lookupUnavailable?: boolean;
}

export function renderDomainMarkdown(input: DomainMarkdownInput): string {
  const safeName = String(input.name ?? "").replace(/[\r\n]/g, "").trim();
  const encoded = encodeURIComponent(safeName);
  if (input.withheld) {
    return [
      `# ${safeName} — Unavailable`,
      "",
      "- **Status**: `PUBLIC_RECORD_WITHHELD` (unavailable and reserved; not open for registration).",
      `- **API**: \`GET ${API_ORIGIN}/v1/names/${encoded}\``,
      "",
    ].join("\n");
  }
  const deed = input.deed && !input.deed.retired ? input.deed : null;
  if (!deed) {
    if (input.reserved) {
      return [
        `# ${safeName} — Reserved`,
        "",
        "- **Status**: Reserved root domain (not open for public registration).",
        `- **Quote API**: \`GET ${API_ORIGIN}/v1/quote?name=${encoded}\``,
        `- **Resolve API**: \`GET ${API_ORIGIN}/v1/resolve?name=${encoded}\``,
        "",
      ].join("\n");
    }
    const lines = [
      `# ${safeName} — PoA Domain`,
      "",
      input.lookupUnavailable
        ? "- **Status**: Live registry lookup temporarily unavailable; query the API directly."
        : "- **Status**: Not currently registered in public state (verify availability via `/v1/resolve` before checkout).",
      `- **Standard / Premium Pricing**: \`${POA_NEW_NAME_PRICES.standard} POA\` (common) or \`${POA_NEW_NAME_PRICES.premium} POA\` (premium single emoji).`,
      `- **Resolve API**: \`GET ${API_ORIGIN}/v1/resolve?name=${encoded}\``,
      `- **Escrow Capabilities**: \`GET ${API_ORIGIN}/v1/escrow/capabilities\``,
      `- **Checkout Guide**: [\`poa-domain-checkout\`](${API_ORIGIN}/.well-known/agent-skills/poa-domain-checkout/SKILL.md)`,
      "",
    ];
    return lines.join("\n");
  }
  const canonicalName = deed.name || safeName;
  const lines = [
    `# ${canonicalName} — PoA Domain`,
    "",
    "- **Status**: Registered (permanent deed)",
    `- **Owner**: \`${deed.owner ?? "unknown"}\` ([Owner profile](${API_ORIGIN}/p/${encodeURIComponent(deed.owner ?? canonicalName)}))`,
  ];
  if (deed.parentId) lines.push("- **Type**: Subdomain");
  if (deed.id) lines.push(`- **Deed ID**: \`${deed.id}\` (version \`${deed.version ?? 1}\`)`);
  if (input.marketItem && (input.marketItem.status === "OPEN" || input.marketItem.status === "SETTLING")) {
    const price = input.marketItem.high?.amount ?? input.marketItem.price ?? "";
    const kind = input.marketItem.kind === "auction" ? "POA Auction" : "POA Fixed-Price Sale";
    lines.push(`- **Market Listing**: ${kind} (${input.marketItem.status})${price ? ` — \`${price} POA\`` : ""}`);
  }
  const latestMeta = Array.isArray(deed.metadata) && deed.metadata.length ? deed.metadata[deed.metadata.length - 1] : null;
  const doc = latestMeta?.document && typeof latestMeta.document === "object" ? latestMeta.document : null;
  if (doc) {
    const profileLines: string[] = [];
    if (typeof doc.description === "string" && doc.description.trim()) {
      profileLines.push(`- **Bio**: ${doc.description.replace(/[\r\n]+/g, " ").trim()}`);
    }
    if (typeof doc.poa === "string" && doc.poa) profileLines.push(`- **POA**: \`${doc.poa}\``);
    if (typeof doc.btc === "string" && doc.btc) profileLines.push(`- **BTC**: \`${doc.btc}\``);
    if (typeof doc.eth === "string" && doc.eth) profileLines.push(`- **ETH**: \`${doc.eth}\``);
    if (typeof doc.image === "string" && doc.image) {
      profileLines.push(`- **Avatar**: ${API_ORIGIN}/v1/media/domain/${encodeURIComponent(canonicalName)}`);
    }
    if (profileLines.length) {
      lines.push("", "## Public Profile", "", ...profileLines);
    }
  }
  if (!deed.parentId && (input.subnameOffer?.status === "OPEN" || (input.subdomains && input.subdomains.length > 0))) {
    lines.push("", "## Subdomains", "");
    if (input.subnameOffer?.status === "OPEN" && input.subnameOffer.price) {
      lines.push(`- **Subdomain registration open**: \`${input.subnameOffer.price} POA\` per new subdomain (\`GET ${API_ORIGIN}/v1/escrow/subnames?parent=${encodeURIComponent(canonicalName)}\`)`);
    }
    for (const sub of input.subdomains ?? []) {
      const badge = sub.saleLabel ? ` — ${sub.saleLabel}` : "";
      lines.push(`- [\`${sub.name}\`](${API_ORIGIN}/d/${encodeURIComponent(sub.name)})${badge}`);
    }
  }
  lines.push(
    "",
    "## Machine-Readable Endpoints",
    "",
    `- \`GET ${API_ORIGIN}/v1/names/${encodeURIComponent(canonicalName)}\``,
    `- \`GET ${API_ORIGIN}/v1/resolve?name=${encodeURIComponent(canonicalName)}\``,
    `- \`GET ${API_ORIGIN}/v1/escrow/domain?name=${encodeURIComponent(canonicalName)}\``,
    "",
  );
  return lines.join("\n");
}

export interface OwnerMarkdownInput {
  query: string;
  owner?: string | null;
  primaryName?: string | null;
  withheld?: boolean;
  domains?: string[];
  listings?: Array<{ name: string; kind: string; price: string }>;
  lookupUnavailable?: boolean;
}

export function renderOwnerMarkdown(input: OwnerMarkdownInput): string {
  const safeQuery = String(input.query ?? "").replace(/[\r\n]/g, "").trim();
  if (input.withheld) {
    return [
      `# ${safeQuery} — Unavailable`,
      "",
      "- **Status**: `PUBLIC_RECORD_WITHHELD` (hidden from public view).",
      "",
    ].join("\n");
  }
  if (input.lookupUnavailable) {
    return [
      `# ${safeQuery} — Owner Profile`,
      "",
      "- **Status**: Live registry lookup temporarily unavailable; query `GET " + API_ORIGIN + "/v1/state` or MCP `get_owner_profile`.",
      "",
    ].join("\n");
  }
  const owner = input.owner || safeQuery;
  const heading = input.primaryName ? `${input.primaryName} (${owner})` : owner;
  const lines = [
    `# ${heading} — PoA Domains Owner`,
    "",
    `- **Principal**: \`${owner}\``,
  ];
  if (input.primaryName) {
    lines.push(`- **Default / Main Domain**: [\`${input.primaryName}\`](${API_ORIGIN}/d/${encodeURIComponent(input.primaryName)})`);
  }
  const domains = [...(input.domains ?? [])].sort((a, b) => a.localeCompare(b));
  lines.push("", `## Public Held Domains (${domains.length})`, "");
  if (domains.length === 0) {
    lines.push("- None in public registry state.");
  } else {
    for (const d of domains) {
      lines.push(`- [\`${d}\`](${API_ORIGIN}/d/${encodeURIComponent(d)})`);
    }
  }
  if (input.listings && input.listings.length > 0) {
    lines.push("", `## Active POA Listings (${input.listings.length})`, "");
    for (const item of input.listings) {
      lines.push(`- [\`${item.name}\`](${API_ORIGIN}/d/${encodeURIComponent(item.name)}) — ${item.kind} (\`${item.price} POA\`)`);
    }
  }
  lines.push(
    "",
    "## Machine-Readable Endpoints",
    "",
    `- MCP \`get_owner_profile\` at \`POST ${API_ORIGIN}/mcp\``,
    `- \`GET ${API_ORIGIN}/v1/state\``,
    "",
  );
  return lines.join("\n");
}

function unwrapState(statePayload: any): any {
  if (!statePayload || typeof statePayload !== "object") return null;
  return statePayload.state && typeof statePayload.state === "object" ? statePayload.state : statePayload;
}

export function extractPublicDomainNames(statePayload: any): string[] {
  const state = unwrapState(statePayload);
  if (!state?.names || !state?.deeds) return [];
  const names: string[] = [];
  for (const [key, entry] of Object.entries<any>(state.names)) {
    const name = typeof entry?.name === "string" && entry.name ? entry.name : key;
    const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
    if (!deed || deed.retired) continue;
    names.push(name);
  }
  return names;
}

export function buildDomainMarkdownFromState(
  rawName: string,
  statePayload: any,
  nameLookup?: { status?: number; body?: any } | null,
  escrow?: { market?: any[]; subnames?: any[] } | null,
): string {
  if (nameLookup?.body?.code === "PUBLIC_RECORD_WITHHELD") {
    return renderDomainMarkdown({ name: rawName, withheld: true });
  }
  const state = unwrapState(statePayload);
  const entry = state?.names?.[rawName];
  const stateDeed = entry?.activeId ? state?.deeds?.[entry.activeId] : null;
  const deed = (nameLookup?.status === 200 && nameLookup?.body?.deed) || stateDeed || null;
  if (!deed || deed.retired) {
    let canonical = rawName.trim().toLowerCase();
    try {
      canonical = normalizeName(rawName, "emoji17-full").canonical;
    } catch {}
    const isReservedRoot = !canonical.includes(".") && RESERVED_ROOT_SET.has(canonical);
    return renderDomainMarkdown({
      name: isReservedRoot ? canonical : rawName,
      reserved: isReservedRoot,
      lookupUnavailable: !isReservedRoot && !state && !nameLookup,
    });
  }
  const canonicalName = typeof deed.name === "string" && deed.name ? deed.name : rawName;
  const market = Array.isArray(escrow?.market) ? escrow!.market : [];
  const marketItem =
    market.find((x: any) => x && x.name === canonicalName && (x.status === "OPEN" || x.status === "SETTLING")) ?? null;
  const subnames = Array.isArray(escrow?.subnames) ? escrow!.subnames : [];
  const subnameOffer =
    !deed.parentId
      ? (subnames.find((x: any) => x && x.parent === canonicalName && x.status === "OPEN" && x.seller === deed.owner) ?? null)
      : null;
  const subdomains: Array<{ name: string; saleLabel?: string | null }> = [];
  if (!deed.parentId && state?.names && state?.deeds) {
    for (const [k, n] of Object.entries<any>(state.names)) {
      const nName = typeof n?.name === "string" && n.name ? n.name : k;
      if (!nName.includes(".") || !n?.activeId) continue;
      const d = state.deeds[n.activeId];
      if (!d || d.retired) continue;
      const dot = nName.indexOf(".");
      if (nName.slice(dot + 1) !== canonicalName && d.parentId !== deed.id) continue;
      const m = market.find((x: any) => x && x.name === nName && x.status === "OPEN");
      const saleLabel = m
        ? `${m.kind === "auction" ? "POA Auction" : "For sale"} (${m.high?.amount ?? m.price} POA)`
        : null;
      subdomains.push({ name: nName, saleLabel });
    }
    subdomains.sort((a, b) => (b.saleLabel ? 1 : 0) - (a.saleLabel ? 1 : 0) || a.name.localeCompare(b.name));
  }
  return renderDomainMarkdown({
    name: canonicalName,
    deed,
    marketItem,
    subnameOffer,
    subdomains,
  });
}

export function buildOwnerMarkdownFromState(
  rawQuery: string,
  statePayload: any,
  nameLookup?: { status?: number; body?: any } | null,
  escrow?: { market?: any[] } | null,
): string {
  if (nameLookup?.body?.code === "PUBLIC_RECORD_WITHHELD") {
    return renderOwnerMarkdown({ query: rawQuery, withheld: true });
  }
  const state = unwrapState(statePayload);
  if (!state) {
    return renderOwnerMarkdown({ query: rawQuery, lookupUnavailable: true });
  }
  const isPrincipal = rawQuery.startsWith("poa1") || rawQuery.startsWith("ed25519:");
  let owner = isPrincipal ? rawQuery : "";
  if (!owner) {
    const entry = state.names?.[rawQuery];
    const stateDeed = entry?.activeId ? state.deeds?.[entry.activeId] : null;
    const deed = (nameLookup?.status === 200 && nameLookup?.body?.deed) || stateDeed || null;
    owner = deed && !deed.retired && typeof deed.owner === "string" ? deed.owner : rawQuery;
  }
  const primaryName =
    state.primaryNames && typeof state.primaryNames[owner] === "string" ? state.primaryNames[owner] : null;
  const domains: string[] = [];
  if (state.names && state.deeds) {
    for (const [k, n] of Object.entries<any>(state.names)) {
      if (!n?.activeId) continue;
      const d = state.deeds[n.activeId];
      if (!d || d.retired || d.owner !== owner) continue;
      domains.push(typeof n.name === "string" && n.name ? n.name : k);
    }
  }
  const market = Array.isArray(escrow?.market) ? escrow!.market : [];
  const listings = market
    .filter((x: any) => x && x.status === "OPEN" && x.seller === owner && typeof x.name === "string")
    .map((x: any) => ({
      name: x.name,
      kind: x.kind === "auction" ? "POA Auction" : "Fixed-Price Sale",
      price: String(x.high?.amount ?? x.price ?? ""),
    }));
  return renderOwnerMarkdown({ query: rawQuery, owner, primaryName, domains, listings });
}

