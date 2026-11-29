// Both responsive layouts and browser engines; only GETs to loopback, no financial actions.
import assert from 'node:assert/strict';
import {chromium,firefox,webkit,expect} from '@playwright/test';
import {uiHarness} from './fixtures/ui-harness.mjs';
import {auditedEngine,get,original} from './fixtures/audited-engine.mjs';
import {HIDDEN} from '../dist/public-registry-view.mjs';
import {mkdirSync} from 'node:fs';
for(const [name,launcher]of [['chromium',chromium],['firefox',firefox],['webkit',webkit]].filter(([n])=>!process.env.UI_IDEAS_BROWSER||process.env.UI_IDEAS_BROWSER===n)){
 const h=await uiHarness('mainnet'),engine=auditedEngine();h.cap=get(engine,'/v1/capabilities',{include:'emoji'}).data;h.payload=get(engine,'/v1/state').data;
 const browser=await launcher.launch();try{for(const width of [390,1440]){const page=await browser.newPage({viewport:{width,height:900},reducedMotion:'reduce'}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.route('**/*',r=>new URL(r.request().url()).origin===h.url?r.continue():r.abort());
 await page.goto(h.url);await page.waitForFunction(()=>document.body.dataset.registryStatus==='ready');await page.locator('#termsAgreeBtn').click();await expect(page.locator('#registryUnitsNotice')).toContainText('priced and paid in POA');
 // Non-critical notes are in the window's ℹ️ popover, immediately left of its ❌; only one short status line stays visible.
 const visibleText=await page.locator('body').innerText();for(const note of ['stay reserved even when hidden','priced and paid in POA','POA payments refresh separately','Live registry data','Local registry data','Hosted registry data','Native naming is not enabled'])assert.ok(!visibleText.includes(note),note);
 assert.equal((await page.locator('#networkStatusText').innerText()).split('\n').length,1);
 await expect(page.locator('#networkStatusIcon')).toBeHidden();assert.equal([...(await page.locator('#networkStatusBar .status-network').innerText()).matchAll(/[⚪🟢🟡🔴●]/gu)].length,1);
 const corner=await page.locator('#networkStatusBar').evaluate(n=>{const a=n.querySelector('#help-networkStatusBar').getBoundingClientRect(),b=n.querySelector('#networkStatusDismiss').getBoundingClientRect();return{gap:b.left-a.right,dy:Math.abs(a.top-b.top)};});assert.ok(corner.gap>=0&&corner.gap<12&&corner.dy<2,JSON.stringify(corner));
 await page.locator('#help-networkStatusBar').click();await expect(page.locator('#info-networkStatusBar')).toContainText('stay reserved even when hidden');await expect(page.locator('#info-networkStatusBar')).toContainText('priced and paid in POA');await expect(page.locator('#info-networkStatusBar')).not.toContainText('Native naming is not enabled');await expect(page.locator('#info-networkStatusBar')).not.toContainText('Hosted registry data');await page.keyboard.press('Escape');
 const text=await page.locator('body').innerText();for(const n of [...HIDDEN.names,...HIDDEN.accounts,...HIDDEN.auctions,...HIDDEN.offers,...HIDDEN.receipts])assert.ok(!text.includes(n),n);
 assert.ok(!await page.locator('#recentActions a.domain-link').count());assert.ok(await page.locator('#recentActions').innerText());
 await page.evaluate(()=>document.fonts.ready);
 await expect(page.locator('.section-tab .tab-dot:not([hidden])')).toHaveCount(5);
 await expect(page.locator('#tabEscrow .tab-dot')).toHaveAttribute('title',/Registry snapshot ready; POA payments are checked separately/);
 await expect(page.locator('#tabHandoff')).toHaveCount(0);
 await expect(page.locator('#siteFooter #advancedLink')).toHaveText('Advanced');
 await expect(page.locator('#siteTitle .title-glyph')).toHaveCount(10);
 await expect(page.locator('#siteTitle')).toHaveAttribute('aria-label','poadomains');
 assert.ok((await page.locator('#siteTitle').getAttribute('data-title-sig')||'').length>0);
 assert.ok(!/[ℹ❗💲]/u.test(await page.locator('#siteTitle').textContent()||''));
 const measure=()=>page.evaluate(()=>{
  const rect=n=>{const r=n.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width};};
  const tabs=document.querySelector('#sectionTabs'),section=document.querySelector('#searchSection'),strip=document.querySelector('#ideasStrip'),row=document.querySelector('.ideas-masonry');
  const visible=[...row.querySelectorAll('.idea')].filter(n=>getComputedStyle(n).visibility==='visible').map(rect);
  const stripStyle=getComputedStyle(strip),rowStyle=getComputedStyle(row);
  const mask=stripStyle.maskImage&&stripStyle.maskImage!=='none'?stripStyle.maskImage:stripStyle.webkitMaskImage;
  const color=getComputedStyle(document.querySelector('#tabFind .tab-label')).color;
  const rgb=color.match(/[\d.]+/g).slice(0,3).map(Number),lum=rgb=>rgb.map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);
  return{width:innerWidth,tabs:rect(tabs),tabOverflow:tabs.scrollWidth>tabs.clientWidth+1,tabAgeCount:document.querySelectorAll('.tab-age').length,buttons:[...tabs.querySelectorAll('.section-tab')].map(rect),section:rect(section),strip:rect(strip),row:rect(row),rowScrollWidth:row.scrollWidth,rowClientWidth:row.clientWidth,overflowX:rowStyle.overflowX,touchAction:rowStyle.touchAction,mask,clipped:row.querySelectorAll('.idea.is-clipped').length,ideasHelpCount:document.querySelectorAll('#ideasHeading,#help-ideasHeading,#info-ideasHeading,.ideas .module-info').length,visible,ticker:rect(document.querySelector('#recentActions')),topBar:rect(document.querySelector('.site-top')),header:rect(document.querySelector('header')),statusBar:rect(document.querySelector('#networkStatusBar')),empty:rect(document.querySelector('.ticker-empty')),tickerHelpCount:document.querySelectorAll('#recentActions .module-info, #help-recentActions, #info-recentActions').length,contrast:(lum([79,191,149])+.05)/(lum(rgb)+.05)};
 });
 const m=await measure();assert.ok(!m.tabOverflow&&m.tabAgeCount===0&&m.buttons.length===5&&Math.max(...m.buttons.map(r=>r.top))-Math.min(...m.buttons.map(r=>r.top))<=1&&m.buttons.every(r=>r.left>=m.tabs.left-.5&&r.right<=m.tabs.right+.5),JSON.stringify(m));
 assert.ok(m.visible.length>0&&m.clipped===0&&m.rowScrollWidth>m.rowClientWidth,JSON.stringify(m));
 assert.ok(Math.abs(m.strip.left-m.section.left)<=1&&Math.abs(m.strip.right-m.section.right)<=1,'Ideas strip bleeds seamlessly to #searchSection edges '+JSON.stringify({strip:m.strip,section:m.section}));
 assert.ok(/linear-gradient\(.+(transparent|rgba\(0,\s*0,\s*0,\s*0\)).+(transparent|rgba\(0,\s*0,\s*0,\s*0\))/i.test(m.mask||''),'Ideas strip must fade on both ends: '+m.mask);
 assert.equal(m.overflowX,'auto');
 assert.equal(m.ideasHelpCount,0,'Suggestions strip must not render a top-right info button');
 assert.ok(m.row.left>=0&&m.row.right<=width+.5&&m.visible.every(r=>r.top>=m.section.top),JSON.stringify(m));
 assert.ok(m.ticker.left>=m.topBar.left-.5&&m.ticker.right<=m.topBar.right+.5&&m.empty.left>=m.ticker.left&&m.empty.right<=m.ticker.right,JSON.stringify(m));
 if(width>=900)assert.ok(m.statusBar.left>=m.header.right+10&&m.statusBar.top<m.header.bottom,'Desktop network status sits next to POADOMAINS logo '+JSON.stringify({header:m.header,statusBar:m.statusBar}));
 assert.equal(m.tickerHelpCount,0,'Recent actions bar must not render a corner info button');
 assert.ok(Math.abs((m.empty.left+m.empty.right)/2-(m.ticker.left+m.ticker.right)/2)<=2,'Empty ticker label stays centered inside the ticker bar');
 assert.ok(m.contrast>=4.5,'Active Find tab label contrast '+m.contrast);
 // Slow continuous left-to-right scroll (even under OS reduced-motion) with seamless faded edges and non-fighting horizontal manual scroll.
 await page.emulateMedia({reducedMotion:'no-preference'});await page.mouse.move(0,0);
 await expect(page.locator('.ideas-masonry')).toHaveAttribute('data-motion','running');
 const before=await page.locator('.ideas-masonry').evaluate(n=>({left:n.scrollLeft,first:n.firstElementChild?.textContent||''}));
 await page.waitForFunction(b=>{const n=document.querySelector('.ideas-masonry');return n.scrollLeft<b.left-6||(n.firstElementChild?.textContent||'')!==b.first;},before);
 const afterAuto=await measure();assert.ok(afterAuto.clipped===0&&afterAuto.visible.every(r=>r.top>=afterAuto.section.top));
 const manualPos=await page.locator('.ideas-masonry').evaluate(n=>{const cur=n.scrollLeft,max=n.scrollWidth-n.clientWidth,target=Math.abs(cur-Math.min(260,max))>20?Math.min(260,max):Math.max(0,cur-80);n.scrollLeft=target;return n.scrollLeft;});
 assert.ok(manualPos>=0,'User can scroll suggestions horizontally: '+manualPos);
 await expect(page.locator('.ideas-masonry')).toHaveAttribute('data-motion','paused');
 assert.ok(await page.locator('.ideas-masonry a.idea').count()<=36);
 await page.emulateMedia({reducedMotion:'reduce'});

 await page.locator('#cartAnchor').scrollIntoViewIfNeeded();await expect(page.locator('#floatingCartBtn')).toBeHidden();
 assert.ok(await page.locator('#cartStatus').evaluate(n=>{const r=n.getBoundingClientRect(),hit=document.elementFromPoint(r.left+20,r.top+r.height/2);return hit===n||n.contains(hit);}), 'Inline cart counter is not covered');
 await page.locator('#advancedLink').click();await expect(page.locator('#floatingCartBtn')).toBeHidden();
 await page.locator('#tabFind').click();await page.evaluate(()=>scrollTo(0,0));

 for(const [tab,box]of [['#tabAuctions','#auctions'],['#tabMarket','#market'],['#tabExplore','#balances']]){const t=page.locator(tab);if(await t.count()){await t.click();if(await page.locator(box).count())assert.equal(await page.locator(box+' .card').count(),0);}}
 // Domain and Find must not manufacture a free title after projection hides it.
 await page.goto(h.url+'/d/'+encodeURIComponent('nexus'));await page.waitForFunction(()=>document.body.dataset.registryStatus==='ready');await expect(page.locator('#domainStatus')).toContainText('Unavailable');await expect(page.locator('#info-domainSection')).toContainText('not free to register');await expect(page.locator('#domainOwner')).toHaveText('No public ownership record.');assert.equal(await page.locator('#domainActions button').count(),0);await expect(page.locator('#domainOwnerTools')).toBeHidden();await expect(page.locator('#domainHistory')).toHaveText('No public history.');
 await page.goto(h.url+'/?q=nexus');await page.waitForFunction(()=>document.body.dataset.registryStatus==='ready');await page.locator('#searchInput').fill('👩🏿‍🦰');await page.locator('#searchBtn').click();await expect(page.locator('#searchResult')).toContainText('not free to register');assert.equal(await page.locator('#addToCartBtn').count(),0);
 await page.locator('#searchInput').fill('newpublicname');await page.locator('#searchBtn').click();await expect(page.locator('#searchResult')).toContainText('🪙 100 POA');await expect(page.locator('#searchResult')).not.toContainText('registry units');await expect(page.getByLabel('Add newpublicname to cart for 100 POA',{exact:true})).toBeVisible();await expect(page.locator('#cartCount')).toHaveText('1');await page.locator('#clearCart').click();
 await page.goto(h.url);await page.waitForFunction(()=>document.body.dataset.registryStatus==='ready');await expect(page.locator('#floatingCartBtn')).toBeHidden();if(process.env.PUBLIC_VIEW_SCREENSHOTS&&name==='chromium'){mkdirSync(process.env.PUBLIC_VIEW_SCREENSHOTS,{recursive:true});await page.screenshot({path:process.env.PUBLIC_VIEW_SCREENSHOTS+'/clean-'+(width===390?'mobile':'desktop')+'.png',fullPage:true});}
 // Regression (Nov 11 prod): the filtered public view must still build an unsigned handoff from its stored-state hash.
 await page.locator('#searchInput').fill('freshhandoffname');await page.locator('#searchInput').press('Enter');
 await page.locator('#searchResult #addToCartBtn').click();
 await page.locator('#advancedLink').click();await expect(page.locator('#floatingCartBtn')).toBeVisible();await page.locator('#floatingCartBtn').click();await expect(page.locator('#floatingCartPanel')).toBeVisible();await page.locator('#floatingCartClose').click();await expect(page.locator('#cartPrompt')).toContainText(h.payload.stateHash);
 await expect(page.locator('#cartPrompt')).not.toContainText("Couldn't build");const handoff=JSON.parse((await page.locator('#cartPrompt').innerText()).split('```json\n')[1].split('\n```')[0]);
 assert.equal(handoff.schemaVersion,'poa-domains.poa-checkout.v1');assert.equal(handoff.livePoA,false);assert.equal(handoff.unsigned,true);assert.equal(handoff.sequence,h.payload.state.sequence);assert.equal(handoff.totalPrice,'100.000000');await expect(page.locator('#cartPrompt')).not.toContainText('registry units');
 // Last known status: instant, stale marker on the line, age only in ℹ️, and a display-only Down never holds.
 h.networkStatus={level:'down',hold:false,lastKnown:true,ageMs:420000,stale:true,message:'🔴 PoA network Down — actions held ⏸️ until the network is back',livePoA:false};
 await page.reload();await expect(page.locator('#networkStatusText')).toHaveText('🔴 PoA network Down · actions held · 🕰️');await expect(page.locator('#networkStatusBar')).toHaveAttribute('data-stale','true');
 await expect(page.locator('#networkStatusDetail')).toContainText('Last checked 7 min ago');await expect(page.locator('#copyCartPrompt')).toBeEnabled();
 h.networkStatus={level:'down',hold:true,message:'🔴 PoA network Down — actions held ⏸️ until the network is back',livePoA:false};await page.reload();await expect(page.locator('#copyCartPrompt')).toBeEnabled();await expect(page.locator('#cartPrompt')).toContainText('CHECKOUT TEMPORARILY PAUSED');await expect(page.locator('#cartPrompt')).toContainText('Telemetry check-back stat');await expect(page.locator('#networkStatusBar')).toHaveAttribute('data-stale','false');
 h.networkStatus=undefined;await page.reload();
 await page.locator('#tabFind').click();await page.evaluate(()=>{localStorage.clear();});
 assert.deepEqual(errors,[]);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.close();}
 assert.deepEqual(h.writes,[]);assert.equal(engine.stateHash(),original.stateHash);console.log('PASS',name,'bounded 390/1440 tabs/chips/help/ticker, contrast>=4.5, stable title, six read-status dots, cart shortcut suppression; clean public view, empty ticker/collections, reserved hidden aliases, internal units, unchanged state, zero writes');
 }finally{await browser.close();await h.close();}
}
