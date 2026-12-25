// All traffic is loopback GET-only fixture data; no accounts or PoA actions.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { uiHarness } from './fixtures/ui-harness.mjs';
import { auctionState, offerState } from './fixtures/ui-state.mjs';
const browser=await chromium.launch({headless:true});
async function scenario(name, run, setup=()=>{}) {
 const h=await uiHarness(), page=await browser.newPage({viewport:{width:390,height:844}}), errors=[];
 page.on('pageerror',e=>errors.push(e.message)); await page.route('https://**',r=>r.abort()); await page.emulateMedia({reducedMotion:'reduce'});
 try { setup(h); await page.clock.install(); await run(h,page); assert.deepEqual(errors,[]); assert.deepEqual(h.writes,[]); console.log('PASS '+name); }
 finally { await page.close(); await h.close(); }
}
const ready=async p=>{await p.waitForFunction(()=>document.body.dataset.registryStatus==='ready');if(await p.locator('#termsAgreeBtn').isVisible())await p.locator('#termsAgreeBtn').click();};
async function poll(h,p) {
 const response=p.waitForResponse(r=>new URL(r.url()).pathname==='/v1/state');
 await p.clock.fastForward(12000); await response;
 await p.waitForFunction(()=>document.body.dataset.registryStatus!=='loading');
}
async function check(p,name) { await p.locator('#searchInput').fill(name); await p.locator('#searchBtn').click(); }
try {
 await scenario('listeners and escrow mount before slow initial state; submitted search survives loading',async(h,p)=>{
  await p.goto(h.url,{waitUntil:'commit'}); await p.locator('#action option').first().waitFor({state:'attached'}); if(await p.locator('#termsAgreeBtn').isVisible())await p.locator('#termsAgreeBtn').click();
  await expect(p.locator('#registryLoading')).not.toHaveAttribute('hidden');
  await p.locator('#tabEscrow').click(); await expect(p.locator('#tabEscrow')).toHaveAttribute('aria-selected','true');
  await expect(p.locator('#escrowPayments h2')).toHaveText('🪙 My POA');
  await p.locator('#tabFind').click(); await check(p,'alpha');
  await expect(p.locator('#searchResult')).toContainText('Loading registry data');
  await ready(p); await expect(p.locator('#searchResult')).toContainText('Available');
 },h=>h.stateDelay=1200);
 await scenario('initial 500 has a page-wide error, under-construction banner/agent prompt, working tabs/escrow and retry recovery',async(h,p)=>{
  await p.goto(h.url); if(await p.locator('#termsAgreeBtn').isVisible())await p.locator('#termsAgreeBtn').click(); await expect(p.locator('#registryError')).toBeVisible();
  await expect(p.locator('#maintenanceBanner')).toBeVisible();
  await expect(p.locator('#maintenanceCard')).toBeVisible();
  await expect(p.locator('#maintenanceCard')).toContainText("We're Under Construction");
  await expect(p.locator('#maintenanceCard')).toContainText("What's Still Available");
  await expect(p.locator('#maintCopyAllBtn')).toBeVisible();
  assert.equal(await p.locator('.maint-cap-copy').count(),6);
  await p.locator('#maintCopyAllBtn').click();
  await expect(p.locator('#maintCopyStatus')).toContainText(/Copied|preview/i);
  await p.locator('#tabEscrow').click(); await expect(p.locator('#registryError')).toBeVisible();
  await expect(p.locator('#escrowPayments h2')).toHaveText('🪙 My POA');
  h.stateStatus=200; await p.locator('#registryRetry').click(); await ready(p);
  await expect(p.locator('#registryError')).toBeHidden(); await expect(p.locator('#registryAge')).toContainText('Registry data updated 0m ago');
  await expect(p.locator('#maintenanceBanner')).toHaveCount(0);
  await expect(p.locator('#maintenanceCard')).toHaveCount(0);
 },h=>h.stateStatus=500);
 await scenario('under-construction view auto-refreshes cleanly without message when site comes back online',async(h,p)=>{
  await p.goto(h.url); if(await p.locator('#termsAgreeBtn').isVisible())await p.locator('#termsAgreeBtn').click();
  await expect(p.locator('#maintenanceBanner')).toBeVisible();
  await expect(p.locator('#maintenanceCard')).toBeVisible();
  await expect(p.locator('#maintPill-registry')).toContainText('Recovering');
  await expect(p.locator('#maintPill-agent')).toContainText('Online');
  h.stateStatus=200;
  await p.clock.fastForward(8500);
  await ready(p);
  await expect(p.locator('#maintenanceBanner')).toHaveCount(0);
  await expect(p.locator('#maintenanceCard')).toHaveCount(0);
  await expect(p.locator('#registryError')).toBeHidden();
 },h=>h.stateStatus=500);
 await scenario('q/tab links, history, fresh search and age on every mobile tab',async(h,p)=>{
  await p.goto(h.url+'/?q=alpha&tab=market'); await ready(p);
  assert.match(p.url(),/q=alpha&tab=listings/);
  await expect(p.locator('#tabMarket')).toHaveAttribute('aria-selected','true'); await expect(p.locator('#searchInput')).toHaveValue('alpha');
  await p.locator('#tabEscrow').click(); assert.match(p.url(),/tab=manage/);
  await p.locator('#tabMarket').click(); assert.match(p.url(),/tab=listings/);
  await p.goto(h.url+'/?q=alpha&tab=listings'); await ready(p);
  await expect(p.locator('#tabMarket')).toHaveAttribute('aria-selected','true'); await expect(p.locator('#searchInput')).toHaveValue('alpha');
  await p.locator('#tabFind').click(); await expect(p.locator('#searchResult')).toContainText('Available');
  await check(p,'bravo'); await p.locator('#tabExplore').click(); assert.match(p.url(),/q=bravo&tab=explore/);
  await p.goBack(); await expect(p.locator('#tabFind')).toHaveAttribute('aria-selected','true');
  await p.goBack(); await expect(p.locator('#searchInput')).toHaveValue('alpha');
  h.payload.state=auctionState(); await poll(h,p); await expect(p.locator('#searchResult')).toContainText('In auction now');
  h.stateStatus=500; await p.clock.fastForward(120000); await expect(p.locator('#registryError')).toBeVisible();
  assert.equal(await p.locator('.tab-age').count(),0); assert.equal(await p.locator('.tab-dot').count(),0); assert.equal(await p.locator('#siteFooter').count(),1);
  await expect(p.locator('#registryAge')).toContainText('updated 2m ago');
  assert.ok(!/xero\s*emoji/i.test(await p.locator('body').innerText()));
 });
 await scenario('outbid review persists across reload, caps never auto-rise and copies stay blocked until acknowledgement',async(h,p)=>{
  await p.goto(h.url+'/?q=alpha'); await ready(p); await p.locator('#addToCartBtn').click();
  const amount=p.getByLabel('Bid or price amount in registry units for alpha',{exact:true}); await amount.fill('2000');
  const a=h.payload.state.auctions['a'.repeat(64)]; a.version=2; a.high.amount='1500'; h.payload.state.sequence++;
  await poll(h,p); await expect(p.locator('#searchResult')).toContainText('1651'); await expect(amount).toHaveValue('2000');
  await expect(p.locator('#copyCartPrompt')).toBeDisabled(); await expect(p.locator('#cartList')).toContainText('outbid'); await expect(p.locator('#tabAuctions')).toHaveClass(/has-new/);
  await p.reload(); await ready(p); await expect(p.locator('#copyCartPrompt')).toBeDisabled();
  await p.getByRole('button',{name:'Review changed item'}).click(); await expect(p.locator('#copyCartPrompt')).toBeEnabled();
  assert.match(await p.locator('#cartPrompt').innerText(),/"expectedVersion":\s*2/);
  a.version=3; a.high.amount='3000'; await poll(h,p); await expect(amount).toHaveValue('2000');
  await expect(p.getByRole('button',{name:'Review changed item'})).toBeDisabled(); await amount.fill('4000');
  await expect(p.locator('#copyCartPrompt')).toBeDisabled(); await p.getByRole('button',{name:'Review changed item'}).click();
  await expect(p.locator('#copyCartPrompt')).toBeEnabled(); assert.match(await p.locator('#cartPrompt').innerText(),/"expectedVersion":\s*3/);
  h.stateStatus=500; await poll(h,p); await expect(p.locator('#registryError')).toBeVisible(); await expect(p.locator('#copyCartPrompt')).toBeEnabled(); await expect(p.locator('#cartPrompt')).toContainText('CHECKOUT TEMPORARILY PAUSED'); await expect(p.locator('#cartPrompt')).toContainText('Telemetry check-back stat');
  await p.locator('#advancedLink').click(); await p.locator('#floatingCartBtn').click(); await expect(p.locator('#copyCheckoutBtn')).toBeEnabled(); await expect(p.locator('#floatingCartPrompt')).toContainText('CHECKOUT TEMPORARILY PAUSED'); await p.locator('#floatingCartClose').click(); await p.locator('#tabFind').click();
  h.stateStatus=200; await p.locator('#registryRetry').click(); await ready(p); await expect(p.locator('#copyCartPrompt')).toBeEnabled(); await expect(p.locator('#cartPrompt')).not.toContainText('CHECKOUT TEMPORARILY PAUSED');
 },h=>h.payload.state=auctionState());
 await scenario('typing/focus/caret survive registry and network polls, including unsubmitted cart/search drafts',async(h,p)=>{
  await p.goto(h.url+'/?q=alpha'); await ready(p); await p.locator('#addToCartBtn').click();
  const input=p.getByLabel('Bid or price amount in registry units for alpha',{exact:true}); await input.fill('275');
  await input.evaluate(n=>{n.focus();n.setSelectionRange(1,2);}); await poll(h,p);
  assert.deepEqual(await input.evaluate(n=>[n.value,document.activeElement===n,n.selectionStart,n.selectionEnd]),['275',true,1,2]);
  await p.clock.fastForward(20000); await expect(input).toBeFocused(); await expect(input).toHaveValue('275');
  const search=p.getByLabel('Maximum bid in registry units for alpha',{exact:true}); await search.fill('333'); await search.focus(); await poll(h,p); await expect(search).toBeFocused(); await expect(search).toHaveValue('333');
  await p.locator('#searchInput').fill('unfinished draft'); await poll(h,p); await expect(p.locator('#searchInput')).toHaveValue('unfinished draft');
  await check(p,'bad-name'); await expect(p.locator('#searchResult')).toContainText('Spaces, hyphens');
  await check(p,'alpha'); await p.locator('#searchResult a[href="/d/alpha"]').click(); assert.match(new URL(p.url()).pathname,/\/d\/alpha/);
  await expect(p.locator('#registryAge')).toContainText('Registry data');
 });
 await scenario('domain listing edits and focus survive polling; stale listing copy is held',async(h,p)=>{
  await p.goto(h.url+'/d/alpha'); await ready(p);
  await expect(p.locator('#listPriceInput')).toBeDisabled();
  await p.locator('#domainOwnerLockNotice button').click();
  await p.locator('#manageOwner').fill('alpha'); await p.locator('#manageLookup').click();
  await p.goto(h.url+'/d/alpha'); await ready(p);
  const price=p.locator('#listPriceInput'); await price.fill('4321'); await price.focus(); await poll(h,p);
  await expect(price).toHaveValue('4321'); await expect(price).toBeFocused();
  h.stateStatus=500; await poll(h,p); await expect(p.locator('#registryError')).toBeVisible();
  await p.locator('#copyChangePromptBtn').click(); await expect(p.locator('#listingPromptStatus')).toContainText('Refresh registry data');
 },h=>h.payload.state=offerState());
 await scenario('expired offer is flagged using server time without a new commit; last view survives failure',async(h,p)=>{
  await p.goto(h.url+'/?q=alpha'); await ready(p); await p.locator('#addToCartBtn').click();
  h.payload.observedServerTime=h.payload.state.time+90000; await poll(h,p); await expect(p.locator('#cartList')).toContainText('offer is gone');
  await expect(p.locator('#copyCartPrompt')).toBeDisabled(); await expect(p.locator('#searchResult #addToCartBtn')).toHaveCount(0);
  h.stateStatus=500; await poll(h,p); await expect(p.locator('#registryError')).toBeVisible(); await expect(p.locator('#searchResult')).toContainText('Owned');
 },h=>h.payload.state=offerState());
 await scenario('domain names and tiles never wrap onto two lines on mobile across cart, floating cart, search, and domain pages',async(h,p)=>{
  await p.goto(h.url); await ready(p);
  for(const name of ['whale','animal','superlongdomainnameexample']){
   await check(p,name); await p.locator('#addToCartBtn').click();
  }
  const assertSingleLine=async(scopeLabel)=>{
   const res=await p.evaluate(()=>{
    const broken=[];
    for(const el of document.querySelectorAll('.domain-name,.domain-tile,.domain-tile-inline,.domain-heading')){
     const rect=el.getBoundingClientRect();
     if(rect.width===0||rect.height===0)continue;
     if(el.classList.contains('domain-heading')){
      const av=el.querySelector('.domain-header-avatar'),nm=el.querySelector('.domain-name');
      if(av&&nm){
       const ar=av.getBoundingClientRect(),nr=nm.getBoundingClientRect();
       if(Math.abs((ar.top+ar.height/2)-(nr.top+nr.height/2))>10)broken.push({kind:'stacked',text:nm.textContent.trim()});
      }
     }else{
      const r=document.createRange();r.selectNodeContents(el);
      const lines=new Set([...r.getClientRects()].filter(x=>x.width>1&&x.height>1).map(x=>Math.round(x.top/4))).size;
      if(lines>1)broken.push({kind:'wrapped',text:el.textContent.trim(),lines});
     }
    }
    const cartOverlap=[];
    for(const item of document.querySelectorAll('.cart-item')){
     const hEl=item.querySelector(':scope > h3, :scope > h4'),info=item.querySelector(':scope > .module-info');
     const nameEl=hEl?.querySelector('.domain-name');
     if(nameEl&&info){
      const nr=nameEl.getBoundingClientRect(),ir=info.getBoundingClientRect();
      if(nr.width>0&&ir.width>0&&nr.right>ir.left+1)cartOverlap.push({text:nameEl.textContent.trim(),right:nr.right,infoLeft:ir.left});
     }
    }
    return {overflow:document.documentElement.scrollWidth-window.innerWidth,broken,cartOverlap};
   });
   assert.equal(res.overflow,0,`${scopeLabel}: horizontal overflow`);
   assert.deepEqual(res.broken,[],`${scopeLabel}: broken/stacked domains: ${JSON.stringify(res.broken)}`);
   assert.deepEqual(res.cartOverlap,[],`${scopeLabel}: cart heading overlaps info button: ${JSON.stringify(res.cartOverlap)}`);
  };
  await assertSingleLine('cart-list');
  await p.locator('#floatingCartBtn').click();
  await expect(p.locator('#floatingCartPanel')).toBeVisible();
  await assertSingleLine('floating-cart');
  await p.locator('#floatingCartClose').click();
  await p.goto(h.url+'/d/alpha'); await ready(p);
  await assertSingleLine('domain-page');
 },h=>h.payload.state=offerState());
 await scenario('invalid name warning auto-dismisses after 20s and ideas planning-cart status updates on input edit',async(h,p)=>{
  await p.goto(h.url); await ready(p);
  // 1) Invalid >32-char name warning stays visible across a 12s poll, auto-dismisses at 20s, and stays dismissed across subsequent polls
  await check(p,'a'.repeat(35));
  await expect(p.locator('#searchResult')).toContainText('⚠️ Invalid name. Keep each part to 32 letters, numbers or emoji or fewer.');
  await poll(h,p);
  await expect(p.locator('#searchResult')).toContainText('⚠️ Invalid name.');
  await p.clock.fastForward(8500);
  await expect(p.locator('#searchResult')).toBeHidden();
  await poll(h,p);
  await expect(p.locator('#searchResult')).toBeHidden();

  // 2) Clicking an idea sets "added to your planning cart..." in #ideasStatus; editing #searchInput changes it immediately
  const firstIdea=p.locator('#ideasStrip a.idea').first();
  await expect(firstIdea).toBeVisible();
  await firstIdea.click();
  await expect(p.locator('#ideasStatus')).toContainText('added to your planning cart. No payment or registration was sent.');
  await p.locator('#searchInput').fill('customeditedname');
  await expect(p.locator('#ideasStatus')).not.toContainText('added to your planning cart');
  await expect(p.locator('#ideasStatus')).toContainText('Input changed');
  // Clearing #searchInput clears and hides #ideasStatus
  await p.locator('#searchInput').fill('');
  await expect(p.locator('#ideasStatus')).toBeHidden();
  // Re-picking an idea and then submitting Check clears #ideasStatus
  await p.locator('#ideasStrip a.idea').first().click();
  await expect(p.locator('#ideasStatus')).toContainText('added to your planning cart. No payment or registration was sent.');
  await check(p,'freshcheckedname');
  await expect(p.locator('#ideasStatus')).toBeHidden();
 });
 await scenario('single transient 503 during Worker/DO cutover retries silently without surfacing registry error',async(h,p)=>{
  await p.goto(h.url); await ready(p);
  let blipped=false;
  await p.route('**/v1/state',async route=>{
   if(!blipped){blipped=true;return route.fulfill({status:503,contentType:'application/json',body:'{"code":"TEMP_RESTART"}'});}
   return route.continue();
  });
  h.payload.state.sequence++;
  await p.clock.fastForward(12000);
  await expect.poll(() => blipped).toBe(true);
  await p.clock.fastForward(1000);
  await expect(p.locator('#registryError')).toBeHidden();
  await expect(p.locator('#freshness')).toContainText(String(h.payload.state.sequence));
 });
} finally { await browser.close(); }
