/** HTTP boundary for signed public escrow calls. Admin HTTP remains separate. */
import { need, parseJSON, exact, Fault } from "../src/core.js";
import { escrowPreflightMessage, parseEscrowFault } from "../src/errors.js";
import { MARKET_QUERY_KEYS, parseMarketQuery } from "./escrow-public.js";
const UNKNOWN_CODES=new Set(["ESCROW_UNAVAILABLE","ESCROW_HELD","DURABILITY_UNKNOWN_RESTART_AND_QUERY","OUTCOME_UNKNOWN","UNKNOWN_OUTCOME"]);
const BAD_REQUEST_CODES=new Set(["ESCROW_COMMAND_EXPIRED","ESCROW_COMMAND_SCHEMA","ESCROW_SIGNATURE","ESCROW_ADDRESS","ESCROW_DOMAIN","ESCROW_IDEMPOTENCY_KEY"]);
interface PublicEnv { POA_ESCROW_ENABLED?:string;POA_ESCROW_PER_TX?:string;POA_ESCROW_DAILY?:string;PUBLIC_EXPLORER_URL:string; }
export interface PublicRpc { escrowRead(path:string,query:Record<string,string>):Promise<unknown>;escrowCommand(packet:string,endpoint:string):Promise<unknown>; }
export interface SanitizedErrorLog {
  errorName: string;
  errorCode: string | null;
  errorMessage: string | null;
  httpStatus?: number;
}
export interface EscrowHttpErrorInfo extends SanitizedErrorLog {
  part: string;
  status: number;
  code: string;
  registryCode: string | null;
  dispatched: boolean;
  readingRpc: boolean;
  parsed: boolean;
}
/** Redact keys, bearer tokens, poa1 addresses, and long hex/base58/base64 blobs before structured logging. */
export function sanitizeErrorForLog(error: unknown): SanitizedErrorLog {
  const errorName = error instanceof Error && error.name
    ? error.name.replace(/[^\w.-]/g, "").slice(0, 48) || "Error"
    : error === null ? "null" : typeof error;
  const rawCode = error instanceof Fault
    ? error.code
    : (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : null);
  const msg = error instanceof Error && typeof error.message === "string" ? error.message : "";
  const errorCode = rawCode && /^[A-Z0-9_:-]{1,80}$/.test(rawCode)
    ? rawCode
    : (/^[A-Z][A-Z0-9_:-]{1,79}$/.test(msg) ? msg : null);
  const rawHttp = error && typeof error === "object" ? (error as { httpStatus?: unknown }).httpStatus : undefined;
  const httpStatus = typeof rawHttp === "number" && Number.isInteger(rawHttp) && rawHttp >= 100 && rawHttp <= 599
    ? rawHttp
    : undefined;
  const cleaned = msg
    .replace(/-----BEGIN[\s\S]*?-----/g, "[REDACTED_KEY]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\bpoa1[1-9A-HJ-NP-Za-km-z]{16,}\b/g, "[ADDR]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, "[TOKEN]")
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return {
    errorName,
    errorCode,
    errorMessage: cleaned && cleaned !== errorCode ? cleaned : null,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}
const headers={"cache-control":"no-store","content-type":"application/json; charset=utf-8","x-content-type-options":"nosniff","referrer-policy":"no-referrer"};
const reply=(status:number,body:unknown)=>new Response(JSON.stringify(body),{status,headers});
export async function escrowHttp(request:Request,env:PublicEnv,rpc:()=>PublicRpc,onError?:(info:EscrowHttpErrorInfo)=>void):Promise<Response>{
  let dispatched=false;
  let readingRpc=false;
  let part="unknown";
  try{
    const u=new URL(request.url);
    part=u.pathname.startsWith("/v1/escrow/")?u.pathname.slice("/v1/escrow/".length).slice(0,48):"unknown";
    need(u.pathname.startsWith("/v1/escrow/")&&["capabilities","market","domain","subnames","intent","withdraw","command","account"].includes(part),"ESCROW_ROUTE");
    const keys=[...u.searchParams.keys()];need(new Set(keys).size===keys.length,"DUPLICATE_QUERY");
    if(env.POA_ESCROW_ENABLED!=="true")return part==="capabilities"&&request.method==="GET"?reply(200,{enabled:false,paused:true,held:true,holdReason:"POA payments not open",address:null,limits:{perTransaction:env.POA_ESCROW_PER_TX??"250000.000000",daily:env.POA_ESCROW_DAILY??"1000000.000000"}}):reply(404,{code:"NOT_FOUND"});
    if(request.method==="GET"){
      need(["capabilities","market","domain","subnames","intent"].includes(part),"METHOD_NOT_ALLOWED");
      const allowed: readonly string[]=part==="domain"?["name"]:part==="subnames"?["parent"]:part==="intent"?["id","txid"]:part==="market"?MARKET_QUERY_KEYS:[];
      need(keys.every(k=>allowed.includes(k)),"QUERY_NOT_ALLOWED");
      const query=Object.fromEntries(u.searchParams);
      if(part==="market")parseMarketQuery(query);
      if(part==="domain")need(typeof query.name==="string"&&query.name.length>0&&query.name.length<=256,"ESCROW_NAME");
      if(part==="subnames"&&query.parent!==undefined)need(query.parent.length>0&&query.parent.length<=256,"ESCROW_NAME");
      if(part==="intent"){need(/^[0-9a-f]{64}$/.test(query.id??""),"ESCROW_DEPOSIT_INTENT");if(query.txid)need(/^[0-9a-f]{64}$/.test(query.txid),"ESCROW_TXID");}
      readingRpc=true;return reply(200,await rpc().escrowRead(part,query));
    }
    need(request.method==="POST"&&["intent","withdraw","command","account"].includes(part),"METHOD_NOT_ALLOWED");need(!u.search,"QUERY_NOT_ALLOWED");
    need(!request.headers.has("authorization"),"ESCROW_NO_ADMIN_CREDENTIAL");
    const origin=request.headers.get("origin");if(origin)need(origin===u.origin||origin===new URL(env.PUBLIC_EXPLORER_URL).origin,"ORIGIN");
    need(!["cross-site","same-site"].includes(request.headers.get("sec-fetch-site")??""),"ORIGIN");
    need(request.headers.get("content-type")==="application/json"&&!request.headers.has("content-encoding"),"CONTENT_TYPE");
    const len=request.headers.get("content-length");if(len!==null)need(/^[0-9]+$/.test(len)&&Number(len)<=65536,"BODY_TOO_LARGE");
    const reader=request.body?.getReader();need(reader,"EMPTY_BODY");let size=0;const chunks:Uint8Array[]=[];
    try{while(true){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();throw new Fault("BODY_TOO_LARGE");}chunks.push(value);}}finally{reader.releaseLock();}
    const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}
    const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);exact(parseJSON(text),["command","signature"]);
    dispatched=true;return reply(200,await rpc().escrowCommand(text,part));
  }catch(e){
    const parsed=parseEscrowFault(e);
    const code=parsed?.code??(readingRpc?"ESCROW_UNAVAILABLE":"ESCROW_HELD");
    const registryCode=parsed?.registryCode??null;
    const unknown=dispatched&&(!parsed||UNKNOWN_CODES.has(code));
    const readUnavailable=readingRpc&&(!parsed||UNKNOWN_CODES.has(code));
    const status=(unknown||readUnavailable)?503:code==="BODY_TOO_LARGE"?413:(BAD_REQUEST_CODES.has(code)||!code.startsWith("ESCROW_"))?400:409;
    if(onError){
      try{
        onError({part,status,code,registryCode,dispatched,readingRpc,parsed:Boolean(parsed),...sanitizeErrorForLog(e)});
      }catch{ /* Diagnostic callback must never alter the HTTP error envelope. */ }
    }
    const message=unknown
      ?"Outcome unknown: do not send a new payment. Replay the exact signed packet if unexpired, or query signed POST /v1/escrow/account with params:{key:\"<command.key>\"} and check /v1/names/<name>. Because issue orders are atomic, only sign a fresh key after confirming no deed, debit, or committed record exists."
      :readUnavailable
        ?"Escrow read is temporarily unavailable. Retry this read shortly."
        :escrowPreflightMessage(code,registryCode);
    return reply(status,{code,accepted:unknown?"unknown":false,...(registryCode?{registryCode}:{}),...(message?{message}:{})});}
}
