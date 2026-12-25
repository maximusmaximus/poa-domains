/**
 * Standalone Leaderboard & Daily/Weekly Prize Pool view (strict DOM-only, zero private keys).
 * Uses live committed registry + paginated escrow market/subname feeds with optional
 * /v1/prize-pools ledger overlay (falls back gracefully to client-computed live rankings).
 */
import { ui as st } from "./ui-state.js?v=2b81355f2c55";
import { el, add } from "./ui-core.js?v=2b81355f2c55";
import { nameLink, ownerLink, writeViewURL } from "./ui-router.js?v=2b81355f2c55";
import { copyText } from "./ui-copy.js?v=2b81355f2c55";
import {
  isPoaAddress,
  poaAmount,
  poaShort,
  poaToMicros,
  primaryNameForOwner,
  shortenPoaAddress,
} from "./shared.js?v=2b81355f2c55";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const POA_SCALE = 1_000_000n;
const MIN_CONTRIB_MICROS = 10n * POA_SCALE;
const SPLIT_BPS = [5000n, 3000n, 2000n];
const MEDALS = ["🥇", "🥈", "🥉"];
const ASCII_RE = /^[a-z0-9]+$/;
const seg = typeof Intl?.Segmenter === "function" ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;

export const LB_CATEGORIES = [
  ["all", "✨ All"],
  ["mint", "🆕 New Mints"],
  ["fixed", "🏷️ Fixed Sales"],
  ["auction", "🔨 Auctions"],
  ["subdomain", "🧩 Subdomains"],
  ["coupon", "🎟️ Coupons"],
  ["emoji", "🎨 Emoji"],
  ["premium", "💎 1-Emoji"],
  ["short", "⚡ Short (≤4)"],
];

const fmtMicros = (m) => {
  const v = typeof m === "bigint" ? (m < 0n ? 0n : m) : 0n;
  const whole = (v / POA_SCALE).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fracRaw = String(v % POA_SCALE).padStart(6, "0").replace(/0+$/, "");
  return `${whole}${fracRaw ? `.${fracRaw.slice(0, 2)}` : ""} POA`;
};

const fmtDecimal6 = (m) => {
  const v = typeof m === "bigint" ? (m < 0n ? 0n : m) : 0n;
  return `${v / POA_SCALE}.${String(v % POA_SCALE).padStart(6, "0")}`;
};

const parseM = (val) => {
  if (typeof val === "bigint") return val;
  try {
    return poaToMicros(String(val ?? "0").trim());
  } catch {
    return 0n;
  }
};

function utcBounds(kind, nowMs = Date.now()) {
  const d = new Date(nowMs);
  const mid = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (kind === "daily") {
    const start = mid;
    return { kind, periodId: `daily:${new Date(start).toISOString().slice(0, 10)}`, startsAt: start, endsAt: start + DAY_MS };
  }
  const daysSinceMon = (d.getUTCDay() + 6) % 7;
  const start = mid - daysSinceMon * DAY_MS;
  return { kind, periodId: `weekly:${new Date(start).toISOString().slice(0, 10)}`, startsAt: start, endsAt: start + WEEK_MS };
}

function fmtCountdown(ms) {
  const rem = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(rem / 86400);
  const h = Math.floor((rem % 86400) / 3600);
  const m = Math.floor((rem % 3600) / 60);
  const s = rem % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

function traits(name) {
  const s = String(name || "");
  const dot = s.indexOf(".");
  const isSub = dot > 0;
  const parent = isSub ? s.slice(dot + 1) : "";
  const label = isSub ? s.slice(0, dot) : s;
  const isCoupon = isSub && parent === "coupon";
  const tokens = seg ? [...seg.segment(label)].map((x) => x.segment) : [...label];
  const isEmoji = !ASCII_RE.test(label);
  return { isSub, isCoupon, isEmoji, isSingleEmoji: !isSub && isEmoji && tokens.length === 1, tokenCount: tokens.length };
}

function matchesCat(ev, cat) {
  if (cat === "all") return true;
  if (cat === "mint") return ev.kind === "mint";
  if (cat === "fixed") return ev.kind === "fixed";
  if (cat === "auction") return ev.kind === "auction";
  if (cat === "subdomain") return ev.isSub && !ev.isCoupon;
  if (cat === "coupon") return ev.isCoupon;
  if (cat === "emoji") return ev.isEmoji;
  if (cat === "premium") return ev.isSingleEmoji;
  if (cat === "short") return ev.tokenCount > 0 && ev.tokenCount <= 4;
  return true;
}

function settledAtMs(item) {
  const h = Array.isArray(item?.history) ? item.history : [];
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i] && typeof h[i].event === "string" && /complete/i.test(h[i].event) && Number.isFinite(h[i].at) && h[i].at > 0) {
      return Number(h[i].at);
    }
  }
  if (Number.isFinite(item?.closes) && item.closes > 0) return Number(item.closes);
  if (Number.isFinite(item?.createdAt) && item.createdAt > 0) return Number(item.createdAt);
  return 0;
}

/** Client-side anti-gamed settled-sales aggregator matching src/prize-pools.ts. */
export function computeClientLeaderboard({ state, escrowMarket = [], escrowSubnames = [], windowKind = "all", category = "all", nowMs = Date.now(), limit = 15 } = {}) {
  const events = [];
  const excluded = new Set();
  const treasId = state?.names?.treasury?.activeId;
  if (treasId && state?.deeds?.[treasId]?.owner) excluded.add(state.deeds[treasId].owner);
  if (st.treasury?.treasury?.address) excluded.add(st.treasury.treasury.address);
  if (st.treasury?.escrow?.address) excluded.add(st.treasury.escrow.address);
  if (st.prizePools?.depositAddress) excluded.add(st.prizePools.depositAddress);

  for (const item of Array.isArray(escrowMarket) ? escrowMarket : []) {
    if (!item || item.status !== "COMPLETE" || !item.high?.payer || !item.high?.amount) continue;
    const amt = parseM(item.high.amount);
    if (amt <= 0n) continue;
    const name = String(item.name || "");
    events.push({ kind: item.kind === "fixed" ? "fixed" : "auction", name, buyer: item.high.payer, seller: item.seller || "", amountMicros: amt, settledAt: settledAtMs(item), ...traits(name) });
  }
  for (const sub of Array.isArray(escrowSubnames) ? escrowSubnames : []) {
    const price = parseM(sub?.price);
    if (price <= 0n || !Array.isArray(sub?.sold)) continue;
    for (const s of sub.sold) {
      if (!s?.buyer) continue;
      const name = String(s.name || sub.parent || "");
      events.push({ kind: "subdomain", name, buyer: s.buyer, seller: sub.seller || "", amountMicros: price, settledAt: Number(s.at || 0), ...traits(name) });
    }
  }
  const seen = new Set();
  const receipts = Object.values(state?.receipts || {})
    .filter((r) => r && r.status === "succeeded" && typeof r.result?.deedId === "string")
    .sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
  for (const r of receipts) {
    const deedId = r.result.deedId;
    if (seen.has(deedId)) continue;
    seen.add(deedId);
    if (typeof r.result.owner !== "string" || r.result.name !== undefined || r.result.auctionId !== undefined || r.signer !== r.result.owner) continue;
    const deed = state?.deeds?.[deedId];
    if (deed?.parentId) continue;
    const name = String(deed?.name || "");
    const tr = traits(name);
    const mintMicros = tr.isSingleEmoji ? 1_000_000_000n : 100_000_000n;
    const at = Number.isFinite(r.time) && r.time > 0 ? Number(r.time) * 1000 : 0;
    events.push({ kind: "mint", name, buyer: r.signer, seller: "", amountMicros: mintMicros, settledAt: at, ...tr });
  }

  const bounds = windowKind === "daily" || windowKind === "weekly" ? utcBounds(windowKind, nowMs) : null;
  const inWin = bounds ? events.filter((e) => e.settledAt >= bounds.startsAt && e.settledAt < bounds.endsAt) : events;

  let excludedProtocolCount = 0;
  let excludedSelfCount = 0;
  const clean = [];
  for (const ev of inWin) {
    if (!ev.buyer || excluded.has(ev.buyer) || (ev.kind !== "mint" && ev.seller && excluded.has(ev.seller))) {
      excludedProtocolCount++;
      continue;
    }
    if (ev.kind !== "mint" && ev.seller && ev.seller === ev.buyer) {
      excludedSelfCount++;
      continue;
    }
    clean.push(ev);
  }

  const pairs = new Map();
  for (const ev of clean) {
    if (ev.kind === "mint" || !ev.seller) continue;
    const [a, b] = ev.seller < ev.buyer ? [ev.seller, ev.buyer] : [ev.buyer, ev.seller];
    const k = `${a}|${b}`;
    let set = pairs.get(k);
    if (!set) { set = new Set(); pairs.set(k, set); }
    set.add(`${ev.seller}->${ev.buyer}`);
  }
  let excludedRoundTripCount = 0;
  const eligible = [];
  for (const ev of clean) {
    if (ev.kind !== "mint" && ev.seller) {
      const [a, b] = ev.seller < ev.buyer ? [ev.seller, ev.buyer] : [ev.buyer, ev.seller];
      if ((pairs.get(`${a}|${b}`)?.size ?? 0) >= 2) {
        excludedRoundTripCount++;
        continue;
      }
    }
    eligible.push(ev);
  }

  const categories = LB_CATEGORIES.map(([id, label]) => {
    let salesCount = 0;
    let vol = 0n;
    for (const ev of eligible) {
      if (matchesCat(ev, id)) { salesCount++; vol += ev.amountMicros; }
    }
    return { category: id, label, salesCount, volumeMicros: vol };
  });

  const filtered = eligible.filter((ev) => matchesCat(ev, category));
  const accAdd = (map, owner, ev) => {
    if (!owner) return;
    let x = map.get(owner);
    if (!x) { x = { owner, count: 0, mintCount: 0, marketCount: 0, amountMicros: 0n, topName: "", topAmountMicros: 0n, lastTxAt: 0 }; map.set(owner, x); }
    x.count++;
    if (ev.kind === "mint") x.mintCount++; else x.marketCount++;
    x.amountMicros += ev.amountMicros;
    if (ev.amountMicros >= x.topAmountMicros && ev.name) { x.topAmountMicros = ev.amountMicros; x.topName = ev.name; }
    if (ev.settledAt > x.lastTxAt) x.lastTxAt = ev.settledAt;
  };
  const bm = new Map(), sm = new Map(), cm = new Map();
  let totalVolumeMicros = 0n;
  for (const ev of filtered) {
    totalVolumeMicros += ev.amountMicros;
    accAdd(bm, ev.buyer, ev);
    accAdd(cm, ev.buyer, ev);
    if (ev.kind !== "mint" && ev.seller) { accAdd(sm, ev.seller, ev); accAdd(cm, ev.seller, ev); }
  }
  const sortFn = st.leaderboardSort === "count"
    ? (a, b) => b.count - a.count || (b.amountMicros > a.amountMicros ? 1 : b.amountMicros < a.amountMicros ? -1 : a.owner.localeCompare(b.owner))
    : (a, b) => (b.amountMicros > a.amountMicros ? 1 : b.amountMicros < a.amountMicros ? -1 : b.count - a.count || a.owner.localeCompare(b.owner));
  const fin = (m) => [...m.values()].sort(sortFn).slice(0, limit).map((x) => ({
    ...x,
    amountLabel: fmtMicros(x.amountMicros),
    avgLabel: x.count ? fmtMicros(x.amountMicros / BigInt(x.count)) : "—",
    topAmountLabel: x.topAmountMicros > 0n ? fmtMicros(x.topAmountMicros) : "",
  }));

  return {
    bounds,
    salesCount: filtered.length,
    totalVolumeMicros,
    excludedProtocolCount,
    excludedSelfCount,
    excludedRoundTripCount,
    categories,
    buyers: fin(bm),
    sellers: fin(sm),
    combined: fin(cm),
  };
}

const MAINNET_REGISTRY_ID = "4c27c2d05c20f03e3ca1dfe90bb2cea4eb24c57b72a6a5d4074dbf15b6bbbed3";
const memoEncoder = new TextEncoder();

function resolveRegistryId() {
  return st.prizePools?.registryId || st.cap?.registryId || st.escrowCaps?.registryId || MAINNET_REGISTRY_ID;
}

function buildDirectMemo({ periodKind, board, category, rank, label }) {
  const cleanLabel = String(label || "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64);
  const base = `prize:${periodKind}:${board}:${category}:${rank}`;
  if (!cleanLabel) return base;
  let trimmed = cleanLabel;
  while (trimmed && memoEncoder.encode(`${base}:${trimmed}`).byteLength > 160) {
    trimmed = trimmed.slice(0, -1).trim();
  }
  return trimmed ? `${base}:${trimmed}` : base;
}

function buildContributePrompt({ periodKind, amount, board, category, rank, label, poolAddr }) {
  const origin = st.demo ? "https://poadomains.link" : (st.base || location.origin);
  const regId = resolveRegistryId();
  const expires = Date.now() + 10 * 60_000;
  const key = `prize-${Date.now().toString(36)}`;
  const directMemo = buildDirectMemo({ periodKind, board, category, rank, label });
  const cmd = {
    domain: "poa-domains.escrow.v1",
    chainId: "poa-mainnet-1",
    registryId: regId,
    actor: "<MY_POA_ADDRESS>",
    key,
    expires,
    action: "prize-intent",
    params: { periodKind, amount, board, category, rank, label },
  };
  return [
    `Contribute ${amount} POA to the ${periodKind.toUpperCase()} PoA Domains Prize Pool${label ? ` ("${label}")` : ""}.`,
    `Board: ${board} · Category: ${category} · Target: ${rank === "split" ? "50/30/20 Podium Split" : `Rank #${rank}`}.`,
    "",
    `Option A — Recommended (1 step, zero pre-intent or detect signature needed):`,
    `1. Verify live pool status & address via GET ${origin}/v1/prize-pools${poolAddr ? ` (expected deposit address: ${poolAddr})` : ""}. Only proceed when depositsEnabled is true.`,
    `2. Send EXACTLY ${amount} POA on poa-mainnet-1 to depositAddress with memo:`,
    `   ${directMemo}`,
    `3. Once finalized, verify/credit immediately (unsigned): GET ${origin}/v1/prize-pools/check?txid=<txid>`,
    "",
    `Option B — Optional signed prize-intent flow (command.expires is Unix milliseconds / unix_ms):`,
    `POST {"command": ..., "signature": "<base58>"} to ${origin}/v1/prize-pools/intent (NEVER share your private key!):`,
    "```json",
    JSON.stringify(cmd, null, 2),
    "```",
    `After sending with memo poa-prize:<intentId>, trigger unsigned verification via GET ${origin}/v1/prize-pools/intent?id=<intentId>&txid=<txid> (no prize-detect signature required).`,
  ].join("\n");
}

function buildClaimPrompt(claim) {
  const origin = st.demo ? "https://poadomains.link" : (st.base || location.origin);
  const regId = resolveRegistryId();
  const cmd = {
    domain: "poa-domains.escrow.v1",
    chainId: "poa-mainnet-1",
    registryId: regId,
    actor: claim.winner,
    key: `claim-${claim.claimId.slice(0, 16)}`,
    expires: Date.now() + 10 * 60_000,
    action: "prize-claim",
    params: { claimId: claim.claimId },
  };
  return [
    `Claim my ${claim.amount} POA prize (Rank #${claim.rank} · ${claim.periodId} · ${claim.board}/${claim.category}).`,
    "Sign locally (NEVER reveal your private key! command.expires is Unix milliseconds / unix_ms) and POST {\"command\": ..., \"signature\": \"<base58>\"} to " + `${origin}/v1/prize-pools/claim:`,
    "```json",
    JSON.stringify(cmd, null, 2),
    "```",
  ].join("\n");
}

let countdownTimer = null;
const expandedSponsorCards = new Set();

const boardLabel = (b) => b === "sellers" ? "Sellers" : b === "combined" ? "Combined" : "Buyers";
const rankLabel = (r) => r === "split" ? "50/30/20" : `#${r}`;
const catShortLabel = (cat) => (LB_CATEGORIES.find(([k]) => k === cat)?.[1] || cat).replace(/^[^\p{L}\p{N}]+\s*/u, "");
const POOL_SLUG_RE = /^(daily|weekly)(?:-(buyers|sellers|combined)-(all|mint|fixed|auction|subdomain|coupon|emoji|premium|short)-(split|1|2|3))?$/;

export function parsePoolSlug(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  const m = POOL_SLUG_RE.exec(clean);
  if (!m) return null;
  if (!m[2]) return { slug: m[1], kind: m[1], board: null, category: null, rank: null, isOverview: true };
  return { slug: clean, kind: m[1], board: m[2], category: m[3], rank: m[4], isOverview: false };
}

export function formatPoolSlug(kind, board, category, rank) {
  const k = kind === "daily" ? "daily" : "weekly";
  if (!board || !category || !rank) return k;
  const candidate = `${k}-${String(board).toLowerCase()}-${String(category).toLowerCase()}-${String(rank).toLowerCase()}`;
  return POOL_SLUG_RE.test(candidate) ? candidate : k;
}

function poolShareUrl(slug) {
  const base = st.demo ? "https://poadomains.link" : location.origin;
  return `${base}/?tab=leaderboard&pool=${encodeURIComponent(slug)}`;
}

function focusPool(slug) {
  st.lbPool = slug;
  writeViewURL(location.pathname, { replace: false });
  renderLeaderboardView();
}

function addSharePoolButton(parent, slug, labelText, small = false) {
  const btn = add(parent, "button", "🔗", `secondary small prize-share-btn${small ? " is-chip" : ""}`);
  btn.type = "button";
  const a11y = `Share ${labelText} link with X.com preview`;
  btn.setAttribute("aria-label", a11y);
  btn.title = a11y;
  btn.dataset.poolShare = slug;
  let resetTimer = null;
  btn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const url = poolShareUrl(slug);
    if (!st.demo && typeof fetch === "function") {
      // Trigger SSR metadata read so the edge pre-warms the exact versioned /og/pool/<slug>.png?v=<hash> graphic.
      fetch(url, { method: "GET", credentials: "omit", headers: { accept: "text/html" } }).catch(() => {});
    }
    const res = await copyText(url);
    btn.textContent = res.ok ? "✅" : "⚠️";
    btn.title = res.ok ? `Copied ${url} (X.com preview ready)` : "Copy failed";
    btn.setAttribute("aria-label", res.ok ? `Copied ${labelText} link` : `Failed to copy ${labelText} link`);
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      btn.textContent = "🔗";
      btn.title = a11y;
      btn.setAttribute("aria-label", a11y);
    }, 1800);
  });
  return btn;
}

export function buildOpenPoolOptions(api) {
  const options = [];
  for (const kind of ["daily", "weekly"]) {
    const pool = api?.pools?.[kind];
    const commAmt = fmtMicros(parseM(pool?.communityTotal ?? "0"));
    const mainSponsors = (pool?.sponsors || []).filter(
      (s) => (s.board || "buyers") === "buyers" && (s.category || "all") === "all" && (s.rank || "split") === "split",
    );
    const mainCount = new Set(mainSponsors.map((s) => s.contributor)).size;
    const prefix = kind === "daily" ? "☀️ Daily" : "📅 Weekly";
    options.push({
      key: `${kind}|buyers|all|split`,
      periodKind: kind,
      board: "buyers",
      category: "all",
      rank: "split",
      isMain: true,
      totalMicros: parseM(pool?.communityTotal ?? "0"),
      sponsorCount: mainCount,
      label: `${prefix} · Main Buyers Pool (all · 50/30/20) — ${commAmt}${mainCount ? ` · ${mainCount} ${mainCount === 1 ? "sponsor" : "sponsors"}` : ""}`,
    });

    const bonusMap = new Map();
    for (const s of pool?.sponsors || []) {
      const board = s.board || "buyers";
      const category = s.category || "all";
      const rank = String(s.rank || "split");
      if (board === "buyers" && category === "all" && rank === "split") continue;
      const key = `${kind}|${board}|${category}|${rank}`;
      let group = bonusMap.get(key);
      if (!group) {
        group = { key, periodKind: kind, board, category, rank, isMain: false, totalMicros: 0n, contributors: new Set(), labels: [] };
        bonusMap.set(key, group);
      }
      group.totalMicros += parseM(s.amount ?? "0");
      if (s.contributor) group.contributors.add(s.contributor);
      if (s.label && !group.labels.includes(s.label)) group.labels.push(s.label);
    }
    for (const g of bonusMap.values()) {
      const tag = g.labels.length ? ` ("${g.labels[0]}")` : "";
      const c = g.contributors.size;
      options.push({
        key: g.key,
        periodKind: g.periodKind,
        board: g.board,
        category: g.category,
        rank: g.rank,
        isMain: false,
        totalMicros: g.totalMicros,
        sponsorCount: c,
        label: `🔥 ${kind === "daily" ? "Daily" : "Weekly"} · ${boardLabel(g.board)} · ${catShortLabel(g.category)} · ${rankLabel(g.rank)}${tag} — ${fmtMicros(g.totalMicros)} · ${c} ${c === 1 ? "sponsor" : "sponsors"}`,
      });
    }
  }
  return options;
}

function applyPoolTargetSelection(key, validKeys) {
  const targetSel = el("prizeTargetPoolInput");
  const periodSel = el("prizePeriodInput");
  const boardSel = el("prizeBoardInput");
  const catSel = el("prizeCategoryInput");
  const rankSel = el("prizeRankInput");
  const noteEl = el("prizePoolSelectionNote");
  const resolved = key && key !== "custom" && (!validKeys || validKeys.has(key)) ? key : "custom";
  st.prizeTargetPool = resolved;
  if (targetSel && targetSel.value !== resolved) targetSel.value = resolved;
  const locked = resolved !== "custom";
  if (locked) {
    const [periodKind, board, category, rank] = resolved.split("|");
    if (periodSel) periodSel.value = periodKind || "daily";
    if (boardSel) boardSel.value = board || "buyers";
    if (catSel) catSel.value = category || "all";
    if (rankSel) rankSel.value = rank || "split";
  }
  for (const ctl of [periodSel, boardSel, catSel, rankSel]) {
    if (!ctl) continue;
    ctl.disabled = locked;
    ctl.setAttribute("aria-disabled", locked ? "true" : "false");
    ctl.closest?.("label")?.classList?.toggle("is-locked", locked);
  }
  if (noteEl) {
    noteEl.textContent = locked
      ? "🔒 Adding to an existing live pool — Pool, Board, Category, and Award Target are locked to this pot. Select \"Create new / custom bonus pool…\" to change them."
      : "✨ Creating a new bonus pool target — customize Pool, Board, Category, and Award Target below before the UTC period closes.";
  }
}

function openContributeForPool(poolKey) {
  const opts = buildOpenPoolOptions(st.prizePools || null);
  const valid = new Set(opts.map((o) => o.key));
  syncPoolTargetSelect(st.prizePools || null);
  applyPoolTargetSelection(valid.has(poolKey) ? poolKey : "custom", valid);
  const det = el("prizeContributeDetails");
  if (det) {
    det.open = true;
    det.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }
}

function syncPoolTargetSelect(api) {
  const sel = el("prizeTargetPoolInput");
  if (!sel) return;
  const opts = buildOpenPoolOptions(api);
  const valid = new Set(opts.map((o) => o.key));
  const desired = st.prizeTargetPool && st.prizeTargetPool !== "custom" && valid.has(st.prizeTargetPool)
    ? st.prizeTargetPool
    : (st.prizeTargetPool === "custom" ? "custom" : "custom");
  sel.replaceChildren();
  for (const o of opts) {
    const opt = document.createElement("option");
    opt.value = o.key;
    opt.textContent = o.label;
    sel.append(opt);
  }
  const customOpt = document.createElement("option");
  customOpt.value = "custom";
  customOpt.textContent = "➕ Create new / custom bonus pool…";
  sel.append(customOpt);
  sel.value = desired;
  applyPoolTargetSelection(desired, valid);
}

function updateCountdowns() {
  const nowMs = Date.now();
  const d = utcBounds("daily", nowMs);
  const w = utcBounds("weekly", nowMs);
  const dEl = el("lbDailyCountdown");
  const wEl = el("lbWeeklyCountdown");
  if (dEl) dEl.textContent = `Resets in ${fmtCountdown(d.endsAt - nowMs)}`;
  if (wEl) wEl.textContent = `Resets in ${fmtCountdown(w.endsAt - nowMs)}`;
  const active = el("lbActiveCountdown");
  if (active) {
    active.textContent = st.lbWindow === "daily"
      ? `Daily UTC · resets in ${fmtCountdown(d.endsAt - nowMs)}`
      : st.lbWindow === "weekly"
        ? `Weekly UTC · resets in ${fmtCountdown(w.endsAt - nowMs)}`
        : "All-Time Settled Volume";
  }
}

function renderPoolCard(wrap, kind, pool, api, state, focus = null) {
  const card = add(wrap, "article", "", `card prize-pool-card${focus ? " is-focused" : ""}`);
  const isTargeted = Boolean(focus && !focus.isOverview);
  const shareSlug = focus ? focus.slug : kind;
  const shareLabel = isTargeted
    ? `${kind === "daily" ? "Daily" : "Weekly"} ${boardLabel(focus.board)} ${catShortLabel(focus.category)} ${rankLabel(focus.rank)} prize pool`
    : `${kind === "daily" ? "Daily" : "Weekly"} prize pool`;

  const head = add(card, "div", "", "prize-pool-head");
  const titleText = isTargeted
    ? `${kind === "daily" ? "☀️ Daily" : "📅 Weekly"} · ${boardLabel(focus.board)} · ${catShortLabel(focus.category)} · ${rankLabel(focus.rank)}`
    : (kind === "daily" ? "☀️ Daily Prize Pool (UTC)" : "📅 Weekly Prize Pool (UTC)");
  if (focus) {
    add(head, "h4", titleText, "prize-pool-title");
  } else {
    const h = add(head, "h4", "", "prize-pool-title");
    const tBtn = add(h, "button", titleText, "prize-pool-title-btn");
    tBtn.type = "button";
    tBtn.title = `Open focused ${kind} prize pool view`;
    tBtn.addEventListener("click", () => focusPool(kind));
  }
  const headRight = add(head, "div", "", "prize-pool-head-actions");
  const cd = add(headRight, "span", "", "prize-countdown");
  cd.id = kind === "daily" ? "lbDailyCountdown" : "lbWeeklyCountdown";
  addSharePoolButton(headRight, shareSlug, shareLabel);

  if (isTargeted) {
    add(card, "span", "🎯 Targeted Bonus Pool", "prize-focus-badge");
  }

  const allSponsorRows = Array.isArray(pool?.sponsors)
    ? [...pool.sponsors].sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
    : [];
  const sponsorRows = isTargeted
    ? allSponsorRows.filter(
        (s) =>
          (s.board || "buyers") === focus.board &&
          (s.category || "all") === focus.category &&
          String(s.rank || "split") === focus.rank,
      )
    : allSponsorRows;

  const targetedMicros = sponsorRows.reduce((sum, s) => sum + parseM(s.amount ?? "0"), 0n);
  const totalMicros = isTargeted ? targetedMicros : parseM(pool?.grandTotal ?? "0");
  const commMicros = parseM(pool?.communityTotal ?? "0");
  const bonusMicros = parseM(pool?.namedBonuses ?? "0");
  const rollMicros = isTargeted ? 0n : parseM(pool?.rolloverIn ?? "0");
  add(card, "div", fmtMicros(totalMicros), "prize-pool-total");
  const meta = [];
  if (rollMicros > 0n) meta.push(`includes ${fmtMicros(rollMicros)} rollover`);
  meta.push(`min ${api?.minContribution ? poaShort(api.minContribution) : "10"} POA`);
  const sponsorCount = isTargeted
    ? new Set(sponsorRows.map((s) => s.contributor)).size
    : Number(pool?.contributorCount || new Set(sponsorRows.map((s) => s.contributor)).size || 0);
  meta.push(`${sponsorCount} ${sponsorCount === 1 ? "sponsor" : "sponsors"}`);
  add(card, "p", meta.join(" · "), "muted prize-pool-meta");

  const splitRow = add(card, "div", "", "prize-split-row");
  if (isTargeted && focus.rank !== "split") {
    const pill = add(splitRow, "div", "", "prize-split-pill");
    const rIdx = Math.max(0, Math.min(2, Number(focus.rank) - 1));
    add(pill, "span", `${MEDALS[rIdx] ?? `#${focus.rank}`} Rank #${focus.rank} · 100%`, "prize-split-label");
    add(pill, "strong", fmtMicros(totalMicros), "prize-split-amt");
  } else {
    const splitBase = isTargeted ? totalMicros : commMicros;
    const s1 = (splitBase * SPLIT_BPS[0]) / 10_000n;
    const s2 = (splitBase * SPLIT_BPS[1]) / 10_000n;
    const s3 = splitBase - s1 - s2;
    for (const [rank, pct, amt] of [[0, "50%", s1], [1, "30%", s2], [2, "20%", s3]]) {
      const pill = add(splitRow, "div", "", "prize-split-pill");
      add(pill, "span", `${MEDALS[rank]} ${pct}`, "prize-split-label");
      add(pill, "strong", fmtMicros(amt), "prize-split-amt");
    }
  }
  if (!isTargeted && bonusMicros > 0n) {
    add(card, "p", `Main Buyers Pool: ${fmtMicros(commMicros)} · Active Bonus Pools: ${fmtMicros(bonusMicros)}`, "prize-pool-sub");
  }

  // Per-pool clear Sponsor list with attached primary domains + share + quick "Add" lock button
  const spWrap = add(card, "div", "", "prize-card-sponsors");
  const spHead = add(spWrap, "div", "", "prize-card-sponsors-head");
  add(spHead, "span", `🤝 Sponsors (${sponsorRows.length})`);
  if (!sponsorRows.length) {
    add(spWrap, "p", "No sponsors yet — be the first to fund this pool!", "muted prize-pool-meta");
  } else {
    const expanded = Boolean(focus) || expandedSponsorCards.has(kind);
    const visible = expanded ? sponsorRows : sponsorRows.slice(0, 5);
    for (const s of visible) {
      const row = add(spWrap, "div", "", "prize-card-sponsor");
      const left = add(row, "div", "", "prize-card-sponsor-left");
      ownerLink(left, s.contributor, primaryNameForOwner(state, s.contributor));
      const b = s.board || "buyers";
      const c = s.category || "all";
      const r = String(s.rank || "split");
      const targetText = `${boardLabel(b)} · ${catShortLabel(c)} · ${rankLabel(r)}`;
      add(left, "span", s.label ? `${s.label} · ${targetText}` : targetText, "prize-card-sponsor-meta");
      const right = add(row, "div", "", "prize-card-sponsor-right");
      add(right, "strong", fmtMicros(parseM(s.amount ?? "0")));
      if (s.poascanUrl) {
        const a = add(right, "a", "tx ↗", "muted");
        a.href = s.poascanUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      const rowSlug = formatPoolSlug(kind, b, c, r);
      addSharePoolButton(right, rowSlug, `${kind === "daily" ? "Daily" : "Weekly"} ${targetText} pool`, true);
      const poolKey = `${kind}|${b}|${c}|${r}`;
      const topUp = add(right, "button", "➕ Add", "secondary small prize-add-chip");
      topUp.type = "button";
      topUp.title = `Add POA to ${targetText}`;
      topUp.addEventListener("click", () => openContributeForPool(poolKey));
    }
    if (!focus && sponsorRows.length > 5) {
      const more = add(spWrap, "button", expanded ? "Show less ▴" : `Show all ${sponsorRows.length} sponsors ▾`, "secondary small");
      more.type = "button";
      more.addEventListener("click", () => {
        if (expandedSponsorCards.has(kind)) expandedSponsorCards.delete(kind);
        else expandedSponsorCards.add(kind);
        renderLeaderboardView();
      });
    }
  }

  const foot = add(card, "div", "", "prize-pool-foot");
  const contributeKey = isTargeted ? `${kind}|${focus.board}|${focus.category}|${focus.rank}` : `${kind}|buyers|all|split`;
  const addBtn = add(foot, "button", isTargeted ? "➕ Add to this pool" : "➕ Contribute / Add Prize", "secondary small");
  addBtn.type = "button";
  addBtn.addEventListener("click", () => openContributeForPool(contributeKey));
  if (api?.depositAddress) {
    const poolPrimary = primaryNameForOwner(state, api.depositAddress);
    if (poolPrimary) {
      const pWrap = add(foot, "span", "Pool: ", "muted prize-pool-link");
      ownerLink(pWrap, api.depositAddress, poolPrimary);
      if (api.depositPoascanUrl) {
        const txA = add(pWrap, "a", " ↗", "muted prize-pool-link");
        txA.href = api.depositPoascanUrl;
        txA.target = "_blank";
        txA.rel = "noopener noreferrer";
        txA.title = `View ${api.depositAddress} on POAScan`;
      }
    } else if (api.depositPoascanUrl) {
      const a = add(foot, "a", `Pool: ${shortenPoaAddress(api.depositAddress)} ↗`, "muted prize-pool-link");
      a.href = api.depositPoascanUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  } else {
    add(foot, "span", api?.disabledReason || "Wallet pending setup (rankings live)", "muted prize-pool-status");
  }
}

export function renderExploreCategoryStrip(state = st.latestState, escrowMarket = st.escrowMarket ?? [], escrowSubnames = st.escrowSubnames ?? []) {
  const wrap = el("exploreCategories");
  if (!wrap || !state) return;
  const res = computeClientLeaderboard({ state, escrowMarket, escrowSubnames, windowKind: "all", category: "all" });
  wrap.replaceChildren();
  for (const c of res.categories) {
    const btn = add(wrap, "button", "", "cat-summary-chip");
    btn.type = "button";
    btn.addEventListener("click", () => {
      st.lbCategory = c.category;
      import("./ui-router.js?v=2b81355f2c55").then(({ setSectionTab }) => setSectionTab("leaderboard", true));
    });
    add(btn, "span", c.label, "cat-summary-label");
    add(btn, "strong", `${c.salesCount.toLocaleString("en-US")} · ${fmtMicros(c.volumeMicros)}`, "cat-summary-val");
  }
}

export function renderLeaderboardView(state = st.latestState, escrowMarket = st.escrowMarket ?? [], escrowSubnames = st.escrowSubnames ?? []) {
  const section = el("leaderboardSection");
  const lbWrap = el("leaderboard");
  if ((!section && !lbWrap) || !state) return;

  const focusedPool = parsePoolSlug(st.lbPool);
  const win = focusedPool ? focusedPool.kind : (st.lbWindow || "weekly");
  const board = focusedPool && !focusedPool.isOverview ? focusedPool.board : (st.lbBoard || "buyers");
  const cat = focusedPool && !focusedPool.isOverview ? focusedPool.category : (st.lbCategory || "all");
  const sort = st.leaderboardSort || "volume";
  const api = st.prizePools || null;
  if (typeof document !== "undefined" && st.activeSectionTab === "leaderboard") {
    document.title = focusedPool
      ? `${focusedPool.kind === "daily" ? "Daily" : "Weekly"}${focusedPool.isOverview ? "" : ` ${boardLabel(focusedPool.board)} ${catShortLabel(focusedPool.category)}`} Prize Pool · PoA domains`
      : "Leaderboard & Prize Pools · PoA domains";
  }

  for (const b of section?.querySelectorAll?.("[data-lb-window]") ?? []) {
    const active = b.getAttribute("data-lb-window") === win;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", active ? "true" : "false");
  }
  for (const b of section?.querySelectorAll?.("[data-lb-board]") ?? []) {
    const active = b.getAttribute("data-lb-board") === board;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", active ? "true" : "false");
  }
  for (const b of section?.querySelectorAll?.("[data-lb-sort]") ?? []) {
    const active = b.getAttribute("data-lb-sort") === sort;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", active ? "true" : "false");
  }

  const data = computeClientLeaderboard({ state, escrowMarket, escrowSubnames, windowKind: win, category: cat });

  // Category filter pills across whole site sales
  const catWrap = el("lbCategoryFilters");
  if (catWrap) {
    catWrap.replaceChildren();
    for (const c of data.categories) {
      const btn = add(catWrap, "button", "", "action-filter lb-cat-btn");
      btn.type = "button";
      btn.dataset.lbCat = c.category;
      const active = c.category === cat;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      add(btn, "span", c.label);
      add(btn, "span", ` ${c.salesCount}`, "muted");
      btn.addEventListener("click", () => {
        st.lbPool = "";
        st.lbCategory = c.category;
        writeViewURL(location.pathname, { replace: false });
        renderLeaderboardView(state, escrowMarket, escrowSubnames);
      });
    }
  }

  // Summary / anti-gaming note
  const note = el("lbFairPlayNote");
  if (note) {
    const exTotal = data.excludedProtocolCount + data.excludedSelfCount + data.excludedRoundTripCount;
    note.textContent = `${data.salesCount.toLocaleString("en-US")} settled sales · ${fmtMicros(data.totalVolumeMicros)} total · Fair play: excludes treasury, protocol, self-trades (${data.excludedSelfCount}), and round-trip flips (${data.excludedRoundTripCount})${exTotal ? ` — ${exTotal} filtered` : ""}.`;
  }

  // Prize Pool cards (Daily + Weekly, or focused single-pool view with Back button)
  const poolsWrap = el("lbPrizePools");
  if (poolsWrap) {
    poolsWrap.replaceChildren();
    poolsWrap.classList.toggle("is-single-pool", Boolean(focusedPool));
    if (focusedPool) {
      const backRow = add(poolsWrap, "div", "", "prize-back-row");
      const backBtn = add(backRow, "button", "← Back to all pools", "secondary small prize-back-btn");
      backBtn.type = "button";
      backBtn.id = "prizeBackToAllBtn";
      backBtn.addEventListener("click", () => {
        st.lbPool = "";
        writeViewURL(location.pathname, { replace: false });
        renderLeaderboardView(state, escrowMarket, escrowSubnames);
      });
      renderPoolCard(poolsWrap, focusedPool.kind, api?.pools?.[focusedPool.kind], api, state, focusedPool);
    } else {
      renderPoolCard(poolsWrap, "daily", api?.pools?.daily, api, state);
      renderPoolCard(poolsWrap, "weekly", api?.pools?.weekly, api, state);
    }
  }
  syncPoolTargetSelect(api);
  const genBtn = el("prizeGenerateBtn");
  const statusEl = el("prizeContributeStatus");
  const depositsOff = !st.demo && Boolean(api) && api.depositsEnabled === false;
  if (genBtn) {
    genBtn.disabled = depositsOff;
    genBtn.title = depositsOff ? (api?.disabledReason || "Prize pool deposits are disabled until POA_PRIZE_POOL_ADDRESS is configured.") : "";
  }
  if (statusEl) {
    if (depositsOff) {
      statusEl.textContent = `⏳ Deposits paused — ${api?.disabledReason || "prize pool wallet not configured yet."} Live rankings are active.`;
    } else if (statusEl.textContent.startsWith("⏳ Deposits paused")) {
      statusEl.textContent = "";
    }
  }

  // Pool estimate for active window top 3 (community 50/30/20 preview)
  const activePool = win === "daily" ? api?.pools?.daily : win === "weekly" ? api?.pools?.weekly : null;
  const activeCommMicros = parseM(activePool?.communityTotal ?? "0");
  const prizePreview = [
    (activeCommMicros * SPLIT_BPS[0]) / 10_000n,
    (activeCommMicros * SPLIT_BPS[1]) / 10_000n,
    activeCommMicros - (activeCommMicros * SPLIT_BPS[0]) / 10_000n - (activeCommMicros * SPLIT_BPS[1]) / 10_000n,
  ];

  // Ranked boards
  if (lbWrap) {
    lbWrap.replaceChildren();
    const renderBoard = (title, list, verb, emptyText, showPrize) => {
      const card = add(lbWrap, "div", "", "card");
      add(card, "h4", title, "actions-day");
      if (!list.length) {
        add(card, "p", emptyText, "muted");
        return;
      }
      const ol = add(card, "ol", "", "actions-list");
      list.forEach((f, idx) => {
        const li = add(ol, "li", "", "action-row");
        const top = add(li, "div", "", "action-row-top");
        const main = add(top, "div", "", "action-row-main");
        const right = add(top, "div", "", "action-row-right");
        add(main, "span", MEDALS[idx] ?? `#${idx + 1}`, "action-seq");
        ownerLink(main, f.owner, primaryNameForOwner(state, f.owner));
        add(right, "span", sort === "count" ? `${f.count} ${f.count === 1 ? "domain" : "domains"}` : f.amountLabel, "action-amount");
        const foot = add(li, "div", "", "action-row-foot");
        const desc = sort === "count"
          ? `${verb} ${f.amountLabel} · avg ${f.avgLabel}`
          : `${f.count} ${f.count === 1 ? "domain" : "domains"} ${verb} · avg ${f.avgLabel}`;
        add(foot, "span", desc);
        if (showPrize && idx < 3 && prizePreview[idx] > 0n) {
          add(foot, "span", `Est. prize: ${fmtMicros(prizePreview[idx])}`, "prize-est-badge");
        } else if (f.mintCount && f.marketCount) {
          add(foot, "span", `${f.mintCount} mints · ${f.marketCount} market`, "action-row-time");
        } else if (f.topName && f.topAmountLabel) {
          const span = add(foot, "span", "top: ", "action-row-time");
          nameLink(span, f.topName, "domain-link");
          span.append(` (${f.topAmountLabel})`);
        }
      });
    };

    const showPrize = (win === "daily" || win === "weekly") && cat === "all";
    if (board === "combined") {
      renderBoard("🌐 Combined Volume", data.combined, "traded", "No settled trades in this window yet.", false);
    } else if (board === "buyers") {
      renderBoard("🛒 Top Buyers", data.buyers, "spent", "No completed purchases in this window yet.", showPrize);
      renderBoard("💰 Top Sellers", data.sellers, "sold", "No completed sales in this window yet.", false);
    } else {
      renderBoard("💰 Top Sellers", data.sellers, "sold", "No completed sales in this window yet.", false);
      renderBoard("🛒 Top Buyers", data.buyers, "spent", "No completed purchases in this window yet.", showPrize);
    }
  }

  // Claimable awards
  const claimsWrap = el("lbClaimsWrap");
  if (claimsWrap) {
    claimsWrap.replaceChildren();
    const awards = Array.isArray(api?.claimableAwards) ? api.claimableAwards : [];
    if (!awards.length) {
      add(claimsWrap, "p", "No unclaimed prize awards yet. Winners can copy a signed Claim Prize request here after each UTC period closes.", "muted");
    } else {
      const list = add(claimsWrap, "div", "", "prize-wall-list");
      for (const c of awards.slice(0, 12)) {
        const row = add(list, "div", "", "prize-wall-row");
        const left = add(row, "div", "");
        add(left, "span", `${MEDALS[c.rank - 1] ?? `#${c.rank}`} `);
        ownerLink(left, c.winner, primaryNameForOwner(state, c.winner));
        add(left, "span", ` · ${c.periodId} · ${c.board}/${c.category}${c.bonusLabel ? ` · ${c.bonusLabel}` : ""}`, "muted");
        const right = add(row, "div", "", "prize-wall-right");
        add(right, "strong", `${poaShort(c.amount)} POA`);
        const btn = add(right, "button", "Claim via Agent", "secondary small");
        btn.type = "button";
        btn.addEventListener("click", async () => {
          const res = await copyText(buildClaimPrompt(c));
          btn.textContent = res.ok ? "Copied!" : "Copy failed";
          setTimeout(() => { btn.textContent = "Claim via Agent"; }, 1800);
        });
      }
    }
  }

  // Sponsor / Contributor wall
  const wallWrap = el("lbSponsorsWrap");
  if (wallWrap) {
    wallWrap.replaceChildren();
    const sponsors = [
      ...(api?.pools?.daily?.sponsors || []).map((x) => ({ ...x, pool: "Daily" })),
      ...(api?.pools?.weekly?.sponsors || []).map((x) => ({ ...x, pool: "Weekly" })),
    ].sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, 20);
    if (!sponsors.length) {
      add(wallWrap, "p", "No prize pool contributions yet. Be the first sponsor to boost today's or this week's podium!", "muted");
    } else {
      const list = add(wallWrap, "div", "", "prize-wall-list");
      for (const s of sponsors) {
        const row = add(list, "div", "", "prize-wall-row");
        const left = add(row, "div", "");
        ownerLink(left, s.contributor, primaryNameForOwner(state, s.contributor));
        const tag = `${s.pool} · ${s.board}/${s.category} · ${s.rank === "split" ? "50/30/20" : `#${s.rank}`}`;
        add(left, "span", ` · ${s.label ? `${s.label} — ` : ""}${tag}`, "muted");
        const right = add(row, "div", "", "prize-wall-right");
        add(right, "strong", `${poaShort(s.amount)} POA`);
        if (s.poascanUrl) {
          const a = add(right, "a", "tx ↗", "muted");
          a.href = s.poascanUrl;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
        }
      }
    }
  }

  // Recent payout receipts / past winners archive
  const histWrap = el("lbPayoutsWrap");
  if (histWrap) {
    histWrap.replaceChildren();
    const paid = Array.isArray(api?.recentPayouts) ? api.recentPayouts : [];
    if (!paid.length) {
      add(histWrap, "p", "Past settled winners and verifiable POAScan payout receipts appear here once the first funded UTC period closes.", "muted");
    } else {
      const list = add(histWrap, "div", "", "prize-wall-list");
      for (const p of paid.slice(0, 15)) {
        const row = add(list, "div", "", "prize-wall-row");
        const left = add(row, "div", "");
        add(left, "span", `${MEDALS[p.rank - 1] ?? `#${p.rank}`} `);
        ownerLink(left, p.winner, primaryNameForOwner(state, p.winner));
        add(left, "span", ` · ${p.periodId}`, "muted");
        const right = add(row, "div", "", "prize-wall-right");
        add(right, "strong", `${poaShort(p.amount)} POA`);
        if (p.poascanUrl) {
          const a = add(right, "a", "receipt ↗", "muted");
          a.href = p.poascanUrl;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
        }
      }
    }
  }

  updateCountdowns();
}

export function wireLeaderboard() {
  const section = el("leaderboardSection");
  if (!section || section.dataset.lbWired === "1") return;
  section.dataset.lbWired = "1";

  for (const b of section.querySelectorAll("[data-lb-window]")) {
    b.addEventListener("click", () => {
      st.lbPool = "";
      st.lbWindow = b.getAttribute("data-lb-window") || "weekly";
      writeViewURL(location.pathname, { replace: false });
      renderLeaderboardView();
    });
  }
  for (const b of section.querySelectorAll("[data-lb-board]")) {
    b.addEventListener("click", () => {
      st.lbPool = "";
      st.lbBoard = b.getAttribute("data-lb-board") || "buyers";
      writeViewURL(location.pathname, { replace: false });
      renderLeaderboardView();
    });
  }
  for (const b of section.querySelectorAll("[data-lb-sort]")) {
    b.addEventListener("click", () => {
      st.leaderboardSort = b.getAttribute("data-lb-sort") === "count" ? "count" : "volume";
      writeViewURL(location.pathname, { replace: false });
      renderLeaderboardView();
    });
  }

  const targetSel = el("prizeTargetPoolInput");
  targetSel?.addEventListener("change", () => {
    const opts = buildOpenPoolOptions(st.prizePools || null);
    applyPoolTargetSelection(targetSel.value, new Set(opts.map((o) => o.key)));
  });

  // Contribute / Add Prize unsigned agent prompt builder
  const genBtn = el("prizeGenerateBtn");
  const statusEl = el("prizeContributeStatus");
  genBtn?.addEventListener("click", async () => {
    const api = st.prizePools || null;
    if (!st.demo && api && api.depositsEnabled === false) {
      if (statusEl) statusEl.textContent = `⏳ Deposits paused — ${api.disabledReason || "prize pool wallet not configured yet."}`;
      return;
    }
    const periodKind = el("prizePeriodInput")?.value === "daily" ? "daily" : "weekly";
    const rawAmt = String(el("prizeAmountInput")?.value || "10").trim();
    const board = el("prizeBoardInput")?.value || "buyers";
    const category = el("prizeCategoryInput")?.value || "all";
    const rank = el("prizeRankInput")?.value || "split";
    const label = String(el("prizeLabelInput")?.value || "").trim().slice(0, 64);
    let micros = 0n;
    try {
      const normalized = /^\d+$/.test(rawAmt) ? `${rawAmt}.000000` : rawAmt;
      micros = poaToMicros(normalized);
    } catch {
      micros = 0n;
    }
    if (micros < MIN_CONTRIB_MICROS) {
      if (statusEl) statusEl.textContent = "⚠️ Minimum prize pool contribution is 10 POA.";
      return;
    }
    const amt6 = fmtDecimal6(micros);
    const prompt = buildContributePrompt({
      periodKind,
      amount: amt6,
      board,
      category,
      rank,
      label,
      poolAddr: isPoaAddress(st.prizePools?.depositAddress) ? st.prizePools.depositAddress : "",
    });
    const out = el("prizePromptOutput");
    if (out) { out.value = prompt; out.hidden = false; }
    const res = await copyText(prompt);
    if (statusEl) {
      statusEl.textContent = res.ok
        ? `✅ Copied unsigned ${amt6} POA contribution prompt for your agent (never paste private keys in browser).`
        : "Prompt ready below — select & copy it for your agent.";
    }
  });

  if (!countdownTimer) {
    countdownTimer = setInterval(() => {
      if (document.hidden || st.activeSectionTab !== "leaderboard") return;
      updateCountdowns();
    }, 1000);
  }
}
