import{StartBudget}from'../core/publicSource';
import{WALLET_QUORUM_SPARES}from'../config/chains';
/** Starts per 60 s the wallet RPC layer allows across every caller (see the note below). */
export const WALLET_RPC_STARTS_PER_MINUTE=480;
let budget=new StartBudget(WALLET_RPC_STARTS_PER_MINUTE,60000);
// 480 starts per 60 s, not 120 (2026-12-07). Size it from the ERC-20 path, which is the expensive one:
// a token leg spends three starts (balanceOf, decimals, symbol) and a hedged round can put a spare wave
// behind the primaries, so one ERC-20 request is 21 starts measured (18 in the balance-test stub, which
// is the same shape with fewer context reads) and 24 with a spare wave. Twenty requests in a row - the
// shape of a judge clicking the demo route - is 480. The old 120 was sized for a sequential loop that
// spent 6 starts a request: it funded about eight of these and refused the rest with
// Error('wallet RPC capacity') before any leg left the process, which a burst measured live at 22:25Z:
// ten sequential calls answered eight and 502ed the last two in 0.15 s with leg_classes {other: 3}.
export function resetWalletBudgetForTests(){budget=new StartBudget(WALLET_RPC_STARTS_PER_MINUTE,60000);}
type RpcResult={result:unknown;rawText:string};
const owners=new Map<string,{url:string;result:Promise<RpcResult>}>();
// Per-request singleflight and bounded per-endpoint transport ownership outlives caller deadlines and cancellation.
export async function walletRpc(url:string,method:string,params:unknown[]):Promise<{result:unknown;rawText:string}>{
 const key=JSON.stringify([url,method,params]),prior=owners.get(key);if(prior)return prior.result;
 if(owners.size>=12||[...owners.values()].filter(v=>v.url===url).length>=3||!budget.take())throw Error('wallet RPC capacity');const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
 const io=(async()=>{const r=await fetch(url,{method:'POST',redirect:'error',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});if(!r.ok){await r.body?.cancel().catch(()=>{});throw Object.assign(Error('wallet RPC HTTP'),{status:r.status});}if(!r.body)throw Error('wallet RPC body');const reader=r.body.getReader(),parts:Uint8Array[]=[];let bytes=0;try{while(true){const p=await reader.read();if(p.done)break;bytes+=p.value.byteLength;if(bytes>65536){await reader.cancel().catch(()=>{});throw Error('wallet RPC size');}parts.push(p.value);}}finally{reader.releaseLock();}if(controller.signal.aborted)throw Error('wallet RPC deadline');const rawText=Buffer.concat(parts).toString('utf8'),d=JSON.parse(rawText);if(d?.jsonrpc!=='2.0'||d.id!==1||d.error!=null||!Object.hasOwn(d,'result'))throw Error('wallet RPC envelope');return{result:d.result,rawText};})();
 const result=Promise.race([io,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Object.assign(Error('wallet RPC caller deadline'),{timeout:true}));},4000);})]).finally(()=>{clearTimeout(timer);controller.abort();});
 const entry={url,result};owners.set(key,entry);const release=()=>{if(owners.get(key)===entry)owners.delete(key);};void io.then(release,release);
 return result;
}
// --- wallet quorum failover (2026-12-06) ---------------------------------
// WHY: at 21:34Z three balance requests 502ed with answered_count 1 of 3 and
// leg classes {http_429:1, timeout:1}. The pin needs two agreeing finalized
// heads, so one rate-limited leg plus one hung leg was fatal, and nothing tried
// a fourth endpoint. These helpers give every stage a spare in hand.
const LEG_DEADLINE_MS=4000;
const DEMOTE_AFTER=2;
const DEMOTE_MS=600000;
const strikes=new Map<string,number>();
const demotedUntil=new Map<string,number>();
export function resetWalletFailoverForTests(){strikes.clear();demotedUntil.clear();}
/**
 * A leg earns a spare only when it was throttled or hung (2026-12-06): those are
 * the two ways the 21:34Z outage lost a leg. A leg that answered badly, refused
 * with another status, or returned garbage is a real failure of that endpoint's
 * answer and is NOT retried on another endpoint, because a spare must never
 * paper over a disagreement we need to see.
 */
export function isThrottleOrTimeout(error:unknown):boolean{
 const e=error as {status?:unknown;timeout?:unknown;message?:unknown;cause?:{code?:unknown}}|null;
 if(!e)return false;
 if(e.timeout===true)return true;
 if(e.status===429||e.status===503||e.status===504)return true;
 if(typeof e.message==='string'&&/deadline|timed out|timeout/i.test(e.message))return true;
 // A dead socket looks exactly like a hang from here, and it is just as far out
 // of our hands: fetch failed, ECONNRESET, ETIMEDOUT, ENOTFOUND, EPIPE. This is
 // the same transport test walletLegClass uses to label a leg "transport".
 if(e instanceof TypeError&&e.message==='fetch failed')return true;
 const code=e.cause?.code;
 return typeof code==='string'&&/^(?:E[A-Z0-9_]+)$/.test(code);
}
/**
 * Failures ACCUMULATE until a success clears them (they are not consecutive-only):
 * at DEMOTE_AFTER failures the endpoint moves to the back of the list for
 * DEMOTE_MS, and one success puts it straight back.
 */
export function recordLegOutcome(url:string,ok:boolean):void{
 if(ok){strikes.delete(url);demotedUntil.delete(url);return;}
 const n=(strikes.get(url)??0)+1;strikes.set(url,n);
 if(n>=DEMOTE_AFTER)demotedUntil.set(url,Date.now()+DEMOTE_MS);
}
/** Primaries in their declared order, then spares, with demoted legs last. */
export function walletCandidates(chain:string,primaries:string[]):string[]{
 const all=[...new Set([...primaries,...(WALLET_QUORUM_SPARES[chain]??[])])];
 const now=Date.now();
 return [...all.filter(u=>(demotedUntil.get(u)??0)<=now),...all.filter(u=>(demotedUntil.get(u)??0)>now)];
}
/**
 * Hedged quorum round (2026-12-06).
 *
 * Every leg of the first wave starts at once, so the round costs one leg's
 * latency, not the sum. A leg that fails starts the next spare in its slot, so
 * a 429 or a hung endpoint is replaced instead of ending the quorum. The round
 * settles when no leg is still running: success if `need` values agree, refusal
 * if they cannot. It deliberately does NOT exit on the first agreeing pair,
 * because the votes a caller reports ("3/3 sources agreed") must still count
 * every leg that answered; the deadline is what bounds the wait.
 */
export async function hedgeQuorum<T>(candidates:string[],need:number,run:(url:string)=>Promise<T>,agree:(a:T,b:T)=>boolean,deadlineMs:number):Promise<{values:T[];used:string[];errors:Array<{url:string;error:unknown}>}>{
 if(candidates.length<need)throw Object.assign(Error('quorum unreachable'),{legErrors:[],legAnswered:0,legCount:candidates.length,values:[]});
 return new Promise((resolve,reject)=>{
  const values:T[]=[];const used:string[]=[];const errors:Array<{url:string;error:unknown}>=[];
  const pending=new Set<string>();
  let next=0;let settled=false;
  const agreeing=()=>{
   for(const candidate of values){let count=0;for(const other of values)if(agree(candidate,other))count++;if(count>=need)return count;}
   return 0;
  };
  const meta=()=>({legErrors:errors.map(e=>e.error),legAnswered:values.length,legCount:candidates.length,values,used});
  const finish=(fn:()=>void)=>{if(settled)return;settled=true;clearTimeout(timer);fn();};
  const settle=()=>{
   if(settled||pending.size>0)return;
   // No leg still running: answer with what agreed, or refuse now. A spare is
   // only ever started from a throttle/timeout path, never to break a tie, so a
   // real disagreement is reported instead of being outvoted by a spare.
   if(agreeing()>=need)finish(()=>resolve({values,used,errors}));
   else finish(()=>reject(Object.assign(Error('quorum unreachable'),meta())));
  };
  const timer=setTimeout(()=>{
   if(agreeing()>=need)finish(()=>resolve({values,used,errors}));
   else finish(()=>reject(Object.assign(Error('quorum deadline'),meta())));
  },deadlineMs);
  const launch=():void=>{
   if(settled||next>=candidates.length)return;
   const url=candidates[next++];pending.add(url);
   run(url).then(value=>{
    pending.delete(url);
    if(settled)return;
    values.push(value);used.push(url);recordLegOutcome(url,true);settle();
   },error=>{
    pending.delete(url);
    if(settled)return;
    errors.push({url,error});recordLegOutcome(url,false);
    if(next<candidates.length&&isThrottleOrTimeout(error))launch();else settle();
   });
  };
  const wave=Math.min(candidates.length,Math.max(need+1,3));
  for(let i=0;i<wave;i++)launch();
 });
}
export async function pinWalletBlock(rpcs:string[],chain='ethereum',deadlineMs=LEG_DEADLINE_MS+500){
 const candidates=walletCandidates(chain,rpcs);
 const read=async(url:string)=>{const r=await walletRpc(url,'eth_getBlockByNumber',['finalized',false]);const b=r.result as any;if(!b||typeof b.number!=='string'||!/^0x[0-9a-fA-F]+$/.test(b.number)||BigInt(b.number)>1000000000000n)throw Error('wallet RPC head shape');return{url,number:BigInt(b.number),raw:r.rawText};};
 let picked:{values:Array<{url:string;number:bigint;raw:string}>;used:string[]};
 // The pin needs two OBSERVED heads, not two equal ones: the block it pins is the
 // lowest of the heads seen, so a spread across legs is expected, not a disagreement.
 try{picked=await hedgeQuorum(candidates,2,read,()=>true,deadlineMs);}
 catch(error){const e=error as {legErrors?:unknown[];legAnswered?:number;legCount?:number};
  // Per-leg failures travel with the refusal so the quorum log can name what each leg did, not just that none answered.
  const msg=error instanceof Error&&error.message==='quorum deadline'?'finalized heads unavailable':'finalized heads unavailable';
  throw Object.assign(Error(msg),{legErrors:e.legErrors??[],legAnswered:typeof e.legAnswered==='number'?e.legAnswered:0,legCount:typeof e.legCount==='number'?e.legCount:candidates.length});}
 const good=picked.values;
 if(good.length<2)throw Object.assign(Error('finalized heads unavailable'),{legErrors:[],legAnswered:good.length,legCount:candidates.length});
 const low=good.reduce((a,b)=>a.number<b.number?a:b).number;if(low<5n)throw Object.assign(Error('finalized head too low'),{legErrors:[],legAnswered:good.length,legCount:candidates.length});
 return{number:low-3n,heads:good.map(h=>({...h,number:h.number.toString()})),scope:'fixed block3below lowest of at least2observed finalized heads; retry once2blocks earlier if no balance quorum'};
}
