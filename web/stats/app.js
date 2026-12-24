// Read-only in-depth protocol & market analytics dashboard for PoA Domains (hosted on GitHub Pages).
// Loads live public read-only data from https://poadomains.link with automatic fallback to ../registry/* archive.
// Zero keys, zero writes, zero third-party CDNs, strict DOM-only rendering.
const EXPLORER = "https://poadomains.link";
const SVG_NS = "http://www.w3.org/2000/svg";
const POA_SCALE = 1_000_000n;
const STD_MINT_MICROS = 100_000_000n;
const PREM_MINT_MICROS = 1_000_000_000n;

const el = (id) => document.getElementById(id);
const mk = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
};
const svgEl = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

const shortAddr = (addr) => {
  const s = String(addr || "");
  return s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-5)}` : s;
};

function poaToMicros(raw) {
  if (typeof raw === "bigint") return raw;
  const s = String(raw ?? "").trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) return 0n;
  const [i, f = ""] = s.split(".");
  return BigInt(i) * POA_SCALE + BigInt(f.padEnd(6, "0"));
}

function fmtPoa(micros) {
  const v = typeof micros === "bigint" ? micros : poaToMicros(micros);
  const sign = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  const whole = abs / POA_SCALE;
  const frac = String(abs % POA_SCALE).padStart(6, "0").replace(/0+$/, "");
  const intStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${intStr}${frac ? "." + frac.slice(0, 2) : ""} POA`;
}

function fmtInt(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtPct(num, den) {
  if (!den) return "0%";
  const p = (num / den) * 100;
  return p >= 10 || p === 0 ? `${p.toFixed(1)}%` : `${p.toFixed(2)}%`;
}

function fmtDate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Date(ms).toISOString().slice(0, 10);
}

function fmtDateTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function domainLink(name) {
  const a = mk("a", name, "domain-chip");
  a.href = `${EXPLORER}/d/${encodeURIComponent(name)}`;
  a.rel = "noreferrer";
  return a;
}

function ownerLink(addr, primaryNames) {
  const main = primaryNames?.[addr];
  const a = mk("a", main ? main.toUpperCase() : shortAddr(addr), main ? "domain-chip" : "");
  a.href = `${EXPLORER}/p/${encodeURIComponent(main || addr)}`;
  a.rel = "noreferrer";
  a.title = addr;
  return a;
}

const ASCII_RE = /^[a-z0-9]+$/;
const DIGITS_RE = /^[0-9]+$/;
const LETTERS_RE = /^[a-z]+$/;
const HAS_ASCII_RE = /[a-z0-9]/;
const segmenter = typeof Intl?.Segmenter === "function" ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;

function graphemeList(str) {
  if (!str) return [];
  if (segmenter) return [...segmenter.segment(str)].map((s) => s.segment);
  return [...str];
}

function classifyName(name) {
  const s = String(name || "");
  if (s.includes(".")) {
    const [child, parent] = s.split(".");
    if (parent === "coupon") return { category: "coupon", isSub: true, parent, rootLen: 0, tier: "standard" };
    return { category: "subdomain", isSub: true, parent, rootLen: graphemeList(child).length, tier: "standard" };
  }
  const gs = graphemeList(s);
  if (LETTERS_RE.test(s)) return { category: "word", isSub: false, parent: null, rootLen: gs.length, tier: "standard" };
  if (DIGITS_RE.test(s)) return { category: "number", isSub: false, parent: null, rootLen: gs.length, tier: "standard" };
  if (ASCII_RE.test(s)) return { category: "hybrid", isSub: false, parent: null, rootLen: gs.length, tier: "standard" };
  if (!HAS_ASCII_RE.test(s)) {
    return gs.length === 1
      ? { category: "single-emoji", isSub: false, parent: null, rootLen: 1, tier: "premium" }
      : { category: "multi-emoji", isSub: false, parent: null, rootLen: gs.length, tier: "standard" };
  }
  return { category: "hybrid", isSub: false, parent: null, rootLen: gs.length, tier: "standard" };
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers: { accept: "application/json" },
      ...(ctl ? { signal: ctl.signal } : {}),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const AUTO_POLL_MS = 60_000;
const MARKET_PAGE_LIMIT = 100;
const MARKET_MAX_PAGES = 50;

const appState = {
  rangeDays: "all",
  mode: "loading",
  loading: false,
  computed: null,
  rawLive: null,
  rawArchive: null,
  lastFullLoadAt: 0,
  lastMarketSeq: null,
  pollTimer: null,
};

function computeGini(counts) {
  const arr = counts.filter((n) => n > 0).sort((a, b) => a - b);
  const n = arr.length;
  if (n <= 1) return 0;
  let sum = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    sum += arr[i];
    weighted += (i + 1) * arr[i];
  }
  if (!sum) return 0;
  return Math.max(0, Math.min(1, (2 * weighted) / (n * sum) - (n + 1) / n));
}

function medianNum(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function medianBig(arr) {
  if (!arr.length) return 0n;
  const s = [...arr].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2n;
}

function extractActiveProfile(deed) {
  if (!deed || !Array.isArray(deed.metadata) || !deed.metadata.length) return null;
  const rawReset = Number(deed.profileResetAt);
  const resetAt = Number.isSafeInteger(rawReset) && rawReset > 0 ? Math.min(rawReset, deed.metadata.length) : 0;
  for (let i = deed.metadata.length - 1; i >= resetAt; i--) {
    const doc = deed.metadata[i]?.document;
    if (doc && doc.schema === "poa-domains.profile.v1") return doc;
  }
  return null;
}

function buildAnalytics(live, archive, rangeDays) {
  const stats = live?.stats && live.stats.schema === "poa-domains.stats.v1" ? live.stats : null;
  const st = live?.state?.state || live?.state || null;
  const isStateLive = Boolean(st && st.names && st.deeds);
  const isPreAgg = Boolean(stats);
  const isLive = isPreAgg || isStateLive;
  const market = Array.isArray(live?.market?.items) ? live.market.items : Array.isArray(live?.market) ? live.market : [];
  const marketComplete = live?.market?.complete !== false;
  const marketTotal = typeof live?.market?.total === "number" ? live.market.total : market.length;
  const marketSeq = typeof live?.market?.sequence === "number" ? live.market.sequence : null;
  const subnames = Array.isArray(live?.subnames?.items) ? live.subnames.items : Array.isArray(live?.subnames) ? live.subnames : [];
  const treasury = live?.treasury || null;
  const escrowCaps = live?.escrowCaps || null;
  const couponsSummary = live?.couponsSummary || null;
  const net = live?.net || null;

  const primaryNames = isPreAgg ? (stats.primaryNames || {}) : isStateLive ? (st.primaryNames || {}) : (archive?.ownership?.primaryNames || {});
  const sequence = isPreAgg ? Number(stats.sequence || 0) : isStateLive ? Number(st.sequence || 0) : Number(archive?.manifest?.sequence || 0);
  const stateHash = isPreAgg ? (stats.stateHash || null) : isStateLive ? (live?.state?.stateHash || st.stateHash || null) : (archive?.manifest?.stateHash || null);
  const capturedAt = isLive ? Date.now() : (archive?.manifest?.capturedAt ? Date.parse(archive.manifest.capturedAt) : null);

  let catCounts;
  let lenBuckets;
  let parentCounts;
  let holderMap = new Map();
  let holders;
  let profileStats;
  let rootCount = 0;
  let subCount = 0;
  let activeCoupons = 0;
  let retiredCouponsCount = 0;
  let totalActive = 0;
  let actionMixEntries = [];
  let dailyMintsMap = new Map();
  let mintCount = 0;
  let mintVolumeRaw = 0n;
  const uniqueUsers = new Set();
  const treasuryAddr = treasury?.treasury?.address || treasury?.address || null;
  const escrowAddr = escrowCaps?.address || treasury?.escrow?.address || null;

  if (isPreAgg) {
    totalActive = Number(stats.totalActive || 0);
    rootCount = Number(stats.rootCount || 0);
    subCount = Number(stats.subCount || 0);
    activeCoupons = Number(stats.activeCoupons || 0);
    retiredCouponsCount = Number(stats.redeemedCoupons || 0);
    catCounts = { word: 0, "single-emoji": 0, "multi-emoji": 0, number: 0, hybrid: 0, subdomain: 0, coupon: 0, ...(stats.catCounts || {}) };
    lenBuckets = { "1": 0, "2": 0, "3": 0, "4": 0, "5-8": 0, "9-15": 0, "16+": 0, ...(stats.lenBuckets || {}) };
    parentCounts = new Map(Array.isArray(stats.parentCounts) ? stats.parentCounts : []);
    holders = Array.isArray(stats.topHolders) ? stats.topHolders.map((h) => ({ ...h, listings: 0 })) : [];
    for (const h of holders) holderMap.set(h.owner, h);
    profileStats = {
      withProfile: 0,
      withBio: 0,
      withImage: 0,
      withWallets: 0,
      withRecords: 0,
      withPrimary: 0,
      totalMetaVersions: 0,
      maxMetaVersions: 0,
      ...(stats.profileStats || {}),
    };
    actionMixEntries = Array.isArray(stats.actionMix) ? stats.actionMix : [];
    for (const row of Array.isArray(stats.dailyMints) ? stats.dailyMints : []) {
      if (row && row.day) dailyMintsMap.set(row.day, row);
    }
    mintCount = Number(stats.mintCount || 0);
    mintVolumeRaw = /^\d+$/.test(String(stats.mintVolumeMicros || "")) ? BigInt(stats.mintVolumeMicros) : 0n;
  } else {
    const deedsList = [];
    const retiredCoupons = [];

    if (isStateLive) {
      for (const [name, entry] of Object.entries(st.names || {})) {
        const activeDeed = entry?.activeId ? st.deeds?.[entry.activeId] : null;
        if (activeDeed && !activeDeed.retired) {
          const prof = extractActiveProfile(activeDeed);
          deedsList.push({
            id: activeDeed.id,
            name,
            owner: activeDeed.owner,
            parentId: activeDeed.parentId || null,
            createdAtMs: Number(activeDeed.createdAt || 0) * 1000,
            metadataCount: Array.isArray(activeDeed.metadata) ? activeDeed.metadata.length : 0,
            profile: prof,
            recordsCount: activeDeed.records && typeof activeDeed.records === "object" ? Object.keys(activeDeed.records).length : 0,
            isPrimary: primaryNames[activeDeed.owner] === name,
          });
        } else if (name.endsWith(".coupon")) {
          retiredCoupons.push(name);
        }
      }
      for (const deed of Object.values(st.deeds || {})) {
        if (deed?.retired && typeof deed.name === "string" && deed.name.endsWith(".coupon") && !retiredCoupons.includes(deed.name)) {
          retiredCoupons.push(deed.name);
        }
      }
    } else if (Array.isArray(archive?.ownership?.domains)) {
      for (const d of archive.ownership.domains) {
        if (d.retired) {
          if (String(d.name || "").endsWith(".coupon")) retiredCoupons.push(d.name);
          continue;
        }
        deedsList.push({
          id: d.deedId,
          name: d.name,
          owner: d.owner,
          parentId: d.kind === "subdomain" ? d.parent : null,
          createdAtMs: 0,
          metadataCount: Number(d.metadataCount || 0),
          profile: d.currentProfile?.schema === "poa-domains.profile.v1" ? d.currentProfile : null,
          recordsCount: Number(d.recordsCount || 0),
          isPrimary: Boolean(d.isPrimary),
        });
      }
    }

    catCounts = { word: 0, "single-emoji": 0, "multi-emoji": 0, number: 0, hybrid: 0, subdomain: 0, coupon: 0 };
    lenBuckets = { "1": 0, "2": 0, "3": 0, "4": 0, "5-8": 0, "9-15": 0, "16+": 0 };
    parentCounts = new Map();
    profileStats = {
      withProfile: 0,
      withBio: 0,
      withImage: 0,
      withWallets: 0,
      withRecords: 0,
      withPrimary: 0,
      totalMetaVersions: 0,
      maxMetaVersions: 0,
    };

    for (const d of deedsList) {
      const info = classifyName(d.name);
      catCounts[info.category] = (catCounts[info.category] || 0) + 1;
      if (info.isSub) {
        subCount++;
        if (info.parent === "coupon") activeCoupons++;
        if (info.parent) parentCounts.set(info.parent, (parentCounts.get(info.parent) || 0) + 1);
      } else {
        rootCount++;
        const l = info.rootLen;
        if (l <= 1) lenBuckets["1"]++;
        else if (l === 2) lenBuckets["2"]++;
        else if (l === 3) lenBuckets["3"]++;
        else if (l === 4) lenBuckets["4"]++;
        else if (l <= 8) lenBuckets["5-8"]++;
        else if (l <= 15) lenBuckets["9-15"]++;
        else lenBuckets["16+"]++;
      }

      let h = holderMap.get(d.owner);
      if (!h) {
        h = { owner: d.owner, total: 0, roots: 0, subs: 0, profiles: 0, listings: 0 };
        holderMap.set(d.owner, h);
      }
      h.total++;
      if (info.isSub) h.subs++;
      else h.roots++;

      if (d.isPrimary) profileStats.withPrimary++;
      profileStats.totalMetaVersions += d.metadataCount;
      if (d.metadataCount > profileStats.maxMetaVersions) profileStats.maxMetaVersions = d.metadataCount;
      if (d.recordsCount > 0) profileStats.withRecords++;
      if (d.profile) {
        profileStats.withProfile++;
        h.profiles++;
        const desc = String(d.profile.description || "").trim();
        if (desc && !/^PoA Domains metadata for\b/i.test(desc)) profileStats.withBio++;
        if (String(d.profile.image || "").trim()) profileStats.withImage++;
        if (d.profile.poa || d.profile.btc || d.profile.eth) profileStats.withWallets++;
      }
    }

    totalActive = deedsList.length;
    retiredCouponsCount = retiredCoupons.length;

    const actionMix = new Map();
    const deedById = isStateLive ? (st.deeds || {}) : {};
    const seenMintDeedIds = new Set();
    for (const owner of holderMap.keys()) uniqueUsers.add(owner);
    const allReceipts = isStateLive ? Object.values(st.receipts || {}) : [];
    allReceipts.sort((a, b) => Number(a?.sequence || 0) - Number(b?.sequence || 0));

    for (const r of allReceipts) {
      if (!r || r.status !== "succeeded") continue;
      if (r.signer) uniqueUsers.add(r.signer);
      const res = r.result || {};
      const act = r.action || (res.deedId && !res.name && !res.auctionId && res.owner === r.signer ? "register" : res.cid ? "profile" : res.primary !== undefined ? "primary" : "other");
      actionMix.set(act, (actionMix.get(act) || 0) + 1);

      const deedId = res.deedId;
      const tMs = Number(r.time || 0) * 1000;
      if (deedId && !seenMintDeedIds.has(deedId)) {
        const deed = deedById[deedId];
        if (deed && deed.name) {
          seenMintDeedIds.add(deedId);
          const info = classifyName(deed.name);
          if (tMs > 0) {
            const day = fmtDate(tMs);
            let b = dailyMintsMap.get(day);
            if (!b) {
              b = { day, roots: 0, emoji: 0, subs: 0, coupons: 0, total: 0 };
              dailyMintsMap.set(day, b);
            }
            if (info.category === "coupon") b.coupons++;
            else if (info.isSub) b.subs++;
            else if (info.category === "single-emoji") b.emoji++;
            else b.roots++;
            b.total++;
          }
          if (!deed.parentId && typeof res.owner === "string" && res.name === undefined && res.auctionId === undefined && r.signer === res.owner && (!escrowAddr || r.signer !== escrowAddr) && (!treasuryAddr || r.signer !== treasuryAddr)) {
            mintCount++;
            mintVolumeRaw += info.tier === "premium" ? PREM_MINT_MICROS : STD_MINT_MICROS;
          }
        }
      }
    }
    actionMixEntries = [...actionMix.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    holders = [...holderMap.values()].sort((a, b) => b.total - a.total || a.owner.localeCompare(b.owner));
  }

  // Secondary Market & Auctions analytics
  const openFixedDomains = [];
  const openFixedSubs = [];
  const openFixedCoupons = [];
  let liveAuctions = 0;
  let queuedAuctions = 0;
  let settledAuctions = 0;
  let totalAuctionBids = 0;
  let highestBidRaw = 0n;
  const completedSales = [];
  const buyers = new Map();
  const sellers = new Map();
  const dailyVol = new Map(); // YYYY-MM-DD -> { day, volMicros, count }

  const bumpTrader = (map, addr, micros, name) => {
    if (!addr) return;
    uniqueUsers.add(addr);
    let rec = map.get(addr);
    if (!rec) {
      rec = { addr, volumeRaw: 0n, count: 0, topRaw: 0n, topName: "" };
      map.set(addr, rec);
    }
    rec.volumeRaw += micros;
    rec.count++;
    if (micros > rec.topRaw) {
      rec.topRaw = micros;
      rec.topName = name || "";
    }
  };

  for (const item of market) {
    if (!item) continue;
    if (item.seller) uniqueUsers.add(item.seller);
    if (item.buyer) uniqueUsers.add(item.buyer);
    if (item.high?.payer) uniqueUsers.add(item.high.payer);
    const name = String(item.name || "");
    const info = classifyName(name);

    if (item.status === "OPEN") {
      const h = holderMap.get(item.seller);
      if (h) h.listings++;
      if (item.kind === "auction") {
        if (item.high?.amount) {
          liveAuctions++;
          const hb = poaToMicros(item.high.amount);
          if (hb > highestBidRaw) highestBidRaw = hb;
        } else {
          queuedAuctions++;
        }
      } else {
        const p = poaToMicros(item.price);
        if (p > 0n) {
          const row = { name, priceRaw: p, seller: item.seller, info };
          if (info.category === "coupon") openFixedCoupons.push(row);
          else if (info.isSub) openFixedSubs.push(row);
          else openFixedDomains.push(row);
        }
      }
    } else if (item.status === "COMPLETE" || item.status === "SETTLED" || item.status === "SOLD" || item.status === "SETTLING") {
      const amtRaw = poaToMicros(item.settledPrice || item.high?.amount || item.price);
      if (amtRaw > 0n) {
        const buyer = item.buyer || item.high?.payer || "";
        const tsMs = Number(item.settledAt || item.closes || item.updatedAt || item.endsAt || item.createdAt || 0);
        const normalizedMs = tsMs > 0 && tsMs < 1e12 ? tsMs * 1000 : tsMs;
        const kind = item.kind === "auction" ? "Auction" : info.category === "coupon" ? "Coupon" : info.isSub ? "Subdomain" : "Fixed";
        if (item.kind === "auction") {
          settledAuctions++;
          const bidEvents = Array.isArray(item.history) ? item.history.filter((ev) => ev?.type === "bid").length : 0;
          totalAuctionBids += bidEvents || Number(item.bidCount || item.bidders?.length || (item.high ? 1 : 0));
          if (amtRaw > highestBidRaw) highestBidRaw = amtRaw;
        }
        completedSales.push({ name, kind, amountRaw: amtRaw, buyer, seller: item.seller || "", timeMs: normalizedMs });
        bumpTrader(buyers, buyer, amtRaw, name);
        bumpTrader(sellers, item.seller, amtRaw, name);
        if (normalizedMs > 0) {
          const day = fmtDate(normalizedMs);
          let b = dailyVol.get(day);
          if (!b) {
            b = { day, volMicros: 0n, count: 0 };
            dailyVol.set(day, b);
          }
          b.volMicros += amtRaw;
          b.count++;
        }
      }
    }
  }

  // Open subdomain mint programs
  const openSubOffers = subnames
    .filter((s) => s && s.status === "OPEN")
    .map((s) => ({
      parent: s.parent,
      priceRaw: poaToMicros(s.price),
      seller: s.seller || "",
      minted: parentCounts.get(s.parent) || 0,
    }))
    .sort((a, b) => (a.priceRaw < b.priceRaw ? -1 : a.priceRaw > b.priceRaw ? 1 : b.minted - a.minted));
  const openSubOfferMap = new Map(openSubOffers.map((o) => [o.parent, o]));

  const marketVolumeRaw = completedSales.reduce((acc, s) => acc + s.amountRaw, 0n);
  const totalVolumeRaw = marketVolumeRaw + mintVolumeRaw;
  const avgSaleRaw = completedSales.length ? marketVolumeRaw / BigInt(completedSales.length) : 0n;
  const medianSaleRaw = medianBig(completedSales.map((s) => s.amountRaw));
  completedSales.sort((a, b) => (b.amountRaw > a.amountRaw ? 1 : b.amountRaw < a.amountRaw ? -1 : b.timeMs - a.timeMs));
  const topSale = completedSales[0] || null;

  openFixedDomains.sort((a, b) => (a.priceRaw < b.priceRaw ? -1 : a.priceRaw > b.priceRaw ? 1 : 0));
  openFixedSubs.sort((a, b) => (a.priceRaw < b.priceRaw ? -1 : a.priceRaw > b.priceRaw ? 1 : 0));
  openFixedCoupons.sort((a, b) => (a.priceRaw < b.priceRaw ? -1 : a.priceRaw > b.priceRaw ? 1 : 0));

  const domainFloorRaw = openFixedDomains[0]?.priceRaw ?? null;
  const subPrices = [...openFixedSubs.map((x) => x.priceRaw), ...openSubOffers.map((x) => x.priceRaw)].filter((x) => x > 0n);
  subPrices.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const subFloorRaw = subPrices[0] ?? null;

  // Active listings price histogram
  const allOpenFixed = [...openFixedDomains, ...openFixedSubs, ...openFixedCoupons];
  const priceBuckets = [
    { label: "< 100 POA", count: 0 },
    { label: "100 – 249 POA", count: 0 },
    { label: "250 – 499 POA", count: 0 },
    { label: "500 – 999 POA", count: 0 },
    { label: "1,000 – 4,999 POA", count: 0 },
    { label: "5,000+ POA", count: 0 },
  ];
  for (const l of allOpenFixed) {
    const poa = Number(l.priceRaw / POA_SCALE);
    if (poa < 100) priceBuckets[0].count++;
    else if (poa < 250) priceBuckets[1].count++;
    else if (poa < 500) priceBuckets[2].count++;
    else if (poa < 1000) priceBuckets[3].count++;
    else if (poa < 5000) priceBuckets[4].count++;
    else priceBuckets[5].count++;
  }

  // Holders decentralization metrics
  const uniqueHoldersCount = isPreAgg ? Number(stats.uniqueHolders || holders.length) : holders.length;
  let gini;
  let nakamoto50;
  let top1Share;
  let top5Share;
  let top10Share;
  let avgPerHolder;
  let medianPerHolder;
  let holderTiers;
  if (isPreAgg) {
    gini = Number(stats.gini || 0);
    nakamoto50 = Number(stats.nakamoto50 || 0);
    top1Share = Number(stats.top1Share || 0);
    top5Share = Number(stats.top5Share || 0);
    top10Share = Number(stats.top10Share || 0);
    avgPerHolder = Number(stats.avgPerHolder || 0);
    medianPerHolder = Number(stats.medianPerHolder || 0);
    holderTiers = Array.isArray(stats.holderTiers) ? stats.holderTiers : [];
  } else {
    gini = computeGini(holders.map((h) => h.total));
    let cum = 0;
    nakamoto50 = 0;
    for (const h of holders) {
      cum += h.total;
      nakamoto50++;
      if (cum >= totalActive * 0.5) break;
    }
    const sumTop = (k) => holders.slice(0, k).reduce((acc, h) => acc + h.total, 0);
    top1Share = sumTop(1);
    top5Share = sumTop(5);
    top10Share = sumTop(10);
    avgPerHolder = holders.length ? totalActive / holders.length : 0;
    medianPerHolder = medianNum(holders.map((h) => h.total));
    holderTiers = [
      { label: "1 domain", count: 0 },
      { label: "2 – 5 domains", count: 0 },
      { label: "6 – 20 domains", count: 0 },
      { label: "21 – 100 domains", count: 0 },
      { label: "100+ domains (whales)", count: 0 },
    ];
    for (const h of holders) {
      if (h.total === 1) holderTiers[0].count++;
      else if (h.total <= 5) holderTiers[1].count++;
      else if (h.total <= 20) holderTiers[2].count++;
      else if (h.total <= 100) holderTiers[3].count++;
      else holderTiers[4].count++;
    }
  }

  // Filter time-series arrays by selected range
  const filterSeries = (rows) => {
    const sorted = [...rows].sort((a, b) => a.day.localeCompare(b.day));
    if (rangeDays === "all" || !sorted.length) return sorted;
    const days = Number(rangeDays);
    const cutoff = fmtDate(Date.now() - days * 86_400_000);
    const sub = sorted.filter((r) => r.day >= cutoff);
    return sub.length ? sub : sorted.slice(-Math.max(1, days));
  };

  const mintSeries = filterSeries(dailyMintsMap.values());
  const volSeries = filterSeries(dailyVol.values());

  const topParents = [...parentCounts.entries()]
    .map(([parent, count]) => ({ parent, count, offer: openSubOfferMap.get(parent) || null }))
    .sort((a, b) => b.count - a.count || a.parent.localeCompare(b.parent))
    .slice(0, 20);

  const treasuryTotalRaw =
    treasury?.total ? poaToMicros(treasury.total)
    : treasury?.totalPoa ? poaToMicros(treasury.totalPoa)
    : treasury?.totalMicros ? BigInt(treasury.totalMicros)
    : null;
  const treasuryWallets = Array.isArray(treasury?.wallets)
    ? treasury.wallets
    : [
        ...(treasury?.treasury?.address ? [{ label: "Domains Treasury Wallet", address: treasury.treasury.address, balancePoa: treasury.treasury.balance }] : []),
        ...(treasury?.escrow?.address ? [{ label: "POA Escrow Wallet", address: treasury.escrow.address, balancePoa: treasury.escrow.balance }] : []),
      ];

  return {
    isLive,
    isPreAgg,
    sequence,
    stateHash,
    capturedAt,
    primaryNames,
    totalActive,
    rootCount,
    subCount,
    activeCoupons: Number.isFinite(couponsSummary?.activeCouponsOnRegistry) ? couponsSummary.activeCouponsOnRegistry : activeCoupons,
    redeemedCoupons: Number.isFinite(couponsSummary?.redeemedCouponsOnRegistry) ? couponsSummary.redeemedCouponsOnRegistry : retiredCouponsCount,
    couponsSummary,
    marketComplete,
    marketTotal,
    marketLoaded: market.length,
    marketSeq,
    uniqueHolders: uniqueHoldersCount,
    uniqueUsers: isPreAgg ? Number(stats.uniqueUsers || uniqueHoldersCount) : uniqueUsers.size,
    totalVolumeRaw,
    marketVolumeRaw,
    mintVolumeRaw,
    mintCount,
    completedSalesCount: completedSales.length,
    avgSaleRaw,
    medianSaleRaw,
    topSale,
    domainFloorRaw,
    subFloorRaw,
    openFixedDomainsCount: openFixedDomains.length,
    openFixedSubsCount: openFixedSubs.length,
    openFixedCouponsCount: openFixedCoupons.length,
    openFixedTotalCount: allOpenFixed.length,
    liveAuctions,
    queuedAuctions,
    settledAuctions,
    avgAuctionBids: settledAuctions ? totalAuctionBids / settledAuctions : 0,
    highestBidRaw,
    openSubOffers,
    catCounts,
    lenBuckets,
    actionMix: actionMixEntries,
    mintSeries,
    volSeries,
    topParents,
    priceBuckets,
    topSales: completedSales.slice(0, 15),
    topBuyers: [...buyers.values()].sort((a, b) => (b.volumeRaw > a.volumeRaw ? 1 : -1)).slice(0, 12),
    topSellers: [...sellers.values()].sort((a, b) => (b.volumeRaw > a.volumeRaw ? 1 : -1)).slice(0, 12),
    gini,
    nakamoto50,
    top1Share,
    top5Share,
    top10Share,
    avgPerHolder,
    medianPerHolder,
    holderTiers,
    topHolders: holders.slice(0, 25),
    profileStats,
    treasuryTotalRaw,
    treasuryWallets,
    networkHealthy: escrowCaps ? Boolean(escrowCaps.enabled && !escrowCaps.paused && !escrowCaps.held) : (net ? !net.hold : null),
  };
}

function renderKpiCard(container, { label, value, sub, tone, linkName }) {
  const card = mk("article", null, "kpi-card");
  if (tone) card.dataset.tone = tone;
  card.append(mk("p", label, "kpi-label"));
  const valP = mk("p", null, "kpi-val");
  if (linkName) {
    const a = mk("a", value);
    a.href = `${EXPLORER}/d/${encodeURIComponent(linkName)}`;
    a.rel = "noreferrer";
    valP.append(a);
  } else {
    valP.textContent = String(value);
  }
  card.append(valP);
  if (sub) card.append(mk("p", sub, "kpi-sub"));
  container.append(card);
}

function renderHbars(container, rows, colorHex) {
  container.replaceChildren();
  const maxVal = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length || rows.every((r) => !r.value)) {
    container.append(mk("p", "No data available in current snapshot.", "empty-note"));
    return;
  }
  for (const r of rows) {
    const wrap = mk("div", null, "hbar-row");
    const meta = mk("div", null, "hbar-meta");
    meta.append(mk("span", r.label, "hbar-label"));
    meta.append(mk("span", r.display ?? fmtInt(r.value), "hbar-val"));
    const track = mk("div", null, "hbar-track");
    const fill = mk("div", null, "hbar-fill");
    fill.style.width = `${Math.max(r.value > 0 ? 2 : 0, (r.value / maxVal) * 100).toFixed(1)}%`;
    fill.style.background = r.color || colorHex || "#52e3a8";
    track.append(fill);
    wrap.append(meta, track);
    container.append(wrap);
  }
}

function renderStackedMintChart(wrap, hoverEl, series) {
  wrap.replaceChildren();
  if (!series.length) {
    wrap.append(mk("p", "Daily mint timestamps require live registry receipts (currently viewing static archive snapshot).", "empty-note"));
    hoverEl.textContent = "";
    return;
  }
  const W = 560;
  const H = 220;
  const pad = { l: 42, r: 16, t: 16, b: 30 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const maxY = Math.max(1, ...series.map((d) => d.total));
  let running = 0;
  const cumPoints = series.map((d) => {
    running += d.total;
    return running;
  });
  const maxCum = Math.max(1, running);

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "svg-chart", role: "img", "aria-label": "Daily registrations stacked bar chart" });

  // Gridlines
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (plotH * i) / 4;
    const v = Math.round(maxY * (1 - i / 4));
    svg.append(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, stroke: "#1f3444", "stroke-width": 1 }));
    const lbl = svgEl("text", { x: pad.l - 6, y: y + 4, fill: "#8eb0c4", "font-size": 10, "text-anchor": "end" });
    lbl.textContent = String(v);
    svg.append(lbl);
  }

  const slot = plotW / series.length;
  const barW = Math.max(3, Math.min(28, slot * 0.72));
  const segs = [
    ["roots", "#38d9f0"],
    ["emoji", "#fbbf24"],
    ["subs", "#52e3a8"],
    ["coupons", "#a78bfa"],
  ];

  // Bars
  series.forEach((d, idx) => {
    const x = pad.l + idx * slot + (slot - barW) / 2;
    let yCursor = pad.t + plotH;
    for (const [key, color] of segs) {
      const val = d[key] || 0;
      if (!val) continue;
      const h = (val / maxY) * plotH;
      yCursor -= h;
      svg.append(svgEl("rect", { x: x.toFixed(1), y: yCursor.toFixed(1), width: barW.toFixed(1), height: Math.max(1, h).toFixed(1), fill: color, rx: 1.5 }));
    }
  });

  // Cumulative line overlay
  if (series.length > 1) {
    const pts = cumPoints.map((c, idx) => {
      const cx = pad.l + idx * slot + slot / 2;
      const cy = pad.t + plotH - (c / maxCum) * plotH;
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    });
    svg.append(svgEl("polyline", { points: pts.join(" "), fill: "none", stroke: "#e7f2f9", "stroke-opacity": 0.45, "stroke-width": 1.6, "stroke-dasharray": "3 3" }));
  }

  // X labels (start, mid, end)
  const labelIndices = [...new Set([0, Math.floor(series.length / 2), series.length - 1])];
  for (const idx of labelIndices) {
    const cx = pad.l + idx * slot + slot / 2;
    const t = svgEl("text", { x: cx.toFixed(1), y: H - 8, fill: "#8eb0c4", "font-size": 10, "text-anchor": idx === 0 ? "start" : idx === series.length - 1 ? "end" : "middle" });
    t.textContent = series[idx].day.slice(5);
    svg.append(t);
  }

  // Interactive hover targets
  series.forEach((d, idx) => {
    const hit = svgEl("rect", { x: (pad.l + idx * slot).toFixed(1), y: pad.t, width: Math.max(4, slot).toFixed(1), height: plotH, class: "chart-bar-hit" });
    const msg = `${d.day}: ${fmtInt(d.total)} minted (${d.roots} roots · ${d.emoji} single-emoji · ${d.subs} subdomains · ${d.coupons} coupons · cumulative ${fmtInt(cumPoints[idx])})`;
    hit.addEventListener("mouseenter", () => { hoverEl.textContent = msg; });
    hit.addEventListener("click", () => { hoverEl.textContent = msg; });
    svg.append(hit);
  });

  wrap.append(svg);
  const last = series[series.length - 1];
  hoverEl.textContent = `Latest (${last.day}): ${fmtInt(last.total)} minted · ${fmtInt(running)} total in window.`;
}

function renderVolumeChart(wrap, hoverEl, series) {
  wrap.replaceChildren();
  if (!series.length) {
    wrap.append(mk("p", "No settled secondary market sales in this timeframe yet.", "empty-note"));
    hoverEl.textContent = "";
    return;
  }
  const W = 560;
  const H = 220;
  const pad = { l: 54, r: 16, t: 16, b: 30 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const vals = series.map((d) => Number(d.volMicros) / 1e6);
  const maxY = Math.max(1, ...vals);
  let running = 0;
  const cum = vals.map((v) => (running += v));
  const maxCum = Math.max(1, running);

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "svg-chart", role: "img", "aria-label": "Daily secondary market POA volume chart" });

  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (plotH * i) / 4;
    const v = Math.round(maxY * (1 - i / 4));
    svg.append(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, stroke: "#1f3444", "stroke-width": 1 }));
    const lbl = svgEl("text", { x: pad.l - 6, y: y + 4, fill: "#8eb0c4", "font-size": 10, "text-anchor": "end" });
    lbl.textContent = v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
    svg.append(lbl);
  }

  const slot = plotW / series.length;
  const barW = Math.max(4, Math.min(30, slot * 0.68));
  series.forEach((d, idx) => {
    const x = pad.l + idx * slot + (slot - barW) / 2;
    const h = (vals[idx] / maxY) * plotH;
    svg.append(svgEl("rect", { x: x.toFixed(1), y: (pad.t + plotH - h).toFixed(1), width: barW.toFixed(1), height: Math.max(2, h).toFixed(1), fill: "#52e3a8", rx: 2 }));
  });

  if (series.length > 1) {
    const pts = cum.map((c, idx) => {
      const cx = pad.l + idx * slot + slot / 2;
      const cy = pad.t + plotH - (c / maxCum) * plotH;
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    });
    svg.append(svgEl("polyline", { points: pts.join(" "), fill: "none", stroke: "#fbbf24", "stroke-width": 2.2 }));
  }

  const labelIndices = [...new Set([0, Math.floor(series.length / 2), series.length - 1])];
  for (const idx of labelIndices) {
    const cx = pad.l + idx * slot + slot / 2;
    const t = svgEl("text", { x: cx.toFixed(1), y: H - 8, fill: "#8eb0c4", "font-size": 10, "text-anchor": idx === 0 ? "start" : idx === series.length - 1 ? "end" : "middle" });
    t.textContent = series[idx].day.slice(5);
    svg.append(t);
  }

  series.forEach((d, idx) => {
    const hit = svgEl("rect", { x: (pad.l + idx * slot).toFixed(1), y: pad.t, width: Math.max(4, slot).toFixed(1), height: plotH, class: "chart-bar-hit" });
    const msg = `${d.day}: ${fmtPoa(d.volMicros)} across ${fmtInt(d.count)} ${d.count === 1 ? "sale" : "sales"} · cumulative ${Math.round(cum[idx]).toLocaleString("en-US")} POA`;
    hit.addEventListener("mouseenter", () => { hoverEl.textContent = msg; });
    hit.addEventListener("click", () => { hoverEl.textContent = msg; });
    svg.append(hit);
  });

  wrap.append(svg);
  hoverEl.textContent = `Window total: ${Math.round(running).toLocaleString("en-US")} POA across ${fmtInt(series.reduce((s, d) => s + d.count, 0))} sales.`;
}

function renderDonut(container, slices, total) {
  container.replaceChildren();
  const size = 164;
  const cx = size / 2;
  const cy = size / 2;
  const r = 56;
  const circ = 2 * Math.PI * r;
  const svg = svgEl("svg", { viewBox: `0 0 ${size} ${size}`, width: size, height: size, role: "img", "aria-label": "Domain category breakdown donut chart" });
  svg.append(svgEl("circle", { cx, cy, r, fill: "none", stroke: "#162735", "stroke-width": 22 }));

  let offset = 0;
  for (const sl of slices) {
    if (!sl.value || !total) continue;
    const len = (sl.value / total) * circ;
    svg.append(svgEl("circle", {
      cx, cy, r,
      fill: "none",
      stroke: sl.color,
      "stroke-width": 22,
      "stroke-dasharray": `${len.toFixed(2)} ${(circ - len).toFixed(2)}`,
      "stroke-dashoffset": (-offset).toFixed(2),
      transform: `rotate(-90 ${cx} ${cy})`,
    }));
    offset += len;
  }
  const centerNum = svgEl("text", { x: cx, y: cy + 2, fill: "#e7f2f9", "font-size": 19, "font-weight": 800, "text-anchor": "middle" });
  centerNum.textContent = fmtInt(total);
  const centerSub = svgEl("text", { x: cx, y: cy + 18, fill: "#9db8c9", "font-size": 10, "text-anchor": "middle" });
  centerSub.textContent = "ACTIVE";
  svg.append(centerNum, centerSub);

  const legend = mk("div", null, "donut-legend");
  for (const sl of slices) {
    const row = mk("div", null, "donut-row");
    const left = mk("span", null, "donut-row-left");
    const sw = mk("i", null, "swatch");
    sw.style.background = sl.color;
    left.append(sw, document.createTextNode(sl.label));
    row.append(left, mk("span", `${fmtInt(sl.value)} (${fmtPct(sl.value, total)})`, "donut-row-val"));
    legend.append(row);
  }
  container.append(svg, legend);
}

function renderTable(container, headers, rows, emptyMsg) {
  container.replaceChildren();
  if (!rows.length) {
    container.append(mk("p", emptyMsg || "No rows available.", "empty-note"));
    return;
  }
  const table = mk("table", null, "stats-table");
  const thead = mk("thead");
  const htr = mk("tr");
  for (const h of headers) htr.append(mk("th", h.label, h.num ? "num" : ""));
  thead.append(htr);
  const tbody = mk("tbody");
  for (const r of rows) {
    const tr = mk("tr");
    r.forEach((cell, idx) => {
      const td = mk("td", null, headers[idx]?.num ? "num" : "");
      if (cell instanceof Node) td.append(cell);
      else td.textContent = String(cell ?? "—");
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(thead, tbody);
  container.append(table);
}

function renderDashboard(data) {
  const pill = el("sourcePill");
  if (pill) {
    pill.textContent = data.isLive ? "🟢 Live from poadomains.link" : "📦 Verified GitHub Snapshot";
    pill.dataset.mode = data.isLive ? "live" : "archive";
    pill.title = data.isPreAgg ? "Loaded via lightweight /v1/stats aggregate" : data.isLive ? "Loaded via full /v1/state snapshot" : "Loaded from static GitHub Pages snapshot";
  }
  el("seqPill").textContent = `Seq #${fmtInt(data.sequence)}`;
  el("treasuryPill").textContent = data.treasuryTotalRaw !== null ? `Treasury: ${fmtPoa(data.treasuryTotalRaw)}` : "Treasury: —";
  el("updatedPill").textContent = data.capturedAt ? `Updated: ${fmtDateTime(data.capturedAt)}` : "Updated: —";
  el("overviewNote").textContent = data.isLive
    ? `Computed live from ${fmtInt(data.totalActive)} active deeds, ${fmtInt(data.completedSalesCount)} completed market sales, and ${fmtInt(data.openFixedTotalCount + data.liveAuctions + data.queuedAuctions)} active market listings.` +
      (data.marketComplete ? "" : ` (⚠️ Market snapshot partial: loaded ${fmtInt(data.marketLoaded)} of ${fmtInt(data.marketTotal)} rows — retrying automatically.)`)
    : `Live endpoint unavailable — showing verified GitHub Pages archive snapshot (${fmtInt(data.totalActive)} active deeds across ${fmtInt(data.uniqueHolders)} holders). Auto-retrying live registry every 60s.`;

  // 1. Executive KPI grid (12 metrics)
  const kpi = el("kpiGrid");
  kpi.replaceChildren();
  renderKpiCard(kpi, { label: "Total POA Volume", value: fmtPoa(data.totalVolumeRaw), sub: `${fmtPoa(data.mintVolumeRaw)} mints (${fmtInt(data.mintCount)}) · ${fmtPoa(data.marketVolumeRaw)} market`, tone: "emerald" });
  renderKpiCard(kpi, { label: "Secondary Market", value: fmtPoa(data.marketVolumeRaw), sub: `${fmtInt(data.completedSalesCount)} completed resales & auctions`, tone: "emerald" });
  renderKpiCard(kpi, { label: "Avg / Median Sale", value: data.completedSalesCount ? fmtPoa(data.avgSaleRaw) : "—", sub: data.completedSalesCount ? `Median: ${fmtPoa(data.medianSaleRaw)}` : "No completed sales yet" });
  renderKpiCard(kpi, { label: "All-Time Top Sale", value: data.topSale ? fmtPoa(data.topSale.amountRaw) : "—", sub: data.topSale ? `${data.topSale.name.toUpperCase()} (${data.topSale.kind})` : "—", linkName: data.topSale?.name || null, tone: "amber" });
  renderKpiCard(kpi, { label: "Domain / Sub Floor", value: data.domainFloorRaw !== null ? fmtPoa(data.domainFloorRaw) : "—", sub: data.subFloorRaw !== null ? `Subdomain floor: ${fmtPoa(data.subFloorRaw)}` : "No active subdomain offers" });
  renderKpiCard(kpi, { label: "Active Permanent Names", value: fmtInt(data.totalActive), sub: `${fmtInt(data.rootCount)} roots · ${fmtInt(data.subCount)} subdomains` });
  renderKpiCard(kpi, { label: "Unique Holders / Users", value: `${fmtInt(data.uniqueHolders)} / ${fmtInt(data.uniqueUsers)}`, sub: `Current holders vs total buyers, sellers & bidders` });
  renderKpiCard(kpi, { label: "Listed / Live Auctions", value: `${fmtInt(data.openFixedTotalCount)} / ${fmtInt(data.liveAuctions)}`, sub: `${fmtInt(data.queuedAuctions)} queued · ${fmtInt(data.openFixedDomainsCount)} domains · ${fmtInt(data.openFixedSubsCount)} subs` });
  renderKpiCard(kpi, { label: "Open Subdomain Programs", value: fmtInt(data.openSubOffers.length), sub: data.openSubOffers[0] ? `Lowest mint: ${fmtPoa(data.openSubOffers[0].priceRaw)} (*.${data.openSubOffers[0].parent})` : "No open *.parent programs", tone: "emerald" });
  renderKpiCard(kpi, { label: "Profile / Avatar Adoption", value: fmtPct(data.profileStats.withProfile, data.totalActive), sub: `${fmtInt(data.profileStats.withProfile)} profiles · ${fmtInt(data.profileStats.withImage)} avatars · ${fmtInt(data.profileStats.withPrimary)} Main`, tone: "violet" });
  renderKpiCard(kpi, { label: "Domain Coupons", value: `${fmtInt(data.activeCoupons)} active`, sub: `${fmtInt(data.redeemedCoupons)} redeemed (${fmtPct(data.redeemedCoupons, data.activeCoupons + data.redeemedCoupons)} rate)` });
  renderKpiCard(kpi, { label: "Domains Treasury", value: data.treasuryTotalRaw !== null ? fmtPoa(data.treasuryTotalRaw) : "—", sub: data.networkHealthy === true ? "POA finality healthy" : data.networkHealthy === false ? "Checkout safety hold active" : "Read-only public balance" });

  // 2. Time-series SVG charts
  renderStackedMintChart(el("mintChartWrap"), el("mintChartHover"), data.mintSeries);
  renderVolumeChart(el("volChartWrap"), el("volChartHover"), data.volSeries);

  // 3. Taxonomy, lengths, action mix
  renderDonut(el("categoryChartWrap"), [
    { label: "Word roots", value: data.catCounts.word, color: "#38d9f0" },
    { label: "Subdomains", value: data.catCounts.subdomain, color: "#52e3a8" },
    { label: "Single emoji", value: data.catCounts["single-emoji"], color: "#fbbf24" },
    { label: "Domain coupons", value: data.catCounts.coupon, color: "#a78bfa" },
    { label: "Multi-emoji", value: data.catCounts["multi-emoji"], color: "#fb7185" },
    { label: "Numbers", value: data.catCounts.number, color: "#60a5fa" },
    { label: "Hybrid", value: data.catCounts.hybrid, color: "#94a3b8" },
  ], data.totalActive);

  renderHbars(el("lengthChartWrap"), Object.entries(data.lenBuckets).map(([k, v]) => ({
    label: k === "1" ? "1 grapheme" : `${k} graphemes`,
    value: v,
    display: `${fmtInt(v)} (${fmtPct(v, data.rootCount)})`,
    color: "#38d9f0",
  })));

  renderHbars(el("actionMixWrap"), data.actionMix.map(([act, count]) => ({
    label: act,
    value: count,
    display: fmtInt(count),
    color: "#a78bfa",
  })));

  // 4. Subdomains ecosystem
  renderTable(
    el("topParentsWrap"),
    [
      { label: "#" },
      { label: "Parent" },
      { label: "Subdomains", num: true },
      { label: "Share", num: true },
      { label: "Mint Program", num: true },
    ],
    data.topParents.map((p, i) => [
      i + 1,
      domainLink(p.parent),
      fmtInt(p.count),
      fmtPct(p.count, data.subCount),
      p.offer ? mk("span", fmtPoa(p.offer.priceRaw), "tag-mini emerald") : mk("span", "Closed", "tag-mini"),
    ]),
    "No subdomains minted yet.",
  );

  renderTable(
    el("openSubOffersWrap"),
    [
      { label: "Pattern" },
      { label: "Mint Price", num: true },
      { label: "Minted", num: true },
      { label: "Owner" },
    ],
    data.openSubOffers.slice(0, 20).map((o) => [
      domainLink(o.parent),
      fmtPoa(o.priceRaw),
      fmtInt(o.minted),
      o.seller ? ownerLink(o.seller, data.primaryNames) : "—",
    ]),
    "No open subdomain mint programs right now.",
  );

  // 5. Market depth, auctions, top sales, traders
  const aucGrid = el("auctionSummaryGrid");
  aucGrid.replaceChildren();
  renderKpiCard(aucGrid, { label: "Live Auctions", value: fmtInt(data.liveAuctions), sub: "Active 3h bidding clock", tone: "amber" });
  renderKpiCard(aucGrid, { label: "Queued Auctions", value: fmtInt(data.queuedAuctions), sub: "Timer starts on 1st bid" });
  renderKpiCard(aucGrid, { label: "Settled Auctions", value: fmtInt(data.settledAuctions), sub: `Avg ${data.avgAuctionBids.toFixed(1)} bids / auction` });
  renderKpiCard(aucGrid, { label: "Highest Auction Bid", value: data.highestBidRaw > 0n ? fmtPoa(data.highestBidRaw) : "—", sub: "Across live & settled auctions", tone: "amber" });

  renderHbars(el("priceHistWrap"), data.priceBuckets.map((b) => ({
    label: b.label,
    value: b.count,
    display: `${fmtInt(b.count)} (${fmtPct(b.count, data.openFixedTotalCount)})`,
    color: "#52e3a8",
  })));

  renderTable(
    el("topSalesWrap"),
    [
      { label: "#" },
      { label: "Domain" },
      { label: "Type" },
      { label: "Price", num: true },
      { label: "Buyer" },
      { label: "Date" },
    ],
    data.topSales.map((s, i) => [
      i + 1,
      domainLink(s.name),
      mk("span", s.kind, `tag-mini ${s.kind === "Auction" ? "amber" : "emerald"}`),
      fmtPoa(s.amountRaw),
      s.buyer ? ownerLink(s.buyer, data.primaryNames) : "—",
      fmtDate(s.timeMs),
    ]),
    "No completed secondary market sales yet.",
  );

  renderTable(
    el("topBuyersWrap"),
    [{ label: "#" }, { label: "Buyer" }, { label: "Volume", num: true }, { label: "Purchases", num: true }, { label: "Top Buy" }],
    data.topBuyers.map((b, i) => [i + 1, ownerLink(b.addr, data.primaryNames), fmtPoa(b.volumeRaw), fmtInt(b.count), b.topName ? domainLink(b.topName) : "—"]),
    "No buyer volume recorded yet.",
  );

  renderTable(
    el("topSellersWrap"),
    [{ label: "#" }, { label: "Seller" }, { label: "Volume", num: true }, { label: "Sales", num: true }, { label: "Top Sale" }],
    data.topSellers.map((s, i) => [i + 1, ownerLink(s.addr, data.primaryNames), fmtPoa(s.volumeRaw), fmtInt(s.count), s.topName ? domainLink(s.topName) : "—"]),
    "No seller volume recorded yet.",
  );

  // 6. Holders decentralization
  const decent = el("decentGrid");
  decent.replaceChildren();
  renderKpiCard(decent, { label: "Gini Coefficient", value: data.gini.toFixed(3), sub: "0 = perfectly even · 1 = concentrated" });
  renderKpiCard(decent, { label: "50% Supply Count", value: fmtInt(data.nakamoto50), sub: "Minimum holders owning ≥50% of names" });
  renderKpiCard(decent, { label: "Top 1 / Top 5 / Top 10", value: `${fmtPct(data.top1Share, data.totalActive)} / ${fmtPct(data.top5Share, data.totalActive)} / ${fmtPct(data.top10Share, data.totalActive)}`, sub: "Share of all active permanent deeds" });
  renderKpiCard(decent, { label: "Avg / Median per Holder", value: `${data.avgPerHolder.toFixed(2)} / ${data.medianPerHolder}`, sub: `Across ${fmtInt(data.uniqueHolders)} unique holders` });

  renderHbars(el("holderTiersWrap"), data.holderTiers.map((t) => ({
    label: t.label,
    value: t.count,
    display: `${fmtInt(t.count)} (${fmtPct(t.count, data.uniqueHolders)})`,
    color: "#38d9f0",
  })));

  renderTable(
    el("topHoldersWrap"),
    [{ label: "#" }, { label: "Holder" }, { label: "Total", num: true }, { label: "Roots", num: true }, { label: "Subs", num: true }, { label: "Share", num: true }, { label: "Profiles", num: true }],
    data.topHolders.map((h, i) => [
      i + 1,
      ownerLink(h.owner, data.primaryNames),
      fmtInt(h.total),
      fmtInt(h.roots),
      fmtInt(h.subs),
      fmtPct(h.total, data.totalActive),
      fmtInt(h.profiles),
    ]),
    "No holders found.",
  );

  // 7. Profiles & Coupons / Treasury
  const ps = data.profileStats;
  renderHbars(el("profileBarsWrap"), [
    { label: "Custom Profile (v1 schema)", value: ps.withProfile, display: `${fmtInt(ps.withProfile)} (${fmtPct(ps.withProfile, data.totalActive)})`, color: "#a78bfa" },
    { label: "Custom Bio / Description", value: ps.withBio, display: `${fmtInt(ps.withBio)} (${fmtPct(ps.withBio, data.totalActive)})`, color: "#38d9f0" },
    { label: "Avatar Image Set", value: ps.withImage, display: `${fmtInt(ps.withImage)} (${fmtPct(ps.withImage, data.totalActive)})`, color: "#52e3a8" },
    { label: "Linked Wallet (POA / BTC / ETH)", value: ps.withWallets, display: `${fmtInt(ps.withWallets)} (${fmtPct(ps.withWallets, data.totalActive)})`, color: "#fbbf24" },
    { label: "Main (Primary) Domains", value: ps.withPrimary, display: `${fmtInt(ps.withPrimary)} (${fmtPct(ps.withPrimary, data.uniqueHolders)} of holders)`, color: "#60a5fa" },
    { label: "Custom Key-Value Records", value: ps.withRecords, display: `${fmtInt(ps.withRecords)} (${fmtPct(ps.withRecords, data.totalActive)})`, color: "#fb7185" },
  ]);

  const cs = data.couponsSummary;
  const ctRows = [
    ["Total Coupons Issued", fmtInt(Number.isFinite(cs?.totalMinted) ? cs.totalMinted : data.activeCoupons + data.redeemedCoupons)],
    ["Unredeemed Coupons Active", fmtInt(data.activeCoupons)],
    ["Redeemed Coupons", `${fmtInt(data.redeemedCoupons)} (${fmtPct(data.redeemedCoupons, data.activeCoupons + data.redeemedCoupons)})`],
    ...(Number.isFinite(cs?.pendingMint) ? [["Coupons Pending Mint", fmtInt(cs.pendingMint)]] : []),
    ...(Number.isFinite(cs?.totalMinersTracked) ? [[`Qualified Miners (Epoch ${cs.closedThroughEpoch ?? "—"})`, `${fmtInt(cs.totalQualified ?? 0)} / ${fmtInt(cs.totalMinersTracked)} tracked`]] : []),
    ["Coupons Currently Listed", fmtInt(data.openFixedCouponsCount)],
    ["Total Metadata Revisions", `${fmtInt(ps.totalMetaVersions)} (max ${fmtInt(ps.maxMetaVersions)} on one name)`],
    ["Treasury Combined Balance", data.treasuryTotalRaw !== null ? fmtPoa(data.treasuryTotalRaw) : "—"],
  ];
  for (const w of data.treasuryWallets.slice(0, 4)) {
    ctRows.push([w.label || shortAddr(w.address), w.balancePoa ? fmtPoa(w.balancePoa) : fmtPoa(w.balanceMicros || 0)]);
  }
  renderTable(el("couponTreasuryWrap"), [{ label: "Metric" }, { label: "Value", num: true }], ctRows);
}

function rerender() {
  appState.computed = buildAnalytics(appState.rawLive, appState.rawArchive, appState.rangeDays);
  renderDashboard(appState.computed);
}

async function fetchAllMarket() {
  const byId = new Map();
  let cursor = null;
  let total = null;
  let sequence = null;
  let counts = null;
  let complete = false;
  let sawAny = false;
  for (let pageIdx = 0; pageIdx < MARKET_MAX_PAGES; pageIdx++) {
    const qs = new URLSearchParams({ limit: String(MARKET_PAGE_LIMIT), sort: "closes", order: "asc" });
    if (cursor) qs.set("cursor", cursor);
    const page = await fetchJson(`${EXPLORER}/v1/escrow/market?${qs.toString()}`, 15000);
    if (!page || !Array.isArray(page.items)) {
      break;
    }
    sawAny = true;
    if (typeof page.total === "number") total = page.total;
    if (typeof page.sequence === "number") sequence = page.sequence;
    if (page.counts && typeof page.counts === "object") counts = page.counts;
    for (const item of page.items) {
      if (item && typeof item.id === "string") byId.set(item.id, item);
      else if (item) byId.set(`idx-${byId.size}`, item);
    }
    if (!page.hasMore || !page.nextCursor || page.items.length === 0) {
      complete = true;
      break;
    }
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  if (!sawAny) return null;
  return { items: [...byId.values()], total: total ?? byId.size, sequence, counts, complete };
}

function setAutoRefreshStatus(text) {
  const node = el("autoRefreshPill");
  if (node) node.textContent = text;
}

async function loadAll({ silent = false } = {}) {
  if (appState.loading) return;
  appState.loading = true;
  const btn = el("refreshStatsBtn");
  if (btn) btn.disabled = true;
  if (!silent || !appState.computed) {
    el("sourcePill").textContent = "⏳ Refreshing live registry data…";
  }

  try {
    const [stats, market, subnames, escrowCaps, treasury, net, couponsSummary] = await Promise.all([
      fetchJson(`${EXPLORER}/v1/stats`, 15000),
      fetchAllMarket(),
      fetchJson(`${EXPLORER}/v1/escrow/subnames`, 15000),
      fetchJson(`${EXPLORER}/v1/escrow/capabilities`, 10000),
      fetchJson(`${EXPLORER}/v1/treasury`, 10000),
      fetchJson(`${EXPLORER}/v1/network-status`, 10000),
      fetchJson(`${EXPLORER}/v1/coupons/summary`, 10000),
    ]);

    const statsOk = Boolean(stats && stats.schema === "poa-domains.stats.v1");
    let state = null;
    if (!statsOk) {
      // Fallback for older backends / local dev without /v1/stats.
      state = await fetchJson(`${EXPLORER}/v1/state`, 30000);
    }

    let manifest = appState.rawArchive?.manifest || null;
    let ownership = appState.rawArchive?.ownership || null;
    const liveOk = statsOk || Boolean(state && (state.state?.names || state.names));
    if (!liveOk) {
      // Only download the 18+ MB static archive when live /v1/stats and /v1/state are unavailable.
      [manifest, ownership] = await Promise.all([
        fetchJson("../registry/manifest.json", 15000),
        fetchJson("../registry/ownership.json", 25000),
      ]);
    }

    const nextMarket =
      market && (market.complete || !appState.rawLive?.market?.complete)
        ? market
        : (appState.rawLive?.market || market || null);
    appState.rawLive = {
      stats: statsOk ? stats : (state ? null : appState.rawLive?.stats || null),
      state: statsOk ? null : (state || appState.rawLive?.state || null),
      market: nextMarket,
      subnames: subnames || appState.rawLive?.subnames || null,
      escrowCaps: escrowCaps || appState.rawLive?.escrowCaps || null,
      treasury: treasury || appState.rawLive?.treasury || null,
      net: net || appState.rawLive?.net || null,
      couponsSummary: couponsSummary || appState.rawLive?.couponsSummary || null,
    };
    appState.rawArchive = { manifest, ownership };
    appState.lastFullLoadAt = Date.now();
    if (nextMarket === market && typeof market?.sequence === "number") appState.lastMarketSeq = market.sequence;
    rerender();
    setAutoRefreshStatus(
      liveOk
        ? `Auto-sync: 60s · checked ${fmtDateTime(appState.lastFullLoadAt).slice(11, 16)} UTC`
        : "Auto-sync: retrying live in 60s",
    );
  } finally {
    appState.loading = false;
    if (btn) btn.disabled = false;
  }
}

async function pollForUpdates() {
  if (appState.loading || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
  const cur = appState.computed;
  if (!cur || !cur.isLive || !cur.marketComplete) {
    await loadAll({ silent: true });
    return;
  }
  const [act, mktHead] = await Promise.all([
    fetchJson(`${EXPLORER}/v1/activity?limit=1`, 8000),
    fetchJson(`${EXPLORER}/v1/escrow/market?limit=1`, 8000),
  ]);
  const seqChanged = typeof act?.sequence === "number" && act.sequence !== cur.sequence;
  const marketChanged =
    (typeof mktHead?.sequence === "number" && appState.lastMarketSeq !== null && mktHead.sequence !== appState.lastMarketSeq) ||
    (typeof mktHead?.total === "number" && mktHead.total !== cur.marketTotal);
  const ageExceeded = Date.now() - appState.lastFullLoadAt >= 5 * 60_000;
  if (seqChanged || marketChanged || ageExceeded) {
    await loadAll({ silent: true });
  } else {
    setAutoRefreshStatus(`Auto-sync: 60s · up to date ${fmtDateTime(Date.now()).slice(11, 16)} UTC`);
  }
}

function exportJson() {
  if (!appState.computed) return;
  const replacer = (_k, v) => (typeof v === "bigint" ? v.toString() : v);
  const blob = new Blob([JSON.stringify(appState.computed, replacer, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `poadomains-stats-seq-${appState.computed.sequence || 0}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

for (const b of document.querySelectorAll(".range-btn")) {
  b.addEventListener("click", () => {
    appState.rangeDays = b.dataset.range || "all";
    for (const x of document.querySelectorAll(".range-btn")) {
      const on = x === b;
      x.classList.toggle("is-active", on);
      x.setAttribute("aria-pressed", on ? "true" : "false");
    }
    if (appState.rawLive || appState.rawArchive) rerender();
  });
}

el("refreshStatsBtn")?.addEventListener("click", () => { void loadAll(); });
el("exportStatsBtn")?.addEventListener("click", exportJson);
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - appState.lastFullLoadAt >= AUTO_POLL_MS) {
      void pollForUpdates();
    }
  });
}
if (typeof globalThis.addEventListener === "function") {
  globalThis.addEventListener("online", () => { void pollForUpdates(); });
}
appState.pollTimer = setInterval(() => { void pollForUpdates(); }, AUTO_POLL_MS);

void loadAll();
