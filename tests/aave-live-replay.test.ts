import {afterEach,it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {AAVE_V3_RESERVES,AAVE_V3_APPROVAL,ethereumPinnedLegs} from '../src/handlers/financeWired';
import {aaveYieldSource} from '../src/handlers/aaveYieldSource';
import {createFinanceObservationHandlers} from '../src/handlers/financeObservations';
const capture=JSON.parse(readFileSync(join(__dirname,'fixtures/aave-yield/usdc-finalized-20261231.json'),'utf8'));
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.clearAllMocks();});
it('real two-leg capture replays through the handler with quorum bytes and pinned-block observation time',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date(capture.replay_clock_at_finalized));
 const f=vi.fn(async(url:unknown,init:RequestInit)=>{
  const request=JSON.parse(String(init.body));const row=capture.rows.find((r:any)=>r.endpoint===url&&r.method===request.method&&JSON.stringify(r.params)===JSON.stringify(request.params));if(!row)throw Error('uncaptured request');
  return new Response(row.body,{status:row.http_status});
 });vi.stubGlobal('fetch',f);
 const out=await createFinanceObservationHandlers({price:[],liquidity:[],yield:[aaveYieldSource(AAVE_V3_RESERVES,ethereumPinnedLegs(),AAVE_V3_APPROVAL)]}).yield({project:'aave-v3',symbol:'USDC',chain:'ethereum'});
 expect(out.supply_apy).toBe(284);const e=JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1]);const raw=JSON.parse(e.raw_body);
 expect(e.observed_at).toBe(raw.block_timestamp);expect(raw.block_tag).toBe('finalized');expect(raw.raw_rpc_evidence).toHaveLength(2);expect(raw.last_update_timestamp).toBe(1798702559);
 for(const kept of raw.raw_rpc_evidence){const callRow=capture.rows.find((r:any)=>r.endpoint===kept.source_url&&r.method==='eth_call'&&String(r.params[1])===String(capture.pins.finalized));expect(callRow).toBeTruthy();expect(JSON.parse(kept.raw_body).find((r:any)=>r.method==='eth_call').rawText).toBe(callRow.body);}
});
