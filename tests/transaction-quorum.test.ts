import {afterEach,describe,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {transactionQuorum,canonicalTransactionValue,selectCompatibleTransactions} from '../src/core/transactionQuorum';
import {admitRetry,resetReceiptRetryForTests} from '../src/core/receiptQuorum';
const capture=JSON.parse(readFileSync('tests/fixtures/transaction-quorum/providers.json','utf8'));
const urls=capture.providers.map((p:any)=>p.url),tx=JSON.parse(capture.providers[0].body).result;
const wrap=(result:any)=>({result,body:JSON.stringify({jsonrpc:'2.0',id:1,result})});
afterEach(()=>{vi.useRealTimers();resetReceiptRetryForTests();});
describe('transaction canonical quorum and one split retry',()=>{
 it('replays exact public provider bodies independent of key order',async()=>{
  expect(new Set(capture.providers.map((p:any)=>JSON.stringify(JSON.parse(p.body).result))).size).toBe(2);
  const out=await transactionQuorum(urls,capture.tx,async u=>{const p=capture.providers.find((p:any)=>p.url===u);return {body:p.body,result:JSON.parse(p.body).result};});
  expect(out.result).toEqual(tx);expect(Object.values(out.bodies)).toEqual(capture.providers.map((p:any)=>p.body));
 });
 it('sorts recursively without changing array order or values',()=>{expect(canonicalTransactionValue({b:{z:1,a:2},a:[2,1]})).toBe('{"a":[2,1],"b":{"a":2,"z":1}}');});
 it('missing optional signatures do not split required agreement',async()=>{const lean={...tx};for(const k of ['r','s','v','type'])delete lean[k];expect((await transactionQuorum(urls,capture.tx,async u=>wrap(u===urls[2]?lean:tx))).result).toEqual(tx);});
 it('one different blockHash does not outvote agreeing pair',async()=>{expect((await transactionQuorum(urls,capture.tx,async u=>wrap({...tx,blockHash:u===urls[2]?'0x'+'a'.repeat(64):tx.blockHash}))).result).toEqual(tx);});
 it('all different blockHash values refuse',async()=>{await expect(transactionQuorum(urls,capture.tx,async u=>wrap({...tx,blockHash:'0x'+String(urls.indexOf(u)+1).repeat(64)}))).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});});
 it('optional-field differences cannot yield false unanimity',async()=>{const pair=[urls[0],urls[1]];await expect(transactionQuorum(pair,capture.tx,async u=>wrap({...tx,gas:u===urls[0]?'0x1':'0x2'}))).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});});
 // TWO PRESENT AND ONE NULL IS A GRADE, NOT A SPLIT (2026-12-23). The old shape slept 1,100 ms to re-read the null
 // leg and then refused if it was still null, which turned an answer that already had its two agreeing legs into no
 // answer at all. The shape below is the one that must hold: served in the first round, the null leg named on the
 // result, and no retry spent.
 it('two present and one null is served in the first round, with the null leg named and no retry',async()=>{
  vi.useFakeTimers();let n=0;const read=vi.fn(async u=>wrap(++n<=3&&u===urls[2]?null:tx));
  const out=await transactionQuorum(urls,capture.tx,read);
  expect(out.result).toEqual(tx);
  expect(out.nullLegs).toEqual([urls[2]]);
  expect(out.legs).toBe(3);
  expect(read).toHaveBeenCalledTimes(3);
  expect(Object.keys(out.bodies)).toHaveLength(3);
  // The sleep is what the old shape spent: advancing past it must add no call and no body.
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(Object.keys(out.bodies)).toHaveLength(3);
 });
 // A CONFLICT WITH A NULL LEG IS NOT THE SAME SHAPE AS A CONFLICT ALONE. At base this case was served: the retry ran,
 // the null leg came back agreeing with one side, and that broke the tie. Dropping the retry for every present pair
 // would have turned that grade into a refusal, so the conflict keeps the retry - the one difference the branch must
 // not lose while it stops retrying pairs that are already unanimous.
 it('a conflict resolved by the retry is served as the majority, with the outvoted leg named',async()=>{
  vi.useFakeTimers();let n=0;const other={...tx,blockHash:'0x'+'b'.repeat(64)};
  const read=vi.fn(async u=>{n++;if(u===urls[1])return wrap(other);if(u===urls[2])return wrap(n<=3?null:tx);return wrap(tx);});
  const p=transactionQuorum(urls,capture.tx,read);
  await vi.advanceTimersByTimeAsync(1100);
  const out=await p;
  expect(out.result).toEqual(tx);
  expect(out.dissentingLegs).toEqual([urls[1]]);
  expect(out.nullLegs).toEqual([]);
  expect(read).toHaveBeenCalledTimes(6);
  expect(Object.keys(out.bodies)).toHaveLength(6);
 });
 it('a conflict the retry does not resolve refuses rather than guess',async()=>{
  vi.useFakeTimers();const other={...tx,blockHash:'0x'+'b'.repeat(64)};
  const read=vi.fn(async u=>wrap(u===urls[0]?tx:u===urls[1]?other:null));
  const p=transactionQuorum(urls,capture.tx,read);
  const assertion=expect(p).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});
  await vi.advanceTimersByTimeAsync(1099);expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(6);
  await assertion;
 });
 // A TIE IS NOT A MAJORITY. Four legs splitting two and two, and five splitting two, two and one null, used to be
 // served because the serve condition asked only for the largest agreeing group. Both must fall through to the
 // retry-then-refuse, and this fails if the condition goes back to ">= 2".
 it('four legs splitting two and two are not served as a majority',async()=>{
  vi.useFakeTimers();
  const four=[...urls,'https://rpc.fourth.example'];
  const a={...tx,blockHash:'0x'+'c'.repeat(64)},b={...tx,blockHash:'0x'+'d'.repeat(64)};
  const read=vi.fn(async u=>wrap(u===urls[0]||u===urls[1]?tx:u===urls[2]?a:b));
  const p=transactionQuorum(four,capture.tx,read);
  const assertion=expect(p).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});
  await vi.advanceTimersByTimeAsync(1100);
  await assertion;
  // The retry is spent before refusing, because a tie is the split a second read can still break.
  expect(read).toHaveBeenCalledTimes(8);
 });
 it('five legs splitting two, two and one null are not served as a majority',async()=>{
  vi.useFakeTimers();
  const five=[...urls,'https://rpc.fourth.example','https://rpc.fifth.example'];
  const a={...tx,blockHash:'0x'+'c'.repeat(64)},b={...tx,blockHash:'0x'+'d'.repeat(64)};
  const read=vi.fn(async u=>wrap(u==='https://rpc.fifth.example'?null:u===urls[0]||u===urls[1]?tx:u===urls[2]?a:b));
  const p=transactionQuorum(five,capture.tx,read);
  const assertion=expect(p).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});
  await vi.advanceTimersByTimeAsync(1100);
  await assertion;
 });
 it('three legs splitting two and one ARE a majority, and are served',async()=>{
  const other={...tx,blockHash:'0x'+'b'.repeat(64)};
  const out=await transactionQuorum(urls,capture.tx,async u=>wrap(u===urls[1]?other:tx));
  expect(out.result).toEqual(tx);
  expect(out.dissentingLegs).toEqual([urls[1]]);
 });
 it('a conflict with no budget for the retry refuses without sleeping past the deadline',async()=>{
  vi.useFakeTimers();const other={...tx,blockHash:'0x'+'b'.repeat(64)};
  const read=vi.fn(async u=>wrap(u===urls[0]?tx:u===urls[1]?other:null));
  await expect(transactionQuorum(urls,capture.tx,read,Date.now()+300)).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});
  expect(read).toHaveBeenCalledTimes(3);
 });
 it('one present and one null still spends the single 1100ms retry, because there a second present leg would make the grade',async()=>{
  vi.useFakeTimers();const read=vi.fn(async u=>wrap(u===urls[0]?tx:null));
  const p=transactionQuorum(urls,capture.tx,read);
  const assertion=expect(p).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});
  await vi.advanceTimersByTimeAsync(1099);expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(6);
  await assertion;
 });
 it('single found cannot be outvoted by nulls or counted twice',async()=>{vi.useFakeTimers();const p=expect(transactionQuorum(urls,capture.tx,async u=>wrap(u===urls[0]?tx:null))).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});await vi.advanceTimersByTimeAsync(1100);await p;});
 it('uniform absence does not waste a retry',async()=>{const read=vi.fn(async()=>wrap(null));await expect(transactionQuorum(urls,capture.tx,read)).rejects.toMatchObject({code:'TX_NOT_FOUND'});expect(read).toHaveBeenCalledTimes(3);});
 it('failed providers are not retried',async()=>{vi.useFakeTimers();const read=vi.fn(async u=>{if(u===urls[2])throw new Error('429');return wrap(u===urls[0]?tx:null);});const p=expect(transactionQuorum(urls,capture.tx,read)).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});await vi.advanceTimersByTimeAsync(1100);await p;expect(read.mock.calls.filter(c=>c[0]===urls[2])).toHaveLength(1);});
 it('shares rate admission: one/1100ms and30/min',()=>{vi.useFakeTimers();for(let i=0;i<30;i++){expect(admitRetry(urls[0])).toBe(true);expect(admitRetry(urls[0])).toBe(false);vi.advanceTimersByTime(1100);}expect(admitRetry(urls[0])).toBe(false);});
});
it('two matching found providers survive a persistent null minority without waiting on it',async()=>{vi.useFakeTimers();const out=await transactionQuorum(urls,capture.tx,async u=>wrap(u===urls[2]?null:tx));expect(out.result).toEqual(tx);expect(out.nullLegs).toEqual([urls[2]]);});
it('fewer than two answering providers remains unreachable',async()=>{await expect(transactionQuorum(urls,capture.tx,async u=>{if(u!==urls[0])throw new Error('down');return wrap(tx);})).rejects.toMatchObject({code:'RPC_QUORUM_UNREACHABLE'});});
it.each(['hash','blockHash','blockNumber','from','to','value','nonce','input'])('missing required %s refuses',async field=>{const r={...tx};delete r[field];await expect(transactionQuorum(urls,capture.tx,async()=>wrap(r))).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});});
it('two distinct providers required, not duplicate URLs',async()=>{await expect(transactionQuorum([urls[0],urls[0]],capture.tx,async()=>wrap(tx))).rejects.toMatchObject({code:'RPC_QUORUM_UNREACHABLE'});});
it('bounded transaction leg cannot hold two matching results forever',async()=>{vi.useFakeTimers();const p=transactionQuorum(urls,capture.tx,async u=>u===urls[2]?new Promise(()=>{}):wrap(tx));await vi.advanceTimersByTimeAsync(4200);expect((await p).result).toEqual(tx);});
it('two-provider actual key-order disagreement alone still agrees',async()=>{expect((await transactionQuorum([urls[0],urls[2]],capture.tx,async u=>{const p=capture.providers.find((p:any)=>p.url===u);return {body:p.body,result:JSON.parse(p.body).result};})).result).toEqual(tx);});
it('two-provider optional absence still agrees',async()=>{const lean={...tx};for(const k of ['r','s','v','type'])delete lean[k];expect((await transactionQuorum(urls.slice(0,2),capture.tx,async u=>wrap(u===urls[0]?lean:tx))).result).toEqual(lean);});

it.each([
 ['hash','0x'+'a'.repeat(64)],['blockHash','0x'+'b'.repeat(64)],['blockNumber','0x1'],
 ['from','0x'+'a'.repeat(40)],['to','0x'+'b'.repeat(40)],['value','0x1'],['nonce','0x1'],['input','0xab'],
])('required %s differing values cannot agree',async(field,value)=>{
 const changed={...tx,[field]:value};
 await expect(transactionQuorum(urls.slice(0,2),capture.tx,async u=>wrap(u===urls[0]?tx:changed))).rejects.toMatchObject({code:'RPC_QUORUM_DISAGREEMENT'});
});
it('optional-absent anchor cannot bridge gas-A and gas-B into a three-leg group',()=>{
 const absent={...tx};delete absent.gas;
 const gasA={...tx,gas:'0x1'},gasB={...tx,gas:'0x2'};
 const group=selectCompatibleTransactions([absent,gasA,gasB]);
 expect(group).toHaveLength(2);expect(group).toEqual([absent,gasA]);
 expect(group).not.toContain(gasB);
});
