/** Read-only plans and bounded views. These never submit, reserve a nonce or sign. */
import { Engine } from "./engine.js";
import { ACTIONS } from "./actions.js";
import { principal } from "./auth.js";
import { amount, Fault, hash, need } from "./core.js";
import { minimumNext } from "./config.js";
import { normalizeName } from "./names.js";
import { buildMetadataWitness } from "./interface.js";
import { Auction, Offer, canManage } from "./model.js";
import { isTreasuryCouponDeed, POA_MIN_LISTING_PRICE, POA_NEW_NAME_PRICES, poaNewNamePriceDecimal } from "./new-name-prices.js";
import { poaOnlyRegistry } from "./engine.js";

export function readContext(e: Engine) {
  return { observedServerTime:e.observedTime(), registryTime:e.time,
    sequence:e.sequence, stateHash:e.stateHash(), finality:"registry-committed" };
}
export function resourceId(value: string | undefined): string {
  need(typeof value==="string" && /^[a-f0-9]{64}$/.test(value),"RESOURCE_ID"); return value;
}
export function readName(e: Engine, raw: string) {
  let decoded:string; try { decoded=decodeURIComponent(raw); } catch { need(false,"NAME"); }
  const name=normalizeName(decoded!,e.normalizationMode).canonical,s=e.peekState(),entry=s.names[name];
  need(entry,"NOT_FOUND");
  const deed=entry.activeId?s.deeds[entry.activeId]??null:null;
  const auction=entry.auctionId?s.auctions[entry.auctionId]??null:null;
  return {name,entry:structuredClone(entry),deed:deed?structuredClone(deed):null,
    auction:auction?structuredClone(auction):null,ownershipConflict:e.ownershipConflict(name),
    history:e.historyForName(name),...readContext(e)};
}
export function readAuction(e: Engine, raw: string) {
  const auction=e.peekState().auctions[resourceId(raw)]; need(auction,"RESOURCE_NOT_FOUND");
  return {auction:structuredClone(auction),closeEligible:e.closeEligible(auction),...readContext(e)};
}
export function readOffer(e: Engine, raw: string) {
  const s=e.peekState(),offer=s.offers[resourceId(raw)]; need(offer,"RESOURCE_NOT_FOUND");
  const parentDeed=s.deeds[offer.parentId];
  return {offer:structuredClone(offer),parentDeed:parentDeed?structuredClone(parentDeed):undefined,...readContext(e)};
}
/** Cursors bind collection, sequence AND hash; no duplicates across concurrent writes. */
export function readPage(e: Engine, kind:"auctions"|"offers", q:Record<string,string>) {
  need(Object.keys(q).every(k=>k==="limit"||k==="cursor"),"QUERY_NOT_ALLOWED");
  const limitText=q.limit??"50";
  need(/^[1-9][0-9]{0,2}$/.test(limitText)&&Number(limitText)<=100,"PAGE_LIMIT");
  const limit=Number(limitText),s=e.peekState(),stateHash=e.stateHash();
  const values=Object.values(s[kind]).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  let start=0;
  if(q.cursor!==undefined) {
    const parts=q.cursor.split(":");
    need(parts.length===5&&parts[0]==="v1"&&parts[1]===kind&&/^(0|[1-9][0-9]*)$/.test(parts[2]!)&&/^[a-f0-9]{64}$/.test(parts[3]!)&&/^[a-f0-9]{64}$/.test(parts[4]!),"PAGE_CURSOR");
    need(parts[2]===String(s.sequence)&&parts[3]===stateHash,"STALE_CURSOR");
    const at=values.findIndex(x=>x.id===parts[4]); need(at>=0,"PAGE_CURSOR"); start=at+1;
  }
  const items=values.slice(start,start+limit).map(item=>structuredClone(item));
  const nextCursor=start+limit<values.length?`v1:${kind}:${s.sequence}:${stateHash}:${items.at(-1)!.id}`:null;
  return {items,nextCursor,limit,...readContext(e)};
}

export function quote(e: Engine, q:Record<string,string>) {
  need(Object.keys(q).every(k=>["name","action","signer","asset","auctionId","offerId"].includes(k)),"QUERY_NOT_ALLOWED");
  const normalized=normalizeName(q.name,e.normalizationMode),name=normalized.canonical,action=q.action;
  need(typeof action==="string"&&Object.hasOwn(ACTIONS,action),"UNSUPPORTED_ACTION");
  need(!e.admission.permanentOnly||!["renewLease","expireLease"].includes(action),"PERMANENT_OWNERSHIP_ONLY");
  const signer=q.signer===undefined?null:principal(q.signer),s=e.peekState(),now=e.observedTime();
  const entry=s.names[name],deed=entry?.activeId?s.deeds[entry.activeId]:null;
  const conflict=e.ownershipConflict(name),requiredInputs:string[]=[];
  const required=(key:string)=>{requiredInputs.push(key);return null;};
  if(conflict&&["announceAuction","fillChildOffer"].includes(action)) return {
    name,action,asset:q.asset??"POA",available:false,ownershipConflict:conflict,
    owner:null,reserve:null,minimumNextBid:null,price:null,poaPrice:null,fee:null,feeBps:e.config.feeBps,
    feeIncludedInPrice:true,feeChargedNow:false,requiredMaxTotal:null,expectedVersion:null,
    params:null,requiredInputs,blockedBy:"OWNERSHIP_CLASS_TAKEN",requiresSignedPreview:true,...readContext(e)};

  let asset=q.asset??"POA",price:string|null=null,reserve:string|null=null,minimumNextBid:string|null=null;
  let requiredMaxTotal:string|null="0",feeBase="0",feeChargedNow=false;
  let expectedVersion:number|null=null,params:Record<string,any>={};
  const activeDeed=()=>{need(deed&&!deed.retired,"DEED_NOT_FOUND");return deed;};
  const identity=()=>{const d=activeDeed();expectedVersion=d.version;return {name,expectedDeedId:d.id,expectedVersion:d.version};};
  const auction=():Auction=>{
    const a=s.auctions[q.auctionId===undefined?entry?.auctionId??"":resourceId(q.auctionId)];
    need(a&&a.name===name,"AUCTION_NOT_FOUND"); need(a.status==="live"||action==="withdrawRefund","AUCTION_CLOSED");
    asset=a.asset;expectedVersion=a.version;return a;
  };
  const offer=():Offer=>{
    let candidates=Object.values(s.offers).filter(o=>{
      const d=s.deeds[o.parentId]; if(!d)return false;
      const matches=action==="fillChildOffer"?o.kind==="child"&&name.includes(".")&&name.slice(name.indexOf(".")+1)===d.name:d.name===name;
      return matches && (action!=="buyFixed"||o.kind==="resale");
    });
    if(q.offerId!==undefined)candidates=candidates.filter(o=>o.id===resourceId(q.offerId));
    else candidates=candidates.filter(o=>!o.cancelled&&o.uses<o.maxUses&&now<o.validUntil);
    need(candidates.length>0,"OFFER_NOT_FOUND");need(candidates.length===1,"QUOTE_AMBIGUOUS");
    const o=candidates[0]!;need(!o.cancelled&&o.uses<o.maxUses,"OFFER_CLOSED");
    if(action!=="cancelOffer") {
      need(now<o.validUntil,"OFFER_EXPIRED");const d=s.deeds[o.parentId]!;
      need(s.names[d.name]?.activeId===d.id&&d.owner===o.owner&&d.ownerVersion===o.ownerVersion&&d.encumbranceVersion===o.encumbranceVersion&&(o.kind==="child"||d.version===o.deedVersion),"STALE_OFFER");
      need(canManage(d,now),"LEASE_INACTIVE");need(!d.lock,"TITLE_LOCKED");
    }
    asset=o.asset;expectedVersion=o.version;return o;
  };
  switch(action) {
    case "announceAuction": {
      need(!name.includes("."),"ROOT_ONLY");need(!conflict,"OWNERSHIP_CLASS_TAKEN");
      need(!e.config.reserved.includes(name),"RESERVED_NAME");need(!entry?.auctionId,"NAME_RESERVED");
      const policy=e.config.assets[asset];need(policy,"ASSET");
      if(deed) {params=identity();reserve=required("reserve");}
      else {expectedVersion=0;reserve=normalized.tier==="premium"?policy.premiumReserve:policy.standardReserve;params={name,expectedDeedId:null,expectedVersion:0};}
      params={...params,asset,reserve,openAt:0,metadata:deed?structuredClone(deed.metadata.at(-1)):buildMetadataWitness(name)};
      break;
    }
    case "bid": {
      const a=auction();reserve=a.reserve;minimumNextBid=a.high?minimumNext(amount(a.high.amount),e.config.increment).toString():a.reserve;
      requiredMaxTotal=minimumNextBid;feeBase=minimumNextBid;
      params={auctionId:a.id,expectedVersion:a.version,asset,amount:minimumNextBid,beneficiary:signer??required("beneficiary")};break;
    }
    case "finalize": case "closeNoBid": case "cancelAuction": {
      const a=auction();params={auctionId:a.id,expectedVersion:a.version};
      if(action==="finalize") {feeBase=a.high?.amount??"0";feeChargedNow=true;}break;
    }
    case "withdrawRefund": {
      const a=auction();const c=signer?s.credits[hash("refund-key/v1",[a.id,asset,signer])]:undefined;
      need(c&&amount(c.amount)>0n,"NO_REFUND");expectedVersion=c.version;
      params={auctionId:a.id,asset,expectedVersion:c.version,amount:c.amount};break;
    }
    case "createChildOffer": {
      const d=activeDeed();need(!d.parentId,"ROOT_ONLY");expectedVersion=d.ownerVersion;
      params={parent:name,parentDeedId:d.id,expectedOwnerVersion:d.ownerVersion,asset,price:required("price"),validUntil:required("validUntil"),rights:{kind:"permanent"},labels:required("labels"),maxUses:required("maxUses")};break;
    }
    case "fillChildOffer": {
      const o=offer(),label=name.split(".")[0]!;need(!deed&&!entry?.auctionId,"NAME_TAKEN");need(!conflict,"OWNERSHIP_CLASS_TAKEN");
      need(!o.labels||o.labels.includes(label),"LABEL_NOT_OFFERED");
      need(!e.admission.permanentOnly||o.rights?.kind==="permanent","PERMANENT_OWNERSHIP_ONLY");
      price=o.price;requiredMaxTotal=price;feeBase=price;feeChargedNow=true;
      params={offerId:o.id,expectedVersion:o.version,expectedGeneration:(entry?.generation??0)+1,label,asset,amount:price,metadata:buildMetadataWitness(name,o.rights!,o.parentId)};break;
    }
    case "buyFixed": {
      const o=offer();price=o.price;requiredMaxTotal=price;feeBase=price;feeChargedNow=true;
      params={offerId:o.id,expectedVersion:o.version,asset,amount:price};break;
    }
    case "cancelOffer": {const o=offer();params={offerId:o.id,expectedVersion:o.version};break;}
    case "sellFixed":params={...identity(),asset:"POA",price:required("price"),validUntil:required("validUntil")};asset="POA";break;
    case "transfer":params={...identity(),recipient:required("recipient")};break;
    case "setRecords":params={...identity(),records:required("records")};break;
    case "setMetadata":params={...identity(),metadata:required("metadata")};break;
    case "setPrimaryName":params=identity();break;
    case "revokeChild": {
      params=identity();need(deed!.parentId,"NOT_CHILD_HOLDER");params.parentOwnerVersion=s.deeds[deed!.parentId]!.ownerVersion;break;
    }
    case "redeemCoupon": {
      const d=activeDeed();need(isTreasuryCouponDeed(d,s,e.config.treasury),"NOT_COUPON");
      expectedVersion=d.version;
      params={couponName:name,expectedCouponDeedId:d.id,expectedCouponVersion:d.version,targetName:required("targetName"),expectedTargetVersion:0,expectedTargetDeedId:null,metadata:required("metadata")};
      break;
    }
    // Only legacy replay/test engines admit lease actions. Production remains permanent-only.
    case "renewLease": {
      params=identity();need(deed!.rights.kind==="lease","PERMANENT_DEED");const r=deed!.rights;asset=r.settlementAsset;
      const fixed=r.renewal.kind==="guaranteed"?r.renewal:null;
      price=fixed?.price??null;requiredMaxTotal=price;feeBase=price??"0";feeChargedNow=true;
      params={...params,asset,amount:price??required("amount"),termSeconds:fixed?.termSeconds??required("termSeconds")};break;
    }
    case "expireLease":params=identity();break;
  }
  need(e.config.assets[asset],"ASSET");
  need(q.asset===undefined||q.asset===asset,"ASSET");
  const fee=requiredMaxTotal===null?null:(amount(feeBase)*BigInt(e.config.feeBps)/10000n).toString();
  const available=!deed&&!entry?.auctionId&&!conflict&&!e.config.reserved.includes(name);
  const poaPrice=available&&normalized.labels.length===1?poaNewNamePriceDecimal(normalized.tier==="premium"?"premium":"standard"):null;
  return {name,action,asset,available,
    ownershipConflict:conflict,owner:deed?.owner??null,reserve,minimumNextBid,price,poaPrice,fee,
    feeBps:e.config.feeBps,feeIncludedInPrice:true,feeChargedNow,requiredMaxTotal,expectedVersion,params,requiredInputs,blockedBy:null,
    // A quote is a plan, not permission: balance, signatures, time and co-signers still need preview.
    requiresSignedPreview:true,...readContext(e)};
}

export interface LiveQuoteEscrowCapabilities {
  enabled: boolean;
  paused: boolean;
  held: boolean;
  holdReason: string | null;
  networkFreshnessHeld?: boolean;
  address: string | null;
  newNameCheckout: {
    status: "on" | "off";
    prices: {
      standard: string;
      premium: string;
      micros: { standard: string; premium: string };
    };
  };
  subnameSales: {
    status: "on" | "off";
    minPrice: string;
  };
}

export interface LiveQuoteMarketItem {
  id: string;
  name: string;
  seller: string;
  kind: "auction" | "fixed";
  price: string;
  minimumNextBid: string;
  status: string;
  closes: number;
  window: number;
  quiet: number;
  awaitingFirstBid: boolean;
  autoSettle: boolean;
  high: { payer: string; amount: string } | null;
}

export interface LiveQuoteSubnameOffer {
  id: string;
  parent: string;
  parentDeedId: string;
  ownerVersion: number;
  seller: string;
  price: string;
  status: string;
}

export interface LiveQuoteContext {
  escrowCapabilities: LiveQuoteEscrowCapabilities;
  marketItems?: LiveQuoteMarketItem[];
  subnameOffers?: LiveQuoteSubnameOffer[];
  networkHold?: boolean;
  networkHoldReason?: string | null;
  nowMs?: number;
}

export interface ParsedLiveQuoteTarget {
  name: string;
  parent: string | null;
  isRoot: boolean;
  tier: "standard" | "premium" | "subname";
}

function poaDecimalToMicros(value: string): string {
  const m = /^([0-9]+)(?:\.([0-9]{1,6}))?$/.exec(value.trim());
  if (!m) return "0";
  const whole = BigInt(m[1]!);
  const frac = BigInt((m[2] ?? "").padEnd(6, "0"));
  return (whole * 1_000_000n + frac).toString();
}

export function parseLiveQuoteTarget(e: Engine, q: Record<string, string>): ParsedLiveQuoteTarget {
  need(Object.keys(q).every((k) => k === "name" || k === "parent"), "QUERY_NOT_ALLOWED");
  const rawName = typeof q.name === "string" ? q.name.trim() : "";
  if (!rawName) throw new Fault("NAME_INVALID");
  const hasParent = q.parent !== undefined;
  let fullRaw = rawName;
  if (hasParent) {
    const rawParent = typeof q.parent === "string" ? q.parent.trim() : "";
    if (!rawParent) throw new Fault("NAME_INVALID");
    let parentNorm: ReturnType<typeof normalizeName>;
    try {
      parentNorm = normalizeName(rawParent, e.normalizationMode);
    } catch {
      throw new Fault("NAME_INVALID");
    }
    if (parentNorm.labels.length !== 1) throw new Fault("NAME_INVALID");
    const stripped = rawName.startsWith("poa:") ? rawName.slice(4) : rawName;
    if (stripped.includes(".")) {
      let combinedNorm: ReturnType<typeof normalizeName>;
      try {
        combinedNorm = normalizeName(rawName, e.normalizationMode);
      } catch {
        throw new Fault("NAME_INVALID");
      }
      if (combinedNorm.labels.length !== 2 || combinedNorm.labels[1]!.canonical !== parentNorm.canonical) {
        throw new Fault("NAME_INVALID");
      }
      return {
        name: combinedNorm.canonical,
        parent: parentNorm.canonical,
        isRoot: false,
        tier: "subname",
      };
    }
    fullRaw = `${stripped}.${parentNorm.canonical}`;
  }
  let normalized: ReturnType<typeof normalizeName>;
  try {
    normalized = normalizeName(fullRaw, e.normalizationMode);
  } catch {
    throw new Fault("NAME_INVALID");
  }
  const isRoot = normalized.labels.length === 1;
  return {
    name: normalized.canonical,
    parent: isRoot ? null : normalized.labels[1]!.canonical,
    isRoot,
    tier: isRoot ? (normalized.tier === "premium" ? "premium" : "standard") : "subname",
  };
}

function defaultLiveEscrowCapabilities(e: Engine): LiveQuoteEscrowCapabilities {
  const prod = poaOnlyRegistry(e.registryId);
  return {
    enabled: !prod,
    paused: prod,
    held: prod,
    holdReason: prod ? "POA payments not open" : null,
    address: null,
    newNameCheckout: {
      status: prod ? "off" : "on",
      prices: POA_NEW_NAME_PRICES,
    },
    subnameSales: {
      status: prod ? "off" : "on",
      minPrice: POA_MIN_LISTING_PRICE,
    },
  };
}

export function buildLivePriceQuote(
  e: Engine,
  q: Record<string, string>,
  live?: LiveQuoteContext,
): { status: number; body: Record<string, unknown> } {
  const target = parseLiveQuoteTarget(e, q);
  const ctx = readContext(e);
  const s = e.peekState();
  const nowMs = live?.nowMs ?? Date.now();
  const caps = live?.escrowCapabilities ?? defaultLiveEscrowCapabilities(e);
  const isNetworkHold = Boolean(live?.networkHold || caps.networkFreshnessHeld);
  const checkout = {
    capabilities: "/v1/escrow/capabilities",
    command: "/v1/escrow/command",
    enabled: caps.enabled,
    paused: caps.paused,
    held: caps.held || Boolean(live?.networkHold),
    holdReason: live?.networkHold ? (live.networkHoldReason ?? "PoA network reads are currently held") : caps.holdReason,
    newNameCheckout: caps.newNameCheckout.status,
    subnameSales: caps.subnameSales.status,
  };

  if (isNetworkHold) {
    return {
      status: 503,
      body: {
        code: "NETWORK_HOLD",
        ...(checkout.holdReason ? { holdReason: checkout.holdReason } : {}),
        name: target.name,
        parent: target.parent,
        kind: target.isRoot ? "root" : "child",
        tier: target.tier,
        available: false,
        purchasable: false,
        pricePoa: null,
        poaPrice: null,
        priceMicros: null,
        currency: "POA",
        priceSource: null,
        checkoutEnabled: false,
        owner: null,
        ownershipConflict: null,
        reserved: false,
        listing: null,
        auction: null,
        subnameOffer: null,
        escrowAddress: caps.address,
        checkout,
        ...ctx,
      },
    };
  }

  const entry = s.names[target.name];
  const rawDeed = entry?.activeId ? s.deeds[entry.activeId] : null;
  const deed = rawDeed && !rawDeed.retired ? rawDeed : null;
  const conflict = e.ownershipConflict(target.name);
  const reserved = target.isRoot && e.config.reserved.includes(target.name);
  const escrowOperational = caps.enabled && !caps.paused && !caps.held;
  const marketItems = live?.marketItems ?? [];
  const subOffers = live?.subnameOffers ?? [];

  const openFixedOf = (lookupName: string) =>
    marketItems.find((item) => item.name === lookupName && item.kind === "fixed" && item.status === "OPEN" && item.high === null) ?? null;
  const openAuctionOf = (lookupName: string) =>
    marketItems.find(
      (item) =>
        item.name === lookupName &&
        item.kind !== "fixed" &&
        item.status === "OPEN" &&
        (item.awaitingFirstBid || !item.closes || nowMs < item.closes),
    ) ?? null;
  const formatListing = (item: LiveQuoteMarketItem) => ({
    id: item.id,
    seller: item.seller,
    pricePoa: item.price,
    priceMicros: poaDecimalToMicros(item.price),
    status: item.status,
    autoSettle: item.autoSettle,
  });
  const formatAuction = (item: LiveQuoteMarketItem) => ({
    id: item.id,
    seller: item.seller,
    reservePoa: item.price,
    minimumNextBidPoa: item.minimumNextBid,
    high: item.high,
    status: item.status,
    awaitingFirstBid: item.awaitingFirstBid,
    closes: item.closes,
    window: item.window,
    quiet: item.quiet,
    autoSettle: item.autoSettle,
  });
  const formatSubOffer = (offer: LiveQuoteSubnameOffer) => ({
    id: offer.id,
    parent: offer.parent,
    parentDeedId: offer.parentDeedId,
    ownerVersion: offer.ownerVersion,
    seller: offer.seller,
    pricePoa: offer.price,
    priceMicros: poaDecimalToMicros(offer.price),
    status: offer.status,
  });
  const pauseReason = () =>
    caps.holdReason ??
    (caps.paused ? "POA payments paused" : !caps.enabled ? "POA payments not open" : "POA checkout temporarily unavailable");

  // 1. Taken / reserved / conflicting domain
  if (deed || entry?.auctionId || conflict || reserved) {
    const openFixed = deed ? openFixedOf(target.name) : null;
    const openAuction = deed ? openAuctionOf(target.name) : null;
    if (openFixed) {
      const pricePoa = openFixed.price;
      const priceMicros = poaDecimalToMicros(pricePoa);
      const listing = formatListing(openFixed);
      const body = {
        name: target.name,
        parent: target.parent,
        kind: target.isRoot ? "root" : "child",
        tier: target.tier,
        available: false,
        purchasable: escrowOperational,
        pricePoa,
        poaPrice: pricePoa,
        priceMicros,
        currency: "POA",
        priceSource: "listing",
        checkoutEnabled: escrowOperational,
        owner: deed!.owner,
        ownershipConflict: conflict,
        reserved,
        listing,
        auction: null,
        subnameOffer: null,
        escrowAddress: caps.address,
        checkout,
        ...ctx,
      };
      return escrowOperational
        ? { status: 200, body }
        : { status: 503, body: { code: "CHECKOUT_PAUSED", pauseReason: pauseReason(), ...body } };
    }
    if (openAuction) {
      const pricePoa = openAuction.minimumNextBid;
      const priceMicros = poaDecimalToMicros(pricePoa);
      const auction = formatAuction(openAuction);
      const body = {
        name: target.name,
        parent: target.parent,
        kind: target.isRoot ? "root" : "child",
        tier: target.tier,
        available: false,
        purchasable: escrowOperational,
        pricePoa,
        poaPrice: pricePoa,
        priceMicros,
        currency: "POA",
        priceSource: "auction",
        checkoutEnabled: escrowOperational,
        owner: deed!.owner,
        ownershipConflict: conflict,
        reserved,
        listing: null,
        auction,
        subnameOffer: null,
        escrowAddress: caps.address,
        checkout,
        ...ctx,
      };
      return escrowOperational
        ? { status: 200, body }
        : { status: 503, body: { code: "CHECKOUT_PAUSED", pauseReason: pauseReason(), ...body } };
    }

    const conflictFixed = conflict ? openFixedOf(conflict) : null;
    const conflictAuction = conflict ? openAuctionOf(conflict) : null;
    const rootSub = target.isRoot && deed
      ? subOffers.find((offer) => offer.parent === target.name && offer.status === "OPEN") ?? null
      : null;
    const message = reserved
      ? "This domain is reserved and cannot be registered."
      : conflict
        ? `This emoji ownership class is already held under ${conflict}.`
        : "This domain is already registered and has no open listing or auction.";
    return {
      status: 409,
      body: {
        code: "NAME_TAKEN",
        message,
        name: target.name,
        parent: target.parent,
        kind: target.isRoot ? "root" : "child",
        tier: target.tier,
        available: false,
        purchasable: false,
        pricePoa: null,
        poaPrice: null,
        priceMicros: null,
        currency: "POA",
        priceSource: null,
        checkoutEnabled: escrowOperational,
        owner: deed?.owner ?? null,
        ownershipConflict: conflict,
        reserved,
        listing: conflictFixed ? formatListing(conflictFixed) : null,
        auction: conflictAuction ? formatAuction(conflictAuction) : null,
        subnameOffer: rootSub ? formatSubOffer(rootSub) : null,
        escrowAddress: caps.address,
        checkout,
        ...ctx,
      },
    };
  }

  // 2. Available new root domain (priced from the exact same source as GET /v1/escrow/capabilities)
  if (target.isRoot) {
    const tierKey = target.tier === "premium" ? "premium" : "standard";
    const pricePoa = caps.newNameCheckout.prices[tierKey];
    const priceMicros = caps.newNameCheckout.prices.micros[tierKey];
    const checkoutEnabled = escrowOperational && caps.newNameCheckout.status === "on";
    const body = {
      name: target.name,
      parent: null,
      kind: "root",
      tier: tierKey,
      available: true,
      purchasable: checkoutEnabled,
      pricePoa,
      poaPrice: pricePoa,
      priceMicros,
      currency: "POA",
      priceSource: "treasury",
      checkoutEnabled,
      owner: null,
      ownershipConflict: null,
      reserved: false,
      listing: null,
      auction: null,
      subnameOffer: null,
      escrowAddress: caps.address,
      checkout,
      ...ctx,
    };
    return checkoutEnabled
      ? { status: 200, body }
      : {
          status: 503,
          body: {
            code: "CHECKOUT_PAUSED",
            pauseReason: caps.newNameCheckout.status !== "on" ? "POA new-name checkout is currently off" : pauseReason(),
            ...body,
          },
        };
  }

  // 3. Available new subname (priced from the parent's open POA subname offer)
  const parentEntry = s.names[target.parent!];
  const rawParentDeed = parentEntry?.activeId ? s.deeds[parentEntry.activeId] : null;
  const activeParent = rawParentDeed && !rawParentDeed.retired && !rawParentDeed.parentId ? rawParentDeed : null;
  const openSub = activeParent
    ? subOffers.find((offer) => offer.parent === target.parent && offer.status === "OPEN") ?? null
    : null;
  if (!openSub) {
    return {
      status: 404,
      body: {
        code: "OFFER_NOT_FOUND",
        message: activeParent
          ? "No open subname offer is currently available for this parent domain."
          : "Parent domain is not registered or has no open subname offer.",
        name: target.name,
        parent: target.parent,
        kind: "child",
        tier: "subname",
        available: false,
        purchasable: false,
        pricePoa: null,
        poaPrice: null,
        priceMicros: null,
        currency: "POA",
        priceSource: null,
        checkoutEnabled: escrowOperational && caps.subnameSales.status === "on",
        owner: null,
        ownershipConflict: null,
        reserved: false,
        listing: null,
        auction: null,
        subnameOffer: null,
        escrowAddress: caps.address,
        checkout,
        ...ctx,
      },
    };
  }
  const pricePoa = openSub.price;
  const priceMicros = poaDecimalToMicros(pricePoa);
  const subnameOffer = formatSubOffer(openSub);
  const checkoutEnabled = escrowOperational && caps.subnameSales.status === "on";
  const body = {
    name: target.name,
    parent: target.parent,
    kind: "child",
    tier: "subname",
    available: true,
    purchasable: checkoutEnabled,
    pricePoa,
    poaPrice: pricePoa,
    priceMicros,
    currency: "POA",
    priceSource: "subname_offer",
    checkoutEnabled,
    owner: null,
    ownershipConflict: null,
    reserved: false,
    listing: null,
    auction: null,
    subnameOffer,
    escrowAddress: caps.address,
    checkout,
    ...ctx,
  };
  return checkoutEnabled
    ? { status: 200, body }
    : {
        status: 503,
        body: {
          code: "CHECKOUT_PAUSED",
          pauseReason: caps.subnameSales.status !== "on" ? "POA subname sales are currently off" : pauseReason(),
          ...body,
        },
      };
}
