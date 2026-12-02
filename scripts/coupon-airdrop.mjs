#!/usr/bin/env node
/**
 * Cryptographically verifies all closed epochs on minepoa.com/api/snapshot (/api/epochs/0..N),
 * computes exact lifetime mined micro-POA per non-system address, and (with --execute)
 * seeds emissions & mints batched <random-word>.coupon subdomains to every >1,000,000 POA miner
 * via POST /v1/admin/coupons (authenticated with ESCROW_ADMIN_TOKEN).
 *
 * Usage:
 *   node scripts/coupon-airdrop.mjs --dry-run
 *   ESCROW_ADMIN_TOKEN=... node scripts/coupon-airdrop.mjs --execute [--origin https://poadomains.link] [--batch 200]
 */
import crypto from "node:crypto";

const ONE_M_MICROS = 1_000_000_000_000n;
const args = process.argv.slice(2);
const execute = args.includes("--execute");
const originIdx = args.indexOf("--origin");
const origin = (originIdx >= 0 && args[originIdx + 1] ? args[originIdx + 1] : process.env.POA_DOMAINS_ORIGIN || "https://poadomains.link").replace(/\/+$/, "");
const batchIdx = args.indexOf("--batch");
const batchSize = Math.max(1, Math.min(250, Number(batchIdx >= 0 ? args[batchIdx + 1] : 200) || 200));

function toMicros(str) {
  const s = String(str ?? "0").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return 0n;
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [w = "0", f = ""] = body.split(".");
  const m = BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6));
  return neg ? -m : m;
}

async function fetchVerifiedEmissions() {
  const t0 = Date.now();
  const snapRes = await fetch("https://minepoa.com/api/snapshot", { signal: AbortSignal.timeout(20000) });
  if (!snapRes.ok) throw new Error(`minepoa snapshot HTTP ${snapRes.status}`);
  const snap = await snapRes.json();
  const emissions = Array.isArray(snap.emissions) ? snap.emissions : [];
  const sysSet = new Set([
    ...(snap.params?.system_grader_accounts || []),
    ...(snap.params?.trusted_graders || []),
    ...(snap.params?.g0_countersigners || []),
    snap.params?.swap_fee_wallet,
  ].filter((x) => typeof x === "string" && x.startsWith("poa1")));

  const totals = new Map();
  let idx = 0;
  const CONCURRENCY = 6;
  async function worker() {
    while (idx < emissions.length) {
      const em = emissions[idx++];
      const url = em.url.startsWith("/") ? `https://minepoa.com${em.url}` : em.url;
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`Epoch ${em.epoch} HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      if (sha !== String(em.sha256).toLowerCase()) {
        throw new Error(`Epoch ${em.epoch} SHA-256 mismatch: ${sha} !== ${em.sha256}`);
      }
      const data = JSON.parse(buf.toString("utf8"));
      const rewards = data?.rewards && typeof data.rewards === "object" ? data.rewards : {};
      for (const [addr, amt] of Object.entries(rewards)) {
        if (!addr.startsWith("poa1") || sysSet.has(addr)) continue;
        const m = toMicros(amt);
        if (m <= 0n) continue;
        let rec = totals.get(addr);
        if (!rec) {
          rec = { micros: 0n, first: em.epoch, last: em.epoch };
          totals.set(addr, rec);
        }
        rec.micros += m;
        if (em.epoch < rec.first) rec.first = em.epoch;
        if (em.epoch > rec.last) rec.last = em.epoch;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const closedThrough = emissions.length ? emissions[emissions.length - 1].epoch : -1;
  const rows = [];
  let qualifiedCount = 0;
  for (const [addr, rec] of totals.entries()) {
    rows.push([addr, rec.micros.toString(), rec.first, rec.last]);
    if (rec.micros > ONE_M_MICROS) qualifiedCount++;
  }
  return { closedThrough, systemAddresses: [...sysSet], rows, qualifiedCount, elapsedMs: Date.now() - t0 };
}

async function postAdmin(token, body) {
  const res = await fetch(`${origin}/v1/admin/coupons`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  if (!res.ok) throw new Error(`POST /v1/admin/coupons (${body.action}) HTTP ${res.status}: ${text.slice(0, 400)}`);
  return parsed;
}

const verified = await fetchVerifiedEmissions();
console.log(JSON.stringify({
  mode: execute ? "execute" : "dry-run",
  origin,
  closedThrough: verified.closedThrough,
  totalMinersVerified: verified.rows.length,
  qualifiedGt1M: verified.qualifiedCount,
  systemExcluded: verified.systemAddresses.length,
  verifyElapsedMs: verified.elapsedMs,
}, null, 2));

if (!execute) {
  console.log("Dry run complete. Re-run with --execute and ESCROW_ADMIN_TOKEN to seed & mint on", origin);
  process.exit(0);
}

const token = String(process.env.ESCROW_ADMIN_TOKEN || "").trim();
if (token.length < 32) {
  console.error("Missing ESCROW_ADMIN_TOKEN env var (>= 32 chars).");
  process.exit(1);
}

console.log("1) Ensuring Treasury owns 'coupon' root...");
console.log("   ", await postAdmin(token, { action: "provision-root" }));

console.log(`2) Seeding ${verified.rows.length} verified miner emission records in chunks of 250...`);
for (let i = 0; i < verified.rows.length; i += 250) {
  const chunk = verified.rows.slice(i, i + 250);
  const out = await postAdmin(token, {
    action: "seed-emissions",
    closedThrough: verified.closedThrough,
    systemAddresses: i === 0 ? verified.systemAddresses : [],
    rows: chunk,
  });
  if (i === 0 || i + 250 >= verified.rows.length || (i / 250) % 5 === 0) {
    console.log(`   seeded ${Math.min(i + 250, verified.rows.length)}/${verified.rows.length} · totalQualified=${out.totalQualified} · pendingMint=${out.pendingMint}`);
  }
}

console.log(`3) Minting & airdropping pending coupons in batches of ${batchSize}...`);
let batchNum = 0;
while (true) {
  const out = await postAdmin(token, { action: "mint-batch", limit: batchSize });
  batchNum++;
  console.log(`   batch #${batchNum}: minted=${out.minted} (${out.first ?? "-"}..${out.last ?? "-"}) · remainingPending=${out.remainingPending} · seq=${out.sequence}`);
  if (!out.minted || out.remainingPending <= 0) break;
}

const finalStatus = await postAdmin(token, { action: "status" });
console.log("DONE:", JSON.stringify(finalStatus, null, 2));
