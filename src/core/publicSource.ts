import { upstreamUnavailable } from './errors';

// Private diagnostic labels, set only where the reader observes the failure.
const publicFailures=new WeakMap<object,string>();
export function publicSourceFailure(error:unknown):string {try{return error!==null&&typeof error==='object'?publicFailures.get(error)??'unknown':'unknown';}catch{return 'unknown';}}
// Retry-After on a 429, reduced to a fixed bucket. The header value itself is never stored or logged.
// Exact HTTP status of a failed read, kept privately for callers that must tell 401 from 404. Never logged.
const publicStatuses=new WeakMap<object,number>();
// A redirect this reader refused to follow, kept privately so a caller can decide whether the hop is allowed.
// The location is never logged or stored in evidence by this module; only a caller that validates it may use it.
const redirectTargets=new WeakMap<object,string>();
export function redirectTargetOf(error:unknown):string|undefined {try{return error!==null&&typeof error==='object'?redirectTargets.get(error):undefined;}catch{return undefined;}}
export function publicSourceStatus(error:unknown):number|undefined {try{return error!==null&&typeof error==='object'?publicStatuses.get(error):undefined;}catch{return undefined;}}
export type RetryAfterBucket='absent'|'le_60s'|'le_900s'|'gt_900s'|'unparseable';
const retryAfterBuckets=new WeakMap<object,RetryAfterBucket>();
export function retryAfterBucketOf(header:string|null):RetryAfterBucket{
  if(header===null)return 'absent';
  const v=header.trim();
  if(!/^\d{1,9}$/.test(v))return 'unparseable';
  const n=Number(v);
  return n<=60?'le_60s':n<=900?'le_900s':'gt_900s';
}
// Retry-After in milliseconds when the header is whole seconds (never the header text). Read only by the bounded Gecko retry.
const retryAfterMsByError=new WeakMap<object,number>();
export function retryAfterMsOf(error:unknown):number|undefined {try{return error!==null&&typeof error==='object'?retryAfterMsByError.get(error):undefined;}catch{return undefined;}}
export function retryAfterBucket(error:unknown):RetryAfterBucket|undefined {try{return error!==null&&typeof error==='object'?retryAfterBuckets.get(error):undefined;}catch{return undefined;}}
// Which Open-Meteo limit a 429 body names, reduced to a fixed label from at most the first 512 bytes. Body text is never stored or logged.
export type LimitScope='minutely'|'hourly'|'daily'|'other';
const limitScopes=new WeakMap<object,LimitScope>();
export function limitScopeOf(prefix:string):LimitScope{
  if(/minutely/i.test(prefix))return 'minutely';
  if(/hourly/i.test(prefix))return 'hourly';
  if(/daily/i.test(prefix))return 'daily';
  return 'other';
}
export function limitScope(error:unknown):LimitScope|undefined {try{return error!==null&&typeof error==='object'?limitScopes.get(error):undefined;}catch{return undefined;}}
async function readLimitScope(response:Response):Promise<LimitScope>{
  try{
    const reader=response.body?.getReader();if(!reader)return 'other';
    const chunks:Uint8Array[]=[];let n=0;
    try{while(n<512){const part=await reader.read();if(part.done)break;const take=part.value.subarray(0,512-n);chunks.push(take);n+=take.byteLength;}}
    finally{try{await reader.cancel();}catch{}}
    return limitScopeOf(new TextDecoder().decode(Buffer.concat(chunks)));
  }catch{return 'other';}
}
/** Small bounded public-source reader. URLs are constructed by adapters, never user URLs. */
export interface PublicBody { url: string; raw: string; fetchedAt: string }
export async function readPublicBody(url: string, maxBytes = 1_000_000, timeoutMs = 4000, userAgent = 'VeriReceipt/2.0 public-source observer', accept = 'application/json', redirect: 'error'|'manual' = 'error'): Promise<PublicBody> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let failure="transport";
  let retryBucket:RetryAfterBucket|undefined,scope:LimitScope|undefined,retryMs:number|undefined;
  try {
    const response = await fetch(url, { signal: controller.signal, redirect, headers: { accept, 'user-agent': userAgent } });
    // Manual mode: ANY 3xx is handed to the caller as a typed refusal carrying its location and its exact status,
    // never followed here. Which statuses a caller may follow is the caller's decision, not this reader's: a 302,
    // 303 or 307 is a real answer from the site and must never be reported as a page we read and found empty.
    if (redirect === 'manual' && response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location') ?? '';
      try { await response.body?.cancel(); } catch {}
      const hop = upstreamUnavailable('PUBLIC_SOURCE_REDIRECT', `public source redirected with HTTP ${response.status}`);
      try { publicStatuses.set(hop, response.status); redirectTargets.set(hop, location); } catch {}
      throw hop;
    }
    if (!response.ok) { if(response.status===429||response.status===503){const ra=response.headers.get('retry-after');if(ra!==null&&/^\d{1,6}$/.test(ra.trim()))retryMs=Number(ra.trim())*1000;}if(response.status===429){retryBucket=retryAfterBucketOf(response.headers.get('retry-after'));scope=await readLimitScope(response);} failure=response.status===403?'http_403':response.status===429?'http_429':response.status>=400&&response.status<500?'http_4xx':response.status>=500?'http_5xx':'http_other'; const failed=upstreamUnavailable('PUBLIC_SOURCE_HTTP', `public source returned HTTP ${response.status}`); try{publicStatuses.set(failed,response.status);}catch{} throw failed; }
    failure="body_read";
    const size = response.headers.get('content-length');
    if (size && Number(size) > maxBytes) { await response.body?.cancel(); throw new Error('source body exceeds limit'); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('source body missing');
    const parts: Uint8Array[] = []; let bytes = 0;
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maxBytes) { await reader.cancel(); throw new Error('source body exceeds limit'); }
        parts.push(part.value);
      }
    } finally { reader.releaseLock(); }
    return { url, raw: Buffer.concat(parts).toString('utf8'), fetchedAt: new Date().toISOString() };
  } catch(error) {try{if(error!==null&&typeof error==='object'){publicFailures.set(error,controller.signal.aborted?'timeout':failure);if(retryBucket!==undefined)retryAfterBuckets.set(error,retryBucket);if(scope!==undefined)limitScopes.set(error,scope);if(retryMs!==undefined)retryAfterMsByError.set(error,retryMs);}}catch{}throw error;} finally { clearTimeout(timer); }
}

/** Single-process start budget; never queues callers past their response budget. */
export class StartBudget {
  private starts: number[] = [];
  constructor(readonly limit: number, readonly windowMs: number, private now: () => number = Date.now) {}
  /** Non-consuming check, so a caller can test two budgets before spending either one. */
  available(): boolean {
    const now = this.now();
    return this.starts.filter(t => t > now - this.windowMs).length < this.limit;
  }
  take(): boolean {
    const now = this.now(); this.starts = this.starts.filter(t => t > now - this.windowMs);
    if (this.starts.length >= this.limit) return false;
    this.starts.push(now); return true;
  }
}

/** Bounded TTL/LRU source-body cache and same-key in-flight coalescing. Rejections are not cached. */
export class PublicBodyCache {
  private entries = new Map<string, { body: PublicBody; expires: number }>();
  private pending = new Map<string, Promise<PublicBody>>();
  constructor(readonly capacity: number, readonly ttlMs: number, private now: () => number = Date.now) {}
  get(key: string, load: () => Promise<PublicBody>): Promise<PublicBody> {
    const hit = this.entries.get(key);
    if (hit && hit.expires > this.now()) { this.entries.delete(key); this.entries.set(key, hit); return Promise.resolve({ ...hit.body }); }
    if (hit) this.entries.delete(key);
    const existing = this.pending.get(key); if (existing) return existing.then(body => ({ ...body }));
    if (this.pending.size >= this.capacity) return Promise.reject(new Error('source concurrency capacity reached'));
    const request = Promise.resolve().then(load).then(body => {
      this.entries.set(key, { body: { ...body }, expires: this.now() + this.ttlMs });
      while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
      return body;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, request); return request.then(body => ({ ...body }));
  }

  /** What the cache holds, for the health snapshot. Age is measured from when the body was stored (its expiry minus
   * the TTL), so it is the real age rather than a zero: a cache that always reports age zero cannot tell a warm server
   * from one that just re-read everything. */
  stats(now: number = this.now()): { entries: number; oldest_age_ms: number | null; newest_age_ms: number | null } {
    if (this.entries.size === 0) return { entries: 0, oldest_age_ms: null, newest_age_ms: null };
    const ages = [...this.entries.values()].map((e) => Math.max(0, now - (e.expires - this.ttlMs)));
    return { entries: this.entries.size, oldest_age_ms: Math.max(...ages), newest_age_ms: Math.min(...ages) };
  }
}
