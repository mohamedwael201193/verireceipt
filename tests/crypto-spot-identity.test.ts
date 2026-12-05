import {afterAll,afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/spot-identity-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {handleCryptoPrice,parseCryptoSpot} from '../src/handlers/cryptoPrice';
import {getReceiptEvidence} from '../src/core/storage';
import {sha256Hex} from '../src/core/receipt';
const raw=readFileSync(join(__dirname,'fixtures/crypto-price/coinbase-eth-identity-live.json'),'utf8');
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
it('real Coinbase capture binds base/currency and preserves exact evidence',async()=>{
 const f=vi.fn(async()=>new Response(raw));vi.stubGlobal('fetch',f);const out=await handleCryptoPrice({symbol:'ETH'});expect(out.price_usd).toBe(Number(JSON.parse(raw).data.amount));
 const rec=out.receipt as any,evidence=String((await getReceiptEvidence(rec.receipt_id)).evidence);expect(sha256Hex(evidence)).toBe(rec.raw_response_sha256);expect(JSON.parse(evidence).raw_bodies.spot).toBe(raw);expect(f.mock.calls[0][1].redirect).toBe('error');
});
it.each([{base:'BTC',currency:'USD'},{base:'ETH',currency:'EUR'},{base:'ETH'}, {currency:'USD'},null])('mismatched or missing identity %j refuses',data=>{
 expect(()=>parseCryptoSpot(JSON.stringify({data:data&&{...data,amount:'1714.565'}}),'ETH')).toThrowError(expect.objectContaining({code:'COINBASE_IDENTITY_MISMATCH'}));
});
it.each([true,null,'',[],{},'1e3','Infinity','0x100','-1',' 1714 ','10000001'])('noncanonical or out-of-range amount %j refuses',amount=>{
 expect(()=>parseCryptoSpot(JSON.stringify({data:{base:'ETH',currency:'USD',amount}}),'ETH')).toThrow();
});
it('header-only response with hung body is bounded by same 6s deadline and answers nothing measured',async()=>{
 vi.useFakeTimers();let signal:AbortSignal|undefined;
 vi.stubGlobal('fetch',async(_url:unknown,options:RequestInit)=>{signal=options.signal!;return new Response(new ReadableStream({start(){}}));});
 let settled=false;const pending=handleCryptoPrice({symbol:'ETH'}).then(v=>{settled=true;return v;});
 await vi.advanceTimersByTimeAsync(5999);expect(settled).toBe(false);await vi.advanceTimersByTimeAsync(1);
 const out=await pending;
 expect(out).toMatchObject({measured:false,reason_code:'PRICE_SOURCES_UNAVAILABLE',price_usd:null,receipt_stored:false});
 expect(signal!.aborted).toBe(true);
});
it('fetch that ignores abort still cannot keep handler pending, and answers nothing measured',async()=>{
 vi.useFakeTimers();vi.stubGlobal('fetch',()=>new Promise(()=>{}));const pending=handleCryptoPrice({symbol:'ETH'});
 await vi.advanceTimersByTimeAsync(6000);
 expect(await pending).toMatchObject({measured:false,reason_code:'PRICE_SOURCES_UNAVAILABLE',price_usd:null,receipt_stored:false});
});
it('oversized source body answers nothing measured, never a number',async()=>{
 vi.stubGlobal('fetch',async()=>new Response('x'.repeat(65537)));
 const out=await handleCryptoPrice({symbol:'ETH'});
 expect(out).toMatchObject({measured:false,reason_code:'PRICE_SOURCES_UNAVAILABLE',price_usd:null,receipt_stored:false});
});
