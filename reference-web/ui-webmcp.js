import { ui } from "./ui-state.js?v=c6e8c046b187";
import { activeSubdomainOffer, registeredSubdomainsOf } from "./ui-core.js?v=c6e8c046b187";
import { addToCart } from "./ui-cart.js?v=c6e8c046b187";
import {
  activePoaFixedListings,
  findOpenPoaAuctionByName,
  inspectName,
  minimumNextBid,
  partitionPoaAuctions,
  poaMinimumNextBid,
  poaOnlyMode,
  poaShort,
  publicNameUnavailable,
  rootAuctionPolicy,
} from "./shared.js?v=c6e8c046b187";

function nowMs() {
  return ui.escrowMarketServerTime || Date.now();
}

export function checkDomainAvailability(rawName) {
  const query = typeof rawName === "string" ? rawName.trim() : "";
  if (!query) return { ok: false, error: "Provide a non-empty domain name." };
  if (!ui.cap || !ui.latestState) return { ok: false, error: "Registry state is not loaded yet." };
  let info;
  try {
    info = inspectName(query, ui.cap.emojiManifest);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid domain name." };
  }
  const name = info.canonical;
  if (publicNameUnavailable(name, ui.cap)) {
    return {
      ok: true,
      name,
      status: "unavailable",
      available: false,
      withheld: true,
      note: "PUBLIC_RECORD_WITHHELD: unavailable and reserved.",
    };
  }
  const state = ui.latestState;
  const entry = state.names[name];
  const deed = entry?.activeId ? state.deeds[entry.activeId] : null;
  const activeDeed = deed && !deed.retired ? deed : null;
  const poa = poaOnlyMode(ui.cap);
  const market = ui.escrowMarket || [];
  const t = nowMs();
  if (activeDeed) {
    const fixed = poa ? activePoaFixedListings(market, t).find((x) => x.name === name) : null;
    const auction = poa ? findOpenPoaAuctionByName(market, name, t) : null;
    const subOffer = info.isRoot ? activeSubdomainOffer(name, state) : null;
    const subdomains = info.isRoot
      ? registeredSubdomainsOf(name, state).map((s) => ({ name: s.name, sale: s.sale ? s.sale.shortLabel : null }))
      : [];
    return {
      ok: true,
      name,
      status: fixed ? "listed" : auction ? "auction" : "owned",
      available: false,
      isRoot: info.isRoot,
      tier: info.tier,
      owner: activeDeed.owner,
      market: fixed
        ? { kind: "fixed", id: fixed.id, pricePoa: poaShort(fixed.price) }
        : auction
          ? { kind: "auction", id: auction.id, minNextBidPoa: poaShort(poaMinimumNextBid(auction)) }
          : null,
      subnameOffer: subOffer ? { priceText: subOffer.priceText } : null,
      subdomains,
      url: "/d/" + encodeURIComponent(name),
    };
  }
  if (!poa) {
    const live = Object.values(state.auctions ?? {}).find((a) => a && a.name === name && a.status === "live");
    if (live) {
      return {
        ok: true,
        name,
        status: "auction",
        available: false,
        isRoot: info.isRoot,
        tier: info.tier,
        market: { kind: "auction", id: live.id, minNextBid: live.high ? minimumNextBid(live.high.amount, ui.cap.increment) : live.reserve },
        url: "/d/" + encodeURIComponent(name),
      };
    }
  }
  if (ui.reservedSet?.has(name)) {
    return { ok: true, name, status: "reserved", available: false, isRoot: info.isRoot, tier: info.tier };
  }
  if (!info.isRoot) {
    const dot = name.indexOf(".");
    const parent = name.slice(dot + 1);
    const offer = activeSubdomainOffer(parent, state);
    return {
      ok: true,
      name,
      status: offer ? "child-offer" : "unminted-child",
      available: Boolean(offer),
      isRoot: false,
      parent,
      priceText: offer ? offer.priceText : null,
    };
  }
  const pricePoa = info.tier === "premium" ? "1000" : "100";
  return {
    ok: true,
    name,
    status: "available",
    available: true,
    isRoot: true,
    tier: info.tier,
    pricePoa,
    url: "/d/" + encodeURIComponent(name),
  };
}

export function listActiveAuctions() {
  if (!ui.cap || !ui.latestState) return { ok: false, error: "Registry state is not loaded yet." };
  if (poaOnlyMode(ui.cap)) {
    const parts = partitionPoaAuctions(ui.escrowMarket ?? [], nowMs());
    const mapItem = (a) => ({
      id: a.id,
      name: a.name,
      status: a.status,
      awaitingFirstBid: Boolean(a.awaitingFirstBid),
      currentOrReservePoa: poaShort(a.high?.amount ?? a.price),
      minNextBidPoa: poaShort(poaMinimumNextBid(a)),
      closesAtMs: a.closes || 0,
      url: "/d/" + encodeURIComponent(a.name),
    });
    return {
      ok: true,
      currency: "POA",
      current: parts.current.map(mapItem),
      upcoming: parts.upcoming.map(mapItem),
    };
  }
  const live = Object.values(ui.latestState.auctions ?? {})
    .filter((a) => a && a.status === "live")
    .map((a) => ({
      id: a.id,
      name: a.name,
      status: a.status,
      currentOrReserve: a.high?.amount ?? a.reserve,
      asset: a.asset,
      url: "/d/" + encodeURIComponent(a.name),
    }));
  return { ok: true, currency: "units", current: live, upcoming: [] };
}

export function listDomainsForSale() {
  if (!ui.cap || !ui.latestState) return { ok: false, error: "Registry state is not loaded yet." };
  if (poaOnlyMode(ui.cap)) {
    const fixed = activePoaFixedListings(ui.escrowMarket ?? [], nowMs()).map((item) => ({
      id: item.id,
      name: item.name,
      pricePoa: poaShort(item.price),
      seller: item.seller,
      url: "/d/" + encodeURIComponent(item.name),
    }));
    const subnameOffers = (Array.isArray(ui.escrowSubnames) ? ui.escrowSubnames : [])
      .filter((s) => s && s.status === "OPEN" && typeof s.parent === "string")
      .map((s) => ({
        id: s.id,
        parent: s.parent,
        pricePoa: poaShort(s.price),
        url: "/d/" + encodeURIComponent(s.parent),
      }));
    return { ok: true, currency: "POA", domains: fixed, subnameOffers };
  }
  const offers = Object.values(ui.latestState.offers ?? {})
    .filter((o) => o && !o.cancelled && o.uses < o.maxUses && ui.latestState.time < o.validUntil)
    .map((o) => ({ id: o.id, kind: o.kind, price: o.price, asset: o.asset }));
  return { ok: true, currency: "units", domains: offers, subnameOffers: [] };
}

export function addDomainToPlanningCart(rawName, addItem = addToCart) {
  const check = checkDomainAvailability(rawName);
  if (!check.ok) return { ok: false, added: false, error: check.error };
  const name = check.name;
  const poa = poaOnlyMode(ui.cap);
  try {
    if (check.status === "available" && check.isRoot) {
      if (poa) {
        addItem({ name, action: "poaCheckout" });
      } else {
        const info = inspectName(name, ui.cap.emojiManifest);
        const { reserve } = rootAuctionPolicy(ui.cap, info);
        addItem({ name, action: "announceAuction+bid", amount: reserve });
      }
    } else if (check.status === "listed" && check.market && poa) {
      addItem({ name, action: "poaBuy", auctionId: check.market.id });
    } else if (check.status === "auction" && check.market && poa) {
      const auction = findOpenPoaAuctionByName(ui.escrowMarket || [], name, nowMs());
      addItem({ name, action: "poaBid", auctionId: check.market.id, amount: poaMinimumNextBid(auction) });
    } else if (!poa && check.status === "auction" && check.market) {
      addItem({ name, action: "bid", auctionId: check.market.id, amount: check.market.minNextBid });
    } else {
      return { ok: false, added: false, error: `Domain ${name} is ${check.status} and cannot be added to the planning cart.` };
    }
  } catch (err) {
    return { ok: false, added: false, error: err instanceof Error ? err.message : "Could not add domain to planning cart." };
  }
  return {
    ok: true,
    added: true,
    unsignedPlanningOnly: true,
    name,
    cartCount: ui.cart.length,
    note: "Added to unsigned browser planning cart only. No payment or signature was sent.",
  };
}

export function webMcpToolDefinitions(options = {}) {
  const addItem = typeof options.addItem === "function" ? options.addItem : addToCart;
  return [
    {
      name: "check_domain_availability",
      description:
        "Check whether a PoA domain or subdomain is available, owned, listed for sale, or in auction, including POA pricing and existing subdomains. Read-only.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Domain name or subdomain to check (e.g., alpha or shop.alpha)." } },
        required: ["name"],
      },
      annotations: { readOnlyHint: true },
      execute: async ({ name } = {}) => checkDomainAvailability(name),
    },
    {
      name: "list_active_auctions",
      description: "List current live and upcoming POA domain auctions on PoA Domains. Read-only.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: async () => listActiveAuctions(),
    },
    {
      name: "list_domains_for_sale",
      description: "List domains currently offered for fixed-price POA sale and open root subdomain listings. Read-only.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: async () => listDomainsForSale(),
    },
    {
      name: "add_domain_to_planning_cart",
      description:
        "Add an available, listed, or auctioned domain to the unsigned browser planning cart. Never signs, submits transactions, or spends POA.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Domain name to add to the unsigned planning cart." } },
        required: ["name"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      execute: async ({ name } = {}) => addDomainToPlanningCart(name, addItem),
    },
  ];
}

export function installWebMcp(
  target = globalThis.document?.modelContext ?? globalThis.navigator?.modelContext,
  options = {},
) {
  if (!target || typeof target.registerTool !== "function") return [];
  const registered = [];
  for (const tool of webMcpToolDefinitions(options)) {
    try {
      target.registerTool(tool);
      registered.push(tool.name);
    } catch {
      /* Ignore duplicate or unsupported tool registrations. */
    }
  }
  return registered;
}
