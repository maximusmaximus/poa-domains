// Deterministic synthetic identities, local mock network only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { Fault, canonical } from '../../src/core.js';
import { parseEscrowFault } from '../../src/errors.js';
import { base58 } from '../../src/native-crypto.js';
import { Escrow, invariant } from '../escrow.js';
import { publicCommand, accountView, marketView, subnameView, waitTimeTelemetry } from '../escrow-public.js';
import { escrowHttp, sanitizeErrorForLog, type EscrowHttpErrorInfo } from '../escrow-http.js';
import { parseRestoreInput } from '../restore-input.js';
import { MemoryJournal, MockNetwork, policy, signer, who, key, command, depositBody } from './escrow-fixture.js';
const packet=(actor:number,action:string,params:Record<string,unknown>,id='public-1',changes={})=>{const c={...command(who(actor),id,action,params),expires:1800001800,...changes};return JSON.stringify({command:c,signature:base58(sign(null,Buffer.from(canonical(c)),key(actor)))});};
function fixture(){const net=new MockNetwork(),journal=new MemoryJournal(policy),titles={terms:()=>({reserve:'1.000000',window:86400000,quiet:86400000}),validate:()=>{},commit:()=>{}};return {net,journal,escrow:new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true)};}
async function call(e:ReturnType<typeof fixture>,actor:number,action:string,params:Record<string,unknown>,id:string,endpoint='command'){return publicCommand(()=>e.escrow,packet(actor,action,params,id,{expires:Math.floor(e.net.now/1000)+1800}),'test-registry',endpoint,e.net.now);}
async function fund(e:ReturnType<typeof fixture>,actor:number,amount:string,id:string,final=true){const x:any=await call(e,actor,'intent',{amount},id,'intent'),intent=x.result.intent;const txid=e.net.add(depositBody(actor,policy.wallet,amount,intent),final?5:0,final);if(final)await call(e,actor,'detect',{intent,txid},id+'-detect');return {intent,txid};}
test('public signatures reject impersonation, changed fields, wrong chain/registry, expiry and admin actions before initializing escrow',async()=>{let calls=0;const get=()=>{calls++;throw Error('MUST_NOT_INIT');};for(const text of ['{}',packet(3,'intent',{amount:'1.000000'},'x',{actor:who(4)}),packet(3,'intent',{amount:'1.000000'},'x',{chainId:'wrong'}),packet(3,'intent',{amount:'1.000000'},'x',{registryId:'wrong'}),packet(3,'intent',{amount:'1.000000'},'x',{expires:1800000000}),packet(3,'intent',{amount:'1.000000'},'x',{expires:1800003601}),packet(3,'pause',{paused:false})])await assert.rejects(()=>publicCommand(get,text,'test-registry','intent',1800000000000));assert.equal(calls,0);});
test('every intent/withdraw/account endpoint binds its own signed action and limits without accepting redirection',async()=>{const e=fixture();await e.escrow.pause(false);for(const [action,endpoint] of [['withdraw','intent'],['intent','withdraw'],['intent','account']] as const)await assert.rejects(()=>call(e,3,action,{amount:'1.000000'},action,endpoint),/ESCROW_ENDPOINT_ACTION/);await assert.rejects(()=>call(e,3,'intent',{amount:'10000.000001'},'oversize','intent'),/ESCROW_PAYOUT_LIMIT/);await assert.rejects(()=>call(e,3,'withdraw',{amount:'1.000000',to:who(4)},'redirect','withdraw'));assert.equal(e.escrow.state().sequence,1);});
test('signed account is read-only, payer-scoped, repeatable, and available while operator setup is held',async()=>{const e=fixture();await e.escrow.pause(false);await fund(e,3,'3.000000','fund');const seq=e.escrow.state().sequence;const a:any=await publicCommand(()=>e.escrow,packet(4,'view',{}),'test-registry','account',e.net.now,false);assert.equal(a.account.payer,who(4));assert.equal(a.account.available,'0.000000');assert.equal(a.account.deposits.length,0);assert.equal(e.escrow.state().sequence,seq);assert.equal(e.net.calls,0);await assert.rejects(()=>publicCommand(()=>e.escrow,packet(3,'withdraw',{amount:'1.000000'}),'test-registry','withdraw',e.net.now,false),/ESCROW_OPERATOR_SETUP_HELD/);});
test('public intent replay is exact; changed payload cannot create a second obligation',async()=>{const e=fixture();await e.escrow.pause(false);const a:any=await call(e,3,'intent',{amount:'1.000000'},'once','intent');assert.equal(a.result.payer,who(3));const b:any=await call(e,3,'intent',{amount:'1.000000'},'once','intent');assert.deepEqual(a,b);await assert.rejects(()=>call(e,3,'intent',{amount:'2.000000'},'once','intent'),/ESCROW_IDEMPOTENCY_CONFLICT/);assert.equal(Object.keys(e.escrow.state().deposits).length,1);});
test('read-only receipt states wait, surface binding mismatch diagnostics, see a verified bound transfer, and show final only after signed credit',async()=>{
 const e=fixture();await e.escrow.pause(false);
 const {intent,txid}=await fund(e,3,'1.000000','receipt',false);
 assert.equal((await e.escrow.depositView(intent) as any).status,'waiting');
 assert.equal((await e.escrow.depositView(intent,txid) as any).status,'seen');
 // Binding mismatch diagnostics: wrong sender, wrong amount, wrong memo, wrong recipient.
 const wrongSender=e.net.add(depositBody(4,policy.wallet,'1.000000',intent,1),5,true);
 assert.deepEqual(await e.escrow.depositView(intent,wrongSender).then((v:any)=>({status:v.status,mismatch:v.mismatch})),{status:'mismatch',mismatch:'sender'});
 const wrongAmount=e.net.add(depositBody(3,policy.wallet,'2.000000',intent,2),5,true);
 assert.deepEqual(await e.escrow.depositView(intent,wrongAmount).then((v:any)=>({status:v.status,mismatch:v.mismatch})),{status:'mismatch',mismatch:'amount'});
 const wrongMemo=e.net.add(depositBody(3,policy.wallet,'1.000000','0'.repeat(64),3),5,true);
 assert.deepEqual(await e.escrow.depositView(intent,wrongMemo).then((v:any)=>({status:v.status,mismatch:v.mismatch})),{status:'mismatch',mismatch:'memo'});
 const wrongTo=e.net.add(depositBody(3,who(4),'1.000000',intent,4),5,true);
 assert.deepEqual(await e.escrow.depositView(intent,wrongTo).then((v:any)=>({status:v.status,mismatch:v.mismatch})),{status:'mismatch',mismatch:'recipient'});
 const seq=e.escrow.state().sequence;assert.equal(e.escrow.state().assets,'0');assert.equal(e.net.calls,0);
 e.net.txs[txid]!.valid=false;assert.equal((await e.escrow.depositView(intent,txid) as any).status,'waiting');
 e.net.txs[txid]!.valid=true;e.net.txs[txid]!.attestations=5;assert.equal((await e.escrow.depositView(intent,txid) as any).status,'seen');
 assert.equal(e.escrow.state().sequence,seq);
 await call(e,3,'detect',{intent,txid},'credit');
 assert.equal((await e.escrow.depositView(intent,txid) as any).status,'final');assert.equal(e.escrow.state().assets,'1000000');
});
test('fixed-price purchase reserves exact funds, has no listing expiry before buy, rejects bid/wrong price and preserves public history',async()=>{const e=fixture();await e.escrow.pause(false);await fund(e,3,'5.000000','fixed-fund');const x:any=await call(e,2,'list',{name:'name',price:'2.000000'},'fixed-list');const auction=x.result.auction;assert.equal(marketView(e.escrow.state(),'name')[0]!.closes,0);await assert.rejects(()=>call(e,3,'bid',{auction,amount:'2.000000'},'wrong-kind'),/ESCROW_MARKET_KIND/);await assert.rejects(()=>call(e,3,'buy',{auction,amount:'2.000001'},'wrong-price'),/ESCROW_PRICE/);await call(e,3,'buy',{auction,amount:'2.000000'},'fixed-buy');assert.equal(e.escrow.state().available[who(3)],'3000000');assert.equal(e.escrow.state().auctions[auction]!.high!.payer,who(3));await assert.rejects(()=>call(e,4,'buy',{auction,amount:'2.000000'},'twice'));assert.equal(marketView(e.escrow.state())[0]!.kind,'fixed');assert.equal(marketView(e.escrow.state())[0]!.history.length,2);invariant(e.escrow.state());assert.equal(e.net.calls,0);});
test('marketView reports awaitingFirstBid until first bid starts timer, exact >10% minimumNextBid, and bidder history for outbid tracking',async()=>{
 const e=fixture();await e.escrow.pause(false);
 await fund(e,3,'10.000000','m3');await fund(e,4,'10.000000','m4');
 const opened:any=await call(e,2,'open',{name:'popular',reserve:'2.000000'},'open-pop');
 const before=marketView(e.escrow.state(),'popular')[0]!;
 assert.equal(before.awaitingFirstBid,true);assert.equal(before.closes,0);assert.equal(before.startedAt,null);assert.equal(before.minimumNextBid,'2.000000');assert.deepEqual(before.bidders,[]);
 const startMs=e.net.now+5000;e.net.now=startMs;
 await call(e,3,'bid',{auction:opened.result.auction,amount:'2.000000'},'bid-3');
 const acc3Leading=accountView(e.escrow.state(),who(3));
 assert.equal(acc3Leading.available,'8.000000');assert.equal(acc3Leading.lockedInAuctions,'2.000000');
 const live=marketView(e.escrow.state(),'popular')[0]!;
 assert.equal(live.awaitingFirstBid,false);assert.equal(live.startedAt,startMs);assert.equal(live.closes,startMs+86400000);assert.equal(live.minimumNextBid,'2.200001');assert.deepEqual(live.bidders,[who(3)]);
 await call(e,4,'bid',{auction:opened.result.auction,amount:'3.000000'},'bid-4');
 // Outbid returns who(3)'s 2 POA immediately to available balance (locked drops to 0) so who(3) can re-bid or withdraw right away.
 const acc3Outbid=accountView(e.escrow.state(),who(3));
 assert.equal(acc3Outbid.available,'10.000000');assert.equal(acc3Outbid.lockedInAuctions,'0.000000');
 const acc4Leading=accountView(e.escrow.state(),who(4));
 assert.equal(acc4Leading.available,'7.000000');assert.equal(acc4Leading.lockedInAuctions,'3.000000');
 const outbid=marketView(e.escrow.state(),'popular')[0]!;
 assert.equal(outbid.high?.payer,who(4));assert.equal(outbid.high?.amount,'3.000000');assert.equal(outbid.minimumNextBid,'3.300001');assert.deepEqual(outbid.bidders,[who(3),who(4)]);
});
test('public projections contain no signed request, retained outbox body, title consent or journal',async()=>{const e=fixture();await e.escrow.pause(false);await fund(e,3,'1.000000','private');await call(e,3,'withdraw',{amount:'1.000000'},'refund','withdraw');await e.escrow.tick();const text=JSON.stringify({market:marketView(e.escrow.state()),account:accountView(e.escrow.state(),who(3))});for(const field of ['"body"','"packet"','"requests"','"signature"','"sig"','"journal"'])assert(!text.includes(field));assert(text.includes('UNKNOWN'));});
test('freshness/paused UI display cannot bypass uncached financial hold',async()=>{const e=fixture();await e.escrow.pause(false);assert.equal((await e.escrow.readiness()).held,false);e.net.stale=true;await assert.rejects(()=>call(e,3,'intent',{amount:'1.000000'},'stale','intent'),/ESCROW_STALE/);e.net.now+=10001;assert.equal((await e.escrow.readiness()).held,true);assert.equal(e.net.calls,0);});
const env={POA_ESCROW_ENABLED:'true',PUBLIC_EXPLORER_URL:'https://app.example'};
const req=(path:string,body='{}',headers:Record<string,string>={})=>new Request('https://app.example/v1/escrow/'+path,{method:'POST',headers:{'content-type':'application/json',...headers},body});
for(const [name,request] of [
 ['unsigned',req('intent')],['duplicate JSON fields',req('intent','{"command":{},"command":{},"signature":"x"}')],['prototype JSON',req('intent','{"command":{},"signature":"x","__proto__":{}}')],['oversize',req('intent','x'.repeat(65537))],['compressed',req('intent','{}',{'content-encoding':'gzip'})],['cross-origin',req('intent','{}',{origin:'https://evil.example'})],['cross-site',req('intent','{}',{'sec-fetch-site':'cross-site'})],['admin credential',req('withdraw','{}',{authorization:'Bearer not-an-admin-token'})],['duplicate query',new Request('https://app.example/v1/escrow/intent?id=x&id=y')],['unknown query',new Request('https://app.example/v1/escrow/market?token=x')],['invalid txid',new Request('https://app.example/v1/escrow/intent?id='+'a'.repeat(64)+'&txid=bad')],['wrong method',new Request('https://app.example/v1/escrow/withdraw')]
] as const)test('HTTP rejects '+name+' before dispatch',async()=>{let calls=0;const r=await escrowHttp(request,env,()=>{calls++;throw Error('MUST_NOT_DISPATCH');});assert(r.status>=400);assert.equal(calls,0);assert.equal(r.headers.get('cache-control'),'no-store');});
test('OFF capabilities are neutral; every other public route is absent without initializing RPC or networking',async()=>{for(const path of ['capabilities','market','domain?name=x','intent?id='+'a'.repeat(64)]){let calls=0;const r=await escrowHttp(new Request('https://app.example/v1/escrow/'+path),{...env,POA_ESCROW_ENABLED:'false'},()=>{calls++;throw Error('MUST_NOT_INIT');});assert.equal(r.status,path==='capabilities'?200:404);if(path==='capabilities')assert.deepEqual((await r.json() as any).enabled,false);assert.equal(calls,0);}});

test('post-dispatch storage/outcome failures are UNKNOWN, never falsely rejected',async()=>{for(const error of [Error('ESCROW_UNAVAILABLE'),Error('storage failed after commit')]){const r=await escrowHttp(req('intent',packet(3,'intent',{amount:'1.000000'})),env,()=>({escrowRead:async()=>({}),escrowCommand:async()=>{throw error;}}));assert.equal(r.status,503);assert.equal((await r.json() as any).accepted,'unknown');}});
test('known pre-write business failure stays rejected without exposing details',async()=>{const r=await escrowHttp(req('withdraw',packet(3,'withdraw',{amount:'1.000000'})),env,()=>({escrowRead:async()=>({}),escrowCommand:async()=>{throw Error('ESCROW_PAUSED');}}));assert.equal(r.status,409);assert.equal((await r.json() as any).accepted,false);});

test('slow overlapping display probes are one flight even after 10s; cache TTL starts when settled',async()=>{
 const e=fixture();await e.escrow.pause(false);let probes=0,release!:(v:any)=>void;
 Object.assign(e.net,{displayStatus:()=>{probes++;return new Promise(r=>{release=r;});}});
 const first=e.escrow.readiness();e.net.now+=11000;
 const second=e.escrow.readiness();assert.equal(first,second);assert.equal(probes,1);
 release({chain:e.net.chain,asOf:e.net.now,stale:false,height:10,root:'a'.repeat(64),fee:'0.000000'});
 const shown=await first;assert.equal(shown.held,false);assert.equal(shown.durationMs,11000);assert.equal(shown.slow,true);assert.equal(shown.code,null);
 e.net.now+=9999;assert.equal((await e.escrow.readiness()).held,false);assert.equal(probes,1);
 e.net.now+=2;const next=e.escrow.readiness();assert.equal(probes,2);release(await e.net.status());await next;assert.equal(e.net.calls,0);
});
test('inflight or cached display success cannot authorize a stale signed financial command',async()=>{
 const e=fixture();await e.escrow.pause(false);let release!:(v:any)=>void;Object.assign(e.net,{displayStatus:()=>new Promise(r=>{release=r;})});
 const pending=e.escrow.readiness(),before=e.escrow.state();e.net.stale=true;
 await assert.rejects(()=>call(e,3,'intent',{amount:'1.000000'},'pending-display','intent'),/ESCROW_STALE/);
 release({...await e.net.status(),stale:false});assert.equal((await pending).held,false);
 await assert.rejects(()=>call(e,3,'intent',{amount:'1.000000'},'cached-display','intent'),/ESCROW_STALE/);
 assert.deepEqual(e.escrow.state(),before);assert.equal(e.net.calls,0);
});
test('display success expires at the unchanged financial age limit, not only its TTL',async()=>{
 const e=fixture();let probes=0;const asOf=e.net.now-89000;Object.assign(e.net,{displayStatus:async()=>{probes++;return {...await e.net.status(),asOf};}});
 assert.equal((await e.escrow.readiness()).held,false);e.net.now+=1001;
 const shown=await e.escrow.readiness();assert.equal(shown.held,true);assert.equal(shown.code,'ESCROW_STALE');assert.equal(probes,2);
});
test('display error telemetry is bounded public codes, never raw private exception details',async()=>{
 const e=fixture();Object.assign(e.net,{displayStatus:async()=>{throw Error('synthetic-private-node-url-and-credential');}});
 const shown=await e.escrow.readiness();assert.equal(shown.held,true);assert.equal(shown.code,'ESCROW_NODE_UNAVAILABLE');assert.equal(shown.timing,null);assert.ok(!JSON.stringify(shown).includes('synthetic-private'));
});
test('expired, malformed, and bad-base58 commands throw deterministic ESCROW_* validation codes and never map to 503 across DO RPC',async()=>{
 const get=()=>{throw Error('MUST_NOT_INIT');};
 await assert.rejects(()=>publicCommand(get,packet(3,'intent',{amount:'1.000000'},'exp',{expires:1800000000}),'test-registry','intent',1800000000000),/ESCROW_COMMAND_EXPIRED/);
 await assert.rejects(()=>publicCommand(get,JSON.stringify({command:{action:'view'},signature:'bad'}),'test-registry','account',1800000000000),/ESCROW_COMMAND_SCHEMA/);
 await assert.rejects(()=>publicCommand(get,JSON.stringify({command:{...command(who(3),'sig','view',{}),expires:1800001800},signature:'not-base58!'}),'test-registry','account',1800000000000),/ESCROW_SIGNATURE/);
 await assert.rejects(()=>publicCommand(get,JSON.stringify({command:{...command('poa1bad!','addr','view',{}),expires:1800001800},signature:'1'.repeat(88)}),'test-registry','account',1800000000000),/ESCROW_ADDRESS/);
 // Simulate DO RPC prototype stripping (plain Error with catalogue code message).
 for(const code of ['ESCROW_COMMAND_EXPIRED','ESCROW_COMMAND_SCHEMA','ESCROW_SIGNATURE','SCHEMA']){
  const r=await escrowHttp(req('account',packet(3,'view',{})),env,()=>({escrowRead:async()=>({}),escrowCommand:async()=>{throw new Error(code);}}));
  assert.equal(r.status,400,code);
  const b=await r.json() as any;assert.equal(b.code,code);assert.equal(b.accepted,false);
 }
});
test('display readiness backs off 15s on ESCROW_STALE / ESCROW_NODE_HTTP / ESCROW_PROTOCOL_CHANGED while financial commands stay uncached',async()=>{
 const e=fixture();await e.escrow.pause(false);let probes=0;let mode:'stale'|'http'|'proto'|'ok'='stale';
 Object.assign(e.net,{displayStatus:async()=>{probes++;if(mode==='http')throw Error('ESCROW_NODE_HTTP');if(mode==='proto')throw Error('ESCROW_PROTOCOL_CHANGED');return {...await e.net.status(),stale:mode==='stale'};}});
 const h1=await e.escrow.readiness();assert.equal(h1.held,true);assert.equal(h1.code,'ESCROW_STALE');assert.equal(probes,1);
 e.net.now+=12000;
 assert.equal((await e.escrow.readiness()).code,'ESCROW_STALE');assert.equal(probes,1,'stale hold stays cached for 15s');
 // Uncached financial command still succeeds immediately when upstream is healthy.
 mode='ok';
 const intentRes:any=await call(e,3,'intent',{amount:'1.000000'},'uncached-ok','intent');
 assert.ok(intentRes.result.intent,'financial command bypasses 15s display hold cache');
 e.net.now+=3001;
 const recovered=await e.escrow.readiness();assert.equal(recovered.held,false);assert.equal(probes,2);
 // HTTP 503 display hold also caches for 15s.
 e.net.now+=10001;mode='http';
 const h2=await e.escrow.readiness();assert.equal(h2.held,true);assert.equal(h2.code,'ESCROW_NODE_HTTP');assert.equal(probes,3);
 e.net.now+=14999;assert.equal((await e.escrow.readiness()).code,'ESCROW_NODE_HTTP');assert.equal(probes,3);
 e.net.now+=2;mode='proto';
 const h3=await e.escrow.readiness();assert.equal(h3.held,true);assert.equal(h3.code,'ESCROW_PROTOCOL_CHANGED');assert.equal(probes,4);
 e.net.now+=14999;assert.equal((await e.escrow.readiness()).code,'ESCROW_PROTOCOL_CHANGED');assert.equal(probes,4);
 e.net.now+=2;mode='ok';assert.equal((await e.escrow.readiness()).held,false);assert.equal(probes,5);
});
test('waitTimeTelemetry computes rolling average purchase and sale completion times without leaking addresses or txids',async()=>{
 const e=fixture();await e.escrow.pause(false);
 const empty=waitTimeTelemetry(e.escrow.state(),{treasury:policy.treasury,receipts:{}});
 assert.equal(empty.totalSamples,0);assert.equal(empty.averageMs,null);assert.equal(empty.averageMinutes,null);
 assert.equal(empty.purchaseSamples,0);assert.equal(empty.saleSamples,0);

 // Fund buyer who(3) at T0, mint first purchase at T0+6m, batch-mint second at T0+10m,
 // and spend leftover balance at T0+2h (ignored as stale >30m batch reuse).
 const t0=e.net.now;
 await fund(e,3,'50.000000','wt-fund-1');
 const receipts:Record<string,{signer:string;time:number;status:string;result:Record<string,unknown>}>={
  r1:{signer:who(3),time:Math.floor((t0+6*60_000)/1000),status:'succeeded',result:{deedId:'d1',owner:who(3)}},
  r2:{signer:who(3),time:Math.floor((t0+10*60_000)/1000),status:'succeeded',result:{deedId:'d2',owner:who(3)}},
  r3:{signer:who(3),time:Math.floor((t0+120*60_000)/1000),status:'succeeded',result:{deedId:'d3',owner:who(3)}},
  // Treasury seed and seller-signed transfer receipts must never count as buyer purchases.
  rT:{signer:policy.treasury,time:Math.floor((t0+2*60_000)/1000),status:'succeeded',result:{deedId:'dT',owner:policy.treasury}},
  rXfer:{signer:who(2),time:Math.floor((t0+4*60_000)/1000),status:'succeeded',result:{deedId:'dX',owner:who(3)}},
 };
 const t1=t0+30*60_000;
 e.net.now=t1;
 await fund(e,4,'20.000000','wt-fund-2');
 const s2=e.escrow.state();
 s2.subListings={
  sub1:{
   id:'sub1',parent:'root',parentDeedId:'dp',ownerVersion:1,seller:who(2),price:'1000000',status:'OPEN',createdAt:t0,
   sold:[{name:'a.root',buyer:who(4),at:t1+8*60_000,payments:['p1']}],
  },
 };
 s2.auctions={
  aFixed:{
   id:'aFixed',name:'pizza',seller:who(2),reserve:'1000000',kind:'fixed',closes:t0+1000,quiet:3600000,high:{payer:who(3),amount:'1000000'},status:'COMPLETE',
   history:[
    {event:'Listed for POA',at:t0},
    {event:'Purchase paid; automatic settlement queued',at:t0+1000},
    {event:'Payment and title complete',at:t0+1000+14*60_000},
   ],
  },
  aAuc:{
   id:'aAuc',name:'ai',seller:who(2),reserve:'1000000',kind:'auction',closes:t0+5000,quiet:3600000,high:{payer:who(4),amount:'1000000'},status:'COMPLETE',
   history:[
    {event:'Auction started (first bid)',at:t0},
    {event:'Payment and title complete',at:t0+5000+26*60_000},
   ],
  },
  aOpen:{
   id:'aOpen',name:'open',seller:who(2),reserve:'1000000',kind:'fixed',closes:0,quiet:3600000,high:null,status:'OPEN',
   history:[{event:'Listed for POA',at:t0}],
  },
 };
 const wt=waitTimeTelemetry(s2,{treasury:policy.treasury,receipts});
 // Purchases: 6m, 10m, 8m -> avg 8m, count 3. Sales: 14m, 26m -> avg 20m, count 2. Combined: (6+10+8+14+26)/5 = 12.8m.
 assert.equal(wt.purchaseSamples,3);
 assert.equal(wt.purchaseAverageMinutes,8);
 assert.equal(wt.saleSamples,2);
 assert.equal(wt.saleAverageMinutes,20);
 assert.equal(wt.totalSamples,5);
 assert.equal(wt.averageMinutes,12.8);
 assert.equal(wt.windowPerType,50);
 // Verify rolling window keeps only the 50 most recent sales (drops an old 500-min outlier).
 const sWindow=e.escrow.state();
 sWindow.auctions={
  oldSlow:{
   id:'oldSlow',name:'old',seller:who(2),reserve:'1000000',kind:'fixed',closes:t0,quiet:3600000,high:{payer:who(3),amount:'1000000'},status:'COMPLETE',
   history:[{event:'Purchase paid; automatic settlement queued',at:t0},{event:'Payment and title complete',at:t0+500*60_000}],
  },
 };
 for(let i=0;i<50;i++){
  const base=t0+1000*60_000+i*10_000;
  sWindow.auctions['fast-'+i]={
   id:'fast-'+i,name:'f'+i,seller:who(2),reserve:'1000000',kind:'fixed',closes:base,quiet:3600000,high:{payer:who(3),amount:'1000000'},status:'COMPLETE',
   history:[{event:'Purchase paid; automatic settlement queued',at:base},{event:'Payment and title complete',at:base+2*60_000}],
  };
 }
 const wtWin=waitTimeTelemetry(sWindow,{treasury:policy.treasury,receipts:{}});
 assert.equal(wtWin.saleSamples,50);
 assert.equal(wtWin.saleAverageMinutes,2);
 assert.equal(wtWin.averageMinutes,2);
 // Zero sensitive data leakage in serialized telemetry.
 const serialized=JSON.stringify(wt);
 assert.ok(!serialized.includes('poa1'));
 assert.ok(!serialized.includes(who(3)));
 assert.ok(!serialized.includes(who(4)));
});

test('queued legacy 1h standard auctions report 3h in marketView and start a 3h timer on first bid',async()=>{
 let curWindow=3600000;
 const net=new MockNetwork(),journal=new MemoryJournal(policy);
 const titles={terms:()=>({reserve:'1.000000',window:curWindow,quiet:curWindow}),validate:()=>{},commit:()=>{}};
 const e={net,journal,escrow:new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true)};
 await e.escrow.pause(false);
 await fund(e,3,'5.000000','fund-3h');
 const opened:any=await call(e,2,'open',{name:'queued3h',reserve:'2.000000'},'open-queued3h');
 const id=opened.result.auction;
 assert.equal(e.escrow.state().auctions[id]!.window,3600000);
 const before=marketView(e.escrow.state(),'queued3h',true,10800000)[0]!;
 assert.equal(before.awaitingFirstBid,true);
 assert.equal(before.window,10800000);
 assert.equal(before.quiet,10800000);
 curWindow=10800000;
 const bidStart=net.now;
 await call(e,3,'bid',{auction:id,amount:'2.000000'},'first-bid-3h');
 const live=marketView(e.escrow.state(),'queued3h',true,10800000)[0]!;
 assert.equal(live.awaitingFirstBid,false);
 assert.equal(live.window,10800000);
 assert.equal(live.quiet,10800000);
 assert.equal(live.closes,bidStart+10800000);
});

test('escrow capacity telemetry exposes sanitized aggregate counters without leaking addresses or txids',async()=>{
 const e=fixture();
 await e.escrow.pause(false);
 await fund(e,3,'5.000000','cap-fund');
 const cap=e.escrow.capacity();
 assert.equal(typeof cap.sequence,'number');
 assert.equal(cap.checkpointSequence,0);
 assert.equal(cap.retainedRows,cap.sequence);
 assert.equal(cap.admissionOpen,true);
 assert.equal(cap.compacting,false);
 assert.equal(cap.foldedTransactions,0);
 assert.ok(cap.remainingForAdmission>0&&cap.remainingForWork>0);
 const raw=JSON.stringify(cap);
 assert.ok(!raw.includes('poa1'));
 assert.ok(!raw.includes(who(3)));
});

test('subnameView marks stale OPEN listings as CANCELLED when root moved while preserving sold history, and isSubListingLive defaults true without subTerms',()=>{
 const e=fixture();
 const sample={id:'sub1',parent:'root',parentDeedId:'d1',ownerVersion:1,seller:who(2),price:'100000000',status:'OPEN' as const,createdAt:100,sold:[{name:'a.root',buyer:who(3),at:101,payments:['p1']}]};
 assert.equal(e.escrow.isSubListingLive(sample),true,'TitleStore without subTerms treats listing as live');
 const st={...e.escrow.state(),subListings:{sub1:sample,sub2:{...sample,id:'sub2',parent:'other',status:'CANCELLED' as const}}};
 const liveRow=subnameView(st,'root')[0]!;
 assert.equal(liveRow.status,'OPEN');
 assert.equal(liveRow.parentDeedId,'d1');
 assert.equal(liveRow.ownerVersion,1);
 assert.equal(subnameView(st,'root',()=>true)[0]!.status,'OPEN');
 const staleView=subnameView(st,'root',()=>false);
 assert.equal(staleView.length,1);
 assert.equal(staleView[0]!.status,'CANCELLED');
 assert.deepEqual(staleView[0]!.sold,[{name:'a.root',buyer:who(3),at:101}]);
 assert.equal(subnameView(st,undefined,()=>false).every(x=>x.status==='CANCELLED'),true);
});

test('escrowHttp preserves outer error code while surfacing inner registryCode and actionable preflight message across DO RPC',async()=>{
 const env={POA_ESCROW_ENABLED:'true',PUBLIC_EXPLORER_URL:'https://poadomains.link'};
 const req=()=>new Request('https://poadomains.link/v1/escrow/command',{
  method:'POST',
  headers:{'content-type':'application/json'},
  body:packet(3,'buy-sub',{listing:'a'.repeat(64),name:'sub.root',amount:'100.000000',registration:{}},'preflight-1'),
 });
 const r1=await escrowHttp(req(),env,()=>({
  escrowRead:async()=>{throw Error('unused');},
  escrowCommand:async()=>{throw new Error('ESCROW_SUB_NOT_READY:METADATA_BINDING');},
 }));
 assert.equal(r1.status,409);
 const b1=await r1.json() as any;
 assert.equal(b1.code,'ESCROW_SUB_NOT_READY');
 assert.equal(b1.registryCode,'METADATA_BINDING');
 assert.equal(b1.accepted,false);
 assert.match(b1.message,/parentId: parentDeedId/);

 const r2=await escrowHttp(req(),env,()=>({
  escrowRead:async()=>{throw Error('unused');},
  escrowCommand:async()=>{throw new Error('ESCROW_ISSUE_NOT_READY:NAME_TAKEN');},
 }));
 assert.equal(r2.status,409);
 const b2=await r2.json() as any;
 assert.equal(b2.code,'ESCROW_ISSUE_NOT_READY');
 assert.equal(b2.registryCode,'NAME_TAKEN');
 assert.match(b2.message,/NAME_TAKEN/);
});

test('marketView retains all OPEN/SETTLING listings and completed sales past 500 total items while capping old CANCELLED rows',()=>{
 const e=fixture();
 const auctions:Record<string,any>={};
 for(let i=0;i<5;i++) auctions['open'+i]={id:'open'+i,name:'open'+i,seller:who(2),kind:'fixed',reserve:'100000000',createdAt:100+i,closes:0,quiet:3600000,high:null,status:'OPEN',history:[]};
 for(let i=0;i<520;i++) auctions['done'+i]={id:'done'+i,name:'done'+i,seller:who(2),kind:'fixed',reserve:'100000000',createdAt:200+i,closes:300+i,quiet:3600000,high:{payer:who(3),amount:'100000000'},status:'COMPLETE',history:[]};
 for(let i=0;i<120;i++) auctions['canc'+i]={id:'canc'+i,name:'canc'+i,seller:who(2),kind:'fixed',reserve:'100000000',createdAt:800+i,closes:0,quiet:3600000,high:null,status:'CANCELLED',history:[]};
 const st={...e.escrow.state(),auctions};
 const view=marketView(st);
 assert.equal(view.filter(x=>x.status==='OPEN').length,5,'all early OPEN listings are preserved');
 assert.equal(view.filter(x=>x.status==='COMPLETE').length,520,'all completed sales up to 1500 are preserved');
 assert.equal(view.filter(x=>x.status==='CANCELLED').length,100,'old CANCELLED entries are bounded to 100');
});

test('subnameView retains all active OPEN offers and historical sold CANCELLED price tiers past 120 empty price changes',()=>{
 const e=fixture();
 const subListings:Record<string,any>={};
 for(let i=0;i<5;i++) subListings['open'+i]={id:'open'+i,parent:'root'+i,parentDeedId:'d'+i,ownerVersion:1,seller:who(2),price:'100000000',status:'OPEN',createdAt:100+i,sold:[]};
 for(let i=0;i<10;i++) subListings['hist'+i]={id:'hist'+i,parent:'hist'+i,parentDeedId:'dh'+i,ownerVersion:1,seller:who(2),price:'150000000',status:'CANCELLED',createdAt:200+i,sold:[{name:`a.hist${i}`,buyer:who(3),at:201+i,payments:['p'+i]}]};
 for(let i=0;i<130;i++) subListings['empty'+i]={id:'empty'+i,parent:'empty'+i,parentDeedId:'de'+i,ownerVersion:1,seller:who(2),price:'200000000',status:'CANCELLED',createdAt:500+i,sold:[]};
 const st={...e.escrow.state(),subListings};
 const view=subnameView(st);
 assert.equal(view.filter(x=>x.status==='OPEN').length,5,'all early OPEN subname offers are preserved');
 assert.equal(view.filter(x=>x.status==='CANCELLED'&&x.sold.length>0).length,10,'all historical sold price tiers are preserved');
 assert.equal(view.filter(x=>x.status==='CANCELLED'&&x.sold.length===0).length,100,'empty cancelled price tiers are bounded to 100');
});

test('financial fresh() failure immediately invalidates optimistic readiness cache and blocks late inflight overwrite',async()=>{
 const e=fixture();await e.escrow.pause(false);
 let probes=0;
 Object.assign(e.net,{displayStatus:async()=>{probes++;return await e.net.status();}});
 // Warm optimistic readiness cache (10s TTL).
 const first=await e.escrow.readiness();
 assert.equal(first.held,false);assert.equal(probes,1);
 // Upstream turns stale; uncached financial command fails AND invalidates publicFresh immediately.
 e.net.stale=true;
 await assert.rejects(()=>call(e,3,'intent',{amount:'1.000000'},'stale-invalidate','intent'),/ESCROW_STALE/);
 // Without advancing clock 10s, next readiness() immediately re-probes and reports held:true + safe detail.
 e.net.now+=1;
 const afterFail=await e.escrow.readiness();
 assert.equal(afterFail.held,true);
 assert.equal(afterFail.code,'ESCROW_STALE');
 assert.equal(afterFail.detail?.cause,'status_stale');
 assert.equal(probes,2,'readiness immediately re-probed after fresh() failure');

 // Late inflight optimistic display probe that started before fresh() failed cannot poison cache for subsequent callers.
 e.net.stale=false;e.net.now+=20000;
 let release!:(v:any)=>void;
 Object.assign(e.net,{displayStatus:()=>{probes++;return new Promise(r=>{release=r;});}});
 const inflight=e.escrow.readiness();
 e.net.stale=true;
 await assert.rejects(()=>call(e,3,'intent',{amount:'1.000000'},'race-invalidate','intent'),/ESCROW_STALE/);
 release({chain:e.net.chain,asOf:e.net.now,stale:false,height:10,root:'a'.repeat(64),fee:'0.000000'});
 assert.equal((await inflight).held,false);
 Object.assign(e.net,{displayStatus:async()=>{probes++;return await e.net.status();}});
 const next=await e.escrow.readiness();
 assert.equal(next.held,true,'late optimistic probe did not poison publicFresh after fresh() failed');
});

test('escrowHttp maps read-only GET RPC overload to ESCROW_UNAVAILABLE (503, accepted:false) while keeping POST as ESCROW_HELD (accepted:unknown)',async()=>{
 const env={POA_ESCROW_ENABLED:'true',PUBLIC_EXPLORER_URL:'https://poadomains.link'};
 for(const path of ['capabilities','market','subnames','domain?name=ai']){
  const r=await escrowHttp(new Request(`https://poadomains.link/v1/escrow/${path}`),env,()=>({
   escrowRead:async()=>{throw new Error('Durable Object is overloaded. Requests queued for too long.');},
   escrowCommand:async()=>{throw new Error('unused');},
  }));
  assert.equal(r.status,503,path);
  const b=await r.json() as any;
  assert.equal(b.code,'ESCROW_UNAVAILABLE',path);
  assert.equal(b.accepted,false,path);
  assert.match(b.message,/Escrow read is temporarily unavailable/);
 }
 const post=await escrowHttp(new Request('https://poadomains.link/v1/escrow/command',{
  method:'POST',
  headers:{'content-type':'application/json'},
  body:packet(3,'intent',{amount:'1.000000'},'overload-post-1'),
 }),env,()=>({
  escrowRead:async()=>{throw new Error('unused');},
  escrowCommand:async()=>{throw new Error('Durable Object is overloaded. Requests queued for too long.');},
 }));
 assert.equal(post.status,503);
 const pb=await post.json() as any;
 assert.equal(pb.code,'ESCROW_HELD');
 assert.equal(pb.accepted,'unknown');
});

test('parseEscrowFault preserves valid outer ESCROW_* code when inner code is an uncatalogued uppercase token, while rejecting arbitrary prose',()=>{
 assert.deepEqual(parseEscrowFault(new Error('ESCROW_SUB_NOT_READY:NAME_TAKEN')),{code:'ESCROW_SUB_NOT_READY',registryCode:'NAME_TAKEN'});
 assert.deepEqual(parseEscrowFault(new Error('ESCROW_SUB_NOT_READY:FUTURE_UNCATALOGUED_CODE')),{code:'ESCROW_SUB_NOT_READY',registryCode:null});
 assert.deepEqual(parseEscrowFault(new Fault('INVALID_INPUT')),{code:'INVALID_REQUEST',registryCode:null});
 assert.deepEqual(parseEscrowFault(new Error('INVALID_INPUT')),{code:'INVALID_REQUEST',registryCode:null});
 assert.equal(parseEscrowFault(new Error('ESCROW_SUB_NOT_READY: storage failure with spaces')),null);
 assert.equal(parseEscrowFault(new Error('UNKNOWN_OUTER:NAME_TAKEN')),null);
});

test('escrowHttp maps INVALID_INPUT to 400 INVALID_REQUEST and emits sanitized diagnostics via onError without leaking secrets or breaking envelopes',async()=>{
 const env={POA_ESCROW_ENABLED:'true',PUBLIC_EXPLORER_URL:'https://poadomains.link'};
 for(const err of [new Fault('INVALID_INPUT'),new Error('INVALID_INPUT')]){
  const r=await escrowHttp(new Request('https://poadomains.link/v1/escrow/command',{
   method:'POST',
   headers:{'content-type':'application/json'},
   body:packet(3,'intent',{amount:'1.000000'},'invalid-input-1'),
  }),env,()=>({
   escrowRead:async()=>{throw new Error('unused');},
   escrowCommand:async()=>{throw err;},
  }));
  assert.equal(r.status,400);
  const b=await r.json() as any;
  assert.equal(b.code,'INVALID_REQUEST');
  assert.equal(b.accepted,false);
 }

 const pemTag=['PRIVATE','KEY'].join(' ');
 const syntheticSecret='Bearer tok_synthetic_1234567890abcdef';
 const longHex='ab'.repeat(32);
 const sanitized=sanitizeErrorForLog(Object.assign(
  new TypeError(`Failed for ${who(3)} with ${syntheticSecret} tx=${longHex} -----BEGIN ${pemTag}-----`),
  {httpStatus:503},
 ));
 assert.equal(sanitized.errorName,'TypeError');
 assert.equal(sanitized.httpStatus,503);
 assert.ok(sanitized.errorMessage && sanitized.errorMessage.length<=120);
 assert.ok(!sanitized.errorMessage.includes(who(3)));
 assert.ok(!sanitized.errorMessage.includes('tok_synthetic'));
 assert.ok(!sanitized.errorMessage.includes(longHex));
 assert.ok(!sanitized.errorMessage.includes(pemTag));

 const seen:EscrowHttpErrorInfo[]=[];
 const held=await escrowHttp(new Request('https://poadomains.link/v1/escrow/command',{
  method:'POST',
  headers:{'content-type':'application/json'},
  body:packet(3,'intent',{amount:'1.000000'},'diag-post-1'),
 }),env,()=>({
  escrowRead:async()=>{throw new Error('unused');},
  escrowCommand:async()=>{throw new DOMException(`DataCloneError for ${who(3)}`,'DataCloneError');},
 }),info=>{
  seen.push(info);
  throw new Error('logger failure must never break response');
 });
 assert.equal(held.status,503);
 const hb=await held.json() as any;
 assert.equal(hb.code,'ESCROW_HELD');
 assert.equal(hb.accepted,'unknown');
 assert.equal(seen.length,1);
 assert.equal(seen[0]!.part,'command');
 assert.equal(seen[0]!.dispatched,true);
 assert.equal(seen[0]!.readingRpc,false);
 assert.equal(seen[0]!.parsed,false);
 assert.equal(seen[0]!.errorName,'DataCloneError');
 assert.ok(seen[0]!.errorMessage?.includes('[ADDR]') && !seen[0]!.errorMessage.includes(who(3)));
});

test('parseRestoreInput accepts optional checkpoint and archived on escrow while rejecting unknown keys',()=>{
 const pemTag=['PRIVATE','KEY'].join(' ');
 const fakePem=`-----BEGIN ${pemTag}-----\nQUJDREVGRw==\n-----END ${pemTag}-----\n`;
 const keys={issuer:fakePem,treasury:fakePem,alice:fakePem,bob:fakePem,carol:fakePem};
 const base={backup:'{"format":"poadomains-registry-backup/v1"}',keys,escrow:{policy:{feeBps:250},rows:[],checkpoint:{sequence:3},archived:{requests:[],txs:[],deposits:[],refunds:[]}}};
 const parsed=parseRestoreInput(JSON.stringify(base));
 assert.equal((parsed.escrow as any).checkpoint.sequence,3);
 assert.throws(()=>parseRestoreInput(JSON.stringify({...base,escrow:{...base.escrow,extra:1}})),/SCHEMA/);
});
