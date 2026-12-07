import{it,expect,vi,afterEach}from'vitest';import{handleBalance}from'../src/handlers/walletBalance';
const VITALIK='0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
afterEach(()=>vi.unstubAllGlobals());
it('a refusal on a defaulted chain says the chain was defaulted; an explicit chain refusal does not',async()=>{
 vi.stubGlobal('fetch',async()=>{throw new Error('outage')});
 const d:any=await handleBalance({address:VITALIK});
 const e:any=await handleBalance({address:VITALIK,chain:'ethereum'});
 expect(d.reason_code).toBe(e.reason_code);
 expect(d.chain_defaulted).toBe(true);
 expect(e.chain_defaulted).toBeUndefined();
 expect(d.answer.startsWith(e.answer)).toBe(true);
 const clause=String(d.answer).slice(String(e.answer).length);
 expect(clause.length).toBeGreaterThan(0);
 expect(clause.toLowerCase()).toContain('ethereum');
 expect(String(e.answer).toLowerCase()).not.toContain('default');
});
