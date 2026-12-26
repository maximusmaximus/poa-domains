/** Fixed-origin native transport. Public node data is explicitly trusted, not a consensus verifier. */
import { DisplayReadError, FreshnessError, type ReadTiming } from "./display-freshness.js";
import { integer, need } from "../src/core.js";
import { CHAIN, Transfer, address, digest, micros, txid, verifyTransfer } from "./escrow-codec.js";
import { Context, Cut, Network, Observation, Status } from "./escrow.js";
export const MAINNET_ENGINE_SHA256 = "fc30f12c33f828935e8fdfad7de40b4559016b9ed20b00f29e111da95e151c25";
export const MAINNET_PARAMS_SHA256 = "d7c2e4fa0d21322c380796f5536d812ed46514e95af604ac879e699a36d0205a";
export const PILOT_PER_TX = "250000.000000";
export const PILOT_DAILY = "1000000.000000";
/** K=5 peer attestations: the same threshold Escrow.final() requires for open-window money. */
const PEER_FINAL_ATTESTATIONS = 5;
const PRIMARY_SLOW_TTL_MS = 300_000;
/** Cooldown before re-probing /chain/<id>/api/explorer/* once the origin reports it paused (503) or unsupported by read-node (404). */
const CHAIN_EXPLORER_PAUSED_TTL_MS = 300_000;
/** Bounded cooldown when primary failed and fallback /api/status is stale, so recovery after warming takes <=45s instead of 5m. */
const STALE_FALLBACK_COOLDOWN_MS = 45_000;
/** minepoa.com caches immutable-per-epoch network-facts with public, max-age=14400 on CDN; content is still verified by pins + open_epoch. */
const FACTS_MAX_AGE_S = 14_400;
/** Same cap readStatus uses on primary routes before hedging/falling over to a fallback alias. */
const PRIMARY_READ_TIMEOUT_MS = 3500;
const RECEIPT_PRIMARY_TIMEOUT_MS = 3500;
/** Hard ceiling on displayStatus() so /v1/escrow/capabilities always responds inside a 10s client timeout. */
const DISPLAY_TOTAL_TIMEOUT_MS = 8500;
/** 3 txs × 2 reads (tx + receipt) stays within Cloudflare Workers' 6-connection concurrency limit
 * and avoids overwhelming minepoa.com's Express receipt endpoint during cold-cache cuts. */
const CUT_BATCH_SIZE = 3;
/** Hard wall-clock ceiling on cut() so cold-cache reconciliation never hangs past HTTP/DO deadlines. */
const CUT_TOTAL_TIMEOUT_MS = 20_000;
/** Reuse fresh status cutoff/root during compact fallback-receipt lookup() within 30s to avoid redundant status probes. */
const LOOKUP_STATUS_CACHE_MS = 30_000;
export interface CoveredTxCache {
  get(wallet: string, ids: readonly string[]): Map<string, number>;
  set(wallet: string, entries: readonly [string, number][]): void;
  clear?(): void;
}
function isTimeoutError(e: unknown): boolean {
  return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}
function isTransientCutError(e: unknown): boolean {
  if (isTimeoutError(e)) return true;
  if (!(e instanceof Error)) return false;
  if (e.message === "ESCROW_NODE_HTTP") {
    const info = e as { httpStatus?: number; retryAfterSeconds?: number; paused?: boolean };
    // Never hammer an upstream that explicitly rate-limited, paused, or asked us to back off >= 2s.
    if (info.httpStatus === 429 || info.paused === true) return false;
    if (typeof info.retryAfterSeconds === "number" && info.retryAfterSeconds >= 2) return false;
    return true;
  }
  return Boolean((e as { transientCut?: boolean }).transientCut);
}
function sanitizeUpstreamText(value: unknown, maxLen = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen);
  return cleaned || undefined;
}
function isExplorerUnavailableError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.message === "ESCROW_NODE_HTTP") {
    const status = (e as { httpStatus?: number }).httpStatus;
    return status === 503 || status === 429;
  }
  return e.message === "ESCROW_NETWORK_HELD" && Boolean((e as { transientCut?: boolean }).transientCut);
}
function logNodeHttp(path: string, status: number, err?: unknown): void {
  const info = (err && typeof err === "object" ? err : {}) as {
    retryAfterSeconds?: number;
    upstreamError?: string;
    paused?: boolean;
    warming?: boolean;
  };
  console.error(JSON.stringify({
    event: "escrow-node-http",
    path: path.slice(0, 160),
    status,
    ...(typeof info.retryAfterSeconds === "number" ? { retryAfterSeconds: info.retryAfterSeconds } : {}),
    ...(info.upstreamError ? { upstreamError: info.upstreamError } : {}),
    ...(info.paused ? { paused: true } : {}),
    ...(info.warming ? { warming: true } : {}),
  }));
}
function unalignedCutError(reason: string, fields: Record<string, unknown>, heightAdvanced = false): Error {
  console.error(JSON.stringify({ event: "escrow-unaligned-cut", reason, ...fields }));
  return Object.assign(new Error("ESCROW_UNALIGNED_CUT"), { unalignedReason: reason, heightAdvanced });
}
function receiptCoversKnownBody(
  id: string,
  r: unknown,
  knownBody: Transfer,
  statusHeight: number,
  cutoff: number | undefined,
): boolean {
  if (!r || typeof r !== "object" || Array.isArray(r)) return false;
  const rec = r as Record<string, unknown>;
  if (rec.txid !== id) return false;
  if (rec.status !== "included") return false;
  if (rec.checkpoint_covered !== true) return false;
  if (rec.valid_in_open_window !== false) return false;
  if (rec.type !== "transfer") return false;
  if (rec.from !== knownBody.from) return false;
  if (rec.to !== undefined && rec.to !== knownBody.to) return false;
  if (rec.amount !== undefined && (typeof rec.amount !== "string" || (() => { try { return micros(rec.amount) !== micros(knownBody.amount); } catch { return true; } })())) return false;
  if (rec.memo !== undefined && rec.memo !== knownBody.memo) return false;
  if (rec.height !== undefined) {
    try { if (integer(rec.height) > statusHeight) return false; } catch { return false; }
  }
  if (rec.ts !== undefined) {
    try { if (integer(rec.ts) !== knownBody.ts) return false; } catch { return false; }
  }
  if (cutoff !== undefined && knownBody.ts > cutoff) return false;
  try {
    verifyTransfer(knownBody);
    if (txid(knownBody) !== id) return false;
  } catch {
    return false;
  }
  return true;
}
export class PoaHttpNetwork implements Network {
  private lastHeight?: number;
  private lastCutoff?: number;
  private lastCutoffHeight?: number;
  private lastRoot?: string;
  private lastStatusAt = 0;
  private primaryStatusSlowUntil = 0;
  private primaryFactsSlowUntil = 0;
  private primaryReceiptSlowUntil = 0;
  private chainExplorerPausedUntil = 0;
  private openWindowHeight?: number;
  private readonly openWindowAtHeight = new Set<string>();
  private readonly coveredMem = new Map<string, number>();
  constructor(private writesAllowed:()=>boolean, private request:typeof fetch=fetch,
    private pins:{engine:string;params:string}={engine:MAINNET_ENGINE_SHA256,params:MAINNET_PARAMS_SHA256},
    private clock:()=>number=Date.now, private apiToken?:string, private coveredStore?:CoveredTxCache) {
    // Native workerd fetch requires its global receiver, not this network adapter.
    // Arrow-function mocks and already-bound injected clients retain their behavior.
    this.request=request.bind(globalThis);
  }
  private readCovered(wallet:string,ids:readonly string[]):Map<string,number> {
    const out=new Map<string,number>();
    const missing:string[]=[];
    for(const id of ids){
      const h=this.coveredMem.get(`${wallet}:${id}`);
      if(h!==undefined)out.set(id,h);
      else missing.push(id);
    }
    if(missing.length&&this.coveredStore){
      const stored=this.coveredStore.get(wallet,missing);
      for(const [id,h] of stored){
        this.coveredMem.set(`${wallet}:${id}`,h);
        out.set(id,h);
      }
    }
    return out;
  }
  private writeCovered(wallet:string,entries:readonly [string,number][]):void {
    if(!entries.length)return;
    for(const [id,h] of entries)this.coveredMem.set(`${wallet}:${id}`,h);
    this.coveredStore?.set(wallet,entries);
  }
  private clearCovered():void {
    this.coveredMem.clear();
    this.openWindowAtHeight.clear();
    this.openWindowHeight=undefined;
    this.lastCutoffHeight=undefined;
    this.lastRoot=undefined;
    this.lastStatusAt=0;
    this.coveredStore?.clear?.();
  }
  /** PoA now requires an account token on most chain routes. Sent only as a header to the fixed
   * minepoa.com origin (never in a URL, never on redirects), and only when a token is configured. */
  private headers(base:Record<string,string>):Record<string,string> {
    const t=this.apiToken?.trim();return t?{...base,Authorization:`Bearer ${t}`}:base;
  }
  private async get(path:string, limit=2000000, signal?:AbortSignal, suppressHttpLog=false, maxAgeSec=120):Promise<any> {
    const r=await this.request(`https://minepoa.com${path}`,{signal:signal ?? AbortSignal.timeout(12000),redirect:"manual",headers:this.headers({Accept:"application/json"})});
    // workerd supports manual, not error. Never follow a redirected node URL.
    if(r.status>=300&&r.status<400){await r.body?.cancel();throw new Error("ESCROW_NODE_REDIRECT");}
    if(r.status===404){
      if(path.startsWith(`/chain/${CHAIN}/api/explorer/`)&&r.body){
        const reader=r.body.getReader();let sz=0;const parts:Uint8Array[]=[];
        try{
          while(sz<=1024){
            const {done,value}=await reader.read();if(done)break;
            sz+=value.byteLength;
            if(sz<=1024)parts.push(value);else{await reader.cancel();break;}
          }
          if(sz>0&&sz<=1024){
            const buf=new Uint8Array(sz);let off=0;for(const part of parts){buf.set(part,off);off+=part.length;}
            const parsed=JSON.parse(new TextDecoder("utf-8").decode(buf)) as {error?:unknown};
            if(parsed&&typeof parsed==="object"&&typeof parsed.error==="string"&&/^read-node\b/i.test(parsed.error)){
              this.chainExplorerPausedUntil=this.clock()+CHAIN_EXPLORER_PAUSED_TTL_MS;
              console.error(JSON.stringify({event:"escrow-explorer-fallback-cooldown",reason:"read_node_404",ttlMs:CHAIN_EXPLORER_PAUSED_TTL_MS}));
            }
          }
        }catch{ /* Bounded diagnostic peek only; never leak upstream text. */ }
        finally{reader.releaseLock();}
      }
      return null;
    }
    if(r.status===401||r.status===403){await r.body?.cancel();throw new Error("ESCROW_NODE_AUTH");}
    if(!r.ok){
      let warming=false;let paused=false;let retryAfterSeconds:number|undefined;let upstreamError:string|undefined;
      const ra=r.headers.get("retry-after");
      if(ra!==null&&/^\d+$/.test(ra)){const n=Number(ra);if(n>=1&&n<=3600)retryAfterSeconds=n;}
      if((r.status===503||r.status===429)&&r.body){
        const reader=r.body.getReader();let sz=0;const parts:Uint8Array[]=[];
        try{
          while(sz<=2048){
            const {done,value}=await reader.read();if(done)break;
            sz+=value.byteLength;
            if(sz<=2048)parts.push(value);else{await reader.cancel();break;}
          }
          if(sz>0&&sz<=2048){
            const buf=new Uint8Array(sz);let off=0;for(const part of parts){buf.set(part,off);off+=part.length;}
            const parsed=JSON.parse(new TextDecoder("utf-8").decode(buf)) as {error?:unknown;retry_after_seconds?:unknown};
            if(parsed&&typeof parsed==="object"){
              upstreamError=sanitizeUpstreamText(parsed.error);
              if(typeof parsed.retry_after_seconds==="number"&&Number.isInteger(parsed.retry_after_seconds)&&parsed.retry_after_seconds>=1&&parsed.retry_after_seconds<=3600){
                retryAfterSeconds=parsed.retry_after_seconds;
              }
              if(parsed.error==="warming"){
                warming=true;
              }else if(typeof parsed.error==="string"&&/\bpaused\b/i.test(parsed.error)){
                paused=true;
              }
            }
          }
        }catch{ /* Bounded diagnostic peek only; never leak raw upstream body. */ }
        finally{reader.releaseLock();}
      }else{
        await r.body?.cancel();
      }
      const err=Object.assign(new Error("ESCROW_NODE_HTTP"),{httpStatus:r.status,warming,paused,retryAfterSeconds,upstreamError});
      if(!suppressHttpLog)logNodeHttp(path,r.status,err);
      throw err;
    }
    const age=r.headers.get("age");
    if(age!==null&&(!/^\d+$/.test(age)||Number(age)>maxAgeSec)){
      await r.body?.cancel();
      const staleAgeS=/^\d+$/.test(age)&&Number.isSafeInteger(Number(age))?Number(age):undefined;
      throw new FreshnessError("ESCROW_STALE",{cause:"http_age_stale",...(staleAgeS!==undefined?{staleAgeS}:{})});
    }
    const reader=r.body!.getReader();let size=0;const chunks:Uint8Array[]=[];
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
      if(size>limit){await reader.cancel();throw new Error("ESCROW_NODE_RESPONSE_LIMIT");}chunks.push(value);}}
    finally{reader.releaseLock();}
    const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.length;}
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
  }
  private async getFirst(paths:string[], limit=2000000, displaySignal?:AbortSignal):Promise<any> {
    return (await this.getFirstTracked(paths,limit,displaySignal)).value;
  }
  /** Read a minepoa.com explorer endpoint (/api/explorer/*), falling back to /chain/<id>/api/explorer/*
   * only while that legacy alias is not in cooldown for reporting paused (503) or unsupported (read-node 404).
   * Prevents paused fallbacks from doubling load or masking primary timeouts/auth/HTTP errors. */
  private async getExplorer(suffix:string, limit=2000000):Promise<{value:any;fallbackSkipped:boolean}> {
    const primaryPath=`/api/explorer/${suffix}`;
    const fallbackPath=`/chain/${CHAIN}/api/explorer/${suffix}`;
    if(this.clock()<this.chainExplorerPausedUntil){
      return {value:await this.get(primaryPath,limit),fallbackSkipped:true};
    }
    let primaryErr:unknown;
    try{
      const v=await this.get(primaryPath,limit,undefined,true);
      if(v!==null)return {value:v,fallbackSkipped:false};
    }catch(e){
      if((e instanceof Error&&(e.message==="ESCROW_NODE_AUTH"||e.message==="ESCROW_NODE_HTTP"))||isTimeoutError(e)){
        primaryErr=e;
      }else{
        throw e;
      }
    }
    try{
      const fv=await this.get(fallbackPath,limit,undefined,true);
      if(fv!==null)return {value:fv,fallbackSkipped:false};
      if(primaryErr!==undefined){
        if(primaryErr instanceof Error&&primaryErr.message==="ESCROW_NODE_HTTP"){
          logNodeHttp(primaryPath,(primaryErr as {httpStatus?:number}).httpStatus??0,primaryErr);
        }
        throw primaryErr;
      }
      return {value:null,fallbackSkipped:this.clock()<this.chainExplorerPausedUntil};
    }catch(fallbackErr){
      const fbPaused=fallbackErr instanceof Error&&fallbackErr.message==="ESCROW_NODE_HTTP"&&Boolean((fallbackErr as {paused?:boolean}).paused);
      const fbTimeout=isTimeoutError(fallbackErr);
      if(fbPaused||fbTimeout){
        this.chainExplorerPausedUntil=this.clock()+CHAIN_EXPLORER_PAUSED_TTL_MS;
        console.error(JSON.stringify({event:"escrow-explorer-fallback-cooldown",reason:fbPaused?"paused_503":"timeout",ttlMs:CHAIN_EXPLORER_PAUSED_TTL_MS}));
        if(primaryErr!==undefined){
          if(primaryErr instanceof Error&&primaryErr.message==="ESCROW_NODE_HTTP"){
            logNodeHttp(primaryPath,(primaryErr as {httpStatus?:number}).httpStatus??0,primaryErr);
          }
          throw primaryErr;
        }
      }
      if(fallbackErr instanceof Error&&fallbackErr.message==="ESCROW_NODE_HTTP"){
        logNodeHttp(fallbackPath,(fallbackErr as {httpStatus?:number}).httpStatus??0,fallbackErr);
      }
      throw fallbackErr;
    }
  }
  /** Receipt reads cap a hung /chain/.../api/receipt route at RECEIPT_PRIMARY_TIMEOUT_MS,
   * then fall back to /api/receipt within the 12s financial budget and cool down the hung primary.
   * Binding checks stay on the caller; 401/503 handling stays fail-closed in getFirstTracked. */
  private async getReceipt(id:string):Promise<any> {
    const started=this.clock();
    const inCooldown=started<this.primaryReceiptSlowUntil;
    const paths=inCooldown?[`/api/receipt/${id}`,`/chain/${CHAIN}/api/receipt/${id}`]:[`/chain/${CHAIN}/api/receipt/${id}`,`/api/receipt/${id}`];
    const r=await this.getFirstTracked(paths,2000000,undefined,RECEIPT_PRIMARY_TIMEOUT_MS,started);
    if(inCooldown){
      if(r.timedOutFirst||r.httpFailedFirst)this.primaryReceiptSlowUntil=0;
    }else if(r.timedOutFirst||r.httpFailedFirst){
      this.primaryReceiptSlowUntil=this.clock()+PRIMARY_SLOW_TTL_MS;
      console.error(JSON.stringify({event:"escrow-primary-cooldown",route:"receipt",reason:r.timedOutFirst?"timeout":"http",ttlMs:PRIMARY_SLOW_TTL_MS}));
    }
    return r.value;
  }
  /** Same as getFirst, but also reports whether an earlier path was refused (401/403), failed with HTTP 5xx/429, or timed out before a fallback answered. */
  private async getFirstTracked(
    paths:string[],
    limit=2000000,
    sharedSignal?:AbortSignal,
    firstPathTimeoutMs?:number,
    startedAt?:number,
    maxAgeSec=120,
    accept?:(v:any)=>boolean,
  ):Promise<{value:any;refused:boolean;timedOutFirst:boolean;httpFailedFirst:boolean;pathUsed:string|null;primaryWarming:boolean;primaryRetryAfterS:number|null}> {
    let lastErr:unknown;let refused=false;let timedOutFirst=false;let httpFailedFirst=false;
    let primaryWarming=false;let primaryRetryAfterS:number|null=null;
    let suppressedHttp:{path:string;status:number}|null=null;
    for(let i=0;i<paths.length;i++){
      const path=paths[i]!;
      const isFallbackCapable=i===0&&paths.length>1;
      try{
        let v:any;
        if(isFallbackCapable&&firstPathTimeoutMs!==undefined&&firstPathTimeoutMs>0){
          if(sharedSignal){
            // Keep one shared total-budget AbortSignal across primary and fallback aliases. If primary stalls
            // past firstPathTimeoutMs, hedge the fallback in parallel while keeping primary in flight in
            // case fallback 404s, fails, or returns a stale digest while a slow healthy primary finishes.
            const HEDGE=Symbol("hedge");
            const primaryAttempt=this.get(path,limit,sharedSignal,true,maxAgeSec);
            type Settled<T>={ok:true;value:T}|{ok:false;error:unknown};
            const pState:Promise<Settled<any>>=primaryAttempt.then(
              value=>({ok:true as const,value}),
              error=>({ok:false as const,error}),
            );
            let timer:ReturnType<typeof setTimeout>|undefined;
            const cap=new Promise<typeof HEDGE>(resolve=>{timer=setTimeout(()=>resolve(HEDGE),firstPathTimeoutMs);});
            const raced=await Promise.race([pState,cap]).finally(()=>clearTimeout(timer));
            if(raced===HEDGE&&!sharedSignal.aborted){
              const fState:Promise<Settled<{value:any;refused:boolean;timedOutFirst:boolean;httpFailedFirst:boolean;pathUsed:string|null;primaryWarming:boolean;primaryRetryAfterS:number|null}>>=
                this.getFirstTracked(paths.slice(1),limit,sharedSignal,undefined,undefined,maxAgeSec,accept).then(
                  value=>({ok:true as const,value}),
                  error=>({ok:false as const,error}),
                );
              const winner=await Promise.race([
                pState.then(s=>({src:"primary" as const,s})),
                fState.then(s=>({src:"fallback" as const,s})),
              ]);
              if(winner.src==="fallback"){
                if(winner.s.ok&&winner.s.value.value!==null&&(!accept||accept(winner.s.value.value))){
                  return {value:winner.s.value.value,refused:winner.s.value.refused,timedOutFirst:true,httpFailedFirst:false,pathUsed:winner.s.value.pathUsed,primaryWarming:false,primaryRetryAfterS:null};
                }
                const ps=await pState;
                if(ps.ok&&ps.value!==null&&(!accept||accept(ps.value)))return {value:ps.value,refused:false,timedOutFirst:false,httpFailedFirst:false,pathUsed:path,primaryWarming:false,primaryRetryAfterS:null};
                if(winner.s.ok&&winner.s.value.value!==null){
                  const pErr=ps.ok?undefined:ps.error;
                  const pHttp=pErr instanceof Error&&pErr.message==="ESCROW_NODE_HTTP";
                  const pWarm=pHttp&&Boolean((pErr as {warming?:boolean}).warming);
                  const pRetry=pHttp&&typeof (pErr as {retryAfterSeconds?:number}).retryAfterSeconds==="number"?(pErr as {retryAfterSeconds?:number}).retryAfterSeconds!:null;
                  return {value:winner.s.value.value,refused:winner.s.value.refused,timedOutFirst:!pHttp,httpFailedFirst:pHttp,pathUsed:winner.s.value.pathUsed,primaryWarming:pWarm,primaryRetryAfterS:pRetry};
                }
                if(ps.ok&&ps.value!==null)return {value:ps.value,refused:false,timedOutFirst:false,httpFailedFirst:false,pathUsed:path,primaryWarming:false,primaryRetryAfterS:null};
                if(!winner.s.ok)throw winner.s.error;
                if(!ps.ok){
                  if(ps.error instanceof Error&&ps.error.message==="ESCROW_NODE_HTTP"){
                    console.error(JSON.stringify({event:"escrow-node-http",path:path.slice(0,64),status:(ps.error as {httpStatus?:number}).httpStatus??0}));
                  }
                  throw ps.error;
                }
                return {value:null,refused:winner.s.value.refused,timedOutFirst:true,httpFailedFirst:false,pathUsed:null,primaryWarming:false,primaryRetryAfterS:null};
              }else{
                if(winner.s.ok&&winner.s.value!==null&&(!accept||accept(winner.s.value)))return {value:winner.s.value,refused:false,timedOutFirst:false,httpFailedFirst:false,pathUsed:path,primaryWarming:false,primaryRetryAfterS:null};
                const primaryErr=winner.s.ok?undefined:winner.s.error;
                const primaryRefused=primaryErr instanceof Error&&primaryErr.message==="ESCROW_NODE_AUTH";
                const primaryHttp=primaryErr instanceof Error&&primaryErr.message==="ESCROW_NODE_HTTP";
                const pWarm=primaryHttp&&Boolean((primaryErr as {warming?:boolean}).warming);
                const pRetry=primaryHttp&&typeof (primaryErr as {retryAfterSeconds?:number}).retryAfterSeconds==="number"?(primaryErr as {retryAfterSeconds?:number}).retryAfterSeconds!:null;
                const fs=await fState;
                if(fs.ok&&fs.value.value!==null&&(!accept||accept(fs.value.value)||!winner.s.ok||winner.s.value===null)){
                  return {value:fs.value.value,refused:primaryRefused||fs.value.refused,timedOutFirst:!primaryRefused&&!primaryHttp,httpFailedFirst:primaryHttp,pathUsed:fs.value.pathUsed,primaryWarming:pWarm,primaryRetryAfterS:pRetry};
                }
                if(winner.s.ok&&winner.s.value!==null)return {value:winner.s.value,refused:false,timedOutFirst:false,httpFailedFirst:false,pathUsed:path,primaryWarming:false,primaryRetryAfterS:null};
                if(!fs.ok)throw fs.error;
                if(!winner.s.ok){
                  if(primaryHttp){
                    console.error(JSON.stringify({event:"escrow-node-http",path:path.slice(0,64),status:(winner.s.error as {httpStatus?:number}).httpStatus??0}));
                  }
                  throw winner.s.error;
                }
                return {value:null,refused:primaryRefused||fs.value.refused,timedOutFirst:!primaryRefused&&!primaryHttp,httpFailedFirst:primaryHttp,pathUsed:null,primaryWarming:pWarm,primaryRetryAfterS:pRetry};
              }
            }
            const ps=raced===HEDGE?await pState:raced;
            if(!ps.ok)throw ps.error;
            v=ps.value;
          }else{
            v=await this.get(path,limit,AbortSignal.timeout(firstPathTimeoutMs),true,maxAgeSec);
          }
        }else if(!sharedSignal&&i>0&&startedAt!==undefined){
          const remaining=Math.max(1000,12000-Math.max(0,this.clock()-startedAt));
          v=await this.get(path,limit,AbortSignal.timeout(remaining),isFallbackCapable,maxAgeSec);
        }else{
          v=await this.get(path,limit,sharedSignal,isFallbackCapable,maxAgeSec);
        }
        if(v!==null)return {value:v,refused,timedOutFirst,httpFailedFirst,pathUsed:path,primaryWarming,primaryRetryAfterS};
      }catch(e){
        if(e instanceof Error&&e.message==="ESCROW_NODE_AUTH"){refused=true;lastErr=e;continue;}
        if(e instanceof Error&&e.message==="ESCROW_NODE_HTTP"){
          if(isFallbackCapable){
            httpFailedFirst=true;
            suppressedHttp={path,status:(e as {httpStatus?:number}).httpStatus??0};
            if((e as {warming?:boolean}).warming)primaryWarming=true;
            if(typeof (e as {retryAfterSeconds?:number}).retryAfterSeconds==="number")primaryRetryAfterS=(e as {retryAfterSeconds?:number}).retryAfterSeconds!;
          }
          else suppressedHttp=null;
          lastErr=e;continue;
        }
        if(isFallbackCapable&&isTimeoutError(e)&&!sharedSignal?.aborted){timedOutFirst=true;lastErr=e;continue;}
        throw e;
      }
    }
    if(suppressedHttp&&lastErr instanceof Error&&lastErr.message==="ESCROW_NODE_HTTP"){
      console.error(JSON.stringify({event:"escrow-node-http",path:suppressedHttp.path.slice(0,64),status:suppressedHttp.status}));
    }
    if(lastErr)throw lastErr;
    return {value:null,refused,timedOutFirst,httpFailedFirst,pathUsed:null,primaryWarming,primaryRetryAfterS};
  }
  async status():Promise<Status> { return this.readStatus(false); }
  /** Read-only observation using the SAME protocol and rollback checks.
   * A little transport/processing grace avoids labelling slow successful reads stale.
   * The uncached financial path retains its exact 12s deadline and every pin/age check. */
  displayStatus():Promise<Status> {
    return this.readStatus(true);
  }
  private async readStatus(display:boolean):Promise<Status> {
    const started=integer(this.clock());
    const timing:ReadTiming={statusMs:null,factsMs:null,totalMs:0};
    const readSignal=display?AbortSignal.timeout(DISPLAY_TOTAL_TIMEOUT_MS):AbortSignal.timeout(12000);
    const primaryInCooldown=started<this.primaryStatusSlowUntil;
    const statusPaths=primaryInCooldown?["/api/status",`/chain/${CHAIN}/api/status`]:[`/chain/${CHAIN}/api/status`,"/api/status"];
    const primaryCap=primaryInCooldown?RECEIPT_PRIMARY_TIMEOUT_MS:PRIMARY_READ_TIMEOUT_MS;
    const factsInCooldown=started<this.primaryFactsSlowUntil;
    const factsPaths=factsInCooldown
      ?["/api/network-facts",`/chain/${CHAIN}/api/network-facts`,"/api/network/facts"]
      :[`/chain/${CHAIN}/api/network-facts`,"/api/network-facts","/api/network/facts"];
    const isFreshStatusCandidate=(cand:any):boolean=>{
      if(!cand||typeof cand!=="object")return false;
      if(cand.stale===true)return false;
      if(typeof cand.stale_age_s==="number"&&cand.stale_age_s>120)return false;
      if(typeof cand.as_of==="string"){
        const parsed=Date.parse(cand.as_of);
        if(!Number.isSafeInteger(parsed)||this.clock()-parsed>120000)return false;
      }
      return true;
    };
    try {
      // If PoA refuses the chain status route, its public summary is not a substitute: it is a
      // stale digest without a chain id. Hold honestly as "ledger locked" (ESCROW_NODE_AUTH)
      // instead of reporting a misleading network-identity mismatch.
      let statusFallbackUsed=false;
      let statusPrimaryWarming=false;
      let statusPrimaryRetryAfterS:number|null=null;
      const statusRead=(async()=>{
        try{
          const r=await this.getFirstTracked(statusPaths,2000000,readSignal,primaryCap,started,120,isFreshStatusCandidate);
          if(r.refused&&!(r.value&&typeof r.value==="object"&&r.value.chain_id===CHAIN))throw new Error("ESCROW_NODE_AUTH");
          const fallbackUsed=r.timedOutFirst||r.httpFailedFirst;
          statusFallbackUsed=fallbackUsed;
          statusPrimaryWarming=r.primaryWarming;
          statusPrimaryRetryAfterS=r.primaryRetryAfterS;
          if(primaryInCooldown){
            if(fallbackUsed)this.primaryStatusSlowUntil=0;
          }else if(fallbackUsed){
            this.primaryStatusSlowUntil=this.clock()+PRIMARY_SLOW_TTL_MS;
            console.error(JSON.stringify({event:"escrow-primary-cooldown",route:"status",reason:r.timedOutFirst?"timeout":"http",ttlMs:PRIMARY_SLOW_TTL_MS}));
          }else{
            this.primaryStatusSlowUntil=0;
          }
          return r.value;
        }finally{if(display)timing.statusMs=Math.max(0,this.clock()-started);}
      })();
      let factsPathUsed:string|null=null;
      const factsRead=(async()=>{
        try{
          const r=await this.getFirstTracked(factsPaths,2000000,readSignal,PRIMARY_READ_TIMEOUT_MS,started,FACTS_MAX_AGE_S);
          factsPathUsed=r.pathUsed;
          const fallbackUsed=r.timedOutFirst||r.httpFailedFirst;
          if(factsInCooldown){
            if(fallbackUsed)this.primaryFactsSlowUntil=0;
          }else if(fallbackUsed){
            this.primaryFactsSlowUntil=this.clock()+PRIMARY_SLOW_TTL_MS;
            console.error(JSON.stringify({event:"escrow-primary-cooldown",route:"facts",reason:r.timedOutFirst?"timeout":"http",ttlMs:PRIMARY_SLOW_TTL_MS}));
          }else{
            this.primaryFactsSlowUntil=0;
          }
          return r.value;
        }finally{if(display)timing.factsMs=Math.max(0,this.clock()-started);}
      })();
      const pending=[statusRead,factsRead];
      let s:any,f:any;
      if(display){
        // Wait for BOTH reads to settle, including a failed sibling. A completed
        // display probe must not leave an old upstream request behind the cache.
        const settled=await Promise.allSettled(pending);
        const failure=settled.find(v=>v.status==="rejected");
        if(failure?.status==="rejected")throw failure.reason;
        [s,f]=settled.map(v=>(v as PromiseFulfilledResult<any>).value);
      }else [s,f]=await Promise.all(pending);
      let observedAt=integer(this.clock());
      if(!(observedAt>=started && (display || observedAt-started<=12000))){
        throw new FreshnessError("ESCROW_STALE",{cause:"read_duration"});
      }
    need(f?.chain_id===CHAIN&&s?.K===5&&(s.chain_id===undefined||s.chain_id===CHAIN),"ESCROW_NODE_CHAIN");
    if(f.economics?.K!==undefined)need(integer(f.economics.K)===5,"ESCROW_NODE_CHAIN");
    // If CDN-cached network-facts lagged by an epoch boundary, retry an alternate facts path once before failing closed.
    if(s.epochs_closed!==undefined&&f.open_epoch!==undefined&&integer(s.epochs_closed)!==integer(f.open_epoch)){
      const altFacts=factsPaths.filter(p=>p!==factsPathUsed);
      if(altFacts.length&&!readSignal.aborted){
        try{
          const alt=await this.getFirstTracked(altFacts,2000000,readSignal,undefined,undefined,FACTS_MAX_AGE_S);
          if(alt.value&&alt.value.chain_id===CHAIN&&alt.value.open_epoch!==undefined&&integer(alt.value.open_epoch)===integer(s.epochs_closed)){
            f=alt.value;
            this.primaryFactsSlowUntil=0;
            observedAt=integer(this.clock());
            if(!(observedAt>=started&&(display||observedAt-started<=12000))){
              throw new FreshnessError("ESCROW_STALE",{cause:"read_duration"});
            }
          }
        }catch(e){
          if(e instanceof FreshnessError)throw e;
        }
      }
      if(integer(s.epochs_closed)!==integer(f.open_epoch)){
        console.error(JSON.stringify({event:"escrow-unaligned-cut",reason:"epoch_mismatch",statusEpochsClosed:integer(s.epochs_closed),factsOpenEpoch:integer(f.open_epoch)}));
        throw new FreshnessError("ESCROW_UNALIGNED_CUT",{cause:"unaligned_cut"});
      }
    }
    // On live minepoa.com, checkpoint compaction resets `txs` to the current open window while
    // `final` retains a wider finalized count (e.g. txs: 1177, final: 4285), so validate non-negative
    // integer counters without assuming final <= txs.
    if(s.txs!==undefined)integer(s.txs);
    if(s.final!==undefined)integer(s.final);
    need(this.pins && /^[0-9a-f]{64}$/.test(this.pins.engine) && /^[0-9a-f]{64}$/.test(this.pins.params),"ESCROW_PROTOCOL_UNPINNED");
    need(f.engine_sha256===this.pins.engine && f.params_sha256===this.pins.params,"ESCROW_PROTOCOL_CHANGED");
    const cpHeight=s.checkpoint&&typeof s.checkpoint==="object"&&s.checkpoint.height!==undefined?integer(s.checkpoint.height):undefined;
    const topHeight=s.checkpoint_height!==undefined?integer(s.checkpoint_height):undefined;
    if(cpHeight!==undefined&&topHeight!==undefined)need(cpHeight===topHeight,"ESCROW_CHECKPOINT");
    const height=integer(cpHeight??topHeight);
    const cutoff=s.checkpoint&&typeof s.checkpoint==="object"&&s.checkpoint.cutoff_ts!==undefined?integer(s.checkpoint.cutoff_ts):undefined;
    if(cutoff!==undefined)need(cutoff*1000<=observedAt+300000,"ESCROW_FUTURE_CHECKPOINT");
    if(this.lastHeight!==undefined&&height<this.lastHeight){this.clearCovered();need(false,"ESCROW_CHECKPOINT_ROLLBACK");}
    if(cutoff!==undefined&&this.lastCutoff!==undefined&&!(cutoff>=this.lastCutoff&&(height!==this.lastHeight||cutoff===this.lastCutoff))){this.clearCovered();need(false,"ESCROW_CHECKPOINT_ROLLBACK");}
    const hasStateRoot=typeof s.state_root==="string"&&/^[0-9a-f]{64}$/.test(s.state_root);
    const age=s.stale_age_s;
    const ageInvalid=age!==undefined&&(!Number.isSafeInteger(age)||age<0||age>120);
    const hasExplicitFreshness=s.as_of!==undefined||s.stale!==undefined;
    const asOf=typeof s.as_of==="string"?Date.parse(s.as_of):(!hasExplicitFreshness&&cutoff!==undefined&&observedAt-cutoff*1000<=43200000?observedAt:Number.NaN);
    // Live /api/status omits `stale` when fresh (emitting `stale: true` only when stale) and carries
    // a fresh `as_of` + 64-hex `state_root`. Keep requiring explicit `stale: false` whenever `stale`
    // is present or when freshness is paired with an unrooted/old checkpoint cutoff.
    const implicitFreshStatus=s.stale===undefined&&typeof s.as_of==="string"&&hasStateRoot&&
      (cutoff===undefined||observedAt-cutoff*1000<=43200000);
    const staleFlagBad=hasExplicitFreshness&&!implicitFreshStatus&&s.stale!==false;
    const stale=staleFlagBad || !Number.isSafeInteger(asOf) ||
      asOf>observedAt+5000 || observedAt-asOf>120000 || ageInvalid;
    if(stale){
      // Bound cooldown to 45s when fallback /api/status is itself stale, so recovery after warming does not wait 5 minutes.
      if(!primaryInCooldown&&statusFallbackUsed){
        this.primaryStatusSlowUntil=Math.min(this.primaryStatusSlowUntil,started+STALE_FALLBACK_COOLDOWN_MS);
      }
      const computedAgeS=Number.isSafeInteger(age)&&age>=0?age:(Number.isSafeInteger(asOf)&&observedAt>=asOf?Math.floor((observedAt-asOf)/1000):undefined);
      throw new FreshnessError("ESCROW_STALE",{
        cause:statusPrimaryWarming?"upstream_warming":"status_stale",
        ...(computedAgeS!==undefined?{staleAgeS:computedAgeS}:{}),
        ...(statusPrimaryRetryAfterS!==null?{retryAfterSeconds:statusPrimaryRetryAfterS}:{}),
      });
    }
    this.lastHeight=height;
    if(cutoff!==undefined){this.lastCutoff=cutoff;this.lastCutoffHeight=height;}
    const effectiveCutoff=cutoff!==undefined?cutoff:(this.lastCutoffHeight===height?this.lastCutoff:undefined);
    const root=hasStateRoot?s.state_root:(cutoff!==undefined?digest(["poa-checkpoint-cut/v1",CHAIN,height,cutoff]):"");
    this.lastRoot=/^[0-9a-f]{64}$/.test(root)?root:undefined;
    this.lastStatusAt=observedAt;
    const rootKind:"state_root"|"synthetic_cutoff"|undefined=hasStateRoot?"state_root":(cutoff!==undefined?"synthetic_cutoff":undefined);
    return {chain:f.chain_id,asOf,stale,height,root,...(rootKind?{rootKind}:{}), ...(effectiveCutoff!==undefined?{cutoff:effectiveCutoff}:{}),
      // Native transfers are documented fee-free; if exposed, a contrary node fee fails closed.
      fee:s.transfer_fee ?? "0.000000", ...(display?{readTiming:{...timing,totalMs:Math.max(0,this.clock()-started)}}:{})};
    } catch(error) {
      if(display)throw new DisplayReadError(error,{...timing,totalMs:Math.max(0,this.clock()-started)});
      throw error;
    }
  }
  async lookup(id:string):Promise<Observation|null> { return (await this.observe(id))?.o??null; }
  /** Lookup plus which receipt shape answered (legacy carries from/type and validity flags). */
  private async observe(
    id:string,
    knownStatus?:Status,
    diag?:{receipt?:any;fallbackSkipped?:boolean},
  ):Promise<{o:Observation;legacy:boolean;receipt:any;explorer:any}|null> {
    need(/^[0-9a-f]{64}$/.test(id),"ESCROW_TXID");
    // Query minepoa.com's authoritative receipt routes first (returning 404 when unseen and
    // {status:"rejected",...} for permanently rejected txs) so unseen/rejected txs never trigger
    // hanging 503/timeout probes against /api/explorer/tx/:id. When a non-rejected receipt exists,
    // any explorer failure still fails closed.
    const r=await this.getReceipt(id);
    if(diag)diag.receipt=r;
    if(!r)return null;
    if(typeof r==="object"&&r!==null&&r.status==="rejected"&&r.checkpoint_covered!==true&&r.valid_in_open_window!==true&&(r.txid===undefined||r.txid===id)){
      console.error(JSON.stringify({event:"escrow-receipt-rejected",txid:id,txPrefix:id.slice(0,12),code:typeof r.code==="string"?r.code.slice(0,48):null}));
      return null;
    }
    let t:any;
    let fallbackSkipped=false;
    try{
      const res=await this.getExplorer(`tx/${id}`);
      t=res.value;
      fallbackSkipped=res.fallbackSkipped;
      if(diag)diag.fallbackSkipped=fallbackSkipped;
    }catch(error){
      const errInfo=(error&&typeof error==="object"?error:{}) as {httpStatus?:number;retryAfterSeconds?:number;upstreamError?:string};
      console.error(JSON.stringify({
        event:"escrow-explorer-miss",
        txid:id,
        txPrefix:id.slice(0,12),
        receiptStatus:typeof r==="object"&&r!==null&&typeof r.status==="string"?r.status.slice(0,32):"unknown",
        code:typeof r==="object"&&r!==null&&typeof r.code==="string"?r.code.slice(0,48):null,
        ...(typeof errInfo.httpStatus==="number"?{httpStatus:errInfo.httpStatus}:{}),
        ...(typeof errInfo.retryAfterSeconds==="number"?{retryAfterSeconds:errInfo.retryAfterSeconds}:{}),
        ...(errInfo.upstreamError?{upstreamError:errInfo.upstreamError}:{}),
        ...(isTimeoutError(error)?{reason:"timeout"}:{}),
      }));
      throw error;
    }
    if(!t){
      if(fallbackSkipped){
        console.error(JSON.stringify({event:"escrow-explorer-miss",txid:id,txPrefix:id.slice(0,12),receiptStatus:typeof r==="object"&&r!==null&&typeof r.status==="string"?r.status.slice(0,32):"unknown",code:typeof r==="object"&&r!==null&&typeof r.code==="string"?r.code.slice(0,48):null,fallbackSkipped:true,reason:"index_lag"}));
        throw Object.assign(new Error("ESCROW_NETWORK_HELD"),{transientCut:true});
      }
      return null;
    }
    need(typeof t==="object"&&typeof r==="object","ESCROW_TX_BINDING");
    need(t.id===id&&r.txid===id,"ESCROW_TX_BINDING");verifyTransfer(t.body);
    if(r.height!==undefined)integer(r.height);
    // PoA's receipt now carries only {txid, ts, status, height}. Sender/type/finality are bound
    // from the explorer record; legacy receipt fields, when present, must still agree exactly.
    const legacy=r.from!==undefined||r.type!==undefined;
    if(legacy)need(r.from===t.body.from&&r.type==="transfer","ESCROW_RECEIPT_BINDING");
    else need(t.type==="transfer"&&t.from_addr===t.body.from,"ESCROW_RECEIPT_BINDING");
    if(t.type!==undefined)need(t.type==="transfer"&&t.body.type==="transfer","ESCROW_RECEIPT_BINDING");
    if(t.from_addr!==undefined)need(t.from_addr===t.body.from,"ESCROW_RECEIPT_BINDING");
    if(t.to_addr!==undefined)need(t.to_addr===t.body.to,"ESCROW_RECEIPT_BINDING");
    if(t.amount!==undefined)need(typeof t.amount==="string"&&micros(t.amount)===micros(t.body.amount),"ESCROW_RECEIPT_BINDING");
    if(t.memo!==undefined)need(t.memo===t.body.memo,"ESCROW_RECEIPT_BINDING");
    const attestations=integer(t.atts);
    const legacyValid=r.valid_in_open_window===true||r.checkpoint_covered===true;
    // New receipt shape: only an explorer-final record with peer-final attestations counts.
    const explorerFinal=(t.final===1||t.final===true)&&attestations>=PEER_FINAL_ATTESTATIONS;
    let checkpoint:Observation["checkpoint"]=null;
    if(r.checkpoint_covered===true){
      // Explicit node-trust mode: receipt coverage + a matching current checkpoint cut.
      // This is not independent quorum/anchor proof verification and must not be called that.
      const s=knownStatus??await this.status(),height=t.finality?.height??t.checkpointed?.height??t.checkpoint_height;
      if(Number.isSafeInteger(height)&&height>=0&&height<=s.height&&!s.stale)checkpoint={height:s.height,root:s.root,anchored:true,quorum:5};
    }else if(!legacy&&knownStatus===undefined&&r.status==="included"&&explorerFinal){
      // Compact /api/receipt/:id omits checkpoint_covered; on standalone lookup(), derive checkpoint
      // status from explicit per-tx `checkpointed.height` or verified `body.ts < status.cutoff`
      // (matching cut()'s pinned-engine predicate) without inventing coverage when status/cutoff is
      // unavailable, ambiguous (ts === cutoff), or contradicted (checkpointed && ts > cutoff).
      const explicitCp=t.checkpointed!==undefined&&t.checkpointed!==null;
      const cpHeight=explicitCp&&typeof t.checkpointed==="object"&&Number.isSafeInteger(t.checkpointed.height)&&t.checkpointed.height>=0
        ?t.checkpointed.height:undefined;
      const ts=integer(t.body.ts,1);
      const cachedFresh=this.lastHeight!==undefined&&this.lastRoot!==undefined&&this.lastStatusAt>0&&
        this.clock()-this.lastStatusAt<=LOOKUP_STATUS_CACHE_MS;
      const cachedCutoff=cachedFresh&&this.lastCutoffHeight===this.lastHeight?this.lastCutoff:undefined;
      if(cachedFresh&&(cpHeight!==undefined||cachedCutoff!==undefined)){
        const byCheckpoint=cpHeight!==undefined&&cpHeight<=this.lastHeight!;
        const afterCutoff=cachedCutoff!==undefined&&ts>cachedCutoff;
        const byCutoff=cachedCutoff!==undefined&&ts<cachedCutoff;
        if(!(byCheckpoint&&afterCutoff)&&(byCheckpoint||byCutoff)){
          checkpoint={height:this.lastHeight!,root:this.lastRoot!,anchored:true,quorum:5};
        }
      }else if(cpHeight!==undefined||!cachedFresh){
        try{
          const s=await this.status();
          const byCheckpoint=cpHeight!==undefined&&cpHeight<=s.height;
          const afterCutoff=s.cutoff!==undefined&&ts>s.cutoff;
          const byCutoff=s.cutoff!==undefined&&ts<s.cutoff;
          if(!s.stale&&/^[0-9a-f]{64}$/.test(s.root)&&!(byCheckpoint&&afterCutoff)&&(byCheckpoint||byCutoff)){
            checkpoint={height:s.height,root:s.root,anchored:true,quorum:5};
          }
        }catch{
          // Best-effort checkpoint enrichment on compact fallback receipt: preserve peer-final lookup().
        }
      }
    }
    return {o:{id,body:t.body,chain:t.body.cid,valid:r.status==="included"&&(legacyValid||explorerFinal),
      attestations,checkpoint},legacy,receipt:r,explorer:t};
  }
  async incoming(wallet:string):Promise<string[]> {
    address(wallet);
    const b=(await this.getExplorer(`address/${wallet}`)).value;
    if(!b||b.address!==wallet||!Array.isArray(b.txs))return [];
    const seen=new Set<string>();
    for(const t of b.txs){
      if(t&&typeof t==="object"&&t.to_addr===wallet&&t.type==="transfer"&&
        typeof t.id==="string"&&/^[0-9a-f]{64}$/.test(t.id))seen.add(t.id);
    }
    return [...seen];
  }
  private async retryTransient<T>(fn:()=>Promise<T>):Promise<T> {
    try{return await fn();}
    catch(error){
      if(!isTransientCutError(error))throw error;
      await new Promise(resolve=>setTimeout(resolve,200));
      return await fn();
    }
  }
  async cut(wallet:string,ids:string[],status:Status,knownBodies?:ReadonlyMap<string,Transfer>):Promise<Cut> {
    address(wallet);
    const b=await this.retryTransient(async()=>(await this.getExplorer(`address/${wallet}`)).value);
    const addrHeight=b?.balance_as_of?.checkpoint_height;
    if(b?.address!==wallet||addrHeight!==status.height){
      throw unalignedCutError(
        "address_height_mismatch",
        {addressMatch:b?.address===wallet,addressHeight:addrHeight??null,statusHeight:status.height},
        Number.isSafeInteger(addrHeight)&&addrHeight>status.height,
      );
    }
    let cutoff=status.cutoff!==undefined?integer(status.cutoff):(this.lastCutoffHeight===status.height?this.lastCutoff:undefined);
    let cutoffTried=cutoff!==undefined;
    if(this.openWindowHeight!==status.height){
      this.openWindowAtHeight.clear();
      this.openWindowHeight=status.height;
    }
    const cachedHeights=this.readCovered(wallet,ids);
    const coveredSet=new Set<string>();
    const uncachedIds:string[]=[];
    const seenUncached=new Set<string>();
    const fallbackCovered:[string,number][]=[];
    for(const id of ids){
      const cachedHeight=cachedHeights.get(id);
      if(cachedHeight!==undefined&&cachedHeight<=status.height)coveredSet.add(id);
      else if(this.openWindowAtHeight.has(`${wallet}:${id}`))continue;
      else if(!seenUncached.has(id)){seenUncached.add(id);uncachedIds.push(id);}
    }
    // Observe uncached transactions in small parallel batches (3 txs = 6 connections), reusing the
    // verified cut status and persisting each verified checkpoint-covered batch immediately so a
    // transient upstream hiccup later in a cold cut never throws away already-verified work.
    const cutStarted=this.clock();
    for(let i=0;i<uncachedIds.length;i+=CUT_BATCH_SIZE){
      if(i>0&&this.clock()-cutStarted>CUT_TOTAL_TIMEOUT_MS)throw new Error("ESCROW_NETWORK_HELD");
      const batch=uncachedIds.slice(i,i+CUT_BATCH_SIZE);
      const settled=await Promise.allSettled(batch.map(async id=>{
        const diag:{receipt?:any;fallbackSkipped?:boolean}={};
        try{
          return {id,seen:await this.retryTransient(()=>this.observe(id,status,diag)),receiptFallback:false};
        }catch(err){
          const knownBody=knownBodies?.get(id);
          if(knownBody&&isExplorerUnavailableError(err)&&receiptCoversKnownBody(id,diag.receipt,knownBody,status.height,cutoff)){
            const info=err as {httpStatus?:number;retryAfterSeconds?:number};
            console.error(JSON.stringify({
              event:"escrow-cut-receipt-fallback",
              txid:id,
              txPrefix:id.slice(0,12),
              height:status.height,
              ...(typeof info.httpStatus==="number"?{httpStatus:info.httpStatus}:{}),
              ...(typeof info.retryAfterSeconds==="number"?{retryAfterSeconds:info.retryAfterSeconds}:{}),
            }));
            return {id,seen:null,receiptFallback:true};
          }
          if(err&&typeof err==="object")Object.assign(err,{txid:id});
          throw err;
        }
      }));
      const batchNewlyCovered:[string,number][]=[];
      let firstFailure:unknown;let failed=false;
      try{
        for(const item of settled){
          if(item.status==="rejected"){
            if(!failed){failed=true;firstFailure=item.reason;}
            continue;
          }
          const {id,seen,receiptFallback}=item.value;
          if(receiptFallback){
            coveredSet.add(id);
            fallbackCovered.push([id,status.height]);
            continue;
          }
          const o=seen?.o;
          if(o?.checkpoint){
            if(o.checkpoint.height>status.height){
              throw unalignedCutError("tx_height_ahead",{txid:id,txHeight:o.checkpoint.height,statusHeight:status.height});
            }
            coveredSet.add(id);
            batchNewlyCovered.push([id,o.checkpoint.height]);
          }
          else if(seen&&!seen.legacy){
            // Current receipt shape (no checkpoint_covered). Two coverage signals, either sufficient:
            //  - PoA's explicit per-tx explorer field `checkpointed:{height}` ("covered by a 5/5-signed,
            //    chain-anchored checkpoint") at or below the checkpoint this balance is as of;
            //  - the pinned engine's own coverage predicate for that checkpoint: body.ts < cutoff.ts.
            // Not covered only when body.ts > cutoff.ts (same-second ties need the cutoff tx's txCmp
            // order, which we do not have). Covered money must also be peer-final (K=5) to count as
            // baked. Contradictions and anything else hold; nothing is guessed.
            const t=seen.explorer,ts=integer(o!.body.ts,1);
            const cpHeight=t.checkpointed!==undefined&&t.checkpointed!==null?integer(t.checkpointed.height):undefined;
            const byCheckpoint=cpHeight!==undefined&&cpHeight<=status.height;
            if(!byCheckpoint&&!cutoffTried){
              cutoffTried=true;
              try{
                const snap=await this.getFirst(["/api/snapshot",`/chain/${CHAIN}/api/snapshot`],8000000);
                if(snap?.params?.chain_id===CHAIN&&snap.checkpoint&&integer(snap.checkpoint.height)===status.height&&snap.checkpoint.cutoff?.ts!==undefined){
                  cutoff=integer(snap.checkpoint.cutoff.ts);
                  this.lastCutoff=cutoff;this.lastCutoffHeight=status.height;
                }
              }catch{/* No snapshot cutoff available; fail closed below as ESCROW_CHECKPOINT_DETAILS_REQUIRED. */}
            }
            const afterCutoff=cutoff!==undefined&&ts>cutoff;
            const byCutoff=cutoff!==undefined&&ts<cutoff;
            need(!(byCheckpoint&&afterCutoff),"ESCROW_CHECKPOINT_DETAILS_REQUIRED");
            if(byCheckpoint||byCutoff){
              need(o!.valid===true&&o!.attestations>=PEER_FINAL_ATTESTATIONS,"ESCROW_CHECKPOINT_DETAILS_REQUIRED");
              coveredSet.add(id);
              batchNewlyCovered.push([id,byCheckpoint?cpHeight!:status.height]);
              continue;
            }
            need(afterCutoff,"ESCROW_CHECKPOINT_DETAILS_REQUIRED");
            this.openWindowAtHeight.add(`${wallet}:${id}`);
          }
          else if(o&&o.attestations>=PEER_FINAL_ATTESTATIONS){
            // Legacy receipt: peer-final open-window money is excluded from checkpoint-only
            // reconciliation only on an explicit checkpoint_covered:false (already verified in seen.receipt).
            const r=seen!.receipt;
            need(r?.txid===id&&r.status==="included","ESCROW_TX_BINDING");
            need(r.checkpoint_covered===false,"ESCROW_CHECKPOINT_DETAILS_REQUIRED");
            this.openWindowAtHeight.add(`${wallet}:${id}`);
          }
        }
      }finally{
        this.writeCovered(wallet,batchNewlyCovered);
      }
      if(failed)throw firstFailure;
    }
    const covered=[...coveredSet];
    const after=await this.status();
    if(after.stale||after.height!==status.height){
      throw unalignedCutError(
        after.stale?"post_cut_stale":"post_cut_height_changed",
        {statusHeight:status.height,afterHeight:after.height,afterStale:after.stale},
        !after.stale&&after.height>status.height,
      );
    }
    const mixedSyntheticRoot=
      (status.rootKind==="synthetic_cutoff"&&after.rootKind==="state_root")||
      (status.rootKind==="state_root"&&after.rootKind==="synthetic_cutoff");
    if(after.root!==status.root&&!mixedSyntheticRoot){
      throw unalignedCutError("post_cut_root_mismatch",{
        statusHeight:status.height,
        afterHeight:after.height,
        statusRootKind:status.rootKind??"unknown",
        afterRootKind:after.rootKind??"unknown",
      });
    }
    // Persist receipt-fallback covered heights only after post-cut alignment succeeds.
    this.writeCovered(wallet,fallbackCovered);
    return {chain:CHAIN,height:status.height,root:status.root,balance:b.balance,covered};
  }
  async context(wallet:string, knownTxid?:string):Promise<Context> {
    address(wallet);
    const s=await this.status();
    let snap:any=null;
    const readSnapshot=async()=>{
      if(snap)return snap;
      snap=await this.getFirst(["/api/snapshot",`/chain/${CHAIN}/api/snapshot`],8000000);
      return snap;
    };
    let cutoff=s.cutoff??(this.lastCutoffHeight===s.height?this.lastCutoff:undefined);
    if(cutoff===undefined){
      // Bounded snapshot fallback when status does not include checkpoint.cutoff_ts.
      const loaded=await readSnapshot();
      need(loaded?.params?.chain_id===CHAIN&&loaded.checkpoint,"ESCROW_CONTEXT_UNAVAILABLE");
      cutoff=integer(loaded.checkpoint.cutoff?.ts);
      if(loaded.checkpoint.height!==undefined&&integer(loaded.checkpoint.height)===s.height){
        this.lastCutoff=cutoff;this.lastCutoffHeight=s.height;
      }
    }
    const own=(await this.getExplorer(`address/${wallet}`)).value;
    need(own?.address===wallet&&Array.isArray(own.txs),"ESCROW_NONCE_CONTEXT");
    // "Most recent outgoing tx" is only meaningful on a newest-first listing; anything else holds.
    for(let i=1;i<own.txs.length;i++)need(Number.isSafeInteger(own.txs[i]?.ts)&&Number.isSafeInteger(own.txs[i-1]?.ts)&&own.txs[i].ts<=own.txs[i-1].ts,"ESCROW_NONCE_CONTEXT");
    const explorerTxId=own.txs.find((t:any)=>t?.from_addr===wallet)?.id;
    const candidateIds=[explorerTxId,knownTxid].filter((x):x is string=>typeof x==="string"&&/^[0-9a-f]{64}$/.test(x));
    const firstId=candidateIds[0];
    let nextNonce:number;
    if(typeof firstId==="string"){
      const first=await this.getReceipt(firstId);
      const legacy=first!==null&&typeof first==="object"&&(first.from!==undefined||first.next_nonce!==undefined);
      nextNonce=legacy?await this.legacyNonce(wallet,candidateIds):await this.explorerNonce(wallet,own,knownTxid,s,cutoff,readSnapshot);
    } else {
      // PoA mainnet transfers start at nonce 1 without requiring a prior `join` tx (`nonces.get(from) ?? 0`).
      // Allow nonce 1 only when our journal has no finalized outgoing tx, the address listing is non-empty and
      // untruncated (<100 rows), aligned to the current checkpoint cut, funded, and strictly incoming.
      need(
        knownTxid===undefined &&
        own.txs.length>0 && own.txs.length<100 &&
        own.balance_as_of?.checkpoint_height===s.height &&
        typeof own.balance==="string" && micros(own.balance)>0n &&
        own.txs.every((t:any)=>t&&typeof t==="object"&&typeof t.from_addr==="string"&&t.from_addr!==wallet),
        "ESCROW_ENROLLED_SENDER_REQUIRED",
      );
      nextNonce=1;
    }
    const list=(await this.getExplorer("txs")).value;
    need(Array.isArray(list),"ESCROW_PARENTS");const parents:string[]=[];
    for(const t of list.slice(0,8)){
      if(!t||typeof t!=="object"||typeof t.id!=="string"||!/^[0-9a-f]{64}$/.test(t.id)||parents.includes(t.id))continue;
      const receipt=await this.getReceipt(t.id);
      if(!(receipt?.txid===t.id&&receipt.status==="included"))continue;
      const legacyOk=receipt.valid_in_open_window===true||receipt.checkpoint_covered===true;
      // Current receipt shape: the explorer listing must show the parent final.
      const explorerOk=receipt.from===undefined&&receipt.valid_in_open_window===undefined&&receipt.checkpoint_covered===undefined&&(t.final===1||t.final===true);
      if(legacyOk||explorerOk)parents.push(t.id);
      if(parents.length===2)break;
    }
    need(parents.length===2,"ESCROW_PARENTS");return {nextNonce,parents,cutoff};
  }
  /** Legacy receipts: the node's next_nonce for the wallet's own included txs. */
  private async legacyNonce(wallet:string,candidateIds:string[]):Promise<number> {
    let nextNonce=0;
    for(const txId of new Set(candidateIds)){
      const r=await this.getReceipt(txId);
      need(r?.status==="included"&&r.from===wallet&&(r.valid_in_open_window===true||r.checkpoint_covered===true),"ESCROW_NONCE_CONTEXT");
      nextNonce=Math.max(nextNonce,integer(r.next_nonce,1));
    }
    return nextNonce;
  }
  /** Current receipts carry no next_nonce. The pinned engine/client build a tx with
   * nonce = (sender's last consumed nonce) + 1, so take the wallet's most recent outgoing tx from
   * the explorer address view and require it to be (a) the same tx our journal last finalized,
   * when we have one, (b) bound to its id by body hash and to this wallet, (c) included and
   * peer-final, so its nonce was consumed. When a burst of >=100 incoming deposits pushes our
   * last finalized outgoing tx past the 100-row explorer cap, verify knownTxid directly AND
   * cross-verify its exact nonce against the checkpoint-signed snapshot state with zero gap
   * between cutoff and the oldest row in own.txs. Any gap, reorder, foreign spend or pending tx holds. */
  private async explorerNonce(
    wallet:string,
    own:any,
    knownTxid:string|undefined,
    status:Status,
    cutoff:number,
    readSnapshot:()=>Promise<any>,
  ):Promise<number> {
    const txs:any[]=own.txs;
    const latest=txs.find((t:any)=>t?.from_addr===wallet);
    let id:string;
    let truncatedFallback=false;
    if(latest&&typeof latest.id==="string"&&/^[0-9a-f]{64}$/.test(latest.id)){
      if(knownTxid!==undefined)need(latest.id===knownTxid,"ESCROW_NONCE_CONTEXT");
      id=latest.id;
    } else {
      // Truncated (>=100 strictly-incoming rows) fallback when our journal already has a verified last outgoing tx.
      need(
        typeof knownTxid==="string" && /^[0-9a-f]{64}$/.test(knownTxid) &&
        txs.length>=100 &&
        own.balance_as_of?.checkpoint_height===status.height &&
        txs.every((t:any)=>t&&typeof t==="object"&&typeof t.from_addr==="string"&&t.from_addr!==wallet&&Number.isSafeInteger(t.ts)),
        "ESCROW_ENROLLED_SENDER_REQUIRED",
      );
      const oldestListedTs=integer(txs[txs.length-1]?.ts,1);
      // Require the 100-row incoming window to reach back to or before the checkpoint cutoff so no post-cutoff
      // outgoing tx can hide between cutoff and the 100th listed incoming tx.
      need(oldestListedTs<=cutoff,"ESCROW_NONCE_CONTEXT");
      id=knownTxid!;
      truncatedFallback=true;
    }
    const [t,r]=await Promise.all([
      this.getExplorer(`tx/${id}`).then(x=>x.value),
      this.getReceipt(id),
    ]);
    need(t&&typeof t==="object"&&r&&typeof r==="object","ESCROW_NONCE_CONTEXT");
    need(r.txid===id&&r.status==="included"&&r.from===undefined&&r.next_nonce===undefined,"ESCROW_NONCE_CONTEXT");
    const body=t.body;
    need(t.id===id&&body&&typeof body==="object"&&!Array.isArray(body)&&txid(body)===id,"ESCROW_NONCE_CONTEXT");
    need(body.from===wallet&&t.from_addr===wallet&&body.cid===CHAIN&&typeof body.type==="string"&&t.type===body.type,"ESCROW_NONCE_CONTEXT");
    if(body.type==="transfer")verifyTransfer(body);
    need((t.final===1||t.final===true)&&integer(t.atts)>=PEER_FINAL_ATTESTATIONS,"ESCROW_NONCE_CONTEXT");
    const consumedNonce=integer(body.nonce,1);
    if(truncatedFallback){
      const oldestListedTs=integer(txs[txs.length-1]?.ts,1);
      need(integer(body.ts,1)<=oldestListedTs,"ESCROW_NONCE_CONTEXT");
      const snap=await readSnapshot();
      const syntheticRoot=digest(["poa-checkpoint-cut/v1",CHAIN,status.height,cutoff]);
      const snapCutoff=snap?.checkpoint?.cutoff?.ts!==undefined?integer(snap.checkpoint.cutoff.ts):undefined;
      need(
        snap?.params?.chain_id===CHAIN &&
        snap.checkpoint &&
        integer(snap.checkpoint.height)===status.height &&
        (snapCutoff===undefined || snapCutoff===cutoff) &&
        (!status.root || !snap.checkpoint.state_root || snap.checkpoint.state_root===status.root || status.root===syntheticRoot),
        "ESCROW_NONCE_CONTEXT",
      );
      const cpNonce=snap.checkpoint.state?.nonces?.[wallet];
      need(Number.isSafeInteger(cpNonce)&&cpNonce===consumedNonce,"ESCROW_NONCE_CONTEXT");
    }
    return consumedNonce+1;
  }
  async submit(body:Transfer):Promise<void> {
    need(this.writesAllowed(),"ESCROW_NETWORK_WRITES_DISABLED");verifyTransfer(body);
    const r=await this.request(`https://minepoa.com/chain/${CHAIN}/api/submit`,{method:"POST",redirect:"manual",signal:AbortSignal.timeout(12000),
      headers:this.headers({"content-type":"application/json"}),body:JSON.stringify({kind:"tx",body})});
    // The service always resolves submission by tx lookup, including 202 and 4xx. No retries here.
    if(r.status>=300&&r.status<400){await r.body?.cancel();need(false,"ESCROW_NODE_REDIRECT");}
    if(!r.ok){
      let code:string|undefined;let err:string|undefined;
      try{
        const reader=r.body?.getReader();
        if(reader){
          const chunks:Uint8Array[]=[];let size=0;
          try{
            while(size<512){
              const {done,value}=await reader.read();if(done)break;
              const take=value.subarray(0,Math.max(0,512-size));
              chunks.push(take);size+=take.byteLength;
              if(size>=512){await reader.cancel();break;}
            }
          }finally{reader.releaseLock();}
          const bytes=new Uint8Array(size);let off=0;
          for(const part of chunks){bytes.set(part,off);off+=part.byteLength;}
          const parsed=JSON.parse(new TextDecoder("utf-8").decode(bytes)) as Record<string,unknown>;
          if(typeof parsed?.code==="string")code=parsed.code.replace(/[\r\n\t]+/g," ").slice(0,48);
          if(typeof parsed?.error==="string")err=parsed.error.replace(/[\r\n\t]+/g," ").slice(0,80);
        }
      }catch{await r.body?.cancel().catch(()=>{});}
      console.error(JSON.stringify({event:"escrow-submit-http",status:r.status,txPrefix:txid(body).slice(0,12),nonce:body.nonce,...(code?{code}:{}),...(err?{error:err}:{})}));
      return;
    }
    await r.body?.cancel();
  }
}
