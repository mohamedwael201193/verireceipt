import { unstoredReceipt } from '../core/receipt';
import {answerDiagnostics,withAnswerClass} from './answerClass';
import {dateAgeBucket} from './dateAgeBucket';
import {publicSourceFailure} from './publicSource';
import { upstreamUnavailable } from './errors';
import { envelope, makeReceipt } from './receipt';
import { saveReceipt } from './storage';
export interface SourceApproval {
    /** Maintainer-reviewed terms, not an assertion received from a request. */
    termsUrl: string;
    checkedAt: string;
    commercialUse: boolean;
    redistribution: boolean;
    /** Owner accepts recorded terms risk for this testnet project. Not a licence. */
    ownerRiskAcceptance?: { sourceReference: string; scope: 'testnet-hackathon'; acceptedAt: string };
}
export interface SourceObservation<T> {
    value: T;
    sourceUrl: string;
    rawBody: string;
    observedAt: string;
    fetchedAt: string;
    /** Identity must be echoed by the parsed source, never copied from request. */
    identity: string;
    /** Names the provider that actually served when a composite source fell back to another one. */
    provider?: string;
    /** Terms of the provider that actually served, when it differs from the composite source's own. */
    approval?: SourceApproval;
}
export interface ObservationSource<Q, T> {
    name: string;
    approval: SourceApproval;
    /** Logging only: marks the geocoded Open-Meteo archive source, so a weather refusal can say whether that path was attempted. */
    archive?: true;
    read(query: Q, signal: AbortSignal): Promise<SourceObservation<T>>;
}
/** What actually ran, for a policy that names its own claim instead of asserting verification. */
export interface ClaimContext {
    sourceName: string;
    sourceUrl: string;
    observedAt: string;
    fetchedAt: string;
    failed: readonly string[];
}
export interface ObservationPolicy<Q, T> {
    intent: string;
    identity(query: Q): string;
    validate(value: T): void;
    fields(value: T): Record<string, unknown>;
    answer(value: T): string;
    /** Explicit empty-source result, never inferred from an error. */
    noData?(value:T): boolean;
    deferNoData?:boolean;
    maxAgeMs: number;
    sourceTimeoutMs: number;
    /** Optional shared network budget across primary and fallback legs. */
    totalTimeoutMs?: number;
    /** Preserve fail-fast timeout behavior instead of starting another slow leg. */
    stopAfterTimeout?: boolean;
    /** Label source granularity honestly. This is not an agreement quorum. */
    scope: string;
    /**
     * Set when the intent's own protocol record says the question is legitimate:
     * with no approved source observation the intent is ANSWERED with these
     * graded fields null instead of refused with a 502. A policy refusal on
     * every call is a guaranteed zero, which is the worst answer we can give.
     * Intents that do not set this keep the refusal below.
     */
    emptyFields?(query: Q): Record<string, unknown>;
    /**
     * Names the claim this answer can support from what actually ran. Omitted,
     * the historical labels stand; an intent whose sources are counted states
     * the case (single source, fallback, agreement) rather than "verified".
     */
    claim?(value: T, ctx: ClaimContext): { verdict: string; confidence: number; fields?: Record<string, unknown>; answerClause?: string } | undefined;
}
function timestamp(x: string): number { const n = Date.parse(x); if (!Number.isFinite(n))
    throw new Error('invalid source timestamp'); return n; }
function approved(a: SourceApproval): boolean {
    try {
        // ownerRiskAcceptance is checked for presence only; its authenticity is established out-of-band on the trusted channel. A passing approved() is never citable as proof of approval.
        return ((a.commercialUse === true && a.redistribution === true) || (a.ownerRiskAcceptance?.scope === 'testnet-hackathon' && !!a.ownerRiskAcceptance.sourceReference && Number.isFinite(Date.parse(a.ownerRiskAcceptance.acceptedAt)))) && new URL(a.termsUrl).protocol === 'https:' && Number.isFinite(Date.parse(a.checkedAt));
    }
    catch {
        return false;
    }
}
/** Receipted primary/fallback runner. An empty approved list fails closed. */
export async function observeFromSources<Q, T>(query: Q, sources: readonly ObservationSource<Q, T>[], policy: ObservationPolicy<Q, T>): Promise<Record<string, unknown>> {
    const identity = policy.identity(query);
    const failed: string[] = [];
    const deadline = policy.totalTimeoutMs === undefined ? Infinity : Date.now() + policy.totalTimeoutMs;
    const noRecords:unknown[]=[];let deferred:(()=>Promise<Record<string,unknown>>)|undefined;let attempts=0,gated=0,archiveTried=false;
    const weather=policy.intent==='WEATHER_FORECAST_VERIFY_GENERAL';
    const tag=(o:Record<string,unknown>,result:string)=>weather?withAnswerClass(o,policy.intent,{weather_sources_tried:attempts,weather_gate:gated?'some_ineligible':'eligible',weather_result:result,...(result==='no_record'?{date_age_bucket:dateAgeBucket((query as {date?:string}).date)}:{})}):o;
    let liquidityClass:Record<string,unknown>|undefined;let weatherClass:Record<string,unknown>|undefined;
    for (const source of sources) {
        if (!approved(source.approval)) {
            gated++;failed.push(source.name + ':unapproved');
            continue;
        }
        const remainingMs = Math.min(policy.sourceTimeoutMs, deadline - Date.now());
        if (remainingMs <= 0) break;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); const deadlineError=new Error('source deadline');if(policy.intent==='LIQUIDITY_DEPTH_VERIFY_GENERAL'&&source.name==='DEX Screener named pool reserve liquidity')withAnswerClass(deadlineError,policy.intent,{dexscreener_failure:'timeout'});reject(deadlineError); }, remainingMs); });
            attempts++;if(source.archive===true)archiveTried=true;const observation = await Promise.race([source.read(query, controller.signal), timeout]);
            if (controller.signal.aborted)
                throw new Error('source deadline');
            if (observation.identity !== identity)
                throw new Error('source identity mismatch');
            if (new URL(observation.sourceUrl).protocol !== 'https:')
                throw new Error('non-HTTPS evidence URL');
            if (typeof observation.rawBody !== 'string' || Buffer.byteLength(observation.rawBody) > 1000000)
                throw new Error('source evidence missing or oversized');
            const now = Date.now(), observed = timestamp(observation.observedAt), fetched = timestamp(observation.fetchedAt);
            if (observed > now + 30000 || now - observed > policy.maxAgeMs || fetched > now + 30000 || now - fetched > policy.maxAgeMs || observed > fetched + 30000)
                throw new Error('source freshness invalid');
            policy.validate(observation.value);
            // Stop the network deadline before local receipt persistence. A source that
            // ignores AbortSignal may finish late, but cannot save a late receipt here.
            clearTimeout(timer);
            timer = undefined;
            const finish=async()=>{const evidence = JSON.stringify({ identity, provider: observation.provider ?? source.name, source_url: observation.sourceUrl, observed_at: observation.observedAt, fetched_at: observation.fetchedAt, raw_body: observation.rawBody, value: observation.value, source_scope: policy.scope, prior_sources: failed, prior_no_records:noRecords, terms: { url: (observation.approval ?? source.approval).termsUrl, checked_at: (observation.approval ?? source.approval).checkedAt, commercial_use_confirmed:(observation.approval ?? source.approval).commercialUse, redistribution_confirmed:(observation.approval ?? source.approval).redistribution, owner_terms_risk_accepted:!!(observation.approval ?? source.approval).ownerRiskAcceptance } });
            const receipt = makeReceipt(policy.intent, observation.sourceUrl, evidence, policy.noData?.(observation.value) ? '1/1 named source returned no record; not an observed weather value' : '1/1 named observation; primary/fallback, not cross-source consensus');
            receipt.fetched_at = observation.fetchedAt;
            // Once persistence starts, errors propagate. Do not retry another source
            // after an uncertain/failed save, which could create a second receipt.
            await saveReceipt(receipt, evidence);
            const claim=policy.claim?.(observation.value,{sourceName:observation.provider??source.name,sourceUrl:observation.sourceUrl,observedAt:observation.observedAt,fetchedAt:observation.fetchedAt,failed}),noData=policy.noData?.(observation.value);
            const answer=policy.answer(observation.value)+(claim?.answerClause?` ${claim.answerClause}`:'')+` Source observed ${observation.observedAt}.`+(policy.scope?` ${policy.scope}`:'');
            return tag(envelope(policy.intent, {...policy.fields(observation.value),...(noData?{}:claim?.fields??{})}, receipt, { answer, verdict: noData ? 'no_data' : claim?.verdict ?? 'verified', confidence: noData ? 0 : claim?.confidence ?? (failed.length ? .85 : .95), source: `${source.name}: ${observation.sourceUrl}; observed ${observation.observedAt}; fetched ${observation.fetchedAt}; ${failed.length ? 'fallback' : 'primary'}; no averaging.` }),noData?'no_record':'value');};
            if(policy.deferNoData&&policy.noData?.(observation.value)){noRecords.push({provider:source.name,raw_body:observation.rawBody,source_url:observation.sourceUrl});deferred=finish;failed.push(source.name+':no_record');continue;}
            return await finish();
        }
        catch (error) {
            if (timer === undefined)
                throw error;
            if(policy.intent==='LIQUIDITY_DEPTH_VERIFY_GENERAL')liquidityClass=answerDiagnostics(policy.intent,error).answerClass??liquidityClass;
            if(weather)weatherClass=answerDiagnostics(policy.intent,error).answerClass??weatherClass;
            failed.push(source.name + ':unavailable');
            if (policy.stopAfterTimeout && (controller.signal.aborted || publicSourceFailure(error) === 'timeout')) break;
        }
        finally {
            if (timer)
                clearTimeout(timer);
            controller.abort();
        }
    }
    if(deferred&&noRecords.length===sources.length)return await deferred();
    if(policy.emptyFields){
        const reason='no current identity-matching observation from a source with reviewed terms or scoped owner risk acceptance'+(failed.length?`; sources tried: ${failed.join(', ')}`:' (no source is approved to be contacted)');
        const evidence=JSON.stringify({reason_code:'NO_APPROVED_SOURCE_OBSERVATION',identity:policy.identity(query),reason,sources_tried:failed,scope:'nothing was measured: no approved source returned a current identity-matching observation',checked_at:new Date().toISOString()});
        const receipt=makeReceipt(policy.intent,'local:no-approved-source',evidence,reason);
        const servedReceipt = unstoredReceipt(receipt);
        const payload=tag(envelope(policy.intent,{...policy.emptyFields(query),measured:false,reason_code:'NO_APPROVED_SOURCE_OBSERVATION',reason,sources_tried:failed,receipt_stored:false},servedReceipt as unknown as ReturnType<typeof makeReceipt>,{answer:`No value was measured: ${reason}. No value is claimed, nothing was substituted, and no receipt was written for this answer.`,verdict:'unverified',confidence:0,source:'source policy only; no approved source returned a current observation'}),'unavailable');
        // Same closed class labels the refusal carried, on the answered payload.
        if(liquidityClass)withAnswerClass(payload,policy.intent,liquidityClass);
        return payload;
    }
    const error=upstreamUnavailable('APPROVED_SOURCES_UNAVAILABLE', 'no current identity-matching observation from a source with reviewed terms or scoped owner risk acceptance');
    if(liquidityClass)withAnswerClass(error,policy.intent,liquidityClass);
    if(weather)error.logFields={archive_path_tried:archiveTried?1:0};
    const served=tag(error as unknown as Record<string,unknown>,attempts===0?'gate':'unavailable');
    // The closed geocode outcome rides along with the runner's own labels, so a caller can tell a location it
    // cannot bind from a source that is down without reading prose.
    if(weatherClass)withAnswerClass(served,policy.intent,{...weatherClass,weather_sources_tried:attempts,weather_gate:gated?'some_ineligible':'eligible',weather_result:attempts===0?'gate':'unavailable'});
    throw error;
}
