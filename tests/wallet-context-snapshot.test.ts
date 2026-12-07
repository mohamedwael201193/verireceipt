import{it,expect,vi,afterEach}from'vitest';import{readFileSync}from'node:fs';import{join}from'node:path';import{walletContext}from'../src/handlers/walletContext';
const captures=['blast','drpc'].map(n=>JSON.parse(readFileSync(join(__dirname,`fixtures/wallet-context/${n}.json`),'utf8')));const rpcs=captures.map(r=>r[0].url);const address='0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
afterEach(()=>vi.unstubAllGlobals());
it('the served context evidence cannot change after the answer is returned',async()=>{
 vi.stubGlobal('fetch',async(u:unknown,i:any)=>{const req=JSON.parse(i.body);const idx=rpcs.indexOf(String(u));if(idx===1)await new Promise(r=>setTimeout(r,150));const row=captures[idx].find((r:any)=>r.method===req.method);return new Response(row.raw)});
 const r=await walletContext(rpcs,address,undefined,20);
 const atReturn=r.context_evidence.length;
 expect(r.transaction_count).toBeNull();
 await new Promise(res=>setTimeout(res,300));
 expect(r.context_evidence.length).toBe(atReturn);
});
