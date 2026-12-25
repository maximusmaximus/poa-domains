import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {transformSync} from 'esbuild';
import {buildCartItem,editCartAmount,hasPoaSiteActions,isPoaAddress,poascanAddressUrl,resolveDefaultAuctionTab,shortenPoaAddress} from '../reference-web/shared.js';
import {capabilities} from '../dist/src/interface.js';
import {profileEngine} from './fixtures/ui-harness.mjs';
import {auctionState,offerState} from './fixtures/ui-state.mjs';
import {stampAssets} from '../scripts/stamp-assets.mjs';

test('one cart factory derives root, bid, resale and child params from current capabilities/state',()=>{
 for(const profile of ['fixture','mainnet']) {
  const e=profileEngine(profile),cap=capabilities(e),state=e.snapshot();
  for(const name of ['alpha','🚀','🚀🚀']){
   const item=buildCartItem({name,action:'announceAuction+bid'},cap,state);
   assert.equal(item.params.reserve,cap.assets.POA[item.tier==='premium'?'premiumReserve':'standardReserve']);
   assert.equal(item.params.maxBid,item.amount);assert.equal(item.needsReview,false);
   const edited=editCartAmount(item,(BigInt(item.amount)*2n).toString(),cap,state);
   assert.equal(edited.params.reserve,item.params.reserve);assert.equal(edited.params.maxBid,edited.amount);
  }
 }
 const cap=capabilities(profileEngine()),auctions=auctionState(),a=Object.values(auctions.auctions)[0];
 const bid=buildCartItem({name:'alpha',action:'bid',auctionId:a.id},cap,auctions);
 assert.deepEqual(bid.params,{auctionId:a.id,expectedVersion:a.version,asset:'POA',amount:'1101'});
 assert.equal(bid.needsReview,false);
 const resale=offerState(),o=Object.values(resale.offers)[0];
 const buy=buildCartItem({name:'alpha',action:'buyFixed',offerId:o.id},cap,resale);
 assert.deepEqual(buy.params,{offerId:o.id,expectedVersion:o.version,asset:'POA',amount:o.price});assert.equal(buy.needsReview,false);
 o.kind='child';o.labels=['shop'];resale.names['shop.alpha']={generation:2,activeId:null,auctionId:null};
 const child=buildCartItem({name:'shop.alpha',action:'fillChildOffer',offerId:o.id},cap,resale);
 assert.equal(child.params.expectedGeneration,3);assert.equal(child.params.label,'shop');assert.equal(child.params.metadata.document.name,'shop.alpha');assert.equal(child.needsReview,false);
 assert.throws(()=>buildCartItem({name:'alpha',action:'bid',auctionId:'missing'},cap,auctions),/current auction/);
 assert.throws(()=>buildCartItem({name:'alpha',action:'buyFixed',offerId:'missing'},cap,resale),/current offer/);
});

test('UI responsibilities are separate modules, callers cannot duplicate cart params, and graph stamps are stable',()=>{
 const modules=readdirSync('reference-web').filter(n=>n.startsWith('ui-')&&n.endsWith('.js'));
 for(const part of ['router','render','cart','poll','handoff','state'])assert.ok(modules.includes(`ui-${part}.js`));
 const bootstrap=readFileSync('reference-web/app.js','utf8');assert.ok(bootstrap.split('\n').length<250);
 for(const file of modules.filter(n=>n!=='ui-state.js')) {
  const source=readFileSync('reference-web/'+file,'utf8');
  assert.doesNotMatch(source,/addToCart\(\{[^}]*\bparams\s*:/s,file);
  for(const [,target,revision]of source.matchAll(/from\s*["']\.\/([a-z-]+\.js)\?v=([a-f0-9]{12})["']/g)) {
   assert.ok(readdirSync('reference-web').includes(target));
   assert.ok(readFileSync('reference-web/index.html','utf8').includes(`/app.js?v=${revision}`));
  }
 }
 assert.equal(stampAssets().changed,false,'a second stamp must not alter files or cycle hashes');
});

test('escrow unminification preserves the exact reviewed executable program',()=>{
 const source=readFileSync('reference-web/escrow.js','utf8').replace(/\?v=[0-9a-f]{12}/g,'');
 const code=transformSync(source,{loader:'js',minify:true,legalComments:'none'}).code;
 assert.equal(createHash('sha256').update(code).digest('hex'),readFileSync('test/fixtures/escrow-executable.sha256','utf8').trim());
});

test('all UI modules load without booting a browser, and shared copy guards remain fail closed',async()=>{
 const revision=/app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html','utf8'))[1];
 const modules={};for(const file of readdirSync('reference-web').filter(n=>n.startsWith('ui-')&&n.endsWith('.js')))modules[file]=await import(`../reference-web/${file}?v=${revision}`);
 const {ui}=modules['ui-state.js'],cart=modules['ui-cart.js'],core=modules['ui-core.js'];
 const previous={...ui};
 try {
  assert.equal(cart.cartCopyBlocked(),true);
  Object.assign(ui,{refreshing:false,lastLoadedAt:1000000,registryReadFailed:false,cart:[],networkStatus:{level:'online',hold:false}});
  assert.equal(cart.cartCopyBlocked(),false);
  for(const item of [{validationError:'invalid'},{needsReview:true}]){ui.cart=[item];assert.equal(cart.cartCopyBlocked(),true);}
  ui.cart=[];ui.networkStatus.hold=true;assert.equal(cart.cartCopyBlocked(),false);assert.equal(cart.cartPauseState().paused,true);assert.match(cart.cartPauseState().pauseNotice,/CHECKOUT TEMPORARILY PAUSED/);
  assert.match(core.statusLabel('available'),/🟢/);assert.equal(core.statusLabel('owned'),'Owned');assert.equal(core.statusLabel('custom'),'custom');
  ui.details={roles:{buyer:'fixture-public-id'}};assert.equal(core.person('fixture-public-id'),'Demo buyer');assert.match(core.person('other-public-identity'),/…$/);
  const samplePoa='poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  assert.equal(isPoaAddress(samplePoa),true);
  assert.equal(isPoaAddress('poa1j...piRf'),false);
  assert.equal(isPoaAddress('other-public-identity'),false);
  assert.equal(shortenPoaAddress(samplePoa),'poa1j...piRf');
  assert.equal(core.person(samplePoa),'poa1j...piRf');
  ui.demo=true;assert.equal(core.endpointBase(),'http://127.0.0.1:8787');ui.demo=false;ui.base='https://poadomains.link';assert.equal(core.endpointBase(),ui.base);
 }finally{Object.assign(ui,previous);}
});

test('copyText tries Clipboard API, falls back to execCommand inside dialog/body, and falls back to text selection', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const copyMod = await import(`../reference-web/ui-copy.js?v=${revision}`);
 const cartMod = await import(`../reference-web/ui-cart.js?v=${revision}`);
 const stateMod = await import(`../reference-web/ui-state.js?v=${revision}`);
 const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
 const prevDoc = globalThis.document, prevWin = globalThis.window;
 const setNav = (val) => Object.defineProperty(globalThis, 'navigator', { value: val, configurable: true });
 try {
  assert.deepEqual(await copyMod.copyText(''), { ok: false, method: 'empty', selected: false });
  setNav({ clipboard: { writeText: async (v) => { assert.equal(v, 'hello'); } } });
  assert.deepEqual(await copyMod.copyText('hello'), { ok: true, method: 'clipboard', selected: false });

  // Clipboard rejects -> execCommand inside dialog container succeeds and restores focus
  let appendedTo = null, focusedBack = 0, execCalls = 0;
  const dialog = { nodeName: 'DIALOG' };
  const btn = { isConnected: true, focus: () => { focusedBack++; }, closest: () => dialog };
  dialog.append = (node) => { appendedTo = node; };
  globalThis.document = {
   activeElement: btn,
   body: { append: () => { throw Error('should prefer dialog'); } },
   createElement: () => ({
    style: {},
    setAttribute: () => {},
    focus: () => {},
    select: () => {},
    setSelectionRange: () => {},
    remove: () => {},
   }),
   execCommand: (cmd) => { execCalls++; return cmd === 'copy'; },
   createRange: () => ({ selectNodeContents: () => {} }),
  };
  setNav({ clipboard: { writeText: async () => { throw Error('denied'); } } });
  assert.deepEqual(await copyMod.copyText('poa prompt'), { ok: true, method: 'execCommand', selected: false });
  assert.equal(execCalls, 1);
  assert.ok(appendedTo);
  assert.equal(focusedBack, 1);

  // Navigator.clipboard undefined + execCommand false -> manual select fallback
  setNav({});
  let selectedNode = null;
  globalThis.document.execCommand = () => false;
  globalThis.window = {
   getSelection: () => ({ removeAllRanges: () => {}, addRange: (r) => { selectedNode = r; } }),
  };
  const node = { textContent: 'manual' };
  assert.deepEqual(await copyMod.copyText('manual', node), { ok: false, method: 'manual', selected: true });
  assert.ok(selectedNode);

  // flashCopied updates and restores label cleanly
  const flashBtn = { textContent: '📋', title: 'Copy prompt', dataset: {} };
  copyMod.flashCopied(flashBtn);
  assert.equal(flashBtn.textContent, '✅');
  assert.equal(flashBtn.title, 'Copied');
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(flashBtn.textContent, '📋');
  assert.equal(flashBtn.title, 'Copy prompt');

  // renderCurrentCartHandoff handles both poaOnly and standard v2 cart handoff payloads
  const prevUi = { ...stateMod.ui };
  try {
   const { auditedEngine, get } = await import('./fixtures/audited-engine.mjs');
   const eng = auditedEngine();
   const poaCap = get(eng, '/v1/capabilities').data;
   const snap = get(eng, '/v1/state').data;
   const { buildPoaCheckoutHandoff } = await import(`../reference-web/agent-cart.js?v=${revision}`);
   stateMod.ui.cap = poaCap;
   stateMod.ui.handoffData = buildPoaCheckoutHandoff(
    [{ name: 'freshpoaname', action: 'poaCheckout', amount: '100.000000', tier: 'standard' }],
    poaCap,
    'https://poadomains.link',
    snap,
    1000000,
   );
   assert.match(cartMod.renderCurrentCartHandoff(), /poa-domains\.poa-checkout\.v1/);
   stateMod.ui.cap = { poaOnly: { status: 'off' } };
   stateMod.ui.handoffData = {
    schema: 'poa-domains.agent-cart.v2',
    generatedAt: 1000000,
    itemCount: 0,
    spendingCapByAsset: { POA: '0' },
    mcp: { url: 'https://example.invalid/mcp', transport: 'streamable-http' },
    cli: { prepare: 'poa prepare', submit: 'poa submit' },
    byAction: {},
    items: [],
    instructions: ['No items'],
   };
   assert.match(cartMod.renderCurrentCartHandoff(), /poa-domains\.agent-cart\.v2/);
   stateMod.ui.handoffData = null;
   assert.equal(cartMod.renderCurrentCartHandoff(), '');
  } finally {
   Object.assign(stateMod.ui, prevUi);
  }
 } finally {
  if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
  globalThis.document = prevDoc;
  globalThis.window = prevWin;
 }
});

test('router domain avatars, escrow payer autofill, management plans, and address copy helpers work in isolation', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const routerMod = await import(`../reference-web/ui-router.js?v=${revision}`);
 const manageMod = await import(`../reference-web/ui-manage.js?v=${revision}`);
 const copyMod = await import(`../reference-web/ui-copy.js?v=${revision}`);
 const coreMod = await import(`../reference-web/ui-core.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const prevUi = { ...ui };
 const prevDoc = globalThis.document;
 const prevStorage = globalThis.localStorage;
 const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
 const store = new Map();
 const makeEl = (tag) => {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const node = {
   tagName: tag.toUpperCase(),
   children: [],
   get childNodes() { return node.children; },
   dataset: {},
   textContent: '',
   value: '',
   title: '',
   href: '',
   src: '',
   alt: '',
   type: '',
   get className() { return [...classes].join(' '); },
   set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
   classList: {
    add: (...xs) => xs.forEach((x) => classes.add(x)),
    remove: (...xs) => xs.forEach((x) => classes.delete(x)),
    contains: (x) => classes.has(x),
    toggle: (x, on) => { if (on === undefined ? !classes.has(x) : on) classes.add(x); else classes.delete(x); },
   },
   setAttribute: (k, v) => attrs.set(k, String(v)),
   getAttribute: (k) => attrs.get(k) ?? null,
   removeAttribute: (k) => attrs.delete(k),
   hasAttribute: (k) => attrs.has(k),
   focus: () => { node.focused = true; },
   scrollIntoView: () => { node.scrolled = true; },
   querySelector: () => null,
   append: (...xs) => { node.children.push(...xs); },
   replaceChildren: (...xs) => { node.children = [...xs]; },
   remove: () => { node.removed = true; },
   addEventListener: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
   dispatchEvent: (ev) => { for (const fn of listeners.get(ev.type) ?? []) fn(ev); return true; },
   _listeners: listeners,
  };
  return node;
 };
 try {
  const byId = new Map();
  const payerEl = makeEl('input');
  const manageOwnerEl = makeEl('input');
  byId.set('escrowPayer', payerEl);
  byId.set('manageOwner', manageOwnerEl);
  globalThis.document = {
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => makeEl(tag),
   createElementNS: (_ns, tag) => makeEl(tag),
  };
  globalThis.localStorage = {
   getItem: (k) => (store.has(k) ? store.get(k) : null),
   setItem: (k, v) => store.set(k, String(v)),
   removeItem: (k) => store.delete(k),
  };
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', {
   value: { clipboard: { writeText: async (v) => copied.push(v) } },
   configurable: true,
  });

  const ownerA = 'poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  const ownerB = 'poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N';
  const avatarCid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

  ui.knownOwner = ownerA;
  ui.inferredCartOwner = '';
  ui.bidderAddress = '';
  let changes = 0;
  payerEl.addEventListener('change', () => changes++);
  assert.equal(routerMod.resolveKnownPoaAddress(), ownerA);
  assert.equal(routerMod.syncEscrowPayerAddress(), ownerA);
  assert.equal(payerEl.value, ownerA);
  assert.equal(changes, 1);
  payerEl.value = ownerB;
  assert.equal(routerMod.syncEscrowPayerAddress(ownerA), ownerA);
  assert.equal(payerEl.value, ownerB);
  assert.equal(routerMod.syncEscrowPayerAddress(ownerA, { force: true }), ownerA);
  assert.equal(payerEl.value, ownerA);
  assert.equal(changes, 2);

  const deedId = 'a'.repeat(64);
  const childId = 'b'.repeat(64);
  const extDeedId = 'c'.repeat(64);
  ui.latestState = {
   time: 1000,
   names: {
    agent: { name: 'agent', activeId: deedId },
    'sub.agent': { name: 'sub.agent', activeId: childId },
    moon: { name: 'moon', activeId: extDeedId },
   },
   deeds: {
    [deedId]: {
     id: deedId, name: 'agent', parentId: null, owner: ownerA, version: 2, ownerVersion: 1, retired: false,
     rights: { kind: 'permanent' }, rightsHash: 'f'.repeat(64), records: [],
     metadata: [{ cid: avatarCid, document: { schema: 'poa-domains.profile.v1', version: 1, name: 'agent', rightsHash: 'f'.repeat(64), poa: ownerA, btc: null, eth: null, description: 'bio', image: `ipfs://${avatarCid}` } }],
    },
    [childId]: {
     id: childId, name: 'sub.agent', parentId: deedId, owner: ownerB, version: 1, ownerVersion: 1, retired: false,
     rights: { kind: 'permanent' }, rightsHash: 'e'.repeat(64), records: [], metadata: [],
    },
    [extDeedId]: {
     id: extDeedId, name: 'moon', parentId: null, owner: ownerB, version: 2, ownerVersion: 1, retired: false,
     rights: { kind: 'permanent' }, rightsHash: 'd'.repeat(64), records: [],
     metadata: [{ cid: avatarCid, document: { schema: 'poa-domains.profile.v1', version: 1, name: 'moon', rightsHash: 'd'.repeat(64), poa: ownerB, btc: null, eth: null, description: 'moon', image: 'https://pub.r2.dev/moon.png' } }],
    },
   },
   offers: {},
   auctions: {},
  };
  ui.escrowMarket = [];
  assert.equal(routerMod.isRegisteredDomain('agent'), true);
  assert.equal(routerMod.isRegisteredDomain('unregistered'), false);
  assert.equal(routerMod.domainAvatarMediaPath('agent'), `/v1/media/${avatarCid}`);
  assert.equal(routerMod.domainAvatarMediaPath('moon'), '/v1/media/domain/moon');
  assert.equal(routerMod.domainAvatarMediaPath('sub.agent'), null);
  assert.equal(routerMod.domainAvatarMediaPath('unregistered'), null);

  ui.escrowMarket = [{ id: '1'.repeat(64), name: 'agent', kind: 'auction', status: 'OPEN', price: '100.000000', closes: 0, awaitingFirstBid: true }];
  assert.equal(routerMod.domainAvatarMediaPath('agent'), null);
  ui.escrowMarket = [];

  const h = makeEl('h2');
  const { avatar, link } = routerMod.domainHeader(h, 'agent', { size: 'lg', prefix: 'Name: ', suffix: '!' });
  assert.equal(h.classList.contains('domain-heading'), true);
  assert.equal(avatar.classList.contains('domain-header-avatar-lg'), true);
  assert.equal(avatar.classList.contains('has-image'), true);
  assert.equal(link.classList.contains('domain-tile'), true);
  const imgNode = avatar.children.find((c) => c.tagName === 'IMG');
  assert.equal(imgNode.src, `/v1/media/${avatarCid}`);
  imgNode.dispatchEvent({ type: 'error' });
  assert.equal(avatar.classList.contains('has-image'), false);
  assert.equal(imgNode.removed, true);
  const emojiAvatar = routerMod.createDomainAvatar('🚀', { size: 'sm' });
  assert.equal(emojiAvatar.children[0].classList.contains('domain-name'), false);
  assert.equal(emojiAvatar.children[0].textContent, 'R');
  const fireAvatar = routerMod.createDomainAvatar('🔥', { size: 'lg' });
  assert.equal(fireAvatar.children[0].textContent, 'F');
  assert.equal(routerMod.avatarInitial('🍕'), 'P');
  assert.equal(routerMod.avatarInitial('👩‍🦰'), 'W');
  assert.equal(routerMod.avatarInitial('👨‍🚀'), 'M');
  assert.equal(routerMod.avatarInitial('🇺🇸'), 'F');
  assert.equal(routerMod.avatarInitial('1️⃣'), 'K');
  assert.equal(routerMod.avatarInitial('👩‍❤️‍💋‍👨'), 'K');
  assert.equal(routerMod.avatarInitial('👩‍❤️‍👨'), 'C');
  assert.equal(routerMod.avatarInitial('👨‍👩‍👧'), 'F');
  assert.equal(routerMod.avatarInitial('🏃‍➡️'), 'P');
  assert.equal(routerMod.avatarInitial('🏃‍♂️'), 'M');
  assert.equal(routerMod.avatarInitial('🏃‍♀️'), 'W');
  assert.equal(routerMod.avatarInitial('🔥🔥'), 'F');
  const fireWithImg = routerMod.createDomainAvatar('🔥', { size: 'lg', mediaPath: `/v1/media/${avatarCid}` });
  assert.equal(fireWithImg.classList.contains('has-image'), true);
  assert.equal(fireWithImg.children.some((c) => c.tagName === 'IMG'), true);

  assert.equal(manageMod.managedNames(ui.latestState, ownerA).length, 1);
  const childOffer = manageMod.managementPlan('createChildOffer', ui.latestState.deeds[deedId], ui.latestState, ownerA, '50', '24');
  assert.equal(childOffer.action, 'createChildOffer');
  assert.equal(childOffer.params.validUntil, 1000 + 24 * 3600);
  const fixedPlan = manageMod.managementPlan('sellFixed', ui.latestState.deeds[deedId], ui.latestState, ownerA, '200', '48');
  assert.equal(fixedPlan.params.price, '200');
  const revokePlan = manageMod.managementPlan('revokeChild', ui.latestState.deeds[childId], ui.latestState, ownerB, '100', '24');
  assert.deepEqual(revokePlan.coSigners, [ownerA]);
  assert.throws(() => manageMod.managementPlan('sellFixed', ui.latestState.deeds[deedId], ui.latestState, ownerB), /not the active registry holder/);
  assert.throws(() => manageMod.managementPlan('sellFixed', ui.latestState.deeds[deedId], ui.latestState, ownerA, '0'), /whole-number/);
  assert.throws(() => manageMod.managementPlan('createChildOffer', ui.latestState.deeds[childId], ui.latestState, ownerB), /Only a root/);
  assert.throws(() => manageMod.managementPlan('revokeChild', ui.latestState.deeds[deedId], ui.latestState, ownerA), /Only a subdomain/);
  assert.throws(() => manageMod.managementPlan('unknown', ui.latestState.deeds[deedId], ui.latestState, ownerA), /Unsupported/);

  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const pushedUrls = [];
  Object.defineProperty(globalThis, 'location', { value: { pathname: '/d/agent', search: '' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { pushState: (_s, _t, u) => pushedUrls.push(u) }, configurable: true });
  const homeMain = makeEl('main'), domainMain = makeEl('main'), ownerMain = makeEl('main');
  const sectionTabsEl = makeEl('nav');
  const tabFindEl = makeEl('button'), tabEscrowEl = makeEl('button');
  tabFindEl.setAttribute('data-tab', 'find');
  tabEscrowEl.setAttribute('data-tab', 'escrow');
  const searchSecEl = makeEl('section'), handoffSecEl = makeEl('section');
  searchSecEl.setAttribute('data-section', 'find');
  handoffSecEl.setAttribute('data-section', 'handoff');
  const advLinkEl = makeEl('a');
  byId.set('homeMain', homeMain);
  byId.set('domainMain', domainMain);
  byId.set('ownerMain', ownerMain);
  byId.set('sectionTabs', sectionTabsEl);
  byId.set('handoffSection', handoffSecEl);
  byId.set('advancedLink', advLinkEl);
  globalThis.document.querySelectorAll = (sel) => {
   if (sel === '.section-tab') return [tabFindEl, tabEscrowEl];
   if (sel === 'main#homeMain > section[data-section]') return [searchSecEl, handoffSecEl];
   return [];
  };
  ui.route = { kind: 'domain', name: 'agent' };
  ui.lastSearch = '';
  routerMod.openAdvanced();
  assert.equal(ui.route.kind, 'home');
  assert.equal(ui.activeSectionTab, 'handoff');
  assert.equal(homeMain.hidden, false);
  assert.equal(domainMain.hidden, true);
  assert.equal(handoffSecEl.hidden, false);
  assert.equal(searchSecEl.hidden, true);
  assert.equal(tabFindEl.tabIndex, 0);
  assert.equal(tabEscrowEl.tabIndex, -1);
  assert.equal(advLinkEl.getAttribute('aria-current'), 'page');
  assert.equal(advLinkEl.classList.contains('is-active'), true);
  assert.equal(handoffSecEl.focused, true);
  assert.equal(pushedUrls.at(-1), '/?tab=handoff');
  routerMod.setSectionTab('find', false);
  assert.equal(advLinkEl.getAttribute('aria-current'), null);
  assert.equal(advLinkEl.classList.contains('is-active'), false);
  const prevScrollTo = Object.getOwnPropertyDescriptor(globalThis, 'scrollTo');
  const prevDocEl = globalThis.document.documentElement;
  const prevBody = globalThis.document.body;
  const savedLatestState = ui.latestState;
  const scrollCalls = [];
  Object.defineProperty(globalThis, 'scrollTo', { value: (x, y) => scrollCalls.push([x, y]), configurable: true });
  globalThis.document.documentElement = { scrollTop: 480 };
  globalThis.document.body = { scrollTop: 480 };
  ui.latestState = null;
  routerMod.navigateDomain('agent');
  assert.equal(ui.route.kind, 'domain');
  assert.equal(domainMain.hidden, false);
  assert.deepEqual(scrollCalls.at(-1), [0, 0]);
  assert.equal(globalThis.document.documentElement.scrollTop, 0);
  assert.equal(globalThis.document.body.scrollTop, 0);
  globalThis.document.documentElement.scrollTop = 320;
  globalThis.document.body.scrollTop = 320;
  routerMod.navigateOwner(ownerA);
  assert.equal(ui.route.kind, 'owner');
  assert.equal(ownerMain.hidden, false);
  assert.deepEqual(scrollCalls.at(-1), [0, 0]);
  assert.equal(globalThis.document.documentElement.scrollTop, 0);
  assert.equal(globalThis.document.body.scrollTop, 0);
  ui.latestState = savedLatestState;
  globalThis.document.documentElement = prevDocEl;
  globalThis.document.body = prevBody;
  if (prevScrollTo) Object.defineProperty(globalThis, 'scrollTo', prevScrollTo); else delete globalThis.scrollTo;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc); else delete globalThis.location;
  if (prevHist) Object.defineProperty(globalThis, 'history', prevHist); else delete globalThis.history;

  const wrapParent = makeEl('p');
  coreMod.appendPoaAddress(wrapParent, ownerA, { code: true });
  coreMod.appendPoaAddress(wrapParent, 'not-a-poa', { code: true });
  coreMod.appendPoaAddress(wrapParent, 'plain-text');
  coreMod.appendPrincipal(wrapParent, ownerB);
  const copyBtn = copyMod.createPoaCopyButton(ownerA);
  await copyBtn._listeners.get('click')[0]({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(copied, [ownerA]);
  assert.equal(copyBtn.classList.contains('is-copied'), true);
  assert.equal(copyMod.createCopyIconSvg(true).children.length, 1);
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(copyBtn.classList.contains('is-copied'), false);
 } finally {
  Object.assign(ui, prevUi);
  globalThis.document = prevDoc;
  globalThis.localStorage = prevStorage;
  if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
 }
});

test('resolveDefaultAuctionTab defaults to upcoming when current is empty and respects user choice', async () => {
 assert.equal(resolveDefaultAuctionTab(), 'current');
 assert.equal(resolveDefaultAuctionTab({ current: [], upcoming: [] }), 'current');
 assert.equal(resolveDefaultAuctionTab({ current: [], upcoming: [{ id: '1' }] }), 'upcoming');
 assert.equal(resolveDefaultAuctionTab({ current: [{ id: '1' }], upcoming: [{ id: '2' }] }), 'current');
 assert.equal(resolveDefaultAuctionTab({ current: [], upcoming: [{ id: '1' }] }, { currentTab: 'current', userSelected: true }), 'current');
 assert.equal(resolveDefaultAuctionTab({ current: [], upcoming: [{ id: '1' }] }, { currentTab: 'past', userSelected: true }), 'past');
 assert.equal(resolveDefaultAuctionTab({ current: [{ id: '1' }], upcoming: [{ id: '2' }] }, { currentTab: 'upcoming', userSelected: false, keepActiveTab: true }), 'upcoming');
 assert.equal(resolveDefaultAuctionTab({ current: [{ id: '1' }], upcoming: [{ id: '2' }] }, { currentTab: 'upcoming', userSelected: false, keepActiveTab: false }), 'current');

 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const renderMod = await import(`../reference-web/ui-render.js?v=${revision}`);
 const prevUi = { ...ui };
 const prevDoc = globalThis.document;
 try {
  const makeTab = (id, key) => {
   const attrs = new Map([['data-auction-tab', key]]);
   const classes = new Set();
   return {
    id,
    tabIndex: -1,
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    classList: {
     toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
   };
  };
  const tCur = makeTab('auctionTabCurrent', 'current');
  const tUp = makeTab('auctionTabUpcoming', 'upcoming');
  const tPast = makeTab('auctionTabPast', 'past');
  const panelAttrs = new Map();
  const panel = {
   setAttribute: (k, v) => panelAttrs.set(k, String(v)),
   getAttribute: (k) => panelAttrs.get(k) ?? null,
  };
  globalThis.document = {
   getElementById: (id) => (id === 'auctions' ? panel : null),
   querySelectorAll: (sel) => (sel === '.auction-tab' ? [tCur, tUp, tPast] : []),
  };
  ui.auctionTab = 'current';
  ui.auctionTabChosen = false;
  ui.latestState = null;

  renderMod.setAuctionTab('upcoming');
  assert.equal(ui.auctionTab, 'upcoming');
  assert.equal(ui.auctionTabChosen, false);
  assert.equal(tUp.classList.contains('is-active'), true);
  assert.equal(tUp.getAttribute('aria-selected'), 'true');
  assert.equal(tUp.tabIndex, 0);
  assert.equal(tCur.tabIndex, -1);
  assert.equal(panel.getAttribute('aria-labelledby'), 'auctionTabUpcoming');

  renderMod.setAuctionTab('past', { user: true });
  assert.equal(ui.auctionTab, 'past');
  assert.equal(ui.auctionTabChosen, true);
  assert.equal(tPast.tabIndex, 0);
  assert.equal(panel.getAttribute('aria-labelledby'), 'auctionTabPast');

  renderMod.setAuctionTab('unknown', { render: true });
  assert.equal(ui.auctionTab, 'current');
  assert.equal(tCur.tabIndex, 0);
  assert.equal(panel.getAttribute('aria-labelledby'), 'auctionTabCurrent');
 } finally {
  Object.assign(ui, prevUi);
  globalThis.document = prevDoc;
 }
});

test('owner profile, domain page, ownerLink primary rendering, and Manage main-domain + transfer flows work in Node DOM', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const coreMod = await import(`../reference-web/ui-core.js?v=${revision}`);
 const routerMod = await import(`../reference-web/ui-router.js?v=${revision}`);
 const domainMod = await import(`../reference-web/ui-domain.js?v=${revision}`);
 const manageMod = await import(`../reference-web/ui-manage.js?v=${revision}`);
 const renderMod = await import(`../reference-web/ui-render.js?v=${revision}`);

 const prevUi = { ...ui };
 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
 const prevStorage = globalThis.localStorage;

 const allNodes = [];
 const byId = new Map();
 const makeNode = (tag) => {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const node = {
   tagName: String(tag).toUpperCase(),
   _id: '',
   get id() { return node._id; },
   set id(v) { node._id = String(v); if (v) byId.set(node._id, node); },
   value: '',
   textContent: '',
   hidden: false,
   disabled: false,
   open: false,
   type: '',
   placeholder: '',
   title: '',
   href: '',
   src: '',
   alt: '',
   dataset: {},
   children: [],
   get childNodes() { return node.children; },
   parentNode: null,
   get className() { return [...classes].join(' '); },
   set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
   classList: {
    add: (...cs) => cs.forEach((c) => classes.add(c)),
    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
    contains: (c) => classes.has(c),
   },
   setAttribute: (k, v) => attrs.set(k, String(v)),
   getAttribute: (k) => attrs.get(k) ?? null,
   removeAttribute: (k) => attrs.delete(k),
   hasAttribute: (k) => attrs.has(k),
   focus: () => { node.focused = true; },
   scrollIntoView: () => {},
   closest: () => null,
   contains: () => false,
   querySelector: (sel) => node.querySelectorAll(sel)[0] ?? null,
   querySelectorAll: (sel) => {
    const out = [];
    const walk = (n) => {
     for (const ch of n.children ?? []) {
      if (!ch || typeof ch !== 'object') continue;
      if (
       (sel === 'article.card' && ch.tagName === 'ARTICLE' && ch.classList.contains('card')) ||
       (sel.startsWith('#') && ch.id === sel.slice(1))
      ) out.push(ch);
      walk(ch);
     }
    };
    walk(node);
    return out;
   },
   append: (...xs) => {
    for (const x of xs) {
     if (x && typeof x === 'object') x.parentNode = node;
     node.children.push(x);
    }
   },
   replaceChildren: (...xs) => {
    node.children = [];
    node.append(...xs);
   },
   remove: () => { node.removed = true; },
   addEventListener: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
   dispatchEvent: (ev) => { for (const fn of listeners.get(ev.type) ?? []) fn(ev); return true; },
   click: async () => { for (const fn of listeners.get('click') ?? []) await fn({ preventDefault() {}, stopPropagation() {}, target: node }); },
   _listeners: listeners,
  };
  allNodes.push(node);
  return node;
 };
 const findAll = (root, pred, out = []) => {
  for (const ch of root.children ?? []) {
   if (!ch || typeof ch !== 'object') continue;
   if (pred(ch)) out.push(ch);
   findAll(ch, pred, out);
  }
  return out;
 };
 const collectText = (root) => {
  if (typeof root === 'string') return root;
  if (!root || typeof root !== 'object') return '';
  return [root.textContent, ...(root.children ?? []).map(collectText)].filter(Boolean).join(' ');
 };

 try {
  const copied = [];
  const store = new Map();
  globalThis.localStorage = {
   getItem: (k) => (store.has(k) ? store.get(k) : null),
   setItem: (k, v) => store.set(k, String(v)),
   removeItem: (k) => store.delete(k),
  };
  Object.defineProperty(globalThis, 'location', { value: { origin: 'https://poadomains.link', pathname: '/', search: '' }, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (v) => copied.push(v) } }, configurable: true });
  globalThis.document = {
   activeElement: null,
   body: makeNode('body'),
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => makeNode(tag),
   createElementNS: (_ns, tag) => makeNode(tag),
   createDocumentFragment: () => makeNode('#fragment'),
   createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
   querySelector: () => null,
   querySelectorAll: () => [],
  };

  for (const id of [
   'ownerTitle', 'ownerPrincipal', 'ownerProfile', 'ownerNames', 'ownerListings',
   'domainTitle', 'domainStatus', 'domainOwner', 'domainProfile', 'domainListing',
   'domainActions', 'domainOwnerTools', 'poaSellTools', 'poaSellActions', 'poaSellBtn', 'poaAuctionBtn',
   'poaSubnameTools', 'unitSellTools', 'listingPromptStatus', 'listPriceInput',
   'domainPreviousFields', 'domainHistory', 'domainCopyLink',
   'manageOwnerLabelRow', 'manageOwner', 'manageLookup', 'manageOwnerNotice',
   'manageNames', 'managePromptPanel', 'managePrompt', 'managePromptMeta',
   'copyManagePrompt', 'downloadManageJSON', 'clearManagePrompt', 'managePromptStatus',
   'managedDomainsBadge', 'managedDomainsSr', 'listingsCountBadge', 'listingsCountSr', 'escrowPayer', 'siteTitle',
   'names', 'stats', 'offers', 'leaderboard', 'exploreNamesCount', 'exploreNamesControls', 'exploreNamesFilter', 'exploreNamesClear', 'exploreNamesSort', 'exploreNamesReset',
   'exploreActions', 'exploreActionsCount', 'exploreActionsSearch', 'exploreActionsClear', 'exploreActionsSort', 'exploreActionsReset', 'exploreActivityCopyLink', 'exploreActivityInfoSlot',
  ]) {
   const n = makeNode(id.includes('Input') || id === 'manageOwner' || id === 'escrowPayer' ? 'input' : id.includes('Btn') || id.includes('Lookup') ? 'button' : 'div');
   n.id = id;
  }

  const ownerA = 'poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  const ownerB = 'poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N';
  const hiddenOwner = 'poa1' + '1'.repeat(31) + '9';
  const avatarCid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
  const rightsHash = 'f'.repeat(64);
  const d1 = 'a'.repeat(64), d2 = 'b'.repeat(64), d3 = 'c'.repeat(64);

  ui.demo = false;
  ui.base = 'https://poadomains.link';
  ui.registryReadFailed = false;
  ui.details = { roles: {} };
  ui.reservedSet = new Set();
  ui.cart = [];
  ui.escrowMarketServerTime = 500000;
  ui.escrowMarket = [
   { id: 's1', name: 'comet', seller: ownerA, kind: 'fixed', price: '50.000000', status: 'OPEN', closes: 900000, history: [] },
  ];
  ui.cap = {
   poaOnly: { status: 'on' },
   actions: { setPrimaryName: ['name', 'expectedDeedId', 'expectedVersion'], transfer: ['name', 'expectedDeedId', 'expectedVersion', 'recipient'], setMetadata: ['name', 'expectedDeedId', 'expectedVersion', 'metadata'] },
   ownership: { disabledActions: ['renewLease', 'expireLease'] },
   publicView: { unavailableNameKeys: [], unavailableAccountKeys: [] },
  };
  ui.latestState = {
   time: 1000,
   sequence: 5,
   primaryNames: { [ownerA]: 'nebula', [ownerB]: 'peer' },
   names: {
    nebula: { name: 'nebula', activeId: d1, auctionId: null },
    comet: { name: 'comet', activeId: d2, auctionId: null },
    peer: { name: 'peer', activeId: d3, auctionId: null },
   },
   deeds: {
    [d1]: {
     id: d1, name: 'nebula', parentId: null, owner: ownerA, version: 3, ownerVersion: 1, retired: false,
     rights: { kind: 'permanent' }, rightsHash,
     records: [{ type: 'service', url: 'https://nebula.example' }, { type: 'wallet', chain: 'poa', address: ownerA }, { type: 'ipfs', cid: avatarCid }],
     metadata: [{
      cid: avatarCid,
      document: { schema: 'poa-domains.profile.v1', version: 1, name: 'nebula', rightsHash, poa: ownerA, btc: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', eth: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', description: 'Main bio', image: `ipfs://${avatarCid}` },
     }],
     previousFields: [{ owner: ownerB, ownerVersion: 1, transferredAt: 900, records: [], profile: { cid: avatarCid, document: { schema: 'poa-domains.profile.v1', version: 1, name: 'nebula', rightsHash, poa: ownerB, btc: null, eth: null, description: 'Old bio', image: null } } }],
    },
    [d2]: { id: d2, name: 'comet', parentId: null, owner: ownerA, version: 1, ownerVersion: 1, retired: false, rights: { kind: 'permanent' }, rightsHash, records: [], metadata: [], profileResetAt: 1 },
    [d3]: { id: d3, name: 'peer', parentId: null, owner: ownerB, version: 1, ownerVersion: 1, retired: false, rights: { kind: 'permanent' }, rightsHash, records: [], metadata: [] },
   },
   offers: {},
   auctions: {},
   bids: {},
   receipts: {},
  };

  // 1. applySiteTitle refreshes creatively on every site visit, persists last signature, and preserves #siteHomeBtn
  const headerHost = makeNode('header');
  headerHost.append(byId.get('siteTitle'));
  const classicTitle = renderMod.applySiteTitle({ creative: false });
  assert.equal(classicTitle.text, '🅿️🅾️🅰️D🅾️Ⓜ️🅰️INS');
  const homeBtn = byId.get('siteHomeBtn');
  assert.ok(homeBtn && homeBtn.parentNode === headerHost);
  assert.equal(byId.get('siteTitle').children.length, 10);
  delete byId.get('siteTitle').dataset.titleSig;
  const visit1 = renderMod.applySiteTitle();
  assert.equal(byId.get('siteHomeBtn'), homeBtn);
  assert.equal(byId.get('siteTitle').children.length, 10);
  assert.equal(store.get('poadomains.siteTitleSig.v1'), visit1.signature);
  // Simulating a brand-new site visit (fresh DOM without titleSig, same localStorage) picks a different banner
  delete byId.get('siteTitle').dataset.titleSig;
  const visit2 = renderMod.applySiteTitle();
  assert.notEqual(visit2.signature, visit1.signature);
  assert.equal(byId.get('siteTitle').children.length, 10);
  const remix2 = renderMod.applySiteTitle({ creative: true });
  assert.notEqual(remix2.signature, visit2.signature);

  // 2. ownerLink & appendPrincipal render main domain (/d/<primary>) + abbreviated Owner Profile link (/p/<primary>) + POA copy button
  const linkBox = makeNode('p');
  routerMod.ownerLink(linkBox, ownerA);
  assert.ok(collectText(linkBox).includes('nebula'));
  assert.ok(collectText(linkBox).includes(shortenPoaAddress(ownerA)));
  const domLinksA = findAll(linkBox, (n) => n.tagName === 'A' && n.classList?.contains('owner-primary-link'));
  const profLinksA = findAll(linkBox, (n) => n.tagName === 'A' && n.classList?.contains('owner-addr-link'));
  assert.equal(domLinksA.length, 1);
  assert.equal(domLinksA[0].href, '/d/nebula');
  assert.equal(profLinksA.length, 1);
  assert.equal(profLinksA[0].href, '/p/nebula');
  assert.equal(profLinksA[0].textContent, shortenPoaAddress(ownerA));
  // Passing primary domain label explicitly must still render full avatar + domain tile + address + copy button
  const passedPrimaryBox = makeNode('p');
  routerMod.ownerLink(passedPrimaryBox, ownerA, 'nebula');
  assert.equal(findAll(passedPrimaryBox, (n) => n.classList?.contains('domain-header-avatar')).length, 1);
  assert.equal(findAll(passedPrimaryBox, (n) => n.tagName === 'A' && n.classList?.contains('owner-primary-link')).length, 1);
  assert.equal(findAll(passedPrimaryBox, (n) => n.tagName === 'A' && n.classList?.contains('owner-addr-link')).length, 1);
  const principalBox = makeNode('p');
  coreMod.appendPrincipal(principalBox, ownerB);
  const domLinksB = findAll(principalBox, (n) => n.tagName === 'A' && n.classList?.contains('owner-primary-link'));
  const profLinksB = findAll(principalBox, (n) => n.tagName === 'A' && n.classList?.contains('owner-addr-link'));
  assert.equal(domLinksB.length, 1);
  assert.equal(domLinksB[0].href, '/d/peer');
  assert.equal(profLinksB.length, 1);
  assert.equal(profLinksB[0].href, '/p/peer');
  assert.equal(profLinksB[0].textContent, shortenPoaAddress(ownerB));
  const plainBox = makeNode('p');
  routerMod.ownerLink(plainBox, hiddenOwner);
  assert.ok(collectText(plainBox).includes('poa11...1119'));
  assert.equal(findAll(plainBox, (n) => n.classList?.contains('owner-primary-link')).length, 0);
  const hiddenLinks = findAll(plainBox, (n) => n.tagName === 'A' && n.classList?.contains('poa-addr-text'));
  assert.equal(hiddenLinks.length, 1);
  assert.equal(hiddenLinks[0].href, poascanAddressUrl(hiddenOwner));
  assert.equal(hiddenLinks[0].target, '_blank');
  assert.equal(hiddenLinks[0].rel, 'noopener noreferrer');

  // hasPoaSiteActions & appendTextWithPoaAddress distinguish active site accounts vs POAScan-only addresses
  assert.equal(hasPoaSiteActions(ui.latestState, ownerA, ui.escrowMarket), true);
  assert.equal(hasPoaSiteActions(ui.latestState, hiddenOwner, ui.escrowMarket), false);
  assert.equal(hasPoaSiteActions(ui.latestState, hiddenOwner, [{ seller: hiddenOwner }]), true);
  assert.equal(hasPoaSiteActions(ui.latestState, hiddenOwner, [{ bidders: [hiddenOwner] }]), true);
  assert.equal(hasPoaSiteActions(ui.latestState, hiddenOwner, [{ history: [{ payer: hiddenOwner }] }]), true);
  const msgActive = makeNode('p');
  coreMod.appendTextWithPoaAddress(msgActive, `High bid by nebula (${shortenPoaAddress(ownerA)})`, ownerA);
  const msgActiveLink = findAll(msgActive, (n) => n.tagName === 'A')[0];
  assert.equal(msgActiveLink.href, '/p/nebula');
  assert.equal(msgActiveLink.target, undefined);
  const msgInactive = makeNode('p');
  coreMod.appendTextWithPoaAddress(msgInactive, `Recipient: ${shortenPoaAddress(hiddenOwner)}`, hiddenOwner);
  const msgInactiveLink = findAll(msgInactive, (n) => n.tagName === 'A')[0];
  assert.equal(msgInactiveLink.href, poascanAddressUrl(hiddenOwner));
  assert.equal(msgInactiveLink.target, '_blank');
  assert.equal(msgInactiveLink.rel, 'noopener noreferrer');

  // 2. renderOwnerPage via domain name & via address displays main domain + profile fields + held names + POA listings
  // On an owner profile page, the owner's abbreviated address links to POAScan in a new window.
  domainMod.renderOwnerPage('comet');
  assert.ok(collectText(byId.get('ownerTitle')).includes('nebula'));
  assert.ok(collectText(byId.get('ownerProfile')).includes('Main bio'));
  assert.equal(byId.get('ownerProfile').hidden, false);
  assert.ok(collectText(byId.get('ownerNames')).includes('nebula'));
  assert.ok(collectText(byId.get('ownerListings')).includes('comet'));
  const saleBadges = findAll(byId.get('ownerNames'), (n) => n.tagName === 'A' && n.classList?.contains('owner-sale-badge'));
  assert.equal(saleBadges.length, 1);
  assert.equal(saleBadges[0].textContent, '🏷️');
  assert.ok(saleBadges[0].title.includes('For sale'));
  const ownerPrincipalLink = findAll(byId.get('ownerPrincipal'), (n) => n.tagName === 'A' && n.classList?.contains('poa-addr-text'))[0];
  assert.equal(ownerPrincipalLink.href, poascanAddressUrl(ownerA));
  assert.equal(ownerPrincipalLink.target, '_blank');
  assert.equal(ownerPrincipalLink.rel, 'noopener noreferrer');
  const ownerProfilePoaLink = findAll(byId.get('ownerProfile'), (n) => n.tagName === 'A' && n.classList?.contains('poa-addr-text'))[0];
  assert.equal(ownerProfilePoaLink.href, poascanAddressUrl(ownerA));
  assert.equal(ownerProfilePoaLink.target, '_blank');
  assert.equal(ownerProfilePoaLink.rel, 'noopener noreferrer');

  // renderOwnerPage without a primary name hides #ownerProfile and still links #ownerPrincipal to POAScan in a new window
  domainMod.renderOwnerPage(hiddenOwner);
  assert.equal(byId.get('ownerTitle').textContent, '👤 Owner profile');
  assert.equal(byId.get('ownerProfile').hidden, true);
  const hiddenPrincipalLink = findAll(byId.get('ownerPrincipal'), (n) => n.tagName === 'A' && n.classList?.contains('poa-addr-text'))[0];
  assert.equal(hiddenPrincipalLink.href, poascanAddressUrl(hiddenOwner));
  assert.equal(hiddenPrincipalLink.target, '_blank');
  assert.equal(hiddenPrincipalLink.rel, 'noopener noreferrer');

  // 3. renderDomainPage for unlisted primary domain and listed domain
  domainMod.renderDomainPage('nebula');
  assert.ok(collectText(byId.get('domainProfile')).includes('Main bio'));
  assert.ok(collectText(byId.get('domainPreviousFields')).includes('Old bio'));
  assert.equal(byId.get('poaSellActions').hidden, false);
  assert.equal(byId.get('poaSellSaleWarn')?.hidden, false);
  assert.ok(collectText(byId.get('poaSellSaleWarn')).includes('Listing or auctioning pauses profile fields and drops them on transfer'));
  domainMod.renderDomainPage('comet');
  assert.equal(byId.get('domainProfile').hidden, true);
  assert.equal(collectText(byId.get('domainProfile')).includes('paused while listed'), false);
  assert.equal(collectText(byId.get('domainListing')).includes('Listed for sale or in auction'), false);
  assert.equal(byId.get('poaSellActions').hidden, true);
  assert.equal(byId.get('poaSellSaleWarn')?.hidden, true);

  // 3b. renderHistoryCards covers empty state, registry transfer, escrow badge, detail text, subname link, and timestamp formats
  const histBox = byId.get('domainHistory');
  domainMod.renderHistoryCards(null, []);
  domainMod.renderHistoryCards(histBox, [], 'Nothing recorded');
  assert.ok(collectText(histBox).includes('Nothing recorded'));
  domainMod.renderHistoryCards(histBox, [
   { icon: '🤝', title: 'Sold via escrow', name: 'nebula', amountText: '1,250 POA', sequence: 42, detail: 'Automatic payout', actor: ownerA, recipient: ownerB, atMs: 1795792140000 },
   { icon: '🌱', title: 'Subdomain minted', name: 'nebula', subname: 'sub.nebula', source: 'escrow', sequence: 0, actor: ownerB, actorLabel: 'Buyer', at: 1795792000 },
   { icon: '🪪', kind: 'profile', name: 'nebula', sequence: 0, source: 'registry', at: 0 },
  ]);
  const histText = collectText(histBox);
  assert.ok(histText.includes('Sold via escrow') && histText.includes('1,250 POA') && histText.includes('#42') && histText.includes('Escrow') && histText.includes('sub.nebula'));

  // 4. Manage domains: wireManagement, lookup by domain name, main domain buttons, and Transfer review/confirm/cancel
  ui.escrowMarket = [];
  manageMod.wireManagement();
  byId.get('manageOwner').value = 'comet';
  await byId.get('manageLookup').click();
  assert.equal(byId.get('manageOwnerNotice').hidden, false);
  assert.ok(collectText(byId.get('manageOwnerNotice')).includes('comet'));

  const clearBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.clearPrimaryDomain === 'nebula')[0];
  assert.ok(clearBtn);
  await clearBtn.click();
  assert.ok(copied.at(-1).includes('"name": null'));

  const setBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.setPrimaryDomain === 'comet')[0];
  assert.ok(setBtn);
  await setBtn.click();
  assert.ok(copied.at(-1).includes('setPrimaryName'));
  assert.ok(copied.at(-1).includes('"name": "comet"'));

  const toggleBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.transferToggle === 'comet')[0];
  const toInput = findAll(byId.get('manageNames'), (n) => n.dataset?.transferRecipient === 'comet')[0];
  const reviewBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.transferReview === 'comet')[0];
  const confirmBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.transferConfirm === 'comet')[0];
  const backBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.transferBack === 'comet')[0];
  const cancelBtn = findAll(byId.get('manageNames'), (n) => n.dataset?.transferClose === 'comet')[0];
  const errEl = findAll(byId.get('manageNames'), (n) => n.dataset?.transferError === 'comet')[0];
  const confirmBox = findAll(byId.get('manageNames'), (n) => n.dataset?.transferConfirmBox === 'comet')[0];

  await toggleBtn.click();
  toInput.value = 'unknown-domain';
  toInput.dispatchEvent({ type: 'input' });
  await reviewBtn.click();
  assert.ok(errEl.textContent.includes('valid poa1'));
  assert.equal(confirmBox.hidden, true);

  toInput.value = 'peer';
  toInput.dispatchEvent({ type: 'input' });
  await reviewBtn.click();
  assert.equal(confirmBox.hidden, false);
  await backBtn.click();
  assert.equal(confirmBox.hidden, true);
  await reviewBtn.click();
  await confirmBtn.click();
  assert.ok(copied.at(-1).includes('"recipient": "' + ownerB + '"'));
  assert.ok(copied.at(-1).includes('resets all attached profile fields'));
  await cancelBtn.click();

  // Invalid owner lookup clears notice and displays warning
  byId.get('manageOwner').value = 'not-a-valid-domain-or-key';
  await byId.get('manageLookup').click();
  assert.ok(collectText(byId.get('manageNames')).includes('never a private key'));
  byId.get('manageOwner').value = '';
  await byId.get('manageLookup').click();
  assert.equal(byId.get('managePromptPanel').hidden, true);

  // Listings badge reflects the sum of Domains and Subdomains counts
  renderMod.updateListingsBadge(0, 0);
  assert.equal(byId.get('listingsCountBadge').hidden, true);
  assert.equal(byId.get('listingsCountBadge').textContent, '0');
  assert.equal(byId.get('listingsCountSr').textContent, '');
  renderMod.updateListingsBadge(1, 0);
  assert.equal(byId.get('listingsCountBadge').hidden, false);
  assert.equal(byId.get('listingsCountBadge').textContent, '1');
  assert.equal(byId.get('listingsCountBadge').title, '1 listing (1 domain + 0 subdomains)');
  assert.equal(byId.get('listingsCountSr').textContent, ' (1)');
  renderMod.updateListingsBadge(156, 89);
  assert.equal(byId.get('listingsCountBadge').hidden, false);
  assert.equal(byId.get('listingsCountBadge').textContent, '245');
  assert.equal(byId.get('listingsCountBadge').title, '245 listings (156 domains + 89 subdomains)');
  assert.equal(byId.get('listingsCountSr').textContent, ' (245)');

  // Explore -> Names sorting/filtering and Explore -> Activity sorting, filtering, and agent poll copy link
  const nameTypePills = ['all', 'domains', 'subdomains', 'emoji', 'profiles'].map((t) => {
   const b = makeNode('button');
   b.setAttribute('data-names-type', t);
   return b;
  });
  const actionFilterPills = ['all', 'domain', 'market', 'other'].map((f) => {
   const b = makeNode('button');
   b.classList.add('action-filter');
   b.setAttribute('data-action-filter', f);
   return b;
  });
  globalThis.document.querySelectorAll = (sel) => {
   if (sel === '#exploreNamesTypeFilters [data-names-type]') return nameTypePills;
   if (sel === '.action-filter[data-action-filter]') return actionFilterPills;
   return [];
  };
  const d4 = 'd'.repeat(64);
  ui.latestState.names['app.nebula'] = { name: 'app.nebula', activeId: d4, auctionId: null };
  ui.latestState.deeds[d4] = {
   id: d4, name: 'app.nebula', parentId: d1, owner: ownerB, version: 1, ownerVersion: 1, generation: 1, retired: false,
   rights: { kind: 'lease' }, rightsHash, records: [], metadata: [],
  };
  ui.latestHistory = [
   { sequence: 1, deedId: d1, name: 'nebula' },
   { sequence: 2, deedId: d4, name: 'app.nebula' },
  ];

  renderMod.wireExploreTabs();
  renderMod.setExploreNamesSort('name-asc');
  renderMod.setExploreNamesSort('bogus');
  await nameTypePills[1].click(); // domains
  assert.equal(byId.get('exploreNamesCount').textContent, 'Showing 3 of 4');
  assert.ok(collectText(byId.get('names')).includes('1 subdomain'));
  await nameTypePills[2].click(); // subdomains
  assert.ok(collectText(byId.get('names')).includes('Protected child of'));
  assert.ok(collectText(byId.get('names')).includes('Legacy lease'));
  await nameTypePills[3].click(); // emoji (0 matches)
  assert.ok(collectText(byId.get('names')).includes('No registered names match'));
  const emptyNamesReset = findAll(byId.get('names'), (n) => n.tagName === 'BUTTON')[0];
  await emptyNamesReset.click();
  assert.equal(ui.exploreNamesType, 'all');
  byId.get('exploreNamesFilter').value = 'nebula';
  byId.get('exploreNamesFilter').dispatchEvent({ type: 'input' });
  assert.equal(byId.get('exploreNamesCount').textContent, 'Showing 3 of 4');
  await byId.get('exploreNamesClear').click();
  assert.equal(byId.get('exploreNamesFilter').value, '');
  byId.get('exploreNamesSort').value = 'parent-asc';
  byId.get('exploreNamesSort').dispatchEvent({ type: 'change' });
  assert.equal(ui.exploreNamesSort, 'parent-asc');
  await byId.get('exploreNamesReset').click();
  assert.equal(ui.exploreNamesSort, 'newest');
  assert.equal(byId.get('exploreNamesCount').textContent, '4 names');
  renderMod.setExploreNamesType('bogus');
  assert.equal(ui.exploreNamesType, 'all');
  ui.demo = true;
  renderMod.renderExploreNames({ sequence: 0, names: {}, deeds: {}, receipts: {} });
  assert.ok(collectText(byId.get('names')).includes('No owned names'));
  ui.demo = false;
  renderMod.renderExploreNames(ui.latestState);

  ui.latestState.receipts = {
   r1: { intentId: '1'.repeat(64), sequence: 5, time: 1700001000, status: 'succeeded', signer: ownerA, result: { deedId: d1, name: 'nebula', owner: ownerA } },
   r2: { intentId: '2'.repeat(64), sequence: 6, time: 1700002000, status: 'succeeded', signer: ownerB, requestId: 'direct-x', result: { deedId: d1, owner: ownerA } },
  };
  ui.escrowMarket = [
   { id: 's1', name: 'comet', seller: ownerA, kind: 'fixed', price: '50.000000', status: 'OPEN', createdAt: 1700003000000, closes: 1700009000000, history: [] },
  ];
  renderMod.renderExploreActions(ui.latestState, ui.escrowMarket);
  assert.equal(byId.get('exploreActivityCopyLink').dataset.copyUrl, 'https://poadomains.link/v1/activity');
  await actionFilterPills[2].click(); // market
  byId.get('exploreActionsSort').value = 'amount-desc';
  byId.get('exploreActionsSort').dispatchEvent({ type: 'change' });
  assert.equal(byId.get('exploreActivityCopyLink').dataset.copyUrl, 'https://poadomains.link/v1/activity?category=market&sort=amount-desc');
  await byId.get('exploreActivityCopyLink').click();
  assert.equal(copied.at(-1), 'https://poadomains.link/v1/activity?category=market&sort=amount-desc');
  byId.get('exploreActionsSearch').value = 'comet';
  byId.get('exploreActionsSearch').dispatchEvent({ type: 'input' });
  assert.ok(byId.get('exploreActivityCopyLink').dataset.copyUrl.includes('q=comet'));
  await byId.get('exploreActionsClear').click();
  assert.equal(byId.get('exploreActionsSearch').value, '');
  renderMod.setExploreActionSort('amount-asc');
  renderMod.setExploreActionSort('name-asc');
  renderMod.setExploreActionSort('oldest');
  renderMod.setExploreActionSort('bogus');
  await actionFilterPills[3].click(); // other (0 matches)
  assert.ok(collectText(byId.get('exploreActions')).includes('No activity matches'));
  const emptyActReset = findAll(byId.get('exploreActions'), (n) => n.tagName === 'BUTTON')[0];
  await emptyActReset.click();
  assert.equal(ui.exploreActionFilter, 'all');
  renderMod.setExploreActionFilter('bogus');
  assert.equal(ui.exploreActionFilter, 'all');
  renderMod.renderExploreActions({ sequence: 0, names: {}, deeds: {}, offers: {}, auctions: {}, bids: {}, receipts: {} }, []);
  assert.ok(collectText(byId.get('exploreActions')).includes('No recorded activity yet.'));

  // renderExplorerStats shows honest loading placeholder (not fake 0 POA) while escrowMarket is null, then populates real stats
  ui.cap.escrow = { enabled: true };
  ui.escrowMarket = null;
  renderMod.renderExplorerStats(ui.latestState, null);
  const loadingStatsText = collectText(byId.get('stats'));
  assert.ok(loadingStatsText.includes('loading market'));
  assert.ok(!loadingStatsText.includes('market sales (0)'));
  const richMarket = [
   { id: 's1', name: 'comet', seller: ownerA, kind: 'fixed', price: '50.000000', status: 'OPEN', createdAt: 1700003000000, closes: 0, history: [] },
   { id: 's2', name: 'nebula', seller: ownerA, kind: 'fixed', price: '250.000000', status: 'COMPLETE', createdAt: 1700002000000, closes: 1700002500000, high: { payer: ownerB, amount: '250.000000' }, history: [] },
  ];
  ui.escrowMarket = richMarket;
  renderMod.renderExplorerStats(ui.latestState, richMarket);
  const loadedStatsText = collectText(byId.get('stats'));
  assert.ok(loadedStatsText.includes('250 POA'));
  assert.ok(loadedStatsText.includes('market sales (1)'));
  assert.ok(loadedStatsText.includes('floor price (1 listed)'));
  renderMod.renderExplorerStats(ui.latestState, []);
  assert.ok(collectText(byId.get('stats')).includes('market sales (0)'));
  // POA subdomain offers populate Explore -> Offers and Explore Stats/Leaderboard via markExploreMarketDirty
  ui.escrowSubnames = [
   { id: 'so-1', parent: 'nebula', seller: ownerA, price: '400.000000', status: 'OPEN', createdAt: 1700003500000, sold: [{ name: 'app.nebula', buyer: ownerB, at: 1700003600000 }] },
  ];
  ui.activeSectionTab = 'explore';
  renderMod.markExploreMarketDirty();
  const offersText = collectText(byId.get('offers'));
  assert.ok(offersText.includes('nebula'));
  assert.ok(offersText.includes('400 POA'));
  assert.ok(offersText.includes('1 minted'));
  assert.ok(collectText(byId.get('stats')).includes('400 POA'));
  ui.escrowSubnames = [];
  // Non-POA mode stats
  const prevPoaOnly = ui.cap.poaOnly;
  ui.cap.poaOnly = { status: 'off' };
  renderMod.renderExplorerStats({ ...ui.latestState, bids: { b1: { status: 'won', amount: '100' } }, offers: { o1: { id: 'o1', cancelled: false, uses: 1, maxUses: 2, validUntil: 9999999999, price: '50' } }, auctions: { a1: { status: 'live' } } }, []);
  assert.ok(collectText(byId.get('stats')).includes('registry volume'));
  ui.cap.poaOnly = prevPoaOnly;
 } finally {
  Object.assign(ui, prevUi);
  globalThis.document = prevDoc;
  globalThis.localStorage = prevStorage;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc); else delete globalThis.location;
  if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
 }
});

test('maintenance under-construction UI builds full & scoped agent prompts, probes services, and auto-recovers cleanly', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const maintMod = await import(`../reference-web/ui-maintenance.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const prevUi = { ...ui };
 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
 const prevFetch = globalThis.fetch;

 const byId = new Map();
 const makeNode = (tag) => {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const node = {
   tagName: String(tag).toUpperCase(),
   _id: '',
   get id() { return node._id; },
   set id(v) { node._id = String(v); if (v) byId.set(node._id, node); },
   textContent: '',
   title: '',
   href: '',
   rel: '',
   target: '',
   type: '',
   tabIndex: 0,
   dataset: {},
   children: [],
   get childNodes() { return node.children; },
   parentNode: null,
   get className() { return [...classes].join(' '); },
   set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
   classList: {
    add: (...cs) => cs.forEach((c) => classes.add(c)),
    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    contains: (c) => classes.has(c),
   },
   setAttribute: (k, v) => attrs.set(k, String(v)),
   getAttribute: (k) => attrs.get(k) ?? null,
   replaceWith: (other) => {
    if (!node.parentNode) return;
    const idx = node.parentNode.children.indexOf(node);
    if (idx >= 0) {
     other.parentNode = node.parentNode;
     node.parentNode.children[idx] = other;
    }
   },
   append: (...xs) => {
    for (const x of xs) {
     if (x && typeof x === 'object') x.parentNode = node;
     node.children.push(x);
    }
   },
   prepend: (...xs) => {
    for (const x of [...xs].reverse()) {
     if (x && typeof x === 'object') x.parentNode = node;
     node.children.unshift(x);
    }
   },
   before: (...xs) => {
    if (!node.parentNode) return;
    const idx = node.parentNode.children.indexOf(node);
    for (const x of xs) if (x && typeof x === 'object') x.parentNode = node.parentNode;
    node.parentNode.children.splice(Math.max(0, idx), 0, ...xs);
   },
   remove: () => {
    if (node._id && byId.get(node._id) === node) byId.delete(node._id);
    if (node.parentNode) node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
    node.removed = true;
   },
   querySelector: (sel) => {
    const stack = [...node.children];
    while (stack.length) {
     const cur = stack.shift();
     if (!cur || typeof cur !== 'object') continue;
     if (sel === 'svg' && cur.tagName === 'SVG') return cur;
     if (sel.startsWith('[data-copy-scope="') && cur.dataset?.copyScope === sel.slice(18, -2)) return cur;
     stack.push(...(cur.children ?? []));
    }
    return null;
   },
   addEventListener: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
   click: async () => { for (const fn of listeners.get('click') ?? []) await fn({ preventDefault() {}, stopPropagation() {} }); },
   scrollIntoView: () => {},
  };
  return node;
 };

 try {
  // Prompt builder covers all scopes & live service statuses
  assert.equal(maintMod.AGENT_CAPABILITIES.length, 6);
  assert.equal(maintMod.extractAppRevision('<script src="/app.js?v=abcdef123456"></script>'), 'abcdef123456');
  assert.equal(maintMod.extractAppRevision('no script'), '');
  const fullPrompt = maintMod.buildMaintenanceAgentPrompt('https://poadomains.link/', {
   registry: { label: '🔴 Recovering' },
   agent: { label: '🟢 Online' },
   escrow: { label: '🟡 Withdrawals Open' },
   network: { label: '🟢 Online' },
   terms: { label: '🟢 Online' },
  }, 'all');
  assert.match(fullPrompt, /https:\/\/poadomains\.link\/mcp/);
  assert.match(fullPrompt, /\/\.well-known\/agent\.json/);
  assert.match(fullPrompt, /\/v1\/escrow\/capabilities/);
  assert.match(fullPrompt, /Withdrawals Open/);
  assert.match(fullPrompt, /issueFromTreasury/);
  assert.match(fullPrompt, /setPrimaryName/);
  assert.match(fullPrompt, /agree_terms/);
  assert.match(fullPrompt, /Never ask for, expose, or transmit private keys/);
  for (const cap of maintMod.AGENT_CAPABILITIES) {
   const scoped = maintMod.buildMaintenanceAgentPrompt('https://poadomains.link', {}, cap.id);
   assert.ok(scoped.length > 200 && scoped.length < fullPrompt.length, cap.id);
  }

  // Mount in Node DOM, copy prompts, probe multiple service states, and recover (both in-place & reload)
  const head = makeNode('head');
  const body = makeNode('body');
  const homeMain = makeNode('main');
  homeMain.id = 'homeMain';
  const tabEscrow = makeNode('button');
  tabEscrow.id = 'tabEscrow';
  let escrowTabClicks = 0;
  tabEscrow.addEventListener('click', () => { escrowTabClicks++; });
  const scriptEl = makeNode('script');
  scriptEl.setAttribute('src', `/app.js?v=${revision}`);
  body.append(homeMain, tabEscrow, scriptEl);

  const copied = [];
  let reloaded = 0;
  Object.defineProperty(globalThis, 'location', {
   value: { origin: 'https://poadomains.link', reload: () => { reloaded++; } },
   configurable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
   value: { clipboard: { writeText: async (v) => copied.push(v) } },
   configurable: true,
  });
  globalThis.document = {
   head,
   body,
   hidden: false,
   getElementById: (id) => byId.get(id) ?? null,
   querySelector: (sel) => (sel.includes('app.js') ? scriptEl : sel === 'main' ? homeMain : null),
   createElement: (tag) => makeNode(tag),
   createElementNS: (_ns, tag) => makeNode(tag),
   addEventListener: () => {},
   removeEventListener: () => {},
  };
  ui.base = 'https://poadomains.link';
  ui.cap = null;

  let probeMode = 'online';
  let deployedRev = revision;
  globalThis.fetch = async (url) => {
   const path = new URL(url).pathname;
   const okJson = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
   if (path === '/') return { ok: true, status: 200, text: async () => `<script src="/app.js?v=${deployedRev}"></script>` };
   if (path === '/v1/state') return { ok: deployedRev !== revision, status: deployedRev !== revision ? 200 : 500, text: async () => '{}' };
   if (probeMode === 'online') {
    if (path === '/v1/names/coupon') return okJson({ name: 'coupon', entry: { name: 'coupon', activeId: 'd1' }, deed: { id: 'd1', name: 'coupon' } });
    if (path === '/v1/capabilities') return okJson({ livePoA: false });
    if (path === '/.well-known/agent.json') return okJson({ schema: 'poa-domains.api.v1' });
    if (path === '/v1/escrow/capabilities') return okJson({ enabled: true, paused: false, held: false });
    if (path === '/v1/network-status') return okJson({ level: 'online', message: 'Healthy' });
    if (path === '/v1/terms') return okJson({ termsVersion: '2026-11-24.v1' });
   } else if (probeMode === 'held') {
    if (path === '/v1/names/coupon') return { ok: false, status: 404, json: async () => ({ code: 'NOT_FOUND' }) };
    if (path === '/v1/capabilities') return { ok: false, status: 503 };
    if (path === '/.well-known/agent.json') return okJson({ schema: 'poa-domains.api.v1' });
    if (path === '/v1/escrow/capabilities') return okJson({ enabled: true, paused: false, held: true, holdReason: 'Maintenance window' });
    if (path === '/v1/network-status') return okJson({ level: 'degraded', message: 'Slow' });
    if (path === '/v1/terms') return { ok: false, status: 503 };
   } else {
    if (path === '/v1/escrow/capabilities') return okJson({ enabled: false });
    if (path === '/v1/network-status') return okJson({ level: 'down', message: 'Down' });
    return { ok: false, status: 503 };
   }
   return { ok: false, status: 404 };
  };

  assert.equal(maintMod.currentAppRevision(), revision);
  let retryCalls = 0;
  assert.equal(maintMod.syncMaintenanceView({ active: true, onRetry: async () => { retryCalls++; } }), true);
  assert.equal(body.dataset.maintenance, 'on');
  assert.ok(byId.get('maintenanceBanner'));
  assert.ok(byId.get('maintenanceCard'));
  assert.ok(byId.get('maintenanceCssLink')?.href.includes('maintenance.css'));

  await maintMod.probeMaintenanceServices();
  assert.equal(byId.get('maintPill-domains').textContent, '🟢 Online');
  assert.equal(byId.get('maintDomainJumpForm').hidden, false);
  assert.equal(byId.get('maintPill-agent').textContent, '🟢 Online');
  assert.equal(byId.get('maintPill-escrow').textContent, '🟢 Online');
  assert.equal(byId.get('maintPill-terms').textContent, '🟢 Online');

  probeMode = 'held';
  await maintMod.probeMaintenanceServices();
  assert.equal(byId.get('maintPill-domains').textContent, '🟢 Online');
  assert.equal(byId.get('maintPill-agent').textContent, '🟡 Discovery Online');
  assert.equal(byId.get('maintPill-escrow').textContent, '🟡 Withdrawals Open');
  assert.equal(byId.get('maintPill-network').textContent, '🟡 Slow');

  probeMode = 'down';
  await maintMod.probeMaintenanceServices();
  assert.equal(byId.get('maintPill-domains').textContent, '🔴 Offline');
  assert.equal(byId.get('maintDomainJumpForm').hidden, true);
  assert.equal(byId.get('maintPill-agent').textContent, '🔴 Recovering');
  assert.equal(byId.get('maintPill-escrow').textContent, '🟡 Offline');
  assert.equal(byId.get('maintPill-network').textContent, '🔴 Down · Held');

  // Master & scoped copy buttons copy prompts cleanly
  await byId.get('maintCopyAllBtn').click();
  assert.ok(copied.at(-1).includes('EVERYTHING YOU CAN DO ON THIS SITE'));
  assert.ok(copied.at(-1).includes('Domain & Subdomain Pages'));
  assert.ok(byId.get('maintCopyStatus').textContent.includes('Copied full agent prompt'));
  const escrowCapBtn = byId.get('maintenanceCard').querySelector('[data-copy-scope="escrow"]');
  assert.ok(escrowCapBtn);
  await escrowCapBtn.click();
  assert.ok(copied.at(-1).includes('TASK — ESCROW BALANCE'));

  // Same bundle recovery calls onRetry
  await maintMod.checkMaintenanceRecovery();
  assert.equal(retryCalls, 1);
  assert.equal(reloaded, 0);

  // Newer deployed app.js + healthy /v1/state triggers location.reload()
  deployedRev = 'ffffffffffff';
  const didReload = await maintMod.checkMaintenanceRecovery();
  assert.equal(didReload, true);
  assert.equal(reloaded, 1);

  // Deactivate removes banner, card, and data-maintenance cleanly
  assert.equal(maintMod.syncMaintenanceView({ active: false }), false);
  assert.equal(body.dataset.maintenance, undefined);
  assert.equal(byId.get('maintenanceBanner'), undefined);
  assert.equal(byId.get('maintenanceCard'), undefined);
  assert.equal(escrowTabClicks, 0);
 } finally {
  maintMod.syncMaintenanceView({ active: false });
  Object.assign(ui, prevUi);
  globalThis.document = prevDoc;
  globalThis.fetch = prevFetch;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc); else delete globalThis.location;
  if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
 }
});

test('read-only WebMCP bridge registers tools cleanly and executes availability, auctions, for-sale, and unsigned cart flows', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const webmcp = await import(`../reference-web/ui-webmcp.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const { auditedEngine, get } = await import('./fixtures/audited-engine.mjs');
 const prevUi = { ...ui };
 const prevDoc = globalThis.document;
 const prevStorage = globalThis.localStorage;
 try {
  assert.deepEqual(webmcp.installWebMcp(), []);
  assert.deepEqual(webmcp.installWebMcp(null), []);
  const registered = new Map();
  let throwOnce = true;
  const mockContext = {
   registerTool: (tool) => {
    if (tool.name === 'list_domains_for_sale' && throwOnce) { throwOnce = false; throw Error('duplicate'); }
    registered.set(tool.name, tool);
   },
  };
  const partialNames = webmcp.installWebMcp(mockContext);
  assert.equal(partialNames.length, 3);
  const addedItems = [];
  const spyAddItem = (item) => {
   if (item.name === 'brokenfixed') throw Error('invalid fixed listing');
   addedItems.push(item);
   ui.cart.push(item);
  };
  const fullNames = webmcp.installWebMcp({ registerTool: (t) => registered.set(t.name, t) }, { addItem: spyAddItem });
  assert.deepEqual(fullNames, [
   'check_domain_availability',
   'list_active_auctions',
   'list_domains_for_sale',
   'add_domain_to_planning_cart',
  ]);
  assert.equal(registered.get('check_domain_availability').annotations.readOnlyHint, true);
  assert.equal(registered.get('list_active_auctions').annotations.readOnlyHint, true);
  assert.equal(registered.get('list_domains_for_sale').annotations.readOnlyHint, true);
  assert.equal(registered.get('add_domain_to_planning_cart').annotations.destructiveHint, false);

  // Unloaded state & invalid input fail closed
  ui.cap = null;
  ui.latestState = null;
  assert.equal((await registered.get('check_domain_availability').execute()).ok, false);
  assert.equal((await registered.get('add_domain_to_planning_cart').execute()).added, false);
  assert.equal((await registered.get('check_domain_availability').execute({ name: '' })).ok, false);
  assert.equal((await registered.get('check_domain_availability').execute({ name: 'alpha' })).ok, false);
  assert.equal((await registered.get('list_active_auctions').execute()).ok, false);
  assert.equal((await registered.get('list_domains_for_sale').execute()).ok, false);

  // Load POA-only fixture state
  const eng = auditedEngine();
  const poaCap = get(eng, '/v1/capabilities', { include: 'emoji' }).data;
  const snap = get(eng, '/v1/state').data;
  const ownerA = 'poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  const dRoot = '1'.repeat(64), dSub = '2'.repeat(64), dListed = '3'.repeat(64), dAuc = '4'.repeat(64);
  ui.cap = poaCap;
  ui.rawSnapshot = snap;
  ui.latestState = {
   ...snap.state,
   names: {
    ...snap.state.names,
    hub: { name: 'hub', activeId: dRoot },
    'app.hub': { name: 'app.hub', activeId: dSub },
    forsale: { name: 'forsale', activeId: dListed },
    bidding: { name: 'bidding', activeId: dAuc },
   },
   deeds: {
    ...snap.state.deeds,
    [dRoot]: { id: dRoot, name: 'hub', owner: ownerA, parentId: null, version: 1, retired: false },
    [dSub]: { id: dSub, name: 'app.hub', owner: ownerA, parentId: dRoot, version: 1, retired: false },
    [dListed]: { id: dListed, name: 'forsale', owner: ownerA, parentId: null, version: 1, retired: false },
    [dAuc]: { id: dAuc, name: 'bidding', owner: ownerA, parentId: null, version: 1, retired: false },
   },
  };
  ui.reservedSet = new Set(['reservedname']);
  ui.escrowMarketServerTime = 1_000_000;
  ui.escrowMarket = [
   { id: 'a'.repeat(64), name: 'forsale', kind: 'fixed', status: 'OPEN', price: '42.000000', seller: ownerA, closes: 2_000_000 },
   { id: 'b'.repeat(64), name: 'bidding', kind: 'auction', status: 'OPEN', price: '100.000000', seller: ownerA, closes: 2_000_000, high: null, awaitingFirstBid: false },
   { id: 'c'.repeat(64), name: 'queuedauc', kind: 'auction', status: 'OPEN', price: '100.000000', seller: ownerA, closes: 0, high: null, awaitingFirstBid: true },
  ];
  ui.escrowSubnames = [
   { id: 'd'.repeat(64), parent: 'hub', status: 'OPEN', price: '10.000000', seller: ownerA },
  ];
  ui.cart = [];

  // Availability checks
  const { HIDDEN } = await import('../dist/public-registry-view.mjs');
  assert.equal((await registered.get('check_domain_availability').execute({ name: 'bad..name' })).ok, false);
  const withheldCheck = await registered.get('check_domain_availability').execute({ name: HIDDEN.names[0] });
  assert.equal(withheldCheck.withheld, true);
  assert.equal(withheldCheck.status, 'unavailable');
  assert.equal(withheldCheck.owner, undefined);
  const avail = await registered.get('check_domain_availability').execute({ name: 'freshwebmcp' });
  assert.equal(avail.status, 'available');
  assert.equal(avail.pricePoa, '100');
  const premAvail = await registered.get('check_domain_availability').execute({ name: '🚀' });
  assert.equal(premAvail.pricePoa, '1000');
  const owned = await registered.get('check_domain_availability').execute({ name: 'hub' });
  assert.equal(owned.status, 'owned');
  assert.equal(owned.subnameOffer.priceText, '10 POA');
  assert.equal(owned.subdomains.length, 1);
  assert.equal((await registered.get('check_domain_availability').execute({ name: 'forsale' })).status, 'listed');
  assert.equal((await registered.get('check_domain_availability').execute({ name: 'bidding' })).status, 'auction');
  assert.equal((await registered.get('check_domain_availability').execute({ name: 'reservedname' })).status, 'reserved');
  const childOffer = await registered.get('check_domain_availability').execute({ name: 'shop.hub' });
  assert.equal(childOffer.status, 'child-offer');
  assert.equal(childOffer.available, true);
  assert.equal((await registered.get('check_domain_availability').execute({ name: 'shop.missing' })).status, 'unminted-child');

  // Auctions & for-sale lists in POA mode
  const auctionsRes = await registered.get('list_active_auctions').execute();
  assert.equal(auctionsRes.ok, true);
  assert.equal(auctionsRes.currency, 'POA');
  assert.equal(auctionsRes.current.length, 1);
  assert.equal(auctionsRes.upcoming.length, 1);
  const salesRes = await registered.get('list_domains_for_sale').execute();
  assert.equal(salesRes.ok, true);
  assert.equal(salesRes.domains.length, 1);
  assert.equal(salesRes.subnameOffers.length, 1);

  // Add available, listed, and auction domains to unsigned planning cart (via spy, zero browser writes)
  assert.equal((await registered.get('add_domain_to_planning_cart').execute({ name: '' })).added, false);
  const addedNew = await registered.get('add_domain_to_planning_cart').execute({ name: 'freshwebmcp' });
  assert.equal(addedNew.added, true);
  assert.equal(addedNew.unsignedPlanningOnly, true);
  const addedBuy = await registered.get('add_domain_to_planning_cart').execute({ name: 'forsale' });
  assert.equal(addedBuy.added, true);
  const addedBid = await registered.get('add_domain_to_planning_cart').execute({ name: 'bidding' });
  assert.equal(addedBid.added, true);
  assert.deepEqual(addedItems.map((x) => x.action), ['poaCheckout', 'poaBuy', 'poaBid']);
  const blockedOwned = await registered.get('add_domain_to_planning_cart').execute({ name: 'hub' });
  assert.equal(blockedOwned.added, false);
  ui.escrowMarket.push({ id: 'bad', name: 'brokenfixed', kind: 'fixed', status: 'OPEN', price: '5.000000', seller: ownerA, closes: 2_000_000 });
  ui.latestState.names.brokenfixed = { name: 'brokenfixed', activeId: dListed };
  assert.equal((await registered.get('add_domain_to_planning_cart').execute({ name: 'brokenfixed' })).added, false);

  // Non-POA mode fallback branches
  const regCap = capabilities(profileEngine());
  const regState = auctionState();
  ui.cap = regCap;
  ui.latestState = { ...regState, offers: offerState().offers };
  ui.cart = [];
  const regAuctions = await registered.get('list_active_auctions').execute();
  assert.equal(regAuctions.currency, 'units');
  assert.ok(regAuctions.current.length >= 1);
  const regSales = await registered.get('list_domains_for_sale').execute();
  assert.equal(regSales.currency, 'units');
  assert.ok(regSales.domains.length >= 1);
  const regAddNew = await registered.get('add_domain_to_planning_cart').execute({ name: 'brandnewroot' });
  assert.equal(regAddNew.added, true);
  const liveName = Object.values(regState.auctions)[0].name;
  const regAddBid = await registered.get('add_domain_to_planning_cart').execute({ name: liveName });
  assert.equal(regAddBid.added, true);
  assert.equal((await registered.get('add_domain_to_planning_cart').execute({ name: 'reservedname' })).added, false);
 } finally {
  Object.assign(ui, prevUi);
  globalThis.document = prevDoc;
  globalThis.localStorage = prevStorage;
 }
});

test('intro POA emoji variations pick per letter without immediate repeats and wire animationiteration swaps', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const renderMod = await import(`../reference-web/ui-render.js?v=${revision}`);
 const { INTRO_POA_VARIATIONS, pickIntroPoaEmoji, applySiteTitle } = renderMod;

 // Pool integrity for P, O, A
 for (const k of ['p', 'o', 'a']) {
  assert.ok(Array.isArray(INTRO_POA_VARIATIONS[k]) && INTRO_POA_VARIATIONS[k].length >= 5, `letter ${k} needs multiple emoji variations`);
  assert.equal(new Set(INTRO_POA_VARIATIONS[k]).size, INTRO_POA_VARIATIONS[k].length);
  const first = pickIntroPoaEmoji(k, '', () => 0);
  assert.equal(first, INTRO_POA_VARIATIONS[k][0]);
  const next = pickIntroPoaEmoji(k.toUpperCase(), first, () => 0);
  assert.notEqual(next, first, `letter ${k} variation must not repeat previous emoji`);
  assert.ok(INTRO_POA_VARIATIONS[k].includes(next));
 }
 // Fallback branches: unknown/empty letter, non-function random, NaN/0 rng
 assert.ok(INTRO_POA_VARIATIONS.p.includes(pickIntroPoaEmoji('', '', null)));
 assert.ok(INTRO_POA_VARIATIONS.p.includes(pickIntroPoaEmoji('z', INTRO_POA_VARIATIONS.p[0], () => Number.NaN)));

 // applySiteTitle paints #siteIntroRing + #siteIntroPoa, wires animationiteration once, and swaps on iteration
 const prevDoc = globalThis.document;
 const prevStorage = globalThis.localStorage;
 try {
  const makeNode = (tag, opts = {}) => {
   const listeners = new Map();
   return {
    tagName: tag.toUpperCase(),
    id: opts.id || '',
    className: opts.className || '',
    dataset: { ...(opts.dataset || {}) },
    attrs: {},
    children: [],
   get childNodes() { return node.children; },
    parentNode: null,
    textContent: opts.textContent || '',
    setAttribute(k, v) { this.attrs[k] = String(v); },
    replaceChildren(...kids) { this.children = [...kids]; },
    append(...kids) { for (const k of kids) { if (k && typeof k === 'object') k.parentNode = this; this.children.push(k); } },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    querySelectorAll(sel) { return sel === '.intro-poa' ? this.children : []; },
    listeners,
   };
  };
  const header = makeNode('header');
  const h1 = makeNode('h1', { id: 'siteTitle' });
  header.append(h1);
  const intro = makeNode('div', { id: 'siteIntro' });
  const ring = makeNode('div', { id: 'siteIntroRing' });
  const poaBox = makeNode('div', { id: 'siteIntroPoa' });
  const poaSpans = ['p', 'o', 'a'].map((letter) => makeNode('span', { className: 'intro-poa', dataset: { letter } }));
  poaBox.append(...poaSpans);
  const byId = new Map([['siteTitle', h1], ['siteIntro', intro], ['siteIntroRing', ring], ['siteIntroPoa', poaBox]]);
  globalThis.localStorage = { getItem: () => '', setItem: () => {} };
  globalThis.document = {
   title: '',
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => makeNode(tag),
  };

  applySiteTitle({ creative: true, random: () => 0.1 });
  assert.equal(ring.children.length, 10);
  const initial = poaSpans.map((s) => s.textContent);
  for (let i = 0; i < 3; i++) {
   const letter = ['p', 'o', 'a'][i];
   assert.ok(INTRO_POA_VARIATIONS[letter].includes(initial[i]));
   assert.equal(poaSpans[i].dataset.poaWired, '1');
   assert.equal(poaSpans[i].listeners.get('animationiteration')?.length, 1);
  }
  // Second call while still spinning refreshes picks without double-binding listeners
  applySiteTitle({ creative: true, random: () => 0.7 });
  for (const s of poaSpans) assert.equal(s.listeners.get('animationiteration')?.length, 1);
  // Firing animationiteration swaps each letter to a different variation
  for (let i = 0; i < 3; i++) {
   const before = poaSpans[i].textContent;
   poaSpans[i].listeners.get('animationiteration')[0]();
   assert.notEqual(poaSpans[i].textContent, before);
   assert.ok(INTRO_POA_VARIATIONS[['p', 'o', 'a'][i]].includes(poaSpans[i].textContent));
  }
  // Gracefully handles missing #siteIntroPoa container
  byId.delete('siteIntroPoa');
  applySiteTitle({ creative: false, random: () => 0.2 });
  assert.equal(ring.children.length, 10);
 } finally {
  await new Promise(r => setTimeout(r, 40));
  globalThis.document = prevDoc;
  globalThis.localStorage = prevStorage;
 }
});

test('dot-subdomain search preview dynamically ranks open subdomain offers, prices, availability, and prefix filters', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const { parseDotSubdomainQuery, buildDotSubdomainSuggestions } = await import(`../reference-web/ui-search.js?v=${revision}`);
 const prevDoc = globalThis.document;
 const prevCap = ui.cap;
 const prevState = ui.latestState;
 const prevMarket = ui.escrowMarket;
 const prevSubs = ui.escrowSubnames;
 const prevCart = ui.cart;
 const prevOwner = ui.knownOwner;
 const prevCleared = ui.ownerCleared;
 const prevRes = ui.reservedSet;
 try {
  globalThis.document = { getElementById: () => null };
  const seller = 'poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  const buyer = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const manifest = { sequences: { '🚀': '🚀' }, aliases: [{ canonical: '🚀', sequence: '🚀' }] };

  // Parser checks
  assert.deepEqual(parseDotSubdomainQuery('alice.', manifest), { label: 'alice', parentPrefix: '', trailingDot: true, stripped: 'alice.' });
  assert.deepEqual(parseDotSubdomainQuery('ALICE.MO', manifest), { label: 'alice', parentPrefix: 'mo', trailingDot: false, stripped: 'ALICE.MO' });
  assert.deepEqual(parseDotSubdomainQuery('poa:🚀.', manifest), { label: '🚀', parentPrefix: '', trailingDot: true, stripped: '🚀.' });
  for (const bad of ['', 'alice', '.', '.ai', 'a.b.c', 'bad!.', 'a'.repeat(33) + '.']) {
   assert.equal(parseDotSubdomainQuery(bad, manifest), null, bad);
  }

  const mkDeed = (name, ch, owner = seller, parentId = null) => ({
   id: ch.repeat(64), name, parentId, generation: 1, owner, version: 1, ownerVersion: 1,
   rights: { kind: 'permanent' }, rightsHash: 'f'.repeat(64), records: [], metadata: [],
  });
  const dDao = mkDeed('dao', '1');
  const dAgents = mkDeed('agents', '2');
  const dMoon = mkDeed('moon', '3');
  const dAi = mkDeed('ai', '4');
  const dMine = mkDeed('myroot', '5', buyer);
  const dTaken = mkDeed('chat.ai', '6', seller, dAi.id);
  const dResale = mkDeed('chat.agents', '7', seller, dAgents.id);

  ui.cap = {
   emojiManifest: manifest,
   poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } },
   escrow: { enabled: true, subnameSales: true },
   assets: { POA: { standardReserve: '100', premiumReserve: '1000' } },
   increment: { kind: 'eosStrict10' },
  };
  ui.reservedSet = new Set();
  ui.knownOwner = buyer;
  ui.ownerCleared = false;
  ui.cart = [];
  ui.latestState = {
   time: 1000,
   sequence: 10,
   names: Object.fromEntries([dDao, dAgents, dMoon, dAi, dMine, dTaken, dResale].map(d => [d.name, { name: d.name, activeId: d.id, auctionId: null, generation: 1, version: 1 }])),
   deeds: Object.fromEntries([dDao, dAgents, dMoon, dAi, dMine, dTaken, dResale].map(d => [d.id, d])),
   offers: {},
   auctions: {},
  };
  ui.escrowMarketServerTime = 1000;
  ui.escrowMarket = [
   { id: 'a'.repeat(64), name: 'chat.agents', kind: 'fixed', seller, status: 'OPEN', price: '150.000000', closes: 0, history: [] },
  ];
  ui.escrowSubnames = [
   { id: '1'.repeat(64), parent: 'dao', seller, price: '100.000000', status: 'OPEN' },
   { id: '2'.repeat(64), parent: 'agents', seller, price: '100.000000', status: 'OPEN' },
   { id: '3'.repeat(64), parent: 'moon', seller, price: '200.000000', status: 'OPEN' },
   { id: '4'.repeat(64), parent: 'ai', seller, price: '400.000000', status: 'OPEN' },
   { id: '5'.repeat(64), parent: 'myroot', seller: buyer, price: '100.000000', status: 'OPEN' },
  ];

  // Trailing dot previews ALL open subdomain-offer domains ordered: buyable cheapest-first, then own, then taken
  const all = buildDotSubdomainSuggestions('chat.');
  assert.deepEqual(all.items.map(x => [x.name, x.status, x.canAddToCart]), [
   ['chat.dao', 'subname-available', true],
   ['chat.agents', 'for-sale', true],
   ['chat.moon', 'subname-available', true],
   ['chat.myroot', 'own-subname', false],
   ['chat.ai', 'taken', false],
  ]);
  assert.equal(all.completion, '');

  // In-cart item stays buyable/visible and shows in-cart status
  ui.cart = [{ name: 'chat.dao', action: 'poaSubBuy', amount: '100.000000', params: { listingId: '1'.repeat(64) } }];
  const withCart = buildDotSubdomainSuggestions('chat.');
  assert.equal(withCart.items[0].status, 'in-cart');
  assert.equal(withCart.items[0].inCart, true);

  // Typing parent prefix after dot narrows dynamically without bogus unregistered exact row and sets ghost completion
  const filtered = buildDotSubdomainSuggestions('chat.m');
  assert.deepEqual(filtered.items.map(x => x.name), ['chat.moon', 'chat.myroot']);
  assert.equal(filtered.completion, 'chat.moon');

  // Non-POA registry child offers also preview with label restriction enforcement
  ui.cap = { ...ui.cap, poaOnly: { status: 'off' } };
  ui.cart = [];
  ui.latestState.offers = {
   o1: { id: 'o1', kind: 'child', parentId: dDao.id, owner: seller, price: '100', asset: 'POA', cancelled: false, uses: 0, maxUses: 10, validUntil: 9999, labels: null },
   o2: { id: 'o2', kind: 'child', parentId: dMoon.id, owner: seller, price: '250', asset: 'POA', cancelled: false, uses: 0, maxUses: 10, validUntil: 9999, labels: ['other'] },
   o3: { id: 'o3', kind: 'resale', parentId: dResale.id, owner: seller, price: '180', asset: 'POA', cancelled: false, uses: 0, maxUses: 1, validUntil: 9999 },
  };
  ui.latestState.auctions = {
   a1: { id: 'a1', name: 'chat.moon', status: 'live', asset: 'POA', reserve: '120', high: { amount: '140', payer: seller }, version: 1, seller },
  };
  const regDot = buildDotSubdomainSuggestions('alpha.');
  assert.deepEqual(regDot.items.map(x => [x.name, x.status, x.canAddToCart]), [
   ['alpha.dao', 'available', true],
   ['alpha.moon', 'unavailable', false],
  ]);
  const regChat = buildDotSubdomainSuggestions('chat.');
  assert.ok(regChat.items.some(x => x.name === 'chat.agents' && x.status === 'for-sale'));
  assert.ok(regChat.items.some(x => x.name === 'chat.moon' && x.status === 'auction'));

  // Substring match + exact closed parent + POA auction / own-fixed / in-cart branches
  ui.cap = { ...ui.cap, poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } } };
  ui.escrowMarket = [
   { id: 'a'.repeat(64), name: 'chat.agents', kind: 'fixed', seller, status: 'OPEN', price: '150.000000', closes: 0, history: [] },
   { id: 'b'.repeat(64), name: 'chat.moon', kind: 'auction', seller, status: 'OPEN', price: '100.000000', closes: 5000, high: { amount: '130.000000', payer: seller }, history: [] },
   { id: 'c'.repeat(64), name: 'chat.myroot', kind: 'fixed', seller: buyer, status: 'OPEN', price: '200.000000', closes: 0, history: [] },
   { id: 'd'.repeat(64), name: 'ownauc.dao', kind: 'auction', seller: buyer, status: 'OPEN', price: '100.000000', closes: 0, high: null, history: [] },
  ];
  ui.latestState.names['chat.myroot'] = { name: 'chat.myroot', activeId: '8'.repeat(64), auctionId: null, generation: 1, version: 1 };
  ui.latestState.deeds['8'.repeat(64)] = mkDeed('chat.myroot', '8', buyer, dMine.id);
  ui.latestState.names.closed = { name: 'closed', activeId: '9'.repeat(64), auctionId: null, generation: 1, version: 1 };
  ui.latestState.deeds['9'.repeat(64)] = mkDeed('closed', '9', seller);
  ui.cart = [{ name: 'chat.agents', action: 'poaBuy', amount: '150.000000', params: { auctionId: 'a'.repeat(64) } }];
  const richDot = buildDotSubdomainSuggestions('chat.');
  assert.ok(richDot.items.some(x => x.name === 'chat.agents' && x.status === 'in-cart'));
  assert.ok(richDot.items.some(x => x.name === 'chat.moon' && x.status === 'auction'));
  assert.ok(richDot.items.some(x => x.name === 'chat.myroot' && x.canAddToCart === false));
  const ownAucDot = buildDotSubdomainSuggestions('ownauc.');
  assert.ok(ownAucDot.items.some(x => x.name === 'ownauc.dao' && x.canAddToCart === false));
  const subStr = buildDotSubdomainSuggestions('chat.ao');
  assert.deepEqual(subStr.items.map(x => x.name), ['chat.dao']);
  const closedExact = buildDotSubdomainSuggestions('chat.closed');
  assert.equal(closedExact.items[0].status, 'subname');

  // Exercise DOM autocomplete, keyboard navigation, inline + Cart, and trailing-dot search card in Node DOM
  const searchMod = await import(`../reference-web/ui-search.js?v=${revision}`);
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const listeners = new Map(), attrs = new Map(), classes = new Set();
   const node = {
    tagName: tag.toUpperCase(), id, value: '', textContent: '', hidden: false, scrollTop: 0,
    dataset: {}, children: [],
    classList: {
     add: (...c) => c.forEach(x => classes.add(x)),
     remove: (...c) => c.forEach(x => classes.delete(x)),
     toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
    listeners,
    append: (...kids) => { for (const k of kids) if (k && typeof k === 'object') { k.parentElement = node; node.children.push(k); } },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    querySelectorAll: (sel) => {
     const out = [];
     const walk = (n) => {
      for (const ch of n.children || []) {
       if ((sel === '[role="option"]' && ch.getAttribute?.('role') === 'option') || (sel.startsWith('.') && ch.classList?.contains(sel.slice(1)))) out.push(ch);
       walk(ch);
      }
     };
     walk(node);
     return out;
    },
    querySelector: (sel) => {
     for (const p of sel.split(',')) {
      const m = node.querySelectorAll(p.trim());
      if (m.length) return m[0];
     }
     return null;
    },
    getBoundingClientRect: () => ({ top: 0, bottom: 100, left: 0, right: 100 }),
    getClientRects: () => [{ top: 0 }],
    closest: () => null,
   };
   if (id) byId.set(id, node);
   return node;
  };
  const input = mkEl('input', 'searchInput');
  const list = mkEl('ul', 'searchSuggestions');
  const ghost = mkEl('span', 'searchAutofill');
  const result = mkEl('div', 'searchResult');
  const statusEl = mkEl('p', 'searchResultStatus');
  mkEl('section', 'searchSection');
  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'location', { value: { pathname: '/', search: '', origin: 'https://poadomains.link' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { pushState: () => {}, replaceState: () => {} }, configurable: true });
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items: [] }) });
  globalThis.document = {
   activeElement: input,
   body: mkEl('body'),
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => mkEl(tag),
   createElementNS: (_ns, tag) => mkEl(tag),
   querySelectorAll: () => [],
   addEventListener: () => {},
   removeEventListener: () => {},
   dispatchEvent: () => true,
  };
  try {
   searchMod.wireSearchAutocomplete();
   input.value = 'chat.';
   searchMod.updateSearchSuggestions();
   assert.equal(list.hidden, false);
   assert.ok(list.children.length >= 4);
   // ArrowDown / ArrowUp / Escape / empty input
   const kd = input.listeners.get('keydown')[0];
   kd({ key: 'ArrowDown', preventDefault: () => {} });
   kd({ key: 'ArrowUp', preventDefault: () => {} });
   kd({ key: 'Escape', preventDefault: () => {} });
   assert.equal(list.hidden, true);
   input.value = 'chat.m';
   searchMod.updateSearchSuggestions();
   assert.equal(ghost.hidden, false);
   assert.equal(ghost.textContent, 'chat.moon ⇥');
   // Close suggestions & empty value
   input.value = '';
   searchMod.updateSearchSuggestions();
   assert.equal(list.hidden, true);
   // Scroll preservation on repeated dot query + non-dot searches (matching subdomains, roots, reserved, unavailable, non-POA)
   input.value = 'chat.';
   searchMod.updateSearchSuggestions();
   list.scrollTop = 24;
   searchMod.updateSearchSuggestions();
   assert.equal(list.scrollTop, 24);
   ui.reservedSet = new Set(['reservedword']);
   ui.cap.publicView = { unavailableNameKeys: ['hiddenword'], unavailableAccountKeys: [] };
   for (const q of ['dao', 'chat', 'ch', 'ha', 'ag', 'reservedword', 'hiddenword', 'chat.bad!', 'poa:newname']) {
    input.value = q;
    searchMod.updateSearchSuggestions();
   }
   // Non-POA dropdown suggestions (live auctions, child offers, resale offers, root reserve pricing)
   const savedCap = ui.cap;
   ui.cap = {
    ...savedCap,
    poaOnly: { status: 'off' },
    assets: { POA: { standardReserve: '100', premiumReserve: '1000' } },
    auctionWindows: { standard: { window: 3600, quiet: 1800 }, premium: { window: 7200, quiet: 3600 } },
   };
   ui.escrowMarketServerTime = 0;
   for (const q of ['alpha.', 'chat.', 'newroot', 'chat.moon']) {
    input.value = q;
    searchMod.updateSearchSuggestions();
   }
   ui.cap = savedCap;
   // Null/empty edge guards
   assert.equal(parseDotSubdomainQuery('chat.bad!', manifest).parentPrefix, 'bad!');
   assert.equal(parseDotSubdomainQuery(null, manifest), null);
   const tmpCap = ui.cap;
   ui.cap = null;
   assert.equal(buildDotSubdomainSuggestions('chat.'), null);
   searchMod.updateSearchSuggestions();
   ui.cap = tmpCap;
   searchMod.closeSearchSuggestions();
   assert.equal(list.hidden, true);
  } finally {
   globalThis.fetch = prevFetch;
   if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
   if (prevHist) Object.defineProperty(globalThis, 'history', prevHist);
  }
 } finally {
  await new Promise(r => setTimeout(r, 40));
  globalThis.document = prevDoc;
  ui.cap = prevCap;
  ui.latestState = prevState;
  ui.escrowMarket = prevMarket;
  ui.escrowSubnames = prevSubs;
  ui.cart = prevCart;
  ui.knownOwner = prevOwner;
  ui.ownerCleared = prevCleared;
  ui.reservedSet = prevRes;
 }
});

test('transient 502/503/504/network retry and gentle live-update revision check + toast work cleanly', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { fetchRetry, extractUiRevision, currentUiRevision, checkUiUpdate } = await import(`../reference-web/ui-core.js?v=${revision}`);
 const { showUiUpdateToast } = await import(`../reference-web/ui-poll.js?v=${revision}`);

 let calls = 0;
 const r503 = await fetchRetry('https://poadomains.link/v1/state', {
  retryDelayMs: 0,
  fetchImpl: async () => (++calls === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 }),
 });
 assert.equal(calls, 2);
 assert.equal(r503.status, 200);

 calls = 0;
 const rNet = await fetchRetry('https://poadomains.link/v1/state', {
  retryDelayMs: 0,
  fetchImpl: async () => { if (++calls === 1) throw new TypeError('connection reset'); return { ok: true, status: 200 }; },
 });
 assert.equal(calls, 2);
 assert.equal(rNet.status, 200);

 calls = 0;
 const r500 = await fetchRetry('https://poadomains.link/v1/state', {
  retryDelayMs: 0,
  fetchImpl: async () => (++calls, { ok: false, status: 500 }),
 });
 assert.equal(calls, 1);
 assert.equal(r500.status, 500);

 calls = 0;
 const abortErr = Object.assign(new Error('timeout'), { name: 'AbortError' });
 await assert.rejects(fetchRetry('https://poadomains.link/v1/state', {
  retryDelayMs: 0,
  fetchImpl: async () => { calls++; throw abortErr; },
 }), /timeout/);
 assert.equal(calls, 1);

 const revOld = extractUiRevision('<link href="/style.css?v=111111111111"><script src="/app.js?v=aaaaaaaaaaaa"></script>');
 const revNew = extractUiRevision('<link href="/style.css?v=222222222222"><script src="/app.js?v=bbbbbbbbbbbb"></script>');
 assert.equal(revOld, 'aaaaaaaaaaaa:111111111111');
 assert.equal(extractUiRevision('<html>no stamps</html>'), '');
 assert.equal(currentUiRevision({
  querySelector: (sel) => ({ getAttribute: () => sel.includes('script') ? '/app.js?v=aaaaaaaaaaaa' : '/style.css?v=111111111111' }),
 }), revOld);
 assert.equal(currentUiRevision(null), '');

 assert.equal(await checkUiUpdate({ base: 'https://poadomains.link', currentRev: '', fetchImpl: async () => assert.fail('no call') }), null);
 assert.equal(await checkUiUpdate({
  base: 'https://poadomains.link',
  currentRev: revOld,
  fetchImpl: async () => ({ ok: true, text: async () => '<link href="/style.css?v=111111111111"><script src="/app.js?v=aaaaaaaaaaaa"></script>' }),
 }), null);
 assert.equal(await checkUiUpdate({
  base: 'https://poadomains.link',
  currentRev: revOld,
  fetchImpl: async () => ({ ok: true, text: async () => '<link href="/style.css?v=222222222222"><script src="/app.js?v=bbbbbbbbbbbb"></script>' }),
 }), revNew);
 assert.equal(await checkUiUpdate({
  base: 'https://poadomains.link',
  currentRev: revOld,
  fetchImpl: async () => ({ ok: false, status: 503 }),
 }), null);
 assert.equal(await checkUiUpdate({
  base: 'https://poadomains.link',
  currentRev: revOld,
  fetchImpl: async () => { throw new Error('offline'); },
 }), null);

 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 try {
  const byId = new Map();
  let reloaded = false;
  const mkNode = (tag) => {
   const listeners = new Map(), attrs = new Map();
   const n = {
    tagName: tag.toUpperCase(), textContent: '', className: '', hidden: false, children: [],
    set id(v) { this._id = v; byId.set(v, this); },
    get id() { return this._id || ''; },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (t, fn) => listeners.set(t, fn),
    click: () => listeners.get('click')?.(),
    append: (...kids) => n.children.push(...kids),
   };
   return n;
  };
  const body = mkNode('body');
  globalThis.document = { body, getElementById: (id) => byId.get(id) ?? null, createElement: (t) => mkNode(t) };
  Object.defineProperty(globalThis, 'location', { value: { reload: () => { reloaded = true; } }, configurable: true });
  showUiUpdateToast(revNew);
  const toast = byId.get('uiUpdateToast');
  assert.ok(toast);
  assert.equal(toast.hidden, false);
  const [msg, refreshBtn, dismissBtn] = toast.children;
  assert.match(msg.textContent, /Site updated/);
  dismissBtn.click();
  assert.equal(toast.hidden, true);
  refreshBtn.click();
  assert.equal(reloaded, true);
 } finally {
  await new Promise(r => setTimeout(r, 40));
  globalThis.document = prevDoc;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
 }
});

test('COLRv1 emoji canvas probe, runtime fallback, manifest idea cache, and deferred large-state Explore panels work cleanly', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const renderMod = await import(`../reference-web/ui-render.js?v=${revision}`);
 const ideasMod = await import(`../reference-web/ideas-generator.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);

 // 1. probeXeroEmojiCanvas: colored pixels pass; blank or monochrome fail; unavailable context fails open
 const mkCanvas = (rgba) => ({
  width: 0, height: 0,
  getContext: () => ({
   clearRect() {}, fillText() {},
   getImageData: () => ({ data: new Uint8ClampedArray(rgba) }),
  }),
 });
 assert.equal(renderMod.probeXeroEmojiCanvas(mkCanvas([255, 80, 40, 255, 0, 0, 0, 0])), true);
 assert.equal(renderMod.probeXeroEmojiCanvas(mkCanvas([0, 0, 0, 0, 0, 0, 0, 0])), false);
 assert.equal(renderMod.probeXeroEmojiCanvas(mkCanvas([255, 255, 255, 255, 128, 128, 128, 255])), false);
 assert.equal(renderMod.probeXeroEmojiCanvas({ getContext: () => null }), true);
 assert.equal(renderMod.probeXeroEmojiCanvas({ getContext: () => { throw new Error('blocked'); } }), true);

 // 2. verifyXeroEmojiSupport activates data-emoji-fallback="system" if Xero Emoji loads blank
 const prevDoc = globalThis.document;
 const prevCap = ui.cap;
 const prevState = ui.latestState;
 const prevTab = ui.activeSectionTab;
 const prevExTab = ui.exploreTab;
 const prevRoute = ui.route;
 try {
  const docEl = { dataset: {} };
  const fontListeners = [];
  const faces = [{ family: '"Xero Emoji"', status: 'unloaded' }];
  const fakeFonts = {
   [Symbol.iterator]: () => faces[Symbol.iterator](),
   addEventListener: (ev, fn) => { if (ev === 'loadingdone') fontListeners.push(fn); },
  };
  globalThis.document = {
   documentElement: docEl,
   fonts: fakeFonts,
   createElement: (tag) => tag === 'canvas' ? mkCanvas([0, 0, 0, 0]) : {},
  };
  renderMod.verifyXeroEmojiSupport();
  assert.equal(docEl.dataset.emojiFallback, undefined);
  faces[0].status = 'loaded';
  for (const fn of fontListeners) fn();
  assert.equal(docEl.dataset.emojiFallback, 'system');

  // 3. ideaPools caches base emoji per manifest object and returns consistent pools
  const manifest = { sequences: { '🚀': '🚀', '🔥': '🔥' }, aliases: [{ canonical: '🚀', sequence: '🚀' }] };
  const p1 = ideasMod.ideaPools('', manifest);
  const p2 = ideasMod.ideaPools('', manifest);
  const p3 = ideasMod.ideaPools('space', manifest);
  assert.deepEqual(p1.emoji, p2.emoji);
  assert.ok(p1.emoji.includes('🚀'));
  assert.equal(p3.related, true);

  // 4. Large live snapshot (>80 names) defers hidden Explore panels until Explore / sub-tab is opened
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const el = {
    tagName: tag.toUpperCase(), id, className: '', textContent: '', value: '', hidden: false,
    dataset: {}, attrs: {}, children: [],
    get childNodes() { return this.children; },
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    replaceChildren(...kids) { this.children = [...kids]; },
    append(...kids) { this.children.push(...kids); },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
   };
   if (id) byId.set(id, el);
   return el;
  };
  for (const id of [
   'state', 'freshness', 'domainsServedCount', 'domainsServedSr', 'waitTimeFooter', 'waitTimeValue',
   'liveTicker', 'liveTickerTrack', 'recentActions', 'auctions', 'marketplace', 'marketplaceSubdomains',
   'names', 'exploreActions', 'stats', 'leaderboard', 'offers', 'history', 'balances',
   'liveAuctionsBadge', 'managedDomainsBadge', 'listingsCountBadge',
  ]) mkEl('div', id);
  globalThis.document = {
   documentElement: docEl,
   activeElement: null,
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => mkEl(tag),
   createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
   createDocumentFragment: () => mkEl('frag'),
   querySelectorAll: () => [],
  };
  const owner = 'poa1Owner2aB4cD6eF8gH1jK3mN5pQ7rS9tU2vW4xY6zA8b';
  const names = {}, deeds = {};
  for (let i = 0; i < 85; i++) {
   const name = `n${i}`, id = i.toString(16).padStart(64, '0');
   names[name] = { name, activeId: id, auctionId: null, generation: 1, version: 1 };
   deeds[id] = { id, name, parentId: null, generation: 1, owner, version: 1, ownerVersion: 1, rights: { kind: 'permanent' }, records: [], metadata: [] };
  }
  ui.cap = { emojiManifest: manifest, poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } }, escrow: { enabled: true } };
  ui.activeSectionTab = 'find';
  ui.exploreTab = 'names';
  ui.route = { kind: 'home' };
  renderMod.render({
   state: { revision: 'poa-mainnet-v1', sequence: 90, time: 1700000000, names, deeds, auctions: {}, offers: {}, bids: {}, receipts: {}, balances: {}, credits: {} },
   history: [], finality: 'registry-committed',
  });
  // While on Find tab, hidden Explore panels stay unbuilt (0 DOM bloat!)
  assert.equal(byId.get('state').textContent, '');
  assert.equal(byId.get('names').children.length, 0);
  assert.equal(byId.get('stats').children.length, 0);
  // Switching to Explore flushes stats + active Names tab on demand
  ui.activeSectionTab = 'explore';
  renderMod.syncExploreView();
  assert.ok(byId.get('stats').children.length > 0);
  assert.ok(byId.get('names').children.length > 0);
  // Switching Explore sub-tab to Raw State flushes #state on demand
  renderMod.setExploreTab('raw');
  assert.ok(byId.get('state').textContent.includes('"sequence": 90'));
  // markExploreMarketDirty updates immediately when Explore is active, defers when hidden
  ui.activeSectionTab = 'find';
  renderMod.markExploreMarketDirty();
  ui.activeSectionTab = 'explore';
  renderMod.markExploreMarketDirty();
  assert.ok(byId.get('leaderboard').children.length > 0);
 } finally {
  await new Promise(r => setTimeout(r, 40));
  globalThis.document = prevDoc;
  ui.cap = prevCap;
  ui.latestState = prevState;
  ui.activeSectionTab = prevTab;
  ui.exploreTab = prevExTab;
  ui.route = prevRoute;
 }
});

test('json() caches ETag, reuses data on 304 Not Modified, and bypasses with x-poa-fresh on manual refresh', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { json } = await import(`../reference-web/ui-core.js?v=${revision}`);
 const prevFetch = globalThis.fetch;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 try {
  const seen = [];
  let step = 0;
  Object.defineProperty(globalThis, 'location', { value: { href: 'https://poadomains.link/', origin: 'https://poadomains.link' }, configurable: true });
  globalThis.fetch = async (url, opts = {}) => {
   seen.push({ url, headers: opts.headers || {} });
   step++;
   if (step === 1) return { ok: true, status: 200, headers: new Headers({ etag: 'W/"s-1-abc"' }), json: async () => ({ sequence: 1 }) };
   if (step === 2) return { ok: false, status: 304, headers: new Headers({ etag: 'W/"s-1-abc"' }), json: async () => { throw new Error('no body on 304'); } };
   return { ok: true, status: 200, headers: new Headers({ etag: 'W/"s-2-def"' }), json: async () => ({ sequence: 2 }) };
  };
  const url = 'https://poadomains.link/v1/state?t=' + Date.now();
  const d1 = await json(url);
  assert.deepEqual(d1, { sequence: 1 });
  const d2 = await json(url);
  assert.deepEqual(d2, { sequence: 1 });
  assert.equal(seen[1].headers['if-none-match'], 'W/"s-1-abc"');
  const d3 = await json(url, { fresh: true });
  assert.deepEqual(d3, { sequence: 2 });
  assert.equal(seen[2].headers['x-poa-fresh'], '1');
  assert.equal(seen[2].headers['if-none-match'], undefined);
 } finally {
  globalThis.fetch = prevFetch;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
 }
});

test('leading-dot .word search, domain page .word checker with top options & costs, reserved domain info, and Manage future-price prompt', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const { parseLeadingDotSubdomainQuery, buildDotSubdomainSuggestions, runSearch } = await import(`../reference-web/ui-search.js?v=${revision}`);
 const { renderDomainPage } = await import(`../reference-web/ui-domain.js?v=${revision}`);
 const { renderManagement } = await import(`../reference-web/ui-manage.js?v=${revision}`);
 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
 const prevCap = ui.cap;
 const prevState = ui.latestState;
 const prevMarket = ui.escrowMarket;
 const prevSubs = ui.escrowSubnames;
 const prevCart = ui.cart;
 const prevOwner = ui.knownOwner;
 const prevCleared = ui.ownerCleared;
 const prevRes = ui.reservedSet;
 const prevDomain = ui.currentDomainName;
 try {
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const listeners = new Map(), attrs = new Map(), classes = new Set();
   const node = {
    tagName: tag.toUpperCase(), id, value: '', textContent: '', hidden: false, disabled: false,
    dataset: {}, children: [],
    classList: {
     add: (...c) => c.forEach(x => classes.add(x)),
     remove: (...c) => c.forEach(x => classes.delete(x)),
     toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
    listeners,
    append: (...kids) => { for (const k of kids) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.push(k); } else if (k !== undefined && k !== null) node.children.push({ textContent: String(k), children: [] }); } },
    prepend: (...kids) => { for (const k of kids.reverse()) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.unshift(k); } } },
    insertBefore: (k) => { node.prepend(k); return k; },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    remove: () => { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(c => c !== node); },
    querySelectorAll: (sel) => {
     const out = [];
     const walk = (n) => {
      for (const ch of n.children || []) {
       if (
        (sel === '.sub-bar input' && ch.tagName === 'INPUT' && n.classList?.contains('sub-bar')) ||
        (sel === '.sub-bar button' && ch.tagName === 'BUTTON' && n.classList?.contains('sub-bar')) ||
        (sel === '[data-sub-option]' && ch.dataset?.subOption) ||
        (sel === '[data-sub-live-available]' && ch.dataset?.subLiveAvailable) ||
        (sel === 'button[data-subname-list-btn]' && ch.tagName === 'BUTTON' && ch.dataset?.subnameListBtn) ||
        (sel === 'article.card' && ch.tagName === 'ARTICLE' && ch.classList?.contains('card')) ||
        (sel.startsWith('#') && ch.id === sel.slice(1)) ||
        (sel.startsWith('.') && ch.classList?.contains(sel.slice(1)))
       ) out.push(ch);
       walk(ch);
      }
     };
     walk(node);
     return out;
    },
    querySelector: (sel) => node.querySelectorAll(sel)[0] ?? null,
    contains: () => false,
    focus: () => {},
   };
   if (id) byId.set(id, node);
   return node;
  };
  const collectText = (n) => !n ? '' : [n.textContent || '', ...(n.children || []).map(collectText)].join(' ');

  for (const id of [
   'searchResult', 'searchResultStatus', 'domainSection', 'info-domainSection', 'domainCopyLink',
   'domainTitle', 'domainStatus', 'domainOwner', 'domainProfile', 'domainListing', 'domainSubdomains',
   'domainActions', 'domainOwnerTools', 'poaSellTools', 'poaSellActions', 'poaSellBtn', 'poaAuctionBtn',
   'poaSubnamePriceRow', 'poaSubnameTools', 'poaSubnameBtn', 'subnamePriceInput', 'subnamePromptBox',
   'subnamePromptStatus', 'unitSellTools', 'listingPromptStatus', 'listPriceInput', 'domainPreviousFields',
   'domainHistory', 'manageNames', 'manageOwner', 'manageOwnerClear', 'manageOwnerNotice',
   'manageListedSaleList', 'manageListedAuctionList', 'manageSubdomainsContent', 'manageSubdomainsHead',
   'managePromptPanel', 'managePrompt', 'managePromptMeta', 'copyManagePrompt', 'downloadManageJSON',
   'clearManagePrompt', 'managePromptStatus', 'floatingCartPanel',
   'couponRedeemTools', 'couponTargetInput', 'couponRedeemBtn', 'couponTargetLive', 'couponRedeemPromptBox',
   'couponRedeemStatus', 'marketplace', 'marketplaceSubdomains', 'marketplaceCoupons', 'marketTabDomains',
   'marketTabSubdomains', 'marketTabCoupons', 'marketCategoryFilters', 'marketControls', 'marketCount',
   'marketResetFilters', 'listingsCountBadge', 'listingsCountSr', 'names', 'exploreNamesCount',
   'exploreNamesReset', 'exploreNamesControls',
  ]) mkEl('div', id);
  byId.get('manageOwner').value = '';
  Object.defineProperty(globalThis, 'location', { value: { pathname: '/', search: '', origin: 'https://poadomains.link' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { pushState: () => {}, replaceState: () => {} }, configurable: true });
  globalThis.document = {
   activeElement: null,
   body: mkEl('body'),
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => mkEl(tag),
   createElementNS: (_ns, tag) => mkEl(tag),
   querySelectorAll: () => [],
   addEventListener: () => {},
   removeEventListener: () => {},
   dispatchEvent: () => true,
  };

  const seller = 'poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  const buyer = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const manifest = { sequences: { '🚀': '🚀' }, aliases: [{ canonical: '🚀', sequence: '🚀' }] };
  const mkDeed = (name, ch, owner = seller, parentId = null) => ({
   id: ch.repeat(64), name, parentId, generation: 1, owner, version: 1, ownerVersion: 1,
   rights: { kind: 'permanent' }, rightsHash: 'f'.repeat(64), records: [], metadata: [],
  });
  const dAi = mkDeed('ai', '1');
  const dDao = mkDeed('dao', '2');
  const dTaken = mkDeed('app.ai', '3', buyer, dAi.id);
  ui.cap = {
   emojiManifest: manifest,
   poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } },
   escrow: { enabled: true, subnameSales: true },
   assets: { POA: { standardReserve: '100', premiumReserve: '1000' } },
   increment: { kind: 'eosStrict10' },
  };
  ui.reservedSet = new Set(['poa']);
  ui.knownOwner = buyer;
  ui.ownerCleared = false;
  ui.cart = [];
  ui.escrowMarket = [];
  ui.escrowMarketServerTime = 1000;
  ui.latestState = {
   time: 1000, sequence: 10, offers: {}, auctions: {},
   names: Object.fromEntries([dAi, dDao, dTaken].map(d => [d.name, { name: d.name, activeId: d.id, auctionId: null, generation: 1, version: 1 }])),
   deeds: Object.fromEntries([dAi, dDao, dTaken].map(d => [d.id, d])),
  };
  ui.escrowSubnames = [
   { id: '1'.repeat(64), parent: 'dao', seller, price: '100.000000', status: 'OPEN', sold: [] },
   { id: '2'.repeat(64), parent: 'ai', seller, price: '200.000000', status: 'OPEN', sold: [{ name: 'app.ai', buyer, at: 900 }] },
  ];

  // 1. Leading-dot parser & suggestions (. , .ai , .pro , .poa)
  assert.deepEqual(parseLeadingDotSubdomainQuery('.', manifest), { word: '', leadingDot: true, stripped: '.' });
  assert.deepEqual(parseLeadingDotSubdomainQuery('.AI', manifest), { word: 'ai', leadingDot: true, stripped: '.AI' });
  assert.deepEqual(parseLeadingDotSubdomainQuery('poa:.🚀', manifest), { word: '🚀', leadingDot: true, stripped: '.🚀' });
  for (const bad of ['', 'ai', 'ai.', '..ai', '.a.b', '.bad!']) assert.equal(parseLeadingDotSubdomainQuery(bad, manifest), null, bad);

  const dotRoot = buildDotSubdomainSuggestions('.');
  assert.ok(dotRoot.items.some(x => x.parent === 'dao' && x.canAddToCart));
  assert.ok(dotRoot.items.some(x => x.parent === 'ai' && x.canAddToCart));
  const dotAi = buildDotSubdomainSuggestions('.ai');
  assert.equal(dotAi.items[0].parent, 'ai', 'exact open parent options come first');
  assert.ok(!dotAi.items.some(x => x.name === 'app.ai' && x.canAddToCart), 'already registered app.ai is not offered as available');
  assert.ok(dotAi.items.some(x => x.name === 'ai.dao' && x.canAddToCart), 'also checks ai under other open parents');
  const dotPro = buildDotSubdomainSuggestions('.pro');
  assert.deepEqual(dotPro.items.map(x => x.name), ['pro.dao', 'pro.ai']);
  const dotPoa = buildDotSubdomainSuggestions('.poa');
  assert.deepEqual(dotPoa.items.map(x => x.name), ['poa.dao', 'poa.ai']);

  // runSearch('.poa') renders preview card (not invalid-name error) with reserved notice + available options
  runSearch('.poa', false);
  const resHtmlText = collectText(byId.get('searchResult'));
  assert.match(resHtmlText, /poa is a reserved root/);
  assert.match(resHtmlText, /poa\.dao/);
  assert.match(resHtmlText, /100 POA/);

  // 2. Reserved domain page (/d/poa) shows Reserved in status, owner, and top-right "i" summary (never 100 POA)
  ui.currentDomainName = 'poa';
  renderDomainPage('poa');
  assert.match(byId.get('domainStatus').textContent, /Reserved/);
  assert.match(byId.get('domainOwner').textContent, /Reserved root domain/);
  assert.equal(byId.get('domainSubdomains').hidden, true);
  const poaSummary = collectText(byId.get('info-domainSection'));
  assert.match(poaSummary, /Reserved/);
  assert.doesNotMatch(poaSummary, /100 POA/);

  // 3. Parent domain page (/d/ai) supports .word live availability checker + top available options & costs
  ui.currentDomainName = 'ai';
  renderDomainPage('ai');
  const subBox = byId.get('domainSubdomains');
  assert.equal(subBox.hidden, false);
  const opts = subBox.querySelectorAll('[data-sub-option]');
  assert.ok(opts.length >= 4, 'top available options rendered');
  assert.ok(!opts.some(x => x.dataset.subOption === 'app.ai'), 'already registered app.ai excluded from top options');
  assert.match(collectText(opts[0]), /200 POA/);
  const subInput = subBox.querySelector('.sub-bar input');
  assert.equal(subInput.placeholder, '.word or yourname');
  subInput.value = '.pro';
  subInput.listeners.get('input')[0]();
  const liveAvail = subBox.querySelector('[data-sub-live-available]');
  assert.ok(liveAvail && liveAvail.dataset.subLiveAvailable === 'pro.ai');
  assert.match(collectText(liveAvail), /200 POA/);
  subInput.value = '.app';
  subInput.listeners.get('input')[0]();
  assert.match(collectText(subBox.querySelector('.sub-live')), /Already registered/);
  assert.equal(byId.get('poaSubnameBtn').textContent, '🧩 Update future price');

  // 4. Manage tab "Update future price prompt" includes cancel-sub THEN list-sub for future mints only
  byId.get('manageOwner').value = seller;
  renderManagement({ force: true });
  const subTools = byId.get('manageSubdomainsContent');
  const updateBtn = subTools.querySelectorAll('button[data-subname-list-btn]').find(b => b.dataset.subnameListBtn === 'ai');
  assert.ok(updateBtn, 'ai subname update button rendered');
  assert.match(updateBtn.textContent, /Update future price prompt/);
  await updateBtn.listeners.get('click')[0]();
  const promptText = byId.get('managePrompt').textContent;
  assert.ok(promptText.includes(`cancel-sub {listing:"${'2'.repeat(64)}"}`), 'cancels active listing first');
  assert.ok(promptText.includes('list-sub {parent:"ai", price:"200.000000"}'), 'lists new future price second');
  assert.match(promptText, /Future mints only/i);

  // 5. Manage Domain Builder gating & strict validation
  const { validateAccountOrDomainInput } = await import(`../reference-web/shared.js?v=${revision}`);
  const { validatedManageOwner } = await import(`../reference-web/ui-router.js?v=${revision}`);
  assert.match(validateAccountOrDomainInput(ui.latestState, 'a'.repeat(64), ui.cap).error, /Never paste a private key/);
  assert.match(validateAccountOrDomainInput(ui.latestState, 'one two three four five six seven eight nine ten eleven twelve', ui.cap).error, /Never paste a private key/);
  assert.match(validateAccountOrDomainInput(ui.latestState, 'poa1bad0OIladdr', ui.cap).error, /0, O, I, or l/);
  assert.match(validateAccountOrDomainInput(ui.latestState, 'poa1short', ui.cap).error, /36–48 chars/);
  assert.match(validateAccountOrDomainInput(ui.latestState, 'two words', ui.cap).error, /Remove spaces/);
  assert.match(validateAccountOrDomainInput(ui.latestState, 'unregisteredname', ui.cap).error, /not registered yet/);
  assert.equal(validateAccountOrDomainInput(ui.latestState, 'ai', ui.cap).owner, seller);

  // Locked when cleared or unvalidated; unlocked only for the matching owner
  ui.ownerCleared = true;
  ui.knownOwner = '';
  byId.get('manageOwner').value = '';
  assert.equal(validatedManageOwner(), '');
  renderDomainPage('ai');
  assert.equal(byId.get('domainOwnerTools').dataset.manageLocked, 'true');
  assert.equal(byId.get('poaSellBtn').disabled, true);
  assert.equal(byId.get('domainActions').querySelectorAll('.manage-domain-gear').length, 0);

  // Validating seller unlocks /d/ai tools and reveals ⚙️ Manage gear
  ui.ownerCleared = false;
  ui.knownOwner = seller;
  byId.get('manageOwner').value = 'ai';
  assert.equal(validatedManageOwner(), seller);
  renderDomainPage('ai');
  assert.equal(byId.get('domainOwnerTools').dataset.manageLocked, 'false');
  assert.equal(byId.get('poaSellBtn').disabled, false);
  assert.equal(byId.get('domainActions').querySelectorAll('.manage-domain-gear').length, 1);

  // Escrow list/auction buttons stay disabled on refresh() when manageLocked === "1"
  const pollSrc = readFileSync('reference-web/ui-poll.js', 'utf8');
  assert.match(pollSrc, /b\.dataset\.manageLocked=u\?"0":"1";const w=!u\|\|hd;b\.disabled!==w&&\(b\.disabled=w\)/);
  assert.match(pollSrc, /attributeFilter:\["disabled"\]/);

  // 6. Coupon UI helpers: 50 POA min for *.coupon, COUPON Listings tab & under-100 filter, redeemCoupon prompt
  const {
    isCouponName,
    poaListingAmount,
    buildRedeemCouponPrompt,
    extractCouponRedemptionTarget,
    filterAndSortListings,
    filterAndSortRegisteredNames,
    POA_COUPON_MIN_LISTING_PRICE,
  } = await import(`../reference-web/shared.js?v=${revision}`);
  assert.equal(POA_COUPON_MIN_LISTING_PRICE, '50.000000');
  assert.equal(isCouponName('amber.coupon'), true);
  assert.equal(isCouponName('coupon'), false);
  assert.equal(isCouponName('shop.ai'), false);
  assert.equal(poaListingAmount('50', 'amber.coupon'), '50.000000');
  assert.throws(() => poaListingAmount('49.99', 'amber.coupon'), /50 POA/);
  assert.throws(() => poaListingAmount('50', 'alpha'), /100 POA/);
  assert.equal(poaListingAmount('100', 'alpha'), '100.000000');
  const rdPrompt = buildRedeemCouponPrompt({
    couponName: 'amber.coupon',
    couponDeedId: '3'.repeat(64),
    couponVersion: 1,
    targetName: 'starlight',
    signer: seller,
    endpointUrl: 'https://poadomains.link',
  });
  assert.match(rdPrompt, /action "redeemCoupon"/);
  assert.match(rdPrompt, /"couponName": "amber\.coupon"/);
  assert.match(rdPrompt, /"targetName": "starlight"/);
  assert.equal(
    extractCouponRedemptionTarget({ retired: true, metadata: [{ document: { description: 'Redeemed for starlight' } }] }),
    'starlight',
  );
  const cpListings = filterAndSortListings(
    [
      { kind: 'coupon', name: 'amber.coupon', parent: 'coupon', price: '50.000000', priceMicros: 50_000_000n, seller, sellerLabel: '', createdAt: 1 },
      { kind: 'coupon', name: 'quartz.coupon', parent: 'coupon', price: '120.000000', priceMicros: 120_000_000n, seller, sellerLabel: '', createdAt: 2 },
    ],
    { tab: 'coupons', priceRange: 'under-100', isPoa: true },
  );
  assert.deepEqual(cpListings.map(x => x.name), ['amber.coupon']);
  const regNames = filterAndSortRegisteredNames(
    [
      { name: 'alpha', isSubdomain: false, isCoupon: false },
      { name: 'shop.ai', isSubdomain: true, isCoupon: false },
      { name: 'amber.coupon', isSubdomain: true, isCoupon: true },
    ],
    { type: 'coupons' },
  );
  assert.deepEqual(regNames.map(x => x.name), ['amber.coupon']);

  // 7. Node DOM coverage for /d/<word>.coupon redeem UI, retired coupon banner, Manage 🎟️ Redeem, COUPON Listings tab & Explore Coupons filter
  const { renderMarketplace, setMarketTab, renderExploreNames, setExploreNamesType } = await import(`../reference-web/ui-render.js?v=${revision}`);
  const dCouponRoot = mkDeed('coupon', 'c', 'poa1treasury11111111111111111111111111111111');
  const dAmberCoupon = mkDeed('amber.coupon', 'd', seller, dCouponRoot.id);
  const dUsedCoupon = {
    ...mkDeed('used.coupon', 'e', buyer, dCouponRoot.id),
    retired: true,
    metadata: [{ cid: 'b'.repeat(58), document: { description: 'Redeemed for starlight' } }],
  };
  ui.latestState.names['coupon'] = { name: 'coupon', activeId: dCouponRoot.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.names['amber.coupon'] = { name: 'amber.coupon', activeId: dAmberCoupon.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.names['used.coupon'] = { name: 'used.coupon', activeId: null, auctionId: null, generation: 1, version: 2 };
  ui.latestState.deeds[dCouponRoot.id] = dCouponRoot;
  ui.latestState.deeds[dAmberCoupon.id] = dAmberCoupon;
  ui.latestState.deeds[dUsedCoupon.id] = dUsedCoupon;

  // Active coupon domain page + redeem validator + prompt generator
  ui.currentDomainName = 'amber.coupon';
  renderDomainPage('amber.coupon');
  assert.equal(byId.get('couponRedeemTools').hidden, false);
  const cInp = byId.get('couponTargetInput');
  const cBtn = byId.get('couponRedeemBtn');
  const cLive = byId.get('couponTargetLive');
  const fireInput = (val) => { cInp.value = val; for (const fn of cInp.listeners.get('input') ?? []) fn(); };
  fireInput('');
  assert.equal(cLive.textContent, '');
  fireInput('bad!name');
  assert.match(cLive.textContent, /valid root domain/i);
  fireInput('sub.ai');
  assert.match(cLive.textContent, /no dots/i);
  fireInput('poa');
  assert.match(cLive.textContent, /reserved/i);
  fireInput('🚀');
  assert.match(cLive.textContent, /Premium/i);
  fireInput('ai');
  assert.match(cLive.textContent, /already registered/i);
  fireInput('starlight');
  assert.match(cLive.textContent, /FREE with this coupon/);
  for (const fn of cBtn.listeners.get('click') ?? []) await fn();
  assert.match(byId.get('couponRedeemPromptBox').textContent, /"action": "redeemCoupon"|redeemCoupon/);

  // Retired coupon domain page shows Redeemed banner & hides redeem tools
  ui.currentDomainName = 'used.coupon';
  renderDomainPage('used.coupon');
  assert.equal(byId.get('couponRedeemTools').hidden, true);
  assert.match(collectText(byId.get('domainOwner')), /Redeemed for/);

  // Manage panel shows 🎟️ Redeem shortcut for owned *.coupon
  ui.knownOwner = seller;
  ui.ownerCleared = false;
  byId.get('manageOwner').value = seller;
  renderManagement(ui.latestState);
  assert.match(collectText(byId.get('manageNames')), /🎟️ Redeem/);

  // Listings -> COUPON tab hides own listing for seller, shows 50 POA coupon card for buyer, and shows empty fallback
  globalThis.document.createDocumentFragment = () => mkEl('frag');
  ui.escrowMarket = [
    { id: '9'.repeat(64), name: 'amber.coupon', kind: 'fixed', status: 'OPEN', price: '50.000000', seller, closes: 0, createdAt: 1000 },
  ];
  setMarketTab('coupons', { render: false });
  renderMarketplace(ui.latestState);
  assert.match(collectText(byId.get('marketplaceCoupons')), /Currently Listed/);
  byId.get('manageOwner').value = '';
  ui.knownOwner = buyer;
  renderMarketplace(ui.latestState);
  assert.match(collectText(byId.get('marketTabCoupons')), /COUPON/);
  assert.match(collectText(byId.get('marketplaceCoupons')), /50 POA/);
  assert.equal(byId.get('marketCategoryFilters').hidden, true);

  // Empty COUPON tab notice
  ui.escrowMarket = [];
  renderMarketplace(ui.latestState);
  assert.match(collectText(byId.get('marketplaceCoupons')), /50 POA/);

  // Explore -> Names filtered to coupons
  setExploreNamesType('coupons');
  renderExploreNames(ui.latestState);
  assert.match(collectText(byId.get('names')), /1 Free Standard Domain Coupon/);
 } finally {
  await new Promise(r => setTimeout(r, 40));
  globalThis.document = prevDoc;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
  if (prevHist) Object.defineProperty(globalThis, 'history', prevHist);
  ui.cap = prevCap;
  ui.latestState = prevState;
  ui.escrowMarket = prevMarket;
  ui.escrowSubnames = prevSubs;
  ui.cart = prevCart;
  ui.knownOwner = prevOwner;
  ui.ownerCleared = prevCleared;
  ui.reservedSet = prevRes;
  ui.currentDomainName = prevDomain;
 }
});

test('inline subdomain builder stays on view, pins right-side removable parent tags with width cap, and auto-syncs cart subdomain parents', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { fitParentTagsToWidth } = await import(`../reference-web/shared.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const searchMod = await import(`../reference-web/ui-search.js?v=${revision}`);

 // 1. Pure width-fitting helper boundary tests
 assert.deepEqual(fitParentTagsToWidth([], 600).kept, []);
 assert.deepEqual(
  fitParentTagsToWidth([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }, { name: 'e' }], 0).kept.map(x => x.name),
  ['b', 'c', 'd', 'e'],
 );
 // Narrow mobile combo (240px): minInput=90 + rightReserve=50 => maxWidth=100px -> fits 1 newest tag (70px)
 const mobFit = fitParentTagsToWidth(
  [{ name: 'ai', width: 65 }, { name: 'dao', width: 70 }, { name: 'pro', width: 70 }],
  240,
 );
 assert.deepEqual(mobFit.kept.map(x => x.name), ['pro']);
 assert.deepEqual(mobFit.dropped.map(x => x.name), ['ai', 'dao']);
 // Wide desktop combo (700px): minInput=165 + rightReserve=50 => maxWidth=485px -> fits all 5
 const deskFit = fitParentTagsToWidth(
  [{ name: 'ai', width: 60 }, { name: 'dao', width: 65 }, { name: 'pro', width: 65 }, { name: 'bot', width: 65 }, { name: 'hub', width: 65 }],
  700,
 );
 assert.equal(deskFit.kept.length, 5);
 assert.equal(deskFit.dropped.length, 0);
 // Tiny container (<140px) keeps 0 tags cleanly without overflow
 assert.deepEqual(fitParentTagsToWidth([{ name: 'ai', width: 60 }], 120).kept, []);

 // 2. Node DOM integration for right-pinned tags, dropdown selection, cart sync, and inline taken-domain subdomain builder
 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
 const prevIH = Object.getOwnPropertyDescriptor(globalThis, 'innerHeight');
 const prevCap = ui.cap, prevState = ui.latestState, prevSubs = ui.escrowSubnames, prevMarket = ui.escrowMarket;
 const prevCart = ui.cart, prevOwner = ui.knownOwner, prevCleared = ui.ownerCleared, prevRes = ui.reservedSet;
 const prevPinned = ui.pinnedParents, prevDismissed = ui.pinnedParentsDismissed;
 try {
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const listeners = new Map(), attrs = new Map(), classes = new Set();
   const node = {
    tagName: tag.toUpperCase(), id, value: '', placeholder: '', textContent: '', hidden: false, disabled: false,
    dataset: {}, style: {}, children: [], clientWidth: 0, offsetWidth: 0,
    classList: {
     add: (...c) => c.forEach(x => classes.add(x)),
     remove: (...c) => c.forEach(x => classes.delete(x)),
     toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
    listeners,
    append: (...kids) => { for (const k of kids) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.push(k); } else if (k !== undefined && k !== null) node.children.push({ textContent: String(k), children: [] }); } },
    prepend: (...kids) => { for (const k of kids.reverse()) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.unshift(k); } } },
    insertBefore: (k) => { node.prepend(k); return k; },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    remove: () => { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(c => c !== node); },
    closest: (sel) => { let cur = node; while (cur) { if (sel.startsWith('.') && cur.classList?.contains(sel.slice(1))) return cur; cur = cur.parentNode; } return null; },
    querySelectorAll: (sel) => {
     const parts = sel.split(',').map(x => x.trim());
     const out = [];
     const walk = (n) => {
      for (const ch of n.children || []) {
       if (parts.some(p =>
        (p.startsWith('.') && ch.classList?.contains(p.slice(1))) ||
        (p.startsWith('#') && ch.id === p.slice(1)) ||
        (p === '[role="option"]' && ch.getAttribute?.('role') === 'option') ||
        (p === 'input' && ch.tagName === 'INPUT') ||
        (p === 'span' && ch.tagName === 'SPAN') ||
        (p === 'button' && ch.tagName === 'BUTTON')
       )) out.push(ch);
       walk(ch);
      }
     };
     walk(node);
     return out;
    },
    querySelector: (sel) => node.querySelectorAll(sel)[0] ?? null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: node.clientWidth || node.offsetWidth || 0, bottom: 40, width: node.clientWidth || node.offsetWidth || 0, height: 40 }),
    getClientRects: () => [{ width: 40, height: 40 }],
    contains: () => false,
    click: () => {},
    dispatchEvent: () => true,
    focus: () => { node.focused = true; },
   };
   if (id) byId.set(id, node);
   return node;
  };
  const collectText = (n) => !n ? '' : [n.textContent || '', ...(n.children || []).map(collectText)].join(' ');

  const combo = mkEl('div'); combo.className = 'search-combo'; combo.clientWidth = 680;
  const input = mkEl('input', 'searchInput');
  const tags = mkEl('div', 'searchParentTags'); tags.hidden = true;
  const af = mkEl('span', 'searchAutofill'); af.hidden = true;
  const list = mkEl('ul', 'searchSuggestions'); list.hidden = true;
  const result = mkEl('div', 'searchResult');
  mkEl('p', 'searchResultStatus');
  mkEl('div', 'floatingCartPanel');
  combo.append(af, input, tags);

  Object.defineProperty(globalThis, 'location', { value: { pathname: '/', search: '', origin: 'https://poadomains.link' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { pushState: () => {}, replaceState: () => {} }, configurable: true });
  Object.defineProperty(globalThis, 'innerHeight', { value: 900, configurable: true });
  globalThis.document = {
   activeElement: input,
   body: mkEl('body'),
   getElementById: (id) => byId.get(id) ?? mkEl('div', id),
   createElement: (tag) => mkEl(tag),
   createElementNS: (_ns, tag) => mkEl(tag),
   createTextNode: (t) => ({ textContent: String(t), children: [] }),
   createDocumentFragment: () => mkEl('frag'),
   querySelectorAll: () => [],
   addEventListener: () => {},
   removeEventListener: () => {},
   dispatchEvent: () => true,
  };

  const seller = 'poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf';
  const buyer = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const manifest = { sequences: { '🚀': '🚀' }, aliases: [{ canonical: '🚀', sequence: '🚀' }] };
  const mkDeed = (name, ch, owner = seller, parentId = null) => ({
   id: ch.repeat(64), name, parentId, generation: 1, owner, version: 1, ownerVersion: 1,
   rights: { kind: 'permanent' }, rightsHash: 'f'.repeat(64), records: [], metadata: [],
  });
  const dAi = mkDeed('ai', '1'), dDao = mkDeed('dao', '2'), dPro = mkDeed('pro', '3'), dSub = mkDeed('agent.ai', '4', buyer, dAi.id);
  ui.cap = {
   emojiManifest: manifest,
   poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } },
   escrow: { enabled: true, subnameSales: true },
   assets: { POA: { standardReserve: '100', premiumReserve: '1000' } },
   increment: { kind: 'eosStrict10' },
  };
  ui.reservedSet = new Set(['poa']);
  ui.knownOwner = buyer;
  ui.ownerCleared = false;
  ui.cart = [];
  ui.escrowMarket = [];
  ui.escrowMarketServerTime = 1000;
  ui.pinnedParents = [];
  ui.pinnedParentsDismissed = new Set();
  ui.latestState = {
   time: 1000, sequence: 10, offers: {}, auctions: {},
   names: Object.fromEntries([dAi, dDao, dPro, dSub].map(d => [d.name, { name: d.name, activeId: d.id, auctionId: null, generation: 1, version: 1 }])),
   deeds: Object.fromEntries([dAi, dDao, dPro, dSub].map(d => [d.id, d])),
  };
  ui.escrowSubnames = [
   { id: '1'.repeat(64), parent: 'ai', seller, price: '400.000000', status: 'OPEN', sold: [] },
   { id: '2'.repeat(64), parent: 'dao', seller, price: '100.000000', status: 'OPEN', sold: [] },
   { id: '3'.repeat(64), parent: 'pro', seller, price: '150.000000', status: 'OPEN', sold: [] },
  ];

  // Selecting 'ai' (which has open subdomains) from dropdown pins .ai on the right with ❌ and stays on Find
  searchMod.wireSearchAutocomplete();
  input.value = 'ai';
  searchMod.updateSearchSuggestions();
  assert.equal(list.hidden, false);
  const aiOpt = list.children[0];
  for (const fn of aiOpt.listeners.get('mousedown') ?? []) fn({ preventDefault: () => {} });
  assert.deepEqual(ui.pinnedParents, ['ai']);
  assert.equal(tags.hidden, false);
  assert.equal(input.value, '');
  assert.match(collectText(tags), /\.ai/);
  assert.match(collectText(tags), /❌/);
  assert.ok(result.querySelector('.sub-pinned-card'), 'inline pinned card stays on Find');

  // Typing 'dad' on left suggests dad.ai, primary dad, other subdomains under ai, and dad.dao inline (after 75ms debounce)
  input.value = 'dad';
  for (const fn of input.listeners.get('input') ?? []) fn();
  await new Promise(r => setTimeout(r, 95));
  const pinnedRes = searchMod.buildPinnedSubdomainSuggestions('dad');
  assert.equal(pinnedRes.pinnedItems[0].name, 'dad.ai');
  assert.equal(pinnedRes.primaryItem.name, 'dad');
  assert.ok(pinnedRes.otherParentItems.some(x => x.name === 'dad.dao'));
  assert.match(collectText(result), /dad\.ai/);
  assert.match(collectText(result), /Primary/);
  assert.match(collectText(result), /dad\.dao/);

  // Submitting adds dad.ai to cart while staying on the exact same inline view
  searchMod.submitSearchQuery();
  assert.ok(ui.cart.some(x => x.name === 'dad.ai' && x.action === 'poaSubBuy'));
  assert.ok(result.querySelector('.sub-pinned-card'));

  // Adding a subdomain from another open parent (dad.dao) to cart auto-loads .dao into search parent tags!
  ui.cart.push({ name: 'dad.dao', action: 'poaSubBuy', amount: '100.000000', params: { parent: 'dao', listingId: '2'.repeat(64) } });
  searchMod.syncSearchParentTags();
  assert.deepEqual(ui.pinnedParents, ['ai', 'dao']);

  // Narrow viewport width cap trims oldest tags cleanly so field never overflows
  combo.clientWidth = 230;
  searchMod.pinSearchParent('pro');
  assert.equal(ui.pinnedParents.length, 1);
  assert.deepEqual(ui.pinnedParents, ['pro']);
  combo.clientWidth = 680;

  // Clicking ❌ removes tag and records dismissal so cart sync won't immediately re-pin it
  const xBtn = tags.querySelector('.parent-tag-x');
  for (const fn of xBtn.listeners.get('click') ?? []) fn({ stopPropagation: () => {} });
  assert.deepEqual(ui.pinnedParents, []);
  assert.equal(tags.hidden, true);
  assert.equal(ui.pinnedParentsDismissed.has('pro'), true);

  // Backspace on empty input pops rightmost pinned tag
  searchMod.pinSearchParent('ai');
  input.value = '';
  for (const fn of input.listeners.get('keydown') ?? []) fn({ key: 'Backspace', preventDefault: () => {} });
  assert.deepEqual(ui.pinnedParents, []);

  // Taken root card (runSearch('ai')) keeps user on view to add multiple subdomains inline without bouncing!
  ui.cart = [];
  ui.pinnedParentsDismissed.clear();
  searchMod.runSearch('ai', true);
  const subOffer = result.querySelector('.sub-offer');
  assert.ok(subOffer);
  const subInp = subOffer.querySelector('input');
  const addBtn = subOffer.querySelectorAll('button').find(b => b.textContent.includes('Add to cart'));
  assert.ok(subInp && addBtn);
  subInp.value = 'dad';
  for (const fn of subInp.listeners.get('input') ?? []) fn();
  const liveBox = subOffer.querySelector('.sub-live-results');
  assert.match(collectText(liveBox), /dad\.ai/);
  assert.match(collectText(liveBox), /Primary/);
  assert.match(collectText(liveBox), /dad\.dao/);
  for (const fn of addBtn.listeners.get('click') ?? []) fn();
  assert.ok(ui.cart.some(x => x.name === 'dad.ai' && x.action === 'poaSubBuy'));
  assert.ok(result.querySelector('.sub-offer'), 'stayed on ai view instead of bouncing!');
  assert.ok(ui.pinnedParents.includes('ai'), 'adding dad.ai loaded .ai into search bar tags');

  // Inline row Add to cart for primary & other subdomain parent (dad.dao) also stays on view and loads .dao tag!
  const daoRowBtn = liveBox.querySelectorAll('button').find(b => b.dataset?.searchSubCart === 'dad.dao');
  assert.ok(daoRowBtn, 'dad.dao inline Add to cart row rendered');
  for (const fn of daoRowBtn.listeners.get('click') ?? []) fn();
  assert.ok(ui.cart.some(x => x.name === 'dad.dao' && x.action === 'poaSubBuy'));
  assert.ok(ui.pinnedParents.includes('dao'), 'adding dad.dao auto-loaded .dao into search bar tags');

  const priRowBtn = liveBox.querySelectorAll('button').find(b => b.dataset?.searchSubCart === 'dad');
  assert.ok(priRowBtn, 'primary root dad inline Add to cart row rendered');
  for (const fn of priRowBtn.listeners.get('click') ?? []) fn();
  assert.ok(ui.cart.some(x => x.name === 'dad' && x.action === 'poaCheckout'));

  // Clicking the .ai pill tag focuses searchInput and renders inline pinned card; invalid label shows warning cleanly
  const tagPill = tags.querySelector('.parent-tag-btn');
  assert.ok(tagPill);
  for (const fn of tagPill.listeners.get('click') ?? []) fn();
  assert.ok(result.querySelector('.sub-pinned-card'));
  const badRes = searchMod.buildPinnedSubdomainSuggestions('bad!name');
  assert.ok(badRes?.invalidError);
  const emptyRes = searchMod.buildPinnedSubdomainSuggestions('');
  assert.ok(emptyRes?.pinnedItems?.length > 0);
  // Pin button inside .sub-offer pins parent straight into search bar
  searchMod.runSearch('ai', true);
  const pinBtn = result.querySelector('.sub-parent-pin');
  assert.ok(pinBtn);
  for (const fn of pinBtn.listeners.get('click') ?? []) fn();
  assert.ok(ui.pinnedParents.includes('ai'));
  assert.ok(result.querySelector('.sub-pinned-card'));

  // Cover all remaining inline subdomain, quick-cart, unavailable, manage-own, background-refresh, and cart rendering branches
  const cartMod = await import(`../reference-web/ui-cart.js?v=${revision}`);
  // 1) Background refresh preserves active .sub-pinned-card and active .sub-offer focus
  searchMod.runSearch('ai', false);
  assert.ok(result.querySelector('.sub-pinned-card'));
  // 2) Multi-parent pinned suggestions on empty input + unavailable match (agent.ai) + quick-cart pills + keyboard navigation
  searchMod.pinSearchParent('dao');
  input.value = '';
  for (const fn of input.listeners.get('focus') ?? []) fn();
  assert.equal(list.hidden, false);
  searchMod.submitSearchQuery(); // empty submit with pinned parents keeps inline card
  assert.ok(result.querySelector('.sub-pinned-card'));
  input.value = 'agent';
  for (const fn of input.listeners.get('input') ?? []) fn();
  await new Promise(r => setTimeout(r, 95));
  assert.ok(list.children.length > 0);
  // Click quick-cart pill (available -> adds, in-cart -> opens floating cart)
  const quickPill = list.querySelectorAll('span').find(s => s.dataset?.quickCart === '1');
  if (quickPill) {
    for (const fn of quickPill.listeners.get('mousedown') ?? []) fn({ preventDefault: () => {}, stopPropagation: () => {} });
    for (const fn of quickPill.listeners.get('mousedown') ?? []) fn({ preventDefault: () => {}, stopPropagation: () => {} });
  }
  // Click unavailable agent.ai option & ArrowDown/ArrowUp/Escape/Enter paths
  for (const fn of input.listeners.get('keydown') ?? []) fn({ key: 'ArrowDown', preventDefault: () => {} });
  for (const fn of input.listeners.get('keydown') ?? []) fn({ key: 'ArrowUp', preventDefault: () => {} });
  for (const fn of input.listeners.get('keydown') ?? []) fn({ key: 'Escape', preventDefault: () => {} });
  assert.equal(list.hidden, true);
  input.value = 'bad!label';
  for (const fn of input.listeners.get('input') ?? []) fn();
  await new Promise(r => setTimeout(r, 95));
  assert.match(collectText(result), /valid|character|invalid|letter|name/i);
  // 3) .sub-offer edge branches: empty submit, invalid label, unavailable (agent.ai), in-cart (dad.ai), Enter key, & background guard
  searchMod.runSearch('ai', true);
  const so2 = result.querySelector('.sub-offer');
  const si2 = so2.querySelector('input');
  const ab2 = so2.querySelectorAll('button').find(b => b.textContent.includes('Add to cart'));
  si2.value = '';
  for (const fn of ab2.listeners.get('click') ?? []) fn();
  si2.value = 'bad!name';
  for (const fn of ab2.listeners.get('click') ?? []) fn();
  assert.match(collectText(so2), /valid subdomain/i);
  si2.value = 'agent';
  for (const fn of si2.listeners.get('input') ?? []) fn();
  for (const fn of ab2.listeners.get('click') ?? []) fn();
  assert.match(collectText(so2), /unavailable/i);
  const openRowBtn = so2.querySelectorAll('button').find(b => b.textContent.includes('Open page'));
  if (openRowBtn) for (const fn of openRowBtn.listeners.get('click') ?? []) fn();
  si2.value = 'dad';
  for (const fn of si2.listeners.get('input') ?? []) fn();
  for (const fn of ab2.listeners.get('click') ?? []) fn(); // already in cart -> opens floating cart
  si2.value = 'spark';
  for (const fn of si2.listeners.get('keydown') ?? []) fn({ key: 'Enter', preventDefault: () => {} });
  assert.ok(ui.cart.some(x => x.name === 'spark.ai'));
  // Click already-in-cart row button & pin parent button (+ .pro) inside live rows
  const inCartRowBtn = so2.querySelectorAll('button').find(b => b.textContent.includes('In cart'));
  if (inCartRowBtn) for (const fn of inCartRowBtn.listeners.get('click') ?? []) fn();
  globalThis.document.activeElement = si2;
  searchMod.runSearch('ai', false); // activeElement inside .sub-offer skips destructive rerender
  assert.ok(result.querySelector('.sub-offer'));
  globalThis.document.activeElement = input;
  // 4) POA fixed resale (poaBuy), POA auction (poaBid), and non-POA (announceAuction+bid, buyFixed, bid, fillChildOffer) + ui-cart lifecycle!
  const dSale = mkDeed('nova', '5'), dAuc = mkDeed('orbit', '6'), dLeg = mkDeed('legacy', '7');
  ui.latestState.names.nova = { name: 'nova', activeId: dSale.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.names.orbit = { name: 'orbit', activeId: dAuc.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.names.legacy = { name: 'legacy', activeId: dLeg.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.deeds[dSale.id] = dSale;
  ui.latestState.deeds[dAuc.id] = dAuc;
  ui.latestState.deeds[dLeg.id] = dLeg;
  ui.escrowMarket = [
    { id: '5'.repeat(64), kind: 'fixed', name: 'nova', seller, status: 'OPEN', price: '250.000000', closes: 0, createdAt: 100 },
    { id: '6'.repeat(64), kind: 'auction', name: 'orbit', seller, status: 'OPEN', price: '100.000000', minimumNextBid: '110.000001', closes: Date.now() + 3600000, high: { payer: buyer, amount: '100.000000' }, createdAt: 100 },
  ];
  cartMod.addToCart({ name: 'nova', action: 'poaBuy', auctionId: '5'.repeat(64) });
  cartMod.addToCart({ name: 'orbit', action: 'poaBid', auctionId: '6'.repeat(64), amount: '110.000001' });
  cartMod.setCartItemUseDeposit(0, true);
  cartMod.setFloatingCartOpen(true);
  cartMod.setFloatingCartOpen(false);
  cartMod.addDetailToCart({ name: 'orbit' });
  cartMod.addDetailToCart({ name: 'freshdetail' });
  assert.ok(ui.cart.some(x => x.name === 'freshdetail'));
  // Pause states: network hold, escrow held, registryReadFailed, and cartCopyBlocked
  ui.networkStatus = { level: 'down', hold: true, lastKnown: false };
  assert.equal(cartMod.cartPauseState().paused, true);
  ui.networkStatus = { level: 'online', hold: false, lastKnown: false };
  ui.escrowCaps = { enabled: true, held: true, holdReason: 'syncing' };
  assert.equal(cartMod.cartPauseState().escrowHeld, true);
  ui.escrowCaps = { enabled: true, held: false, paused: false };
  ui.registryReadFailed = true;
  assert.equal(cartMod.cartPauseState().registryReadFailed, true);
  ui.registryReadFailed = false;
  ui.lastLoadedAt = Date.now();
  assert.equal(typeof cartMod.cartCopyBlocked(), 'boolean');
  // Cart notices (purchased, removed, cleared) + syncCartWithState + removeCartAt + clearAllCart
  ui.cartNotice = { kind: 'purchased', names: ['dad.ai'], count: 1, at: Date.now(), seen: false };
  cartMod.renderCartNotices();
  cartMod.syncCartWithState(ui.latestState);
  const lenBefore = ui.cart.length;
  cartMod.removeCartAt(0);
  assert.equal(ui.cart.length, lenBefore - 1);
  cartMod.clearAllCart();
  assert.equal(ui.cart.length, 0);
  cartMod.clearCartNotice();
  // Cover ui-search-log.js (live-registry success/400/500/error + Available/auction/Owned/Reserved/unknown)
  const logMod = await import(`../reference-web/ui-search-log.js?v=${revision}`);
  const prevDemo = ui.demo, prevCfg = ui.configMode, prevBase = ui.base, prevFetch = globalThis.fetch;
  ui.demo = false; ui.configMode = 'live-registry'; ui.base = 'https://poadomains.link';
  const badge = mkEl('p'); badge.className = 'badge-ok'; result.replaceChildren(badge);
  const responses = [
    async () => ({ ok: true, status: 200, json: async () => ({ saved: true, key: 'k1' }) }),
    async () => ({ ok: false, status: 400, json: async () => ({}) }),
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => { throw new Error('offline'); },
    async () => ({ ok: true, status: 200, json: async () => ({ saved: false }) }),
  ];
  const samples = [
    ['Available now', 'q1'],
    ['Live auction', 'q2'],
    ['Owned by you', 'q3'],
    ['Taken', 'q4'],
    ['Other', 'q5'],
  ];
  for (let k = 0; k < samples.length; k++) {
    badge.textContent = samples[k][0];
    globalThis.fetch = responses[k];
    logMod.logSubmittedSearch(samples[k][1]);
  }
  logMod.logSubmittedSearch(''); // empty no-op
  logMod.logSubmittedSearch('q5'); // dedupe < 1s
  await new Promise(r => setTimeout(r, 20));
  ui.demo = prevDemo; ui.configMode = prevCfg; ui.base = prevBase; globalThis.fetch = prevFetch;
  // Non-POA mode cart items (announceAuction+bid, buyFixed, bid, fillChildOffer) + pinned primary non-POA
  const prevPoaOnly = ui.cap.poaOnly;
  ui.cap = {
    ...ui.cap,
    poaOnly: { status: 'off' },
    auctionWindows: { standard: { window: 3600, quiet: 600 }, premium: { window: 3600, quiet: 600 } },
  };
  ui.latestState.offers = {
    ['7'.repeat(64)]: { id: '7'.repeat(64), kind: 'resale', name: 'legacy', deedId: dLeg.id, seller, asset: 'POA', price: '200', cancelled: false, uses: 0, maxUses: 1, version: 1, validUntil: 999999999999 },
    ['8'.repeat(64)]: { id: '8'.repeat(64), kind: 'child', name: 'legacy', deedId: dLeg.id, seller, asset: 'POA', price: '50', cancelled: false, uses: 0, maxUses: 5, version: 1, labels: ['sub'], validUntil: 999999999999 },
  };
  ui.latestState.auctions = {
    ['9'.repeat(64)]: { id: '9'.repeat(64), name: 'liveauc', status: 'live', asset: 'POA', reserve: '100', version: 1, high: { bidder: seller, amount: '120' }, closesAt: 999999999999 },
  };
  cartMod.addToCart({ name: 'nonpoaroot', action: 'announceAuction+bid', amount: '100' });
  cartMod.addToCart({ name: 'legacy', action: 'buyFixed', amount: '200', offerId: '7'.repeat(64) });
  cartMod.addToCart({ name: 'liveauc', action: 'bid', amount: '133', auctionId: '9'.repeat(64) });
  cartMod.addToCart({ name: 'sub.legacy', action: 'fillChildOffer', amount: '50', offerId: '8'.repeat(64) });
  cartMod.addDetailToCart({ name: 'liveauc', auctionId: '9'.repeat(64) });
  cartMod.addDetailToCart({ name: 'anotherroot' });
  cartMod.renderCart();
  cartMod.renderFloatingCart();
  searchMod.selectSearchSuggestion('nonpoaroot');
  searchMod.selectSearchSuggestion('legacy');
  searchMod.selectSearchSuggestion('liveauc');
  // Own parent openManageParent branch + extra search/cart edge coverage
  ui.cap = { ...ui.cap, poaOnly: prevPoaOnly };
  ui.knownOwner = seller;
  const ownOpt = searchMod.buildPinnedSubdomainSuggestions('hello', ['ai']);
  assert.ok(ownOpt);
  searchMod.runSearch('ai', true);
  // Pin button (+ .pro) inside inline rows & dot/leading-dot edge inputs
  ui.knownOwner = buyer;
  searchMod.pinSearchParent('ai');
  searchMod.runSearch('poa:dad', true);
  searchMod.runSearch('poa', true);
  searchMod.runSearch('agent.ai', true);
  searchMod.runSearch('nova', true);
  searchMod.runSearch('orbit', true);
  // Exercise POA auction card bid validation + valid bid + queued auction + dot-preview cards (gt + be branches)
  const bidBtn = result.querySelector('#addToCartBtn');
  const bidInp = result.querySelector('input');
  if (bidBtn && bidInp) {
    bidInp.value = '5';
    for (const fn of bidBtn.listeners.get('click') ?? []) fn(); // below minimum
    bidInp.value = '200';
    for (const fn of bidBtn.listeners.get('click') ?? []) fn(); // valid poaBid
  }
  ui.escrowMarket.push({ id: 'a'.repeat(64), kind: 'auction', name: 'queuedauc', seller, status: 'OPEN', price: '100.000000', minimumNextBid: '100.000000', closes: 0, awaitingFirstBid: true, high: null, createdAt: 100 });
  const dQ = mkDeed('queuedauc', 'a');
  ui.latestState.names.queuedauc = { name: 'queuedauc', activeId: dQ.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.deeds[dQ.id] = dQ;
  searchMod.runSearch('queuedauc', true);
  searchMod.runSearch('dad.', true);
  searchMod.runSearch('.dad', true);
  searchMod.runSearch('.poa', true);
  searchMod.runSearch('.', true);
  searchMod.runSearch('freshpoaroot', true, { autoAdd: true });
  searchMod.runSearch('spark2.ai', true, { autoAdd: true });
  searchMod.runSearch('bad!!name', true);
  searchMod.runSearch('', true);
  // Exercise non-POA live auction card bid validation + valid bid + available root in non-POA
  ui.cap = { ...ui.cap, poaOnly: { status: 'off' }, auctionWindows: { standard: { window: 3600, quiet: 600 }, premium: { window: 3600, quiet: 600 } } };
  searchMod.runSearch('liveauc', true);
  const npBtn = result.querySelector('#addToCartBtn');
  const npInp = result.querySelector('input');
  if (npBtn && npInp) {
    npInp.value = '1';
    for (const fn of npBtn.listeners.get('click') ?? []) fn();
    npInp.value = '200';
    for (const fn of npBtn.listeners.get('click') ?? []) fn();
  }
  searchMod.runSearch('freshnonpoa', true, { autoAdd: true });
  searchMod.runSearch('legacy', true);
  ui.cap = { ...ui.cap, poaOnly: prevPoaOnly };
  // Exercise renderMarketplace, renderAuctions, renderExploreNames, renderDomainPage & renderOwnerPage for high branch coverage
  const renderMod = await import(`../reference-web/ui-render.js?v=${revision}`);
  const domainMod = await import(`../reference-web/ui-domain.js?v=${revision}`);
  ui.escrowMarket.push(
    { id: 'b'.repeat(64), kind: 'auction', name: 'doneauc', seller, status: 'SETTLED', price: '100.000000', closes: Date.now() - 3600000, high: { payer: buyer, amount: '150.000000' }, createdAt: 50, settledAt: Date.now() - 1000 },
    { id: 'c'.repeat(64), kind: 'fixed', name: 'agent.ai', seller: buyer, status: 'OPEN', price: '220.000000', closes: 0, createdAt: 90 },
  );
  for (const tab of ['domains', 'subdomains', 'coupons']) {
    renderMod.setMarketTab(tab, { render: false });
    renderMod.renderMarketplace(ui.latestState);
  }
  renderMod.setMarketTab('domains', { render: false });
  for (const atab of ['current', 'upcoming', 'past']) {
    renderMod.setAuctionTab(atab, { render: false });
    renderMod.renderAuctions(ui.latestState);
  }
  for (const etype of ['all', 'domains', 'subdomains', 'emoji', 'coupons']) {
    renderMod.setExploreNamesType(etype, { render: false });
    renderMod.renderExploreNames(ui.latestState);
  }
  for (const dname of ['freshpoaroot', 'ai', 'nova', 'orbit', 'queuedauc', 'agent.ai', 'poa']) {
    ui.currentDomainName = dname;
    domainMod.renderDomainPage(dname);
  }
  ui.knownOwner = seller;
  ui.currentDomainName = 'ai';
  domainMod.renderDomainPage('ai');
  domainMod.renderOwnerPage(seller);
  domainMod.renderOwnerPage(buyer);
  ui.knownOwner = buyer;
  ui.currentDomainName = null;
  // Exercise ui-manage.js locked/unlocked/listed/paused-profile/tab-switching branches (already loaded in coverage!)
  const manageMod = await import(`../reference-web/ui-manage.js?v=${revision}`);
  const mOwner = byId.get('manageOwner') ?? mkEl('input', 'manageOwner');
  mOwner.value = '';
  ui.knownOwner = '';
  manageMod.renderManagement(ui.latestState); // locked state
  mOwner.value = seller;
  ui.knownOwner = seller;
  manageMod.renderManagement(ui.latestState); // unlocked with listed nova (paused profile), auction orbit, open subname ai
  for (const mtab of ['domains', 'listed', 'subnames', 'deposits']) {
    manageMod.setManageTab(mtab, { render: true });
  }
  manageMod.setManageTab('domains', { render: false });
  mOwner.value = buyer;
  ui.knownOwner = buyer;
  assert.equal(searchMod.parseDotSubdomainQuery(''), null);
  assert.equal(searchMod.parseDotSubdomainQuery('a.b.c'), null);
  assert.equal(searchMod.parseDotSubdomainQuery('bad!.x'), null);
  assert.equal(searchMod.parseLeadingDotSubdomainQuery(''), null);
  assert.equal(searchMod.parseLeadingDotSubdomainQuery('.').word, '');
  assert.equal(searchMod.parseLeadingDotSubdomainQuery('a.b'), null);
  assert.equal(searchMod.buildPinnedSubdomainSuggestions('a.b', ['ai']), null);
  assert.equal(searchMod.buildPinnedSubdomainSuggestions('dad', []), null);
  // Cart deposit toggle, escrow freshness pause notices, handoff states, & purchased-cart auto-clear + owner inference
  cartMod.addToCart({ name: 'dad.ai', action: 'poaSubBuy', listingId: '1'.repeat(64) });
  cartMod.setCartItemUseDeposit('dad.ai', 'poaSubBuy', true);
  cartMod.setCartItemUseDeposit('dad.ai', 'poaSubBuy', false);
  ui.escrowCaps = { enabled: true, held: false, paused: true, freshness: { held: true, code: 'STALE', reason: 'Network freshness or verification is held: syncing' } };
  assert.equal(cartMod.cartPauseState().escrowHeld, true);
  ui.escrowCaps = { enabled: true, held: false, paused: false };
  ui.handoffPending = true;
  cartMod.updateHandoffAge();
  ui.handoffPending = false;
  ui.handoffError = 'retry';
  cartMod.updateHandoffAge();
  ui.handoffError = '';
  ui.handoffData = { generatedAt: Date.now() - 5000, mode: 'poa-only', items: ui.cart, text: 'prompt', json: '{}' };
  cartMod.updateHandoffAge();
  cartMod.updateCartCopyState();
  ui.cartNotice = { kind: 'removed', names: ['nova'], count: 1, at: Date.now(), seen: true };
  cartMod.renderCartNotices();
  ui.cartNotice = { kind: 'cleared', names: ['nova', 'orbit'], count: 2, at: Date.now(), seen: true };
  cartMod.renderCartNotices();
  ui.cartNotice = { kind: 'purchased', names: ['dad.ai'], count: 1, at: Date.now(), seen: false };
  cartMod.setFloatingCartOpen(true);
  cartMod.setFloatingCartOpen(false);
  // Mark dad.ai purchased on-chain so syncCartWithState partitions purchased items and infers owner
  const dDad = mkDeed('dad.ai', 'e', buyer, dAi.id);
  ui.latestState.names['dad.ai'] = { name: 'dad.ai', activeId: dDad.id, auctionId: null, generation: 1, version: 1 };
  ui.latestState.deeds[dDad.id] = dDad;
  cartMod.syncCartWithState(ui.latestState);
  cartMod.inferAnySettledCartOwner(ui.latestState);
  ui.handoffData = null;
  cartMod.downloadCartJSON();
  cartMod.clearAllCart();
 } finally {
  await new Promise(r => setTimeout(r, 40));
  globalThis.document = prevDoc;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
  if (prevHist) Object.defineProperty(globalThis, 'history', prevHist);
  ui.cap = prevCap; ui.latestState = prevState; ui.escrowSubnames = prevSubs; ui.escrowMarket = prevMarket;
  ui.cart = prevCart; ui.knownOwner = prevOwner; ui.ownerCleared = prevCleared; ui.reservedSet = prevRes;
  ui.pinnedParents = prevPinned; ui.pinnedParentsDismissed = prevDismissed;
  ui.networkStatus = { level: 'online', hold: false, lastKnown: false };
  ui.escrowCaps = null; ui.registryReadFailed = false; ui.cartNotice = null;
 }
});

test('Markdown + safe MDX profile engine renders all constructs safely, blocks XSS/tracking/phishing/overflow abuse, and wires live Manage preview & info popovers', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const md = await import(`../reference-web/ui-profile-md.js?v=${revision}`);
 const core = await import(`../reference-web/ui-core.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const { renderManagement } = await import(`../reference-web/ui-manage.js?v=${revision}`);
 const { renderDomainPage } = await import(`../reference-web/ui-domain.js?v=${revision}`);

 // 1. safeProfileHref allowlist & abuse blocks
 assert.deepEqual(md.safeProfileHref('/d/ai'), { href: '/d/ai', external: false, host: '' });
 assert.deepEqual(md.safeProfileHref('/d/agent.ai'), { href: '/d/agent.ai', external: false, host: '' });
 assert.deepEqual(md.safeProfileHref('/p/poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U'), { href: '/p/poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U', external: false, host: '' });
 assert.deepEqual(md.safeProfileHref('https://minepoa.com/docs?tab=1'), { href: 'https://minepoa.com/docs?tab=1', external: true, host: 'minepoa.com' });
 for (const bad of [
  '', '   ', 'http://insecure.example', 'javascript:alert(1)', 'data:text/html,<h1>hi</h1>',
  'vbscript:msgbox(1)', '//evil.com/x', '/d/../admin', '/d/ai?x=1', '/admin/secret',
  'https://user:pass@evil.com', 'https://evil.com/?token=abc', 'https://evil.com/?api_key=1',
  'https://evil.com/?secret=1', 'https://evil.com/?password=1', 'https://evil.com/?authorization=1',
  'https://evil.com/\u202e', 'https://evil.com/bad url', 'https://not a url',
  'https://a.example/' + 'x'.repeat(512),
 ]) {
  assert.equal(md.safeProfileHref(bad), null, `expected rejected href: ${bad}`);
 }

 // 2. stripProfileMarkdown parity
 assert.equal(md.stripProfileMarkdown(''), '');
 assert.equal(
  md.stripProfileMarkdown('# Title\n**Bold** *em* ~~old~~ `code` <Badge tone="gold">Pro</Badge> [Link](https://minepoa.com) <Divider />'),
  'Title Bold em old code Pro Link ·',
 );

 // 3. Build rich Node DOM harness for renderProfileBio, Manage live preview, and /d/<sub.domain>
 const prevDoc = globalThis.document;
 const prevFetch = globalThis.fetch;
 const prevCap = ui.cap, prevState = ui.latestState, prevOwner = ui.knownOwner, prevCleared = ui.ownerCleared;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
 try {
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ deposits: [], balance: '0' }), text: async () => '{}' });
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const listeners = new Map(), attrs = new Map(), classes = new Set();
   const node = {
    tagName: tag.toUpperCase(), id, value: '', textContent: '', hidden: false, disabled: false, isConnected: true,
    dataset: {}, children: [], style: {},
    classList: {
     add: (...c) => c.forEach(x => classes.add(x)),
     remove: (...c) => c.forEach(x => classes.delete(x)),
     toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
    listeners,
    append: (...kids) => { for (const k of kids) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.push(k); } else if (k !== undefined && k !== null) node.children.push({ tagName: '#TEXT', textContent: String(k), children: [] }); } },
    prepend: (...kids) => { for (const k of kids.reverse()) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.unshift(k); } } },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    remove: () => { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(c => c !== node); },
    querySelectorAll: (sel) => {
     const out = [];
     const walk = (n) => {
      for (const ch of n.children || []) {
       const tag = (ch.tagName || '').toLowerCase();
       if (
        sel === tag ||
        (sel.startsWith('.') && ch.classList?.contains(sel.slice(1))) ||
        (sel.startsWith('#') && ch.id === sel.slice(1)) ||
        (sel === '[data-profile-field="description"]' && ch.dataset?.profileField === 'description') ||
        (sel === '[data-profile-preview="1"]' && ch.dataset?.profilePreview === '1') ||
        (sel === '[data-mdx]' && Boolean(ch.dataset?.mdx))
       ) out.push(ch);
       walk(ch);
      }
     };
     walk(node);
     return out;
    },
    querySelector: (sel) => node.querySelectorAll(sel)[0] ?? null,
    contains: () => false,
    focus: () => {},
   };
   if (id) byId.set(id, node);
   return node;
  };
  const collectText = (n) => !n ? '' : [n.textContent || '', ...(n.children || []).map(collectText)].join('');
  Object.defineProperty(globalThis, 'location', { value: { pathname: '/', search: '', origin: 'https://poadomains.link' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { pushState: () => {}, replaceState: () => {} }, configurable: true });
  globalThis.document = {
   activeElement: null,
   body: mkEl('body'),
   getElementById: (id) => byId.get(id) ?? null,
   createElement: (tag) => mkEl(tag),
   createElementNS: (_ns, tag) => mkEl(tag),
   createTextNode: (v) => ({ tagName: '#TEXT', textContent: String(v), children: [] }),
   createDocumentFragment: () => mkEl('frag'),
   querySelectorAll: () => [],
   addEventListener: () => {},
   removeEventListener: () => {},
   dispatchEvent: () => true,
  };

  // Full Markdown + Safe MDX rendering
  const box = mkEl('div');
  const fullMd = [
   '# Main Title',
   '## Sub Title',
   '### Small Title',
   'Text with **bold**, *italic*, ~~strike~~, `inline()`, <Badge tone="mint">Mint</Badge> <Badge tone="gold">Gold</Badge> <Badge tone="muted">Muted</Badge> and <Badge>Default</Badge>.',
   'Line two in same paragraph with [Internal](/d/ai), [Safe](https://app.minepoa.com), [minepoa.com](https://app.minepoa.com), [poadomains.link](https://evil.phish/login), and <Link href="https://minepoa.com">Site</Link>.',
   '> Quoted line one',
   '> Quoted line two',
   '- Bullet A',
   '* Bullet B',
   '1. Step one',
   '2. Step two',
   '---',
   '```js',
   'const x = 1;',
   '```',
   '<Callout type="info" title="Notice">Single line callout</Callout>',
   '<Callout type="tip">',
   'Multi-line tip body',
   '</Callout>',
   '<Callout type="warn" title="Careful">',
   'Warn body',
   '</Callout>',
   '<Grid cols="3">',
   '<Card title="Left">Card one</Card>',
   '<Card title="Mid">Card two</Card>',
   '<Card title="Right">Card three</Card>',
   '</Grid>',
   '<Divider />',
   '<Grid cols="2">',
   '<Grid cols="2">Nested same tag</Grid>',
   '</Grid>',
  ].join('\n');
  md.renderProfileBio(box, fullMd);
  assert.equal(box.querySelectorAll('h4').length, 1);
  assert.equal(box.querySelectorAll('h5').length, 1);
  assert.equal(box.querySelectorAll('h6').length, 1);
  assert.equal(box.querySelectorAll('strong').length, 1);
  assert.equal(box.querySelectorAll('em').length, 1);
  assert.equal(box.querySelectorAll('del').length, 1);
  assert.equal(box.querySelectorAll('blockquote').length, 1);
  assert.equal(box.querySelectorAll('ul').length, 1);
  assert.equal(box.querySelectorAll('ol').length, 1);
  assert.equal(box.querySelectorAll('pre').length, 1);
  assert.equal(box.querySelectorAll('hr').length, 2);
  assert.ok(box.querySelectorAll('br').length >= 1);
  assert.equal(box.querySelectorAll('.md-b').length, 4);
  assert.equal(box.querySelectorAll('.md-c').length, 3);
  assert.equal(box.querySelectorAll('.md-k').length, 3);
  assert.equal(box.querySelectorAll('.md-g3').length, 1);
  assert.equal(box.querySelectorAll('.md-g').length, 1, '9th MDX block capped at 8');
  const nestBox = mkEl('div');
  md.renderProfileBio(nestBox, '<Grid cols="2">\n<Grid cols="2">Inner</Grid>\n</Grid>');
  assert.equal(nestBox.querySelectorAll('.md-g').length, 2, 'nested same-tag Grid parsed cleanly');
  const oneLineGrid = mkEl('div');
  md.renderProfileBio(oneLineGrid, '<Grid cols="2"><Card title="API">**Fast**</Card><Card title="Sec">Safe</Card></Grid>');
  assert.equal(oneLineGrid.querySelectorAll('.md-g').length, 1);
  assert.equal(oneLineGrid.querySelectorAll('.md-k').length, 2, 'single-line sibling Cards inside Grid render cleanly');
  const links = box.querySelectorAll('a');
  assert.equal(links.length, 5);
  assert.equal(links[0].href, '/d/ai');
  assert.equal(links[0].target, undefined);
  assert.equal(links[1].rel, 'noopener noreferrer nofollow ugc');
  assert.equal(links[1].target, '_blank');
  assert.equal(links[2].textContent, 'minepoa.com', 'valid subdomain does not append spoof suffix');
  assert.equal(links[3].textContent, 'poadomains.link (evil.phish)', 'mismatched domain label appends real hostname');
  assert.equal(links[4].dataset.mdx, 'link');

  // Anti-abuse & hostile payload rendering (zero script/img/iframe/a from unsafe URLs/props/unclosed tags/caps)
  const hostile = mkEl('div');
  const abuseInput = [
   '<script>alert(1)</script><img src=x onerror=alert(1)><iframe src="https://evil.com"></iframe>',
   '![tracker](https://evil.invalid/pixel.gif)',
   '[xss](javascript:alert(1)) [data](data:text/html,hi) [http](http://evil.com)',
   '<Callout type={alert(1)}>expr prop rejected</Callout>',
   '<Callout badattr>malformed prop rejected</Callout>',
   '<Callout type="info" extra junk>trailing junk rejected</Callout>',
   '<Callout type="info">unclosed tag degrades to text',
   '<Grid cols="2"><Card title="A"><Callout type="warn">Depth 3 rejected</Callout></Card></Grid>',
   ...Array.from({ length: 8 }, (_, i) => `# Heading ${i + 1}`),
   Array.from({ length: 15 }, (_, i) => `[L${i}](https://minepoa.com/${i})`).join(' '),
   Array.from({ length: 12 }, (_, i) => `<Badge>B${i}</Badge>`).join(' '),
  ].join('\n');
  md.renderProfileBio(hostile, abuseInput);
  assert.equal(hostile.querySelectorAll('script').length, 0);
  assert.equal(hostile.querySelectorAll('img').length, 0);
  assert.equal(hostile.querySelectorAll('iframe').length, 0);
  assert.equal(hostile.querySelectorAll('h4').length, 6, 'headings capped at 6');
  assert.equal(hostile.querySelectorAll('a').length, 12, 'links capped at 12');
  assert.equal(hostile.querySelectorAll('.md-b').length, 10, 'badges capped at 10');
  assert.ok(collectText(hostile).includes('![tracker](https://evil.invalid/pixel.gif)'), 'tracking image renders as inert text');
  assert.ok(collectText(hostile).includes('<script>alert(1)</script>'), 'raw HTML stays inert text');
  md.renderProfileBio(null, 'ignored');
  md.renderProfileBio(hostile, '   ');
  assert.equal(hostile.children.length, 0);

  // ui-core renderProfileBio fast path (plain text) & async lazy Markdown/MDX upgrade
  const bioEl = mkEl('div');
  core.renderProfileBio(null, 'x');
  core.renderProfileBio(bioEl, '   ');
  assert.equal(bioEl.children.length, 0);
  core.renderProfileBio(bioEl, 'Plain bio <script>alert(1)</script>');
  assert.equal(bioEl.children.length, 1);
  assert.equal(bioEl.children[0].tagName, 'P');
  assert.equal(bioEl.children[0].textContent, 'Plain bio <script>alert(1)</script>');
  core.renderProfileBio(bioEl, '**Bold** <Badge tone="gold">Pro</Badge>');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(bioEl.querySelectorAll('strong').length, 1);
  assert.equal(bioEl.querySelectorAll('.md-b').length, 1);
  // Cached second call renders synchronously
  core.renderProfileBio(bioEl, '<Callout type="tip">Instant</Callout>');
  assert.equal(bioEl.querySelectorAll('.md-c').length, 1);

  // ui-help.js "i" popovers document Markdown + safe MDX & anti-abuse rules
  const helpSrc = readFileSync('reference-web/ui-help.js', 'utf8');
  assert.match(helpSrc, /Markdown and safe MDX/i);
  assert.match(helpSrc, /<Callout>/);
  assert.match(helpSrc, /zero raw HTML/i);
  assert.match(helpSrc, /safe Markdown & MDX/i);

  // Subdomain (/d/agent.ai) bio renders Markdown + MDX & Manage editor shows live preview + "i" info
  for (const id of [
   'domainSection', 'info-domainSection', 'domainCopyLink', 'domainTitle', 'domainStatus', 'domainOwner',
   'domainProfile', 'domainListing', 'domainSubdomains', 'domainActions', 'domainOwnerTools',
   'poaSellTools', 'poaSellActions', 'poaSellBtn', 'poaAuctionBtn', 'poaSubnamePriceRow', 'poaSubnameTools',
   'poaSubnameBtn', 'subnamePriceInput', 'subnamePromptBox', 'subnamePromptStatus', 'unitSellTools',
   'listingPromptStatus', 'listPriceInput', 'domainPreviousFields', 'domainHistory', 'couponRedeemTools',
   'couponTargetInput', 'couponRedeemBtn', 'couponTargetLive', 'couponRedeemPromptBox', 'couponRedeemStatus',
   'manageNames', 'manageOwner', 'manageOwnerClear', 'manageOwnerNotice', 'manageListedSaleList',
   'manageListedAuctionList', 'manageSubdomainsContent', 'manageSubdomainsHead', 'managePromptPanel',
   'managePrompt', 'managePromptMeta', 'copyManagePrompt', 'downloadManageJSON', 'clearManagePrompt',
   'managePromptStatus', 'floatingCartPanel',
  ]) mkEl('div', id);
  const owner = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const parentDeed = { id: '1'.repeat(64), name: 'ai', parentId: null, generation: 1, owner, version: 1, ownerVersion: 1, rights: { kind: 'permanent' }, rightsHash: 'a'.repeat(64), records: [], metadata: [] };
  const subDeed = {
   id: '2'.repeat(64), name: 'agent.ai', parentId: parentDeed.id, generation: 1, owner, version: 1, ownerVersion: 1,
   rights: { kind: 'permanent' }, rightsHash: 'b'.repeat(64), records: [],
   metadata: [{
    cid: 'b' + 'c'.repeat(58),
    document: {
     schema: 'poa-domains.profile.v1', version: 1, name: 'agent.ai', rightsHash: 'b'.repeat(64),
     poa: owner, btc: null, eth: null, image: null,
     description: '## Subdomain Agent\n<Badge tone="mint">Live</Badge> [Parent](/d/ai)',
    },
   }],
  };
  ui.cap = { poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } }, escrow: { enabled: true, subnameSales: true }, emojiManifest: { sequences: {} } };
  ui.latestState = {
   time: 1000, sequence: 5, offers: {}, auctions: {},
   names: { ai: { name: 'ai', activeId: parentDeed.id, auctionId: null, generation: 1, version: 1 }, 'agent.ai': { name: 'agent.ai', activeId: subDeed.id, auctionId: null, generation: 1, version: 1 } },
   deeds: { [parentDeed.id]: parentDeed, [subDeed.id]: subDeed },
  };
  ui.knownOwner = owner;
  ui.ownerCleared = false;
  byId.get('manageOwner').value = owner;

  renderDomainPage('agent.ai');
  const profBio = byId.get('domainProfile').querySelector('.domain-profile-bio');
  assert.ok(profBio, 'subdomain renders .domain-profile-bio');
  assert.equal(profBio.querySelectorAll('h5').length, 1, 'subdomain renders Markdown heading');
  assert.equal(profBio.querySelectorAll('.md-b').length, 1, 'subdomain renders MDX Badge');
  assert.equal(profBio.querySelectorAll('a').length, 1, 'subdomain renders internal /d/ai link');
  assert.equal(profBio.querySelectorAll('a')[0].href, '/d/ai');

  renderManagement({ force: true });
  const manageNames = byId.get('manageNames');
  const descInputs = manageNames.querySelectorAll('[data-profile-field="description"]');
  const previews = manageNames.querySelectorAll('[data-profile-preview="1"]');
  assert.equal(descInputs.length, 2, 'both root and subdomain have profile description editors');
  assert.equal(previews.length, 2, 'both root and subdomain have live preview containers');
  descInputs[0].value = '<Callout type="tip">Updated **preview**</Callout>';
  for (const fn of descInputs[0].listeners.get('input') ?? []) fn();
  assert.equal(previews[0].hidden, false);
  assert.equal(previews[0].querySelectorAll('.md-c').length, 1);
  assert.equal(previews[0].querySelectorAll('strong').length, 1);
  assert.match(collectText(manageNames), /Markdown \+ safe MDX bio/);
  assert.match(collectText(manageNames), /2000 chars · 1 \/ 40 lines/);
 } finally {
  await new Promise(r => setTimeout(r, 130));
  globalThis.fetch = prevFetch;
  globalThis.document = prevDoc;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
  if (prevHist) Object.defineProperty(globalThis, 'history', prevHist);
  ui.cap = prevCap; ui.latestState = prevState; ui.knownOwner = prevOwner; ui.ownerCleared = prevCleared;
 }
});

test('cached subdomain index, O(1) sale lookup, memoized variantOwner, 75ms debounce, and red Unavailable owned subdomains', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const core = await import(`../reference-web/ui-core.js?v=${revision}`);
 const searchMod = await import(`../reference-web/ui-search.js?v=${revision}`);
 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
 const prevCap = ui.cap, prevState = ui.latestState, prevMarket = ui.escrowMarket, prevSubs = ui.escrowSubnames;
 const prevTime = ui.escrowMarketServerTime, prevCart = ui.cart, prevOwner = ui.knownOwner, prevCleared = ui.ownerCleared;
 const prevPinned = ui.pinnedParents, prevDismissed = ui.pinnedParentsDismissed, prevRes = ui.reservedSet;
 try {
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const listeners = new Map(), attrs = new Map(), classes = new Set();
   const node = {
    tagName: tag.toUpperCase(), id, value: '', placeholder: '', textContent: '', hidden: false, disabled: false,
    dataset: {}, style: {}, children: [], scrollTop: 0,
    classList: {
     add: (...c) => c.forEach(x => classes.add(x)),
     remove: (...c) => c.forEach(x => classes.delete(x)),
     toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
    listeners,
    append: (...kids) => { for (const k of kids) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.push(k); } else if (k !== undefined && k !== null) node.children.push({ textContent: String(k), children: [] }); } },
    prepend: (...kids) => { for (const k of kids.reverse()) { if (k && typeof k === 'object') { k.parentNode = node; k.parentElement = node; node.children.unshift(k); } } },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    remove: () => { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(c => c !== node); },
    closest: (sel) => { let cur = node; while (cur) { if (sel.startsWith('.') && cur.classList?.contains(sel.slice(1))) return cur; cur = cur.parentNode; } return null; },
    querySelectorAll: (sel) => {
     const out = [];
     const walk = (n) => {
      for (const c of n.children || []) {
       if (!c || typeof c !== 'object') continue;
       const ok = (sel === '[role="option"]' && c.getAttribute?.('role') === 'option')
        || (sel.startsWith('.') && c.classList?.contains(sel.slice(1)))
        || (c.tagName === sel.toUpperCase());
       if (ok) out.push(c);
       walk(c);
      }
     };
     walk(node);
     return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    focus() { globalThis.document.activeElement = node; },
   };
   if (id) byId.set(id, node);
   return node;
  };
  const collectText = (n) => !n ? '' : [n.textContent || '', ...(n.children || []).map(collectText)].join(' ');
  globalThis.document = {
   createElement: (t) => mkEl(t),
   getElementById: (id) => byId.get(id) ?? null,
   querySelector: () => null,
   querySelectorAll: () => [],
   activeElement: null,
  };
  Object.defineProperty(globalThis, 'location', { value: { origin: 'http://127.0.0.1:8787', pathname: '/', search: '', href: 'http://127.0.0.1:8787/' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { replaceState: () => {}, pushState: () => {} }, configurable: true });

  const input = mkEl('input', 'searchInput');
  const list = mkEl('ul', 'searchSuggestions'); list.hidden = true;
  const autofill = mkEl('span', 'searchAutofill'); autofill.hidden = true;
  const result = mkEl('div', 'searchResult');
  mkEl('div', 'searchParentTags').hidden = true;
  mkEl('div', 'ideasStatus');

  const owner = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const buyer = 'poa13YVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5V';
  const mkDeed = (name, id, parentId = null, deedOwner = owner) => ({
   id, name, parentId, generation: 1, owner: deedOwner, version: 1, ownerVersion: 1,
   rights: { kind: 'permanent' }, rightsHash: 'a'.repeat(64), records: [], metadata: [],
  });
  const now = 1_780_000_000_000;
  const couponId = 'c'.repeat(64);
  const voyId = 'v'.repeat(64);
  const emojiId = 'e'.repeat(64);
  const names = {
   coupon: { name: 'coupon', activeId: couponId, auctionId: null, generation: 1, version: 1 },
   voyager: { name: 'voyager', activeId: voyId, auctionId: null, generation: 1, version: 1 },
   '👍': { name: '👍', activeId: emojiId, auctionId: null, generation: 1, version: 1 },
  };
  const deeds = {
   [couponId]: mkDeed('coupon', couponId),
   [voyId]: mkDeed('voyager', voyId),
   [emojiId]: mkDeed('👍', emojiId),
  };
  const addSub = (subName, parentId, hexNum) => {
   const id = hexNum.toString(16).padStart(64, '0');
   names[subName] = { name: subName, activeId: id, auctionId: null, generation: 1, version: 1 };
   deeds[id] = mkDeed(subName, id, parentId, buyer);
   return id;
  };
  addSub('beacon.coupon', couponId, 1);
  addSub('spark.coupon', couponId, 2);
  addSub('nova.coupon', couponId, 3);
  addSub('old.coupon', couponId, 4);
  for (let i = 5; i <= 1200; i++) addSub(`sub${String(i).padStart(4, '0')}.coupon`, couponId, i);
  addSub('app.voyager', voyId, 9001);
  addSub('orphan.alias', voyId, 9002);

  const emojiOwnership = { multiMemberClasses: [['1F44D', ['1F44D', '1F44D 1F3FD']]] };
  ui.cap = {
   poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } },
   escrow: { enabled: true, subnameSales: true },
   emojiManifest: { sequences: { '👍': { canonical: '👍', category: 'people' }, '👍🏽': { canonical: '👍🏽', category: 'people' } } },
   emojiOwnership,
  };
  ui.latestState = { time: 2000, sequence: 100, offers: {}, auctions: {}, names, deeds };
  ui.escrowMarketServerTime = now;
  ui.escrowMarket = [
   { id: '1'.repeat(64), kind: 'fixed', status: 'OPEN', name: 'beacon.coupon', price: '50.000000', seller: buyer, high: null, closes: 0 },
   { id: '2'.repeat(64), kind: 'auction', status: 'OPEN', name: 'spark.coupon', price: '50.000000', seller: buyer, high: { amount: '80.000000', payer: owner }, closes: now + 600_000 },
   { id: '3'.repeat(64), kind: 'auction', status: 'OPEN', name: 'nova.coupon', price: '100.000000', seller: buyer, awaitingFirstBid: true, high: null, closes: 0 },
   { id: '4'.repeat(64), kind: 'auction', status: 'OPEN', name: 'old.coupon', price: '50.000000', seller: buyer, high: { amount: '60.000000', payer: owner }, closes: now - 1000 },
  ];
  ui.escrowSubnames = [];
  ui.cart = [];
  ui.pinnedParents = [];
  ui.pinnedParentsDismissed = new Set();
  ui.reservedSet = new Set();
  ui.knownOwner = '';
  ui.ownerCleared = true;

  // 1) Cached index returns identical reference & accurate O(1) lookups
  const subs1 = core.allPublicSubdomains();
  const subs2 = core.allPublicSubdomains();
  assert.strictEqual(subs1, subs2, 'allPublicSubdomains returns cached array reference');
  assert.equal(subs1.length, 1202);
  assert.deepEqual(core.subdomainRootsIndex(), ['alias', 'coupon', 'voyager']);
  assert.equal(core.subdomainSaleStatus('beacon.coupon')?.kind, 'fixed');
  assert.equal(core.subdomainSaleStatus('spark.coupon')?.kind, 'auction');
  assert.equal(core.subdomainSaleStatus('nova.coupon')?.kind, 'auction');
  assert.equal(core.subdomainSaleStatus('old.coupon'), null, 'expired auction excluded');
  assert.equal(core.subdomainSaleStatus('sub0005.coupon'), null, 'unlisted owned subdomain has no sale');
  const couponSubs = core.registeredSubdomainsOf('coupon');
  assert.equal(couponSubs.length, 1200);
  assert.deepEqual(couponSubs.slice(0, 3).map(s => s.name), ['beacon.coupon', 'nova.coupon', 'spark.coupon'], 'listed/auctioned subdomains sort first');
  const voySubs = core.registeredSubdomainsOf('voyager');
  assert.deepEqual(voySubs.map(s => s.name), ['app.voyager', 'orphan.alias'], 'parentId-linked children merged with parent-name children');

  // 2) Memoized ownershipView + ASCII fast path in variantOwner
  const ov1 = core.ownershipView();
  const ov2 = core.ownershipView();
  assert.strictEqual(ov1, ov2, 'ownershipView memoized per emojiOwnership reference');
  assert.equal(core.variantOwner('coupon'), null, 'ASCII fast path skips emoji index');
  assert.equal(core.variantOwner('👍🏽'), '👍', 'emoji variant conflict still caught');

  // 3) Autocomplete for "coupon" shows red Unavailable on owned subdomains, gold on listed, zero "🌿 Subdomain", zero duplicate non-indented .coupon rows
  searchMod.wireSearchAutocomplete();
  input.value = 'coupon';
  searchMod.updateSearchSuggestions();
  assert.equal(list.hidden, false);
  const rows = list.children.map(li => ({
   text: collectText(li).trim(),
   cls: li.className,
   status: li.dataset.status,
   indented: li.dataset.indented === 'true',
  }));
  assert.equal(rows[0].status, 'taken');
  assert.match(rows[0].cls, /\bis-unavailable\b/);
  assert.match(rows[0].text, /Unavailable/);
  const indentedCoupon = rows.filter(r => r.indented && r.text.includes('.coupon'));
  assert.equal(indentedCoupon.length, 3);
  assert.ok(indentedCoupon.every(r => !r.text.includes('🌿 Subdomain')), 'never renders green Subdomain label');
  const nonIndentedCoupon = rows.filter(r => !r.indented && /\.coupon\b/.test(r.text));
  assert.equal(nonIndentedCoupon.length, 0, 'zero duplicate non-indented *.coupon flood when coupon root is shown');

  // When unlisted owned subdomains appear under parent (e.g. voyager -> app.voyager), they render red Unavailable!
  input.value = 'voyager';
  searchMod.updateSearchSuggestions();
  const appRow = list.children.find(li => collectText(li).includes('app.voyager'));
  assert.ok(appRow, 'indented app.voyager rendered');
  assert.equal(appRow.dataset.status, 'taken');
  assert.match(appRow.className, /\bis-unavailable\b/);
  assert.match(collectText(appRow), /🔴 Unavailable/);
  assert.doesNotMatch(collectText(appRow), /🌿 Subdomain/);

  // Direct label match via lt(): unlisted sub0005.coupon -> red Unavailable; listed beacon.coupon -> For sale
  input.value = 'sub0005';
  searchMod.updateSearchSuggestions();
  const subMatch = list.children.find(li => collectText(li).includes('sub0005.coupon'));
  assert.ok(subMatch, 'label match finds sub0005.coupon');
  assert.equal(subMatch.dataset.status, 'taken');
  assert.match(subMatch.className, /\bis-unavailable\b/);
  assert.match(collectText(subMatch), /🔴 Unavailable/);

  input.value = 'beacon';
  searchMod.updateSearchSuggestions();
  const saleMatch = list.children.find(li => collectText(li).includes('beacon.coupon'));
  assert.ok(saleMatch, 'label match finds listed beacon.coupon');
  assert.equal(saleMatch.dataset.status, 'for-sale');
  assert.match(saleMatch.className, /\bis-auction\b/);
  assert.match(collectText(saleMatch), /For sale · 50 POA/);

  // 4) Non-POA registry mode O(1) sale index (resale offer + live auction) + cache invalidation
  ui.cap = { ...ui.cap, poaOnly: { status: 'off' }, increment: { numerator: 11, denominator: 10 }, reserve: '100' };
  const sub5Id = names['sub0005.coupon'].activeId;
  ui.latestState = {
   ...ui.latestState, sequence: 101,
   offers: { o1: { id: 'o1', kind: 'resale', parentId: sub5Id, price: '250', asset: 'POA', cancelled: false, uses: 0, maxUses: 1, validUntil: 9999 } },
   auctions: { a1: { id: 'a1', name: 'sub0006.coupon', status: 'live', reserve: '300', asset: 'POA', high: null } },
  };
  assert.equal(core.subdomainSaleStatus('sub0005.coupon')?.kind, 'fixed');
  assert.equal(core.subdomainSaleStatus('sub0006.coupon')?.kind, 'auction');
  assert.notStrictEqual(core.allPublicSubdomains(), subs1, 'cache invalidates on state/cap change');

  // 5) 75ms debounce coalescing, instant empty close, and ArrowDown -> type -> Enter clearing stale selection
  ui.cap = { ...ui.cap, poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } } };
  input.value = 'voyager';
  searchMod.updateSearchSuggestions();
  for (const fn of input.listeners.get('keydown') ?? []) fn({ key: 'ArrowDown', preventDefault: () => {} });
  for (const q of ['s', 'su', 'sub', 'sub0', 'sub0005']) {
   input.value = q;
   for (const fn of input.listeners.get('input') ?? []) fn();
  }
  await new Promise(r => setTimeout(r, 95));
  assert.ok(list.children.some(li => collectText(li).includes('sub0005.coupon')), 'debounced render reflects final query');
  input.value = '';
  for (const fn of input.listeners.get('input') ?? []) fn();
  assert.equal(list.hidden, true, 'empty input closes dropdown immediately');

  // 6) Scale performance: 10 hot autocomplete runs over 1,200 subdomains finish well under 150ms
  const t0 = performance.now();
  for (const q of ['co', 'cou', 'coup', 'coupo', 'coupon', 'sub00', 'sub001', 'sub0010', 'bea', 'voy']) {
   input.value = q;
   searchMod.updateSearchSuggestions();
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 150, `10 hot autocomplete passes over 1,200 subdomains took ${elapsedMs.toFixed(1)}ms (expected <150ms)`);
 } finally {
  searchMod.closeSearchSuggestions();
  await new Promise(r => setTimeout(r, 130));
  globalThis.document = prevDoc;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
  if (prevHist) Object.defineProperty(globalThis, 'history', prevHist);
  ui.cap = prevCap; ui.latestState = prevState; ui.escrowMarket = prevMarket; ui.escrowSubnames = prevSubs;
  ui.escrowMarketServerTime = prevTime; ui.cart = prevCart; ui.knownOwner = prevOwner; ui.ownerCleared = prevCleared;
  ui.pinnedParents = prevPinned; ui.pinnedParentsDismissed = prevDismissed; ui.reservedSet = prevRes;
 }
});

test('/d/<domain> bio embeds with avatar/placeholder, 🧬 More metadata & minimized profile updates, and long domain header overflow fit', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const md = await import(`../reference-web/ui-profile-md.js?v=${revision}`);
 const core = await import(`../reference-web/ui-core.js?v=${revision}`);
 const domMod = await import(`../reference-web/ui-domain.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const prevDoc = globalThis.document;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
 const prevCap = ui.cap, prevState = ui.latestState, prevMarket = ui.escrowMarket, prevRes = ui.reservedSet;
 try {
  const byId = new Map();
  const mkEl = (tag, id = '') => {
   const listeners = new Map(), attrs = new Map(), classes = new Set();
   const node = {
    tagName: tag.toUpperCase(), id, value: '', textContent: '', hidden: false, disabled: false,
    isConnected: true, dataset: {}, style: {}, children: [], clientWidth: 0, scrollWidth: 0,
    classList: {
     add: (...c) => c.forEach(x => classes.add(x)),
     remove: (...c) => c.forEach(x => classes.delete(x)),
     toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
     contains: (c) => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
    listeners,
    append: (...kids) => { for (const k of kids) { if (k && typeof k === 'object') { k.parentNode = node; node.children.push(k); } else if (k !== undefined && k !== null) node.children.push({ textContent: String(k), children: [] }); } },
    prepend: (...kids) => { for (const k of kids.reverse()) { if (k && typeof k === 'object') { k.parentNode = node; node.children.unshift(k); } } },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    remove: () => { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(c => c !== node); },
    querySelectorAll: (sel) => {
     const out = [];
     const walk = (n) => {
      for (const c of n.children || []) {
       if (!c || typeof c !== 'object') continue;
       const ok = (sel.startsWith('.') && c.classList?.contains(sel.slice(1)))
        || (sel.startsWith('[data-embed-domain]') && Boolean(c.dataset?.embedDomain))
        || (c.tagName === sel.toUpperCase());
       if (ok) out.push(c);
       walk(c);
      }
     };
     walk(node);
     return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
   };
   if (id) byId.set(id, node);
   return node;
  };
  const collectText = (n) => !n ? '' : [n.textContent || '', ...(n.children || []).map(collectText)].join(' ');
  globalThis.document = {
   createElement: (t) => mkEl(t),
   createElementNS: (_, t) => mkEl(t),
   createTextNode: (v) => ({ textContent: String(v), children: [] }),
   getElementById: (id) => byId.get(id) ?? null,
   querySelector: () => null,
   querySelectorAll: () => [],
  };
  Object.defineProperty(globalThis, 'location', { value: { origin: 'https://poadomains.link', pathname: '/d/foundry', search: '', href: 'https://poadomains.link/d/foundry' }, configurable: true });

  // 1) Parse & render bare /d/xeroemoji, trailing punctuation, explicit [xeroemoji](/d/xeroemoji), <Link>, code immunity, traversal rejection, SPA nav
  const navCalls = [];
  const box = mkEl('div');
  md.renderProfileBio(
   box,
   'Visit /d/xeroemoji. Also /d/gratitude.coupon, [xeroemoji](/d/xeroemoji), <Link href="/d/army">/d/army</Link>, [Parent](/d/ai), `/d/incode`, /d/../bad, and https://poadomains.link/d/rawurl',
   {
    createDomainAvatar: (name) => { const av = mkEl('span'); av.className = 'domain-header-avatar domain-header-avatar-xs'; av.dataset.avatarFor = name; return av; },
    isRegisteredDomain: (name) => name === 'xeroemoji',
    navigateDomain: (name) => navCalls.push(name),
   },
  );
  const embeds = box.querySelectorAll('[data-embed-domain]');
  assert.deepEqual(embeds.map(e => e.dataset.embedDomain), ['xeroemoji', 'gratitude.coupon', 'xeroemoji', 'army']);
  assert.equal(embeds[0].querySelector('.domain-header-avatar').dataset.avatarFor, 'xeroemoji');
  assert.match(embeds[0].querySelector('.domain-tile').className, /\bis-registered\b/);
  assert.doesNotMatch(embeds[1].querySelector('.domain-tile').className, /\bis-registered\b/);
  // Trailing period left outside embed link
  assert.match(collectText(box), /xeroemoji\s*\./);
  // Inline code `/d/incode` stays <code>, not embedded; /d/../bad stays plain text
  assert.equal(box.querySelectorAll('code').length, 1);
  assert.equal(box.querySelectorAll('code')[0].textContent, '/d/incode');
  // Custom label [Parent](/d/ai) keeps label + wires SPA nav
  const links = box.querySelectorAll('a');
  const parentLink = links.find(a => a.textContent === 'Parent');
  assert.ok(parentLink && parentLink.href === '/d/ai');
  for (const fn of embeds[0].listeners.get('click') ?? []) fn({ preventDefault: () => {} });
  for (const fn of parentLink.listeners.get('click') ?? []) fn({ preventDefault: () => {} });
  assert.deepEqual(navCalls, ['xeroemoji', 'ai']);

  // Standalone fallback without createDomainAvatar renders placeholder initial glyph
  const boxFallback = mkEl('div');
  md.renderProfileBio(boxFallback, 'Check /d/xeroemoji');
  const fbEmbed = boxFallback.querySelector('[data-embed-domain]');
  assert.ok(fbEmbed && fbEmbed.querySelector('.domain-avatar-glyph')?.textContent === 'X');

  // 2) ui-core renderProfileBio triggers on single-line bare /d/xeroemoji
  const bioHost = mkEl('div');
  core.renderProfileBio(bioHost, 'Single line /d/xeroemoji');
  await new Promise(r => setTimeout(r, 30));
  assert.ok(bioHost.querySelector('[data-embed-domain]')?.dataset.embedDomain === 'xeroemoji');

  // 3) ui-domain renders 🧬 More on metadata + minimizes previous profile updates behind 🧬 More + sets is-long-title/is-tight-title on overflow
  for (const id of [
   'domainSection', 'domainTitle', 'domainCopyLink', 'domainStatus', 'domainOwner', 'domainProfile',
   'domainListing', 'domainSubdomains', 'domainActions', 'domainOwnerTools', 'domainOwnerLockNotice',
   'poaSellTools', 'poaSellActions', 'poaSellBtn', 'poaAuctionBtn', 'poaSubnamePriceRow', 'poaSubnameTools',
   'poaSubnameBtn', 'subnamePriceInput', 'subnamePromptBox', 'subnamePromptStatus', 'unitSellTools',
   'listingPromptStatus', 'listPriceInput', 'domainPreviousFields', 'domainHistory', 'couponRedeemTools',
  ]) mkEl('div', id);
  const owner = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const fId = '9'.repeat(64);
  ui.cap = { poaOnly: { status: 'on', newNames: { standard: '100.000000', premium: '1000.000000' } }, escrow: { enabled: true, subnameSales: true }, emojiManifest: { sequences: {} } };
  ui.escrowMarket = [];
  ui.reservedSet = new Set();
  ui.latestState = {
   time: 2000, sequence: 10, offers: {}, auctions: {},
   names: { foundry: { name: 'foundry', activeId: fId, auctionId: null, generation: 1, version: 3 } },
   deeds: {
    [fId]: {
     id: fId, name: 'foundry', parentId: null, generation: 1, owner, version: 3, ownerVersion: 1,
     rights: { kind: 'permanent' }, rightsHash: 'a'.repeat(64), records: [],
     metadata: [
      { cid: 'b' + '1'.repeat(58), document: { schema: 'poa-domains.profile.v1', version: 1, name: 'foundry', rightsHash: 'a'.repeat(64), poa: owner, btc: null, eth: null, description: 'Old v1', image: null } },
      { cid: 'b' + '2'.repeat(58), document: { schema: 'poa-domains.profile.v1', version: 1, name: 'foundry', rightsHash: 'a'.repeat(64), poa: owner, btc: null, eth: null, description: 'Current /d/xeroemoji', image: null } },
     ],
    },
   },
  };
  domMod.renderDomainPage('foundry');
  assert.equal(byId.get('domainProfile').querySelector('summary')?.textContent, '🧬 More');
  const prevDetails = byId.get('domainPreviousFields').querySelector('details');
  assert.ok(prevDetails && prevDetails.classList.contains('domain-prev-more'));
  assert.equal(prevDetails.querySelector('summary')?.textContent, '🧬 More');
  assert.match(collectText(prevDetails), /Old v1/);
  // Simulate overflowing domain title -> is-long-title + is-tight-title applied cleanly
  const titleEl = byId.get('domainTitle');
  const origRC = titleEl.replaceChildren.bind(titleEl);
  titleEl.replaceChildren = (...kids) => { origRC(...kids); };
  const prevSec = byId.get('domainSection');
  // Patch domain-name widths via createElement hook on next render
  const origCE = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
   const el = origCE(tag);
   if (tag === 'a') { el.clientWidth = 140; el.scrollWidth = 230; }
   return el;
  };
  domMod.renderDomainPage('foundry');
  assert.equal(prevSec.classList.contains('is-long-title'), true);
  assert.equal(prevSec.classList.contains('is-tight-title'), true);

  // Verify domain profile + archived profile both wrap POA: inside .domain-profile-fields (top divider above POA:)
  assert.ok(byId.get('domainProfile').querySelector('.domain-profile-fields'), 'domain profile renders .domain-profile-fields');
  assert.ok(prevDetails.querySelector('.domain-profile-fields'), 'archived previous profile renders .domain-profile-fields');
  const styleCss = readFileSync('reference-web/style.css', 'utf8');
  assert.match(styleCss, /\.domain-profile-fields,\.domain-more\{margin-top:\.65rem;padding-top:\.45rem;border-top:var\(--b2\)\}/);
  assert.match(styleCss, /\.sub-pg\{display:flex;align-items:center;justify-content:space-between\}/);

  // 4) Subdomain list pagination: <=50 renders all without pager; >50 renders 50/page with top-right ⬅️ / ➡️ arrows
  globalThis.document.createElement = origCE;
  const makeSubState = (parent, count) => {
   const pid = '7'.repeat(64);
   const names = { [parent]: { name: parent, activeId: pid, auctionId: null, generation: 1, version: 1 } };
   const deeds = {
    [pid]: {
     id: pid, name: parent, parentId: null, generation: 1, owner, version: 1, ownerVersion: 1,
     rights: { kind: 'permanent' }, rightsHash: 'a'.repeat(64), records: [], metadata: [],
    },
   };
   for (let k = 0; k < count; k++) {
    const lbl = `item${String(k).padStart(4, '0')}`;
    const full = `${lbl}.${parent}`;
    const did = k.toString(16).padStart(64, '0');
    names[full] = { name: full, activeId: did, auctionId: null, generation: 1, version: 1 };
    deeds[did] = {
     id: did, name: full, parentId: pid, generation: 1, owner, version: 1, ownerVersion: 1,
     rights: { kind: 'permanent' }, rightsHash: 'b'.repeat(64), records: [], metadata: [],
    };
   }
   return { time: 2000, sequence: 10 + count, offers: {}, auctions: {}, names, deeds };
  };

  // Exactly 50 subdomains -> renders all 50, no pager bar or arrows
  ui.latestState = makeSubState('fifty', 50);
  domMod.renderDomainPage('fifty');
  const subEl = byId.get('domainSubdomains');
  assert.equal(subEl.querySelectorAll('.sub-row').length, 50);
  assert.equal(subEl.querySelector('.sub-pg'), null);
  assert.equal(subEl.querySelector('.sub-pg-prev'), null);
  assert.equal(subEl.querySelector('.sub-pg-next'), null);

  // 125 subdomains -> 3 pages (50, 50, 25): Page 1 has ONLY ➡️ (never ⬅️), Page 2 has ⬅️ + ➡️, Page 3 has ONLY ⬅️ (never ➡️)
  ui.latestState = makeSubState('coupon', 125);
  domMod.renderDomainPage('coupon');
  assert.equal(subEl.querySelectorAll('.sub-row').length, 50);
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 50 of 125 subdomains/);
  assert.equal(subEl.querySelector('.sub-pg-prev'), null, 'left arrow must never appear on page 1');
  const next1 = subEl.querySelector('.sub-pg-next');
  assert.ok(next1 && next1.textContent === '➡️' && next1.getAttribute('aria-label') === 'Next 50 subdomains');

  // Click ➡️ -> Page 2 (items 51–100): both ⬅️ and ➡️ appear
  next1.listeners.get('click')[0]();
  assert.equal(subEl.querySelectorAll('.sub-row').length, 50);
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 51–100 of 125 subdomains/);
  assert.ok(subEl.querySelector('.sub-pg-prev')?.textContent === '⬅️');
  assert.ok(subEl.querySelector('.sub-pg-next')?.textContent === '➡️');

  // Poll re-render on same domain preserves Page 2
  domMod.renderDomainPage('coupon');
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 51–100 of 125 subdomains/);
  assert.ok(subEl.querySelector('.sub-pg-prev') && subEl.querySelector('.sub-pg-next'));

  // Click ➡️ -> Page 3 (final page: 25 rows, items 101–125): ONLY ⬅️, right arrow must NOT appear
  subEl.querySelector('.sub-pg-next').listeners.get('click')[0]();
  assert.equal(subEl.querySelectorAll('.sub-row').length, 25);
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 101–125 of 125 subdomains/);
  assert.ok(subEl.querySelector('.sub-pg-prev')?.textContent === '⬅️');
  assert.equal(subEl.querySelector('.sub-pg-next'), null, 'right arrow must never appear on the last page');

  // Click ⬅️ twice -> back to Page 1: left arrow removed again
  subEl.querySelector('.sub-pg-prev').listeners.get('click')[0]();
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 51–100 of 125 subdomains/);
  subEl.querySelector('.sub-pg-prev').listeners.get('click')[0]();
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 50 of 125 subdomains/);
  assert.equal(subEl.querySelector('.sub-pg-prev'), null);
  assert.ok(subEl.querySelector('.sub-pg-next'));

  // 51 subdomains -> Page 2 single-item label reads "Showing 51 of 51 subdomains" with only ⬅️
  ui.latestState = makeSubState('fiftyone', 51);
  domMod.renderDomainPage('fiftyone');
  assert.equal(subEl.querySelector('.sub-pg-prev'), null);
  subEl.querySelector('.sub-pg-next').listeners.get('click')[0]();
  assert.equal(subEl.querySelectorAll('.sub-row').length, 1);
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 51 of 51 subdomains/);
  assert.ok(subEl.querySelector('.sub-pg-prev'));
  assert.equal(subEl.querySelector('.sub-pg-next'), null);

  // Switching to another domain and back resets to Page 1
  ui.latestState = makeSubState('coupon', 125);
  domMod.renderDomainPage('coupon');
  assert.match(collectText(subEl.querySelector('.sub-pg')), /Showing 50 of 125 subdomains/);
  assert.equal(subEl.querySelector('.sub-pg-prev'), null);
  assert.ok(subEl.querySelector('.sub-pg-next'));
 } finally {
  globalThis.document = prevDoc;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
  ui.cap = prevCap; ui.latestState = prevState; ui.escrowMarket = prevMarket; ui.reservedSet = prevRes;
 }
});

test('MDX hardening: pipe-flattened block fallback, YAML frontmatter stripping, Callout tone/variant & trailing text, blockquote line breaks, and ***bold italic***', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const md = await import(`../reference-web/ui-profile-md.js?v=${revision}`);
 const core = await import(`../reference-web/ui-core.js?v=${revision}`);
 const prevDoc = globalThis.document;
 try {
  const mkEl = (tag) => {
   const classes = new Set(), attrs = new Map();
   const node = {
    tagName: tag.toUpperCase(), textContent: '', dataset: {}, children: [], isConnected: true,
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: () => {},
    append: (...kids) => { for (const k of kids) if (k && typeof k === 'object') node.children.push(k); },
    replaceChildren: (...kids) => { node.children = []; node.append(...kids); },
    querySelectorAll: (sel) => {
     const out = [];
     const walk = (n) => {
      for (const c of n.children || []) {
       if ((sel.startsWith('.') && c.className && c.className.split(/\s+/).includes(sel.slice(1))) ||
           (!sel.startsWith('.') && c.tagName === sel.toUpperCase())) out.push(c);
       walk(c);
      }
     };
     walk(node);
     return out;
    },
   };
   return node;
  };
  const collectText = (n) => (n.children && n.children.length ? n.children.map(collectText).join('') : (n.textContent || ''));
  globalThis.document = {
   createElement: (t) => mkEl(t),
   createTextNode: (v) => ({ tagName: '#TEXT', textContent: String(v), children: [] }),
  };

  // 1) Exact pipe-flattened fuck.ai profile renders structured Callout, headings, blockquotes with <br>, Divider, and italic
  const fuckAiBio =
   '--- title: "fuck.ai" --- | <Callout>Two sides, one answer. You decide.</Callout> | ## Why you should | > "Man is a machine." - Julien Offray de La Mettrie, 1748 | > "We are all cyborgs now." - Donna Haraway | ## Why you shouldn\'t | > "We shape our tools." - Marshall McLuhan | > "Technology is a way." - Max Frisch | <Divider /> | *Say it out loud: fuck dot a i.*';
  const box = mkEl('div');
  md.renderProfileBio(box, fuckAiBio);
  assert.equal(box.querySelectorAll('.md-c').length, 1, 'Callout rendered');
  assert.equal(box.querySelectorAll('h5').length, 2, 'Two ## headings rendered');
  const quotes = box.querySelectorAll('blockquote');
  assert.equal(quotes.length, 2, 'Two quote groups rendered');
  assert.equal(quotes[0].querySelectorAll('br').length, 1, 'Consecutive > lines separated by <br>');
  assert.equal(quotes[1].querySelectorAll('br').length, 1, 'Consecutive > lines separated by <br>');
  assert.equal(box.querySelectorAll('hr').length, 1, '<Divider /> rendered as <hr>');
  assert.equal(box.querySelectorAll('em').length, 1, 'Trailing *italic* rendered');
  const renderedText = collectText(box);
  assert.ok(!renderedText.includes('title: "fuck.ai"'), 'Single-line frontmatter stripped');
  assert.ok(!renderedText.includes('<Callout>'), 'No raw <Callout> text leaked');
  assert.ok(!renderedText.includes('<Divider'), 'No raw <Divider /> text leaked');
  assert.ok(renderedText.includes('Two sides, one answer. You decide.'));

  // 2) Normal plain-text & inline pipe bios are NEVER falsely split
  const plainPipe = mkEl('div');
  md.renderProfileBio(plainPipe, 'Artist | Builder | Designer');
  assert.equal(plainPipe.querySelectorAll('p').length, 1);
  assert.equal(collectText(plainPipe), 'Artist | Builder | Designer');
  const inlinePipe = mkEl('div');
  md.renderProfileBio(inlinePipe, '<Badge tone="mint">Pro</Badge> | <Link href="https://minepoa.com">MinePoA</Link>');
  assert.equal(inlinePipe.querySelectorAll('p').length, 1);
  assert.equal(inlinePipe.querySelectorAll('.md-b').length, 1);
  assert.equal(inlinePipe.querySelectorAll('a').length, 1);

  // 3) Multi-line YAML frontmatter stripped cleanly while real horizontal rules stay <hr>
  const fmBox = mkEl('div');
  md.renderProfileBio(fmBox, '---\ntitle: "Demo"\nauthor: max\n---\n# Welcome');
  assert.equal(fmBox.querySelectorAll('hr').length, 0);
  assert.equal(fmBox.querySelectorAll('h4').length, 1);
  assert.equal(collectText(fmBox), 'Welcome');
  const hrBox = mkEl('div');
  md.renderProfileBio(hrBox, '---\nNot frontmatter\n---\n---');
  assert.equal(hrBox.querySelectorAll('hr').length, 3);
  const emptyFm = mkEl('div');
  md.renderProfileBio(emptyFm, '---\n---');
  assert.equal(emptyFm.querySelectorAll('hr').length, 2);
  const unclosedFm = mkEl('div');
  md.renderProfileBio(unclosedFm, '---\ntitle: unclosed');
  assert.equal(unclosedFm.querySelectorAll('hr').length, 1);

  // 4) Callout tone/variant aliases, trailing text after </Callout>, and ***bold italic***
  const aliasBox = mkEl('div');
  md.renderProfileBio(
   aliasBox,
   '<Callout tone="warn">Careful</Callout> Trailing paragraph\n<Callout variant="tip">Helpful</Callout>\nCheck ***bold italic*** text.',
  );
  assert.equal(aliasBox.querySelectorAll('.md-cw').length, 1, 'tone="warn" maps to warn class');
  assert.equal(aliasBox.querySelectorAll('.md-ct').length, 1, 'variant="tip" maps to tip class');
  assert.ok(collectText(aliasBox).includes('Trailing paragraph'), 'Trailing text after </Callout> preserved');
  assert.ok(!collectText(aliasBox).includes('<Callout'), 'Callout with trailing text still parses cleanly');
  const strongs = aliasBox.querySelectorAll('strong');
  assert.equal(strongs.length, 1);
  assert.equal(strongs[0].querySelectorAll('em').length, 1);
  assert.equal(collectText(strongs[0]), 'bold italic');

  // 5) stripProfileMarkdown parity on flattened MDX & frontmatter
  const stripped = md.stripProfileMarkdown(fuckAiBio);
  assert.ok(stripped.startsWith('Two sides, one answer. You decide.'));
  assert.ok(!stripped.includes('title:'));
  assert.ok(!stripped.includes(' | '));
  assert.equal(md.stripProfileMarkdown('--- title: "only" ---'), '');

  // 6) ui-core fast-path triggers ui-profile-md on standalone --- frontmatter line
  const coreHost = mkEl('div');
  core.renderProfileBio(coreHost, '--- title: "only" ---');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(coreHost.children.length, 0);
 } finally {
  globalThis.document = prevDoc;
 }
});

test('resilient partial outage: /d/<domain> and /d/<sub.domain> resolve directly with slim notice bar, paginated subdomains, status toggle, and fallback when domain lookups fail', async () => {
 const revision = /app\.js\?v=([a-f0-9]{12})/.exec(readFileSync('reference-web/index.html', 'utf8'))[1];
 const maintMod = await import(`../reference-web/ui-maintenance.js?v=${revision}`);
 const { ui } = await import(`../reference-web/ui-state.js?v=${revision}`);
 const prevUi = { ...ui };
 const prevDoc = globalThis.document;
 const prevFetch = globalThis.fetch;
 const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');

 const byId = new Map();
 const mk = (tag, id = '') => {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const node = {
   tagName: tag.toUpperCase(),
   children: [],
   childNodes: [],
   parentNode: null,
   dataset: {},
   hidden: false,
   disabled: false,
   style: {},
   value: '',
   _id: '',
   _text: '',
   get id() { return this._id; },
   set id(v) { if (this._id) byId.delete(this._id); this._id = v; if (v) byId.set(v, this); },
   get className() { return [...classes].join(' '); },
   set className(v) { classes.clear(); for (const c of String(v ?? '').split(/\s+/).filter(Boolean)) classes.add(c); },
   classList: {
    add: (...cs) => cs.forEach(c => classes.add(c)),
    remove: (...cs) => cs.forEach(c => classes.delete(c)),
    toggle: (c, f) => { const on = f === undefined ? !classes.has(c) : !!f; if (on) classes.add(c); else classes.delete(c); return on; },
    contains: (c) => classes.has(c),
   },
   get textContent() {
    if (this.children.length || this.childNodes.length) {
     return this.childNodes.map(c => typeof c === 'string' ? c : c.textContent).join('');
    }
    return this._text;
   },
   set textContent(v) { this.children = []; this.childNodes = []; this._text = String(v ?? ''); },
   setAttribute: (k, v) => attrs.set(k, String(v)),
   getAttribute: (k) => attrs.get(k) ?? null,
   removeAttribute: (k) => attrs.delete(k),
   append(...items) {
    for (const item of items) {
     if (item === null || item === undefined) continue;
     if (typeof item === 'string') { this.childNodes.push(item); continue; }
     item.parentNode = this;
     this.children.push(item);
     this.childNodes.push(item);
    }
   },
   prepend(...items) {
    for (const item of [...items].reverse()) {
     if (item === null || item === undefined) continue;
     if (typeof item === 'string') { this.childNodes.unshift(item); continue; }
     item.parentNode = this;
     this.children.unshift(item);
     this.childNodes.unshift(item);
    }
   },
   before(...items) {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
     if (typeof item === 'object' && item) item.parentNode = this.parentNode;
    }
    this.parentNode.children.splice(idx, 0, ...items.filter(x => typeof x === 'object' && x));
    this.parentNode.childNodes.splice(idx, 0, ...items);
   },
   replaceChildren(...items) { this.children = []; this.childNodes = []; this._text = ''; this.append(...items); },
   remove() {
    if (this._id) byId.delete(this._id);
    if (this.parentNode) {
     this.parentNode.children = this.parentNode.children.filter(c => c !== this);
     this.parentNode.childNodes = this.parentNode.childNodes.filter(c => c !== this);
    }
   },
   addEventListener: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
   async click() { for (const fn of listeners.get('click') ?? []) await fn({ preventDefault() {}, stopPropagation() {} }); },
   querySelectorAll(sel) {
    const out = [];
    const walk = (el) => {
     for (const c of el.children ?? []) {
      if (sel.startsWith('.') && c.classList?.contains(sel.slice(1))) out.push(c);
      else if (sel.startsWith('#') && c.id === sel.slice(1)) out.push(c);
      walk(c);
     }
    };
    walk(this);
    return out;
   },
   querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
  };
  if (id) node.id = id;
  return node;
 };

 try {
  const head = mk('head');
  const body = mk('body');
  const homeMain = mk('main', 'homeMain');
  const domainMain = mk('main', 'domainMain');
  const ids = [
   'domainSection', 'domainTitle', 'domainStatus', 'domainOwner', 'domainCopyLink',
   'domainProfile', 'domainListing', 'domainSubdomains', 'domainPreviousFields',
   'domainActions', 'domainHistory', 'domainOwnerTools', 'domainOwnerLockNotice',
   'poaSellTools', 'poaSellBtn', 'poaAuctionBtn', 'poaSellActions', 'poaSubnamePriceRow',
   'poaSubnameBtn', 'poaSubnameTools', 'unitSellTools', 'listingPromptStatus',
   'couponRedeemTools', 'couponTargetInput', 'couponRedeemBtn', 'couponTargetLive',
   'couponRedeemPromptBox', 'couponRedeemStatus', 'listPriceInput', 'listValidHours',
   'subnamePriceInput', 'manageOwner',
  ];
  for (const id of ids) domainMain.append(mk('div', id));
  body.append(homeMain, domainMain);

  Object.defineProperty(globalThis, 'location', {
   value: { origin: 'https://poadomains.link', pathname: '/d/coupon', search: '', reload() {} },
   configurable: true,
  });
  globalThis.document = {
   head,
   body,
   hidden: false,
   getElementById: (id) => byId.get(id) ?? null,
   querySelector: (sel) => (sel === 'main' ? homeMain : null),
   querySelectorAll: () => [],
   createElement: (tag) => mk(tag),
   createElementNS: (_ns, tag) => mk(tag),
   addEventListener: () => {},
   removeEventListener: () => {},
  };

  const ownerAddr = 'poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N';
  const holderAddr = 'poa1EzN7n5pHVCTN1uhKKU3Avotw9sv3tgwxWEmwWxYL2YKq';
  const couponDeed = {
   id: 'be20843826f009e730b24632b56fef0d6f2280bbeadd37990b642a39876166b6',
   name: 'coupon',
   generation: 1,
   owner: ownerAddr,
   ownerVersion: 1,
   version: 2,
   parentId: null,
   rights: { kind: 'permanent' },
   rightsHash: 'a'.repeat(64),
   expiry: null,
   renewals: 0,
   retired: false,
   metadata: [{ cid: 'bafycoupon', document: { schema: 'poa-domains.profile.v1', version: 1, name: 'coupon', rightsHash: 'a'.repeat(64), poa: ownerAddr, description: 'Official coupon root' } }],
   records: [],
   recordsVersion: 0,
   lock: null,
   encumbranceVersion: 0,
  };
  const subDeed = {
   id: '5414db1e16e054e7044bb46fd216767386489e8893a477af0a966d56781162cc',
   name: 'abacus.coupon',
   generation: 1,
   owner: holderAddr,
   ownerVersion: 1,
   version: 1,
   parentId: couponDeed.id,
   rights: { kind: 'permanent' },
   rightsHash: 'b'.repeat(64),
   expiry: null,
   renewals: 0,
   retired: false,
   metadata: [],
   records: [],
   recordsVersion: 0,
   lock: null,
   encumbranceVersion: 0,
  };
  const makeSubs = (page) => {
   const total = 105;
   const start = (page - 1) * 50;
   const count = Math.min(50, Math.max(0, total - start));
   return {
    parent: 'coupon',
    total,
    page,
    limit: 50,
    totalPages: 3,
    items: Array.from({ length: count }, (_, idx) => ({
     name: `word${String(start + idx + 1).padStart(3, '0')}.coupon`,
     deedId: `deed-${start + idx + 1}`,
     owner: holderAddr,
     ownerPrimary: null,
     retired: false,
    })),
   };
  };

  let failNames = false;
  const subPagesFetched = [];
  globalThis.fetch = async (url) => {
   const u = new URL(url);
   const ok = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
   if (u.pathname === '/v1/ui-state' || u.pathname === '/v1/state') return { ok: false, status: 503, json: async () => ({ code: 'REGISTRY_UNAVAILABLE' }) };
   if (failNames && u.pathname.startsWith('/v1/names/')) return { ok: false, status: 503, json: async () => ({ code: 'REGISTRY_UNAVAILABLE' }) };
   if (u.pathname === '/v1/names/coupon') return ok({ name: 'coupon', entry: { name: 'coupon', generation: 1, activeId: couponDeed.id, auctionId: null }, deed: couponDeed, auction: null, history: [], sequence: 6580, registryTime: 1796368377 });
   if (u.pathname === '/v1/names/coupon/subdomains') {
    const p = Number(u.searchParams.get('page') || 1);
    subPagesFetched.push(p);
    return ok(makeSubs(p));
   }
   if (u.pathname === '/v1/names/abacus.coupon') return ok({ name: 'abacus.coupon', entry: { name: 'abacus.coupon', generation: 1, activeId: subDeed.id, auctionId: null }, deed: subDeed, auction: null, history: [], sequence: 6580, registryTime: 1796368377 });
   if (u.pathname === '/v1/names/nexus') return { ok: false, status: 409, json: async () => ({ code: 'PUBLIC_RECORD_WITHHELD' }) };
   if (u.pathname === '/v1/escrow/domain' || u.pathname === '/v1/escrow/subnames') return ok({ items: [], serverTime: 1796368800000 });
   if (u.pathname === '/v1/capabilities') return ok({ livePoA: false });
   if (u.pathname === '/.well-known/agent.json') return ok({ schema: 'poa-domains.api.v1' });
   if (u.pathname === '/v1/escrow/capabilities') return ok({ enabled: true, paused: false, held: false });
   if (u.pathname === '/v1/network-status') return ok({ level: 'online', message: 'Healthy' });
   if (u.pathname === '/v1/terms') return ok({ termsVersion: '2026-11-24.v1' });
   return { ok: false, status: 404 };
  };

  ui.base = 'https://poadomains.link';
  ui.latestState = null;
  ui.cap = { livePoA: false, poaOnly: { status: 'on' }, actions: {} };
  ui.route = { kind: 'domain', name: 'coupon' };
  ui.currentDomainName = 'coupon';

  // 1) Partial outage on root /d/coupon resolves directly with slim notice bar + paginated subdomains
  maintMod.syncMaintenanceView({ active: true });
  const resolvedRoot = await maintMod.resolveDirectDomainPage('coupon');
  assert.equal(resolvedRoot, true);
  assert.equal(body.dataset.maintenance, 'partial');
  assert.ok(byId.get('maintenancePartialBar'), 'slim partial notice bar is mounted');
  assert.equal(byId.get('maintPill-domains').textContent, '🟢 Online');
  assert.match(byId.get('domainTitle').textContent, /coupon/);
  assert.match(byId.get('domainProfile').textContent, /Official coupon root/);
  assert.equal(byId.get('domainSubdomains').querySelector('.sub-count').textContent, 'Showing 50 of 105 subdomains');
  assert.equal(byId.get('domainSubdomains').querySelector('.sub-pg-prev'), null, 'no left arrow on page 1');
  const nextBtn = byId.get('domainSubdomains').querySelector('.sub-pg-next');
  assert.ok(nextBtn, 'right arrow present on page 1');

  // Clicking ➡️ loads Page 2 via /v1/names/coupon/subdomains?page=2&limit=50
  await nextBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.ok(subPagesFetched.includes(2));
  assert.equal(byId.get('domainSubdomains').querySelector('.sub-count').textContent, 'Showing 51–100 of 105 subdomains');
  assert.ok(byId.get('domainSubdomains').querySelector('.sub-pg-prev'), 'left arrow appears on page 2');
  assert.ok(byId.get('domainSubdomains').querySelector('.sub-pg-next'), 'right arrow stays on page 2');

  // Clicking 📡 View status toggles inline status panel cleanly
  await byId.get('maintPartialStatusBtn').click();
  assert.equal(body.dataset.maintenanceStatus, 'open');
  assert.equal(byId.get('maintPartialStatusBtn').textContent, '✖️ Hide status');

  // 2) Navigating to subdomain /d/abacus.coupon resolves directly & collapses status panel
  ui.route = { kind: 'domain', name: 'abacus.coupon' };
  ui.currentDomainName = 'abacus.coupon';
  const resolvedSub = await maintMod.resolveDirectDomainPage('abacus.coupon');
  assert.equal(resolvedSub, true);
  assert.equal(body.dataset.maintenance, 'partial');
  assert.equal(body.dataset.maintenanceStatus, undefined);
  assert.match(byId.get('domainTitle').textContent, /abacus\.coupon/);
  assert.match(byId.get('domainStatus').textContent, /Coupon/);

  // 3) Hidden domain /d/nexus returning 409 PUBLIC_RECORD_WITHHELD renders Unavailable (never leaks)
  ui.route = { kind: 'domain', name: 'nexus' };
  ui.currentDomainName = 'nexus';
  assert.equal(await maintMod.resolveDirectDomainPage('nexus'), true);
  assert.equal(body.dataset.maintenance, 'partial');
  assert.equal(byId.get('domainTitle').textContent, 'Unavailable');

  // 4) Total outage (domain resolver 503) falls back to full Under Construction with Domain & Subdomain Pages 🔴 Offline
  failNames = true;
  ui.route = { kind: 'domain', name: 'coupon' };
  ui.currentDomainName = 'coupon';
  assert.equal(await maintMod.resolveDirectDomainPage('coupon'), false);
  assert.equal(body.dataset.maintenance, 'on');
  assert.equal(byId.get('maintenancePartialBar'), undefined);
  assert.equal(byId.get('maintPill-domains').textContent, '🔴 Offline');
  assert.equal(byId.get('maintDomainJumpForm').hidden, true);

  // 5) Full recovery cleans up all partial/full maintenance artifacts
  assert.equal(maintMod.syncMaintenanceView({ active: false }), false);
  assert.equal(body.dataset.maintenance, undefined);
  assert.equal(ui.directDomainState, null);
  assert.equal(byId.get('maintenancePartialBar'), undefined);
  assert.equal(byId.get('maintenanceCard'), undefined);
 } finally {
  maintMod.syncMaintenanceView({ active: false });
  Object.assign(ui, prevUi);
  globalThis.document = prevDoc;
  globalThis.fetch = prevFetch;
  if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc); else delete globalThis.location;
 }
});
