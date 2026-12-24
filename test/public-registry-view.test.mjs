// Public snapshots only: no bootstrap, private keys, signatures, persistence or network.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {Engine} from '../dist/src/engine.js';
import {mainnetConfig} from '../dist/src/config.js';
import {ManualClock} from '../dist/src/clock.js';
import {publicRegistryRoute,publicActivityState,publicRegistryStats,publicDomainAvatarDeed,publicOwnerProfile,publicPagePreview,publicUiState,publicSitemapNames,publicSubdomainsPage,streamPublicStateResponse,streamPublicUiStateResponse,HIDDEN,AUDITED_REGISTRY,unavailableKey} from '../dist/public-registry-view.mjs';
import {publicNameUnavailable,registryUnit} from '../reference-web/shared.js';
import {original,auditedEngine,get} from './fixtures/audited-engine.mjs';
const collections=['names','deeds','auctions','offers','balances','credits','nonces','receipts','requests','bids'];
test('entire approved public inventory is hidden without mutating a byte of Engine state or identity',()=>{const e=auditedEngine(),before=e.snapshot(),data=get(e,'/v1/state').data;for(const k of collections)assert.deepEqual(data.state[k],{},k);assert.deepEqual(data.history,[]);assert.equal(data.state.sequence,16);assert.equal(data.stateHash,original.stateHash);assert.equal(data.publicView.stateHashScope,'complete-stored-state');assert.deepEqual(e.snapshot(),before);assert.equal(e.stateHash(),original.stateHash);assert.equal(get(e,'/healthz').data.principals,undefined);});
test('exact and alternate spellings, hidden ancestry, IDs and seeded account nonce never expose records or become free',()=>{const e=auditedEngine();for(const name of [...HIDDEN.names,'NEXUS','poa:nexus','👩🏿‍🦰','newchild.nexus','newchild.👩‍🦰'])for(const [path,query]of [['/v1/resolve',{name}],['/v1/quote',{name,action:'announceAuction'}],['/v1/names/'+encodeURIComponent(name),{}]]){const r=get(e,path,query);assert.equal(r.status,409,JSON.stringify({path,query,r}));assert.equal(r.data.code,'PUBLIC_RECORD_WITHHELD');assert.equal(r.data.accepted,false);assert.ok(!r.data.name&&!r.data.owner&&!r.data.deed);}
for(const [collection,ids]of Object.entries(HIDDEN).filter(([k])=>['deeds','auctions','offers','receipts'].includes(k)))for(const id of ids){if(collection==='deeds')continue;const r=get(e,'/v1/'+collection+'/'+id);assert.equal(r.status,409);assert.equal(r.data.code,'PUBLIC_RECORD_WITHHELD');assert.equal(r.data.accepted,collection==='receipts'?'unknown':false);assert.ok(!JSON.stringify(r.data).includes(id));}
for(const signer of HIDDEN.accounts)assert.equal(get(e,'/v1/nonce',{signer}).status,409);
for(const kind of ['auctions','offers'])assert.deepEqual(get(e,'/v1/'+kind,{limit:'1'}).data.items,[]);
assert.equal(e.stateHash(),original.stateHash);});
test('preview and submit guards run BEFORE Engine or escrow hooks, including old receipt replay and hidden IDs',()=>{const e=auditedEngine();let calls=0;e.preview=e.submit=()=>{calls++;throw Error('MUTATION_FORBIDDEN');};for(const path of ['/v1/intents','/v1/intents/preview'])for(const body of [{params:{name:'NEXUS'}},{params:{name:'👩🏿‍🦰'}},{params:{parent:'nexus'}},{params:{auctionId:HIDDEN.auctions[0]}},{signer:HIDDEN.accounts[0]},{requestId:HIDDEN.requests[15]}]){const r=publicRegistryRoute(e,{method:'POST',path,query:{},packet:JSON.stringify({body})},{beforeSubmit:()=>{calls++;}});assert.equal(r.status,409);}assert.equal(calls,0);assert.equal(e.stateHash(),original.stateHash);});
test('unit policy, not wallet money; opaque UI hints agree for every hidden name and emoji class',()=>{const e=auditedEngine(),cap=get(e,'/v1/capabilities',{include:'emoji'}).data;assert.equal(cap.livePoA,false);assert.equal(cap.newAccountRegistryUnits,undefined);assert.equal(cap.onboardingGrantRegistryUnits,undefined);assert.equal(cap.onboardingGrantPoa,undefined);assert.equal(cap.publicView.policy,'audited-withheld-records-v1');assert.equal(cap.registryUnits,undefined);assert.equal(cap.pricing.currency,'POA');assert.equal(cap.poaOnly.status,'on');assert.equal(cap.assets.POA.kind,'poa');assert.equal(cap.assets.POA.standardReserve,undefined);assert.ok(!/internal registry|internal-registry|internal units|registry units/.test(JSON.stringify({...cap,reservedCatalog:''})));for(const name of [...HIDDEN.names,'👩🏿‍🦰','child.nexus','child.👩🏿‍🦰'])assert.equal(publicNameUnavailable(name,cap),true,name);assert.equal(publicNameUnavailable('newpublicname',cap),false);assert.equal(registryUnit('POA'),'registry units');assert.equal(registryUnit('TEST'),'TEST registry units');assert.equal(unavailableKey('test'),unavailableKey('test'));assert.equal(e.stateHash(),original.stateHash);});
test('new unrelated public records remain visible and pagination omits hidden-ID cursors',()=>{const e=auditedEngine();for(const id of ['a'.repeat(64),'b'.repeat(64),'c'.repeat(64)])e.state.auctions[id]={id,name:'newpublicname',status:'live',reserve:'1000',asset:'POA'};e.state.names.newpublicname={auctionId:'a'.repeat(64)};const s=get(e,'/v1/state').data.state;assert.deepEqual(Object.keys(s.auctions),['a'.repeat(64),'b'.repeat(64),'c'.repeat(64)]);assert.deepEqual(Object.keys(s.names),['newpublicname']);let cursor,all=[];do{const p=get(e,'/v1/auctions',{limit:'1',...(cursor?{cursor}:{})});assert.equal(p.status,200);all.push(...p.data.items.map(x=>x.id));cursor=p.data.nextCursor;}while(cursor);assert.deepEqual(all,Object.keys(s.auctions));});

test('scanner exception is restricted to six reproducible public name IDs, not a file or rule bypass',async()=>{
 const {nameKey}=await import('../dist/src/names.js');
 const config=readFileSync('.gitleaks.toml','utf8'),section=config.split('[[allowlists]]')[2];
 assert.match(section,/targetRules = \["generic-api-key"\]/);assert.match(section,/condition = "AND"/);assert.ok(section.includes("(^|/)test/fixtures/public-view-state\\.json$"));
 const values=section.match(/regexes = \['''\^\(([^)]+)\)\$'''\]/)[1].split('|');
 assert.deepEqual(values,HIDDEN.names.map(n=>nameKey(AUDITED_REGISTRY,n,'emoji17-full')));assert.equal(values.length,6);
});

test('Engine derives accurate per-domain commit history without altering stateHash and exposes it on /v1/state and /v1/names/:name',async()=>{
 const {generateKeyPairSync}=await import('node:crypto');
 const {nativePrincipal,signBody}=await import('../dist/src/auth.js');
 const {buildMetadataWitness}=await import('../dist/src/interface.js');
 const {buildProfileWitness}=await import('../dist/src/profile.js');
 const {poaNewNamePriceMicros}=await import('../dist/src/new-name-prices.js');
 const mk=()=>{const k=generateKeyPairSync('ed25519').privateKey;return {key:k,id:nativePrincipal(k)};};
 const issuer=mk(),treasury=mk(),alice=mk(),bob=mk();
 let now=1795762600;
 const eng=new Engine(mainnetConfig(issuer.id,treasury.id,[alice.id,bob.id]),{now:()=>now});
 const commits=[];
 eng.attach({append:(c)=>{commits.push(structuredClone(c));},close:()=>{}});
 const sign=(who,action,params,reqId)=>signBody({
  domain:'poa-domains.local.intent.v1',revision:eng.config.revision,chainId:eng.config.chainId,
  genesisHash:eng.config.genesisHash,registryId:eng.registryId,policyHash:eng.policyHash,normalizationHash:eng.config.normalizationHash,
  signer:who.id,coSigners:[],requestId:reqId,nonce:eng.nextNonce(who.id),notBefore:0,deadline:now+3600,
  maxTotal:'0',maxNetworkFee:'0',action,params,
 },[who.key]);
 // 1. Issue maxi via POA checkout
 const r1=eng.submitEscrowIssue(sign(alice,'issueFromTreasury',{name:'maxi',asset:'POA',price:poaNewNamePriceMicros('standard'),expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness('maxi')},'issue-maxi-1'));
 assert.equal(r1.status,'succeeded');
 // 2. Update profile metadata on maxi (avatar + bio + POA)
 now+=60;
 const d1=eng.snapshot().deeds[r1.result.deedId];
 const r2=eng.submit(sign(alice,'setMetadata',{name:'maxi',expectedDeedId:d1.id,expectedVersion:d1.version,metadata:buildProfileWitness({name:'maxi',rightsHash:d1.rightsHash,poa:alice.id,description:'Builder',image:'https://example.com/a.jpg'})},'meta-maxi-1'));
 assert.equal(r2.status,'succeeded');
 // 3. Set records on maxi
 now+=60;
 const d2=eng.snapshot().deeds[d1.id];
 const r3=eng.submit(sign(alice,'setRecords',{name:'maxi',expectedDeedId:d2.id,expectedVersion:d2.version,records:[{type:'service',url:'https://maxi.example'}]},'rec-maxi-1'));
 assert.equal(r3.status,'succeeded');
 // 4. Set & clear primary name on maxi
 now+=60;
 const d3=eng.snapshot().deeds[d1.id];
 assert.equal(eng.submit(sign(alice,'setPrimaryName',{name:'maxi',expectedDeedId:d3.id,expectedVersion:d3.version},'prim-set')).status,'succeeded');
 now+=60;
 assert.equal(eng.submit(sign(alice,'setPrimaryName',{name:null,expectedDeedId:null,expectedVersion:0},'prim-clear')).status,'succeeded');
 // 5. Issue subname under maxi
 now+=60;
 const d4=eng.snapshot().deeds[d1.id];
 const rSub=eng.submitEscrowIssue(sign(bob,'issueSubname',{name:'sub.maxi',parentDeedId:d4.id,parentOwnerVersion:d4.ownerVersion,asset:'POA',price:'50000000',expectedGeneration:1,metadata:buildMetadataWitness('sub.maxi',{kind:'permanent'},d4.id)},'sub-maxi-1'));
 assert.equal(rSub.status,'succeeded');
 // 6. Escrow settle transfer maxi -> bob
 now+=60;
 const d5=eng.snapshot().deeds[d1.id];
 const rSettle=eng.submitEscrowIssue(sign(treasury,'escrowSettle',{name:'maxi',expectedDeedId:d5.id,expectedVersion:d5.version,expectedOwnerVersion:d5.ownerVersion,seller:alice.id,recipient:bob.id,auctionId:'a'.repeat(64),price:'250000000'},'escrow-settle-1'));
 assert.equal(rSettle.status,'succeeded');

 const stateResp=get(eng,'/v1/state').data;
 const nameResp=get(eng,'/v1/names/maxi').data;
 const subResp=get(eng,'/v1/names/sub.maxi').data;
 assert.equal(stateResp.history.length,7);
 assert.equal(nameResp.history.length,7,'maxi history includes mint, profile, records, primary set/clear, subname mint, and escrow sale');
 assert.equal(subResp.history.length,1);
 assert.deepEqual(nameResp.history.map(h=>h.action),['issueFromTreasury','setMetadata','setRecords','setPrimaryName','setPrimaryName','issueSubname','escrowSettle']);
 assert.deepEqual(nameResp.history[1].profileFields,['avatar','bio','POA']);
 assert.equal(nameResp.history[1].metadataVersion,2);
 assert.equal(nameResp.history[2].recordsCount,1);
 assert.deepEqual(nameResp.history[2].recordTypes,['service']);
 assert.equal(nameResp.history[3].clearedPrimary,false);
 assert.equal(nameResp.history[4].clearedPrimary,true);
 assert.equal(nameResp.history[4].name,'maxi');
 assert.equal(nameResp.history[5].parent,'maxi');
 assert.equal(nameResp.history[6].actor,alice.id);
 assert.equal(nameResp.history[6].recipient,bob.id);
 assert.equal(nameResp.history[6].amount,'250000000');

 // Replaying commits from genesis reproduces byte-identical stateHash AND identical derived history!
 const replayed=new Engine(eng.config,{now:()=>now});
 for(const c of commits)replayed.replay(c);
 assert.equal(replayed.stateHash(),eng.stateHash());
 assert.deepEqual(replayed.history(),eng.history());
 // Cheap O(1) deed peeks match full snapshot without cloning the entire registry state
 assert.equal(eng.peekActiveDeed('maxi')?.id,d1.id);
 assert.equal(eng.peekActiveDeed('does-not-exist'),null);
 assert.equal(eng.peekDeed(d1.id)?.name,'maxi');
 assert.equal(eng.peekDeed('0'.repeat(64)),null);

 // Zero-clone publicActivityState produces identical activity feed items to full /v1/state without shipping deed metadata
 const {buildActivityFeed}=await import('../dist/src/activity.js');
 const slimAct=publicActivityState(eng);
 assert.equal(slimAct.state.deeds[d1.id].metadata,undefined,'activity projection strips heavy deed metadata');
 const feedFromFull=buildActivityFeed(stateResp,[],{origin:'https://poadomains.link',serverTimeMs:1795763000000});
 const feedFromSlim=buildActivityFeed(slimAct,[],{origin:'https://poadomains.link',serverTimeMs:1795763000000});
 assert.deepEqual(feedFromSlim.items,feedFromFull.items);

 // publicPagePreview returns compact site/domain/owner previews, respects profileResetAt, and enforces audited withholding
 const sitePrev=publicPagePreview(eng,'site');
 assert.equal(sitePrev.activeCount,2);
 const domPrev=publicPagePreview(eng,'d','maxi',{market:[],subnames:[{parent:'maxi',status:'OPEN',price:'100.000000',seller:bob.id}]});
 assert.equal(domPrev.withheld,false);
 // maxi was transferred from Alice to Bob (profileResetAt=2), so Alice's old profile must NOT leak into preview metadata
 assert.equal(domPrev.state.deeds[d1.id].metadata.length,0);
 assert.equal(domPrev.escrow.subnames.length,1);
 const subPrev=publicPagePreview(eng,'d','sub.maxi',{market:[],subnames:[]});
 assert.equal(subPrev.parentExists,true);
 assert.equal(Object.values(subPrev.state.deeds)[0].metadata.length,1);
 const missingSubPrev=publicPagePreview(eng,'d','fuck.aii',{market:[],subnames:[]});
 assert.equal(missingSubPrev.parentExists,false);
 assert.deepEqual(missingSubPrev.state.names,{});
 const ownerPrev=publicPagePreview(eng,'p',bob.id,{market:[{seller:bob.id,status:'OPEN'},{seller:alice.id,status:'OPEN'}],subnames:[]});
 assert.equal(ownerPrev.heldCount,2);
 assert.equal(ownerPrev.escrow.market.length,1);

 // Fast O(1) publicDomainAvatarDeed serves active deeds without scanning history and enforces audited withholding
 const fastAvatar=publicDomainAvatarDeed(eng,'maxi');
 assert.equal(fastAvatar.status,200);
 assert.equal(JSON.parse(fastAvatar.jsonText).deed.profileResetAt,2);
 assert.equal(publicDomainAvatarDeed(eng,'missingname').status,404);
 assert.equal(publicDomainAvatarDeed(eng,'bad!!name').status,400);

 const audited=auditedEngine();
 assert.equal(publicDomainAvatarDeed(audited,'nexus').status,409);
 assert.equal(publicPagePreview(audited,'site').activeCount,0);
 assert.equal(publicPagePreview(audited,'d','nexus').withheld,true);
 assert.equal(publicPagePreview(audited,'d','👩🏿‍🦰').withheld,true);
 assert.equal(publicPagePreview(audited,'p',HIDDEN.accounts[0]).withheld,true);
 assert.equal(publicPagePreview(audited,'p','nexus').withheld,true);
 assert.deepEqual(publicActivityState(audited).state.deeds,{});
 assert.deepEqual(publicActivityState(audited).state.receipts,{});

 // publicUiState omits requests, entry.key, default boilerplate metadata on active deeds, trims history, and preserves profiles + rightsHash + audited withholding
 const uiCompact=publicUiState(eng);
 assert.equal(uiCompact.uiCompact,true);
 assert.equal(uiCompact.stateHash,eng.stateHash());
 assert.equal(uiCompact.publicView.filtered,true);
 assert.equal(uiCompact.publicView.stateHashScope,'complete-stored-state');
 assert.equal(uiCompact.publicView.sequenceScope,'complete-stored-state');
 assert.equal(uiCompact.publicView.policy,'compact-ui-view-v1');
 assert.deepEqual(uiCompact.state.requests,{});
 assert.equal(uiCompact.state.names.maxi.key,undefined,'ui-state omits unused name key');
 assert.equal(uiCompact.state.deeds[d1.id].rightsHash,d1.rightsHash,'ui-state keeps rightsHash for profile signing');
 assert.ok(uiCompact.state.deeds[d1.id].metadata.some(m=>m?.document?.schema==='poa-domains.profile.v1'),'ui-state preserves custom profile metadata');
 assert.deepEqual(uiCompact.state.deeds[rSub.result.deedId].metadata,[],'ui-state strips default boilerplate metadata on active deeds');
 for(const r of Object.values(uiCompact.state.receipts)){assert.equal(r.status,'succeeded');assert.equal(r.requestId,undefined);}
 const uiAudited=publicUiState(audited);
 assert.deepEqual(uiAudited.state.names,{});
 assert.deepEqual(uiAudited.state.deeds,{});
 assert.deepEqual(uiAudited.state.receipts,{});

 // publicSitemapNames returns sorted active public names without hidden records
 const sNames=publicSitemapNames(eng);
 assert.deepEqual(sNames.names,['maxi','sub.maxi']);
 assert.deepEqual(publicSitemapNames(audited).names,[]);

 // publicSubdomainsPage paginates subdomains with ownerPrimary and enforces bounds + audited withholding
 const subPage1=publicSubdomainsPage(eng,'maxi',{page:'1',limit:'50'});
 assert.equal(subPage1.status,200);
 const subBody1=JSON.parse(subPage1.jsonText);
 assert.equal(subBody1.parent,'maxi');
 assert.equal(subBody1.total,1);
 assert.equal(subBody1.totalPages,1);
 assert.equal(subBody1.items[0].name,'sub.maxi');
 assert.equal(subBody1.items[0].owner,bob.id);
 assert.equal(publicSubdomainsPage(eng,'sub.maxi',{}).status,400);
 assert.equal(publicSubdomainsPage(eng,'maxi',{limit:'101'}).status,400);
 assert.equal(publicSubdomainsPage(eng,'missing',{}).status,404);
 assert.equal(publicSubdomainsPage(audited,'nexus',{}).status,409);

 // streamPublicStateResponse & streamPublicUiStateResponse match non-streaming projections byte-for-byte in JSON semantics (both normal and audited) + HEAD/cancel safe
 assert.deepEqual(await streamPublicStateResponse(eng,'GET').json(),stateResp);
 assert.deepEqual(await streamPublicStateResponse(audited,'GET').json(),get(audited,'/v1/state').data);
 assert.deepEqual(await streamPublicUiStateResponse(eng,'GET').json(),uiCompact);
 assert.deepEqual(await streamPublicUiStateResponse(audited,'GET').json(),uiAudited);
 assert.equal((await streamPublicStateResponse(eng,'HEAD').arrayBuffer()).byteLength,0);
 assert.equal((await streamPublicUiStateResponse(eng,'HEAD').arrayBuffer()).byteLength,0);
 const canceledStream=streamPublicStateResponse(eng,'GET');
 await canceledStream.body?.cancel();

 // publicOwnerProfile resolves by principal and by domain name without shipping /v1/state, and enforces audited withholding
 const byPrincipal=publicOwnerProfile(eng,bob.id);
 assert.equal(byPrincipal.owner,bob.id);
 assert.equal(byPrincipal.resolvedFromDomain,null);
 assert.deepEqual(byPrincipal.names,['maxi','sub.maxi']);
 assert.equal(byPrincipal.sequence,eng.sequence);
 const byDomain=publicOwnerProfile(eng,'maxi');
 assert.equal(byDomain.owner,bob.id);
 assert.equal(byDomain.resolvedFromDomain,'maxi');
 assert.deepEqual(byDomain.names,['maxi','sub.maxi']);
 assert.equal(publicOwnerProfile(eng,'unregisterednope').owner,null);
 assert.throws(()=>publicOwnerProfile(audited,'nexus'),/PUBLIC_RECORD_WITHHELD/);
});

test('publicRegistryStats pre-aggregates exact counts, respects audited withholding, and unions extra market users',async()=>{
 const {generateKeyPairSync}=await import('node:crypto');
 const {nativePrincipal,signBody}=await import('../dist/src/auth.js');
 const {buildMetadataWitness}=await import('../dist/src/interface.js');
 const {buildProfileWitness}=await import('../dist/src/profile.js');
 const {poaNewNamePriceMicros}=await import('../dist/src/new-name-prices.js');
 const mk=()=>{const k=generateKeyPairSync('ed25519').privateKey;return {key:k,id:nativePrincipal(k)};};
 const issuer=mk(),treasury=mk(),alice=mk(),bob=mk(),marketOnly=mk();
 let now=1795762600;
 const eng=new Engine(mainnetConfig(issuer.id,treasury.id,[alice.id,bob.id]),{now:()=>now});
 const sign=(who,action,params,reqId)=>signBody({
  domain:'poa-domains.local.intent.v1',revision:eng.config.revision,chainId:eng.config.chainId,
  genesisHash:eng.config.genesisHash,registryId:eng.registryId,policyHash:eng.policyHash,normalizationHash:eng.config.normalizationHash,
  signer:who.id,coSigners:[],requestId:reqId,nonce:eng.nextNonce(who.id),notBefore:0,deadline:now+3600,
  maxTotal:'0',maxNetworkFee:'0',action,params,
 },[who.key]);
 // Register word root, single-emoji premium root, subdomain, profile + primary
 const rWord=eng.submitEscrowIssue(sign(alice,'issueFromTreasury',{name:'alpha',asset:'POA',price:poaNewNamePriceMicros('standard'),expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness('alpha')},'st-word'));
 assert.equal(rWord.status,'succeeded');
 now+=60;
 const rEmoji=eng.submitEscrowIssue(sign(bob,'issueFromTreasury',{name:'🔥',asset:'POA',price:poaNewNamePriceMicros('premium'),expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness('🔥')},'st-emoji'));
 assert.equal(rEmoji.status,'succeeded');
 now+=60;
 const dWord=eng.snapshot().deeds[rWord.result.deedId];
 assert.equal(eng.submit(sign(alice,'setMetadata',{name:'alpha',expectedDeedId:dWord.id,expectedVersion:dWord.version,metadata:buildProfileWitness({name:'alpha',rightsHash:dWord.rightsHash,poa:alice.id,description:'Builder bio',image:'https://example.com/a.jpg'})},'st-meta')).status,'succeeded');
 now+=60;
 const dWord2=eng.snapshot().deeds[rWord.result.deedId];
 assert.equal(eng.submit(sign(alice,'setPrimaryName',{name:'alpha',expectedDeedId:dWord2.id,expectedVersion:dWord2.version},'st-prim')).status,'succeeded');
 now+=60;
 const dWord3=eng.snapshot().deeds[rWord.result.deedId];
 assert.equal(eng.submitEscrowIssue(sign(bob,'issueSubname',{name:'app.alpha',parentDeedId:dWord3.id,parentOwnerVersion:dWord3.ownerVersion,asset:'POA',price:'50000000',expectedGeneration:1,metadata:buildMetadataWitness('app.alpha',{kind:'permanent'},dWord3.id)},'st-sub')).status,'succeeded');

 const stats=publicRegistryStats(eng,{extraUsers:[marketOnly.id,alice.id],marketParticipantsIncluded:true});
 assert.equal(stats.schema,'poa-domains.stats.v1');
 assert.equal(stats.sequence,eng.sequence);
 assert.equal(stats.totalActive,3);
 assert.equal(stats.rootCount,2);
 assert.equal(stats.subCount,1);
 assert.equal(stats.catCounts.word,1);
 assert.equal(stats.catCounts['single-emoji'],1);
 assert.equal(stats.catCounts.subdomain,1);
 assert.equal(stats.lenBuckets['1'],1);
 assert.equal(stats.lenBuckets['5-8'],1);
 assert.equal(stats.uniqueHolders,2);
 assert.equal(stats.uniqueUsers,3);
 assert.equal(stats.marketParticipantsIncluded,true);
 assert.equal(stats.mintCount,2);
 assert.equal(stats.mintVolumeMicros,'1100000000');
 assert.equal(stats.profileStats.withProfile,1);
 assert.equal(stats.profileStats.withBio,1);
 assert.equal(stats.profileStats.withImage,1);
 assert.equal(stats.profileStats.withWallets,1);
 assert.equal(stats.profileStats.withPrimary,1);
 assert.deepEqual(stats.primaryNames,{[alice.id]:'alpha'});
 assert.deepEqual(stats.parentCounts,[['alpha',1]]);
 assert.equal(stats.topHolders.length,2);

 // Audited registry withholds all hidden records from /v1/stats
 const audited=auditedEngine();
 const hiddenStats=publicRegistryStats(audited);
 assert.equal(hiddenStats.totalActive,0);
 assert.equal(hiddenStats.uniqueHolders,0);
 assert.equal(hiddenStats.uniqueUsers,0);
 assert.equal(hiddenStats.mintCount,0);
 assert.deepEqual(hiddenStats.primaryNames,{});
 assert.deepEqual(hiddenStats.parentCounts,[]);
});
