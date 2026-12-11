# PoA Domains Account Lookup & Identity Display Standard

> **Authoritative origin:** `https://poadomains.link` (`poa-mainnet-1`, `livePoA: false`, registry-committed state)
> **Auth required:** None for any read, lookup, or avatar endpoint. All lookup JSON and media responses include `Access-Control-Allow-Origin: *`, and image endpoints also send `Cross-Origin-Resource-Policy: cross-origin`.

Use this standard when integrating PoA Domains into third-party websites, explorers, wallets, chat clients, leaderboards, or AI agent workflows so users see consistent domain labels, avatars, and fallbacks everywhere.

---

## 1. Lookup Services

Choose the interface that fits your caller:

| Surface | Single Lookup | Batch Lookup (1–50) | Notes |
| --- | --- | --- | --- |
| **HTTP REST** | `GET /v1/accounts/{query}` | `GET /v1/accounts?q={id1,id2,...}` | Accepts `poa1…` principals, `ed25519:…` principals, or domain names (percent-encode emoji, e.g. `%E2%9D%A4%EF%B8%8F`). Add `includeNames=false` when rendering badges only. Edge-cached `15s` fresh / `45s` SWR (`ETag` + `304`; send `x-poa-fresh: 1` to bypass). Batch returns up to `25` names per entry with exact `domainCount` and isolates per-item errors inside `items[]`. Keep URL path + query under `4,096` bytes (25–50 `poa1…` addresses per call). |
| **Direct Avatar Image** | `GET /v1/media/account/{query}?w=512` | — | Serves the account's bound primary domain avatar directly (`image/png` 512px thumbnail when `?w=512` is set; omit `?w=512` for original bytes). Returns `404` when no primary domain or avatar is set, `409` when withheld. Edge-cached `60s` fresh / `300s` SWR. |
| **Domain Avatar Image** | `GET /v1/media/domain/{name}?w=512` | — | Serves a specific domain's avatar even if it is not the owner's primary domain (`?w=512` recommended; omit for original bytes). |
| **Immutable CID Image** | `GET /v1/media/{cid}?w=512` | — | Available when `profile.image` is `ipfs://bafkrei…` (`avatarCidUrl`). Served with `Cache-Control: public, max-age=31536000, immutable`. |
| **Remote / stdio MCP** | `tools/call` → `lookup_account` with `{ "query": "…" }` | `tools/call` → `lookup_account` with `{ "queries": ["…", "…"] }` | Optional `"includeNames": false`. Legacy `get_owner_profile` (`{ "owner": "…" }`) remains supported unchanged. Resource template: `poa://accounts/{query}`. Remote endpoint: `POST https://poadomains.link/mcp` (`MCP-Protocol-Version: 2025-11-25`, `Accept: application/json, text/event-stream`, no browser `Origin`, 60 req/min per IP). |
| **CLI** | `node dist/src/reference-cli.js lookup --url https://poadomains.link --query {query}` | `node dist/src/reference-cli.js lookup --url https://poadomains.link --queries {a,b,c}` | Pass `--no-names` to omit `names[]`. |
| **Low-token Markdown** | `GET /p/{query}` or `GET /d/{name}` with `Accept: text/markdown` | — | Includes `x-markdown-tokens` response header. |
| **Static 6h Mirror** | — | [`holders.json`](https://maximusmaximus.github.io/poa-domains/registry/holders.json) · [`ownership.json`](https://maximusmaximus.github.io/poa-domains/registry/ownership.json) | Offline / GitHub Pages backup snapshot (updated every 6 hours, independent of Cloudflare). |

### Response Schema (`GET /v1/accounts/{query}`)

```json
{
  "query": "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
  "found": true,
  "owner": "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
  "resolvedFromDomain": null,
  "primaryName": "coupon",
  "primaryDeedId": "…64-lowercase-hex…",
  "label": "COUPON",
  "labelKind": "primary",
  "shortAddress": "poa1G...UP7N",
  "hasAvatar": true,
  "avatarUrl": "https://poadomains.link/v1/media/domain/coupon?w=512",
  "avatarOriginalUrl": "https://poadomains.link/v1/media/domain/coupon",
  "avatarCidUrl": "https://poadomains.link/v1/media/bafkrei…?w=512",
  "accountAvatarUrl": "https://poadomains.link/v1/media/account/poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N?w=512",
  "avatarFallback": { "glyph": "C", "tone": 2 },
  "profileUrl": "https://poadomains.link/p/coupon",
  "domainUrl": "https://poadomains.link/d/coupon",
  "queriedDomain": null,
  "primaryProfile": {
    "schema": "poa-domains.profile.v1",
    "version": 1,
    "name": "coupon",
    "rightsHash": "…",
    "poa": "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
    "btc": null,
    "eth": null,
    "description": "…",
    "image": "ipfs://bafkrei…"
  },
  "domainCount": 12,
  "names": ["coupon", "…"],
  "namesTruncated": false,
  "sequence": 8672
}
```

Key fields:

- **`owner`**: Authoritative public key (`poa1…` or `ed25519:…`), or `null` when an unregistered domain name is queried (`found: false`).
- **`primaryName`**: Canonical lowercase domain explicitly bound by the owner via signed `setPrimaryName` (or `null` if none is bound).
- **`label` / `labelKind`**:
  - `"primary"`: `primaryName` with ASCII `a–z` uppercased (e.g. `"COUPON"`, `"SHOP.AI"`, `"❤️"`).
  - `"address"`: Shortened principal when no `primaryName` is bound (`poa1x...abcd`).
  - `"none"`: `null` when an unregistered or invalid domain is queried.
- **`queriedDomain`**: Populated with `{ name, label, deedId, hasAvatar, avatarUrl, avatarOriginalUrl, avatarCidUrl, avatarFallback, domainUrl, profile }` whenever the query was an active registered domain name — useful if you need that specific domain's badge even when it differs from the owner's `primaryName`.
- **`names` / `domainCount` / `namesTruncated`**: All active public domains held by `owner`, sorted with `primaryName` first. Single lookup returns the full list unless `?includeNames=false`; batch lookup returns up to `25` entries per account (or `[]` when `?includeNames=false`).
- **Batch envelope (`GET /v1/accounts?q=…`)**: Returns `{ items, byQuery, count, sequence }`. `items` matches the caller's order; `byQuery` indexes the first matching entry by trimmed query string (omitting prototype-polluting keys). Invalid (`error: "NAME"`) or withheld (`withheld: true, error: "PUBLIC_RECORD_WITHHELD"`) entries never fail sibling lookups in the same batch.
- **MCP `lookup_account` envelope**: Returns `{ account, items, count, sequence }`, where `account` is `items[0]` for single `query` calls and `null` for batch `queries` calls.

---

## 2. Domain Label Standard

1. **Canonical vs. display casing:** Always store, compare, link, and percent-encode the **canonical lowercase** string (`primaryName`, e.g. `sanfrancisco`, `shop.ai`, `❤️`). Always render the **visual label** with ASCII letters in **UPPERCASE** (`SANFRANCISCO`, `SHOP.AI`, `❤️`) via `label` or CSS `text-transform: uppercase`. Never apply locale-dependent folding or strip Unicode variation selectors / ZWJ characters from emoji sequences.
2. **Bare label (no synthetic TLD):** Do **not** append `.poa`, `.link`, or `@`. Render root domains as `COUPON` or `❤️`, and subdomains as `LABEL.PARENT` (e.g. `SHOP.AI`).
3. **Single-line pill layout:** Keep labels on one line (`white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-decoration: none`) with bold weight (`700`) inside a rounded pill/tile linking to `domainUrl` (`https://poadomains.link/d/{encodeURIComponent(primaryName)}`) or `profileUrl` (`https://poadomains.link/p/{encodeURIComponent(primaryName)}`).
4. **Canonical explorer colors (dark UI baseline):**
   - Background: `linear-gradient(#1b3d4a, #112933)` (hover: `linear-gradient(#245261, #173742)`)
   - Border: `1px solid #4d8a7a` (hover: `#75e0b5`)
   - Text: `#b9ffe4` (hover: `#e2fff4`, inline variant `#c7ffea`), `text-shadow: 0 1px 3px rgb(0 0 0 / 0.42)`
   - Radius & padding: `border-radius: 0.42em; padding: 0.16em 0.58em 0.2em; line-height: 1.25` (compact inline: `border-radius: 0.35em; padding: 0.06em 0.42em 0.1em`)
   - Sites using a light or custom theme should keep the exact text conventions (ASCII uppercase, bare label, `1:1` avatar left of label, bold single-line chip) while adapting surface contrast to meet WCAG AA (`>= 4.5:1`).
5. **Typography & Unicode 17 emoji:** Put your sans-serif text font **before** the emoji font so ASCII digits (`0–9`) stay crisp text numerals, followed by `"Xero Emoji"` (COLRv1 Unicode 17) and native platform emoji (`"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"`). Because static assets on `poadomains.link` do not emit wildcard CORS headers on `.woff2` files, sites that want full cross-platform Unicode 17 emoji parity should **self-host** the reviewed `reference-web/domain-emoji.a5ec1ef950064a71.woff2` font under `@supports font-tech(color-COLRv1)`.
6. **No primary domain fallback:** When `primaryName` is `null`, display `shortAddress` — the first 5 characters, three ASCII dots `...`, and the last 4 characters for `poa1…` addresses (`poa1j...piRf`), or first 14 + `...` + last 4 for `ed25519:…` principals. Do **not** auto-promote an arbitrary entry from `names[]` as a user's primary identity badge unless your UI explicitly labels it as an unpinned held domain.

---

## 3. Profile Image (Avatar) Standard

1. **Placement & framing:** Place the square (`aspect-ratio: 1`) rounded avatar tile immediately to the **left** of the label text (`display: inline-flex; align-items: center; gap: 0.32rem`). Always crop with `object-fit: cover` (`object-fit: contain` inside expanded lightbox previews). Set `alt=""` and `aria-hidden="true"` when the adjacent domain label text names the account, so screen readers do not announce duplicates.
2. **Canonical tile sizes:**

   | Token | Dimensions | Corner Radius | Fallback Glyph Size | Typical Use |
   | --- | --- | --- | --- | --- |
   | `xs` | `1.3rem × 1.3rem` (~`21px`) | `0.28rem` | `0.7rem` | Inline mentions, chat authors, compact rows |
   | `sm` | `2.05rem × 2.05rem` (~`33px`) | `0.42rem` | `1rem` | Cards, leaderboards, table rows, search results |
   | `lg` | `3.25rem × 3.25rem` (`52px`; `44px` compact) | `0.55rem` | `1.5rem` | Profile headers and detail banners |

3. **Which URL to fetch:**
   - **UI lists / badges (recommended):** Use `avatarUrl` (`/v1/media/domain/{name}?w=512`) — serves an R2-cached, resized `512px` PNG thumbnail (the only supported `w` parameter; other query strings return `400 QUERY_NOT_ALLOWED`).
   - **Immutable caching (IPFS-backed avatars):** Prefer `avatarCidUrl` (`/v1/media/{cid}?w=512`) when non-null (`max-age=31536000, immutable`).
   - **Full-resolution / lightbox view:** Use `avatarOriginalUrl` (`/v1/media/domain/{name}`).
   - **Zero-JS `<img src>` by wallet:** Use `accountAvatarUrl` (`https://poadomains.link/v1/media/account/{owner}?w=512`) with a client-side `error` handler that reveals the monogram tile or hides the image on `404`.
   - **Avoid unnecessary `404` requests:** When rendering from `/v1/accounts` JSON, check `account.hasAvatar` first and only attach `<img>` when `true`.
4. **Media validation & safety:** Uploaded and cached external images are restricted to PNG, JPEG, WebP, and GIF up to `5 MiB`, verified by magic bytes on the server, and served with `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, `Access-Control-Allow-Origin: *`, and `Cross-Origin-Resource-Policy: cross-origin`.
5. **Deterministic 6-tone monogram fallback:** When `primaryName` is set and `hasAvatar` is `false` (or `<img>` fails to load), render `avatarFallback.glyph` (first extended grapheme cluster of `primaryName`, uppercased if ASCII `a–z`) centered inside the square tile styled by `avatarFallback.tone` (`0`–`5`):

   ```js
   function avatarTone(canonicalName) {
     let hash = 0;
     for (let i = 0; i < canonicalName.length; i++) {
       hash = (hash * 31 + canonicalName.charCodeAt(i)) >>> 0;
     }
     return hash % 6;
   }
   ```

   | `tone` | Gradient (`linear-gradient(155deg, a1, a2)`) | Border (`ab`) |
   | --- | --- | --- |
   | `0` | `#183a47` → `#0e232e` | `#4d8a7a` |
   | `1` | `#183d36` → `#0e2621` | `#45a882` |
   | `2` | `#1b344d` → `#102030` | `#5388b8` |
   | `3` | `#2a2c4a` → `#18192e` | `#787cc2` |
   | `4` | `#382d1b` → `#221b10` | `#b88e44` |
   | `5` | `#193b44` → `#0f242b` | `#50a0b0` |

---

## 4. Drop-In Reference Examples

### CSS Badge & Avatar Tile

```css
.poa-id {
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  max-width: 100%;
  text-decoration: none;
  font-weight: 700;
  vertical-align: middle;
}
.poa-avatar {
  flex: none;
  width: 1.3rem;
  height: 1.3rem;
  aspect-ratio: 1;
  border-radius: 0.28rem;
  border: 1px solid var(--ab, #4d8a7a);
  background: linear-gradient(155deg, var(--a1, #183a47), var(--a2, #0e232e));
  color: #d8fff0;
  font-size: 0.7rem;
  font-weight: 800;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.poa-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.poa-avatar[data-tone="1"] { --a1: #183d36; --a2: #0e2621; --ab: #45a882; }
.poa-avatar[data-tone="2"] { --a1: #1b344d; --a2: #102030; --ab: #5388b8; }
.poa-avatar[data-tone="3"] { --a1: #2a2c4a; --a2: #18192e; --ab: #787cc2; }
.poa-avatar[data-tone="4"] { --a1: #382d1b; --a2: #221b10; --ab: #b88e44; }
.poa-avatar[data-tone="5"] { --a1: #193b44; --a2: #0f242b; --ab: #50a0b0; }
.poa-label {
  display: inline-block;
  padding: 0.16em 0.58em 0.2em;
  border-radius: 0.42em;
  border: 1px solid #4d8a7a;
  background: linear-gradient(#1b3d4a, #112933);
  color: #b9ffe4;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif, "Xero Emoji", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji";
  text-transform: uppercase;
  text-shadow: 0 1px 3px rgb(0 0 0 / 0.42);
  line-height: 1.25;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.poa-id:hover .poa-label {
  background: linear-gradient(#245261, #173742);
  border-color: #75e0b5;
  color: #e2fff4;
}
```

### Safe Browser / Node Batch Resolver (Zero Dependencies)

```js
const ORIGIN = "https://poadomains.link";

export async function lookupPoaAccounts(queries, { includeNames = false } = {}) {
  const unique = [...new Set(queries.map((q) => String(q).trim()).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    const qs = new URLSearchParams({ q: chunk.join(",") });
    if (!includeNames) qs.set("includeNames", "false");
    const res = await fetch(`${ORIGIN}/v1/accounts?${qs}`, { credentials: "omit" });
    if (!res.ok) continue;
    const data = await res.json();
    for (const item of data.items ?? []) out.set(item.query, item);
  }
  return out;
}

export function renderPoaBadge(account) {
  const link = document.createElement("a");
  link.className = "poa-id";
  link.href = account.domainUrl || account.profileUrl || "#";
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (account.primaryName && account.avatarFallback) {
    const box = document.createElement("span");
    box.className = "poa-avatar";
    box.dataset.tone = String(account.avatarFallback.tone);
    box.setAttribute("aria-hidden", "true");
    box.textContent = account.avatarFallback.glyph;
    if (account.hasAvatar && (account.avatarCidUrl || account.avatarUrl)) {
      const img = document.createElement("img");
      img.src = account.avatarCidUrl || account.avatarUrl;
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.addEventListener("error", () => {
        img.remove();
        box.textContent = account.avatarFallback.glyph;
      });
      box.replaceChildren(img);
    }
    link.append(box);
  }
  const label = document.createElement("span");
  label.className = account.labelKind === "primary" ? "poa-label" : "poa-addr";
  label.textContent = account.label ?? "";
  link.append(label);
  return link;
}
```

### `curl` Examples

```sh
# Single reverse lookup by poa1 address
curl -sS "https://poadomains.link/v1/accounts/poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N"

# Single forward lookup by domain name (percent-encode emoji)
curl -sS "https://poadomains.link/v1/accounts/coupon"
curl -sS "https://poadomains.link/v1/accounts/%E2%9D%A4%EF%B8%8F"

# Batch lookup for badge rendering (omit full names[] arrays)
curl -sS "https://poadomains.link/v1/accounts?q=coupon,sanfrancisco,poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N&includeNames=false"

# Direct 512px PNG primary avatar thumbnail
curl -sSI "https://poadomains.link/v1/media/account/poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N?w=512"
```

### MCP `tools/call` Example (`POST https://poadomains.link/mcp`)

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "lookup_account",
    "arguments": {
      "queries": [
        "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N",
        "coupon"
      ],
      "includeNames": true
    }
  }
}
```

For a single lookup, pass `{ "query": "coupon" }` (response sets `account` to the matching record alongside `items: [account]`). Resource-oriented MCP clients may also call `resources/read` with `poa://accounts/{query}`.

---

## 5. Security & Trust Rules

- **Explicit opt-in for reverse identity:** `primaryName`, `label` (`labelKind: "primary"`), and `/v1/media/account/{owner}` only reflect a domain bound by the holder via signed `setPrimaryName`. Sending an unsolicited domain to a user's wallet can never hijack their primary label or avatar.
- **Transfers & active listings:** Transferring a domain automatically clears its active `primaryName`, profile fields, and records on the registry. `/v1/accounts/*` and `/v1/media/*` reflect committed registry state; apps that also wish to suppress profile avatars while a domain is listed for sale or in active auction (matching `poadomains.link`) may cross-check `GET /v1/escrow/market`.
- **Untrusted display strings:** Always insert `label`, `primaryName`, `names[]`, and `primaryProfile.description` via `textContent` / escaped text (never raw `innerHTML`), and allow only `https://` links (`profileUrl`, `domainUrl`).
- **Withheld names:** `409 PUBLIC_RECORD_WITHHELD` (or `{ withheld: true, error: "PUBLIC_RECORD_WITHHELD" }` inside a batch) indicates a hidden reserved record; never treat it as available or unclaimed.
- **Verification note:** `owner` and `primaryName` are authoritative committed application-registry state (`livePoA: false`), not native-chain consensus state. Do not trust wallet addresses typed inside `primaryProfile.poa` as proof of ownership without checking `owner`.
