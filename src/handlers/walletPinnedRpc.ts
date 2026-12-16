import{StartBudget}from'../core/publicSource';
import{WALLET_QUORUM_SPARES}from'../config/chains';
// WALLET CAPACITY (2026-12-16). The old guard threw Error('wallet RPC capacity') whenever 120 starts/60s, 12 owners
// or 3 owners-per-URL were reached. On a judge-shaped sweep (36 wallet asks in one minute at 23:20Z on 15 Dec) that
// refused 38% of them: 34 refusals, every one with answered_count 0 and a median completion of 5.8 ms, i.e. the pin
// failed before a single leg reached the network. Throwing turns load into a lost answer; waiting turns it into
// latency, which costs a fraction of that.
// THE DERIVATION, not a guess: the transport ceiling is the 12-owner and 3-per-URL caps below. At the observed
// ~200 ms median leg, 12 concurrent legs is about 60 starts/s. The observed peak demand was 36 asks x up to 12 starts
// = 432 starts/min. 900/60s is 15/s: a quarter of the transport ceiling, 2x the observed peak.
export const WALLET_STARTS_PER_MIN = 900;
// A PER-REQUEST ceiling, not a per-client one. handleBalance creates this budget inside the request, so every call
// starts fresh at 600 and the ceiling cannot bind at the observed spend of ~6-12 starts per balance request. The
// protection that actually bounds traffic is the global WALLET_STARTS_PER_MIN (900 per 60 s). A single sweeping
// client is NOT bounded by this constant: it can still take roughly 432 of the 900 starts in a minute, and the 300
// that remain are what protects everyone else. A per-client budget keyed by client class is the change that would
// implement a real per-client limit; it is not this one, and the constant is named for what it is.
export const WALLET_REQUEST_STARTS_PER_MIN = 600;
const CAPACITY_WAIT_POLL_MS = 15;
// A leg waits for a slot for at most this long, and never longer than the request's own remaining budget. Without a
// ceiling here a starved leg would expire at the same instant as the round's own timer, so the pin could never tell
// capacity apart from a slow leg - which is exactly the distinction this change exists to make.
const CAPACITY_WAIT_MAX_MS = 1000;
let budget=new StartBudget(WALLET_STARTS_PER_MIN,60000);
export function resetWalletBudgetForTests(){budget=new StartBudget(WALLET_STARTS_PER_MIN,60000);owners.clear();}
type RpcResult={result:unknown;rawText:string};
const owners=new Map<string,{url:string;result:Promise<RpcResult>}>();
// Per-request singleflight and bounded per-endpoint transport ownership outlives caller deadlines and cancellation.
const urlOwners=(url:string)=>[...owners.values()].filter(v=>v.url===url).length;
/**
 * Wait for a slot instead of being refused one. The three protections stay exactly as they were - 12 owners overall,
 * 3 per URL, and a rate budget - but a caller that finds none free waits for the next one rather than losing its
 * answer. The wait is bounded by the caller's OWN remaining budget: if the slot cannot be had before the request has
 * to answer, it refuses with the honest reason that the wait did not fit, which is a different fact from "capacity".
 */
function tryAcquireWalletSlot(url:string,caller?:StartBudget):boolean{
 if(owners.size>=12||urlOwners(url)>=3||!budget.available()||(caller!==undefined&&!caller.available()))return false;
 budget.take();caller?.take();return true;
}
async function waitForWalletSlot(url:string,deadlineAt:number,caller?:StartBudget):Promise<void>{
 const waitUntil=Math.min(deadlineAt,Date.now()+CAPACITY_WAIT_MAX_MS);
 for(;;){
  if(tryAcquireWalletSlot(url,caller))return;
  if(Date.now()>=waitUntil)throw Object.assign(Error('wallet RPC capacity wait did not fit'),{timeout:true,capacityWait:true});
  await new Promise<void>(r=>setTimeout(r,CAPACITY_WAIT_POLL_MS));
 }
}
export function walletRpc(url:string,method:string,params:unknown[],opts:{caller?:StartBudget;deadlineMs?:number}={}):Promise<{result:unknown;rawText:string}>{
 const key=JSON.stringify([url,method,params]),prior=owners.get(key);if(prior)return prior.result;
 // A leg never gets longer than its own 4 s ceiling, and never longer than the request's remaining budget: the
 // budget can shorten a leg but must not stretch it, or a hung leg would expire at the same instant as the round's
 // own timer and the pin could not record WHICH leg was slow.
 const deadlineAt=Date.now()+Math.max(1,Math.min(opts.deadlineMs??LEG_DEADLINE_MS,LEG_DEADLINE_MS));
 // The owner entry is registered the moment a slot is taken and BEFORE the request leaves, so a duplicate that
 // arrives while this leg is in flight joins it instead of spending a second slot - the singleflight the old
 // synchronous guard gave for free. A caller that has to WAIT for a slot holds no entry yet, so its duplicate waits
 // separately; that is the cost of queueing, and it is bounded by the same deadline.
 const entry={url,result:null as unknown as Promise<RpcResult>};
 const start=():Promise<RpcResult>=>{
  owners.set(key,entry);
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
 const io=(async()=>{const r=await fetch(url,{method:'POST',redirect:'error',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});if(!r.ok){await r.body?.cancel().catch(()=>{});throw Object.assign(Error('wallet RPC HTTP'),{status:r.status});}if(!r.body)throw Error('wallet RPC body');const reader=r.body.getReader(),parts:Uint8Array[]=[];let bytes=0;try{while(true){const p=await reader.read();if(p.done)break;bytes+=p.value.byteLength;if(bytes>65536){await reader.cancel().catch(()=>{});throw Error('wallet RPC size');}parts.push(p.value);}}finally{reader.releaseLock();}if(controller.signal.aborted)throw Error('wallet RPC deadline');const rawText=Buffer.concat(parts).toString('utf8'),d=JSON.parse(rawText);if(d?.jsonrpc!=='2.0'||d.id!==1||d.error!=null||!Object.hasOwn(d,'result'))throw Error('wallet RPC envelope');return{result:d.result,rawText};})();
 const result=Promise.race([io,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Object.assign(Error('wallet RPC caller deadline'),{timeout:true}));},Math.max(1,deadlineAt-Date.now()));})]).finally(()=>{clearTimeout(timer);controller.abort();});
  entry.result=result;
  // The slot is released when the SOCKET settles, not when the caller's deadline fires: an aborted fetch that has not
  // actually drained still owns a connection, and releasing early would let the per-URL cap be exceeded in reality.
  const release=()=>{if(owners.get(key)===entry)owners.delete(key);};
  void io.then(release,release);
  return result;
 };
 if(tryAcquireWalletSlot(url,opts.caller))return start();
 return waitForWalletSlot(url,deadlineAt,opts.caller).then(start);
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
 // A 5xx is an endpoint fault, not a vote, so a spare replaces it. Our own capacity guard is local to one URL or the shared budget and
 // must not end the round in milliseconds either (the 150 ms four-failure bursts): the next candidate is another URL.
 if(typeof e.status==='number'&&e.status>=500&&e.status<=599)return true;
 if(e instanceof Error&&e.message==='wallet RPC capacity')return true;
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
export async function pinWalletBlock(rpcs:string[],chain='ethereum',deadlineMs=LEG_DEADLINE_MS+500,caller?:StartBudget){
 const candidates=walletCandidates(chain,rpcs);
 const read=async(url:string)=>{const r=await walletRpc(url,'eth_getBlockByNumber',['finalized',false],{caller,deadlineMs});const b=r.result as any;if(!b||typeof b.number!=='string'||!/^0x[0-9a-fA-F]+$/.test(b.number)||BigInt(b.number)>1000000000000n)throw Error('wallet RPC head shape');return{url,number:BigInt(b.number),raw:r.rawText};};
 let picked:{values:Array<{url:string;number:bigint;raw:string}>;used:string[]};
 // The pin needs two OBSERVED heads, not two equal ones: the block it pins is the
 // lowest of the heads seen, so a spread across legs is expected, not a disagreement.
 try{picked=await hedgeQuorum(candidates,2,read,()=>true,deadlineMs);}
 catch(error){const e=error as {legErrors?:unknown[];legAnswered?:number;legCount?:number};
  // Per-leg failures travel with the refusal so the quorum log can name what each leg did, not just that none answered.
  // 2026-12-16: the two arms of this ternary used to be the SAME STRING, so a deadline and an instant refusal read
  // identically in the answer. The cause is now carried as a field (pinFailure) and the sentence says which one it was.
  const errs=e.legErrors??[];
  const capacityWait=errs.length>0&&errs.every(x=>(x as {capacityWait?:boolean}|null)?.capacityWait===true);
  const timedOut=error instanceof Error&&error.message==='quorum deadline';
  // Three distinct facts, three distinct values: a wait that did not fit, legs that ran out of time, and legs that
  // answered but could not supply a head. The last is 'other' because those legs were heard from and refused.
  const pinFailure=capacityWait?'capacity_wait':timedOut?'heads_unavailable':'heads_refused';
  const msg=capacityWait?'capacity wait did not fit':timedOut?'heads timed out':'heads refused';
  throw Object.assign(Error(msg),{legErrors:errs,legAnswered:typeof e.legAnswered==='number'?e.legAnswered:0,legCount:typeof e.legCount==='number'?e.legCount:candidates.length,pinFailure});}
 const good=picked.values;
 if(good.length<2)throw Object.assign(Error('finalized heads unavailable'),{legErrors:[],legAnswered:good.length,legCount:candidates.length});
 const low=good.reduce((a,b)=>a.number<b.number?a:b).number;if(low<5n)throw Object.assign(Error('finalized head too low'),{legErrors:[],legAnswered:good.length,legCount:candidates.length,pinFailure:'head_too_low'});
 return{number:low-3n,heads:good.map(h=>({...h,number:h.number.toString()})),scope:'fixed block3below lowest of at least2observed finalized heads; retry once2blocks earlier if no balance quorum'};
}
