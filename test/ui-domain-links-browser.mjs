// Synthetic local state only; all browser requests must be loopback GETs.
import assert from 'node:assert/strict';
import {chromium,firefox,webkit,expect} from '@playwright/test';
import {uiHarness} from './fixtures/ui-harness.mjs';
import {safeObject} from '../reference-web/shared.js';
for(const [name,launcher] of [['chromium',chromium],['firefox',firefox],['webkit',webkit]]){
 const h=await uiHarness('mainnet'),browser=await launcher.launch(),context=await browser.newContext({viewport:{width:390,height:844}}),errors=[],requests=[];
 const state=h.payload.state,owner='poa1'+'1'.repeat(32),parent='a'.repeat(64),child='b'.repeat(64),auction='c'.repeat(64),receipt='d'.repeat(64),receiptDomain='e'.repeat(64);
 state.time=1000000; // Match the fixture clock; auction opening times must never be negative.
 for(const [id,domain,parentId] of [[parent,'nexus',null],[child,'seed.nexus',parent],[receiptDomain,'receipt',null]]){state.names[domain]={name:domain,generation:1,activeId:id,auctionId:null,version:1};state.deeds[id]={id,name:domain,parentId,generation:1,owner,version:1,ownerVersion:1,rights:{kind:'permanent'},records:[],metadata:[{cid:'synthetic-local-metadata'}]};}
 state.auctions[auction]={id:auction,name:'nexus',status:'cancelled',reserve:'1000',asset:'POA',openAt:state.time-100,window:60,quiet:60,high:null,version:1};
 state.credits.local={amount:'10',payer:owner,auctionId:auction,asset:'POA',version:1};state.receipts[receipt]={intentId:receipt,requestId:'local-link-regression',sequence:1,time:state.time,status:'succeeded',signer:owner,result:{name:'seed.nexus',deedId:child}};state.sequence=2;
 h.payload.history=[
  {sequence:1,time:state.time-50,intentId:receipt,requestId:'local-link-regression',action:'issueSubname',name:'seed.nexus',parent:'nexus',deedId:child,actor:owner,recipient:owner,amount:'50000000',asset:'POA',isPoaMicros:true},
  {sequence:2,time:state.time,intentId:'f'.repeat(64),requestId:'meta-nexus',action:'setMetadata',name:'nexus',deedId:parent,actor:owner,recipient:null,amount:null,asset:null,metadataVersion:2,profileFields:['avatar','bio','POA']},
 ];
 safeObject(h.payload);
 try{
  await context.route('**/*',r=>{const q=r.request();requests.push(q.method()+' '+q.url());return new URL(q.url()).origin===h.url&&q.method()==='GET'?r.continue():r.abort();});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));await page.goto(h.url);await page.waitForFunction(()=>['ready','error'].includes(document.body.dataset.registryStatus));await page.locator('#termsAgreeBtn').click();assert.equal(await page.locator('body').getAttribute('data-registry-status'),'ready');
  await expect(page.locator('#history h4 a[href="/d/seed.nexus"]')).toHaveCount(1);await expect(page.locator('#balances .badge-ok a[href="/d/nexus"]')).toHaveCount(1);
  await page.locator('#searchInput').fill('new.nexus');await page.locator('#searchBtn').click();await expect(page.locator('#searchResult p a[href="/d/nexus"]')).toHaveCount(1);
  await page.evaluate(()=>{document.getElementById('searchResult').style.marginTop='900px';});
  const searchDomainLink=page.locator('#searchResult p a[href="/d/nexus"]');
  await searchDomainLink.scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(()=>window.scrollY)>200,'home page should stay scrolled when clicking a lower domain link');
  await searchDomainLink.click();await expect(page.locator('#domainMain')).toBeVisible();
  assert.equal(await page.evaluate(()=>window.scrollY),0,'domain page should load scrolled to top');
  assert.ok(await page.locator('#domainHistory a[href="/d/nexus"]').count());await expect(page.locator('#domainHistory a[href="/d/receipt"]')).toHaveCount(0);await expect(page.locator('#domainHistory')).toContainText('Profile updated');await expect(page.locator('#domainHistory')).toContainText('Updated avatar, bio, POA (v2)');await expect(page.locator('#domainHistory')).toContainText('Subdomain minted');await expect(page.locator('#domainHistory a[href="/d/seed.nexus"]')).toHaveCount(1);
  await expect(page.locator('#domainOwner .poa-addr-text')).toHaveText('poa11...1111');
  await expect(page.locator('#domainOwner .poa-copy-btn')).toHaveAttribute('data-copy-address',owner);
  await page.evaluate(()=>{document.getElementById('domainHistory').style.marginTop='1000px';});
  const historyDomainLink=page.locator('#domainHistory a[href="/d/seed.nexus"]');
  await historyDomainLink.scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(()=>window.scrollY)>200,'domain page should stay scrolled when clicking a history domain link');
  await historyDomainLink.click();await expect(page.locator('#domainTitle')).toContainText('seed.nexus');
  assert.equal(await page.evaluate(()=>window.scrollY),0,'domain-to-domain navigation should load from top');
  await page.evaluate(()=>{document.getElementById('domainOwner').style.marginTop='1000px';});
  const ownerAddrLink=page.locator('#domainOwner a.poa-addr-text');
  await ownerAddrLink.scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(()=>window.scrollY)>200,'domain page should stay scrolled when clicking owner link');
  await ownerAddrLink.click();await expect(page.locator('#ownerMain')).toBeVisible();
  assert.equal(await page.evaluate(()=>window.scrollY),0,'owner page should load scrolled to top');
  await expect(page.locator('#ownerPrincipal .poa-addr-text')).toHaveText('poa11...1111');
  await expect(page.locator('#ownerPrincipal .poa-copy-btn')).toHaveAttribute('data-copy-address',owner);
  await page.evaluate(()=>{document.getElementById('ownerMain').style.minHeight='1800px';});
  const footerDomainLink=page.locator('#footerCreditDomain a');
  await footerDomainLink.scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(()=>window.scrollY)>200,'owner page should be scrolled to bottom when clicking footer domain link');
  await footerDomainLink.click();await expect(page.locator('#domainMain')).toBeVisible();
  assert.equal(await page.evaluate(()=>window.scrollY),0,'footer domain link should load domain page from top');
  assert.deepEqual(errors,[]);assert.deepEqual(h.writes,[]);assert.ok(requests.every(r=>r.startsWith('GET '+h.url)));
  console.log('PASS',name,'390px actual rendered parent/history/receipt/refund domain links; no browser errors or writes');
 }catch(error){const pages=context.pages();const cause=pages.length?await pages[0].evaluate(async payload=>{try{const steps=[["ui-render.js","render",[payload]],["ui-cart.js","renderCart",[]],["ui-manage.js","renderManagement",[]],["ui-help.js","installHelp",[]],["ui-ideas.js","renderIdeas",[]]];for(const [file,fn,args]of steps){try{(await import("/"+file))[fn](...args);}catch(error){return file+" "+error.stack;}}return "all draw steps succeeded";}catch(e){return e.stack;}},h.payload):"closed";console.error(JSON.stringify({browser:name,errors,cause,body:pages.length?await pages[0].locator("body").innerText():"closed"},null,2));throw error;}finally{await context.close();await browser.close();await h.close();}
}
