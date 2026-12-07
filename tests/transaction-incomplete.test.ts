import {it,expect,vi,afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleTransactionRisk,extractSdnEntries} from '../src/handlers/transactionRisk';
import {sha256Hex} from '../src/core/receipt';
const raw=readFileSync('tests/fixtures/fraud/sdn.csv','utf8');
// Family-aware, not extraction-order-aware: the corpus now carries several address families, so the EVM subject is
// selected by the family the file states for it rather than by being the first row.
const listed=extractSdnEntries(raw).filter(e=>e.family==='evm').map(e=>e.address)[0];
const actualTx=JSON.parse(readFileSync('tests/fixtures/crypto-transfer/eth-usdc-transfer-tx.json','utf8'));
const unlisted=String(actualTx.from).toLowerCase();
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();});
it.each([true,false])('address-shaped input exact SDN match=%s without RPC or invented transaction grade',async match=>{
 expect(listed).toMatch(/^0x[a-f0-9]{40}$/);expect(extractSdnEntries(raw).map(e=>e.address)).not.toContain(unlisted);
 const f=vi.fn(async()=>new Response(raw));vi.stubGlobal('fetch',f);
 const out=await handleTransactionRisk({transaction:match?listed.toUpperCase():unlisted.slice(2)});
 expect(f).toHaveBeenCalledOnce();expect(String(f.mock.calls[0][0])).toContain('ofac.treas.gov');
 expect(out.risk_level).toBeNull();expect(out.risk_score).toBeNull();expect(out.sanctions_screened).toBe(true);expect(out.sanctions_match).toBe(match);expect(out.assessment_mode).toBe('address_screening');expect(out.verdict).toBe('unverified');expect(out.confidence).toBe(0);
 expect(out.answer).toContain(match?'exact match found':'no exact match found');expect(out.answer).toContain('not a transaction assessment');expect(out.answer).toContain('not a full 64-hex');
 const [receipt,evidence]=vi.mocked(saveReceipt).mock.calls[0];const ev=JSON.parse(evidence);expect(ev.raw_bodies.sdn).toBe(raw);expect(ev.sanctions_match).toBe(match);expect(receipt.raw_response_sha256).toBe(sha256Hex(evidence));
});
it.each(['0x1','0x','abcd','a'.repeat(63),'0xnothex'])('incomplete %s does not run chain/sanctions or fabricate a level',async transaction=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);const out=await handleTransactionRisk({transaction});expect(f).not.toHaveBeenCalled();expect(out.risk_level).toBeNull();expect(out.risk_score).toBeNull();expect(out.sanctions_match).toBeNull();expect(out.sanctions_screened).toBe(false);expect(out.verdict).toBe('unverified');expect(out.confidence).toBe(0);expect(out.answer).toContain('No transaction lookup');
});
it.each(['\n0x1234','0x1234\t','  swap 1 ETH\n'])('edge whitespace is trimmed away and the text is assessed, not refused',async transaction=>{
 vi.stubGlobal('fetch',vi.fn());const out:any=await handleTransactionRisk({transaction});expect(out.reason_code).not.toBe('INVALID_TRANSACTION');
});
it.each(['a\u007f','a\u0000b'])('a control character inside the text is answered with the limitation, not a refusal',async transaction=>{
 vi.stubGlobal('fetch',vi.fn());const out:any=await handleTransactionRisk({transaction});expect(out.reason_code).toBe('INVALID_TRANSACTION');expect(String(out.answer)).toContain('control characters');expect(saveReceipt).not.toHaveBeenCalled();
});
it('an oversized description is answered with the limit disclosed, and the near side is assessed',async()=>{
 vi.stubGlobal('fetch',vi.fn());const over:any=await handleTransactionRisk({transaction:'a'.repeat(2001)});expect(over.reason_code).toBe('INVALID_TRANSACTION');expect(over.transaction_length).toBe(2001);expect(over.receipt_stored).toBe(false);
 const at:any=await handleTransactionRisk({transaction:'a'.repeat(2000)});expect(at.reason_code).not.toBe('INVALID_TRANSACTION');
});
it.each(['outage','empty','malformed'])('address screening fails closed on SDN %s',async mode=>{
 vi.stubGlobal('fetch',async()=>{if(mode==='outage')throw Error('outage');return new Response(mode==='empty'?'':'<html>unavailable</html>');});expect(await handleTransactionRisk({transaction:listed})).toMatchObject({measured:false,reason_code:'SANCTIONS_UNAVAILABLE'});expect(saveReceipt).toHaveBeenCalled();
});
it('incomplete result fails closed when receipt persistence fails',async()=>{
 vi.mocked(saveReceipt).mockRejectedValueOnce(Error('storage'));await expect(handleTransactionRisk({transaction:'0x1234'})).rejects.toMatchObject({code:'RECEIPT_PERSIST_FAILED'});
});
