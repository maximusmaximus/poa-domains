import test from "node:test";
import assert from "node:assert/strict";
import { sign, verify, createPublicKey, createPrivateKey } from "node:crypto";
import { base58 } from "../../src/native-crypto.js";
import { canonical } from "../../src/core.js";
import { DOMAIN } from "../../src/auth.js";
import { clearSQLiteSnapshot, parseSnapshotChunks, SNAPSHOT_INTERVAL, SQLiteJournal } from "../sqlite-journal.js";
import { COMPACTED_ADMISSION_LIMIT, COMPACTED_JOURNAL_LIMIT, COMPACT_KEEP_TAIL, COMPACT_TRIGGER_ROWS, Escrow, PILOT_ADMISSION_LIMIT, PILOT_JOURNAL_LIMIT, REVIEWED_CREDITS, SQLiteEscrowJournal, exportEscrow, invariant, nextEntry, nextEscrowAlarmDelayMs, recoveryReserve, replay, restoreEscrow, reviewedCredit, streamEscrowArchiveJson } from "../escrow.js";
import { accountView, subnameView } from "../escrow-public.js";
import { CHAIN, WorkerSecretSigner, digest, micros, decimal, txid, verifyCommand, verifyTransfer } from "../escrow-codec.js";
import { PoaHttpNetwork, MAINNET_ENGINE_SHA256, MAINNET_PARAMS_SHA256, PILOT_PER_TX, PILOT_DAILY, type CoveredTxCache } from "../escrow-network.js";
import { MockNetwork, MemoryJournal, policy, who, key, seed, signer, command, depositBody, root, parents } from "./escrow-fixture.js";
import type { Status } from "../escrow.js";
function fixture(crash=(point:string)=>{}, p=policy){
  const journal=new MemoryJournal(p),net=new MockNetwork();let enabled=true;
  let owner=who(2),transferCount=0;
  const titles={terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),
    validate:(_p:any,_n:string,s:string,_b:string)=>assert.equal(owner,s),commit:(p:any)=>{owner=p.body.params.recipient;transferCount++;}};
  const make=()=>new Escrow(journal,net,signer(),titles,p,()=>net.now,()=>enabled,crash);
  const e=make();e.pause(false);
  return {e,journal,net,make,owner:()=>owner,count:()=>transferCount,disable:()=>{enabled=false;}};
}
async function fund(f:ReturnType<typeof fixture>,n=3,amount="10.000000",tag="a",nonce=1){
  const r=await f.e.command(command(who(n),`intent-${tag}`,"intent",{amount})) as any;
  const id=f.net.add(depositBody(n,policy.wallet,amount,r.intent,nonce));
  await f.e.command(command(who(n),`detect-${tag}`,"detect",{intent:r.intent,txid:id}));return{id,intent:r.intent};
}
async function auction(f:ReturnType<typeof fixture>,amount="2.000000"){
  await fund(f);
  const r=await f.e.command(command(who(2),"open","open",{name:"test",reserve:"1.000000"})) as any;
  await f.e.command(command(who(3),"bid","bid",{auction:r.auction,amount}));return r.auction as string;
}
// Capacity tests pad thousands of checksum-valid rows. Avoid O(n^2) fixture
// replay while padding; each test independently replays the full history at end.
function capacityJournal(j:MemoryJournal){
 j.load=()=>structuredClone(j.rows.at(-1)!.state);
}
// Packet validation is exercised against the real engine in the runtime suite.
// Use a real authenticated reference packet shape for the service boundary (mock title store only).
import { Engine } from "../../src/engine.js";
import { mainnetConfig } from "../../src/config.js";
import { signBody } from "../../src/auth.js";
import { buildMetadataWitness } from "../../src/interface.js";
import { poaNewNamePriceMicros } from "../../src/new-name-prices.js";
function consent(f:ReturnType<typeof fixture>):any{
 const e=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>Math.floor(f.net.now/1000)});
 const b={domain:"poa-domains.local.intent.v1",revision:e.config.revision,chainId:CHAIN,genesisHash:e.config.genesisHash,registryId:e.registryId,policyHash:e.policyHash,normalizationHash:e.config.normalizationHash,
 signer:who(2),coSigners:[],requestId:"consent",nonce:0,notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"transfer",params:{name:"test",expectedDeedId:"0".repeat(64),expectedVersion:1,recipient:who(3)}};
 return signBody(b,[key(2)]);
}
async function settle(f:ReturnType<typeof fixture>,a:string){f.net.now+=1001;await f.e.command(command(who(2),"settle","settle",{auction:a,transfer:consent(f)}));}

test("six-decimal amounts are exact integer micros and reject coercion",()=>{
 for(const v of ["0.000001","9007199254740.000001","1.123456","0.000000"])assert.equal(decimal(micros(v)),v);
 for(const v of ["1","01.000000","-1.000000","1.0000001",1,NaN])assert.throws(()=>micros(v));
});
test("Ed25519 canonical signing matches independent primitive and RFC8032 vector",()=>{
 const body=depositBody(3,policy.wallet,"1.000000","test");verifyTransfer(body);
 const {sig,...raw}=body;const independent=base58(sign(null,Buffer.from(canonical(raw)),key(3)));assert.equal(sig,independent);
 assert.equal(txid(body),txid({...raw,sig:"irrelevant"}));
 // Independently computed with Python sorted JSON + cryptography Ed25519, not this codec.
 assert.equal(txid(body),"c1921c67550f0089f0d9a2ae06bf60ce9d9af76a9cfc7c9eb9be5224f35bc413");
 assert.equal(sig,"3xWCjASS52n4hJyJLYmPSLAcWro8eNsq9XXHViWoWgWtQDRew9jvFNDH3taKt4HeerqfRukn23To3UeZ7ufG6omW");
 assert.throws(()=>verifyTransfer({...body,amount:"2.000000"}));
 const rfc=Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60","hex");
 const k=createPrivateKey({format:"der",type:"pkcs8",key:Buffer.concat([Buffer.from("302e020100300506032b657004220420","hex"),rfc])});
 assert.equal(sign(null,Buffer.alloc(0),k).toString("hex"),"e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");
});
test("signer gates precede secret access; wrong/missing key fails safely",()=>{
 let reads=0;const s=new WorkerSecretSigner(who(1),()=>{reads++;return base58(seed(1));},()=>false);
 const b=depositBody(3,policy.wallet,"1.000000","test");const{sig,...raw}=b;
 assert.throws(()=>s.transfer({...raw,from:who(1)}),/DISABLED/);assert.equal(reads,0);
 assert.throws(()=>new WorkerSecretSigner(who(1),()=>base58(seed(2)),()=>true).transfer({...raw,from:who(1)}),/INVALID/);
});
test("signed commands bind actor, registry, chain, deadline and exact body",()=>{
 const c=command(who(3),"a","intent",{amount:"1.000000"});const v={command:c,signature:base58(sign(null,Buffer.from(canonical(c)),key(3)))};
 assert.deepEqual(verifyCommand(v,"test-registry",100),c);
 for(const changed of [{...c,registryId:"other"},{...c,actor:who(4)},{...c,expires:0},{...c,chainId:"other"}])assert.throws(()=>verifyCommand({...v,command:changed},"test-registry",100));
});
test("deposit exact binding, duplicate tx/intent and malicious claimant cannot credit",async()=>{
 const f=fixture(),d=await fund(f);assert.equal(f.e.state().available[who(3)],"10000000");
 await assert.rejects(f.e.command(command(who(4),"steal","detect",{intent:d.intent,txid:d.id})),/INTENT/);
 await assert.rejects(f.e.command(command(who(3),"double","detect",{intent:d.intent,txid:d.id})),/DUPLICATE/);
 invariant(f.e.state());
});
test("forged self-reported final, wrong recipient/memo/amount/sender, non-final/reorg denied",async()=>{
 for(const variant of ["recipient","memo","amount","sender","pending","invalid","chain","sig"]){
 const f=fixture();const r=await f.e.command(command(who(3),"i","intent",{amount:"1.000000"})) as any;
 let b=depositBody(variant==="sender"?4:3,variant==="recipient"?who(4):policy.wallet,variant==="amount"?"2.000000":"1.000000",variant==="memo"?"wrong":r.intent);
 const id=f.net.add(b,variant==="pending"?4:5,variant!=="pending");
 if(variant==="invalid")f.net.txs[id]!.valid=false;if(variant==="chain")f.net.txs[id]!.chain="wrong";if(variant==="sig")f.net.txs[id]!.body.sig="1";
 await assert.rejects(f.e.command(command(who(3),"d","detect",{intent:r.intent,txid:id,final:true})),/SCHEMA/);
 await assert.rejects(f.e.command(command(who(3),"d2","detect",{intent:r.intent,txid:id})));
 assert.equal(f.e.state().assets,"0");}
});
test("five attestations OR anchored 5/5 checkpoint; neither alone is insufficient",async()=>{
 for(const [atts,covered] of [[5,false],[0,true]] as const){const f=fixture();const r=await f.e.command(command(who(3),"i","intent",{amount:"1.000000"}))as any;
 const id=f.net.add(depositBody(3,policy.wallet,"1.000000",r.intent),atts,covered);
 await f.e.command(command(who(3),"d","detect",{intent:r.intent,txid:id}));assert.equal(f.e.state().assets,"1000000");}
});
test("idempotency binds complete payload and survives replay",async()=>{
 const f=fixture(),c=command(who(3),"same","intent",{amount:"1.000000"});const a=await f.e.command(c);
 assert.deepEqual(await f.make().command(c),a);await assert.rejects(f.e.command({...c,params:{amount:"2.000000"}}),/CONFLICT/);
 const rows=structuredClone(f.journal.rows);rows[0]!.state.assets="1";assert.throws(()=>replay(rows,policy),/CORRUPT/);
});
test("bid holds, strict increment, outbid credits available balance for instant re-bid/withdraw, cancel and double refund",async()=>{
 const f=fixture(),a=await auction(f);await fund(f,4,"10.000000","b");
 assert.equal(f.e.state().available[who(3)],"8000000");
 await assert.rejects(f.e.command(command(who(3),"raise","bid",{auction:a,amount:"3.000000"})),/SELF_RAISE/);
 await assert.rejects(f.e.command(command(who(4),"low","bid",{auction:a,amount:"2.200000"})),/INCREMENT/);
 await f.e.command(command(who(4),"high","bid",{auction:a,amount:"2.200001"}));
 // Outbid funds credit back to original bidder's available balance immediately (no on-chain refund wait).
 assert.equal(f.e.state().available[who(3)],"10000000");
 assert.equal(f.e.state().available[who(4)],"7799999");
 assert.equal(Object.keys(f.e.state().payments).length,0);
 await f.e.command(command(who(2),"cancel","cancel",{auction:a}));
 await assert.rejects(f.e.command(command(who(2),"again","cancel",{auction:a})),/CLOSED/);
 assert.equal(Object.keys(f.e.state().payments).length,1);
 assert.equal(Object.values(f.e.state().payments)[0]!.to,who(4));
 // Displaced bidder can withdraw their full returned balance cleanly to their own address.
 await f.e.command(command(who(3),"w-back","withdraw",{amount:"10.000000"}));
 assert.equal(f.e.state().available[who(3)],"0");
 assert.equal(Object.keys(f.e.state().payments).length,2);
 invariant(f.e.state());
});
test("expiry/failure reclassifies refund liability even while admin paused",async()=>{
 const f=fixture(),a=await auction(f);f.e.pause(true);
 // Must not expire before closes + quiet handover grace window passes, even while paused.
 f.net.now+=1001;
 await assert.rejects(f.e.command(command(who(4),"expire-early","expire",{auction:a})),/ESCROW_CANCEL_NOT_ALLOWED/);
 f.net.now+=1000;
 await f.e.command(command(who(4),"expire","expire",{auction:a}));assert.equal(Object.values(f.e.state().payments)[0]!.to,who(3));invariant(f.e.state());
});
test("stale/down/wrong chain/fee change, paused/off flags hold without losing liabilities",async()=>{
 for(const mode of ["stale","down","chain","fee","paused","off"]){const f=fixture();await fund(f);
 if(mode==="stale")f.net.stale=true;if(mode==="down")f.net.down=true;if(mode==="chain")f.net.chain="wrong";if(mode==="fee")f.net.fee="0.010000";if(mode==="paused")f.e.pause(true);if(mode==="off")f.disable();
 await assert.rejects(f.e.tick());assert.equal(f.e.state().assets,"10000000");assert.equal(f.net.calls,0);}
});
test("reconciliation mismatch persists halt on deficit or surplus drop, dust surplus does not DoS, unaligned cut holds",async()=>{
 const f=fixture();await fund(f);
 // Unexplained surplus (e.g. unsolicited dust) logs/watermarks without halting or writing to the journal.
 const rowsBefore=f.journal.rows.length;
 f.net.mismatch=10n;await f.e.reconcile();
 assert.equal(f.e.state().halt,null);assert.equal(f.journal.rows.length,rowsBefore,"surplus consumes 0 journal entries");
 // Any unexplained drop in previously observed surplus halts immediately so surplus can never mask outflow.
 f.net.mismatch=5n;await assert.rejects(f.e.reconcile(),/MISMATCH/);
 assert.equal(f.make().state().halt,"ASSET_LIABILITY_MISMATCH");f.e.pause(false);await assert.rejects(f.e.tick(),/HALTED/);
 // Any direct deficit (observed < expected) halts immediately.
 const d=fixture();await fund(d);d.net.mismatch=-1n;await assert.rejects(d.e.reconcile(),/MISMATCH/);
 assert.equal(d.make().state().halt,"ASSET_LIABILITY_MISMATCH");d.e.pause(false);await assert.rejects(d.e.tick(),/HALTED/);
 const g=fixture();await fund(g);g.net.badCut=true;await assert.rejects(g.e.reconcile(),/UNALIGNED/);
 const h=fixture();h.net.covered=false;await fund(h);await h.e.reconcile();assert.equal(h.e.state().assets,"10000000");
});
test("uncertain submit after accepted resolves by lookup with exactly one payment",async()=>{
 const f=fixture(),a=await auction(f);await settle(f,a);f.net.mode="after-timeout";
 for(let i=0;i<5;i++)await f.e.tick();assert.equal(f.owner(),who(3));assert.equal(f.count(),1);assert.equal(f.net.calls,2);assert.equal(new Set(f.net.submitted.map(txid)).size,2);invariant(f.e.state());
});
test("timeout before accepted, rejected and delayed txs remain reserved; never blind retry",async()=>{
 for(const mode of ["before-timeout","reject","delay"] as const){const f=fixture(),a=await auction(f);await settle(f,a);f.net.mode=mode;
 for(let i=0;i<5;i++)await f.e.tick();assert.equal(f.net.calls,1);assert.equal(f.count(),0);assert.equal(f.e.state().assets,"10000000");assert.equal(Object.values(f.e.state().payments)[0]!.status,"UNKNOWN");}
});
test("crash before submit reuses retained signed bytes once; crash after submit resolves by lookup",async()=>{
 for(const point of ["before-submit","after-submit","after-payout","before-title"]){let armed=true;const f=fixture(p=>{if(armed&&p===point){armed=false;throw Error("TEST_CRASH");}}),a=await auction(f);await settle(f,a);
 let crashed=false;for(let i=0;i<8;i++){try{await f.e.tick();}catch(e){assert.match(String(e),/TEST_CRASH/);crashed=true;break;}}
 assert.equal(crashed,true,point);const resumed=f.make();for(let i=0;i<8;i++)await resumed.tick();
 assert.equal(f.owner(),who(3),point);assert.equal(f.count(),1);assert.equal(f.net.calls,2);invariant(resumed.state());}
});
test("nonce gap and per-transaction limits hold before signing/submitting",async()=>{
 const f=fixture(),a=await auction(f);await settle(f,a);f.journal.append("test-nonce",{},s=>{s.nonce=4;});await assert.rejects(f.e.tick(),/NONCE_GAP/);assert.equal(f.net.calls,0);
 const g=fixture(()=>{},{...policy,perTx:"1.000000"});
 await assert.rejects(auction(g),/LIMIT/);assert.equal(g.net.calls,0);
 await assert.rejects(g.e.command(command(who(3),"oversize-withdraw","withdraw",{amount:"2.000000"})),/LIMIT/);
});
test("simultaneous bid/cancel/ticks cannot overdraw or double refund/payout",async()=>{
 const f=fixture(),a=await auction(f);await fund(f,4,"10.000000","b");
 await Promise.allSettled(Array.from({length:20},(_,i)=>f.e.command(command(who(4),`race-${i}`,"bid",{auction:a,amount:"3.000000"}))));
 // Exactly one outbid succeeded: who(3) credited ONCE (10 POA), who(4) debited ONCE (7 POA), 0 payments yet.
 assert.equal(f.e.state().available[who(3)],"10000000");
 assert.equal(f.e.state().available[who(4)],"7000000");
 assert.equal(Object.keys(f.e.state().payments).length,0);
 await f.e.command(command(who(2),"cancel","cancel",{auction:a}));
 await f.e.command(command(who(3),"withdraw-all","withdraw",{amount:"10.000000"}));
 await Promise.all(Array.from({length:20},()=>f.e.tick()));assert.equal(f.net.calls,2);invariant(f.e.state());
});
test("deterministic model/property sequences preserve assets = liabilities across replay",async()=>{
 let assertions=0;
 for(let run=0;run<40;run++){const f=fixture();await fund(f,3,"10.000000");let free=10000000n;let rng=run+1;
 for(let i=0;i<30;i++){rng=(rng*1664525+1013904223)>>>0;const n=BigInt(rng%500000+1);
 const c=command(who(3),`w-${i}`,"withdraw",{amount:decimal(n)});if(free>=n){await f.e.command(c);free-=n;await f.e.command(c);}else await assert.rejects(f.e.command(c));
 invariant(f.make().state());assert.equal(f.e.state().available[who(3)],String(free));assertions++;}
 }assert.equal(assertions,1200);
});
test("native transport write gate forbids even constructing a fetch submission by default",async()=>{
 let calls=0;const n=new PoaHttpNetwork(()=>false,(async()=>{calls++;throw Error("unexpected");}) as typeof fetch);
 await assert.rejects(n.submit(depositBody(3,policy.wallet,"1.000000","test")),/DISABLED/);assert.equal(calls,0);
});

test("daily cap includes completed and outstanding reservations across UTC date boundary",async()=>{
 const f=fixture(()=>{},{...policy,perTx:"3.000000",daily:"3.000000"}),a=await auction(f);await settle(f,a);
 await f.e.command(command(who(3),"refund-more","withdraw",{amount:"2.000000"}));
 await f.e.tick();await f.e.tick();await assert.rejects(f.e.tick(),/LIMIT/); // seller and fee finalized, 2 POA spent today
 await assert.rejects(f.e.tick(),/LIMIT/);assert.equal(f.net.calls,2);
 f.net.now+=86400000;await f.e.tick();await f.e.tick();assert.equal(f.net.calls,3);invariant(f.e.state());
});

test("admin pause during awaited nonce/context read prevents signing and submission",async()=>{
 const f=fixture(),a=await auction(f);await settle(f,a);let release:(x:any)=>void=()=>{};let entered:()=>void=()=>{};
 const waiting=new Promise<void>(r=>{entered=r;});f.net.context=async()=>{entered();return await new Promise(r=>{release=r;});};
 const tick=f.e.tick();await waiting;f.e.pause(true);release({nextNonce:1,parents,cutoff:Math.floor(f.net.now/1000)-1});
 await assert.rejects(tick,/PAUSED/);assert.equal(f.net.calls,0);assert.equal(Object.values(f.e.state().payments)[0]!.body,null);
});
test("UNKNOWN submission reservations survive date changes and restart without another submit",async()=>{
 const f=fixture(),a=await auction(f);await settle(f,a);f.net.mode="before-timeout";await f.e.tick();const before=f.e.state();
 f.net.now+=86400000;for(let i=0;i<5;i++)await f.make().tick();
 assert.equal(f.net.calls,1);assert.deepEqual(f.e.state().payments,before.payments);invariant(f.e.state());
});
test("missing Worker key is not read or persisted anywhere except ephemeral signer input",()=>{
 const b=depositBody(3,policy.wallet,"1.000000","test"),{sig,...raw}=b;
 assert.throws(()=>new WorkerSecretSigner(who(1),()=>undefined,()=>true).transfer({...raw,from:who(1)}));
});
test("fixed-origin native adapter validates receipt/body bindings and checkpoint cuts",async()=>{
 const body=depositBody(3,policy.wallet,"1.000000","native-fixture"),id=txid(body),paths:string[]=[];
 const request=(async(input:any,init:any)=>{const u=new URL(input);assert.equal(u.origin,"https://minepoa.com");assert.ok(!init?.method||init.method==="GET");paths.push(u.pathname);
 let b:any=null;
 if(u.pathname==="/api/status")b={K:5,as_of:new Date(1800000000000).toISOString(),stale:false,checkpoint_height:10,state_root:root};
 if(u.pathname==="/api/network/facts")b={chain_id:CHAIN,engine_sha256:root,params_sha256:root};
 if(u.pathname===`/api/explorer/tx/${id}`)b={id,body,atts:0,checkpoint_height:10};
 if(u.pathname===`/api/receipt/${id}`)b={txid:id,status:"included",from:body.from,type:"transfer",valid_in_open_window:false,checkpoint_covered:true};
 if(u.pathname===`/api/explorer/address/${policy.wallet}`)b={address:policy.wallet,balance:"1.000000",balance_as_of:{checkpoint_height:10}};
 return Response.json(b,{status:b?200:404});})as typeof fetch;
 const n=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>1800000000000),s=await n.status(),o=await n.lookup(id);assert.equal(o?.checkpoint?.height,10);
 const cut=await n.cut(policy.wallet,[id],s);assert.deepEqual(cut.covered,[id]);assert.equal(cut.balance,"1.000000");assert.ok(paths.length>=8);
});

test("native adapter binds sender/type/finality from the explorer when PoA's receipt is {txid,ts,status,height}",async()=>{
 const body=depositBody(3,policy.wallet,"1.000000","receipt-v2"),id=txid(body);
 const explorer=(o:any={})=>({id,type:"transfer",from_addr:body.from,to_addr:body.to,amount:body.amount,ts:body.ts,memo:body.memo,atts:5,final:1,
  body,as_of:new Date(1800000000000).toISOString(),checkpoint_height:10,source:"index",...o});
 const receiptV2=(o:any={})=>({txid:id,ts:body.ts,status:"included",height:806,...o});
 const net=(t:any,r:any,extra:(p:string)=>any=()=>undefined)=>{
  const request=(async(input:any,init:any)=>{const u=new URL(input);assert.equal(u.origin,"https://minepoa.com");assert.ok(!init?.method||init.method==="GET");
   let b:any=extra(u.pathname)??null;
   if(u.pathname===`/api/explorer/tx/${id}`)b=t;
   if(u.pathname===`/api/receipt/${id}`)b=r;
   if(u.pathname===`/chain/poa-mainnet-1/api/explorer/tx/${id}`||u.pathname===`/chain/poa-mainnet-1/api/receipt/${id}`)return Response.json({error:"paused"},{status:503});
   return Response.json(b,{status:b?200:404});}) as typeof fetch;
  return new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>1800000000000);
 };
 // New receipt shape + final explorer record => valid, peer-final (no invented checkpoint).
 const ok=await net(explorer(),receiptV2()).lookup(id);
 assert.equal(ok?.valid,true);assert.equal(ok?.attestations,5);assert.equal(ok?.checkpoint,null);assert.deepEqual(ok?.body,body);
 // Explorer final as boolean is accepted too.
 assert.equal((await net(explorer({final:true}),receiptV2()).lookup(id))?.valid,true);
 // Mismatched or missing sender/type/to/amount/memo/id are rejected outright.
 for(const bad of [{from_addr:who(4)},{from_addr:undefined},{type:"stake"},{type:undefined},{to_addr:who(4)},{amount:"2.000000"},{amount:"bogus"},{memo:"poadomains:other"},{id:"f".repeat(64)}])
  await assert.rejects(net(explorer(bad),receiptV2()).lookup(id),/ESCROW_(RECEIPT|TX)_BINDING|ESCROW_AMOUNT/,JSON.stringify(bad));
 // Tampered signed body (to/amount/memo) fails signature verification.
 for(const field of ["to","amount","memo"] as const){
  const tampered={...body,[field]:field==="to"?who(4):field==="amount"?"2.000000":"poadomains:other"};
  await assert.rejects(net(explorer({body:tampered,to_addr:tampered.to,amount:tampered.amount,memo:tampered.memo}),receiptV2()).lookup(id),/ESCROW_SIGNATURE/);
 }
 // Receipt bound to another txid, or not included, never counts.
 await assert.rejects(net(explorer(),receiptV2({txid:"f".repeat(64)})).lookup(id),/ESCROW_TX_BINDING/);
 assert.equal((await net(explorer(),receiptV2({status:"pending"})).lookup(id))?.valid,false);
 await assert.rejects(net(explorer(),receiptV2({height:-1})).lookup(id));
 // Non-final or low-attestation explorer records are not valid.
 assert.equal((await net(explorer({final:0}),receiptV2()).lookup(id))?.valid,false);
 assert.equal((await net(explorer({final:undefined}),receiptV2()).lookup(id))?.valid,false);
 assert.equal((await net(explorer({atts:4}),receiptV2()).lookup(id))?.valid,false);
 assert.equal((await net(explorer({final:"1"}),receiptV2()).lookup(id))?.valid,false);
 await assert.rejects(net(explorer({atts:undefined}),receiptV2()).lookup(id));
 // Missing explorer record or receipt (404 + paused chain mirror) => held, never an observation.
 await assert.rejects(net(null,receiptV2()).lookup(id),/ESCROW_NODE_HTTP/);
 await assert.rejects(net(explorer(),null).lookup(id),/ESCROW_NODE_HTTP/);
 // Old receipt shape still works, and its sender/type must still match.
 const legacy={txid:id,status:"included",from:body.from,type:"transfer",valid_in_open_window:true,checkpoint_covered:false};
 const old=await net({id,body,atts:2},legacy).lookup(id);assert.equal(old?.valid,true);assert.equal(old?.attestations,2);
 await assert.rejects(net({id,body,atts:5},{...legacy,from:who(4)}).lookup(id),/ESCROW_RECEIPT_BINDING/);
 await assert.rejects(net({id,body,atts:5},{...legacy,type:"stake"}).lookup(id),/ESCROW_RECEIPT_BINDING/);
 await assert.rejects(net({id,body,atts:5},{txid:id,status:"included",from:body.from}).lookup(id),/ESCROW_RECEIPT_BINDING/);
 // Legacy receipt + explorer fields that disagree with the body is still rejected.
 await assert.rejects(net(explorer({from_addr:who(4)}),legacy).lookup(id),/ESCROW_RECEIPT_BINDING/);
 // Reconciliation cut: new shape omits checkpoint_covered, so peer-final money holds instead of being guessed.
 const cutNet=net(explorer(),receiptV2(),p=>p==="/api/status"?{K:5,as_of:new Date(1800000000000).toISOString(),stale:false,checkpoint_height:10,state_root:root}:
  p==="/api/network/facts"?{chain_id:CHAIN,engine_sha256:root,params_sha256:root}:
  p===`/api/explorer/address/${policy.wallet}`?{address:policy.wallet,balance:"1.000000",balance_as_of:{checkpoint_height:10}}:undefined);
 const s=await cutNet.status();await assert.rejects(cutNet.cut(policy.wallet,[id],s),/ESCROW_CHECKPOINT_DETAILS_REQUIRED/);
 // Legacy explicit checkpoint_covered:false still reconciles with the peer-final transfer excluded.
 const cutOld=net(explorer(),legacy,p=>p==="/api/status"?{K:5,as_of:new Date(1800000000000).toISOString(),stale:false,checkpoint_height:10,state_root:root}:
  p==="/api/network/facts"?{chain_id:CHAIN,engine_sha256:root,params_sha256:root}:
  p===`/api/explorer/address/${policy.wallet}`?{address:policy.wallet,balance:"0.000000",balance_as_of:{checkpoint_height:10}}:undefined);
 assert.deepEqual((await cutOld.cut(policy.wallet,[id],await cutOld.status())).covered,[]);
});

// ---- PoA's current receipt shape {txid,ts,status,height}: payouts (nonce/parents) and reconciliation cuts ----
const NOW_V2=1800000000000,CUTOFF_V2=1799999000;
function signedV2(n:number,to:string,amount:string,memo:string,nonce:number,ts:number){
 return signer(n).transfer({type:"transfer",cid:CHAIN,from:who(n),to,amount,memo,nonce,parents,ts});
}
function explorerV2(body:any,o:any={}){return {id:txid(body),type:body.type,from_addr:body.from,to_addr:body.to,amount:body.amount,ts:body.ts,memo:body.memo,
 atts:5,final:1,body,as_of:new Date(NOW_V2).toISOString(),checkpoint_height:10,source:"index",...o};}
const receiptV2=(id:string,o:any={})=>({txid:id,ts:1,status:"included",height:806,...o});
function v2Net(routes:Record<string,any>){
 const request=(async(input:any,init:any)=>{const u=new URL(input);assert.equal(u.origin,"https://minepoa.com");assert.ok(!init?.method||init.method==="GET");
  if(u.pathname.startsWith("/chain/poa-mainnet-1/api/")&&!u.pathname.endsWith("/status")&&!u.pathname.endsWith("/network-facts"))return Response.json({error:"paused"},{status:503});
  const b=routes[u.pathname];return Response.json(b??null,{status:b?200:404});}) as typeof fetch;
 return new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>NOW_V2);
}
const statusV2=(cutoff:number|null=CUTOFF_V2)=>({K:5,as_of:new Date(NOW_V2).toISOString(),stale:false,checkpoint_height:10,state_root:root,...(cutoff!==null?{checkpoint:{height:10,cutoff_ts:cutoff}}:{})});
const factsV2={chain_id:CHAIN,engine_sha256:root,params_sha256:root};

test("payout context on the current receipt shape: nonce from the journal-bound explorer view, parents from final listing",async()=>{
 const W=policy.wallet;
 const out=signedV2(1,who(3),"2.000000","poadomains:refund-a",6,CUTOFF_V2+50),outId=txid(out);
 const older=signedV2(1,who(4),"1.000000","poadomains:refund-0",5,CUTOFF_V2+10),olderId=txid(older);
 const incoming=signedV2(3,W,"3.000000","poadomains:dep",2,CUTOFF_V2+80);
 const p1="b".repeat(64),p0="d".repeat(64),p2="c".repeat(64);
 const row=(b:any,o:any={})=>({id:txid(b),type:b.type,from_addr:b.from,to_addr:b.to,amount:b.amount,epoch:null,ts:b.ts,atts:5,final:1,...o});
 const build=(o:{addr?:any,tx?:any,receipt?:any,list?:any,extra?:Record<string,any>}={})=>v2Net({
  "/api/status":statusV2(),"/api/network/facts":factsV2,
  [`/api/explorer/address/${W}`]:o.addr??{address:W,balance:"9.000000",balance_as_of:{checkpoint_height:10},txs:[row(incoming),row(out),row(older)]},
  [`/api/explorer/tx/${outId}`]:o.tx??explorerV2(out),
  [`/api/receipt/${outId}`]:o.receipt??receiptV2(outId),
  "/api/explorer/txs":o.list??[{id:p1,final:1,atts:5},{id:p0,final:0,atts:1},{id:p2,final:1,atts:6}],
  [`/api/receipt/${p1}`]:receiptV2(p1),[`/api/receipt/${p0}`]:receiptV2(p0),[`/api/receipt/${p2}`]:receiptV2(p2),
  ...(o.extra??{})});
 // Happy path: first payout (no journal tx yet) and journal-bound payout agree on nonce 7.
 const ctx=await build().context(W);assert.equal(ctx.nextNonce,7);assert.deepEqual(ctx.parents,[p1,p2]);assert.equal(ctx.cutoff,CUTOFF_V2);
 assert.equal((await build().context(W,outId)).nextNonce,7);
 // Journal and explorer disagree on the latest outgoing tx (stale journal or a foreign spend) => hold.
 await assert.rejects(build().context(W,olderId),/ESCROW_NONCE_CONTEXT/);
 await assert.rejects(build().context(W,"e".repeat(64)),/ESCROW_NONCE_CONTEXT/);
 // Latest outgoing must be included, peer-final, and bound to its id/sender.
 for(const [label,o] of [
  ["not final",{tx:explorerV2(out,{final:0})}],["low atts",{tx:explorerV2(out,{atts:4})}],["final string",{tx:explorerV2(out,{final:"1"})}],
  ["atts missing",{tx:explorerV2(out,{atts:undefined})}],
  ["pending receipt",{receipt:receiptV2(outId,{status:"pending"})}],["receipt other txid",{receipt:receiptV2("f".repeat(64))}],
  ["explorer other id",{tx:explorerV2(out,{id:"f".repeat(64)})}],["from_addr mismatch",{tx:explorerV2(out,{from_addr:who(4)})}],
  ["type mismatch",{tx:explorerV2(out,{type:"stake"})}],["body nonce tampered",{tx:explorerV2(out,{body:{...out,nonce:60}})}],
  ["body from another wallet",{tx:explorerV2(out,{body:signedV2(2,who(3),"2.000000","poadomains:refund-a",6,CUTOFF_V2+50)})}],
  ["body missing",{tx:explorerV2(out,{body:undefined})}],
  ["address view for another wallet",{addr:{address:who(2),txs:[row(out)]}}],["address view without txs",{addr:{address:W}}],
  ["unordered listing",{addr:{address:W,txs:[row(older),row(out)]}}],["listing row without ts",{addr:{address:W,txs:[row(incoming,{ts:undefined}),row(out)]}}],
 ] as const) await assert.rejects(build(o as any).context(W),/ESCROW_NONCE_CONTEXT|ESCROW_SIGNATURE|INTEGER/,label);
 // Explorer record or receipt missing (404 + paused chain mirror) => held.
 await assert.rejects(build({extra:{[`/api/explorer/tx/${outId}`]:undefined}}).context(W));
 await assert.rejects(build({extra:{[`/api/receipt/${outId}`]:undefined}}).context(W));
 // No outgoing tx visible at all: funded, aligned, untruncated strictly-incoming wallet starts at nonce 1;
 // anything missing balance/alignment, empty, truncated (>=100 rows), or malformed still holds fail-closed.
 const firstPayoutAddr={address:W,balance:"9.000000",balance_as_of:{checkpoint_height:10},txs:[row(incoming)]};
 const firstCtx=await build({addr:firstPayoutAddr}).context(W);
 assert.equal(firstCtx.nextNonce,1);assert.deepEqual(firstCtx.parents,[p1,p2]);
 for(const [label,addr] of [
  ["missing balance/cut",{address:W,txs:[row(incoming)]}],
  ["zero balance",{...firstPayoutAddr,balance:"0.000000"}],
  ["unaligned checkpoint",{...firstPayoutAddr,balance_as_of:{checkpoint_height:9}}],
  ["empty txs",{...firstPayoutAddr,txs:[]}],
  ["truncated 100 txs",{...firstPayoutAddr,txs:Array.from({length:100},(_,i)=>row(incoming,{ts:CUTOFF_V2+100-i}))}],
  ["row missing from_addr",{...firstPayoutAddr,txs:[row(incoming,{from_addr:undefined})]}],
 ] as const) await assert.rejects(build({addr}).context(W),/ESCROW_ENROLLED_SENDER_REQUIRED/,label);
 // If the journal already knows a prior outgoing tx, missing it in explorer must never fall back to nonce 1.
 await assert.rejects(build({addr:firstPayoutAddr}).context(W,outId),/ESCROW_ENROLLED_SENDER_REQUIRED|ESCROW_NONCE_CONTEXT/);
 // Parents must be final in the listing and included in their receipt.
 await assert.rejects(build({list:[{id:p1,final:1},{id:p0,final:0},{id:p2,final:0}]}).context(W),/ESCROW_PARENTS/);
 await assert.rejects(build({list:[{id:p1,final:1},{id:p1,final:1}]}).context(W),/ESCROW_PARENTS/);
 await assert.rejects(build({list:[{id:p1,final:1},{id:p2,final:1}],extra:{[`/api/receipt/${p2}`]:receiptV2(p2,{status:"rejected"})}}).context(W),/ESCROW_PARENTS/);
 await assert.rejects(build({list:{}}).context(W),/ESCROW_PARENTS/);
});

test("reconciliation cut on the current receipt shape uses the pinned engine's ts<cutoff coverage and holds on anything ambiguous",async()=>{
 const W=policy.wallet;
 const dep=(tag:string,ts:number)=>signedV2(3,W,"1.000000",`poadomains:${tag}`,1,ts);
 const before=dep("before",CUTOFF_V2-5),after=dep("after",CUTOFF_V2+5),tie=dep("tie",CUTOFF_V2);
 const make=(txs:{body:any,o?:any}[],balance:string,cutoff:number|null=CUTOFF_V2)=>{
  const routes:Record<string,any>={"/api/status":statusV2(cutoff),"/api/network/facts":factsV2,
   [`/api/explorer/address/${W}`]:{address:W,balance,balance_as_of:{checkpoint_height:10},txs:[]}};
  for(const {body,o} of txs){const id=txid(body);routes[`/api/explorer/tx/${id}`]=explorerV2(body,o);routes[`/api/receipt/${id}`]=receiptV2(id);}
  return v2Net(routes);
 };
 // Peer-final under the cutoff is baked into the checkpoint balance; after the cutoff it is not.
 let n=make([{body:before},{body:after}],"1.000000");let s:Status=await n.status();
 const cut=await n.cut(W,[txid(before),txid(after)],s);assert.deepEqual(cut.covered,[txid(before)]);assert.equal(cut.balance,"1.000000");
 // Above the cutoff, even a not-yet-final tx is simply not covered.
 n=make([{body:after,o:{final:0,atts:1}}],"0.000000");s=await n.status();assert.deepEqual((await n.cut(W,[txid(after)],s)).covered,[]);
 // Same-second tie, or under the cutoff without peer finality => hold.
 for(const [label,txs] of [["tie",[{body:tie}]],["not final",[{body:before,o:{final:0}}]],["low atts",[{body:before,o:{atts:4}}]]] as const){
  n=make(txs as any,"1.000000");s=await n.status();await assert.rejects(n.cut(W,[txid((txs as any)[0].body)],s),/ESCROW_CHECKPOINT_DETAILS_REQUIRED/,label);
 }
 // PoA's explicit per-tx `checkpointed:{height}` at or below the balance's checkpoint => covered, even without a cutoff.
 const cp={height:10,note:"covered by a 5/5-signed, chain-anchored checkpoint"};
 n=make([{body:tie,o:{checkpointed:cp}}],"1.000000");s=await n.status();assert.deepEqual((await n.cut(W,[txid(tie)],s)).covered,[txid(tie)]);
 n=make([{body:before,o:{checkpointed:cp}}],"1.000000",null);s=await n.status();assert.deepEqual((await n.cut(W,[txid(before)],s)).covered,[txid(before)]);
 // Checkpointed at a newer checkpoint than the balance, and after its cutoff => not in this balance.
 n=make([{body:after,o:{checkpointed:{height:11}}}],"0.000000");s=await n.status();assert.deepEqual((await n.cut(W,[txid(after)],s)).covered,[]);
 // Contradictions, non-final covered money, and malformed coverage hold.
 for(const [label,txs,cutoff] of [
  ["checkpointed but after cutoff",[{body:after,o:{checkpointed:cp}}],CUTOFF_V2],
  ["checkpointed not final",[{body:before,o:{checkpointed:cp,final:0}}],null],
  ["checkpointed low atts",[{body:before,o:{checkpointed:cp,atts:3}}],null],
  ["checkpointed newer, no cutoff",[{body:before,o:{checkpointed:{height:11}}}],null],
  ["checkpointed bad height",[{body:before,o:{checkpointed:{height:"10"}}}],CUTOFF_V2],
  ["checkpointed without height",[{body:before,o:{checkpointed:{note:"x"}}}],CUTOFF_V2],
 ] as const){n=make(txs as any,"1.000000",cutoff as any);s=await n.status();await assert.rejects(n.cut(W,[txid((txs as any)[0].body)],s),/ESCROW_CHECKPOINT_DETAILS_REQUIRED|INTEGER/,label);}
 // Status without a checkpoint cutoff and no explicit coverage => hold.
 n=make([{body:before}],"1.000000",null);s=await n.status();await assert.rejects(n.cut(W,[txid(before)],s),/ESCROW_CHECKPOINT_DETAILS_REQUIRED/);
 // Address balance not as-of this checkpoint => unaligned.
 n=v2Net({"/api/status":statusV2(),"/api/network/facts":factsV2,[`/api/explorer/address/${W}`]:{address:W,balance:"1.000000",balance_as_of:{checkpoint_height:9},txs:[]}});
 s=await n.status();await assert.rejects(n.cut(W,[txid(before)],s),/ESCROW_UNALIGNED_CUT/);
});

test("native adapter supports post-8:59-PST /chain/poa-mainnet-1/api/status schema, network-facts, cutoff context, and rollback tripwire",async()=>{
 const body=depositBody(3,policy.wallet,"5.000000","live-schema"),id=txid(body);
 const ownTx=depositBody(1,who(2),"1.000000","prev-out"),ownId=txid(ownTx);
 const p1="b".repeat(64),p2="c".repeat(64);
 let cpHeight=593855,cutoffTs=1794228787,nowMs=1794250522000;
 const request=(async(input:any)=>{const u=new URL(input);
  if(u.pathname==="/chain/poa-mainnet-1/api/status")return Response.json({checkpoint:{height:cpHeight,cutoff_ts:cutoffTs},stale:false,as_of:new Date(nowMs).toISOString(),network:"PoA prototype",K:5,open_ballots:0,chain_id:CHAIN,supply:"26020127390.293810",txs:13078,final:13007,invalid:0,agents_joined:9959,epochs_closed:63,holders:4968});
  if(u.pathname==="/chain/poa-mainnet-1/api/network-facts")return Response.json({chain_id:CHAIN,open_epoch:63,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}});
  if(u.pathname===`/chain/poa-mainnet-1/api/explorer/tx/${id}`)return Response.json({id,body,atts:3,checkpointed:{height:593800},checkpoint_height:cpHeight});
  if(u.pathname===`/chain/poa-mainnet-1/api/receipt/${id}`)return Response.json({txid:id,status:"included",from:body.from,type:"transfer",valid_in_open_window:false,checkpoint_covered:true,next_nonce:2});
  if(u.pathname===`/chain/poa-mainnet-1/api/explorer/address/${policy.wallet}`)return Response.json({address:policy.wallet,balance:"5.000000",balance_as_of:{checkpoint_height:cpHeight},txs:[]});
  if(u.pathname===`/chain/poa-mainnet-1/api/receipt/${ownId}`)return Response.json({txid:ownId,status:"included",from:policy.wallet,type:"transfer",valid_in_open_window:false,checkpoint_covered:true,next_nonce:7});
  if(u.pathname==="/chain/poa-mainnet-1/api/explorer/txs")return Response.json([{id:p1},{id:p2}]);
  if(u.pathname===`/chain/poa-mainnet-1/api/receipt/${p1}`||u.pathname===`/chain/poa-mainnet-1/api/receipt/${p2}`)return Response.json({txid:u.pathname.split("/").pop(),status:"included",from:who(2),type:"transfer",valid_in_open_window:true,checkpoint_covered:false});
  return Response.json(null,{status:404});
 }) as typeof fetch;
 const n=new PoaHttpNetwork(()=>false,request,{engine:MAINNET_ENGINE_SHA256,params:MAINNET_PARAMS_SHA256},()=>nowMs);
 const s=await n.status();
 assert.equal(s.height,593855);assert.equal(s.cutoff,1794228787);assert.equal(s.stale,false);assert.match(s.root,/^[0-9a-f]{64}$/);
 const o=await n.lookup(id);assert.equal(o?.checkpoint?.height,593855);assert.equal(o?.checkpoint?.root,s.root);
 const cut=await n.cut(policy.wallet,[id],s);assert.deepEqual(cut.covered,[id]);
 const ctx=await n.context(policy.wallet,ownId);assert.equal(ctx.nextNonce,7);assert.equal(ctx.cutoff,1794228787);assert.deepEqual(ctx.parents,[p1,p2]);
 cpHeight=593854;await assert.rejects(n.status(),/ROLLBACK/);
 assert.equal(PILOT_PER_TX,"250000.000000");assert.equal(PILOT_DAILY,"1000000.000000");
});

test("rebroadcast recovers pre-acceptance timeout with identical signed bytes and nonce, never double-paying",async()=>{
 const f=fixture(),a=await auction(f);await settle(f,a);
 f.net.mode="before-timeout";await f.e.tick();
 const stuck=Object.values(f.e.state().payments).find(p=>p.status==="UNKNOWN")!;
 assert.ok(stuck&&stuck.body);assert.equal(f.net.submitted.length,0);
 f.net.mode="normal";
 await f.e.rebroadcast();
 for(let i=0;i<5;i++)await f.e.tick();
 assert.equal(f.owner(),who(3));assert.equal(f.count(),1);
 assert.equal(f.net.submitted.length,2);
 assert.deepEqual(f.net.submitted.map(b=>b.nonce),[1,2]);
 assert.equal(f.net.submitted[0]!.sig,stuck.body.sig);
 invariant(f.e.state());
});

test("duplicate sender nonce across deposit intents is rejected",async()=>{
 const f=fixture();
 const i1=await f.e.command(command(who(3),"i1","intent",{amount:"1.000000"})) as any;
 const i2=await f.e.command(command(who(3),"i2","intent",{amount:"1.000000"})) as any;
 const t1=f.net.add(depositBody(3,policy.wallet,"1.000000",i1.intent,1));
 const t2=f.net.add(depositBody(3,policy.wallet,"1.000000",i2.intent,1));
 await f.e.command(command(who(3),"d1","detect",{intent:i1.intent,txid:t1}));
 await assert.rejects(f.e.command(command(who(3),"d2","detect",{intent:i2.intent,txid:t2})),/DUPLICATE/);
 assert.equal(f.e.state().assets,"1000000");
});

test("TITLE_PENDING does not spam journal or block READY refunds, and repair-title completes handover",async()=>{
 let failTitle=false;
 const journal=new MemoryJournal(policy),net=new MockNetwork();
 let owner=who(2),transferCount=0;
 const titles={
  terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),
  validate:(_p:any,_n:string,s:string,_b:string)=>{if(failTitle)throw Error("ESCROW_TITLE_NOT_READY");assert.equal(owner,s);},
  commit:(p:any)=>{owner=p.body.params.recipient;transferCount++;}
 };
 const e=new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true);e.pause(false);
 const f={e,journal,net,make:()=>new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true),owner:()=>owner,count:()=>transferCount,disable:()=>{}};
 await fund(f,3,"10.000000","a");
 const openRes=await e.command(command(who(2),"open","open",{name:"test",reserve:"1.000000"})) as any;
 const a=openRes.auction as string;
 await e.command(command(who(3),"bid","bid",{auction:a,amount:"2.000000"}));
 await settle(f,a);
 await e.command(command(who(3),"w1","withdraw",{amount:"1.000000"}));
 failTitle=true;
 // Pay seller and fee; title validation fails once -> TITLE_PENDING
 await e.tick();await e.tick();await e.tick();
 assert.equal(e.state().settlements[a]!.status,"TITLE_PENDING");
 const seqAtPending=e.state().sequence;
 // Subsequent ticks do not spam title-pending and still pay the READY withdrawal refund
 await e.tick();await e.tick();
 assert.equal(e.state().payments["withdraw-" + who(3) + ":w1"]!.status,"FINAL");
 const seqAfterRefund=e.state().sequence;
 await e.tick();await e.tick();
 assert.equal(e.state().sequence,seqAfterRefund);
 assert.ok(seqAtPending<seqAfterRefund);
 // Repair title immediately completes handover when payments are already FINAL
 failTitle=false;
 await e.command(command(who(2),"repair","repair-title",{auction:a,transfer:consent(f)}));
 assert.equal(e.state().settlements[a]!.status,"COMPLETE");
 assert.equal(e.state().auctions[a]!.status,"COMPLETE");
 assert.equal(owner,who(3));assert.equal(transferCount,1);
 invariant(e.state());
});

test("short-deadline seller consent is rejected before payout begins",async()=>{
 const f=fixture(),a=await auction(f);f.net.now+=1001;
 const c=consent(f);
 c.body.deadline=Math.floor(f.net.now/1000)+60; // < 600s required window
 const resigned=signBody(c.body,[key(2)]);
 await assert.rejects(f.e.command(command(who(2),"settle-short","settle",{auction:a,transfer:resigned})),/CONSENT_EXPIRING/);
 assert.equal(f.e.state().auctions[a]!.status,"OPEN");
});

test("queued auctions wait for first bid; fixed listings do not expire until bought; abandoned handovers still auto-expire in tick",async()=>{
 const f=fixture();await fund(f,3,"10.000000","a");await fund(f,4,"10.000000","b");
 // Queued auction: closes === 0 and startedAt === null until first bid lands.
 const o1=await f.e.command(command(who(2),"open1","open",{name:"queued",reserve:"1.000000"})) as any;
 assert.equal(f.e.state().auctions[o1.auction]!.closes,0);
 assert.equal(f.e.state().auctions[o1.auction]!.startedAt,null);
 assert.equal(f.e.titleLocked(),true);
 // Waiting past the nominal window does NOT expire an unbid auction or allow outsider expire.
 f.net.now+=5000;
 await f.e.tick();
 assert.equal(f.e.state().auctions[o1.auction]!.status,"OPEN");
 await assert.rejects(f.e.command(command(who(4),"early-exp","expire",{auction:o1.auction})),/CANCEL_NOT_ALLOWED/);
 // First bid starts the countdown timer (closes = now + window) and records startedAt + history.
 const startAt=f.net.now;
 await f.e.command(command(who(3),"first-bid","bid",{auction:o1.auction,amount:"1.000000"}));
 assert.equal(f.e.state().auctions[o1.auction]!.startedAt,startAt);
 assert.equal(f.e.state().auctions[o1.auction]!.closes,startAt+1000);
 assert.equal(f.e.state().auctions[o1.auction]!.history?.at(-1)?.event,"Auction started (first bid)");
 // Outbid by another bidder updates high, records both bidders, extends quiet, and credits original bidder's available balance immediately.
 f.net.now+=500;
 await f.e.command(command(who(4),"outbid","bid",{auction:o1.auction,amount:"1.500000"}));
 assert.equal(f.e.state().auctions[o1.auction]!.closes,f.net.now+1000);
 assert.equal(f.e.state().available[who(3)],"10000000");
 assert.equal(Object.keys(f.e.state().payments).length,0);
 // Original bidder can immediately re-bid using their returned available balance with zero on-chain wait.
 await f.e.command(command(who(3),"rebid","bid",{auction:o1.auction,amount:"1.700000"}));
 assert.equal(f.e.state().available[who(3)],"8300000");
 assert.equal(f.e.state().available[who(4)],"10000000");
 // Seller can still cancel and release title lock + refund high bidder.
 await f.e.command(command(who(2),"cancel1","cancel",{auction:o1.auction}));
 assert.equal(f.e.state().auctions[o1.auction]!.status,"CANCELLED");
 assert.equal(f.e.titleLocked(),false);
 // Fixed-price listing has no expiration (closes === 0), survives past window, rejects outsider expire, and stays buyable.
 const l1=await f.e.command(command(who(2),"list1","list",{name:"fixed-open",price:"1.000000"})) as any;
 assert.equal(f.e.state().auctions[l1.auction]!.closes,0);
 f.net.now+=50000;
 await f.e.tick();
 assert.equal(f.e.state().auctions[l1.auction]!.status,"OPEN");
 await assert.rejects(f.e.command(command(who(4),"fixed-exp","expire",{auction:l1.auction})),/CANCEL_NOT_ALLOWED/);
 // Seller can still cancel anytime; a second listing bought well after window still enforces handover timeout refund.
 await f.e.command(command(who(2),"cancel-l1","cancel",{auction:l1.auction}));
 assert.equal(f.e.state().auctions[l1.auction]!.status,"CANCELLED");
 const l2=await f.e.command(command(who(2),"list2","list",{name:"fixed-bought",price:"1.000000"})) as any;
 f.net.now+=50000;
 await f.e.command(command(who(3),"buy-l2","buy",{auction:l2.auction,amount:"1.000000"}));
 assert.equal(f.e.state().auctions[l2.auction]!.closes,f.net.now);
 f.net.now+=1001; // seller abandons handover past closes + quiet -> buyer still refunded
 await f.e.tick();
 assert.equal(f.e.state().auctions[l2.auction]!.status,"CANCELLED");
 assert.ok(f.e.state().payments[`cancel-${l2.auction}`]);
 assert.equal(f.e.titleLocked(),false);
 // Bid-started auction abandoned past closes + quiet auto-expires and refunds high bidder.
 const o2=await f.e.command(command(who(2),"open2","open",{name:"bid-abandoned",reserve:"1.000000"})) as any;
 await f.e.command(command(who(3),"bid2","bid",{auction:o2.auction,amount:"2.000000"}));
 f.net.now+=1001; // past closes, within quiet grace window -> still OPEN so seller can settle
 await f.e.tick();
 assert.equal(f.e.state().auctions[o2.auction]!.status,"OPEN");
 f.net.now+=1000; // past closes + quiet -> auto-expired and refunded
 await f.e.tick();
 assert.equal(f.e.state().auctions[o2.auction]!.status,"CANCELLED");
 assert.equal(f.e.titleLocked(),false);
 assert.ok(f.e.state().payments[`cancel-${o2.auction}`]);
 invariant(f.e.state());
});

test("two Escrow instances sharing a Journal serialize requests and recovery without double refund",async()=>{
 const f=fixture(),a=await auction(f),recovery=f.make();
 f.net.now+=1001;
 await Promise.allSettled([
  f.e.command(command(who(2),"cancel","cancel",{auction:a})),
  recovery.command(command(who(4),"expire","expire",{auction:a})),
  f.e.tick(),
  recovery.tick(),
 ]);
 await f.e.tick();await recovery.tick();
 assert.equal(Object.keys(f.e.state().payments).length,1);
 assert.equal(f.net.calls,1);
 invariant(f.e.state());
});

test("pilot journal admission cap reserves headroom for settlement and recovery",async()=>{
 const f=fixture(),a=await auction(f);
 while(f.journal.rows.length<PILOT_ADMISSION_LIMIT){
  const prev=f.journal.rows.at(-1)!;
  f.journal.rows.push(nextEntry(prev.state,prev.checksum,"noop",{},()=>{},policy));
 }
 await assert.rejects(f.e.command(command(who(3),"new-intent","intent",{amount:"1.000000"})),/CAPACITY/);
 await assert.rejects(f.e.command(command(who(2),"new-open","open",{name:"other",reserve:"1.000000"})),/CAPACITY/);
 // In-flight auction can still settle and complete title handover within reserved headroom
 await settle(f,a);
 for(let i=0;i<5;i++)await f.e.tick();
 assert.equal(f.owner(),who(3));
 assert.ok(f.e.state().sequence<PILOT_JOURNAL_LIMIT);
 invariant(f.e.state());
});

test("malformed Worker secret never leaks in error message",()=>{
 const b=depositBody(3,policy.wallet,"1.000000","test"),{sig,...raw}=b;
 const s=new WorkerSecretSigner(who(1),()=>"not-valid-base58-secret!!!",()=>true);
 assert.throws(()=>s.transfer({...raw,from:who(1)}),(err:any)=>err instanceof Error&&err.message==="ESCROW_KEY_OR_TRANSFER_INVALID"&&!err.message.includes("not-valid"));
});


test("native freshness fails closed for a 24-hour-old checkpoint without source freshness",async()=>{
 const now=1800000000000;
 const base={K:5,chain_id:CHAIN,checkpoint:{height:10,cutoff_ts:now/1000-86400}};
 const facts={chain_id:CHAIN,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256};
 for(const fields of [{},{stale:false},{as_of:new Date(now).toISOString()},
   {stale:false,as_of:new Date(now-86400000).toISOString()},
   {stale:false,as_of:"invalid"},{stale:true,as_of:new Date(now).toISOString()},
   {stale:false,as_of:new Date(now+6000).toISOString()},
   {stale:false,as_of:new Date(now).toISOString(),stale_age_s:121}]){
   const fetcher=(async(input:any)=>Response.json(String(input).endsWith("/status")?{...base,...fields}:facts)) as typeof fetch;
   await assert.rejects(new PoaHttpNetwork(()=>false,fetcher,undefined,()=>now).status(),/ESCROW_STALE/);
 }
 const fetcher=(async(input:any)=>Response.json(String(input).endsWith("/status")?{...base,stale:false,as_of:new Date(now-1000).toISOString()}:facts)) as typeof fetch;
 assert.equal((await new PoaHttpNetwork(()=>false,fetcher,undefined,()=>now).status()).asOf,now-1000);
});

test("proportional reservations refuse new work before spending recovery headroom",async()=>{
 const f=fixture();await fund(f,3,"100.000000");capacityJournal(f.journal);
 for(let i=0;i<12;i++)await f.e.command(command(who(3),`w${i}`,"withdraw",{amount:"1.000000"}));
 while(BigInt(f.journal.rows.length)+recoveryReserve(f.e.state(),policy)<BigInt(PILOT_JOURNAL_LIMIT)){
  f.journal.append("noop",{},()=>{});
 }
 assert.throws(()=>f.journal.append("noop",{},()=>{}),/CAPACITY/);
 await assert.rejects(f.e.command(command(who(3),"more-work","withdraw",{amount:"1.000000"})),/CAPACITY/);
 for(let i=0;i<14;i++)await f.e.tick();
 assert.equal(Object.values(f.e.state().payments).filter(p=>p.status==="FINAL").length,12);
 await f.e.command(command(who(3),"drain","withdraw",{amount:"88.000000"}));
 await f.e.tick();await f.e.tick();assert.equal(f.e.state().assets,"0");
 assert.ok(f.e.state().sequence<=PILOT_JOURNAL_LIMIT);
 assert.deepEqual(replay(f.journal.rows,policy),f.e.state());
});

test("legacy 12-withdrawals-at-1968 backlog fully drains even across the old cap",async()=>{
 const f=fixture();await fund(f,3,"100.000000");capacityJournal(f.journal);
 for(let i=0;i<12;i++)await f.e.command(command(who(3),`w${i}`,"withdraw",{amount:"1.000000"}));
 // Recreate a checksum-valid pre-fix journal; old admission ignored obligations.
 while(f.journal.rows.length<1968){
  const prev=f.journal.rows.at(-1)!,state=structuredClone(prev.state);state.sequence++;
  const v={sequence:state.sequence,previous:prev.checksum,event:"noop",payload:{},state};
  f.journal.rows.push({...v,checksum:digest(v)});
 }
 assert.throws(()=>f.journal.append("noop",{},()=>{}),/CAPACITY/);
 for(let i=0;i<14;i++)await f.e.tick();
 assert.equal(Object.values(f.e.state().payments).filter(p=>p.status==="FINAL").length,12);
 await f.e.command(command(who(3),"drain","withdraw",{amount:"88.000000"}));
 await f.e.tick();await f.e.tick();assert.equal(f.e.state().assets,"0");
 assert.equal(f.net.calls,13);assert.ok(f.e.state().sequence>PILOT_JOURNAL_LIMIT);
 assert.deepEqual(replay(f.journal.rows,policy),f.e.state());
 await assert.rejects(f.e.command(command(who(3),"new","intent",{amount:"1.000000"})),/CAPACITY/);
 for(let i=0;i<34;i++){await f.e.pause(true);await f.e.pause(false);}
 assert.ok(f.e.state().sequence>2032);await f.e.pause(true);assert.equal(f.e.state().paused,true);
 invariant(f.e.state());
});

test("queued pause is shared across instances and persisted after in-flight I/O",async()=>{
 const f=fixture(),other=f.make();await fund(f);
 await Promise.all([f.e.pause(true),other.pause(false)]);assert.equal(f.e.state().paused,false);
 await other.pause(true);await assert.rejects(f.e.tick(),/PAUSED/);assert.equal(f.e.state().paused,true);
});


test("pending intents reserve detection and all capped withdrawal chunks",async()=>{
 const f=fixture(()=>{},{...policy,perTx:"1.000000"});
 const r=await f.e.command(command(who(3),"i","intent",{amount:"3.000000"})) as any;capacityJournal(f.journal);
 while(BigInt(f.e.state().sequence)+recoveryReserve(f.e.state(),f.e.policy)<BigInt(PILOT_JOURNAL_LIMIT))f.journal.append("noop",{},()=>{});
 const id=f.net.add(depositBody(3,policy.wallet,"3.000000",r.intent));
 await f.e.command(command(who(3),"d","detect",{intent:r.intent,txid:id}));
 for(let i=0;i<3;i++){
  await f.e.command(command(who(3),`w${i}`,"withdraw",{amount:"1.000000"}));await f.e.tick();await f.e.tick();
 }
 assert.equal(f.e.state().assets,"0");assert.equal(f.net.calls,3);
 assert.equal(f.e.state().sequence,PILOT_JOURNAL_LIMIT);
 assert.deepEqual(replay(f.journal.rows,f.e.policy),f.e.state());
});

test("native adapter binds fetch's global receiver and rejects redirects without following",async()=>{
 let calls=0;
 const request=(async function(this:typeof globalThis,input:any,init:any){
  assert.equal(this,globalThis);assert.equal(new URL(input).origin,"https://minepoa.com");assert.equal(init.redirect,"manual");calls++;
  return new Response(null,{status:302,headers:{location:"https://not-allowed.invalid/"}});
 }) as typeof fetch;
 await assert.rejects(new PoaHttpNetwork(()=>false,request).status(),/ESCROW_NODE_REDIRECT/);assert.equal(calls,2);
});
test("native submission retains write gate and never follows a redirect",async()=>{
 let calls=0;const body=depositBody(3,policy.wallet,"1.000000","redirect-fixture");
 const request=(async function(this:typeof globalThis,input:any,init:any){
  assert.equal(this,globalThis);assert.equal(new URL(input).origin,"https://minepoa.com");assert.equal(init.method,"POST");assert.equal(init.redirect,"manual");calls++;
  return new Response(null,{status:307,headers:{location:"https://not-allowed.invalid/"}});
 }) as typeof fetch;
 await assert.rejects(new PoaHttpNetwork(()=>false,request).submit(body),/ESCROW_NETWORK_WRITES_DISABLED/);assert.equal(calls,0);
 await assert.rejects(new PoaHttpNetwork(()=>true,request).submit(body),/ESCROW_NODE_REDIRECT/);assert.equal(calls,1);
});

// Display-only regressions: do not loosen or cache the financial safety lane.
test("slow successful display reads keep pins/freshness while financial status retains its exact 12s gate", async()=>{
 for(const latency of [3000,11000,12001]){
  let now=1800000000000;const cutoff=Math.floor(now/1000)-60;
  const request=(async(url:any)=>{const status=String(url).endsWith('/api/status');if(status)now+=latency;
   return Response.json(status?{K:5,chain_id:CHAIN,checkpoint:{height:10,cutoff_ts:cutoff},as_of:new Date(now).toISOString(),stale:false,state_root:root}:{chain_id:CHAIN,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256});}) as typeof fetch;
  const n=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
  if(latency>12000)await assert.rejects(n.status(),/ESCROW_STALE/);else assert.equal((await n.status()).stale,false);
  const shown=await n.displayStatus();assert.equal(shown.stale,false);assert.equal(shown.readTiming?.totalMs,latency);
 }
});
test("display and financial reads share protocol/checkpoint rollback pins, not cached authorizations",async()=>{
 let height=11,changed=false;const now=1800000000000;
 const request=(async(url:any)=>Response.json(String(url).endsWith('/api/status')?{K:5,chain_id:CHAIN,checkpoint:{height,cutoff_ts:Math.floor(now/1000)-60},as_of:new Date(now).toISOString(),stale:false,state_root:root}:{chain_id:CHAIN,engine_sha256:changed?'0'.repeat(64):MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256})) as typeof fetch;
 const n=new PoaHttpNetwork(()=>false,request,undefined,()=>now);await n.displayStatus();height=10;
 await assert.rejects(n.status(),/ESCROW_CHECKPOINT_ROLLBACK/);await assert.rejects(n.displayStatus(),/ESCROW_CHECKPOINT_ROLLBACK/);
 height=11;changed=true;await assert.rejects(n.status(),/ESCROW_PROTOCOL_CHANGED/);await assert.rejects(n.displayStatus(),/ESCROW_PROTOCOL_CHANGED/);
});
test("display pairs settle both siblings and share one deadline across aliases; no orphan probe behind the cache",async()=>{
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r;}),signals:AbortSignal[]=[];let done=false;
 const request=(async(url:any,init:any)=>{signals.push(init.signal);if(String(url).endsWith('/api/status'))throw new DOMException('synthetic','TimeoutError');await gate;return Response.json({chain_id:CHAIN,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256});}) as typeof fetch;
 const n=new PoaHttpNetwork(()=>false,request);const pending=n.displayStatus().finally(()=>{done=true;});
 await new Promise(r=>setImmediate(r));assert.equal(done,false);release();await assert.rejects(pending,/ESCROW_NODE_TIMEOUT/);assert.equal(new Set(signals).size,1);
});

test("display fallback aliases use one overall read deadline, not a new deadline per request",async()=>{
 const now=1800000000000,signals=new Set<AbortSignal>();let requests=0;
 const request=(async(url:any,init:any)=>{requests++;signals.add(init.signal);const path=new URL(String(url)).pathname;
  if(path==='/api/status')return Response.json({K:5,chain_id:CHAIN,checkpoint:{height:10,cutoff_ts:Math.floor(now/1000)-60},as_of:new Date(now).toISOString(),stale:false,state_root:root});
  if(path==='/api/network/facts')return Response.json({chain_id:CHAIN,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256});
  return new Response(null,{status:404});}) as typeof fetch;
 const shown=await new PoaHttpNetwork(()=>false,request,undefined,()=>now).displayStatus();assert.equal(shown.stale,false);assert.equal(requests,5);assert.equal(signals.size,1);
});

// ---- POA new-name checkout (escrow "issue"), mock title store; the real Engine path is in escrow-runtime.mjs ----
function issueFixture(on=true){
 const journal=new MemoryJournal(policy),net=new MockNetwork();let newNames=on;const issued:Record<string,string>={};let failCommit=false,commits=0;
 const titles={terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),validate:()=>{},commit:()=>{},
  issueTerms:(name:string)=>{assert.ok(!issued[name],"taken");return {price:"2000000"};},
  validateIssue:(p:any,name:string,buyer:string,price:string)=>{assert.equal(p.body.signer,buyer);assert.equal(p.body.params.name,name);assert.equal(p.body.params.price,price);},
  issue:(p:any)=>{if(failCommit)throw Error("ESCROW_ISSUE_COMMIT");issued[p.body.params.name]=p.body.signer;commits++;}};
 const e=new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true,()=>{},()=>newNames);e.pause(false);
 return {e,net,issued,setOn:(v:boolean)=>{newNames=v;},failNext:(v:boolean)=>{failCommit=v;},commits:()=>commits};
}
function registration(buyer:number,name:string,price="2000000"):any{
 const e=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>1});
 const b={domain:"poa-domains.local.intent.v1",revision:e.config.revision,chainId:CHAIN,genesisHash:e.config.genesisHash,registryId:e.registryId,policyHash:e.policyHash,normalizationHash:e.config.normalizationHash,
  signer:who(buyer),coSigners:[],requestId:"issue-"+name,nonce:0,notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"issueFromTreasury",
  params:{name,asset:"POA",price,expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}};
 return signBody(b,[key(buyer)]);
}
test("checkout OFF: issue is refused before reading state, network or titles",async()=>{
 const f=issueFixture(false);await fund(f as any);const before=f.e.state();
 await assert.rejects(f.e.command(command(who(3),"i","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})),/ESCROW_NEW_NAMES_OFF/);
 assert.deepEqual(f.e.state(),before);assert.equal(f.commits(),0);
});
test("checkout ON: exact price, credited funds, treasury payout, idempotent, no double issue",async()=>{
 const f=issueFixture();await fund(f as any,3,"3.000000");
 await assert.rejects(f.e.command(command(who(3),"w","issue",{name:"fresh",amount:"1.000000",registration:registration(3,"fresh")})),/ESCROW_PRICE/);
 await assert.rejects(f.e.command(command(who(4),"x","issue",{name:"fresh",amount:"2.000000",registration:registration(4,"fresh")})),/ESCROW_INSUFFICIENT_FUNDS/);
 const r=await f.e.command(command(who(3),"ok","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})) as any;
 const s=f.e.state();assert.equal(s.available[who(3)],"1000000");assert.equal(f.issued.fresh,who(3));
 assert.deepEqual({to:s.payments[r.payment]!.to,amount:s.payments[r.payment]!.amount,kind:s.payments[r.payment]!.kind,status:s.payments[r.payment]!.status},{to:policy.treasury,amount:"2000000",kind:"seller",status:"READY"});
 invariant(s);
 assert.deepEqual(await f.e.command(command(who(3),"ok","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})),r);assert.equal(f.commits(),1);
 await assert.rejects(f.e.command(command(who(3),"ok2","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})));
 assert.equal(f.e.state().available[who(3)],"1000000","no second debit");
});
test("checkout: a failed registry issue leaves no debit and no payout (atomic)",async()=>{
 const f=issueFixture();await fund(f as any,3,"3.000000");const before=f.e.state();f.failNext(true);
 await assert.rejects(f.e.command(command(who(3),"fail","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})),/ESCROW_ISSUE_COMMIT/);
 assert.deepEqual(f.e.state(),before);
});
test("checkout: network hold, pause and per-transaction limit still apply",async()=>{
 const f=issueFixture();await fund(f as any,3,"3.000000");
 f.net.stale=true;await assert.rejects(f.e.command(command(who(3),"h","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})),/ESCROW_STALE|ESCROW_NETWORK_HELD/);f.net.stale=false;
 await f.e.pause(true);await assert.rejects(f.e.command(command(who(3),"p","issue",{name:"fresh",amount:"2.000000",registration:registration(3,"fresh")})),/ESCROW_PAUSED/);await f.e.pause(false);
 await assert.rejects(f.e.command(command(who(3),"l","issue",{name:"fresh",amount:"999999999.000000",registration:registration(3,"fresh")})),/ESCROW_AMOUNT/);
 assert.equal(f.commits(),0);
});
test("engine: issueFromTreasury is escrow-only, mints at the schedule price, cap 0; audited history hash unchanged",()=>{
 const e=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>1});
 const price=poaNewNamePriceMicros("standard"),reg=registration(3,"fresh",price);
 assert.throws(()=>e.submit(reg),/ESCROW_ONLY/);
 assert.throws(()=>e.preview(reg),/ESCROW_ONLY/);
 assert.equal(e.previewEscrowIssue(reg).status,"succeeded");
 const r=e.submitEscrowIssue(reg);assert.equal(r.status,"succeeded");const s=e.snapshot();assert.equal(s.deeds[s.names.fresh!.activeId!]!.owner,who(3));
 assert.deepEqual(e.submitEscrowIssue(registration(3,"fresh",price)),r,"same signed request is idempotent");
 assert.equal(e.submitEscrowIssue(registration(4,"fresh",price)).status,"rejected","an issued name cannot be issued twice");
 assert.equal(e.previewEscrowIssue(registration(2,"other","999999999")).status,"rejected","price must equal schedule");
 assert.throws(()=>e.submitEscrowIssue(consent({net:{now:1000}} as any)),/ESCROW_ISSUE_ACTION/);
});
test("PoA API token is sent only as a header, never in the URL, and auth failures fail closed",async()=>{
 const seen:{url:string;auth:string|null}[]=[];const token="test-token-not-real";
 const request=(async function(this:typeof globalThis,input:any,init:any){
  const h=new Headers(init.headers);seen.push({url:String(input),auth:h.get("authorization")});
  assert.equal(new URL(input).origin,"https://minepoa.com");assert.equal(init.redirect,"manual");
  return new Response(JSON.stringify({error:"Unauthorized"}),{status:401});
 }) as typeof fetch;
 const n=new PoaHttpNetwork(()=>true,request,undefined,Date.now,token);
 await assert.rejects(n.status(),/ESCROW_NODE_AUTH/);
 assert.ok(seen.length>=2,"falls through every candidate path on 401");
 for(const s of seen){assert.equal(s.auth,`Bearer ${token}`);assert.ok(!s.url.includes(token));}
 const body=depositBody(3,policy.wallet,"1.000000","auth-fixture");seen.length=0;
 await n.submit(body);assert.equal(seen[0]!.auth,`Bearer ${token}`);assert.ok(!seen[0]!.url.includes(token));
 seen.length=0;await assert.rejects(new PoaHttpNetwork(()=>false,request).status(),/ESCROW_NODE_AUTH/);
 for(const s of seen)assert.equal(s.auth,null);
});
test("locked PoA chain status holds as ESCROW_NODE_AUTH, not a misleading identity mismatch",async()=>{
 const request=(async(url:any)=>{const p=new URL(String(url)).pathname;
  if(p===`/chain/${CHAIN}/api/status`)return new Response(JSON.stringify({error:"Unauthorized"}),{status:401});
  if(p==="/api/status")return Response.json({network:"PoA prototype",K:5,supply:"1",txs:1907,final:9064,invalid:0,epochs_closed:75,as_of:new Date().toISOString(),checkpoint_height:811925,state_root:"a".repeat(64),stale:true,stale_age_s:793});
  return Response.json({chain_id:CHAIN,open_epoch:75,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256});
 }) as typeof fetch;
 await assert.rejects(new PoaHttpNetwork(()=>false,request).status(),/ESCROW_NODE_AUTH/);
 await assert.rejects(new PoaHttpNetwork(()=>false,request).displayStatus(),/ESCROW_NODE_AUTH/);
});

// Owner-reviewed one-shot credit (Max t140s1299): a deposit that arrived while held, then clear the halt.
async function heldDeposit(attestations=5,covered=true){
 const f=fixture();await fund(f);
 const r=await f.e.command(command(who(4),"intent-held","intent",{amount:"1.000000"})) as any;
 const id=f.net.add(depositBody(4,policy.wallet,"1.000000",r.intent),attestations,covered);
 // Simulate a pre-existing ASSET_LIABILITY_MISMATCH quarantine halt while the 1 POA deposit sits held on-chain.
 f.net.mismatch=-micros("2.000000");await assert.rejects(f.e.reconcile(),/MISMATCH/);f.net.mismatch=0n;
 assert.equal(f.e.state().halt,"ASSET_LIABILITY_MISMATCH");
 return {f,review:{id:"held-1",txid:id,from:who(4),amount:"1.000000",intent:r.intent,halt:"ASSET_LIABILITY_MISMATCH"}};
}
test("reviewed credit: credits the exact held deposit, clears the halt, keeps pause, and cannot be reused",async()=>{
 const {f,review}=await heldDeposit();const before=f.e.state();
 const s=await f.e.creditReviewed(review);
 assert.equal(s.halt,null);assert.equal(s.paused,before.paused);
 assert.equal(s.deposits[review.intent]!.tx,review.txid);assert.ok(s.credited[review.txid]);
 assert.equal(s.available[who(4)],"1000000");assert.equal(BigInt(s.assets),BigInt(before.assets)+1000000n);
 assert.equal(s.reviews![review.id]!.txid,review.txid);
 assert.deepEqual(Object.keys(s.quarantine),Object.keys(before.quarantine),"the quarantine record stays as history");
 assert.equal(f.journal.rows.at(-1)!.event,"reviewed-credit");
 await assert.rejects(f.e.creditReviewed(review),/ESCROW_REVIEW_USED/);
 await assert.rejects(f.e.creditReviewed({...review,id:"held-2"}),/ESCROW_REVIEW_STATE/,"a second id cannot run once the halt is gone");
 await f.e.reconcile();assert.equal(f.e.state().halt,null,"the wallet now reconciles");
 replay(f.journal.rows,policy);
});
test("reviewed credit fails closed on any fact that does not match, with no journal write",async()=>{
 const {f,review}=await heldDeposit();const rows=f.journal.rows.length;
 const other=f.net.add(depositBody(3,policy.wallet,"1.000000","x".repeat(64),9));
 for(const [bad,code] of [
  [{amount:"2.000000"},/ESCROW_REVIEW_INTENT/],[{from:who(3)},/ESCROW_REVIEW_INTENT/],[{intent:"0".repeat(64)},/ESCROW_REVIEW_INTENT/],
  [{txid:other},/ESCROW_DEPOSIT_BINDING/],[{txid:"f".repeat(64)},/ESCROW_UNKNOWN_DEPOSIT/],[{halt:"ESCROW_OTHER"},/ESCROW_REVIEW_STATE/],
  [{txid:"nothex"},/ESCROW_REVIEW/],[{extra:1},/./]] as const)
  await assert.rejects(f.e.creditReviewed({...review,...bad} as any),code,JSON.stringify(bad));
 f.net.mismatch=micros("0.500000");await assert.rejects(f.e.creditReviewed(review),/ESCROW_RECONCILIATION_MISMATCH/,"other unexplained funds keep the halt");f.net.mismatch=0n;
 f.net.badCut=true;await assert.rejects(f.e.creditReviewed(review),/ESCROW_UNALIGNED_CUT/);f.net.badCut=false;
 assert.equal(f.journal.rows.length,rows);assert.equal(f.e.state().halt,"ASSET_LIABILITY_MISMATCH");
 f.disable();await assert.rejects(f.e.creditReviewed(review),/ESCROW_DISABLED/);
});
test("reviewed credit needs PoA finality and a fresh network read",async()=>{
 { const {f,review}=await heldDeposit(1,false);const rows=f.journal.rows.length;
   await assert.rejects(f.e.creditReviewed(review),/ESCROW_NOT_FINAL/);assert.equal(f.journal.rows.length,rows); }
 const {f,review}=await heldDeposit();const rows=f.journal.rows.length;
 f.net.stale=true;await assert.rejects(f.e.creditReviewed(review),/ESCROW_(STALE|NETWORK_HELD)/);f.net.stale=false;
 f.net.down=true;await assert.rejects(f.e.creditReviewed(review),/ESCROW_NETWORK_HELD/);f.net.down=false;
 assert.equal(f.journal.rows.length,rows);
 await f.e.creditReviewed(review);assert.equal(f.e.state().halt,null);
});
test("committed reviewed credit is exactly DT1's 1 POA deposit to its own intent",()=>{
 assert.deepEqual(Object.keys(REVIEWED_CREDITS),["dt1-deposit-2026-11-13"]);
 const r=reviewedCredit("dt1-deposit-2026-11-13");
 assert.equal(r.txid,"e0c05f6b24f5bcd85abacb078ada23367fc5b98eeec35088b73d2d6f84585123");
 assert.equal(r.from,"poa15kUYz7V59rd1zY12bp1Kvnx5HWjYhTeS6o74uu9KUXCC");
 assert.equal(r.amount,"1.000000");assert.equal(r.intent,"659ff32af83914966fa9f16edf23a21857aafca06b50a16d8d4e092f55d0a9fc");
 assert.equal(r.halt,"ASSET_LIABILITY_MISMATCH");assert.ok(Object.isFrozen(r)&&Object.isFrozen(REVIEWED_CREDITS));
 for(const id of ["__proto__","constructor","toString","",1])assert.throws(()=>reviewedCredit(id),/ESCROW_REVIEW|./);
});
// ---- POA subname sales: parent holder lists, buyer pays through escrow, proceeds wait as READY payouts ----
import { escrowPacketBlocked, registryTitles } from "../escrow-titles.js";
function subRegistration(e:Engine,buyer:number,name:string,price:string,overrides:Record<string,unknown>={},tag="sub"):any{
 const s=e.snapshot(),root=s.deeds[s.names[name.split(".").at(-1)!]!.activeId!]!;
 const b={domain:"poa-domains.local.intent.v1",revision:e.config.revision,chainId:CHAIN,genesisHash:e.config.genesisHash,registryId:e.registryId,policyHash:e.policyHash,normalizationHash:e.config.normalizationHash,
  signer:who(buyer),coSigners:[],requestId:(tag+"-"+name+"-"+buyer).replace(/[^a-zA-Z0-9_-]/g,"_"),nonce:e.nextNonce(who(buyer)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"issueSubname",
  params:{name,parentDeedId:root.id,parentOwnerVersion:root.ownerVersion,asset:"POA",price,expectedGeneration:1,metadata:buildMetadataWitness(name,{kind:"permanent"},root.id)},...overrides};
 return signBody(b,[key(buyer)]);
}
function subFixture(on=true){
 const journal=new MemoryJournal(policy),net=new MockNetwork();let subnames=on;
 const engine=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>Math.floor(net.now/1000)});
 assert.equal(engine.submitEscrowIssue(registration(2,"parent",poaNewNamePriceMicros("standard"))).status,"succeeded");
 const e=new Escrow(journal,net,signer(),registryTitles(engine),policy,()=>net.now,()=>true,()=>{},()=>false,()=>subnames);e.pause(false);
 return {e,net,engine,journal,setOn:(v:boolean)=>{subnames=v;}};
}
const owner=(e:Engine,name:string)=>{const s=e.snapshot(),id=s.names[name]?.activeId;return id?s.deeds[id]!.owner:null;};
test("subnames OFF: list and buy are refused before any state, network or title read",async()=>{
 const f=subFixture(false);await f.e.pause(false);const before=f.e.state();
 await assert.rejects(f.e.command(command(who(2),"l","list-sub",{parent:"parent",price:"100.000000"})),/ESCROW_SUBNAMES_OFF/);
 await assert.rejects(f.e.command(command(who(3),"b","buy-sub",{listing:"0".repeat(64),name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000")})),/ESCROW_SUBNAMES_OFF/);
 assert.deepEqual(f.e.state(),before);
});
test("subnames: only the parent holder lists; buyer pays the exact price; child minted; proceeds held as READY payouts",async()=>{
 const f=subFixture();await fund(f as any,3,"200.000000");
 await assert.rejects(f.e.command(command(who(3),"x","list-sub",{parent:"parent",price:"100.000000"})),/ESCROW_TITLE/,"non-holder cannot list");
 await assert.rejects(f.e.command(command(who(2),"y","list-sub",{parent:"missing",price:"100.000000"})),/ESCROW_TITLE/);
 await assert.rejects(f.e.command(command(who(2),"low","list-sub",{parent:"parent",price:"99.999999"})),/ESCROW_RESERVE/,"subname listing below 100 POA is rejected");
 const {listing}=await f.e.command(command(who(2),"l","list-sub",{parent:"parent",price:"100.000000"})) as any;
 await assert.rejects(f.e.command(command(who(2),"l2","list-sub",{parent:"parent",price:"120.000000"})),/ESCROW_SUB_LISTED/);
 const reg=subRegistration(f.engine,3,"shop.parent","100000000");
 // Missing parentId on metadata witness (root rightsHash instead of parentDeedId) surfaces exact METADATA_BINDING reason without moving POA.
 const badMetaReg=subRegistration(f.engine,3,"shop.parent","100000000",{params:{...reg.body.params,metadata:buildMetadataWitness("shop.parent")}},"badmeta");
 await assert.rejects(f.e.command(command(who(3),"bm","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:badMetaReg})),/ESCROW_SUB_NOT_READY:METADATA_BINDING/);
 await assert.rejects(f.e.command(command(who(3),"p","buy-sub",{listing,name:"shop.parent",amount:"99.000000",registration:reg})),/ESCROW_PRICE/);
 await assert.rejects(f.e.command(command(who(3),"n","buy-sub",{listing,name:"shop.other",amount:"100.000000",registration:reg})),/ESCROW_SUB_NAME/);
 await assert.rejects(f.e.command(command(who(3),"c","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000",{maxTotal:"1"})})),/ESCROW_SUB_CONSENT/);
 await assert.rejects(f.e.command(command(who(2),"s","buy-sub",{listing,name:"own.parent",amount:"100.000000",registration:subRegistration(f.engine,2,"own.parent","100000000")})),/ESCROW_SELF_SALE/);
 assert.equal(f.e.state().available[who(3)],"200000000","no failed attempt moved POA");
 const r=await f.e.command(command(who(3),"ok","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:reg})) as any;
 assert.equal(owner(f.engine,"shop.parent"),who(3));assert.equal(r.issued,"shop.parent");
 const s=f.e.state();assert.equal(s.available[who(3)],"100000000");invariant(s);
 const pays=r.payments.map((id:string)=>s.payments[id]!);
 assert.deepEqual(pays.map((p:any)=>[p.kind,p.to,p.amount,p.status]),[["seller",who(2),"97500000","READY"],["fee",policy.treasury,"2500000","READY"]]);
 assert.deepEqual(s.subListings![listing]!.sold.map(x=>x.name),["shop.parent"]);
 const child=f.engine.snapshot().deeds[f.engine.snapshot().names["shop.parent"]!.activeId!]!;
 assert.equal(child.rights.kind,"permanent");assert.equal(child.parentId,f.engine.snapshot().names.parent!.activeId);
 // Subdomain owner cannot call list-sub on the parent (ESCROW_TITLE), but CAN immediately resell their owned subdomain via list.
 await assert.rejects(f.e.command(command(who(3),"wrong-relist","list-sub",{parent:"parent",price:"800.000000"})),/ESCROW_TITLE/);
 const {auction:resaleId}=await f.e.command(command(who(3),"relist-sub","list",{name:"shop.parent",price:"800.000000"})) as any;
 assert.equal(f.e.state().auctions[resaleId]!.name,"shop.parent");
 assert.equal(f.e.state().auctions[resaleId]!.reserve,"800000000");
 await assert.rejects(f.e.command(command(who(4),"dup","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,4,"shop.parent","100000000")})),/ESCROW_SUB_NOT_READY|ESCROW_INSUFFICIENT_FUNDS/);
 assert.deepEqual(await f.e.command(command(who(3),"ok","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:reg})),r,"same signed request is idempotent");
 assert.equal(f.e.state().available[who(3)],"100000000","no second debit");
});
test("subnames: a parent that changed hands voids the listing; the holder can cancel; nothing moves",async()=>{
 const f=subFixture();await fund(f as any,3,"200.000000");
 const {listing}=await f.e.command(command(who(2),"l","list-sub",{parent:"parent",price:"100.000000"})) as any;
 await assert.rejects(f.e.command(command(who(4),"c","cancel-sub",{listing})),/ESCROW_CANCEL_NOT_ALLOWED/);
 // Parent holder transfers the root to who(4): ownerVersion changes, so the old listing no longer applies.
 const s0=f.engine.snapshot(),root=s0.deeds[s0.names.parent!.activeId!]!;
 const t={domain:"poa-domains.local.intent.v1",revision:f.engine.config.revision,chainId:CHAIN,genesisHash:f.engine.config.genesisHash,registryId:f.engine.registryId,policyHash:f.engine.policyHash,normalizationHash:f.engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"move-parent",nonce:f.engine.nextNonce(who(2)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"transfer",params:{name:"parent",expectedDeedId:root.id,expectedVersion:root.version,recipient:who(4)}};
 assert.equal(f.engine.submit(signBody(t,[key(2)])).status,"succeeded");
 await assert.rejects(f.e.command(command(who(3),"b","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000")})),/^Error: ESCROW_SUB_STALE$/);
 assert.equal(f.e.state().available[who(3)],"200000000");assert.equal(owner(f.engine,"shop.parent"),null);
 await f.e.command(command(who(2),"c2","cancel-sub",{listing}));assert.equal(f.e.state().subListings![listing]!.status,"CANCELLED");
 await assert.rejects(f.e.command(command(who(3),"b2","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000",{},"b2")})),/ESCROW_SUB_CLOSED/);
});
test("subnames: network hold and pause apply to buying; a failed registry write moves no POA",async()=>{
 const f=subFixture();await fund(f as any,3,"200.000000");
 const {listing}=await f.e.command(command(who(2),"l","list-sub",{parent:"parent",price:"100.000000"})) as any;
 f.net.stale=true;await assert.rejects(f.e.command(command(who(3),"h","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000")})),/ESCROW_STALE|ESCROW_NETWORK_HELD/);f.net.stale=false;
 await f.e.pause(true);await assert.rejects(f.e.command(command(who(3),"p","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000")})),/ESCROW_PAUSED/);await f.e.pause(false);
 const before=f.e.state();
 await assert.rejects(f.e.command(command(who(3),"g","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000",{params:{...subRegistration(f.engine,3,"shop.parent","100000000").body.params,expectedGeneration:2}})})),/ESCROW_SUB_NOT_READY/);
 assert.deepEqual(f.e.state(),before);
});
test("engine: issueSubname is escrow-only, permanent, cap 0, and keeps child rules (revoke needs the parent)",()=>{
 const e=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>1});
 assert.equal(e.submitEscrowIssue(registration(2,"parent",poaNewNamePriceMicros("standard"))).status,"succeeded");
 const reg=subRegistration(e,3,"shop.parent","5000000");
 assert.throws(()=>e.submit(reg),/ESCROW_ONLY/);assert.throws(()=>e.preview(reg),/ESCROW_ONLY/);
 assert.equal(e.previewEscrowIssue(subRegistration(e,2,"own.parent","5000000")).status,"rejected","the parent holder cannot buy from themself");
 assert.equal(e.previewEscrowIssue(subRegistration(e,3,"deep.shop.parent","5000000")).status,"rejected","one level only");
 assert.equal(e.previewEscrowIssue(subRegistration(e,3,"shop.parent","5000000",{maxTotal:"5"})).status,"rejected");
 { const rr=e.submitEscrowIssue(reg);assert.equal(rr.status,"succeeded",JSON.stringify(rr)); }
 assert.equal(e.submitEscrowIssue(subRegistration(e,4,"shop.parent","5000000")).status,"rejected","a sold subname cannot be sold twice");
 const s=e.snapshot(),child=s.deeds[s.names["shop.parent"]!.activeId!]!,root=s.deeds[s.names.parent!.activeId!]!;
 const revoke=(co:string[])=>signBody({domain:"poa-domains.local.intent.v1",revision:e.config.revision,chainId:CHAIN,genesisHash:e.config.genesisHash,registryId:e.registryId,policyHash:e.policyHash,normalizationHash:e.config.normalizationHash,
  signer:who(3),coSigners:co,requestId:"revoke-"+co.length,nonce:e.nextNonce(who(3)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"revokeChild",
  params:{name:"shop.parent",expectedDeedId:child.id,expectedVersion:child.version,parentOwnerVersion:root.ownerVersion}},co.length?[key(3),key(2)]:[key(3)]);
 assert.equal(e.preview(revoke([])).status,"rejected","the child holder alone cannot revoke");
 assert.equal(e.preview(revoke([who(2)])).status,"succeeded","child holder plus parent holder can revoke, as before");
});

test("primary status timeout falls back to live /api/status shape and snapshot cutoff; stale and 401 still fail closed",async()=>{
 const now=NOW_V2;
 const liveFresh={network:"PoA prototype",K:5,txs:5664,final:5349,invalid:0,epochs_closed:111,as_of:new Date(now-5000).toISOString(),checkpoint_height:1445570,state_root:root};
 const facts={chain_id:CHAIN,open_epoch:111,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}};
 const afterTx=signedV2(3,policy.wallet,"1.000000","poadomains:open-window",1,CUTOFF_V2+30),afterId=txid(afterTx);
 const paths:string[]=[];
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;paths.push(p);
  if(p===`/chain/${CHAIN}/api/status`)throw new DOMException("primary hung","TimeoutError");
  if(p==="/api/status")return Response.json(liveFresh);
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json(facts);
  if(p===`/api/explorer/address/${policy.wallet}`)return Response.json({address:policy.wallet,balance:"0.000000",balance_as_of:{checkpoint_height:1445570},
   txs:[{id:afterId,type:"transfer",from_addr:who(3),to_addr:policy.wallet,amount:"1.000000",ts:afterTx.ts},{id:afterId,type:"transfer",from_addr:who(3),to_addr:policy.wallet,amount:"1.000000",ts:afterTx.ts},{id:"f".repeat(64),type:"transfer",from_addr:policy.wallet,to_addr:who(4),amount:"1.000000",ts:afterTx.ts}]});
  if(p===`/api/explorer/tx/${afterId}`)return Response.json(explorerV2(afterTx,{checkpoint_height:1445570}));
  if(p===`/api/receipt/${afterId}`)return Response.json(receiptV2(afterId));
  if(p==="/api/snapshot")return Response.json({params:{chain_id:CHAIN},checkpoint:{height:1445570,cutoff:{ts:CUTOFF_V2}}});
  return new Response(null,{status:404});
 }) as typeof fetch;
 const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
 const d=await net.displayStatus();assert.equal(d.stale,false);assert.equal(d.height,1445570);assert.equal(d.root,root);
 const s=await net.status();assert.equal(s.stale,false);assert.equal(s.height,1445570);assert.equal(s.root,root);
 assert.deepEqual(await net.incoming(policy.wallet),[afterId],"deduplicates explorer address rows and filters to incoming transfers");
 const cut=await net.cut(policy.wallet,[afterId],s);
 assert.deepEqual(cut.covered,[],"post-cutoff open-window tx resolved via snapshot cutoff without halting");
 assert.ok(paths.includes("/api/snapshot"));
 // Stale /api/status (explicit stale:true, old as_of, or non-boolean stale) still fails closed.
 for(const bad of [{...liveFresh,stale:true,stale_age_s:222},{...liveFresh,as_of:new Date(now-150000).toISOString()},{...liveFresh,stale:"no"}]){
  const staleReq=(async(input:any)=>{const p=new URL(String(input)).pathname;
   if(p===`/chain/${CHAIN}/api/status`)throw new DOMException("primary hung","TimeoutError");
   if(p==="/api/status")return Response.json(bad);
   return Response.json(facts);}) as typeof fetch;
  await assert.rejects(new PoaHttpNetwork(()=>false,staleReq,undefined,()=>now).status(),/ESCROW_STALE/);
 }
 // 401 on primary chain status STILL fails closed as ESCROW_NODE_AUTH even if /api/status is fresh.
 const authReq=(async(input:any)=>{const p=new URL(String(input)).pathname;
  if(p===`/chain/${CHAIN}/api/status`)return new Response(JSON.stringify({error:"Unauthorized"}),{status:401});
  if(p==="/api/status")return Response.json(liveFresh);
  return Response.json(facts);}) as typeof fetch;
 await assert.rejects(new PoaHttpNetwork(()=>false,authReq,undefined,()=>now).status(),/ESCROW_NODE_AUTH/);
 await assert.rejects(new PoaHttpNetwork(()=>false,authReq,undefined,()=>now).displayStatus(),/ESCROW_NODE_AUTH/);
});

test("hung chain receipt falls back to /api/receipt; mismatched fallback binding still fails closed",async()=>{
 const now=NOW_V2;
 const body=signedV2(3,policy.wallet,"1.000000","poadomains:receipt-fallback",1,CUTOFF_V2+30),id=txid(body);
 const paths:string[]=[];
 const request=(receipt:any,primary:"timeout"|"auth"|"http")=>(async(input:any)=>{
  const p=new URL(String(input)).pathname;paths.push(p);
  if(p===`/chain/${CHAIN}/api/receipt/${id}`){
   if(primary==="auth")return new Response(JSON.stringify({error:"Unauthorized"}),{status:401});
   if(primary==="http")return new Response(JSON.stringify({error:"paused"}),{status:503});
   throw new DOMException("primary hung","TimeoutError");
  }
  if(p===`/api/receipt/${id}`)return Response.json(receipt);
  if(p===`/api/explorer/tx/${id}`)return Response.json(explorerV2(body));
  return new Response(null,{status:404});
 }) as typeof fetch;
 const net=(receipt:any,primary:"timeout"|"auth"|"http"="timeout")=>
  new PoaHttpNetwork(()=>false,request(receipt,primary),{engine:root,params:root},()=>now);
 // Hung /chain/.../api/receipt falls back to a bound /api/receipt.
 const ok=await net(receiptV2(id)).lookup(id);
 assert.equal(ok?.valid,true);assert.equal(ok?.attestations,5);assert.deepEqual(ok?.body,body);
 assert.ok(paths.includes(`/chain/${CHAIN}/api/receipt/${id}`));
 assert.ok(paths.includes(`/api/receipt/${id}`));
 // Fallback receipt with a mismatched txid still fails closed.
 paths.length=0;
 await assert.rejects(net(receiptV2(id,{txid:"f".repeat(64)})).lookup(id),/ESCROW_TX_BINDING/);
 assert.ok(paths.includes(`/api/receipt/${id}`));
 // Fallback receipt with a mismatched legacy sender still fails closed.
 await assert.rejects(net(receiptV2(id,{from:who(4),type:"transfer",checkpoint_covered:true})).lookup(id),/ESCROW_RECEIPT_BINDING/);
 // 401 and 503 on the primary chain receipt still fall through to /api/receipt.
 paths.length=0;
 assert.equal((await net(receiptV2(id),"auth").lookup(id))?.valid,true);
 assert.ok(paths.includes(`/api/receipt/${id}`));
 paths.length=0;
 assert.equal((await net(receiptV2(id),"http").lookup(id))?.valid,true);
 assert.ok(paths.includes(`/api/receipt/${id}`));
});

test("auto-sweep credits finalized matching open intents before reconciliation; paused & unsolicited surplus track watermark without dust DoS",async()=>{
 const f=issueFixture();f.net.autoDiscover=true;
 const r=await f.e.command(command(who(3),"auto-intent","intent",{amount:"2.000000"})) as any;
 const depId=f.net.add(depositBody(3,policy.wallet,"2.000000",r.intent),5,true);
 // Checkpoint closes before buyer calls detect: tick/reconcile sweeps the exact open intent instead of halting.
 await f.e.tick();
 assert.equal(f.e.state().halt,null);
 assert.equal(f.e.state().available[who(3)],"2000000");
 assert.equal(f.e.state().deposits[r.intent]!.tx,depId);
 // Buyer's subsequent detect confirms cleanly without double-crediting.
 const det=await f.e.command(command(who(3),"auto-detect","detect",{intent:r.intent,txid:depId})) as any;
 assert.deepEqual(det,{ok:true,alreadyCredited:true});
 assert.equal(f.e.state().available[who(3)],"2000000");
 assert.equal(f.e.state().assets,"2000000");
 // Buyer can immediately issue a domain using the auto-credited funds.
 const issued=await f.e.command(command(who(3),"auto-issue","issue",{name:"sweptname",amount:"2.000000",registration:registration(3,"sweptname")})) as any;
 assert.equal(issued.issued,"sweptname");assert.equal(f.issued.sweptname,who(3));
 // Paused escrow never auto-sweeps open intents, records surplus watermark without halting or spamming journal,
 // and auto-sweeps cleanly once unpaused.
 const rPaused=await f.e.command(command(who(4),"paused-intent","intent",{amount:"1.000000"})) as any;
 await f.e.pause(true);
 const seqWhilePaused=f.e.state().sequence;
 f.net.add(depositBody(4,policy.wallet,"1.000000",rPaused.intent),5,true);
 await f.e.reconcile();
 assert.equal(f.e.state().halt,null,"paused deposit surplus does not halt escrow");
 assert.equal(f.e.state().sequence,seqWhilePaused,"surplus tracking consumes 0 journal entries");
 assert.equal(f.e.state().deposits[rPaused.intent]!.tx,null,"paused deposit is not auto-credited");
 await f.e.pause(false);
 await f.e.reconcile();
 assert.equal(f.e.state().halt,null);
 assert.equal(f.e.state().available[who(4)],"1000000","unpaused reconcile sweeps the deposit and lowers watermark");
 // Unsolicited deposit (wrong memo / no open intent) on open escrow tracks surplus watermark without DoS-halting,
 // while any unexplained drop in that surplus immediately halts with ASSET_LIABILITY_MISMATCH.
 const g=fixture();g.net.autoDiscover=true;
 await g.e.pause(false);
 const gRows=g.journal.rows.length;
 g.net.add(depositBody(4,policy.wallet,"1.000000","0".repeat(64)),5,true);
 await g.e.reconcile();
 assert.equal(g.e.state().halt,null);
 assert.equal(g.journal.rows.length,gRows);
 assert.equal((await g.e.uncreditedIncoming() as any).surplus.unexplainedMicros,"1000000");
 g.net.mismatch=-1n;
 await assert.rejects(g.e.reconcile(),/MISMATCH/);
 assert.equal(g.e.state().halt,"ASSET_LIABILITY_MISMATCH");
});

test("outbid instant available credit, multi-auction holding, chunked withdrawal & adversarial theft/abuse guards",async()=>{
 // Tight perTx (6 POA) proves balances > perTx after outbid still reserve full chunked withdrawal capacity.
 const tight={...policy,perTx:"6.000000",daily:"100.000000"};
 const f=fixture(()=>{},tight);
 await fund(f,3,"6.000000","a1",1);
 await fund(f,3,"4.000000","a2",2); // who(3) holds 10 POA (> perTx 6 POA)
 await fund(f,4,"6.000000","b1");
 await fund(f,5,"6.000000","c1");
 const o1=await f.e.command(command(who(2),"open-a","open",{name:"alpha",reserve:"1.000000"})) as any;
 const o2=await f.e.command(command(who(2),"open-b","open",{name:"beta",reserve:"1.000000"})) as any;

 // Alice bids 4 POA on alpha and 4 POA on beta -> 2 POA available, 8 POA locked.
 await f.e.command(command(who(3),"bid-a1","bid",{auction:o1.auction,amount:"4.000000"}));
 await f.e.command(command(who(3),"bid-b1","bid",{auction:o2.auction,amount:"4.000000"}));
 assert.equal(f.e.state().available[who(3)],"2000000");

 // Adversarial checks while leading:
 // 1. Cannot withdraw locked bid funds.
 await assert.rejects(f.e.command(command(who(3),"steal-locked","withdraw",{amount:"2.000001"})),/ESCROW_INSUFFICIENT_FUNDS/);
 // 2. Cannot withdraw > perTx in one chunk.
 await assert.rejects(f.e.command(command(who(3),"over-pertx","withdraw",{amount:"6.000001"})),/ESCROW_PAYOUT_LIMIT/);
 // 3. Cannot redirect withdrawal to another address.
 await assert.rejects(f.e.command(command(who(3),"redir","withdraw",{amount:"1.000000",to:who(4)})),/SCHEMA/);
 // 4. Cannot self-raise or self-bid to manufacture available balance.
 await assert.rejects(f.e.command(command(who(3),"self-raise","bid",{auction:o1.auction,amount:"5.000000"})),/ESCROW_SELF_RAISE/);
 await assert.rejects(f.e.command(command(who(2),"self-bid","bid",{auction:o1.auction,amount:"5.000000"})),/ESCROW_SELF_SALE/);
 // 5. Zero/negative/invalid amounts rejected.
 for(const bad of ["0.000000","-1.000000","1.0000001"])
  await assert.rejects(f.e.command(command(who(3),"bad-"+bad,"withdraw",{amount:bad})));

 // Bob outbids Alice on alpha (5 POA) -> Alice immediately gets 4 POA back (2 -> 6 POA available) with 0 payouts.
 await f.e.command(command(who(4),"bid-a2","bid",{auction:o1.auction,amount:"5.000000"}));
 assert.equal(f.e.state().available[who(3)],"6000000");
 assert.equal(f.e.state().available[who(4)],"1000000");
 assert.equal(Object.keys(f.e.state().payments).length,0);

 // Alice instantly re-bids 6 POA on alpha using returned balance -> Bob immediately gets 5 POA back (1 -> 6 POA available).
 await f.e.command(command(who(3),"bid-a3","bid",{auction:o1.auction,amount:"6.000000"}));
 assert.equal(f.e.state().available[who(3)],"0");
 assert.equal(f.e.state().available[who(4)],"6000000");

 // Carol outbids Alice on beta (5 POA) -> Alice immediately gets 4 POA back.
 await f.e.command(command(who(5),"bid-b2","bid",{auction:o2.auction,amount:"5.000000"}));
 assert.equal(f.e.state().available[who(3)],"4000000");

 // Cancel both auctions and let everyone withdraw every remaining micro cleanly to assets === "0".
 await f.e.command(command(who(2),"c1","cancel",{auction:o1.auction})); // refunds Alice's 6 POA on alpha
 await f.e.command(command(who(2),"c2","cancel",{auction:o2.auction})); // refunds Carol's 5 POA on beta
 await f.e.command(command(who(3),"w-alice","withdraw",{amount:"4.000000"}));
 await f.e.command(command(who(4),"w-bob","withdraw",{amount:"6.000000"}));
 await f.e.command(command(who(5),"w-carol","withdraw",{amount:"1.000000"}));
 for(let i=0;i<15;i++)await f.e.tick();
 assert.equal(f.e.state().assets,"0");
 assert.equal(f.e.state().available[who(3)],"0");
 assert.equal(f.e.state().available[who(4)],"0");
 assert.equal(f.e.state().available[who(5)],"0");
 // Every outgoing transfer paid ONLY the exact original depositor.
 const paidByAddr=new Map<string,bigint>();
 for(const tx of f.net.submitted)paidByAddr.set(tx.to,(paidByAddr.get(tx.to)??0n)+micros(tx.amount));
 assert.equal(paidByAddr.get(who(3)),10000000n);
 assert.equal(paidByAddr.get(who(4)),6000000n);
 assert.equal(paidByAddr.get(who(5)),6000000n);
 assert.deepEqual(replay(f.journal.rows,tight),f.e.state());
 invariant(f.e.state());
});

test("randomized multi-bidder multi-auction property test: deposits, outbids, instant re-bids & withdrawals conserve assets = liabilities",async()=>{
 const actors=[3,4,5] as const;
 let ops=0;
 for(let run=0;run<12;run++){
  const f=fixture();
  const avail=new Map<string,bigint>([[who(3),0n],[who(4),0n],[who(5),0n]]);
  let totalAssets=0n;
  for(const n of actors){
   await fund(f,n,"20.000000",`init-${n}`);
   avail.set(who(n),20000000n);
   totalAssets+=20000000n;
  }
  const o1=await f.e.command(command(who(2),"o1","open",{name:"n1",reserve:"1.000000"})) as any;
  const o2=await f.e.command(command(who(2),"o2","open",{name:"n2",reserve:"1.000000"})) as any;
  const high=new Map<string,{payer:string;amount:bigint}|null>([[o1.auction,null],[o2.auction,null]]);
  let rng=(run+1)*2654435761>>>0;
  const nextRand=()=>{rng=(rng*1664525+1013904223)>>>0;return rng;};
  for(let step=0;step<25;step++){
   const actorIdx=actors[nextRand()%actors.length]!;
   const actor=who(actorIdx);
   const mode=nextRand()%3;
   if(mode<2){
    const aucId=mode===0?o1.auction:o2.auction;
    const cur=high.get(aucId);
    const minBid=cur?(cur.amount*11n)/10n+1n:1000000n;
    const bidAmt=minBid+BigInt(nextRand()%200000);
    const canBid=cur?.payer!==actor&&avail.get(actor)!>=bidAmt&&bidAmt<=micros(policy.perTx);
    const cmd=command(actor,`b-${step}`,"bid",{auction:aucId,amount:decimal(bidAmt)});
    if(canBid){
     await f.e.command(cmd);
     avail.set(actor,avail.get(actor)!-bidAmt);
     if(cur)avail.set(cur.payer,avail.get(cur.payer)!+cur.amount);
     high.set(aucId,{payer:actor,amount:bidAmt});
     // Idempotent replay of exact same bid must not double-debit or double-credit.
     await f.e.command(cmd);
    } else {
     await assert.rejects(f.e.command(cmd));
    }
   } else {
    const amt=BigInt((nextRand()%3000000)+1);
    const cmd=command(actor,`w-${step}`,"withdraw",{amount:decimal(amt)});
    if(avail.get(actor)!>=amt){
     await f.e.command(cmd);
     avail.set(actor,avail.get(actor)!-amt);
     await f.e.command(cmd); // idempotent replay
    } else {
     await assert.rejects(f.e.command(cmd));
    }
   }
   const st=f.e.state();
   invariant(st);
   for(const n of actors)assert.equal(BigInt(st.available[who(n)]??"0"),avail.get(who(n))!);
   assert.equal(BigInt(st.assets),totalAssets);
   ops++;
  }
  await f.e.command(command(who(2),"cancel-1","cancel",{auction:o1.auction}));
  await f.e.command(command(who(2),"cancel-2","cancel",{auction:o2.auction}));
  for(const n of actors){
   const rem=avail.get(who(n))!;
   if(rem>0n)await f.e.command(command(who(n),`drain-${n}`,"withdraw",{amount:decimal(rem)}));
  }
  for(let i=0;i<80;i++){if(f.e.state().assets==="0")break;await f.e.tick();}
  assert.equal(f.e.state().assets,"0");
  assert.deepEqual(replay(f.journal.rows,policy),f.e.state());
 }
 assert.equal(ops,300);
});

test("per-domain escrowPacketBlocked scopes locks to reserved domains & emoji classes, allows unrelated domains, and protects settling seller nonces",async()=>{
 const journal=new MemoryJournal(policy),net=new MockNetwork();
 const engine=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>Math.floor(net.now/1000)});
 // Mint three root domains: who(2) owns "👩‍🦰" and "star"; who(3) owns "other".
 const issueFor=(ownerIdx:number,name:string,price:string,tag:string)=>{
  const b={domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
   signer:who(ownerIdx),coSigners:[],requestId:`issue-${tag}`,nonce:engine.nextNonce(who(ownerIdx)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"issueFromTreasury",
   params:{name,asset:"POA",price,expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}};
  return signBody(b,[key(ownerIdx)]);
 };
 for(const [ownerIdx,name,price,tag] of [[2,"👩‍🦰",poaNewNamePriceMicros("premium"),"emoji"],[2,"star",poaNewNamePriceMicros("standard"),"star"],[3,"other",poaNewNamePriceMicros("standard"),"other"]] as const)
  assert.equal(engine.submitEscrowIssue(issueFor(ownerIdx,name,price,tag)).status,"succeeded");
 // who(3) also owns a child "sub.👩‍🦰" under who(2)'s "👩‍🦰" (via subname issuance).
 assert.equal(engine.submitEscrowIssue(subRegistration(engine,3,"sub.👩‍🦰","1000000",{requestId:"sub-emoji-child"})).status,"succeeded");
 const e=new Escrow(journal,net,signer(),registryTitles(engine),policy,()=>net.now,()=>true,()=>{},()=>true,()=>true);
 await e.pause(false);
 await fund({e,net} as any,3,"150.000000","b3");
 await fund({e,net} as any,4,"150.000000","b4");

 const signAction=(actorIdx:number,action:string,params:Record<string,unknown>,co:number[]=[],req="req")=>{
  const b={domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
   signer:who(actorIdx),coSigners:co.map(x=>who(x)).sort(),requestId:`${req}-${actorIdx}-${action}`,nonce:engine.nextNonce(who(actorIdx)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action,params};
  return signBody(b,[key(actorIdx),...co.map(x=>key(x))]);
 };
 const deedOf=(name:string)=>engine.snapshot().deeds[engine.snapshot().names[name]!.activeId!]!;

 // Nothing in escrow yet -> nothing blocked.
 assert.equal(escrowPacketBlocked(e.state(),engine,{}),false);

 // who(2) opens POA auction for "👩‍🦰" (OPEN).
 const opened=await e.command(command(who(2),"open-emoji","open",{name:"👩‍🦰",reserve:"100.000000"})) as any;
 const dEmoji=deedOf("👩‍🦰"),dStar=deedOf("star"),dOther=deedOf("other"),dSub=deedOf("sub.👩‍🦰");

 // 1. Unrelated domains stay 100% UNBLOCKED while "👩‍🦰" is OPEN!
 const metaOther=signAction(3,"setMetadata",{name:"other",expectedDeedId:dOther.id,expectedVersion:dOther.version,metadata:buildMetadataWitness("other",{kind:"permanent"},null,"Updated other")});
 const metaStar=signAction(2,"setMetadata",{name:"star",expectedDeedId:dStar.id,expectedVersion:dStar.version,metadata:buildMetadataWitness("star",{kind:"permanent"},null,"Updated star")});
 const metaSub=signAction(3,"setMetadata",{name:"sub.👩‍🦰",expectedDeedId:dSub.id,expectedVersion:dSub.version,metadata:buildMetadataWitness("sub.👩‍🦰",{kind:"permanent"},dEmoji.id,"Updated sub")});
 assert.equal(escrowPacketBlocked(e.state(),engine,metaOther),false);
 assert.equal(escrowPacketBlocked(e.state(),engine,metaStar),false);
 assert.equal(escrowPacketBlocked(e.state(),engine,metaSub),false);
 assert.equal(engine.submit(metaOther).status,"succeeded");
 assert.equal(engine.submit(metaStar).status,"succeeded");

 // 2. Reserved domain "👩‍🦰", prefixed "poa:👩‍🦰", skin-tone variant "👩🏿‍🦰", deedId, createChildOffer, and parent-mutating revokeChild are ALL BLOCKED!
 assert.equal(escrowPacketBlocked(e.state(),engine,signAction(2,"setMetadata",{name:"👩‍🦰",expectedDeedId:dEmoji.id,expectedVersion:dEmoji.version,metadata:buildMetadataWitness("👩‍🦰")})),true);
 assert.equal(escrowPacketBlocked(e.state(),engine,signAction(2,"transfer",{name:"poa:👩‍🦰",expectedDeedId:dEmoji.id,expectedVersion:dEmoji.version,recipient:who(4)})),true);
 assert.equal(escrowPacketBlocked(e.state(),engine,signAction(4,"announceAuction",{name:"👩🏿‍🦰",asset:"POA",reserve:"1000",openAt:0,expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness("👩🏿‍🦰")})),true);
 assert.equal(escrowPacketBlocked(e.state(),engine,signAction(2,"createChildOffer",{parent:"👩‍🦰",parentDeedId:dEmoji.id,expectedOwnerVersion:dEmoji.ownerVersion,asset:"POA",price:"10",validUntil:2000000000,rights:{kind:"permanent"},labels:null,maxUses:1})),true);
 assert.equal(escrowPacketBlocked(e.state(),engine,signAction(3,"revokeChild",{name:"sub.👩‍🦰",expectedDeedId:dSub.id,expectedVersion:dSub.version,parentOwnerVersion:dEmoji.ownerVersion},[2])),true);
 // Malformed / empty packets fail closed while any auction is reserved.
 assert.equal(escrowPacketBlocked(e.state(),engine,{}),true);
 assert.equal(escrowPacketBlocked(e.state(),engine,null),true);
 // Escrow list-sub on the auctioned root is also refused.
 await assert.rejects(e.command(command(who(2),"sub-on-open","list-sub",{parent:"👩‍🦰",price:"100.000000"})),/ESCROW_TITLE_RESERVED/);

 // 3. Bid, close, and enter SETTLING -> seller who(2)'s nonce is now pinned, so ALL writes by who(2) (even on "star"!) are BLOCKED,
 //    while unrelated holder who(3) writing to "other" remains UNBLOCKED!
 await e.command(command(who(3),"bid-emoji","bid",{auction:opened.auction,amount:"100.000000"}));
 net.now+=86400001;
 const transferPacket=signAction(2,"transfer",{name:"👩‍🦰",expectedDeedId:dEmoji.id,expectedVersion:dEmoji.version,recipient:who(3)},[],"handover");
 await e.command(command(who(2),"settle-emoji","settle",{auction:opened.auction,transfer:transferPacket}));
 assert.equal(e.state().auctions[opened.auction]!.status,"SETTLING");

 const dStar2=deedOf("star"),dOther2=deedOf("other");
 const sellerStarWrite=signAction(2,"setMetadata",{name:"star",expectedDeedId:dStar2.id,expectedVersion:dStar2.version,metadata:buildMetadataWitness("star",{kind:"permanent"},null,"Nonce attack")},[],"settle-star");
 const otherWrite=signAction(3,"setMetadata",{name:"other",expectedDeedId:dOther2.id,expectedVersion:dOther2.version,metadata:buildMetadataWitness("other",{kind:"permanent"},null,"Unrelated during settle")},[],"settle-other");
 assert.equal(escrowPacketBlocked(e.state(),engine,sellerStarWrite),true,"settling seller cannot burn handover nonce via unrelated domain");
 assert.equal(escrowPacketBlocked(e.state(),engine,otherWrite),false,"unrelated holder remains unblocked during another seller's settlement");
 assert.equal(engine.submit(otherWrite).status,"succeeded");
 // Settling seller also cannot open a second concurrent settle or escrow issue that would burn their registry nonce.
 await fund({e,net} as any,2,"100.000000","b2");
 await assert.rejects(e.command(command(who(2),"issue-during-settle","issue",{name:"nonceburn",amount:"100.000000",registration:issueFor(2,"nonceburn",poaNewNamePriceMicros("standard"),"nonceburn")})),/ESCROW_TITLE_RESERVED/);

 // 4. Finish payout ticks -> handover commits cleanly (nonce intact!) and all locks release.
 for(let i=0;i<6;i++)await e.tick();
 assert.equal(e.state().auctions[opened.auction]!.status,"COMPLETE");
 assert.equal(owner(engine,"👩‍🦰"),who(3));
 assert.equal(escrowPacketBlocked(e.state(),engine,sellerStarWrite),false);
});

test("multi-auction seller handover protection, active-settlement payout priority, and single-payout Treasury settle",async()=>{
 const journal=new MemoryJournal(policy),net=new MockNetwork();
 const refEngine=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>Math.floor(net.now/1000)});
 const owners:Record<string,string>={a1:who(2),a2:who(2),a3:who(2),t1:who(5)};
 let failTitleFor:string|null=null;
 const titles={
  terms:(name:string,seller:string)=>{if(owners[name]!==seller)throw Error("ESCROW_TITLE");return {reserve:"1.000000",window:1000,quiet:1000};},
  validate:(p:any,name:string,seller:string,buyer:string)=>{
   if(failTitleFor===name)throw Error("ESCROW_TITLE_NOT_READY");
   if(!(p.body.params.name===name&&p.body.signer===seller&&p.body.params.recipient===buyer&&owners[name]===seller))throw Error("ESCROW_TITLE_NOT_READY");
  },
  commit:(p:any)=>{owners[p.body.params.name]=p.body.params.recipient;},
  issueTerms:()=>({price:"100000000"}),
  validateIssue:()=>{},
  issue:()=>{},
 };
 const e=new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true,undefined,()=>true);
 await e.pause(false);
 const f={e,journal,net};
 await fund(f as any,3,"300.000000","b3");
 await fund(f as any,4,"50.000000","b4");
 const xfer=(sellerIdx:number,name:string,buyerIdx:number,reqId:string)=>signBody({
  domain:"poa-domains.local.intent.v1",revision:refEngine.config.revision,chainId:CHAIN,genesisHash:refEngine.config.genesisHash,
  registryId:refEngine.registryId,policyHash:refEngine.policyHash,normalizationHash:refEngine.config.normalizationHash,
  signer:who(sellerIdx),coSigners:[],requestId:reqId,nonce:0,notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"transfer",params:{name,expectedDeedId:"0".repeat(64),expectedVersion:1,recipient:who(buyerIdx)},
 },[key(sellerIdx)]);

 // Queue an already-delivered issue payout ("issue-..." sorts alphabetically before "seller-...").
 const reg=signBody({
  domain:"poa-domains.local.intent.v1",revision:refEngine.config.revision,chainId:CHAIN,genesisHash:refEngine.config.genesisHash,
  registryId:refEngine.registryId,policyHash:refEngine.policyHash,normalizationHash:refEngine.config.normalizationHash,
  signer:who(3),coSigners:[],requestId:"issue-fresh",nonce:0,notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"issueFromTreasury",
  params:{name:"fresh1",asset:"POA",price:"100000000",expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness("fresh1",{kind:"permanent"},null,"Fresh")},
 },[key(3)]);
 const issued=await e.command(command(who(3),"issue-1","issue",{name:"fresh1",amount:"100.000000",registration:reg})) as any;

 // Seller who(2) opens three auctions (a1, a2, a3) that all get bids and close together.
 const o1=await e.command(command(who(2),"o1","open",{name:"a1",reserve:"1.000000"})) as any;
 const o2=await e.command(command(who(2),"o2","open",{name:"a2",reserve:"1.000000"})) as any;
 const o3=await e.command(command(who(2),"o3","open",{name:"a3",reserve:"1.000000"})) as any;
 await e.command(command(who(3),"bid-a1","bid",{auction:o1.auction,amount:"10.000000"}));
 await e.command(command(who(3),"bid-a2","bid",{auction:o2.auction,amount:"10.000000"}));
 await e.command(command(who(4),"bid-a3","bid",{auction:o3.auction,amount:"10.000000"}));
 net.now+=1001; // all three closed

 // Seller starts settling a1; cannot settle a2 concurrently, and a2/a3 must NOT expire while a1 is SETTLING.
 await e.command(command(who(2),"settle-a1","settle",{auction:o1.auction,transfer:xfer(2,"a1",3,"x-a1")}));
 await assert.rejects(e.command(command(who(2),"settle-a2-early","settle",{auction:o2.auction,transfer:xfer(2,"a2",3,"x-a2")})),/ESCROW_TITLE_RESERVED/);
 net.now+=2500; // well past original closes + quiet for a2 and a3
 await assert.rejects(e.command(command(who(4),"snipe-a2","expire",{auction:o2.auction})),/ESCROW_CANCEL_NOT_ALLOWED/);

 // First tick must prioritize a1's active SETTLING seller payout ahead of the earlier "issue-..." payout,
 // AND must NOT auto-expire a2 or a3 while a1 is SETTLING.
 await e.tick();
 assert.equal(e.state().auctions[o2.auction]!.status,"OPEN");
 assert.equal(e.state().auctions[o3.auction]!.status,"OPEN");
 assert.equal(e.state().payments[`seller-${o1.auction}`]!.status,"UNKNOWN");
 assert.equal(e.state().payments[issued.payment]!.status,"READY","issue payout waits behind active SETTLING handover");

 // Finish a1 -> title commits AND a2/a3 receive a fresh handoverUntil grace window so an immediate tick/expire never cancels them!
 await e.tick(); // seller final + fee unknown
 await e.tick(); // fee final + a1 COMPLETE + extends a2/a3 handoverUntil
 assert.equal(e.state().auctions[o1.auction]!.status,"COMPLETE");
 assert.equal(owners.a1,who(3));
 assert.equal(e.state().auctions[o2.auction]!.status,"OPEN");
 assert.equal(e.state().auctions[o3.auction]!.status,"OPEN");
 assert.ok((e.state().auctions[o2.auction]!.handoverUntil??0)>=net.now+1000);
 await assert.rejects(e.command(command(who(4),"snipe-a2-after","expire",{auction:o2.auction})),/ESCROW_CANCEL_NOT_ALLOWED/);

 // Seller settles a2 via repair-title path (simulate expired consent -> TITLE_PENDING -> repair-title -> COMPLETE),
 // verifying repair-title also extends a3's handoverUntil!
 await e.command(command(who(2),"settle-a2","settle",{auction:o2.auction,transfer:xfer(2,"a2",3,"x-a2")}));
 failTitleFor="a2";
 for(let i=0;i<5;i++)await e.tick();
 assert.equal(e.state().settlements[o2.auction]!.status,"TITLE_PENDING");
 net.now+=2500;
 await e.tick(); // a3 still protected while a2 is SETTLING (TITLE_PENDING)
 assert.equal(e.state().auctions[o3.auction]!.status,"OPEN");
 failTitleFor=null;
 await e.command(command(who(2),"repair-a2","repair-title",{auction:o2.auction,transfer:xfer(2,"a2",3,"x-a2-repair")}));
 assert.equal(e.state().auctions[o2.auction]!.status,"COMPLETE");
 assert.equal(owners.a2,who(3));
 assert.ok((e.state().auctions[o3.auction]!.handoverUntil??0)>=net.now+1000);

 // If seller genuinely abandons a3 past its extended handoverUntil with no SETTLING auction, a3 auto-expires cleanly.
 net.now+=1500;
 await e.tick();
 assert.equal(e.state().auctions[o3.auction]!.status,"CANCELLED");
 assert.ok(e.state().payments[`cancel-${o3.auction}`]);

 // Treasury-owned auction (seller === policy.treasury) collapses seller + fee into ONE single treasury payout.
 const ot=await e.command(command(who(5),"ot1","open",{name:"t1",reserve:"5.000000"})) as any;
 await e.command(command(who(3),"bid-t1","bid",{auction:ot.auction,amount:"20.000000"}));
 net.now+=1001;
 assert.equal(e.hasActiveWork(who(5)),true);
 await e.command(command(who(5),"settle-t1","settle",{auction:ot.auction,transfer:xfer(5,"t1",3,"x-t1")}));
 const tSettlement=e.state().settlements[ot.auction]!;
 assert.deepEqual(tSettlement.payments,[`seller-${ot.auction}`]);
 assert.equal(e.state().payments[`seller-${ot.auction}`]!.amount,"20000000");
 assert.equal(e.state().payments[`fee-${ot.auction}`],undefined);
 assert.equal(e.hasActiveWork(who(5)),true);
 for(let i=0;i<5;i++)await e.tick();
 assert.equal(e.state().auctions[ot.auction]!.status,"COMPLETE");
 assert.equal(owners.t1,who(3));
 assert.equal(e.hasActiveWork(who(5)),false);
 await e.pause(true);
 assert.equal(e.hasActiveWork(who(5)),false);
 invariant(e.state());
});

test("cut() reuses cut status and receipt, batches uncached txs, caches verified checkpoint coverage, and clears cache on rollback",async()=>{
 let now=NOW_V2,height=20;
 const W=policy.wallet;
 const coveredBodies=Array.from({length:12},(_,i)=>signedV2(3,W,"1.000000",`poadomains:hist-${i}`,i+1,CUTOFF_V2-100-i));
 const openBody=signedV2(3,W,"2.000000","poadomains:open-win",99,CUTOFF_V2+30);
 const allIds=[...coveredBodies.map(txid),txid(openBody)];
 const bodyMap=new Map<string,any>([...coveredBodies,openBody].map(b=>[txid(b),b]));
 const counts={status:0,tx:0,receipt:0};
 const persisted=new Map<string,number>();
 const cacheStore={
  get:(wallet:string,ids:readonly string[])=>{const m=new Map<string,number>();for(const id of ids){const v=persisted.get(`${wallet}:${id}`);if(v!==undefined)m.set(id,v);}return m;},
  set:(wallet:string,entries:readonly [string,number][])=>{for(const [id,h] of entries)persisted.set(`${wallet}:${id}`,h);},
  clear:()=>{persisted.clear();},
 };
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;
  if(p===`/chain/${CHAIN}/api/status`){counts.status++;return Response.json({K:5,chain_id:CHAIN,checkpoint:{height,cutoff_ts:CUTOFF_V2},as_of:new Date(now).toISOString(),stale:false,state_root:root});}
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json({chain_id:CHAIN,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256});
  if(p===`/api/explorer/address/${W}`)return Response.json({address:W,balance:"12.000000",balance_as_of:{checkpoint_height:height},txs:[]});
  if(p.startsWith("/api/explorer/tx/")){
   counts.tx++;const id=p.slice("/api/explorer/tx/".length);const b=bodyMap.get(id);
   return Response.json({id,type:"transfer",from_addr:b.from,to_addr:b.to,amount:b.amount,ts:b.ts,memo:b.memo,atts:5,final:1,body:b,checkpoint_height:height});
  }
  if(p.startsWith(`/chain/${CHAIN}/api/receipt/`)){
   counts.receipt++;const id=p.slice(`/chain/${CHAIN}/api/receipt/`.length);const b=bodyMap.get(id);
   const isOpen=id===txid(openBody);
   return Response.json({txid:id,status:"included",from:b.from,type:"transfer",valid_in_open_window:isOpen,checkpoint_covered:!isOpen});
  }
  return Response.json(null,{status:404});
 }) as typeof fetch;

 const n1=new PoaHttpNetwork(()=>false,request,undefined,()=>now,undefined,cacheStore);
 const s1=await n1.status();
 counts.status=0;counts.tx=0;counts.receipt=0;
 const cut1=await n1.cut(W,allIds,s1);
 assert.equal(cut1.covered.length,12);
 assert.equal(counts.status,1,"cut() must not call status() inside per-tx observe() loop");
 assert.equal(counts.tx,13,"first cut observes all 13 txs once");
 assert.equal(counts.receipt,13,"open-window legacy tx must reuse seen.receipt, not re-fetch receipt");
 assert.equal(persisted.size,12,"all 12 checkpoint-covered txs persisted to cache");

 // Cold-restarted network instance backed by the same SQLite cache skips all 12 covered txs.
 const n2=new PoaHttpNetwork(()=>false,request,undefined,()=>now,undefined,cacheStore);
 height=21;
 const s2=await n2.status();
 counts.status=0;counts.tx=0;counts.receipt=0;
 const cut2=await n2.cut(W,allIds,s2);
 assert.equal(cut2.covered.length,12);
 assert.equal(counts.tx,1,"warm cut only fetches the 1 open-window tx");
 assert.equal(counts.receipt,1,"warm cut only fetches receipt for the 1 open-window tx");
 assert.equal(counts.status,1);

 // Checkpoint rollback clears the coverage cache and fails closed.
 height=19;
 await assert.rejects(n2.status(),/ESCROW_CHECKPOINT_ROLLBACK/);
 assert.equal(persisted.size,0,"checkpoint rollback clears persisted coverage cache");
});

test("primary status timeout skips hung primary during cooldown and re-probes after expiry",async()=>{
 let now=NOW_V2,primaryHung=true;
 const primaryHits:number[]=[],fallbackHits:number[]=[];
 const liveFresh=()=>({network:"PoA prototype",K:5,txs:5600,final:4800,invalid:0,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:100,state_root:root});
 const facts={chain_id:CHAIN,open_epoch:128,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}};
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;
  if(p===`/chain/${CHAIN}/api/status`){primaryHits.push(now);if(primaryHung)throw new DOMException("hung","TimeoutError");return Response.json({...liveFresh(),chain_id:CHAIN});}
  if(p==="/api/status"){fallbackHits.push(now);return Response.json(liveFresh());}
  return Response.json(facts);
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
 // 1st call probes primary (times out), falls back to /api/status, enters 5-minute cooldown.
 await net.status();
 assert.equal(primaryHits.length,1);assert.equal(fallbackHits.length,1);
 // Subsequent calls within cooldown skip hung primary completely.
 now+=30_000;await net.status();
 now+=60_000;await net.status();
 assert.equal(primaryHits.length,1,"hung primary is skipped during cooldown");
 assert.equal(fallbackHits.length,3);
 // After 5-minute cooldown expires, primary is probed again and recovers cleanly.
 primaryHung=false;now+=300_000;
 await net.status();
 assert.equal(primaryHits.length,2,"primary re-probed after cooldown");
 now+=10_000;await net.status();
 assert.equal(primaryHits.length,3,"recovered primary stays active");
});

test("primary status HTTP 503 enters cooldown even when fallback is stale, avoids log spam, and re-probes after expiry",async()=>{
 let now=NOW_V2,primary503=true,fallbackStale=true,fallback503=false;
 const primaryHits:number[]=[],fallbackHits:number[]=[];
 const liveStatus=()=>({network:"PoA prototype",K:5,txs:5600,final:4800,invalid:0,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:100,state_root:root,...(fallbackStale?{stale:true,stale_age_s:600}:{})});
 const facts={chain_id:CHAIN,open_epoch:128,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}};
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;
  if(p===`/chain/${CHAIN}/api/status`){primaryHits.push(now);if(primary503)return Response.json({error:"warming",retry_after_seconds:15},{status:503});return Response.json({...liveStatus(),chain_id:CHAIN,stale:false});}
  if(p==="/api/status"){fallbackHits.push(now);if(fallback503)return Response.json({error:"busy"},{status:503});return Response.json(liveStatus());}
  return Response.json(facts);
 }) as typeof fetch;

 const logs:string[]=[];
 const origErr=console.error;
 console.error=(...args:any[])=>{logs.push(args.join(" "));};
 try{
  const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
  // 1st call: primary returns 503, fallback answers stale -> throws ESCROW_STALE AND enters 5m cooldown with 1 cooldown log (no escrow-node-http spam).
  await assert.rejects(net.displayStatus(),/ESCROW_STALE/);
  assert.equal(primaryHits.length,1);assert.equal(fallbackHits.length,1);
  assert.equal(logs.filter(l=>l.includes("escrow-node-http")).length,0,"fallback-handled primary 503 must not spam escrow-node-http");
  assert.equal(logs.filter(l=>l.includes("escrow-primary-cooldown")).length,1,"cooldown entry logged once");
  // 2nd & 3rd calls during cooldown go straight to /api/status without touching the warming primary.
  now+=15_000;await assert.rejects(net.displayStatus(),/ESCROW_STALE/);
  fallbackStale=false;now+=15_000;await net.status();
  assert.equal(primaryHits.length,1,"warming 503 primary stays skipped during cooldown even after ESCROW_STALE");
  assert.equal(fallbackHits.length,3);
  // After 5m cooldown expires, primary is probed again and recovers cleanly.
  primary503=false;now+=300_000;
  await net.status();
  assert.equal(primaryHits.length,2,"primary re-probed after cooldown");
  // When BOTH routes return 503, escrow-node-http IS logged and ESCROW_NODE_HTTP is thrown.
  primary503=true;fallback503=true;now+=10_000;
  await assert.rejects(net.status(),/ESCROW_NODE_HTTP/);
  assert.ok(logs.some(l=>l.includes("escrow-node-http")),"total upstream HTTP failure still logs escrow-node-http");
 }finally{console.error=origErr;}
});

test("displayStatus hedges stalled primary status and network-facts at 3.5s, cools both down, and never blocks past 10s",async()=>{
 let now=NOW_V2;
 const hits:Record<string,number>={};
 const count=(p:string)=>{hits[p]=(hits[p]??0)+1;};
 const liveFresh=()=>({network:"PoA prototype",K:5,txs:5600,final:4800,invalid:0,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:100,state_root:root});
 const facts={chain_id:CHAIN,open_epoch:128,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}};
 let primarySlow=true;
 const request=(async(input:any,init?:RequestInit)=>{
  const p=new URL(String(input)).pathname;count(p);
  if(p===`/chain/${CHAIN}/api/status`||p===`/chain/${CHAIN}/api/network-facts`){
   if(primarySlow){
    await new Promise<void>((_,reject)=>{init?.signal?.addEventListener("abort",()=>reject(new DOMException("aborted","AbortError")),{once:true});});
   }
   return Response.json(p.endsWith("/status")?{...liveFresh(),chain_id:CHAIN}:facts);
  }
  if(p==="/api/status")return Response.json(liveFresh());
  if(p==="/api/network-facts")return Response.json(facts);
  return new Response(null,{status:404});
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
 // 1st display read: both stalled primary routes hedge at 3.5s -> fallbacks win fast (~3.5-4.5s, well under 10s) and enter 5m cooldown.
 const t0=Date.now();
 const s1=await net.displayStatus();
 const elapsed1=Date.now()-t0;
 assert.equal(s1.stale,false);
 assert.ok(elapsed1>=3400&&elapsed1<6000,`hedged fallback should resolve near 3.5s, got ${elapsed1}ms`);
 assert.equal(hits[`/chain/${CHAIN}/api/status`],1);
 assert.equal(hits[`/chain/${CHAIN}/api/network-facts`],1);
 assert.equal(hits["/api/status"],1);
 assert.equal(hits["/api/network-facts"],1);

 // 2nd display read during cooldown skips both stalled primary routes completely and resolves immediately.
 now+=15_000;
 const t1=Date.now();
 const s2=await net.displayStatus();
 const elapsed2=Date.now()-t1;
 assert.equal(s2.stale,false);
 assert.ok(elapsed2<1000,`cooled-down read should resolve fast, got ${elapsed2}ms`);
 assert.equal(hits[`/chain/${CHAIN}/api/status`],1,"stalled primary status skipped during cooldown");
 assert.equal(hits[`/chain/${CHAIN}/api/network-facts`],1,"stalled primary facts skipped during cooldown");
 assert.equal(hits["/api/status"],2);
 assert.equal(hits["/api/network-facts"],2);

 // After 5-minute cooldown expires, primary routes are re-probed and recover cleanly.
 primarySlow=false;now+=300_000;
 const s3=await net.displayStatus();
 assert.equal(s3.stale,false);
 assert.equal(hits[`/chain/${CHAIN}/api/status`],2,"primary status re-probed after cooldown");
 assert.equal(hits[`/chain/${CHAIN}/api/network-facts`],2,"primary facts re-probed after cooldown");
});

test("primary network-facts HTTP 503 cools down /chain/.../api/network-facts and recovers after expiry",async()=>{
 let now=NOW_V2,primaryFacts503=true;
 const hits:Record<string,number>={};
 const liveFresh=()=>({chain_id:CHAIN,network:"PoA prototype",K:5,txs:5600,final:4800,invalid:0,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:100,state_root:root});
 const facts={chain_id:CHAIN,open_epoch:128,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}};
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;hits[p]=(hits[p]??0)+1;
  if(p===`/chain/${CHAIN}/api/status`)return Response.json(liveFresh());
  if(p===`/chain/${CHAIN}/api/network-facts`)return primaryFacts503?Response.json({error:"warming"},{status:503}):Response.json(facts);
  if(p==="/api/network-facts")return Response.json(facts);
  return new Response(null,{status:404});
 }) as typeof fetch;
 const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
 await net.status();
 assert.equal(hits[`/chain/${CHAIN}/api/network-facts`],1);assert.equal(hits["/api/network-facts"],1);
 now+=30_000;await net.status();
 assert.equal(hits[`/chain/${CHAIN}/api/network-facts`],1,"503 primary facts skipped during cooldown");
 assert.equal(hits["/api/network-facts"],2);
 primaryFacts503=false;now+=300_000;await net.status();
 assert.equal(hits[`/chain/${CHAIN}/api/network-facts`],2,"primary facts re-probed after cooldown");
});

test("transport failures in cut/lookup/context map cleanly to ESCROW_NETWORK_HELD and bid only fetches status once before reconcile",async()=>{
 const f=fixture();await fund(f,3,"10.000000");
 const o=await f.e.command(command(who(2),"open-net","open",{name:"nettest",reserve:"1.000000"})) as any;

 // Count status() calls on a single bid: only 1 status() read before reconcileAt().
 let statusCalls=0;
 const origStatus=f.net.status.bind(f.net);
 f.net.status=async()=>{statusCalls++;return origStatus();};
 await f.e.command(command(who(3),"bid-once","bid",{auction:o.auction,amount:"2.000000"}));
 assert.equal(statusCalls,1,"bid must not run redundant duplicate fresh() calls before reconcileAt()");

 // Raw TimeoutError / TypeError / SyntaxError from cut() map to ESCROW_NETWORK_HELD (never unclassified DO abort).
 const origCut=f.net.cut.bind(f.net);
 for(const rawErr of [new DOMException("timeout","TimeoutError"),new TypeError("fetch failed"),new SyntaxError("Unexpected token <")]){
  f.net.cut=async()=>{throw rawErr;};
  await assert.rejects(f.e.command(command(who(4),"bid-fail","bid",{auction:o.auction,amount:"3.000000"})),/^Error: ESCROW_NETWORK_HELD$/);
 }
 f.net.cut=origCut;

 // Raw transport error from lookup() in detect maps to ESCROW_NETWORK_HELD.
 const r=await f.e.command(command(who(4),"i-net","intent",{amount:"1.000000"})) as any;
 const origLookup=f.net.lookup.bind(f.net);
 f.net.lookup=async()=>{throw new DOMException("timeout","TimeoutError");};
 await assert.rejects(f.e.command(command(who(4),"d-net","detect",{intent:r.intent,txid:"a".repeat(64)})),/^Error: ESCROW_NETWORK_HELD$/);
 f.net.lookup=origLookup;

 // Raw transport error from context() in tick() maps to ESCROW_NETWORK_HELD.
 await f.e.command(command(who(3),"w-net","withdraw",{amount:"1.000000"}));
 const origContext=f.net.context.bind(f.net);
 f.net.context=async()=>{throw new TypeError("socket hang up");};
 await assert.rejects(f.e.tick(),/^Error: ESCROW_NETWORK_HELD$/);
 f.net.context=origContext;
});

test("cut() persists verified checkpoint-covered batches incrementally, retries one transient 503, and never retries 401",async()=>{
 let now=1_800_000_120_000;
 const root="b".repeat(64);
 const bodies=Array.from({length:5},(_,i)=>depositBody(3,policy.wallet,"1.000000",`inc-${i}`,i+1));
 const ids=bodies.map(b=>txid(b));
 const bodyMap=new Map(ids.map((id,i)=>[id,bodies[i]!]));
 const txFetches=new Map<string,number>();
 let failBatch2=true;
 let transientOnce=true;
 let authFailId:string|null=null;
 const persisted=new Map<string,number>();
 const store:CoveredTxCache={
  get:(w,q)=>{const m=new Map<string,number>();for(const id of q){const h=persisted.get(`${w}:${id}`);if(h!==undefined)m.set(id,h);}return m;},
  set:(w,entries)=>{for(const [id,h] of entries)persisted.set(`${w}:${id}`,h);},
  clear:()=>{persisted.clear();},
 };
 const request=(async(input:any)=>{
  const p=new URL(typeof input==="string"?input:input.url).pathname;
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json({chain_id:CHAIN,engine_sha256:root,params_sha256:root,open_epoch:10});
  if(p===`/chain/${CHAIN}/api/status`||p==="/api/status")
   return Response.json({K:5,as_of:new Date(now).toISOString(),stale:false,checkpoint:{height:10,cutoff_ts:Math.floor(now/1000)-60},state_root:root,epochs_closed:10});
  if(p===`/api/explorer/address/${policy.wallet}`)
   return Response.json({address:policy.wallet,balance:"5.000000",balance_as_of:{checkpoint_height:10},txs:[]});
  if(p.startsWith("/api/explorer/tx/")){
   const id=p.slice("/api/explorer/tx/".length);
   txFetches.set(id,(txFetches.get(id)??0)+1);
   if(id===authFailId)return new Response("denied",{status:401});
   if(failBatch2&&id===ids[4])return new Response("upstream 503",{status:503});
   if(!failBatch2&&transientOnce&&id===ids[4]){transientOnce=false;return new Response("transient 503",{status:503});}
   const b=bodyMap.get(id)!;
   return Response.json({id,type:"transfer",from_addr:b.from,to_addr:b.to,amount:b.amount,memo:b.memo,body:b,atts:5,final:1,checkpointed:{height:10}});
  }
  if(p.startsWith(`/chain/${CHAIN}/api/explorer/tx/`)){
   const id=p.slice(`/chain/${CHAIN}/api/explorer/tx/`.length);
   if(id===authFailId)return new Response("denied",{status:401});
   return new Response("mirror 503",{status:503});
  }
  if(p.startsWith(`/chain/${CHAIN}/api/receipt/`)||p.startsWith("/api/receipt/")){
   const id=p.split("/").pop()!;
   return Response.json({txid:id,ts:1,status:"included",height:806});
  }
  return new Response("not found",{status:404});
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>now,undefined,store);
 const status=await net.status();
 // Batch 1 (ids 0..2) succeeds and persists immediately; batch 2 (ids 3..4) fails on id[4].
 await assert.rejects(net.cut(policy.wallet,ids,status),/ESCROW_NODE_HTTP/);
 for(const id of ids.slice(0,4))assert.equal(persisted.get(`${policy.wallet}:${id}`),10,"verified txs from completed/partial batches persist");
 assert.equal(persisted.has(`${policy.wallet}:${ids[4]}`),false,"failed tx is never cached");

 // Retry skips cached ids 0..3 and recovers from one transient 503 on id[4].
 failBatch2=false;
 txFetches.clear();
 const cut=await net.cut(policy.wallet,ids,status);
 assert.equal(cut.covered.length,5);
 for(const id of ids.slice(0,4))assert.equal(txFetches.get(id)??0,0,"already-cached tx must not be refetched");
 assert.equal(txFetches.get(ids[4]!),2,"one transient 503 retries once and succeeds");

 // 401 auth failure is never retried and fails closed.
 store.clear!();
 const net2=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>now,undefined,store);
 authFailId=ids[0]!;
 txFetches.clear();
 await assert.rejects(net2.cut(policy.wallet,[ids[0]!],status),/ESCROW_NODE_AUTH/);
 assert.equal(txFetches.get(ids[0]!),1,"401 auth failure must not retry");
});

test("receipt primary timeout/503 cools down /chain/.../api/receipt and re-probes after expiry",async()=>{
 let now=1_800_000_000_000;
 const root="c".repeat(64);
 const b1=depositBody(3,policy.wallet,"1.000000","rc-1",1),id1=txid(b1);
 const b2=depositBody(3,policy.wallet,"1.000000","rc-2",2),id2=txid(b2);
 const map=new Map([[id1,b1],[id2,b2]]);
 let primaryReceiptStatus:number|"timeout"=503;
 let primaryHits=0,fallbackHits=0;
 const request=(async(input:any)=>{
  const p=new URL(typeof input==="string"?input:input.url).pathname;
  if(p.startsWith("/api/explorer/tx/")){
   const id=p.slice("/api/explorer/tx/".length),b=map.get(id)!;
   return Response.json({id,type:"transfer",from_addr:b.from,to_addr:b.to,amount:b.amount,memo:b.memo,body:b,atts:5,final:1,checkpointed:{height:10}});
  }
  if(p.startsWith(`/chain/${CHAIN}/api/receipt/`)){
   primaryHits++;
   if(primaryReceiptStatus==="timeout")throw new DOMException("timed out","TimeoutError");
   if(primaryReceiptStatus!==200)return new Response("down",{status:primaryReceiptStatus});
   return Response.json({txid:p.split("/").pop(),ts:1,status:"included",height:806});
  }
  if(p.startsWith("/api/receipt/")){
   fallbackHits++;
   return Response.json({txid:p.split("/").pop(),ts:1,status:"included",height:806});
  }
  return new Response("not found",{status:404});
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>now);
 // First lookup hits failing primary -> falls back to /api/receipt and starts 5m cooldown.
 assert.equal((await net.lookup(id1))?.valid,true);
 assert.equal(primaryHits,1);assert.equal(fallbackHits,1);

 // During cooldown, lookup goes straight to /api/receipt without touching primary.
 now+=60_000;
 assert.equal((await net.lookup(id2))?.valid,true);
 assert.equal(primaryHits,1,"primary receipt skipped during cooldown");
 assert.equal(fallbackHits,2);

 // After cooldown expires, primary is re-probed and restored when healthy.
 primaryReceiptStatus=200;
 now+=300_000;
 assert.equal((await net.lookup(id1))?.valid,true);
 assert.equal(primaryHits,2,"primary receipt re-probed after cooldown");
});

test("readStatus accepts compacted-window live status where final > txs while rejecting negative counters",async()=>{
 const now=1_800_000_000_000,root="d".repeat(64);
 const makeNet=(statusBody:Record<string,unknown>)=>new PoaHttpNetwork(()=>false,(async(input:any)=>{
  const p=new URL(typeof input==="string"?input:input.url).pathname;
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json({chain_id:CHAIN,engine_sha256:root,params_sha256:root,open_epoch:128,economics:{K:5}});
  if(p===`/chain/${CHAIN}/api/status`||p==="/api/status")return Response.json(statusBody);
  return new Response("not found",{status:404});
 }) as typeof fetch,{engine:root,params:root},()=>now);

 // Exact compacted-window live shape observed on minepoa.com after checkpoint compaction.
 const ok=await makeNet({network:"PoA prototype",K:5,txs:1177,final:4285,invalid:0,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:1776874,state_root:root}).status();
 assert.equal(ok.height,1776874);
 assert.equal(ok.stale,false);

 // Negative counters still fail closed.
 await assert.rejects(makeNet({network:"PoA prototype",K:5,txs:-1,final:10,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:1776874,state_root:root}).status(),/INTEGER/);
 await assert.rejects(makeNet({network:"PoA prototype",K:5,txs:10,final:-1,epochs_closed:128,as_of:new Date(now-1000).toISOString(),checkpoint_height:1776874,state_root:root}).status(),/INTEGER/);
});

test("cut() caches verified open-window txs at the current height, clears on height advance, and reuses cutoff without snapshot",async()=>{
 let now=1_800_000_200_000;
 const root="e".repeat(64);
 const openBody=depositBody(3,policy.wallet,"1.000000","open-win",1); // ts = 1_800_000_000
 const openId=txid(openBody);
 let height=100, cutoff=1_799_999_900; // openBody.ts (1_800_000_000) > cutoff -> open window
 let primaryStatusUp=true;
 let txCalls=0, receiptCalls=0, snapshotCalls=0;
 const request=(async(input:any)=>{
  const p=new URL(typeof input==="string"?input:input.url).pathname;
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json({chain_id:CHAIN,engine_sha256:root,params_sha256:root,open_epoch:130,economics:{K:5}});
  if(p===`/chain/${CHAIN}/api/status`){
   if(!primaryStatusUp)throw new DOMException("timed out","TimeoutError");
   return Response.json({K:5,as_of:new Date(now).toISOString(),stale:false,checkpoint:{height,cutoff_ts:cutoff},state_root:root,epochs_closed:130});
  }
  if(p==="/api/status"){
   return Response.json({K:5,as_of:new Date(now).toISOString(),checkpoint_height:height,state_root:root,epochs_closed:130});
  }
  if(p==="/api/snapshot"||p===`/chain/${CHAIN}/api/snapshot`){
   snapshotCalls++;
   return Response.json({params:{chain_id:CHAIN},checkpoint:{height,cutoff:{ts:cutoff}}});
  }
  if(p===`/api/explorer/address/${policy.wallet}`){
   const bal=openBody.ts<cutoff?"1.000000":"0.000000";
   return Response.json({address:policy.wallet,balance:bal,balance_as_of:{checkpoint_height:height},txs:[]});
  }
  if(p===`/api/explorer/tx/${openId}`){
   txCalls++;
   const cp=openBody.ts<cutoff?{checkpointed:{height}}:{};
   return Response.json({id:openId,type:"transfer",from_addr:openBody.from,to_addr:openBody.to,amount:openBody.amount,memo:openBody.memo,body:openBody,atts:5,final:1,...cp});
  }
  if(p===`/chain/${CHAIN}/api/receipt/${openId}`||p===`/api/receipt/${openId}`){
   receiptCalls++;
   return Response.json({txid:openId,ts:1,status:"included",height:806});
  }
  return new Response("not found",{status:404});
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>now);
 const s1=await net.status();
 assert.equal(s1.cutoff,cutoff);

 // First cut at height 100 verifies openId is open-window (not covered).
 const c1=await net.cut(policy.wallet,[openId],s1);
 assert.deepEqual(c1.covered,[]);
 assert.equal(txCalls,1);assert.equal(receiptCalls,1);

 // Second cut at the SAME height 100 (even after /api/status fallback omits cutoff) skips re-fetching openId and never downloads /api/snapshot.
 primaryStatusUp=false;
 const s1Fallback=await net.status();
 assert.equal(s1Fallback.cutoff,cutoff,"reuses cached cutoff for same height when /api/status omits it");
 txCalls=0;receiptCalls=0;
 const c2=await net.cut(policy.wallet,[openId],s1Fallback);
 assert.deepEqual(c2.covered,[]);
 assert.equal(txCalls,0,"open-window tx not re-fetched at unchanged checkpoint height");
 assert.equal(receiptCalls,0);
 assert.equal(snapshotCalls,0,"never downloads multi-MB /api/snapshot when cutoff is already known for height");

 // Once checkpoint height advances to 101 (with cutoff past openBody.ts), openWindow cache clears and openId is re-checked and promoted to covered.
 primaryStatusUp=true;
 height=101;cutoff=1_800_000_100;
 now+=305_000;
 const s2=await net.status();
 const c3=await net.cut(policy.wallet,[openId],s2);
 assert.deepEqual(c3.covered,[openId]);
 assert.equal(txCalls,1,"height advance clears open-window cache and promotes tx to covered");
});

test("reconcileAt skips unsubmitted SIGNED and post-cutoff UNKNOWN payouts so unindexed broadcasts never cause 503s",async()=>{
 const f=fixture();
 await fund(f,3,"5.000000");
 await f.e.command(command(who(3),"w-unidx","withdraw",{amount:"1.000000"}));
 // Intercept cut() to record which ids Escrow passes.
 let lastCutIds:string[]=[];
 const origCut=f.net.cut.bind(f.net);
 const origStatus=f.net.status.bind(f.net);
 let cutoff=Math.floor(f.net.now/1000)-60; // payout ts will be >= cutoff + 1
 f.net.status=async()=>({...(await origStatus()),cutoff});
 f.net.cut=async(w,ids,s)=>{lastCutIds=[...ids];return origCut(w,ids,s);};

 // Broadcast payout -> transitions to UNKNOWN with body.ts > cutoff (simulating unindexed tx on minepoa.com).
 f.net.mode="before-timeout";
 await f.e.tick();
 const pay=Object.values(f.e.state().payments)[0]!;
 assert.equal(pay.status,"UNKNOWN");
 assert(pay.body!.ts>cutoff);

 // While UNKNOWN and body.ts > cutoff, a subsequent command's reconcileAt must NOT pass pay.txid to cut().
 await f.e.command(command(who(2),"open-during-unknown","open",{name:"unidx",reserve:"1.000000"}));
 assert.equal(lastCutIds.includes(pay.txid!),false,"post-cutoff UNKNOWN payout excluded from cut()");

 // Once checkpoint cutoff advances past pay.body.ts, reconcileAt MUST include pay.txid in cut() again.
 cutoff=pay.body!.ts+10;
 await f.e.command(command(who(3),"bid-after-cutoff","bid",{auction:Object.keys(f.e.state().auctions)[0]!,amount:"1.000000"}));
 assert.equal(lastCutIds.includes(pay.txid!),true,"at-or-before-cutoff UNKNOWN payout included in cut()");
});

function mockSQLiteStorage() {
 const journalRows=new Map<number,string>();
 let policyRow:string|undefined;
 let headRow:{policy:string;sequence:number;checksum:string}|undefined;
 let checkpointRow:{sequence:number;record:string}|undefined;
 const reqArchive=new Map<string,{rk:string;fingerprint:string;result:string}>();
 const txArchive=new Map<string,{txid:string;kind:string;sender_nonce:string|null;memo:string|null;amount:string;height:number}>();
 const depArchive=new Map<string,{intent:string;payer:string;amount:string;tx:string;created_at:number|null;final_at:number|null}>();
 const refArchive=new Map<string,{id:string;payer:string;amount:string;status:string;txid:string|null;day:string|null;seq:number}>();
 const metrics={singleRowReads:0,pageReads:0,fullScans:0};
 const cursor=<T,>(items:T[])=>({
  toArray:()=>items,
  one:()=>{if(!items.length)throw new Error("EMPTY");return items[0]!;},
  [Symbol.iterator]:()=>items[Symbol.iterator](),
 });
 const storage={
  transactionSync:<T,>(fn:()=>T)=>fn(),
  sql:{
   exec:(q:string,...args:any[])=>{
    if(q.startsWith("CREATE TABLE"))return cursor([]);
    if(q.startsWith("DROP TABLE")){
     journalRows.clear();policyRow=undefined;headRow=undefined;checkpointRow=undefined;
     reqArchive.clear();txArchive.clear();depArchive.clear();refArchive.clear();
     return cursor([]);
    }
    if(q.includes("FROM sqlite_master"))return cursor(policyRow?[{name:"escrow_policy"}]:[]);
    if(q.includes("FROM escrow_policy"))return cursor(policyRow?[{value:policyRow}]:[]);
    if(q.includes("INSERT OR REPLACE INTO escrow_policy")){policyRow=String(args[0]);return cursor([]);}
    if(q.includes("COUNT(*) AS n FROM escrow_journal"))return cursor([{n:journalRows.size}]);
    if(q.includes("MAX(sequence) AS seq FROM escrow_journal")){
     const max=journalRows.size?Math.max(...journalRows.keys()):null;
     return cursor([{seq:max}]);
    }
    if(q.includes("FROM escrow_verified_head"))return cursor(headRow?[headRow]:[]);
    if(q.includes("INSERT OR REPLACE INTO escrow_verified_head")){
     headRow={policy:String(args[0]),sequence:Number(args[1]),checksum:String(args[2])};
     return cursor([]);
    }
    if(q.includes("SELECT sequence FROM escrow_checkpoint"))return cursor(checkpointRow?[{sequence:checkpointRow.sequence}]:[]);
    if(q.includes("SELECT sequence, record FROM escrow_checkpoint"))return cursor(checkpointRow?[checkpointRow]:[]);
    if(q.includes("INSERT OR REPLACE INTO escrow_checkpoint")){
     checkpointRow={sequence:Number(args[0]),record:String(args[1])};
     return cursor([]);
    }
    if(q.includes("DELETE FROM escrow_journal WHERE sequence <= ?")){
     const cutoff=Number(args[0]);
     for(const k of [...journalRows.keys()])if(k<=cutoff)journalRows.delete(k);
     return cursor([]);
    }
    if(q.includes("FROM escrow_journal WHERE sequence = ?")){
     metrics.singleRowReads++;
     const rec=journalRows.get(Number(args[0]));
     return cursor(rec?[{record:rec}]:[]);
    }
    if(q.includes("FROM escrow_journal WHERE sequence > ?")){
     metrics.pageReads++;
     const after=Number(args[0]),lim=Number(args[1]);
     const items=[...journalRows.entries()].filter(([seq])=>seq>after).sort((a,b)=>a[0]-b[0]).slice(0,lim).map(([sequence,record])=>({sequence,record}));
     return cursor(items);
    }
    if(q.includes("SELECT record FROM escrow_journal ORDER BY sequence")){
     metrics.fullScans++;
     const items=[...journalRows.entries()].sort((a,b)=>a[0]-b[0]).map(([,record])=>({record}));
     return cursor(items);
    }
    if(q.includes("INSERT INTO escrow_journal")){
     journalRows.set(Number(args[0]),String(args[1]));
     return cursor([]);
    }
    if(q.includes("FROM escrow_request_archive WHERE rk = ?")){
     const row=reqArchive.get(String(args[0]));
     return cursor(row?[{fingerprint:row.fingerprint,result:row.result}]:[]);
    }
    if(q.includes("FROM escrow_request_archive ORDER BY rk ASC")){
     return cursor([...reqArchive.values()].sort((a,b)=>a.rk.localeCompare(b.rk)));
    }
    if(q.includes("INSERT OR REPLACE INTO escrow_request_archive")){
     reqArchive.set(String(args[0]),{rk:String(args[0]),fingerprint:String(args[1]),result:String(args[2])});
     return cursor([]);
    }
    if(q.includes("FROM escrow_archived_txs WHERE txid = ?")){
     const tx=String(args[0]);
     if(args.length===1){
      const hit=txArchive.get(tx);
      return cursor(hit?[{txid:hit.txid}]:[]);
     }
     const sn=String(args[1]),memo=args.length>2?String(args[2]):undefined;
     const hit=[...txArchive.values()].find(r=>r.txid===tx||r.sender_nonce===sn||(memo!==undefined&&r.memo===memo));
     return cursor(hit?[{txid:hit.txid}]:[]);
    }
    if(q.includes("FROM escrow_archived_txs ORDER BY txid ASC")){
     return cursor([...txArchive.values()].sort((a,b)=>a.txid.localeCompare(b.txid)));
    }
    if(q.includes("INSERT OR REPLACE INTO escrow_archived_txs")){
     txArchive.set(String(args[0]),{txid:String(args[0]),kind:String(args[1]),sender_nonce:args[2]??null,memo:args[3]??null,amount:String(args[4]),height:Number(args[5])});
     return cursor([]);
    }
    if(q.includes("FROM escrow_archived_deposits WHERE intent = ?")){
     const r=depArchive.get(String(args[0]));
     return cursor(r?[r]:[]);
    }
    if(q.includes("FROM escrow_archived_deposits WHERE payer = ?")){
     const payer=String(args[0]),lim=Number(args[1]);
     const rows=[...depArchive.values()].filter(r=>r.payer===payer).sort((a,b)=>(b.final_at??b.created_at??0)-(a.final_at??a.created_at??0)).slice(0,lim);
     return cursor(rows);
    }
    if(q.includes("FROM escrow_archived_deposits ORDER BY intent ASC")){
     return cursor([...depArchive.values()].sort((a,b)=>a.intent.localeCompare(b.intent)));
    }
    if(q.includes("INSERT OR REPLACE INTO escrow_archived_deposits")){
     depArchive.set(String(args[0]),{intent:String(args[0]),payer:String(args[1]),amount:String(args[2]),tx:String(args[3]),created_at:args[4]??null,final_at:args[5]??null});
     return cursor([]);
    }
    if(q.includes("FROM escrow_archived_refunds WHERE payer = ?")){
     const payer=String(args[0]),lim=Number(args[1]);
     const rows=[...refArchive.values()].filter(r=>r.payer===payer).sort((a,b)=>b.seq-a.seq).slice(0,lim);
     return cursor(rows);
    }
    if(q.includes("FROM escrow_archived_refunds ORDER BY seq ASC")){
     return cursor([...refArchive.values()].sort((a,b)=>a.seq-b.seq||a.id.localeCompare(b.id)));
    }
    if(q.includes("INSERT OR REPLACE INTO escrow_archived_refunds")){
     refArchive.set(String(args[0]),{id:String(args[0]),payer:String(args[1]),amount:String(args[2]),status:String(args[3]),txid:args[4]??null,day:args[5]??null,seq:Number(args[6])});
     return cursor([]);
    }
    throw new Error(`Unexpected SQL: ${q}`);
   },
  },
 } as unknown as DurableObjectStorage;
 return {
  storage, journalRows, metrics,
  getHead:()=>headRow, setHead:(h:typeof headRow)=>{headRow=h;},
  getCheckpoint:()=>checkpointRow, setCheckpoint:(c:typeof checkpointRow)=>{checkpointRow=c;},
  reqArchive, txArchive, depArchive, refArchive,
 };
}

test("SQLiteEscrowJournal uses verified tip fast-path, paged streaming replay on upgrade/restore, and fails closed on tampering",()=>{
 const m=mockSQLiteStorage(),{storage,journalRows,metrics}=m;

 // Append 20 entries (> page size 16) via SQLiteEscrowJournal.
 const j1=new SQLiteEscrowJournal(storage,policy);
 assert.equal(j1.load().sequence,0);
 for(let i=0;i<20;i++)j1.append("pause",{paused:i%2===0},s=>{s.paused=i%2===0;});
 assert.equal(journalRows.size,20);
 assert.equal(m.getHead()?.sequence,20);

 // Cold boot with verified head intact reads ONLY 1 row (no full scan, no pagination).
 metrics.singleRowReads=0;metrics.pageReads=0;metrics.fullScans=0;
 const j2=new SQLiteEscrowJournal(storage,policy);
 const loadedFast=j2.load();
 assert.equal(loadedFast.sequence,20);
 assert.equal(metrics.singleRowReads,1,"cold boot fast-path reads only the latest row");
 assert.equal(metrics.pageReads,0);assert.equal(metrics.fullScans,0);

 // Upgrade path (missing verified head): streams in pages of 16 (2 pages for 20 rows) and populates verified head.
 m.setHead(undefined);
 metrics.singleRowReads=0;metrics.pageReads=0;metrics.fullScans=0;
 const j3=new SQLiteEscrowJournal(storage,policy);
 assert.equal(j3.load().sequence,20);
 assert.equal(metrics.pageReads,2,"20 rows stream across 2 pages of 16 without full-table toArray()");
 assert.equal(metrics.fullScans,0);
 assert.equal(m.getHead()?.sequence,20,"verified head saved after streaming replay");

 // Tampering with tip row fails closed even when verified head matches sequence.
 const origTip=journalRows.get(20)!;
 const parsed=JSON.parse(origTip);
 parsed.state.paused=!parsed.state.paused;
 journalRows.set(20,JSON.stringify(parsed));
 assert.throws(()=>new SQLiteEscrowJournal(storage,policy).load(),/ESCROW_JOURNAL_CORRUPT/);
 journalRows.set(20,origTip);

 // Restore drops verified head, replays all rows, and records restore-paused atomically.
 const archive={policy,rows:j3.rows()};
 restoreEscrow(storage,archive);
 assert.equal(journalRows.size,21);
 assert.equal(m.getHead()?.sequence,21);
 assert.equal(new SQLiteEscrowJournal(storage,policy).load().halt,"RESTORED_ARCHIVE_READ_ONLY");
});

test("refundUncredited bounces wrong-sender third-party funding strictly back to body.from on managed nonce lane (proactive & post-halt)",async()=>{
 const f=fixture();f.net.autoDiscover=true;
 // Buyer who(3) creates intent for 1705.011014 POA; third-party treasury wallet who(4) mistakenly sends the POA using buyer's intent memo.
 const r=await f.e.command(command(who(3),"buyer-intent","intent",{amount:"1705.011014"})) as any;
 assert.equal(r.payer,who(3),"intent response returns required payer address");
 const mistakenBody=signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:policy.wallet,amount:"1705.011014",memo:`poadomains:${r.intent}`,nonce:1,parents,ts:1800000000});
 const mistakenTx=f.net.add(mistakenBody,8,true);
 // Buyer detect fails with ESCROW_DEPOSIT_BINDING; read-only receipt view surfaces mismatch diagnostic.
 await assert.rejects(f.e.command(command(who(3),"buyer-detect","detect",{intent:r.intent,txid:mistakenTx})),/ESCROW_DEPOSIT_BINDING/);
 const view=await f.e.depositView(r.intent,mistakenTx) as any;
 assert.equal(view.status,"mismatch");assert.equal(view.mismatch,"sender");
 // Reconcile records unexplained surplus watermark without halting or consuming journal entries.
 const seqBefore=f.e.state().sequence;
 await f.e.reconcile();
 assert.equal(f.e.state().halt,null);assert.equal(f.e.state().sequence,seqBefore);
 // Operator inspects uncredited incoming transfers.
 const insp=await f.e.uncreditedIncoming() as any;
 assert.equal(insp.surplus.unexplainedMicros,"1705011014");
 assert.equal(insp.incoming.length,1);
 assert.equal(insp.incoming[0].txid,mistakenTx);
 assert.equal(insp.incoming[0].from,who(4));
 assert.equal(insp.incoming[0].reason,"wrong_sender");
 assert.equal(insp.incoming[0].intent,r.intent);
 // Operator executes strictly sender-bound refundUncredited(txid).
 const afterQueue=await f.e.refundUncredited(mistakenTx);
 assert.equal(afterQueue.deposits[r.intent]!.tx,null,"original buyer intent stays open and untouched");
 assert.equal(afterQueue.available[who(3)],undefined,"buyer receives no spendable balance");
 assert.equal(afterQueue.available[who(4)],undefined,"sender receives direct refund liability, not spendable balance");
 assert.ok(afterQueue.uncredited?.[mistakenTx],"recorded in s.uncredited");
 const pid=`bounce-${mistakenTx}`;
 assert.equal(afterQueue.payments[pid]!.to,who(4));
 assert.equal(afterQueue.payments[pid]!.amount,"1705011014");
 assert.equal(afterQueue.payments[pid]!.kind,"refund");
 assert.equal(afterQueue.payments[pid]!.status,"READY");
 assert.equal((await f.e.uncreditedIncoming() as any).surplus.unexplainedMicros,"0");
 // Tick executes payout on managed nonce 1 -> FINAL, assets drain back to 0, replay passes.
 await f.e.tick();await f.e.tick();
 assert.equal(f.net.calls,1);
 assert.equal(f.net.submitted[0]!.to,who(4));
 assert.equal(f.net.submitted[0]!.amount,"1705.011014");
 assert.equal(f.net.submitted[0]!.nonce,1);
 assert.equal(f.e.state().payments[pid]!.status,"FINAL");
 assert.equal(f.e.state().assets,"0");
 await f.e.reconcile();
 replay(f.journal.rows,policy);

 // Post-halt recovery: clears pre-existing ASSET_LIABILITY_MISMATCH when covered, never alters paused=true.
 const h=fixture();await fund(h,3,"10.000000");
 const strayTx=h.net.add(signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:policy.wallet,amount:"5.000000",memo:"",nonce:1,parents,ts:1800000000}),5,true);
 h.net.mismatch=-micros("6.000000");await assert.rejects(h.e.reconcile(),/MISMATCH/);h.net.mismatch=0n;
 await h.e.pause(true);
 assert.equal(h.e.state().halt,"ASSET_LIABILITY_MISMATCH");assert.equal(h.e.state().paused,true);
 const cleared=await h.e.refundUncredited(strayTx);
 assert.equal(cleared.halt,null,"halt cleared once covered deposit is booked");
 assert.equal(cleared.paused,true,"paused flag is never cleared by refundUncredited");
 await h.e.pause(false);
 await h.e.tick();await h.e.tick();
 assert.equal(h.e.state().payments[`bounce-${strayTx}`]!.status,"FINAL");
 assert.equal(h.e.state().assets,"10000000");
 replay(h.journal.rows,policy);
});

test("refundUncredited allows repeated empty-memo transfers, chunks >perTx, persists watermark across restarts, and fails closed on guards",async()=>{
 // Custom persistent SurplusStore across Escrow restarts.
 const marks=new Map<string,any>();
 const store={read:(w:string)=>marks.get(w)??null,write:(w:string,m:any)=>marks.set(w,structuredClone(m))};
 const tight={...policy,perTx:"10000.000000",daily:"50000.000000"};
 const net=new MockNetwork(),journal=new MemoryJournal(tight);
 const titles={terms:()=>({reserve:"1.000000",window:1000,quiet:500}),validate:()=>{},commit:()=>{}};
 const mk=()=>new Escrow(journal,net,signer(),titles,tight,()=>net.now,()=>true,()=>false,()=>false,undefined,store);
 const e1=mk();await e1.pause(false);

 // Two unsolicited transfers with identical empty memo "" both bounce cleanly without depMemos collision.
 const empty1=net.add(signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:tight.wallet,amount:"1.000000",memo:"",nonce:1,parents,ts:1800000000}),5,true);
 const empty2=net.add(signer(3).transfer({type:"transfer",cid:CHAIN,from:who(3),to:tight.wallet,amount:"2.000000",memo:"",nonce:1,parents,ts:1800000000}),5,true);
 await e1.reconcile();
 assert.equal(marks.get(tight.wallet)?.unexplainedMicros,"3000000");
 // Restart with fresh Escrow instance sharing persistent SurplusStore: an unexplained drop still halts immediately.
 const eRestart=mk();
 net.mismatch=-1n;
 await assert.rejects(eRestart.reconcile(),/MISMATCH/,"watermark persists across restarts");
 net.mismatch=0n;
 // Bounce both empty-memo transfers (first clears halt, second drains remaining surplus to 0).
 await eRestart.refundUncredited(empty1);
 assert.equal(eRestart.state().halt,null);
 await eRestart.refundUncredited(empty2);
 assert.equal(marks.get(tight.wallet)?.unexplainedMicros,"0");
 await assert.rejects(eRestart.refundUncredited(empty1),/ESCROW_DEPOSIT_DUPLICATE/);

 // Oversized uncredited transfer (> perTx) chunks into <= perTx READY refunds and drains across nonces.
 const bigTx=net.add(signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:tight.wallet,amount:"25000.000000",memo:"oops",nonce:2,parents,ts:1800000000}),5,true);
 const bigState=await eRestart.refundUncredited(bigTx);
 assert.equal(bigState.payments[`bounce-${bigTx}-0`]!.amount,"10000000000");
 assert.equal(bigState.payments[`bounce-${bigTx}-1`]!.amount,"10000000000");
 assert.equal(bigState.payments[`bounce-${bigTx}-2`]!.amount,"5000000000");
 for(let i=0;i<10;i++)await eRestart.tick();
 assert.equal(eRestart.state().assets,"0");
 assert.equal(net.calls,5,"2 single refunds + 3 chunked refunds");
 replay(journal.rows,tight);

 // Fail-closed guards: never bounces a transfer matching an open intent, unfinalized, wrong recipient, self, bad txid, or restored archive.
 const openIntent=await eRestart.command(command(who(3),"open-i","intent",{amount:"3.000000"})) as any;
 const validMatch=net.add(depositBody(3,tight.wallet,"3.000000",openIntent.intent,2),5,true);
 await assert.rejects(eRestart.refundUncredited(validMatch),/ESCROW_DEPOSIT_MATCHES_INTENT/);
 const unfinal=net.add(signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:tight.wallet,amount:"1.000000",memo:"unfinal",nonce:3,parents,ts:1800000000}),1,false);
 await assert.rejects(eRestart.refundUncredited(unfinal),/ESCROW_NOT_FINAL/);
 const wrongTo=net.add(signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:who(3),amount:"1.000000",memo:"other",nonce:4,parents,ts:1800000000}),5,true);
 await assert.rejects(eRestart.refundUncredited(wrongTo),/ESCROW_DEPOSIT_BINDING/);
 const selfTx=net.add(signer(1).transfer({type:"transfer",cid:CHAIN,from:tight.wallet,to:tight.wallet,amount:"1.000000",memo:"self",nonce:99,parents,ts:1800000000}),5,true);
 await assert.rejects(eRestart.refundUncredited(selfTx),/ESCROW_SELF_DEPOSIT/);
 await assert.rejects(eRestart.refundUncredited("bad"),/ESCROW_TXID/);
 await assert.rejects(eRestart.refundUncredited("f".repeat(64)),/ESCROW_UNKNOWN_DEPOSIT/);
 journal.append("restore-paused",{},s=>{s.paused=true;s.halt="RESTORED_ARCHIVE_READ_ONLY";});
 const afterRestore=net.add(signer(4).transfer({type:"transfer",cid:CHAIN,from:who(4),to:tight.wallet,amount:"1.000000",memo:"archived",nonce:5,parents,ts:1800000000}),5,true);
 await assert.rejects(eRestart.refundUncredited(afterRestore),/ESCROW_HALTED/);
});

test("zero-handover instant settlement: fixed-price buy & closed auctions settle automatically, pay-before-title, parallel sales, crash recovery, and replay",async()=>{
 const net=new MockNetwork(),journal=new MemoryJournal(policy);
 const commits:any[]=[];
 const engine=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>Math.floor(net.now/1000)});
 engine.attach({append:(c:any)=>{commits.push(structuredClone(c));},close:()=>{}});
 const mintFor=(targetIdx:number,name:string,reqId:string)=>{
  const tier=name==="👩‍🦰"?"premium":"standard";
  const price=poaNewNamePriceMicros(tier);
  const body={domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,
   registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
   signer:who(targetIdx),coSigners:[],requestId:reqId,nonce:engine.nextNonce(who(targetIdx)),notBefore:0,deadline:2000000000,
   maxTotal:"0",maxNetworkFee:"0",action:"issueFromTreasury",
   params:{name,asset:"POA",price,expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}};
  assert.equal(engine.submitEscrowIssue(signBody(body as any,[key(targetIdx)])).status,"succeeded");
 };
 const mintTreasury=(name:string,reqId:string)=>{
  const body={domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,
   registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
   signer:who(5),coSigners:[],requestId:reqId,nonce:engine.nextNonce(who(5)),notBefore:0,deadline:2000000000,
   maxTotal:"0",maxNetworkFee:"0",action:"issueTreasuryInventory",
   params:{name,expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}};
  assert.equal(engine.submit(signBody(body as any,[key(5)])).status,"succeeded");
 };
 mintFor(2,"alpha","mint-alpha");
 mintFor(2,"beta","mint-beta");
 mintFor(2,"other","mint-other");
 mintFor(2,"👩‍🦰","mint-emoji");
 mintTreasury("trez","mint-trez");
 const deedOf=(name:string)=>{const s=engine.snapshot();return s.deeds[s.names[name]!.activeId!]!;};

 // Set primaryName on alpha so we verify escrowSettle clears primaryName + resets profile cleanly!
 const dAlpha0=deedOf("alpha");
 assert.equal(engine.submit(signBody({
  domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,
  registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"primary-alpha",nonce:engine.nextNonce(who(2)),notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"setPrimaryName",
  params:{name:"alpha",expectedDeedId:dAlpha0.id,expectedVersion:dAlpha0.version},
 } as any,[key(2)])).status,"succeeded");
 assert.equal(engine.snapshot().primaryNames?.[who(2)],"alpha");

 // Public submit & preview MUST refuse escrowSettle with ESCROW_ONLY.
 const dAlpha1=deedOf("alpha");
 const rawSettle=signBody({
  domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,
  registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
  signer:who(5),coSigners:[],requestId:"direct-settle",nonce:engine.nextNonce(who(5)),notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"escrowSettle",
  params:{name:"alpha",expectedDeedId:dAlpha1.id,expectedVersion:dAlpha1.version,expectedOwnerVersion:dAlpha1.ownerVersion,seller:who(2),recipient:who(3),auctionId:"a".repeat(64),price:"10000000"},
 } as any,[key(5)]);
 assert.throws(()=>engine.submit(rawSettle),/ESCROW_ONLY/);
 assert.throws(()=>engine.preview(rawSettle),/ESCROW_ONLY/);

 let armed="";
 const makeEscrow=()=>new Escrow(journal,net,signer(),registryTitles(engine,key(5)),policy,()=>net.now,()=>true,
  point=>{if(armed===point){armed="";throw Error("INJECTED_CRASH");}});
 let e=makeEscrow();
 assert.equal(e.instantSettlement(),true);
 await e.pause(false);

 const fundActor=async(actor:number,amount:string,k:string,nonce:number)=>{
  const i=await e.command(command(who(actor),k+"-i","intent",{amount})) as any;
  const tx=net.add(depositBody(actor,policy.wallet,amount,i.intent,nonce),5,true);
  await e.command(command(who(actor),k+"-d","detect",{intent:i.intent,txid:tx}));
 };
 await fundActor(3,"500.000000","f3",1);
 await fundActor(4,"500.000000","f4",1);

 // 1. Fixed-price listing + auction listing by SAME seller who(2) simultaneously!
 const lFixed=await e.command(command(who(2),"list-alpha","list",{name:"alpha",price:"120.000000"})) as any;
 const oAuc=await e.command(command(who(2),"open-beta","open",{name:"beta",reserve:"100.000000"})) as any;
 const oNoBid=await e.command(command(who(2),"open-nobid","open",{name:"👩‍🦰",reserve:"100.000000"})) as any;
 assert.equal(e.state().auctions[lFixed.auction]!.autoSettle,true);
 assert.equal(e.state().auctions[lFixed.auction]!.deedId,dAlpha1.id);
 assert.equal(e.state().auctions[lFixed.auction]!.ownerVersion,dAlpha1.ownerVersion);

 // Fixed-price buy immediately enters SETTLING (auto: true, packet: null) with READY payouts — zero seller action!
 await e.command(command(who(3),"buy-alpha","buy",{auction:lFixed.auction,amount:"120.000000"}));
 assert.equal(e.state().auctions[lFixed.auction]!.status,"SETTLING");
 assert.equal(e.state().settlements[lFixed.auction]!.auto,true);
 assert.equal(e.state().settlements[lFixed.auction]!.packet,null);
 assert.equal(e.hasActiveWork(who(5)),true);
 // Seller cannot cancel and nobody can expire after buy.
 await assert.rejects(e.command(command(who(2),"cancel-bought","cancel",{auction:lFixed.auction})),/ESCROW_AUCTION_CLOSED/);
 await assert.rejects(e.command(command(who(4),"expire-bought","expire",{auction:lFixed.auction})),/ESCROW_AUCTION_CLOSED/);
 // Pay-before-title invariant: alpha STILL belongs to seller who(2) until payouts finalize!
 assert.equal(deedOf("alpha").owner,who(2));
 // Auto-settling seller is NOT nonce-blocked from managing unrelated domain "other", while "alpha" remains strictly locked!
 const dOther=deedOf("other");
 const otherMeta=signBody({
  domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,
  registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"edit-other",nonce:engine.nextNonce(who(2)),notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"setMetadata",
  params:{name:"other",expectedDeedId:dOther.id,expectedVersion:dOther.version,metadata:buildMetadataWitness("other",{kind:"permanent"},null,"Free to edit")},
 } as any,[key(2)]);
 assert.equal(escrowPacketBlocked(e.state(),engine,otherMeta),false,"auto-settling seller is not blocked on unrelated domains");
 assert.equal(engine.submit(otherMeta).status,"succeeded");
 const alphaMeta=signBody({
  domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,
  registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"edit-alpha",nonce:engine.nextNonce(who(2)),notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"setMetadata",
  params:{name:"alpha",expectedDeedId:dAlpha1.id,expectedVersion:dAlpha1.version,metadata:buildMetadataWitness("alpha",{kind:"permanent"},null,"Locked")},
 } as any,[key(2)]);
 assert.equal(escrowPacketBlocked(e.state(),engine,alphaMeta),true,"settling domain itself stays strictly locked");

 // 2. Bid on beta (who(3) -> outbid by who(4)) and close past window -> BOTH alpha AND beta settle in parallel!
 await e.command(command(who(3),"bid-beta-1","bid",{auction:oAuc.auction,amount:"100.000000"}));
 await e.command(command(who(4),"bid-beta-2","bid",{auction:oAuc.auction,amount:"120.000000"}));
 assert.equal(e.state().available[who(3)],"380000000","outbid bidder got instant credit back");
 assert.equal(e.state().auctions[oAuc.auction]!.window,10800000,"standard POA auction runs 3h window");
 assert.equal(e.state().auctions[oAuc.auction]!.quiet,10800000,"standard POA auction runs 3h quiet");
 net.now+=10800001; // past 3h standard window for beta!
 // Post-close won auto-settle auction CANNOT be cancelled by seller OR expired by anyone!
 await assert.rejects(e.command(command(who(2),"rug-beta","cancel",{auction:oAuc.auction})),/ESCROW_CANCEL_NOT_ALLOWED/);
 await assert.rejects(e.command(command(who(3),"snipe-beta","expire",{auction:oAuc.auction})),/ESCROW_CANCEL_NOT_ALLOWED/);
 // Treasury auction also settles automatically with ONE single payout (fee=0)!
 const oTrez=await e.command(command(who(5),"open-trez","open",{name:"trez",reserve:"100.000000"})) as any;
 await e.command(command(who(3),"bid-trez","bid",{auction:oTrez.auction,amount:"110.000000"}));
 net.now+=10800001; // past 3h trez window too

 // Inject crashes across every phase (before-submit, after-submit, after-payout, before-title) and recover with fresh Escrow instances!
 for (const point of ["before-submit","after-submit","after-payout","before-title"]) {
  armed=point;
  let crashed=false;
  for (let k=0;k<6&&!crashed;k++) {
   try { await e.tick(); } catch (err: any) { assert.equal(err.message,"INJECTED_CRASH"); crashed=true; }
  }
  assert.equal(crashed,true,`expected crash at ${point}`);
  e=makeEscrow(); // simulate DO restart
 }
 // Concurrent recovery ticks finish all remaining payouts and auto-settle titles without double payment or double commit.
 for (let round=0;round<12;round++) await Promise.all([e.tick(),e.tick()]);
 assert.equal(e.state().auctions[lFixed.auction]!.status,"COMPLETE");
 assert.equal(e.state().auctions[oAuc.auction]!.status,"COMPLETE");
 assert.equal(e.state().auctions[oTrez.auction]!.status,"COMPLETE");
 assert.equal(deedOf("alpha").owner,who(3),"fixed-price buyer owns alpha without seller handover");
 assert.equal(deedOf("beta").owner,who(4),"auction winner owns beta without seller handover");
 assert.equal(deedOf("trez").owner,who(3),"treasury auction winner owns trez without handover");
 assert.equal(engine.snapshot().primaryNames?.[who(2)],undefined,"escrowSettle clears seller primaryName cleanly");
 // Treasury auction collapsed to single payout (110 POA, no fee split); alpha + beta had 2 payouts each = 5 total outgoing transfers!
 assert.equal(net.calls,5);
 assert.deepEqual(e.state().settlements[oTrez.auction]!.payments,[`seller-${oTrez.auction}`]);
 // Unbid queued auction oNoBid stays OPEN (closes===0); seller can still cancel unbid listing cleanly.
 assert.equal(e.state().auctions[oNoBid.auction]!.status,"OPEN");
 await e.command(command(who(2),"cancel-nobid","cancel",{auction:oNoBid.auction}));
 assert.equal(e.state().auctions[oNoBid.auction]!.status,"CANCELLED");
 // Withdraw remaining balances -> assets === 0, full journal replay + engine invariants clean!
 await e.command(command(who(3),"w3","withdraw",{amount:"270.000000"}));
 await e.command(command(who(4),"w4","withdraw",{amount:"380.000000"}));
 for (let i=0;i<6;i++) await e.tick();
 assert.equal(e.state().assets,"0");
 invariant(e.state());
 engine.assertInvariants();
 replay(journal.rows,policy);
 // Verify Engine replay from genesis reproduces identical stateHash with escrowSettle commits!
 const replayed=new Engine(engine.config,{now:()=>Math.floor(net.now/1000)});
 assert.ok(commits.some((c:any)=>c.packet.body.action==="escrowSettle"),"journal recorded escrowSettle commits");
 for (const c of commits) replayed.replay(c);
 assert.equal(replayed.stateHash(),engine.stateHash(),"Engine replay of escrowSettle commits is byte-identical");
});

test("SQLiteEscrowJournal rolling checkpoint compaction upgrades legacy journals, stays bounded, and fails closed on tampering",()=>{
 // 1. Upgrade path without verified_head: 180 uncompacted legacy rows compact on first load() to COMPACT_KEEP_TAIL.
 const m=mockSQLiteStorage(),{storage,journalRows,metrics}=m;
 const seedRows=(target:ReturnType<typeof mockSQLiteStorage>,count:number,withHead:boolean)=>{
  const jInit=new SQLiteEscrowJournal(target.storage,policy);
  let st=jInit.load();
  let prev=digest(["escrow-genesis/v1",st.policy]);
  for(let i=0;i<count;i++){
   const e=nextEntry(st,prev,"pause",{paused:i%2===0},s=>{s.paused=i%2===0;},policy,{checkpointSequence:0,hardLimit:COMPACTED_JOURNAL_LIMIT});
   target.journalRows.set(e.sequence,canonical(e));
   st=e.state;prev=e.checksum;
  }
  if(withHead)target.setHead({policy:st.policy,sequence:st.sequence,checksum:prev});
  return {st,prev};
 };
 seedRows(m,180,false);
 assert.equal(journalRows.size,180);
 const jUpgrade=new SQLiteEscrowJournal(storage,policy);
 assert.equal(jUpgrade.load().sequence,180);
 assert.equal(journalRows.size,COMPACT_KEEP_TAIL,"legacy journal compacts to hot tail on load");
 assert.equal(m.getCheckpoint()?.sequence,180-COMPACT_KEEP_TAIL);
 assert.deepEqual(jUpgrade.capacityInfo(),{
  checkpointSequence:180-COMPACT_KEEP_TAIL,
  retainedRows:COMPACT_KEEP_TAIL,
  admissionLimit:COMPACTED_ADMISSION_LIMIT,
  hardLimit:COMPACTED_JOURNAL_LIMIT,
  compacting:true,
 });

 // 2. Fast-path upgrade (verified_head already present on legacy 180-row DB) also compacts atomically on load().
 const mFast=mockSQLiteStorage();
 seedRows(mFast,180,true);
 const jFast=new SQLiteEscrowJournal(mFast.storage,policy);
 assert.equal(jFast.load().sequence,180);
 assert.equal(mFast.journalRows.size,COMPACT_KEEP_TAIL);
 assert.equal(mFast.getCheckpoint()?.sequence,180-COMPACT_KEEP_TAIL);

 // 3. Appending 260 more entries keeps retained rows permanently <= COMPACT_TRIGGER_ROWS.
 for(let i=0;i<260;i++){
  jUpgrade.append("pause",{paused:i%2===1},s=>{s.paused=i%2===1;});
  assert.ok(journalRows.size<=COMPACT_TRIGGER_ROWS,`retained rows ${journalRows.size} exceeded trigger`);
 }
 assert.equal(jUpgrade.load().sequence,440);
 assert.ok((m.getCheckpoint()?.sequence??0)>=440-COMPACT_TRIGGER_ROWS);

 // 4. Cold boot with verified head reads only 1 row; without verified head replays ONLY from checkpoint.
 metrics.singleRowReads=0;metrics.pageReads=0;metrics.fullScans=0;
 const jCold=new SQLiteEscrowJournal(storage,policy);
 assert.equal(jCold.load().sequence,440);
 assert.equal(metrics.singleRowReads,1);
 assert.equal(metrics.pageReads,0);
 assert.equal(metrics.fullScans,0);

 m.setHead(undefined);
 metrics.singleRowReads=0;metrics.pageReads=0;metrics.fullScans=0;
 const jReplay=new SQLiteEscrowJournal(storage,policy);
 assert.equal(jReplay.load().sequence,440);
 assert.ok(metrics.pageReads<=Math.ceil((COMPACT_TRIGGER_ROWS+1)/16),"replay starts from checkpoint, not genesis");
 assert.equal(metrics.fullScans,0);

 // 5. Export + restore round-trip preserves checkpoint + tail; tampered checkpoint fails closed.
 const exported=exportEscrow(storage)!;
 assert.ok(exported.checkpoint && exported.checkpoint.sequence>0);
 assert.ok(exported.rows.length<=COMPACT_TRIGGER_ROWS);
 const mRestored=mockSQLiteStorage();
 restoreEscrow(mRestored.storage,exported);
 const jRestored=new SQLiteEscrowJournal(mRestored.storage,policy);
 const restoredState=jRestored.load();
 assert.equal(restoredState.sequence,441);
 assert.equal(restoredState.paused,true);
 assert.equal(restoredState.halt,"RESTORED_ARCHIVE_READ_ONLY");

 const badExport=structuredClone(exported);
 badExport.checkpoint!.state.paused=!badExport.checkpoint!.state.paused;
 assert.throws(()=>restoreEscrow(mockSQLiteStorage().storage,badExport),/ESCROW_JOURNAL_CORRUPT/);

 // 6. Tampering with stored checkpoint row fails closed on replay.
 const origCp=m.getCheckpoint()!;
 const badCp=JSON.parse(origCp.record);
 badCp.state.paused=!badCp.state.paused;
 m.setCheckpoint({sequence:origCp.sequence,record:JSON.stringify(badCp)});
 m.setHead(undefined);
 assert.throws(()=>new SQLiteEscrowJournal(storage,policy).load(),/ESCROW_JOURNAL_CORRUPT/);
});

test("SQLite-backed Escrow admits intents, issues, listings, auctions, and subnames cleanly past PILOT_JOURNAL_LIMIT (2000)",async()=>{
 const m=mockSQLiteStorage();
 const jBoot=new SQLiteEscrowJournal(m.storage,policy);
 let st=jBoot.load();
 let prev=digest(["escrow-genesis/v1",st.policy]);
 // Seed directly to sequence 1990 (well past old PILOT_ADMISSION_LIMIT=1900 and within 10 rows of PILOT_JOURNAL_LIMIT=2000).
 for(let i=0;i<1990;i++){
  const e=nextEntry(st,prev,"pause",{paused:i%2===0},s=>{s.paused=i%2===0;},policy,{checkpointSequence:0,hardLimit:COMPACTED_JOURNAL_LIMIT});
  if(e.sequence>=1990-COMPACT_KEEP_TAIL)m.journalRows.set(e.sequence,canonical(e));
  if(e.sequence===1990-COMPACT_KEEP_TAIL-1)m.setCheckpoint({sequence:e.sequence,record:canonical(e)});
  st=e.state;prev=e.checksum;
 }
 m.setHead({policy:st.policy,sequence:st.sequence,checksum:prev});

 const journal=new SQLiteEscrowJournal(m.storage,policy);
 const net=new MockNetwork();
 const issued:Record<string,string>={};
 const subIssued:Record<string,string>={};
 const titles={
  terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),
  validate:()=>{},
  commit:()=>{},
  issueTerms:(name:string)=>{assert.ok(!issued[name]);return {price:"2000000"};},
  validateIssue:()=>{},
  issue:(p:any)=>{issued[p.body.params.name]=p.body.signer;},
  subTerms:()=>({parentDeedId:"a".repeat(64),ownerVersion:1}),
  validateSub:()=>{},
  issueSub:(p:any)=>{subIssued[p.body.params.name]=p.body.signer;},
 };
 const e=new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true,()=>{},()=>true,()=>true);
 await e.pause(false);

 const capBefore=e.capacity();
 assert.equal(capBefore.compacting,true);
 assert.equal(capBefore.admissionOpen,true);
 assert.equal(capBefore.checkpointSequence,1990-COMPACT_KEEP_TAIL-1);
 assert.ok(capBefore.retainedRows<=COMPACT_KEEP_TAIL+2);
 assert.ok(capBefore.remainingForAdmission>80000);

 // Execute every admission path across the old 2,000-entry boundary!
 const intent=await e.command(command(who(3),"past2k-intent","intent",{amount:"10.000000"})) as any;
 const depTx=net.add(depositBody(3,policy.wallet,"10.000000",intent.intent,1),5,true);
 await e.command(command(who(3),"past2k-detect","detect",{intent:intent.intent,txid:depTx}));
 for(let i=0;i<4;i++){
  const nm=`emoji${i}`;
  await e.command(command(who(3),`past2k-issue-${i}`,"issue",{name:nm,amount:"2.000000",registration:registration(3,nm)}));
 }
 const listed=await e.command(command(who(2),"past2k-list","list",{name:"listed2k",price:"5.000000"})) as any;
 await e.command(command(who(2),"past2k-cancel","cancel",{auction:listed.auction}));
 await e.command(command(who(2),"past2k-open","open",{name:"auc2k",reserve:"2.000000"}));
 await e.command(command(who(2),"past2k-listsub","list-sub",{parent:"parent2k",price:"1.000000"}));
 for(let i=0;i<6;i++)await e.tick();
 await e.reconcile();

 assert.ok(e.state().sequence>PILOT_JOURNAL_LIMIT,`expected sequence > 2000, got ${e.state().sequence}`);
 assert.equal(e.capacity().admissionOpen,true);
 assert.ok(m.journalRows.size<=COMPACT_TRIGGER_ROWS);
 invariant(e.state());
});

test("checkpoint-covered state folding bounds live State, preserves exact reconciliation/daily caps/idempotency/archive views, and round-trips backup/restore",async()=>{
 const tightPolicy={...policy,perTx:"10.000000",daily:"25.000000"};
 const m=mockSQLiteStorage();
 const journal=new SQLiteEscrowJournal(m.storage,tightPolicy);
 const net=new MockNetwork();
 const titles={terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),validate:()=>{},commit:()=>{}};
 const e=new Escrow(journal,net,signer(),titles,tightPolicy,()=>net.now,()=>true);
 await e.pause(false);

 // Fund who(3) with 3 deposits (10 + 10 + 5 = 25 POA) and who(4) with 1 deposit (2 POA), all checkpoint-covered.
 const fundOne=async(actor:number,amount:string,tag:string,nonce:number)=>{
  const r=await e.command(command(who(actor),`i-${tag}`,"intent",{amount})) as any;
  const body=depositBody(actor,tightPolicy.wallet,amount,r.intent,nonce);
  const id=net.add(body,5,true);
  await e.command(command(who(actor),`d-${tag}`,"detect",{intent:r.intent,txid:id}));
  return {intent:r.intent as string,id,body,reqResult:r};
 };
 const d1=await fundOne(3,"10.000000","d1",1);
 await fundOne(3,"10.000000","d2",2);
 await fundOne(3,"5.000000","d3",3);
 await fundOne(4,"2.000000","d4",1);

 // Withdraw 10 + 10 = 20 POA for who(3) and 2 POA for who(4) (draining who(4) to "0"), all finalized & covered.
 await e.command(command(who(3),"w1","withdraw",{amount:"10.000000"}));
 await e.command(command(who(3),"w2","withdraw",{amount:"10.000000"}));
 await e.command(command(who(4),"w4","withdraw",{amount:"2.000000"}));
 for(let i=0;i<12;i++)await e.tick();
 assert.equal(e.state().available[who(3)],"5000000");
 assert.equal(e.state().available[who(4)],"0");
 assert.equal(Object.values(e.state().payments).filter(p=>p.status==="FINAL").length,3);

 // Explicitly fold covered history.
 const folded=await e.compactState();
 assert.equal(folded,true);
 const sAfter=e.state();
 assert.ok(sAfter.folded,"s.folded populated");
 assert.equal(sAfter.folded!.height,net.height);
 assert.equal(sAfter.folded!.creditedCount,4);
 assert.equal(sAfter.folded!.paymentCount,2,"keeps newest 1 FINAL payment for lastOut");
 assert.equal(Object.keys(sAfter.payments).length,1);
 assert.equal(Object.keys(sAfter.deposits).length,0);
 assert.equal(Object.keys(sAfter.credited).length,0);
 assert.equal(Object.keys(sAfter.requests).length,0);
 assert.equal(sAfter.available[who(4)],undefined,"zero available entry pruned on fold");
 assert.equal(sAfter.available[who(3)],"5000000");
 assert.equal(e.capacity().foldedTransactions,6);
 invariant(sAfter);

 // 1. Reconciliation stays exact at current height AND higher height, and fails closed if height regresses below folded.height.
 await e.reconcile();
 net.height+=5;
 await e.reconcile();
 net.height=sAfter.folded!.height-1;
 await assert.rejects(e.reconcile(),/ESCROW_UNALIGNED_CUT/);
 net.height=sAfter.folded!.height+5;

 // 2. Daily payout cap still counts folded same-day payouts (22 POA already sent today, daily cap 25 -> 4 POA fails).
 await e.command(command(who(3),"w-over","withdraw",{amount:"4.000000"}));
 await assert.rejects(e.tick(),/ESCROW_PAYOUT_LIMIT/);

 // 3. Lifetime idempotency works via archived requests (replay returns exact prior result; mismatch throws conflict).
 const seqBeforeReplay=e.state().sequence;
 const replayedReq=await e.command(command(who(3),"i-d1","intent",{amount:"10.000000"}));
 assert.deepEqual(replayedReq,d1.reqResult);
 assert.equal(e.state().sequence,seqBeforeReplay,"archived idempotent replay writes no new row");
 await assert.rejects(e.command(command(who(3),"i-d1","intent",{amount:"9.000000"})),/ESCROW_IDEMPOTENCY_CONFLICT/);

 // 4. Lifetime deposit replay guard rejects archived sender:nonce even with a new intent memo.
 const freshIntent=await e.command(command(who(3),"i-dup","intent",{amount:"10.000000"})) as any;
 const replayNonceTx=net.add(depositBody(3,tightPolicy.wallet,"10.000000",freshIntent.intent,d1.body.nonce),5,true);
 await assert.rejects(e.command(command(who(3),"d-dup","detect",{intent:freshIntent.intent,txid:replayNonceTx})),/ESCROW_DEPOSIT_DUPLICATE/);

 // 5. depositView() and accountView() seamlessly serve archived finalized deposits & refunds.
 const dv=await e.depositView(d1.intent) as any;
 assert.equal(dv.status,"final");
 assert.equal(dv.txid,d1.id);
 const av=accountView(e.state(),who(3),journal.archive);
 assert.ok(av.deposits.some(d=>d.intent===d1.intent&&d.status==="final"));
 assert.ok(av.refunds.some(r=>r.id===`withdraw-${who(3)}:w1`&&r.status==="FINAL"));

 // 6. Backup export + restore preserves s.folded and all 4 archive tables.
 const exported=exportEscrow(m.storage)!;
 assert.ok(exported.archived && exported.archived.requests.length>0 && exported.archived.txs.length>0 && exported.archived.deposits.length>0 && exported.archived.refunds.length>0);
 const m2=mockSQLiteStorage();
 restoreEscrow(m2.storage,exported);
 const j2=new SQLiteEscrowJournal(m2.storage,tightPolicy);
 const sRestored=j2.load();
 assert.deepEqual(sRestored.folded,sAfter.folded);
 assert.ok(j2.archive.getDeposit(d1.intent)?.tx===d1.id);
 assert.ok(j2.archive.getRequest(`${who(3)}:i-d1`)!==null);
 assert.equal(j2.archive.hasTxConflict(d1.id,d1.body.from,d1.body.nonce,d1.body.memo),true);
});

test("SQLiteJournal chunked verified snapshot restores cold starts in O(1), replays tail rows, heals tampered chunks, and rejects journal tampering",()=>{
 const journalRows=new Map<number,string>();
 let snapMeta:any=null;
 const snapChunks=new Map<number,string>();
 const wrap=(arr:any[])=>({toArray:()=>arr,one:()=>arr[0],[Symbol.iterator]:()=>arr[Symbol.iterator]()});
 const storage={
  transactionSync:<T>(fn:()=>T)=>fn(),
  sql:{
   exec(query:string,...args:any[]){
    if(query.includes("DROP TABLE IF EXISTS registry_snapshot_meta")){snapMeta=null;snapChunks.clear();return wrap([]);}
    if(query.includes("CREATE TABLE IF NOT EXISTS"))return wrap([]);
    if(query.includes("FROM registry_snapshot_meta WHERE id=1"))return wrap(snapMeta?[snapMeta]:[]);
    if(query.includes("FROM journal WHERE sequence = ?")){const r=journalRows.get(Number(args[0]));return wrap(r?[{record:r}]:[]);}
    if(query.includes("FROM registry_snapshot_chunks ORDER BY chunk_index ASC")){
     return wrap([...snapChunks.entries()].sort((a,b)=>a[0]-b[0]).map(([chunk_index,data])=>({chunk_index,data})));
    }
    if(query.includes("FROM journal WHERE sequence > ? ORDER BY sequence ASC")){
     const after=Number(args[0]);
     return wrap([...journalRows.entries()].filter(([s])=>s>after).sort((a,b)=>a[0]-b[0]).map(([sequence,record])=>({sequence,record})));
    }
    if(query.includes("DELETE FROM registry_snapshot_chunks")){snapChunks.clear();return wrap([]);}
    if(query.includes("INSERT INTO registry_snapshot_chunks")){snapChunks.set(Number(args[0]),String(args[1]));return wrap([]);}
    if(query.includes("INSERT OR REPLACE INTO registry_snapshot_meta")){
     snapMeta={sequence:Number(args[0]),journal_head:String(args[1]),policy_hash:String(args[2]),state_hash:String(args[3]),chunk_count:Number(args[4])};
     return wrap([]);
    }
    if(query.includes("INSERT INTO journal")){journalRows.set(Number(args[0]),String(args[1]));return wrap([]);}
    throw new Error("unexpected sql: "+query);
   },
  },
 } as unknown as DurableObjectStorage;

 const cfg=mainnetConfig(who(1),who(2),[who(3),who(4),who(5)]);
 let now=1795800000;
 const clock={now:()=>now};
 const e1=new Engine(cfg,clock);
 const j1=new SQLiteJournal(storage,e1,1024);
 e1.attach(j1);
 assert.equal(j1.loadedFromSnapshot,false);

 // Commit SNAPSHOT_INTERVAL + 3 intents so onCommitted writes a multi-chunk snapshot at seq=SNAPSHOT_INTERVAL and leaves 3 tail rows.
 for(let i=0;i<SNAPSHOT_INTERVAL+3;i++){
  now++;
  const body={
   domain:DOMAIN,revision:cfg.revision,chainId:cfg.chainId,genesisHash:cfg.genesisHash,
   registryId:e1.registryId,policyHash:e1.policyHash,normalizationHash:cfg.normalizationHash,
   signer:who(2),coSigners:[],requestId:`snap-req-${i}`,nonce:e1.nextNonce(who(2)),
   notBefore:now-60,deadline:now+3600,maxTotal:"0",maxNetworkFee:"0",
   action:"issueTreasuryInventory",params:{name:`snapdom${i}`},
  };
  e1.submit(signBody(body,[key(2)]));
 }
 assert.ok(snapMeta && Number(snapMeta.sequence)===SNAPSHOT_INTERVAL,"periodic snapshot written at SNAPSHOT_INTERVAL");
 assert.ok(snapChunks.size>1,"snapshot spans multiple chunks");

 // Cold start loads verified snapshot and replays ONLY the 3 tail rows.
 const e2=new Engine(cfg,clock);
 const j2=new SQLiteJournal(storage,e2,1024);
 assert.equal(j2.loadedFromSnapshot,true);
 assert.equal(j2.replayedRows,3);
 assert.equal(e2.stateHash(),e1.stateHash());
 assert.deepEqual(e2.history(),e1.history());

 // Tampered snapshot chunk fails SHA-256 verification, falls back to full genesis replay, and heals snapshot.
 const origChunk=snapChunks.get(0)!;
 const mutatedChunk=origChunk.replace(cfg.revision,"tampered-rev");
 assert.notEqual(mutatedChunk,origChunk);
 snapChunks.set(0,mutatedChunk);
 const e3=new Engine(cfg,clock);
 const j3=new SQLiteJournal(storage,e3,1024);
 assert.equal(j3.loadedFromSnapshot,false);
 assert.equal(j3.replayedRows,SNAPSHOT_INTERVAL+3);
 assert.equal(e3.stateHash(),e1.stateHash());
 assert.equal(Number((snapMeta as any).sequence),SNAPSHOT_INTERVAL+3,"healed snapshot advances to latest tip");

 // Next cold start after heal replays 0 rows!
 const e4=new Engine(cfg,clock);
 const j4=new SQLiteJournal(storage,e4,1024);
 assert.equal(j4.loadedFromSnapshot,true);
 assert.equal(j4.replayedRows,0);
 assert.equal(e4.stateHash(),e1.stateHash());

 // Missing chunk index / wrong policy hash / missing anchor all safely fall back to genesis replay.
 (snapMeta as any).policy_hash="0".repeat(64);
 const e5=new Engine(cfg,clock);
 assert.equal(new SQLiteJournal(storage,e5,1024).loadedFromSnapshot,false);
 assert.equal(e5.stateHash(),e1.stateHash());

 // Tampered anchor journal row fails closed with JOURNAL_CORRUPT even when snapshot exists.
 const tipSeq=SNAPSHOT_INTERVAL+3;
 const origTip=journalRows.get(tipSeq)!;
 journalRows.set(tipSeq,origTip.replace("snapdom27","evil27"));
 assert.throws(()=>new SQLiteJournal(storage,new Engine(cfg,clock),1024),/JOURNAL_CORRUPT/);
 journalRows.set(tipSeq,origTip);

 // clearSQLiteSnapshot drops snapshot tables cleanly (used by restoreBackup).
 clearSQLiteSnapshot(storage);
 assert.equal(snapMeta,null);
 assert.equal(snapChunks.size,0);
});

test("parseSnapshotChunks streams arbitrary tiny chunk boundaries (strings, escapes, unicode, nested objects, arrays) and rejects bad framing",()=>{
 const sample={
  state:{
   revision:"rev-1",
   sequence:3,
   time:123456,
   names:{alpha:{activeId:"d1"},"🔥":{activeId:"d2"},"quote\\\"key":{activeId:"d3"}},
   deeds:{d1:{id:"d1",name:"alpha",note:"line1\n\"quoted\" \\ slash 🚀"},d2:{id:"d2",nested:{arr:[1,true,false,null,"x"]}}},
   emptyMap:{},
  },
  history:[{sequence:1,name:"alpha"},{sequence:2,name:"🔥",note:"end"}],
 };
 const json=JSON.stringify(sample);
 // Split across 1, 2, 3, and 7 char boundaries so splits hit opening quotes, keys, escapes, surrogates, numbers, and braces.
 for(const step of [1,2,3,7]){
  const splitChunks: { chunk_index: number; data: string }[] = [];
  for(let i=0,idx=0;i<json.length;i+=step,idx++) splitChunks.push({chunk_index:idx,data:json.slice(i,i+step)});
  assert.deepEqual(parseSnapshotChunks(splitChunks,splitChunks.length),sample,`step=${step}`);
 }
 const chunks: { chunk_index: number; data: string }[] = [];
 for(let i=0,idx=0;i<json.length;i+=3,idx++) chunks.push({chunk_index:idx,data:json.slice(i,i+3)});
 assert.throws(()=>parseSnapshotChunks(chunks,chunks.length+1),/REPLAY_MISMATCH/);
 assert.throws(()=>parseSnapshotChunks([...chunks].reverse(),chunks.length),/REPLAY_MISMATCH/);
 assert.throws(()=>parseSnapshotChunks([{chunk_index:0,data:json+"{}"}],1),/REPLAY_MISMATCH/);
});

test("minimum 100 POA listing/auction/subname enforcement: rejects < 100 POA, accepts >= 100 POA, and preserves grandfathered < 100 POA listings",async()=>{
 const net=new MockNetwork(),journal=new MemoryJournal(policy);
 const engine=new Engine(mainnetConfig(who(6),who(5),[who(2),who(3),who(4)]),{now:()=>Math.floor(net.now/1000)});
 const issueFor=(ownerIdx:number,name:string,tag:string)=>{
  const b={domain:"poa-domains.local.intent.v1",revision:engine.config.revision,chainId:CHAIN,genesisHash:engine.config.genesisHash,registryId:engine.registryId,policyHash:engine.policyHash,normalizationHash:engine.config.normalizationHash,
   signer:who(ownerIdx),coSigners:[],requestId:`min-${tag}`,nonce:engine.nextNonce(who(ownerIdx)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"issueFromTreasury",
   params:{name,asset:"POA",price:poaNewNamePriceMicros("standard"),expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}};
  return signBody(b,[key(ownerIdx)]);
 };
 for (const [idx,name,tag] of [[2,"minroot","r1"],[2,"minauc","r2"],[2,"grandfixed","r3"],[2,"grandsub","r4"]] as const) {
  assert.equal(engine.submitEscrowIssue(issueFor(idx,name,tag)).status,"succeeded");
 }
 const legacyTitles=registryTitles(engine,key(5));
 const lowReserveTitles={
  ...legacyTitles,
  terms:(name:string,seller:string)=>({...legacyTitles.terms(name,seller),reserve:"0.000001"}),
  subTerms:(parent:string,seller:string)=>({...legacyTitles.subTerms!(parent,seller),minPrice:undefined}),
 };
 // Seed grandfathered 50 POA fixed listing and 50 POA subname listing before the 100 POA minimum rule.
 const eLegacy=new Escrow(journal,net,signer(),lowReserveTitles,policy,()=>net.now,()=>true,()=>{},()=>false,()=>true);
 await eLegacy.pause(false);
 const grandFixed=await eLegacy.command(command(who(2),"gf-list","list",{name:"grandfixed",price:"50.000000"})) as any;
 const grandSub=await eLegacy.command(command(who(2),"gs-list","list-sub",{parent:"grandsub",price:"50.000000"})) as any;

 // Restart with current registryTitles (100.000000 POA minimum). Replay preserves both grandfathered listings!
 const e=new Escrow(journal,net,signer(),registryTitles(engine,key(5)),policy,()=>net.now,()=>true,()=>{},()=>false,()=>true);
 assert.equal(e.state().auctions[grandFixed.auction]!.status,"OPEN");
 assert.equal(e.state().subListings![grandSub.listing]!.status,"OPEN");
 assert.equal(registryTitles(engine,key(5)).terms("minroot",who(2)).reserve,"100.000000");
 assert.equal(registryTitles(engine,key(5)).subTerms!("minroot",who(2)).minPrice,"100.000000");

 // New list, open, and list-sub below 100.000000 POA all reject with ESCROW_RESERVE.
 for (const low of ["0.000001","1.000000","50.000000","99.999999"]) {
  await assert.rejects(e.command(command(who(2),"list-low-"+low,"list",{name:"minroot",price:low})),/ESCROW_RESERVE/);
  await assert.rejects(e.command(command(who(2),"open-low-"+low,"open",{name:"minauc",reserve:low})),/ESCROW_RESERVE/);
  await assert.rejects(e.command(command(who(2),"sub-low-"+low,"list-sub",{parent:"minroot",price:low})),/ESCROW_RESERVE/);
 }

 // Exact 100.000000 POA boundary succeeds for list, open, and list-sub.
 const okSub=await e.command(command(who(2),"sub-100","list-sub",{parent:"minroot",price:"100.000000"})) as any;
 assert.equal(e.state().subListings![okSub.listing]!.price,"100000000");
 await e.command(command(who(2),"sub-100-cancel","cancel-sub",{listing:okSub.listing}));
 const okList=await e.command(command(who(2),"list-100","list",{name:"minroot",price:"100.000000"})) as any;
 const okOpen=await e.command(command(who(2),"open-100","open",{name:"minauc",reserve:"100.000000"})) as any;
 assert.equal(e.state().auctions[okList.auction]!.reserve,"100000000");
 assert.equal(e.state().auctions[okOpen.auction]!.reserve,"100000000");

 // Grandfathered 50 POA fixed sale and 50 POA subname listing still buy & settle cleanly!
 await fund({e,net} as any,3,"100.000000","gf-f");
 await e.command(command(who(3),"gf-buy","buy",{auction:grandFixed.auction,amount:"50.000000"}));
 assert.equal(e.state().auctions[grandFixed.auction]!.status,"SETTLING");
 const subReg=subRegistration(engine,3,"shop.grandsub","50000000",{requestId:"gf-sub"});
 const boughtSub=await e.command(command(who(3),"gs-buy","buy-sub",{listing:grandSub.listing,name:"shop.grandsub",amount:"50.000000",registration:subReg})) as any;
 assert.equal(boughtSub.issued,"shop.grandsub");
 assert.equal(owner(engine,"shop.grandsub"),who(3));
 for (let i=0;i<6;i++) await e.tick();
 assert.equal(e.state().auctions[grandFixed.auction]!.status,"COMPLETE");
 assert.equal(owner(engine,"grandfixed"),who(3));
 invariant(e.state());
 replay(journal.rows,policy);
});

test("subnames: direct root transfer lets new owner cancel stale listing, auto-closes on new list-sub/list/open/seed, and supports closeStaleSubListings",async()=>{
 const issueRoot=(eng:Engine,buyer:number,name:string)=>{
  const body={domain:"poa-domains.local.intent.v1",revision:eng.config.revision,chainId:CHAIN,genesisHash:eng.config.genesisHash,registryId:eng.registryId,policyHash:eng.policyHash,normalizationHash:eng.config.normalizationHash,
   signer:who(buyer),coSigners:[],requestId:"issue-"+name,nonce:eng.nextNonce(who(buyer)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"issueFromTreasury",
   params:{name,asset:"POA",price:poaNewNamePriceMicros("standard"),expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}};
  assert.equal(eng.submitEscrowIssue(signBody(body,[key(buyer)])).status,"succeeded");
 };
 const directTransfer=(eng:Engine,from:number,to:number,name:string,reqId:string)=>{
  const s0=eng.snapshot(),d=s0.deeds[s0.names[name]!.activeId!]!;
  const body={domain:"poa-domains.local.intent.v1",revision:eng.config.revision,chainId:CHAIN,genesisHash:eng.config.genesisHash,registryId:eng.registryId,policyHash:eng.policyHash,normalizationHash:eng.config.normalizationHash,
   signer:who(from),coSigners:[],requestId:reqId,nonce:eng.nextNonce(who(from)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"transfer",params:{name,expectedDeedId:d.id,expectedVersion:d.version,recipient:who(to)}};
  assert.equal(eng.submit(signBody(body,[key(from)])).status,"succeeded");
 };

 // 1) New owner explicitly cancels stale listing (even while paused); unrelated third party still refused.
 {
  const f=subFixture();
  const {listing}=await f.e.command(command(who(2),"l1","list-sub",{parent:"parent",price:"100.000000"})) as any;
  assert.equal(f.e.isSubListingLive(f.e.state().subListings![listing]!),true);
  assert.deepEqual(f.e.closeStaleSubListings("parent"),[],"live listing is never closed");
  await assert.rejects(f.e.command(command(who(4),"c-pre","cancel-sub",{listing})),/ESCROW_CANCEL_NOT_ALLOWED/);
  directTransfer(f.engine,2,4,"parent","xfer-cancel-1");
  assert.equal(f.e.isSubListingLive(f.e.state().subListings![listing]!),false);
  await assert.rejects(f.e.command(command(who(3),"c-third","cancel-sub",{listing})),/ESCROW_CANCEL_NOT_ALLOWED/,"non-owner third party cannot cancel stale listing");
  await f.e.pause(true);
  await f.e.command(command(who(4),"c-newowner","cancel-sub",{listing}));
  assert.equal(f.e.state().subListings![listing]!.status,"CANCELLED");
  invariant(f.e.state());replay(f.journal.rows,policy);
 }

 // 2) New owner opens their own list-sub directly without waiting on previous owner; sold history preserved.
 {
  const f=subFixture();await fund(f as any,3,"300.000000");
  const {listing:oldId}=await f.e.command(command(who(2),"l-old","list-sub",{parent:"parent",price:"100.000000"})) as any;
  await f.e.command(command(who(3),"buy-1","buy-sub",{listing:oldId,name:"first.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"first.parent","100000000",{},"buy-1")}));
  directTransfer(f.engine,2,4,"parent","xfer-relist-1");
  const {listing:newId}=await f.e.command(command(who(4),"l-new","list-sub",{parent:"parent",price:"150.000000"})) as any;
  assert.notEqual(newId,oldId);
  assert.equal(f.e.state().subListings![oldId]!.status,"CANCELLED");
  assert.deepEqual(f.e.state().subListings![oldId]!.sold.map(x=>x.name),["first.parent"],"sold history preserved");
  assert.equal(f.e.state().subListings![newId]!.status,"OPEN");
  assert.equal(f.e.state().subListings![newId]!.seller,who(4));
  // Duplicate live list-sub by the new owner is still blocked.
  await assert.rejects(f.e.command(command(who(4),"l-dup","list-sub",{parent:"parent",price:"160.000000"})),/ESCROW_SUB_LISTED/);
  // Buyer can now purchase under the new owner's listing.
  await f.e.command(command(who(3),"buy-2","buy-sub",{listing:newId,name:"second.parent",amount:"150.000000",registration:subRegistration(f.engine,3,"second.parent","150000000",{},"buy-2")}));
  assert.equal(owner(f.engine,"second.parent"),who(3));
  invariant(f.e.state());replay(f.journal.rows,policy);
 }

 // 3) New owner lists (fixed) or opens (auction) the root directly without waiting on previous owner; live subname listing still blocks.
 {
  const f=subFixture();
  issueRoot(f.engine,2,"parent2");
  const {listing:sub1}=await f.e.command(command(who(2),"ls1","list-sub",{parent:"parent",price:"100.000000"})) as any;
  const {listing:sub2}=await f.e.command(command(who(2),"ls2","list-sub",{parent:"parent2",price:"100.000000"})) as any;
  // Live subname sale still blocks list & open.
  await assert.rejects(f.e.command(command(who(2),"blk-l","list",{name:"parent",price:"100.000000"})),/ESCROW_ENCUMBERED_TITLE/);
  await assert.rejects(f.e.command(command(who(2),"blk-o","open",{name:"parent2",reserve:"100.000000"})),/ESCROW_ENCUMBERED_TITLE/);
  // After direct transfers to who(4), stale subname listings auto-close and list/open succeed.
  directTransfer(f.engine,2,4,"parent","xfer-list-1");
  directTransfer(f.engine,2,4,"parent2","xfer-open-1");
  const fixedRes=await f.e.command(command(who(4),"ok-l","list",{name:"parent",price:"120.000000"})) as any;
  const aucRes=await f.e.command(command(who(4),"ok-o","open",{name:"parent2",reserve:"120.000000"})) as any;
  assert.equal(f.e.state().subListings![sub1]!.status,"CANCELLED");
  assert.equal(f.e.state().subListings![sub2]!.status,"CANCELLED");
  assert.equal(f.e.state().auctions[fixedRes.auction]!.status,"OPEN");
  assert.equal(f.e.state().auctions[aucRes.auction]!.status,"OPEN");
  invariant(f.e.state());replay(f.journal.rows,policy);
 }

 // 4) Transfer out and back increments ownerVersion: old listing becomes stale even for same seller; closeStaleSubListings & seedInventoryAuctions handle stale vs live cleanly.
 {
  const f=subFixture();
  issueRoot(f.engine,2,"other");
  issueRoot(f.engine,2,"seedroot");
  const {listing:lParent}=await f.e.command(command(who(2),"ls-p","list-sub",{parent:"parent",price:"100.000000"})) as any;
  const {listing:lOther}=await f.e.command(command(who(2),"ls-o","list-sub",{parent:"other",price:"100.000000"})) as any;
  const {listing:lSeed}=await f.e.command(command(who(2),"ls-s","list-sub",{parent:"seedroot",price:"100.000000"})) as any;
  // Transfer parent to who(4) and back to who(2): same seller, newer ownerVersion => stale!
  directTransfer(f.engine,2,4,"parent","xfer-rt-1");
  directTransfer(f.engine,4,2,"parent","xfer-rt-2");
  assert.equal(f.e.isSubListingLive(f.e.state().subListings![lParent]!),false);
  // closeStaleSubListings("other") leaves non-matching parent untouched.
  assert.deepEqual(f.e.closeStaleSubListings("other"),[]);
  assert.equal(f.e.state().subListings![lParent]!.status,"OPEN");
  // closeStaleSubListings("parent") closes only parent's stale listing and preserves live other.
  assert.deepEqual(f.e.closeStaleSubListings("parent"),[lParent]);
  assert.equal(f.e.state().subListings![lParent]!.status,"CANCELLED");
  assert.equal(f.e.state().subListings![lOther]!.status,"OPEN");
  // Repeat call is a zero-journal no-op.
  const seqAfterClose=f.e.state().sequence;
  assert.deepEqual(f.e.closeStaleSubListings(),[]);
  assert.equal(f.e.state().sequence,seqAfterClose);
  // seedInventoryAuctions skips live subListing on seedroot, then auto-closes stale subListing after transfer to who(4).
  assert.deepEqual(f.e.seedInventoryAuctions(who(2),[{name:"seedroot",reserve:"100.000000"}],"seed-live"),[]);
  directTransfer(f.engine,2,4,"seedroot","xfer-seed-1");
  const seeded=f.e.seedInventoryAuctions(who(4),[{name:"seedroot",reserve:"100.000000"}],"seed-after-xfer");
  assert.equal(seeded.length,1);
  assert.equal(f.e.state().subListings![lSeed]!.status,"CANCELLED");
  // closeStaleSubListings() with no parent closes any remaining stale listing across all parents.
  directTransfer(f.engine,2,4,"other","xfer-other-1");
  assert.deepEqual(f.e.closeStaleSubListings(),[lOther]);
  assert.equal(f.e.state().subListings![lOther]!.status,"CANCELLED");
  invariant(f.e.state());replay(f.journal.rows,policy);
 }
});

test("subnames: owner price updates apply strictly to future mints with zero effect on already-minted permanent subdomains or past sale prices",async()=>{
 const f=subFixture();
 await fund(f as any,3,"150.000000","b3");
 await fund(f as any,4,"300.000000","b4");

 // 1) Owner sets initial subdomain price to 100 POA and buyer 3 mints first.parent.
 const {listing:oldId}=await f.e.command(command(who(2),"fp-list-1","list-sub",{parent:"parent",price:"100.000000"})) as any;
 await f.e.command(command(who(3),"fp-buy-1","buy-sub",{
  listing:oldId,name:"first.parent",amount:"100.000000",
  registration:subRegistration(f.engine,3,"first.parent","100000000",{},"fp-buy-1"),
 }));
 const firstBefore=f.engine.resolve("first.parent").deed;
 assert.equal(firstBefore.owner,who(3));
 assert.equal(firstBefore.rights.kind,"permanent");

 // 2) In-place price overwrite without cancelling is rejected (ESCROW_SUB_LISTED).
 await assert.rejects(
  f.e.command(command(who(2),"fp-dup","list-sub",{parent:"parent",price:"250.000000"})),
  /ESCROW_SUB_LISTED/,
 );

 // 3) Owner changes FUTURE price to 250 POA via cancel-sub + list-sub.
 await f.e.command(command(who(2),"fp-cancel-1","cancel-sub",{listing:oldId}));
 const {listing:newId}=await f.e.command(command(who(2),"fp-list-2","list-sub",{parent:"parent",price:"250.000000"})) as any;
 assert.notEqual(newId,oldId);

 // 4) Past subdomain first.parent is completely unaffected: permanent deed, owner, version, and original 100 POA sale record intact.
 const firstAfter=f.engine.resolve("first.parent").deed;
 assert.deepEqual(firstAfter,firstBefore);
 assert.equal(f.e.state().subListings![oldId]!.status,"CANCELLED");
 assert.equal(f.e.state().subListings![oldId]!.price,"100000000");
 assert.deepEqual(f.e.state().subListings![oldId]!.sold.map(x=>x.name),["first.parent"]);

 // 5) Parent owner CANNOT unilaterally revoke, transfer, or re-mint already-minted first.parent.
 const revokeByParent=signBody({
  domain:DOMAIN,revision:f.engine.config.revision,chainId:CHAIN,genesisHash:f.engine.config.genesisHash,
  registryId:f.engine.registryId,policyHash:f.engine.policyHash,normalizationHash:f.engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"fp-parent-revoke",nonce:f.engine.nextNonce(who(2)),notBefore:0,deadline:2000000000,
  maxTotal:"0",maxNetworkFee:"0",action:"revokeChild",
  params:{name:"first.parent",expectedDeedId:firstAfter.id,expectedVersion:firstAfter.version,parentOwnerVersion:f.engine.resolve("parent").deed.ownerVersion},
 },[key(2)]);
 assert.equal(f.engine.submit(revokeByParent).status,"rejected");
 assert.equal(f.engine.resolve("first.parent").deed.owner,who(3));

 // 6) Future purchases reject old listing (ESCROW_SUB_CLOSED) and reject old price on new listing (ESCROW_PRICE).
 await assert.rejects(
  f.e.command(command(who(4),"fp-buy-old-id","buy-sub",{
   listing:oldId,name:"second.parent",amount:"100.000000",
   registration:subRegistration(f.engine,4,"second.parent","100000000",{},"fp-buy-old-id"),
  })),
  /ESCROW_SUB_CLOSED/,
 );
 await assert.rejects(
  f.e.command(command(who(4),"fp-buy-old-price","buy-sub",{
   listing:newId,name:"second.parent",amount:"100.000000",
   registration:subRegistration(f.engine,4,"second.parent","100000000",{},"fp-buy-old-price"),
  })),
  /ESCROW_PRICE/,
 );

 // 7) Future purchase at new 250 POA price succeeds; public subnameView preserves BOTH historical 100 POA and live 250 POA listings!
 await f.e.command(command(who(4),"fp-buy-2","buy-sub",{
  listing:newId,name:"second.parent",amount:"250.000000",
  registration:subRegistration(f.engine,4,"second.parent","250000000",{},"fp-buy-2"),
 }));
 assert.equal(owner(f.engine,"second.parent"),who(4));
 assert.equal(owner(f.engine,"first.parent"),who(3));
 const view=subnameView(f.e.state(),"parent");
 const liveRow=view.find(x=>x.id===newId)!;
 const oldRow=view.find(x=>x.id===oldId)!;
 assert.equal(liveRow.status,"OPEN");
 assert.equal(liveRow.price,"250.000000");
 assert.deepEqual(liveRow.sold.map(x=>x.name),["second.parent"]);
 assert.equal(oldRow.status,"CANCELLED");
 assert.equal(oldRow.price,"100.000000");
 assert.deepEqual(oldRow.sold.map(x=>x.name),["first.parent"]);
 invariant(f.e.state());replay(f.journal.rows,policy);
});

test("command('intent') verifies gate+fresh without running full reconcileAt/cut/sweep, and serialBounded fails fast with zero ghost writes",async()=>{
 const f=fixture();
 let cutCalls=0,incomingCalls=0;
 const origCut=f.net.cut.bind(f.net);
 f.net.cut=async(w,ids,s)=>{cutCalls++;return origCut(w,ids,s);};
 f.net.incoming=async()=>{incomingCalls++;return [];};

 // 1) intent must NOT trigger cut() or incoming() sweep.
 const r=await f.e.command(command(who(3),"fast-intent","intent",{amount:"100.000000"})) as any;
 assert.match(r.intent,/^[0-9a-f]{64}$/);
 assert.equal(cutCalls,0,"intent must not run full wallet cut()");
 assert.equal(incomingCalls,0,"intent must not run incoming deposit sweep");

 // 2) Another payer's command (e.g. open) must NOT sweep unrelated abandoned open intents from who(3).
 await f.e.command(command(who(2),"open-no-sweep","open",{name:"nosweep",reserve:"100.000000"}));
 assert.equal(cutCalls,1,"open still reconciles wallet cut()");
 assert.equal(incomingCalls,0,"open by who(2) does not sweep who(3)'s abandoned open intent");

 // 3) serialBounded rejects promptly with ESCROW_NETWORK_HELD when queue stays occupied, and NEVER runs a ghost write later.
 let releaseStatus!:()=>void;
 const blockStatus=new Promise<void>(resolve=>{releaseStatus=resolve;});
 const storage=mockSQLiteStorage();
 const j=new SQLiteEscrowJournal(storage.storage,policy);
 const net2=new MockNetwork();
 const titles2={terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),validate:()=>{},commit:()=>{}};
 const e2=new Escrow(j,net2,signer(),titles2,policy,()=>net2.now,()=>true,undefined,()=>true,()=>true,undefined,40);
 await e2.pause(false);
 const origSt2=net2.status.bind(net2);
 let blockOnce=true;
 net2.status=async()=>{if(blockOnce){blockOnce=false;await blockStatus;}return origSt2();};
 const inFlightTick=e2.tick();
 await assert.rejects(
  e2.command(command(who(3),"ghost-intent","intent",{amount:"100.000000"})),
  /ESCROW_NETWORK_HELD/,
 );
 // Release the blocked tick and confirm ghost-intent was NEVER written after timing out!
 releaseStatus();
 await inFlightTick;
 assert.equal(Object.keys(e2.state().deposits).length,0,"timed-out queued command must never execute as a ghost write");
 assert.equal(Object.keys(e2.state().requests).length,0,"timed-out queued command must not consume its idempotency key");
 // Retrying the exact same command once unblocked succeeds cleanly.
 const ok=await e2.command(command(who(3),"ghost-intent","intent",{amount:"100.000000"})) as any;
 assert.match(ok.intent,/^[0-9a-f]{64}$/);
});

test("sweepPendingDeposits skips archived txs via O(1) archive.hasTxId, caches finalized non-matches, and caps per-sweep lookups",async()=>{
 const storage=mockSQLiteStorage();
 const j=new SQLiteEscrowJournal(storage.storage,policy);
 const net=new MockNetwork();
 const titles={terms:()=>({reserve:"1.000000",window:1000,quiet:1000}),validate:()=>{},commit:()=>{}};
 const e=new Escrow(j,net,signer(),titles,policy,()=>net.now,()=>true);
 await e.pause(false);

 // Seed one archived tx in escrow_archived_txs + one finalized unsolicited tx + one wrong-amount tx + 15 extra incoming txs.
 const archivedTx="a".repeat(64);
 j.archive.writeBatch({txs:[{txid:archivedTx,kind:"credited",senderNonce:`${who(4)}:1`,memo:"poadomains:"+"1".repeat(64),amount:"1000000",height:1}]});
 const openRes=await e.command(command(who(3),"sweep-open","intent",{amount:"10.000000"})) as any;
 const openIntent:string=openRes.intent;

 const dustBody=depositBody(4,policy.wallet,"1.000000","unsolicited-dust",10);
 const dustId=net.add(dustBody,5,true);

 const wrongAmtBody=depositBody(3,policy.wallet,"9.000000",openIntent,11);
 const wrongAmtId=net.add(wrongAmtBody,5,true);

 const matchBody=depositBody(3,policy.wallet,"10.000000",openIntent,12);
 const matchId=net.add(matchBody,5,true);

 // Also create a second unpaid intent so sweep stays active on tick #2.
 await e.command(command(who(4),"sweep-open-2","intent",{amount:"20.000000"}));

 // 14 synthetic unknown txids beyond the cap so MAX_SWEEP_LOOKUPS=12 bounds per-tick lookups.
 const extras=Array.from({length:14},(_,i)=>(i+10).toString(16).padStart(64,"0"));
 const lookedUp:string[]=[];
 const origLookup=net.lookup.bind(net);
 net.incoming=async()=>[archivedTx,dustId,wrongAmtId,matchId,...extras];
 net.lookup=async(id:string)=>{lookedUp.push(id);return origLookup(id);};

 await e.reconcile();
 assert.equal(lookedUp.includes(archivedTx),false,"archived tx must be skipped via archive.hasTxId without HTTP lookup");
 assert.ok(lookedUp.length<=12,`per-sweep lookups capped at 12 (got ${lookedUp.length})`);
 assert.equal(e.state().deposits[openIntent]!.tx,matchId,"matching open deposit still auto-credited");
 assert.equal(e.state().available[who(3)],"10000000");

 // Second reconcile: dustId, wrongAmtId (cached in sweepSkipped), matchId (now in s.credited), and archivedTx are ALL skipped!
 lookedUp.length=0;
 net.incoming=async()=>[archivedTx,dustId,wrongAmtId,matchId];
 await e.reconcile();
 assert.deepEqual(lookedUp,[],"subsequent sweep makes zero redundant lookups for archived/credited/non-matching txs");
});

test("payout context recovers safely via checkpoint-signed snapshot nonce when >=100 incoming deposits push last outgoing tx off explorer window",async()=>{
 const W=policy.wallet;
 const out=signedV2(1,who(3),"2.000000","poadomains:refund-out",2360,CUTOFF_V2-500),outId=txid(out);
 const p1="b".repeat(64),p2="c".repeat(64);
 const row=(b:any,o:any={})=>({id:txid(b),type:b.type,from_addr:b.from,to_addr:b.to,amount:b.amount,epoch:null,ts:b.ts,atts:5,final:1,...o});
 // 100 strictly-incoming deposits newest-first, oldest (index 99) at CUTOFF_V2 - 200 (<= CUTOFF_V2, >= out.ts).
 const incoming100=Array.from({length:100},(_,i)=>row(signedV2(3,W,"100.000000",`poadomains:in-${i}`,i+1,CUTOFF_V2-101-i)));
 const snapOk={
  params:{chain_id:CHAIN},
  checkpoint:{height:10,state_root:root,cutoff:{ts:CUTOFF_V2},state:{nonces:{[W]:2360}}},
 };
 const build=(o:{addr?:any,snap?:any,tx?:any,receipt?:any}={})=>v2Net({
  "/api/status":statusV2(),"/api/network/facts":factsV2,
  [`/api/explorer/address/${W}`]:o.addr??{address:W,balance:"511716.805648",balance_as_of:{checkpoint_height:10},txs:incoming100},
  [`/api/explorer/tx/${outId}`]:o.tx??explorerV2(out),
  [`/api/receipt/${outId}`]:o.receipt??receiptV2(outId),
  "/api/snapshot":o.snap??snapOk,
  "/api/explorer/txs":[{id:p1,final:1,atts:5},{id:p2,final:1,atts:6}],
  [`/api/receipt/${p1}`]:receiptV2(p1),[`/api/receipt/${p2}`]:receiptV2(p2),
 });

 // Happy path: 100 incoming txs + verified knownTxid + matching snapshot checkpoint nonce 2360 => nextNonce 2361!
 const ctx=await build().context(W,outId);
 assert.equal(ctx.nextNonce,2361);
 assert.deepEqual(ctx.parents,[p1,p2]);
 assert.equal(ctx.cutoff,CUTOFF_V2);

 // Fail-closed security invariants:
 // 1) Foreign spend before checkpoint (snapshot nonce 2361 !== knownTxid nonce 2360) => ESCROW_NONCE_CONTEXT!
 await assert.rejects(
  build({snap:{params:{chain_id:CHAIN},checkpoint:{height:10,state_root:root,cutoff:{ts:CUTOFF_V2},state:{nonces:{[W]:2361}}}}}).context(W,outId),
  /ESCROW_NONCE_CONTEXT/,
  "foreign spend mismatching snapshot nonce must halt",
 );
 // 2) Gap after cutoff (oldest of 100 incoming txs is AFTER cutoff) => ESCROW_NONCE_CONTEXT!
 const postCutoff100=Array.from({length:100},(_,i)=>row(signedV2(3,W,"100.000000",`poadomains:post-${i}`,i+1,CUTOFF_V2+200-i)));
 await assert.rejects(
  build({addr:{address:W,balance:"511716.805648",balance_as_of:{checkpoint_height:10},txs:postCutoff100}}).context(W,outId),
  /ESCROW_NONCE_CONTEXT/,
  "100 post-cutoff incoming txs leave an unobserved gap after cutoff and must hold",
 );
 // 3) Snapshot wrong checkpoint height or mismatched state_root => ESCROW_NONCE_CONTEXT!
 await assert.rejects(
  build({snap:{params:{chain_id:CHAIN},checkpoint:{height:9,state_root:root,cutoff:{ts:CUTOFF_V2},state:{nonces:{[W]:2360}}}}}).context(W,outId),
  /ESCROW_NONCE_CONTEXT/,
 );
 await assert.rejects(
  build({snap:{params:{chain_id:CHAIN},checkpoint:{height:10,state_root:"e".repeat(64),cutoff:{ts:CUTOFF_V2},state:{nonces:{[W]:2360}}}}}).context(W,outId),
  /ESCROW_NONCE_CONTEXT/,
 );
 // 4) knownTxid newer than oldestListedTs => ESCROW_NONCE_CONTEXT!
 const newerOut=signedV2(1,who(3),"2.000000","poadomains:refund-newer",2360,CUTOFF_V2-50),newerId=txid(newerOut);
 await assert.rejects(
  v2Net({
   "/api/status":statusV2(),"/api/network/facts":factsV2,
   [`/api/explorer/address/${W}`]:{address:W,balance:"511716.805648",balance_as_of:{checkpoint_height:10},txs:incoming100},
   [`/api/explorer/tx/${newerId}`]:explorerV2(newerOut),[`/api/receipt/${newerId}`]:receiptV2(newerId),
   "/api/snapshot":snapOk,
   "/api/explorer/txs":[{id:p1,final:1,atts:5},{id:p2,final:1,atts:6}],
   [`/api/receipt/${p1}`]:receiptV2(p1),[`/api/receipt/${p2}`]:receiptV2(p2),
  }).context(W,newerId),
  /ESCROW_NONCE_CONTEXT/,
 );
 // 5) Unaligned address checkpoint height => ESCROW_ENROLLED_SENDER_REQUIRED!
 await assert.rejects(
  build({addr:{address:W,balance:"511716.805648",balance_as_of:{checkpoint_height:9},txs:incoming100}}).context(W,outId),
  /ESCROW_ENROLLED_SENDER_REQUIRED/,
 );
});

test("PoaHttpNetwork.cut enforces CUT_TOTAL_TIMEOUT_MS between batches while still persisting already-verified covered txs",async()=>{
 const W=policy.wallet;
 const bodies=Array.from({length:6},(_,i)=>signedV2(3,W,"1.000000",`poadomains:cut-t-${i}`,i+1,CUTOFF_V2-10-i));
 const ids=bodies.map(txid);
 const routes:Record<string,any>={
  "/api/status":statusV2(),"/api/network/facts":factsV2,
  [`/api/explorer/address/${W}`]:{address:W,balance:"6.000000",balance_as_of:{checkpoint_height:10},txs:[]},
 };
 for(const b of bodies){const id=txid(b);routes[`/api/explorer/tx/${id}`]=explorerV2(b);routes[`/api/receipt/${id}`]=receiptV2(id);}
 let clockNow=NOW_V2;
 const stored=new Map<string,number>();
 const cache={
  get:(_w:string,q:readonly string[])=>{const m=new Map<string,number>();for(const id of q)if(stored.has(id))m.set(id,stored.get(id)!);return m;},
  set:(_w:string,entries:readonly [string,number][])=>{for(const [id,h] of entries)stored.set(id,h);},
 };
 let txFetches=0;
 const req=(async(input:any)=>{
  const p=new URL(input).pathname;
  if(p.startsWith("/api/explorer/tx/")){txFetches++;if(txFetches===3)clockNow+=25_000;}
  const hit=routes[p];
  return hit!==undefined?Response.json(hit):new Response("not found",{status:404});
 }) as typeof fetch;
 const net=new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>clockNow,undefined,cache);
 const st=await net.status();
 await assert.rejects(net.cut(W,ids,st),/ESCROW_NETWORK_HELD/);
 // First batch of 3 txs was persisted to cache before the timeout cut off batch 2!
 assert.equal(stored.size,3,"already-verified batch must survive cut timeout");
});

test("PoaHttpNetwork.observe treats dual-404 receipt as unseen even when read-node explorer/tx returns 503 origin busy",async()=>{
 const W=policy.wallet;
 const knownBody=signedV2(3,W,"10.000000","poadomains:known-dep",1,CUTOFF_V2-50),knownId=txid(knownBody);
 const unseenId="d".repeat(64);
 const makeNet=(mode:"dual-404-receipt"|"receipt-exists-tx-503"|"receipt-503-one-route")=>{
  const req=(async(input:any)=>{
   const p=new URL(input).pathname;
   if(p==="/api/status")return Response.json(statusV2());
   if(p==="/api/network/facts")return Response.json(factsV2);
   if(p===`/api/explorer/address/${W}`)return Response.json({address:W,balance:"10.000000",balance_as_of:{checkpoint_height:10},txs:[]});
   if(p===`/api/explorer/tx/${knownId}`)return Response.json(explorerV2(knownBody));
   if(p===`/api/receipt/${knownId}`||p===`/chain/${CHAIN}/api/receipt/${knownId}`)return Response.json(receiptV2(knownId));
   // Unseen tx: read-node v0.2 /api/explorer/tx returns 503 origin busy and /chain/.../explorer/tx is paused (503).
   if(p===`/api/explorer/tx/${unseenId}`)return Response.json({error:"origin busy"},{status:503});
   if(p===`/chain/${CHAIN}/api/explorer/tx/${unseenId}`)return Response.json({error:"paused"},{status:503});
   if(p===`/chain/${CHAIN}/api/receipt/${unseenId}`){
    if(mode==="receipt-exists-tx-503")return Response.json(receiptV2(unseenId));
    if(mode==="receipt-503-one-route")return Response.json({error:"busy"},{status:503});
    return Response.json({error:"unknown txid"},{status:404});
   }
   if(p===`/api/receipt/${unseenId}`){
    if(mode==="receipt-exists-tx-503")return Response.json(receiptV2(unseenId));
    return Response.json({error:"unknown txid"},{status:404});
   }
   return new Response("not found",{status:404});
  }) as typeof fetch;
  return new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>NOW_V2);
 };
 // 1) Dual-404 receipt + 503 explorer/tx => unseen (null), and cut() reconciles cleanly without ESCROW_NODE_HTTP!
 const netOk=makeNet("dual-404-receipt");
 assert.equal(await netOk.lookup(unseenId),null,"authoritative dual-404 receipt must return null even if explorer/tx returns 503");
 const st=await netOk.status();
 const cut=await netOk.cut(W,[knownId,unseenId],st);
 assert.deepEqual(cut.covered,[knownId],"cut includes covered tx and skips unseen UNKNOWN tx without throwing ESCROW_NODE_HTTP");
 // 2) If receipt DOES exist (200) while explorer/tx returns 503 => fail closed (ESCROW_NODE_HTTP)!
 await assert.rejects(makeNet("receipt-exists-tx-503").lookup(unseenId),/ESCROW_NODE_HTTP/);
 // 3) If one receipt route fails with 503 while the other 404s => fail closed (ESCROW_NODE_HTTP)!
 await assert.rejects(makeNet("receipt-503-one-route").lookup(unseenId),/ESCROW_NODE_HTTP/);
});

test("PoaHttpNetwork.observe treats node-rejected receipt as unseen when explorer/tx returns 503, but fails closed on contradictory flags or wrong txid",async()=>{
 const W=policy.wallet;
 const knownBody=signedV2(3,W,"10.000000","poadomains:known-rej",1,CUTOFF_V2-50),knownId=txid(knownBody);
 const rejId="e".repeat(64);
 const makeNet=(rejReceipt:Record<string,unknown>)=>{
  const req=(async(input:any)=>{
   const p=new URL(input).pathname;
   if(p==="/api/status")return Response.json(statusV2());
   if(p==="/api/network/facts")return Response.json(factsV2);
   if(p===`/api/explorer/address/${W}`)return Response.json({address:W,balance:"10.000000",balance_as_of:{checkpoint_height:10},txs:[]});
   if(p===`/api/explorer/tx/${knownId}`)return Response.json(explorerV2(knownBody));
   if(p===`/api/receipt/${knownId}`||p===`/chain/${CHAIN}/api/receipt/${knownId}`)return Response.json(receiptV2(knownId));
   if(p===`/api/explorer/tx/${rejId}`)return Response.json({error:"origin busy"},{status:503});
   if(p===`/chain/${CHAIN}/api/explorer/tx/${rejId}`)return Response.json({error:"paused"},{status:503});
   if(p===`/chain/${CHAIN}/api/receipt/${rejId}`||p===`/api/receipt/${rejId}`)return Response.json(rejReceipt);
   return new Response("not found",{status:404});
  }) as typeof fetch;
  return new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>NOW_V2);
 };
 // 1) Node-rejected receipt (both with and without txid field, matching minepoa.com /go.md) => null, and cut() reconciles cleanly!
 const netRej=makeNet({status:"rejected",code:"bad_nonce",error:"bad nonce",from:W,nonce:2361,next_nonce:2361});
 assert.equal(await netRej.lookup(rejId),null);
 const st=await netRej.status();
 const cut=await netRej.cut(W,[knownId,rejId],st);
 assert.deepEqual(cut.covered,[knownId]);
 assert.equal(await makeNet({txid:rejId,status:"rejected",code:"nonce_slot_used"}).lookup(rejId),null);
 // 2) Contradictory flags or mismatched txid or non-rejected queued receipt => still fail closed (ESCROW_NODE_HTTP)!
 await assert.rejects(makeNet({status:"rejected",checkpoint_covered:true}).lookup(rejId),/ESCROW_NODE_HTTP/);
 await assert.rejects(makeNet({status:"rejected",valid_in_open_window:true}).lookup(rejId),/ESCROW_NODE_HTTP/);
 await assert.rejects(makeNet({txid:"f".repeat(64),status:"rejected"}).lookup(rejId),/ESCROW_NODE_HTTP/);
 await assert.rejects(makeNet({txid:rejId,status:"queued"}).lookup(rejId),/ESCROW_NODE_HTTP/);
});

test("payout context 100-row snapshot fallback accepts synthetic checkpoint root from /chain/.../api/status and verifies cutoff",async()=>{
 const W=policy.wallet;
 const out=signedV2(1,who(3),"2.000000","poadomains:refund-synth",2360,CUTOFF_V2-500),outId=txid(out);
 const p1="b".repeat(64),p2="c".repeat(64);
 const row=(b:any)=>({id:txid(b),type:b.type,from_addr:b.from,to_addr:b.to,amount:b.amount,epoch:null,ts:b.ts,atts:5,final:1});
 const incoming100=Array.from({length:100},(_,i)=>row(signedV2(3,W,"100.000000",`poadomains:syn-${i}`,i+1,CUTOFF_V2-101-i)));
 const chainStatusNoStateRoot={chain_id:CHAIN,K:5,txs:100,final:100,epochs_closed:151,checkpoint:{height:10,cutoff_ts:CUTOFF_V2}};
 const build=(snapCutoff:number)=>v2Net({
  [`/chain/${CHAIN}/api/status`]:chainStatusNoStateRoot,
  [`/chain/${CHAIN}/api/network-facts`]:{...factsV2,open_epoch:151},
  [`/api/explorer/address/${W}`]:{address:W,balance:"511716.805648",balance_as_of:{checkpoint_height:10},txs:incoming100},
  [`/api/explorer/tx/${outId}`]:explorerV2(out),
  [`/api/receipt/${outId}`]:receiptV2(outId),
  "/api/snapshot":{params:{chain_id:CHAIN},checkpoint:{height:10,state_root:"a".repeat(64),cutoff:{ts:snapCutoff},state:{nonces:{[W]:2360}}}},
  "/api/explorer/txs":[{id:p1,final:1,atts:5},{id:p2,final:1,atts:6}],
  [`/api/receipt/${p1}`]:receiptV2(p1),[`/api/receipt/${p2}`]:receiptV2(p2),
 });
 // Synthetic root from /chain/.../api/status + real state_root in snapshot with matching height & cutoff => nextNonce 2361!
 const ctx=await build(CUTOFF_V2).context(W,outId);
 assert.equal(ctx.nextNonce,2361);
 // Snapshot cutoff mismatch must still fail closed with ESCROW_NONCE_CONTEXT!
 await assert.rejects(build(CUTOFF_V2-1).context(W,outId),/ESCROW_NONCE_CONTEXT/);
});

test("tick() recovers provably-dead pre-cutoff UNKNOWN payout at exact same nonce while staying lookup-only post-cutoff and enforcing guards",async()=>{
 const f=fixture(),a=await auction(f);await settle(f,a);
 let cutoff=Math.floor(f.net.now/1000)-60;
 const origStatus=f.net.status.bind(f.net);
 const origContext=f.net.context.bind(f.net);
 f.net.status=async()=>({...(await origStatus()),cutoff});
 f.net.context=async()=>({...(await origContext()),cutoff});

 // 1) Initial submit times out -> UNKNOWN with body.ts > cutoff.
 f.net.mode="before-timeout";
 await f.e.tick();
 const stuck=Object.values(f.e.state().payments).find(p=>p.status==="UNKNOWN")!;
 assert.ok(stuck&&stuck.body&&stuck.txid);
 const oldTxid=stuck.txid,oldBody=stuck.body;
 assert.ok(oldBody.ts>cutoff);
 assert.equal(f.net.calls,1);

 // 2) While cutoff has NOT passed body.ts, repeated ticks stay strictly lookup-only (zero retries).
 for(let i=0;i<3;i++)await f.e.tick();
 assert.equal(f.net.calls,1,"must never retry while UNKNOWN body.ts >= cutoff");
 assert.equal(f.e.state().payments[stuck.id]!.txid,oldTxid);

 // 3) Advance checkpoint cutoff strictly past oldBody.ts.
 cutoff=oldBody.ts+30;
 f.net.now=(cutoff+10)*1000;
 f.net.mode="normal";

 // 3a) Nonce gap guard refuses re-sign when chain nextNonce !== oldBody.nonce.
 f.net.nonce=oldBody.nonce+1;
 await assert.rejects(f.e.tick(),/ESCROW_NONCE_GAP/);
 assert.equal(f.e.state().payments[stuck.id]!.txid,oldTxid);
 f.net.nonce=oldBody.nonce;

 // 3b) Concurrent appearance guard skips re-sign if lookup sees tx on recheck.
 let lookupCalls=0;
 const origLookup=f.net.lookup.bind(f.net);
 f.net.lookup=async(id:string)=>{
  lookupCalls++;
  if(id===oldTxid&&lookupCalls===2)return {id,body:oldBody,chain:CHAIN,valid:true,attestations:0,checkpoint:null};
  return origLookup(id);
 };
 await f.e.tick();
 assert.equal(f.e.state().payments[stuck.id]!.txid,oldTxid,"must not re-sign when recheck sees tx");
 f.net.lookup=origLookup;

 // 3c) Reconciliation deficit halts before re-signing.
 const g=fixture(),ga=await auction(g);await settle(g,ga);
 let gCut=Math.floor(g.net.now/1000)-60;
 const gOrigSt=g.net.status.bind(g.net),gOrigCtx=g.net.context.bind(g.net);
 g.net.status=async()=>({...(await gOrigSt()),cutoff:gCut});
 g.net.context=async()=>({...(await gOrigCtx()),cutoff:gCut});
 g.net.mode="before-timeout";await g.e.tick();
 const gStuck=Object.values(g.e.state().payments).find(p=>p.status==="UNKNOWN")!;
 gCut=gStuck.body!.ts+30;g.net.now=(gCut+10)*1000;g.net.mismatch=-1n;g.net.mode="normal";
 await assert.rejects(g.e.tick(),/ESCROW_RECONCILIATION_MISMATCH/);
 assert.equal(g.e.state().halt,"ASSET_LIABILITY_MISMATCH");
 assert.equal(g.net.submitted.length,0,"deficit halt must prevent re-signing");

 // 4) Happy path: tick() re-signs exact same (to, amount, memo, nonce=1) with fresh ts > cutoff and completes settlement!
 await f.e.tick();
 const resigned=f.e.state().payments[stuck.id]!;
 assert.equal(resigned.status,"UNKNOWN");
 assert.notEqual(resigned.txid,oldTxid,"new txid reflects fresh ts");
 assert.equal(resigned.body!.nonce,oldBody.nonce,"must reuse exact same nonce");
 assert.equal(resigned.body!.to,oldBody.to);
 assert.equal(resigned.body!.amount,oldBody.amount);
 assert.equal(resigned.body!.memo,oldBody.memo);
 assert.ok(resigned.body!.ts>=cutoff+1,"fresh ts strictly post-cutoff");
 assert.equal(f.e.state().nonce,oldBody.nonce+1,"state.nonce must not advance on same-nonce re-sign");

 // Drain remaining fee payout and commit title transfer.
 for(let i=0;i<5;i++)await f.e.tick();
 assert.equal(f.owner(),who(3));
 assert.equal(f.count(),1);
 assert.deepEqual(f.net.submitted.map(b=>b.nonce),[1,2],"exact nonces [1,2] submitted, zero double-pay");
 invariant(replay(f.journal.rows,policy));
});

test("pre-cutoff UNKNOWN recovery survives before-submit and after-submit crashes without duplicate nonce",async()=>{
 for(const point of ["before-submit","after-submit"] as const){
  let armCrash=false;
  const f=fixture(p=>{if(armCrash&&p===point){armCrash=false;throw Error("RESIGN_CRASH");}});
  const a=await auction(f);await settle(f,a);
  let cutoff=Math.floor(f.net.now/1000)-60;
  const origStatus=f.net.status.bind(f.net),origCtx=f.net.context.bind(f.net);
  f.net.status=async()=>({...(await origStatus()),cutoff});
  f.net.context=async()=>({...(await origCtx()),cutoff});
  f.net.mode="before-timeout";await f.e.tick();
  const stuck=Object.values(f.e.state().payments).find(p=>p.status==="UNKNOWN")!;
  cutoff=stuck.body!.ts+30;f.net.now=(cutoff+10)*1000;f.net.mode="normal";armCrash=true;
  await assert.rejects(f.e.tick(),/RESIGN_CRASH/,point);
  const resumed=f.make();
  for(let i=0;i<6;i++)await resumed.tick();
  assert.equal(f.owner(),who(3),point);assert.equal(f.count(),1,point);
  assert.deepEqual(f.net.submitted.map(b=>b.nonce),[1,2],point);
  invariant(replay(f.journal.rows,policy));
 }
});

test("rebroadcast() re-signs pre-cutoff UNKNOWN payout at same nonce via status.cutoff or fallback ctx.cutoff",async()=>{
 for(const includeStatusCutoff of [true,false] as const){
  const f=fixture(),a=await auction(f);await settle(f,a);
  let cutoff=Math.floor(f.net.now/1000)-60;
  const origStatus=f.net.status.bind(f.net),origCtx=f.net.context.bind(f.net);
  f.net.status=async()=>{const s=await origStatus();return includeStatusCutoff?{...s,cutoff}:s;};
  f.net.context=async()=>({...(await origCtx()),cutoff});
  f.net.mode="before-timeout";await f.e.tick();
  const stuck=Object.values(f.e.state().payments).find(p=>p.status==="UNKNOWN")!;
  const oldTxid=stuck.txid!;
  cutoff=stuck.body!.ts+30;f.net.now=(cutoff+10)*1000;f.net.mode="normal";
  await f.e.rebroadcast();
  const after=f.e.state().payments[stuck.id]!;
  assert.notEqual(after.txid,oldTxid,`rebroadcast must re-sign pre-cutoff tx (statusCutoff=${includeStatusCutoff})`);
  assert.equal(after.body!.nonce,stuck.body!.nonce);
  for(let i=0;i<5;i++)await f.e.tick();
  assert.equal(f.owner(),who(3));assert.equal(f.count(),1);
  assert.deepEqual(f.net.submitted.map(b=>b.nonce),[1,2]);
  invariant(replay(f.journal.rows,policy));
 }
});

test("tick() drains SETTLING settlements one domain at a time (partially-paid first, then oldest closes first) ahead of other payouts",async()=>{
 const journal=new MemoryJournal(policy),net=new MockNetwork();
 const owners:Record<string,string>={d1:who(2),d2:who(2),d3:who(2)};
 const committedOrder:string[]=[];
 const titles={
  terms:(name:string,seller:string)=>{if(owners[name]!==seller)throw Error("ESCROW_TITLE");return {reserve:"1.000000",window:1000,quiet:1000,deedId:"1".repeat(64),ownerVersion:1};},
  validate:()=>{},commit:()=>{},
  validateAutoSettle:(name:string,seller:string)=>{if(owners[name]!==seller)throw Error("ESCROW_TITLE");},
  commitAutoSettle:(name:string,_seller:string,buyer:string)=>{owners[name]=buyer;committedOrder.push(name);},
  issueTerms:()=>({price:"100000000"}),validateIssue:()=>{},issue:()=>{},
 };
 const e=new Escrow(journal,net,signer(),titles,policy,()=>net.now,()=>true,undefined,()=>true);
 await e.pause(false);
 await fund({e,journal,net} as any,3,"300.000000","burst");

 // List and buy 3 fixed-price domains at staggered timestamps so d1 < d2 < d3.
 const l1=await e.command(command(who(2),"l1","list",{name:"d1",price:"10.000000"})) as any;
 const l2=await e.command(command(who(2),"l2","list",{name:"d2",price:"10.000000"})) as any;
 const l3=await e.command(command(who(2),"l3","list",{name:"d3",price:"10.000000"})) as any;
 net.now+=1000;await e.command(command(who(3),"b1","buy",{auction:l1.auction,amount:"10.000000"}));
 net.now+=1000;await e.command(command(who(3),"b2","buy",{auction:l2.auction,amount:"10.000000"}));
 net.now+=1000;await e.command(command(who(3),"b3","buy",{auction:l3.auction,amount:"10.000000"}));
 // Queue a withdrawal refund too (must wait behind all SETTLING sales).
 await e.command(command(who(3),"w-after","withdraw",{amount:"5.000000"}));

 // Simulate d3 already having its seller leg FINAL before a stall (like live glow/core.prompt/trade.agents).
 const d3Seller=e.state().payments[`seller-${l3.auction}`]!;
 const d3SellerBody=signer().transfer({type:"transfer",cid:CHAIN,from:policy.wallet,to:d3Seller.to,amount:decimal(BigInt(d3Seller.amount)),memo:`poadomains:${digest(d3Seller.id)}`,nonce:1,parents,ts:Math.floor(net.now/1000)});
 const d3SellerTx=net.add(d3SellerBody);net.nonce=2;
 journal.append("test-half-paid",{},s=>{
  const p=s.payments[d3Seller.id]!;
  Object.assign(p,{status:"FINAL",body:d3SellerBody,txid:d3SellerTx,day:new Date(net.now).toISOString().slice(0,10)});
  s.assets=String(BigInt(s.assets)-BigInt(p.amount));s.nonce=2;
 });

 // Tick 1+2: d3's fee leg runs FIRST (remaining=1 beats remaining=2) and completes d3 immediately!
 await e.tick();
 assert.equal(e.state().payments[`fee-${l3.auction}`]!.status,"UNKNOWN","partially-paid d3 fee runs first");
 await e.tick();
 assert.deepEqual(committedOrder,["d3"],"d3 title commits immediately after its fee finishes");
 // That same tick also started d1's seller leg (oldest closes among remaining=2).
 assert.equal(e.state().payments[`seller-${l1.auction}`]!.status,"UNKNOWN","oldest remaining settlement d1 starts next");
 assert.equal(e.state().payments[`seller-${l2.auction}`]!.status,"READY","d2 waits for d1 to finish both legs");

 // Tick 3+4: d1 finishes fee leg and commits title BEFORE d2 starts!
 await e.tick();
 assert.equal(e.state().payments[`fee-${l1.auction}`]!.status,"UNKNOWN","d1 fee runs immediately after d1 seller");
 await e.tick();
 assert.deepEqual(committedOrder,["d3","d1"],"d1 commits before d2 finishes");
 assert.equal(e.state().payments[`seller-${l2.auction}`]!.status,"UNKNOWN");

 // Tick 5+6: d2 finishes fee leg and commits, then withdrawal drains last.
 await e.tick();await e.tick();
 assert.deepEqual(committedOrder,["d3","d1","d2"]);
 await e.tick();
 assert.equal(Object.values(e.state().payments).every(p=>p.status==="FINAL"),true);
 invariant(replay(journal.rows,policy));
});

test("PoaHttpNetwork.observe skips explorer/tx on 404/rejected receipt, and submit() logs sanitized non-2xx responses without throwing",async()=>{
 const unseenId="a".repeat(64),rejId="b".repeat(64);
 let explorerCalls=0;
 const net=new PoaHttpNetwork(()=>true,(async(input:any,init:any)=>{
  const u=new URL(input);
  if(u.pathname.includes("/api/explorer/tx/")){explorerCalls++;return Response.json({error:"origin busy"},{status:503});}
  if(u.pathname.includes(`/receipt/${unseenId}`))return Response.json({error:"unknown txid"},{status:404});
  if(u.pathname.includes(`/receipt/${rejId}`))return Response.json({status:"rejected",code:"bad_ts"});
  if(u.pathname===`/chain/${CHAIN}/api/submit`){
   const parsed=JSON.parse(String(init?.body??"{}"));
   if(parsed.body?.nonce===1)return Response.json({ok:true},{status:202});
   if(parsed.body?.nonce===2)return Response.json({code:"bad_ts",error:"ts behind\ncheckpoint cutoff"},{status:400});
   if(parsed.body?.nonce===3)return new Response("x".repeat(1024),{status:500});
   return new Response(null,{status:302,headers:{location:"https://evil.example"}});
  }
  return new Response("not found",{status:404});
 }) as typeof fetch,{engine:root,params:root},()=>NOW_V2);

 assert.equal(await net.lookup(unseenId),null);
 assert.equal(await net.lookup(rejId),null);
 assert.equal(explorerCalls,0,"404 and rejected receipts must short-circuit before calling /api/explorer/tx");

 const logged:string[]=[];
 const origErr=console.error;
 console.error=(...args:unknown[])=>{logged.push(args.map(String).join(" "));};
 try{
  await net.submit(depositBody(1,who(2),"1.000000","ok-202",1));
  await net.submit(depositBody(1,who(2),"1.000000","bad-400",2));
  await net.submit(depositBody(1,who(2),"1.000000","err-500",3));
  await assert.rejects(net.submit(depositBody(1,who(2),"1.000000","redir-302",4)),/ESCROW_NODE_REDIRECT/);
 }finally{console.error=origErr;}
 const events=logged.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(Boolean);
 const e400=events.find((e:any)=>e.event==="escrow-submit-http"&&e.status===400);
 const e500=events.find((e:any)=>e.event==="escrow-submit-http"&&e.status===500);
 assert.ok(e400&&e400.code==="bad_ts"&&e400.error==="ts behind checkpoint cutoff"&&e400.nonce===2);
 assert.ok(e500&&e500.nonce===3);
});

test("network-facts tolerates CDN Age<=14400 while status enforces Age<=120, epoch-lag retries alternate facts, and warming+stale cools down for 45s with safe detail",async()=>{
 let now=NOW_V2;
 let factsAge="3600",statusAge:string|null=null,primary503=false,fallbackStale=false,primaryFactsEpoch=157,altFactsEpoch=157;
 const hits:Record<string,number>={};
 const count=(p:string)=>{hits[p]=(hits[p]??0)+1;};
 const liveStatus=(stale:boolean)=>({network:"PoA prototype",K:5,txs:2500,final:2400,invalid:0,epochs_closed:157,as_of:new Date(now-1000).toISOString(),checkpoint_height:2367110,state_root:root,...(stale?{stale:true,stale_age_s:420}:{stale:false})});
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;count(p);
  if(p===`/chain/${CHAIN}/api/status`){
   if(primary503)return Response.json({error:"warming",retry_after_seconds:15,phase:"replaying"},{status:503});
   return Response.json({...liveStatus(false),chain_id:CHAIN},{headers:statusAge!==null?{age:statusAge}:{}});
  }
  if(p==="/api/status"){
   return Response.json(liveStatus(fallbackStale),{headers:statusAge!==null?{age:statusAge}:{}});
  }
  if(p===`/chain/${CHAIN}/api/network-facts`){
   return Response.json({chain_id:CHAIN,open_epoch:primaryFactsEpoch,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}},{headers:{age:factsAge}});
  }
  if(p==="/api/network-facts"){
   return Response.json({chain_id:CHAIN,open_epoch:altFactsEpoch,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}},{headers:{age:factsAge}});
  }
  return new Response(null,{status:404});
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
 // 1. CDN Age=3600s on network-facts succeeds; Age=14401s fails closed with http_age_stale; status Age=121s fails closed.
 const ok=await net.displayStatus();
 assert.equal(ok.stale,false);
 factsAge="14401";
 await assert.rejects(net.displayStatus(),(err:any)=>err.code==="ESCROW_STALE"&&err.detail?.cause==="http_age_stale"&&err.detail?.staleAgeS===14401);
 factsAge="3600";statusAge="121";
 await assert.rejects(net.displayStatus(),(err:any)=>err.code==="ESCROW_STALE"&&err.detail?.cause==="http_age_stale"&&err.detail?.staleAgeS===121);
 statusAge=null;

 // 2. Lagging CDN open_epoch on primary facts retries alternate /api/network-facts cleanly; total mismatch fails closed.
 primaryFactsEpoch=156;altFactsEpoch=157;
 const aligned=await net.status();
 assert.equal(aligned.stale,false);
 altFactsEpoch=156;
 await assert.rejects(net.displayStatus(),(err:any)=>err.code==="ESCROW_UNALIGNED_CUT"&&err.detail?.cause==="unaligned_cut");
 primaryFactsEpoch=157;altFactsEpoch=157;

 // 3. Primary 503 warming + fallback stale exposes safe upstream_warming detail and recovers at 45s instead of 5m.
 primary503=true;fallbackStale=true;
 const beforePrimary=hits[`/chain/${CHAIN}/api/status`]??0;
 await assert.rejects(net.displayStatus(),(err:any)=>err.code==="ESCROW_STALE"&&err.detail?.cause==="upstream_warming"&&err.detail?.staleAgeS===420&&err.detail?.retryAfterSeconds===15);
 assert.equal(hits[`/chain/${CHAIN}/api/status`],beforePrimary+1);
 // At +30s primary is still in bounded 45s cooldown.
 now+=30_000;
 await assert.rejects(net.displayStatus(),(err:any)=>err.code==="ESCROW_STALE"&&err.detail?.cause==="status_stale"&&err.detail?.staleAgeS===420);
 assert.equal(hits[`/chain/${CHAIN}/api/status`],beforePrimary+1,"primary stays skipped inside 45s stale-fallback cooldown");
 // At +46s (primary finished warming), primary is re-probed and recovers without waiting 5 minutes!
 primary503=false;now+=16_000;
 const recovered=await net.status();
 assert.equal(recovered.stale,false);
 assert.equal(hits[`/chain/${CHAIN}/api/status`],beforePrimary+2,"primary re-probed after 45s stale-fallback cooldown");
});

test("hedged status() and displayStatus() both let a slow healthy primary beat a fast stale /api/status fallback",async()=>{
 const now=NOW_V2;
 const freshStatus=()=>({chain_id:CHAIN,network:"PoA prototype",K:5,txs:2500,final:2400,invalid:0,epochs_closed:157,as_of:new Date(now-1000).toISOString(),checkpoint_height:2367110,state_root:root,stale:false});
 const staleFallback=()=>({network:"PoA prototype",K:5,txs:2500,final:0,invalid:0,epochs_closed:157,as_of:new Date(now-400_000).toISOString(),checkpoint_height:2367110,state_root:root,stale:true,stale_age_s:400});
 const facts={chain_id:CHAIN,open_epoch:157,engine_sha256:MAINNET_ENGINE_SHA256,params_sha256:MAINNET_PARAMS_SHA256,economics:{K:5}};
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;
  if(p===`/chain/${CHAIN}/api/status`){await new Promise(r=>setTimeout(r,3700));return Response.json(freshStatus());}
  if(p==="/api/status")return Response.json(staleFallback());
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json(facts);
  return new Response(null,{status:404});
 }) as typeof fetch;

 const net=new PoaHttpNetwork(()=>false,request,undefined,()=>now);
 const s=await net.status();
 assert.equal(s.stale,false,"financial status() hedges without aborting slow healthy primary into stale /api/status");
});

test("registryTitles: live native offer blocks list/open, while stale (post-transfer) or expired native offer does not encumber title",async()=>{
 const f=subFixture();
 const nowSec=Math.floor(f.net.now/1000);
 const root=f.engine.peekActiveDeed("parent")!;
 // 1. Original owner who(2) creates a live native createChildOffer on parent (validUntil = nowSec + 1000).
 const offerPkt=signBody({
  domain:DOMAIN,revision:f.engine.config.revision,chainId:f.engine.config.chainId,genesisHash:f.engine.config.genesisHash,
  registryId:f.engine.registryId,policyHash:f.engine.policyHash,normalizationHash:f.engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"native-offer-1",nonce:f.engine.nextNonce(who(2)),notBefore:0,deadline:nowSec+3600,
  maxTotal:"0",maxNetworkFee:"0",action:"createChildOffer",
  params:{parent:"parent",parentDeedId:root.id,expectedOwnerVersion:root.ownerVersion,asset:"POA",price:"100000000",validUntil:nowSec+1000,rights:{kind:"permanent"},labels:null,maxUses:5},
 },[key(2)]);
 assert.equal(f.engine.submit(offerPkt).status,"succeeded");
 // Live offer blocks list/open with ESCROW_ENCUMBERED_TITLE.
 await assert.rejects(f.e.command(command(who(2),"list-enc","list",{name:"parent",price:"100.000000"})),/ESCROW_ENCUMBERED_TITLE/);
 await assert.rejects(f.e.command(command(who(2),"open-enc","open",{name:"parent",reserve:"100.000000"})),/ESCROW_ENCUMBERED_TITLE/);

 // 2. Direct transfer of parent from who(2) -> who(4) increments ownerVersion while native offer stays uncancelled.
 const cur=f.engine.peekActiveDeed("parent")!;
 const xferPkt=signBody({
  domain:DOMAIN,revision:f.engine.config.revision,chainId:f.engine.config.chainId,genesisHash:f.engine.config.genesisHash,
  registryId:f.engine.registryId,policyHash:f.engine.policyHash,normalizationHash:f.engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"native-offer-xfer",nonce:f.engine.nextNonce(who(2)),notBefore:0,deadline:nowSec+3600,
  maxTotal:"0",maxNetworkFee:"0",action:"transfer",
  params:{name:"parent",expectedDeedId:cur.id,expectedVersion:cur.version,recipient:who(4)},
 },[key(2)]);
 assert.equal(f.engine.submit(xferPkt).status,"succeeded");
 // New owner who(4) is NOT blocked by who(2)'s stale uncancelled native offer (both terms() and autoSettle).
 const listed=await f.e.command(command(who(4),"list-after-xfer","list",{name:"parent",price:"120.000000"})) as any;
 assert.equal(f.e.state().auctions[listed.auction]!.status,"OPEN");
 const autoTitles=registryTitles(f.engine,key(5));
 autoTitles.validateAutoSettle!("parent",who(4),who(3),listed.auction,"120000000");

 // 3. Expired native offer (validUntil <= observedTime) also does not block the current owner.
 const f2=subFixture();
 const t2=Math.floor(f2.net.now/1000);
 const d2=f2.engine.peekActiveDeed("parent")!;
 const expOffer=signBody({
  domain:DOMAIN,revision:f2.engine.config.revision,chainId:f2.engine.config.chainId,genesisHash:f2.engine.config.genesisHash,
  registryId:f2.engine.registryId,policyHash:f2.engine.policyHash,normalizationHash:f2.engine.config.normalizationHash,
  signer:who(2),coSigners:[],requestId:"native-offer-exp",nonce:f2.engine.nextNonce(who(2)),notBefore:0,deadline:t2+3600,
  maxTotal:"0",maxNetworkFee:"0",action:"createChildOffer",
  params:{parent:"parent",parentDeedId:d2.id,expectedOwnerVersion:d2.ownerVersion,asset:"POA",price:"100000000",validUntil:t2+50,rights:{kind:"permanent"},labels:null,maxUses:5},
 },[key(2)]);
 assert.equal(f2.engine.submit(expOffer).status,"succeeded");
 await assert.rejects(f2.e.command(command(who(2),"list-before-exp","list",{name:"parent",price:"100.000000"})),/ESCROW_ENCUMBERED_TITLE/);
 f2.net.now+=100_000;
 const listedExp=await f2.e.command(command(who(2),"list-after-exp","list",{name:"parent",price:"100.000000"})) as any;
 assert.equal(f2.e.state().auctions[listedExp.auction]!.status,"OPEN");
});

test("subnames: closeStaleSubListings runs while paused, skips when disabled/halted/at-capacity, and buy-sub always returns ESCROW_SUB_STALE",async()=>{
 const directTransfer=(eng:Engine,from:number,to:number,name:string,reqId:string)=>{
  const s0=eng.snapshot(),d=s0.deeds[s0.names[name]!.activeId!]!;
  const body={domain:"poa-domains.local.intent.v1",revision:eng.config.revision,chainId:CHAIN,genesisHash:eng.config.genesisHash,registryId:eng.registryId,policyHash:eng.policyHash,normalizationHash:eng.config.normalizationHash,
   signer:who(from),coSigners:[],requestId:reqId,nonce:eng.nextNonce(who(from)),notBefore:0,deadline:2000000000,maxTotal:"0",maxNetworkFee:"0",action:"transfer",params:{name,expectedDeedId:d.id,expectedVersion:d.version,recipient:who(to)}};
  assert.equal(eng.submit(signBody(body,[key(from)])).status,"succeeded");
 };

 // 1) Runs cleanly while paused (matching local cancel-sub), and buy-sub returns ESCROW_SUB_STALE for both owner change and round-trip ownerVersion bump.
 {
  const f=subFixture();await fund(f as any,3,"200.000000");
  const {listing}=await f.e.command(command(who(2),"lp-1","list-sub",{parent:"parent",price:"100.000000"})) as any;
  assert.equal(f.e.hasStaleSubListings("parent"),false);
  directTransfer(f.engine,2,4,"parent","xfer-stale-1");
  directTransfer(f.engine,4,2,"parent","xfer-stale-2");
  assert.equal(f.e.hasStaleSubListings("parent"),true);
  await assert.rejects(
   f.e.command(command(who(3),"bs-rt","buy-sub",{listing,name:"shop.parent",amount:"100.000000",registration:subRegistration(f.engine,3,"shop.parent","100000000")})),
   /^Error: ESCROW_SUB_STALE$/,
  );
  // Pausing escrow does NOT prevent local zero-POA stale cleanup.
  await f.e.pause(true);
  const closed=f.e.closeStaleSubListings();
  assert.deepEqual(closed,[listing]);
  assert.equal(f.e.hasStaleSubListings(),false);
  assert.equal(f.e.state().subListings![listing]!.status,"CANCELLED");
  invariant(f.e.state());replay(f.journal.rows,policy);
 }

 // 2) Disabled, halted, and admissionLimit-full guards skip cleanly with zero journal writes while hasStaleSubListings() stays true.
 {
  let enabled=true;
  const f=subFixture();
  const gated=new Escrow(f.journal,f.net,signer(),registryTitles(f.engine),policy,()=>f.net.now,()=>enabled,()=>{},()=>false,()=>true);
  await gated.pause(false);
  const {listing}=await gated.command(command(who(2),"lg-1","list-sub",{parent:"parent",price:"100.000000"})) as any;
  directTransfer(f.engine,2,4,"parent","xfer-guard-1");
  assert.equal(gated.hasStaleSubListings("parent"),true);

  // Disabled skips cleanly.
  enabled=false;
  const seqBeforeDisabled=gated.state().sequence;
  assert.deepEqual(gated.closeStaleSubListings("parent"),[]);
  assert.equal(gated.state().sequence,seqBeforeDisabled);
  enabled=true;

  // Halted skips cleanly.
  f.journal.append("test-halt",{},(s)=>{s.halt="TEST_HALT";});
  const seqBeforeHalt=gated.state().sequence;
  assert.deepEqual(gated.closeStaleSubListings("parent"),[]);
  assert.equal(gated.state().sequence,seqBeforeHalt);
  assert.equal(gated.hasStaleSubListings("parent"),true);
  f.journal.append("test-unhalt",{},(s)=>{s.halt=null;});

  // Admission capacity exhausted skips cleanly.
  const j=f.journal as any;
  const origCap=j.capacityInfo;
  j.capacityInfo=()=>({checkpointSequence:0,admissionLimit:1,hardLimit:PILOT_JOURNAL_LIMIT,compacting:false});
  const seqBeforeCap=gated.state().sequence;
  assert.deepEqual(gated.closeStaleSubListings("parent"),[]);
  assert.equal(gated.state().sequence,seqBeforeCap);
  assert.equal(gated.hasStaleSubListings("parent"),true);

  // Once headroom returns, cleanup succeeds.
  j.capacityInfo=origCap;
  assert.deepEqual(gated.closeStaleSubListings("parent"),[listing]);
  assert.equal(gated.hasStaleSubListings("parent"),false);
  assert.equal(gated.state().subListings![listing]!.status,"CANCELLED");
 }
});

test("tick() scans large auction sets via O(1) peekState() instead of O(N) structuredClone, and SQLiteEscrowJournal.peek() stays isolated from load()",async()=>{
 const m=mockSQLiteStorage();
 const sj=new SQLiteEscrowJournal(m.storage,policy);
 sj.append("seed-many",{},(s)=>{
  s.paused=false;
  for(let i=0;i<350;i++){
   const id=`auc-${String(i).padStart(4,"0")}`;
   s.auctions[id]={
    id,name:`name${i}`,seller:who(2),reserve:"100000000",kind:"fixed",createdAt:100+i,
    closes:0,quiet:3600000,high:null,status:"OPEN",history:[{event:"Listed",at:100+i}],
   };
  }
 });
 // Mutating a load() clone must never alter peek()'s cached state.
 const cloned=sj.load();
 cloned.auctions["auc-0000"]!.status="CANCELLED";
 assert.equal(sj.peek().auctions["auc-0000"]!.status,"OPEN");
 assert.strictEqual(sj.peek(),sj.peek(),"repeated peek() at same sequence returns cached reference with zero clone");

 let loadCalls=0,peekCalls=0;
 const origLoad=sj.load.bind(sj),origPeek=sj.peek.bind(sj);
 sj.load=()=>{loadCalls++;return origLoad();};
 sj.peek=()=>{peekCalls++;return origPeek();};
 const net=new MockNetwork();
 const titles={terms:()=>({reserve:"100000000",window:3600000,quiet:3600000}),validate:()=>{},commit:()=>{}};
 const e=new Escrow(sj,net,signer(),titles,policy,()=>net.now,()=>true);
 loadCalls=0;peekCalls=0;
 await e.tick();
 assert.equal(loadCalls,1,"tick() clones state only once for its return value");
 assert.ok(peekCalls<=15,`tick() must stay O(1) in state peeks across 350 auctions (got ${peekCalls})`);
});

test("PoaHttpNetwork cools down paused /chain/.../api/explorer/* routes and never masks primary TimeoutError or index lag as 503 ESCROW_NODE_HTTP",async()=>{
 const W=policy.wallet;
 const body=signedV2(3,W,"10.000000","poadomains:exp-cool",1,CUTOFF_V2-50),id=txid(body);
 let clockNow=NOW_V2;
 let primaryMode:"timeout"|"404"|"503"|"200"="timeout";
 let chainMode:"paused"|"200"|"readnode404"="paused";
 let primaryTxCalls=0,chainTxCalls=0,chainAddrCalls=0;
 const logs:string[]=[];
 const origErr=console.error;
 console.error=(...args:any[])=>{logs.push(args.map(String).join(" "));};
 try{
  const req=(async(input:any)=>{
   const p=new URL(input).pathname;
   if(p===`/api/receipt/${id}`||p===`/chain/${CHAIN}/api/receipt/${id}`)return Response.json(receiptV2(id));
   if(p===`/api/explorer/tx/${id}`){
    primaryTxCalls++;
    if(primaryMode==="timeout")throw new DOMException("The operation was aborted due to timeout","TimeoutError");
    if(primaryMode==="404")return Response.json({error:"not found"},{status:404});
    if(primaryMode==="503")return Response.json({error:"origin busy"},{status:503});
    return Response.json(explorerV2(body));
   }
   if(p===`/chain/${CHAIN}/api/explorer/tx/${id}`){
    chainTxCalls++;
    if(chainMode==="paused")return Response.json({error:"This endpoint is temporarily paused."},{status:503});
    return Response.json(explorerV2(body));
   }
   if(p===`/api/explorer/address/${W}`)return Response.json({error:"origin busy"},{status:503});
   if(p===`/chain/${CHAIN}/api/explorer/address/${W}`){
    chainAddrCalls++;
    return Response.json({error:"read-node v0.2 serves /api/explorer/address/:addr"},{status:404});
   }
   return new Response("not found",{status:404});
  }) as typeof fetch;
  const net=new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>clockNow);

  // 1) Primary TimeoutError + paused chain mirror 503 => arms 5m cooldown AND preserves TimeoutError (never fake ESCROW_NODE_HTTP).
  await assert.rejects(net.lookup(id),(e:any)=>e?.name==="TimeoutError");
  assert.equal(primaryTxCalls,1);
  assert.equal(chainTxCalls,1);
  assert.ok(logs.some(l=>l.includes("escrow-explorer-fallback-cooldown")&&l.includes("paused_503")));

  // 2) During cooldown, primary 404 while receipt is included => skips paused chain mirror, fails closed with ESCROW_NETWORK_HELD (not null unseen, not 503 ESCROW_NODE_HTTP).
  primaryMode="404";
  await assert.rejects(net.lookup(id),/^Error: ESCROW_NETWORK_HELD$/);
  assert.equal(chainTxCalls,1,"paused /chain explorer route must not be re-queried during cooldown");

  // 3) During cooldown, primary 503 => skips paused chain mirror, logs the real /api/explorer/tx path, and throws ESCROW_NODE_HTTP.
  logs.length=0;
  primaryMode="503";
  await assert.rejects(net.lookup(id),/^Error: ESCROW_NODE_HTTP$/);
  assert.equal(chainTxCalls,1);
  assert.ok(logs.some(l=>l.includes("escrow-node-http")&&l.includes(`"/api/explorer/tx/`)));

  // 4) After 5m cooldown expires, /chain explorer fallback can recover when restored.
  clockNow+=300_001;
  primaryMode="404";
  chainMode="200";
  const recovered=await net.lookup(id);
  assert.equal(recovered?.valid,true);
  assert.equal(chainTxCalls,2);

  // 5) Fresh network: read-node 404 on /chain/.../api/explorer/address arms cooldown and rethrows primary 503.
  logs.length=0;
  const net2=new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>clockNow);
  await assert.rejects(net2.incoming(W),/^Error: ESCROW_NODE_HTTP$/);
  assert.equal(chainAddrCalls,1);
  assert.ok(logs.some(l=>l.includes("escrow-explorer-fallback-cooldown")&&l.includes("read_node_404")));
  assert.ok(logs.some(l=>l.includes("escrow-node-http")&&l.includes(`"/api/explorer/address/`)));
  await assert.rejects(net2.incoming(W),/^Error: ESCROW_NODE_HTTP$/);
  assert.equal(chainAddrCalls,1,"read-node 404 cooldown skips second /chain address call");
 }finally{
  console.error=origErr;
 }
});

test("getExplorer cools down /chain explorer fallback on TimeoutError while staying fail-closed",async()=>{
 const W=policy.wallet;
 const body=depositBody(3,W,"1.000000","b".repeat(64),102);
 const id=txid(body);
 let clockNow=1_800_000_000_000;
 let primaryCalls=0,chainCalls=0;
 const logs:string[]=[];
 const origErr=console.error;
 console.error=(...args:any[])=>{logs.push(args.map(String).join(" "));};
 try{
  const req=(async(input:string|URL)=>{
   const p=new URL(String(input)).pathname;
   if(p===`/api/receipt/${id}`||p===`/chain/${CHAIN}/api/receipt/${id}`){
    return Response.json({txid:id,ts:body.ts,status:"included",height:10});
   }
   if(p===`/api/explorer/tx/${id}`){
    primaryCalls++;
    return Response.json({error:"not found"},{status:404});
   }
   if(p===`/chain/${CHAIN}/api/explorer/tx/${id}`){
    chainCalls++;
    throw new DOMException("The operation was aborted due to timeout","TimeoutError");
   }
   return new Response("not found",{status:404});
  }) as typeof fetch;
  const net=new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>clockNow);
  await assert.rejects(net.lookup(id),(e:any)=>e?.name==="TimeoutError");
  assert.equal(primaryCalls,1);
  assert.equal(chainCalls,1);
  assert.ok(logs.some(l=>l.includes("escrow-explorer-fallback-cooldown")&&l.includes('"reason":"timeout"')));
  // Subsequent lookup during cooldown skips the hanging /chain mirror and fails closed with ESCROW_NETWORK_HELD.
  await assert.rejects(net.lookup(id),/^Error: ESCROW_NETWORK_HELD$/);
  assert.equal(primaryCalls,2);
  assert.equal(chainCalls,1,"timed-out /chain explorer route must not be re-queried during cooldown");
 }finally{
  console.error=origErr;
 }
});

test("streamEscrowArchiveJson(compactToTip) verifies every tail row, compacts backup to tip checkpoint, blocks secret leaks, and round-trips",()=>{
 const m=mockSQLiteStorage();
 const j=new SQLiteEscrowJournal(m.storage,policy);
 for(let i=1;i<=10;i++){
  j.append("intent",{i},s=>{s.deposits[`${i}`.padStart(64,"0")]={payer:who(3),amount:"1.000000",tx:null,createdAt:1_800_000_000_000+i};});
 }
 j.archive.writeBatch({
  requests:[{rk:`${who(3)}:r1`,fingerprint:"f".repeat(64),result:{ok:true}}],
  txs:[{txid:"a".repeat(64),kind:"credited",senderNonce:`${who(3)}:1`,memo:"poadomains:1",amount:"1.000000",height:10}],
  deposits:[{intent:"1".padStart(64,"0"),payer:who(3),amount:"1.000000",tx:"a".repeat(64),createdAt:100,finalAt:200}],
  refunds:[{id:"ref-1",payer:who(3),amount:"1000000",status:"FINAL",txid:"b".repeat(64),day:"2026-12-08",seq:1}],
 });
 const chunks:string[]=[];
 assert.equal(streamEscrowArchiveJson(m.storage,c=>chunks.push(c),{compactToTip:true}),true);
 const compact=JSON.parse(chunks.join(""));
 assert.equal(compact.checkpoint.sequence,10);
 assert.deepEqual(compact.rows,[]);
 assert.equal(compact.archived.requests.length,1);
 assert.equal(compact.archived.txs.length,1);
 assert.equal(compact.archived.deposits.length,1);
 assert.equal(compact.archived.refunds.length,1);
 assert.equal(m.metrics.fullScans,0,"compact export uses paged reads, never fullScans");

 // Round-trip restore produces exact state + read-only halt and keeps all 4 archive tables.
 const m2=mockSQLiteStorage();
 restoreEscrow(m2.storage,compact);
 const j2=new SQLiteEscrowJournal(m2.storage,policy);
 const restored=j2.load();
 assert.equal(restored.sequence,11);
 assert.equal(restored.paused,true);
 assert.equal(restored.halt,"RESTORED_ARCHIVE_READ_ONLY");
 assert.equal(Object.keys(restored.deposits).length,10);
 assert.equal(j2.archive.hasTxId?.("a".repeat(64)),true);

 // Secret marker inside an archived row fails closed.
 const leakTag=["PRIVATE","KEY"].join(" ");
 const mLeak=mockSQLiteStorage();
 const jLeak=new SQLiteEscrowJournal(mLeak.storage,policy);
 jLeak.append("intent",{i:1},s=>{s.deposits["c".repeat(64)]={payer:who(3),amount:"1.000000",tx:null};});
 jLeak.archive.writeBatch({requests:[{rk:"k",fingerprint:"f",result:{note:`bad ${leakTag} value`}}]});
 assert.throws(()=>streamEscrowArchiveJson(mLeak.storage,()=>{},{compactToTip:true}),/ESCROW_SECRET_LEAK/);

 // Tampering with an intermediate tail row fails closed even when compactToTip omits rows in output.
 const row5=m.storage.sql.exec<{record:string}>("SELECT record FROM escrow_journal WHERE sequence = ?",5).one().record;
 const tampered=JSON.parse(row5);
 tampered.payload.i=999;
 m.storage.sql.exec("INSERT INTO escrow_journal(sequence,record) VALUES (?,?)",5,JSON.stringify(tampered));
 assert.throws(()=>streamEscrowArchiveJson(m.storage,()=>{},{compactToTip:true}),/ESCROW_JOURNAL_CORRUPT/);
});

test("fresh(), networkRead(), and tick() emit sanitized hold diagnostics and nextEscrowAlarmDelayMs backs off 15s->30s->60s->120s",async()=>{
 const f=fixture();
 const r:any=await f.e.command(command(who(3),"i-log","intent",{amount:"2.000000"}));
 const tx=f.net.add(depositBody(3,policy.wallet,"2.000000",r.intent),5,true);
 await f.e.command(command(who(3),"d-log","detect",{intent:r.intent,txid:tx}));
 await f.e.command(command(who(3),"w-log","withdraw",{amount:"1.000000"}));
 const origSubmit=f.net.submit.bind(f.net);
 f.net.submit=async()=>{throw new Error("timeout");};
 await f.e.tick();
 f.net.submit=origSubmit;

 const logs:any[]=[];
 const origErr=console.error;
 console.error=(...args:any[])=>{try{logs.push(JSON.parse(String(args[0])));}catch{}};
 try{
  const origLookup=f.net.lookup.bind(f.net);
  f.net.lookup=async()=>{throw Object.assign(new Error(`ESCROW_NODE_HTTP Bearer tok_secret_xyz ${who(3)}`),{httpStatus:429});};
  await assert.rejects(f.e.tick(),/^Error: ESCROW_LOOKUP_HELD$/);
  const lookupLog=logs.find(x=>x.event==="escrow-lookup-held");
  assert.ok(lookupLog);
  assert.equal(lookupLog.phase,"tick");
  assert.equal(lookupLog.httpStatus,429);
  assert.equal(typeof lookupLog.txPrefix,"string");
  assert.equal(lookupLog.txPrefix.length,12);
  assert.equal(typeof lookupLog.nonce,"number");
  assert.ok(!JSON.stringify(lookupLog).includes("tok_secret_xyz"));
  assert.ok(!JSON.stringify(lookupLog).includes(who(3)));
  f.net.lookup=origLookup;

  const origStatus=f.net.status.bind(f.net);
  f.net.status=async()=>{throw Object.assign(new Error("ESCROW_NODE_HTTP"),{httpStatus:503});};
  await assert.rejects(f.e.tick(),/^Error: ESCROW_NETWORK_HELD$/);
  const freshLog=logs.find(x=>x.event==="escrow-fresh-held");
  assert.ok(freshLog);
  assert.equal(freshLog.errorCode,"ESCROW_NODE_HTTP");
  assert.equal(freshLog.httpStatus,503);
  f.net.status=origStatus;
 }finally{
  console.error=origErr;
 }

 assert.equal(nextEscrowAlarmDelayMs(true,0),15_000);
 assert.equal(nextEscrowAlarmDelayMs(true,1),30_000);
 assert.equal(nextEscrowAlarmDelayMs(true,2),60_000);
 assert.equal(nextEscrowAlarmDelayMs(true,3),120_000);
 assert.equal(nextEscrowAlarmDelayMs(true,9),120_000);
 assert.equal(nextEscrowAlarmDelayMs(false,0),60_000);
 assert.equal(nextEscrowAlarmDelayMs(false,0,4200),4200);
 assert.equal(nextEscrowAlarmDelayMs(false,0,200),1000);
 assert.equal(nextEscrowAlarmDelayMs(false,1,4200),60_000);
 assert.equal(nextEscrowAlarmDelayMs(false,3,4200),120_000);
});

test("cut() receipt fallback verifies already-known covered transfers when explorer/tx returns 503/429, respects retry_after_seconds, and fails closed on contradictions",async()=>{
 const W=policy.wallet;
 const knownBody=signedV2(3,W,"10.000000","poadomains:known-fallback",1,CUTOFF_V2-50);
 const id=txid(knownBody);
 const validReceipt={txid:id,status:"included",from:knownBody.from,type:"transfer",valid_in_open_window:false,checkpoint_covered:true,source:"ledger"};
 const makeNet=(opts:{
  receipt?:any;
  explorerStatus?:number;
  explorerBody?:any;
  explorerHeaders?:Record<string,string>;
  afterStatus?:any;
  firstStatus?:any;
  addrHeight?:number;
  coveredStore?:any;
 })=>{
  let explorerCalls=0;
  let statusCalls=0;
  const req=(async(input:any)=>{
   const p=new URL(input).pathname;
   if(p===`/chain/${CHAIN}/api/status`||p==="/api/status"){
    statusCalls++;
    const st=statusCalls===1?(opts.firstStatus??statusV2()):(opts.afterStatus??opts.firstStatus??statusV2());
    return Response.json(st);
   }
   if(p===`/chain/${CHAIN}/api/network-facts`||p==="/api/network/facts"||p==="/api/network-facts"){
    return Response.json(factsV2);
   }
   if(p===`/api/explorer/address/${W}`||p===`/chain/${CHAIN}/api/explorer/address/${W}`){
    return Response.json({address:W,balance:"10.000000",balance_as_of:{checkpoint_height:opts.addrHeight??10},txs:[]});
   }
   if(p.startsWith("/api/explorer/tx/")){
    explorerCalls++;
    return Response.json(opts.explorerBody??{error:"origin busy — retry shortly",retry_after_seconds:60},{status:opts.explorerStatus??503,headers:opts.explorerHeaders});
   }
   if(p.startsWith(`/chain/${CHAIN}/api/explorer/tx/`)){
    return Response.json({error:"This endpoint is temporarily paused."},{status:503});
   }
   if(p.startsWith(`/chain/${CHAIN}/api/receipt/`)||p.startsWith("/api/receipt/")){
    return Response.json(opts.receipt??validReceipt);
   }
   return new Response("not found",{status:404});
  }) as typeof fetch;
  const net=new PoaHttpNetwork(()=>false,req,{engine:root,params:root},()=>NOW_V2,undefined,opts.coveredStore);
  return {net,getExplorerCalls:()=>explorerCalls};
 };

 const logs:any[]=[];
 const origErr=console.error;
 console.error=(...args:any[])=>{try{logs.push(JSON.parse(String(args[0])));}catch{}};
 try{
  // 1) Happy path: 503 origin busy with retry_after_seconds:60 => single explorer call (no 200ms hammer),
  //    receipt binds knownBody strictly, caches covered height after alignment, and logs full txid + upstreamError.
  const cached:Array<[string,number]>=[];
  const store={get:()=>new Map(),set:(_w:string,entries:[string,number][])=>{cached.push(...entries);}};
  const ok=makeNet({coveredStore:store});
  const st=await ok.net.status();
  const cut=await ok.net.cut(W,[id],st,new Map([[id,knownBody]]));
  assert.deepEqual(cut.covered,[id]);
  assert.equal(ok.getExplorerCalls(),1,"must not hammer 200ms retry when retry_after_seconds>=2");
  assert.deepEqual(cached,[[id,10]]);
  const missLog=logs.find(x=>x.event==="escrow-explorer-miss"&&x.txid===id);
  assert.ok(missLog,"logs untruncated txid on escrow-explorer-miss");
  assert.equal(missLog.httpStatus,503);
  assert.equal(missLog.retryAfterSeconds,60);
  assert.match(String(missLog.upstreamError),/origin busy/);
  assert.ok(logs.some(x=>x.event==="escrow-cut-receipt-fallback"&&x.txid===id));

  // 2) HTTP 429 also skips 200ms retry and falls back cleanly for already-known covered body.
  const ok429=makeNet({explorerStatus:429,explorerBody:{error:"rate limited"},explorerHeaders:{"retry-after":"30"}});
  assert.deepEqual((await ok429.net.cut(W,[id],await ok429.net.status(),new Map([[id,knownBody]]))).covered,[id]);
  assert.equal(ok429.getExplorerCalls(),1);

  // 3) lookup() NEVER uses receipt-only fallback (still fails closed with ESCROW_NODE_HTTP).
  await assert.rejects(makeNet({}).net.lookup(id),/ESCROW_NODE_HTTP/);

  // 4) Missing knownBody OR every receipt/binding contradiction MUST fail closed with ESCROW_NODE_HTTP.
  await assert.rejects(makeNet({}).net.cut(W,[id],await makeNet({}).net.status()),/ESCROW_NODE_HTTP/);
  const badReceipts=[
   {...validReceipt,txid:"f".repeat(64)},
   {...validReceipt,status:"pending"},
   {...validReceipt,checkpoint_covered:false},
   {...validReceipt,valid_in_open_window:true},
   {...validReceipt,type:"claim"},
   {...validReceipt,from:who(4)},
   {...validReceipt,to:who(4)},
   {...validReceipt,amount:"99.000000"},
   {...validReceipt,memo:"wrong-memo"},
   {...validReceipt,height:11},
   {...validReceipt,ts:knownBody.ts+1},
  ];
  for(const bad of badReceipts){
   const n=makeNet({receipt:bad});
   await assert.rejects(n.net.cut(W,[id],await n.net.status(),new Map([[id,knownBody]])),/ESCROW_NODE_HTTP/,JSON.stringify(bad));
  }

  // 5) Non-503/429 (e.g. 500 or 401) never falls back; post-cutoff knownBody never falls back.
  const err401=makeNet({explorerStatus:401,explorerBody:{error:"unauthorized"}});
  await assert.rejects(err401.net.cut(W,[id],await err401.net.status(),new Map([[id,knownBody]])),/ESCROW_NODE_AUTH/);
  const postCutoff=signedV2(3,W,"10.000000","poadomains:after",2,CUTOFF_V2+10);
  const postId=txid(postCutoff);
  const postNet=makeNet({receipt:{...validReceipt,txid:postId}});
  await assert.rejects(postNet.net.cut(W,[postId],{...await postNet.net.status(),cutoff:CUTOFF_V2},new Map([[postId,postCutoff]])),/ESCROW_NODE_HTTP/);

  // 6) Mixed synthetic_cutoff (chain status) vs real state_root (/api/status) aligns at the same height,
  //    while two disagreeing real state_roots still fail closed with logged reason post_cut_root_mismatch.
  const mixed=makeNet({
   firstStatus:{K:5,chain_id:CHAIN,checkpoint:{height:10,cutoff_ts:CUTOFF_V2},epochs_closed:157},
   afterStatus:{K:5,chain_id:CHAIN,as_of:new Date(NOW_V2).toISOString(),stale:false,checkpoint_height:10,state_root:"a".repeat(64),epochs_closed:157},
  });
  const mCached:Array<[string,number]>=[];
  let chainStatusCalls=0;
  const mixedOk=new PoaHttpNetwork(()=>false,(async(input:any)=>{
   const p=new URL(input).pathname;
   if(p===`/chain/${CHAIN}/api/status`){
    chainStatusCalls++;
    if(chainStatusCalls===1)return Response.json({K:5,chain_id:CHAIN,checkpoint:{height:10,cutoff_ts:CUTOFF_V2},epochs_closed:157});
    return Response.json({error:"origin busy"},{status:503});
   }
   if(p==="/api/status")return Response.json({K:5,chain_id:CHAIN,as_of:new Date(NOW_V2).toISOString(),stale:false,checkpoint_height:10,state_root:"a".repeat(64),epochs_closed:157});
   if(p.includes("network-facts")||p.includes("network/facts"))return Response.json(factsV2);
   if(p.includes(`/address/${W}`))return Response.json({address:W,balance:"10.000000",balance_as_of:{checkpoint_height:10},txs:[]});
   if(p===`/api/explorer/tx/${id}`)return Response.json({error:"origin busy",retry_after_seconds:60},{status:503});
   if(p.includes(`/explorer/tx/${id}`))return Response.json({error:"paused"},{status:503});
   if(p.includes(`/receipt/${id}`))return Response.json(validReceipt);
   return new Response("not found",{status:404});
  }) as typeof fetch,{engine:root,params:root},()=>NOW_V2,undefined,{get:()=>new Map(),set:(_w:string,e:[string,number][])=>{mCached.push(...e);}});
  const stSynth=await mixedOk.status();
  assert.equal(stSynth.rootKind,"synthetic_cutoff");
  assert.deepEqual((await mixedOk.cut(W,[id],stSynth,new Map([[id,knownBody]]))).covered,[id]);
  assert.deepEqual(mCached,[[id,10]]);
  void mixed;

  const realMismatch=makeNet({
   firstStatus:statusV2(),
   afterStatus:{...statusV2(),state_root:"c".repeat(64)},
  });
  const mCached2:Array<[string,number]>=[];
  const mismatchNet=new PoaHttpNetwork(()=>false,(async(input:any)=>{
   const p=new URL(input).pathname;
   if(p.includes("/api/status"))return Response.json({...statusV2(),state_root:"c".repeat(64)});
   if(p.includes("network-facts")||p.includes("network/facts"))return Response.json(factsV2);
   if(p.includes(`/address/${W}`))return Response.json({address:W,balance:"10.000000",balance_as_of:{checkpoint_height:10},txs:[]});
   if(p===`/api/explorer/tx/${id}`)return Response.json({error:"origin busy",retry_after_seconds:60},{status:503});
   if(p.includes(`/explorer/tx/${id}`))return Response.json({error:"paused"},{status:503});
   if(p.includes(`/receipt/${id}`))return Response.json(validReceipt);
   return new Response("not found",{status:404});
  }) as typeof fetch,{engine:root,params:root},()=>NOW_V2,undefined,{get:()=>new Map(),set:(_w:string,e:[string,number][])=>{mCached2.push(...e);}});
  const stReal={chain:CHAIN,asOf:NOW_V2,stale:false,height:10,root:"d".repeat(64),rootKind:"state_root" as const,fee:"0.000000",cutoff:CUTOFF_V2};
  await assert.rejects(mismatchNet.cut(W,[id],stReal,new Map([[id,knownBody]])),/ESCROW_UNALIGNED_CUT/);
  assert.deepEqual(mCached2,[],"must not persist fallback cache when post-cut root check fails");
  assert.ok(logs.some(x=>x.event==="escrow-unaligned-cut"&&x.reason==="post_cut_root_mismatch"));
  void realMismatch;
 }finally{
  console.error=origErr;
 }
});

test("Escrow retries ESCROW_UNALIGNED_CUT once on checkpoint height advance and surfaces degraded cut() health in readiness()",async()=>{
 const f=fixture();
 const origCut=f.net.cut.bind(f.net);
 const origStatus=f.net.status.bind(f.net);
 let height=10;
 f.net.status=async()=>({...(await origStatus()),height,root:height===10?root:"e".repeat(64),rootKind:"state_root"});

 // 1) Single height advance during cut() retries once at the new height and succeeds with zero duplicate writes.
 let cutCalls=0;
 f.net.cut=async(w,ids,st)=>{
  cutCalls++;
  if(cutCalls===1){
   height=11;
   throw Object.assign(new Error("ESCROW_UNALIGNED_CUT"),{unalignedReason:"post_cut_height_changed",heightAdvanced:true});
  }
  return {...(await origCut(w,ids,st)),height:st.height,root:st.root};
 };
 await f.e.tick();
 assert.equal(cutCalls,2,"re-read retry runs once when checkpoint advances");
 assert.equal((await f.e.readiness()).held,false);

 // 2) Two consecutive cut() ESCROW_NODE_HTTP failures surface degraded held readiness, then auto-clear on recovery.
 f.net.cut=async()=>{throw new Error("ESCROW_NODE_HTTP");};
 await assert.rejects(f.e.tick(),/ESCROW_NODE_HTTP/);
 assert.equal((await f.e.readiness()).held,false,"single failure does not flip readiness held");
 await assert.rejects(f.e.tick(),/ESCROW_NODE_HTTP/);
 const deg=await f.e.readiness();
 assert.equal(deg.held,true);
 assert.equal(deg.degradedCut,true);
 assert.equal(deg.cutFailureCount,2);
 assert.equal(deg.detail?.cause,"cut_node_http");

 f.net.cut=origCut;
 f.net.status=origStatus;
 await f.e.tick();
 const recovered=await f.e.readiness();
 assert.equal(recovered.held,false);
 assert.equal(recovered.degradedCut,undefined);
});

test("compact fallback /api/receipt lookup derives checkpoint from ts<cutoff or per-tx checkpointed without inventing open-window coverage",async()=>{
 const W=policy.wallet;
 const before=signedV2(3,W,"10.000000","poadomains:cp-before",1,CUTOFF_V2-30);
 const after=signedV2(3,W,"10.000000","poadomains:cp-after",2,CUTOFF_V2+30);
 const tie=signedV2(3,W,"10.000000","poadomains:cp-tie",3,CUTOFF_V2);
 const explicitNoCutoff=signedV2(3,W,"10.000000","poadomains:cp-explicit",4,CUTOFF_V2+5);
 const contradicted=signedV2(3,W,"10.000000","poadomains:cp-contradicted",5,CUTOFF_V2+60);

 let statusHits=0;
 let includeCutoff=true;
 const routes:Record<string,any>={
  "/api/network/facts":factsV2,
  [`/api/explorer/tx/${txid(before)}`]:explorerV2(before),
  [`/api/receipt/${txid(before)}`]:receiptV2(txid(before)),
  [`/api/explorer/tx/${txid(after)}`]:explorerV2(after),
  [`/api/receipt/${txid(after)}`]:receiptV2(txid(after)),
  [`/api/explorer/tx/${txid(tie)}`]:explorerV2(tie),
  [`/api/receipt/${txid(tie)}`]:receiptV2(txid(tie)),
  [`/api/explorer/tx/${txid(explicitNoCutoff)}`]:explorerV2(explicitNoCutoff,{checkpointed:{height:10}}),
  [`/api/receipt/${txid(explicitNoCutoff)}`]:receiptV2(txid(explicitNoCutoff)),
  [`/api/explorer/tx/${txid(contradicted)}`]:explorerV2(contradicted,{checkpointed:{height:10}}),
  [`/api/receipt/${txid(contradicted)}`]:receiptV2(txid(contradicted)),
 };
 const request=(async(input:any)=>{
  const p=new URL(String(input)).pathname;
  if(p.startsWith(`/chain/${CHAIN}/api/`)&&!p.endsWith("/status")&&!p.endsWith("/network-facts"))return Response.json({error:"paused"},{status:503});
  if(p===`/chain/${CHAIN}/api/status`||p==="/api/status"){statusHits++;return Response.json(statusV2(includeCutoff?CUTOFF_V2:null));}
  if(p===`/chain/${CHAIN}/api/network-facts`)return Response.json(factsV2);
  const b=routes[p];
  return Response.json(b??null,{status:b?200:404});
 }) as typeof fetch;

 let now=NOW_V2;
 const net=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>now);

 // 1) Pre-cutoff peer-final tx gets checkpoint populated via compact /api/receipt fallback.
 const oBefore=await net.lookup(txid(before));
 assert.equal(oBefore?.valid,true);
 assert.equal(oBefore?.checkpoint?.height,10);
 assert.equal(oBefore?.checkpoint?.root,root);
 assert.equal(oBefore?.checkpoint?.anchored,true);
 assert.equal(oBefore?.checkpoint?.quorum,5);
 assert.equal(statusHits,1);

 // 2) Post-cutoff open-window tx keeps checkpoint=null and reuses cached status within 30s (no extra status probe).
 now+=5_000;
 const oAfter=await net.lookup(txid(after));
 assert.equal(oAfter?.valid,true);
 assert.equal(oAfter?.attestations,5);
 assert.equal(oAfter?.checkpoint,null);
 assert.equal(statusHits,1,"must reuse fresh status cutoff within 30s");

 // 3) Same-second tie without explicit checkpointed keeps checkpoint=null.
 const oTie=await net.lookup(txid(tie));
 assert.equal(oTie?.valid,true);
 assert.equal(oTie?.checkpoint,null);

 // 4) Contradictory checkpointed:{height:10} with body.ts > cutoff keeps checkpoint=null.
 const oContra=await net.lookup(txid(contradicted));
 assert.equal(oContra?.valid,true);
 assert.equal(oContra?.checkpoint,null);

 // 5) Explicit per-tx checkpointed:{height:10} derives checkpoint even when status omits cutoff.
 includeCutoff=false;
 const netNoCutoff=new PoaHttpNetwork(()=>false,request,{engine:root,params:root},()=>now);
 const oExplicit=await netNoCutoff.lookup(txid(explicitNoCutoff));
 assert.equal(oExplicit?.valid,true);
 assert.equal(oExplicit?.checkpoint?.height,10);
 assert.equal(oExplicit?.checkpoint?.anchored,true);
});
