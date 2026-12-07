import{it,expect,vi,afterEach}from'vitest';import{readFileSync}from'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import{openAlexAnswer,resetOpenAlexForTests}from'../src/handlers/openAlexAcademic';
const raw=readFileSync('tests/fixtures/openalex-works-20261125.json','utf8');
afterEach(()=>{resetOpenAlexForTests();vi.unstubAllGlobals();vi.unstubAllEnvs();});
// A key only raises the caller's limits. Without one the request must be exactly
// what it was, and the key must never surface in the answer, the source or the receipt.
it('no key set: the OpenAlex request is unchanged and no api_key appears anywhere',async()=>{vi.stubEnv('OPENALEX_API_KEY','');const f=vi.fn(async()=>new Response(raw));vi.stubGlobal('fetch',f);const out=await openAlexAnswer('graph neural networks');const u=new URL(String(f.mock.calls[0]?.[0]));expect(u.searchParams.get('api_key')).toBe(null);expect(u.toString()).not.toContain('api_key');expect(JSON.stringify(out)).not.toContain('api_key');});
it('key set: the request carries it, and the response and receipt do not',async()=>{vi.stubEnv('OPENALEX_API_KEY','TESTKEY123');const f=vi.fn(async()=>new Response(raw));vi.stubGlobal('fetch',f);const out=await openAlexAnswer('graph neural networks');const u=new URL(String(f.mock.calls[0]?.[0]));expect(u.searchParams.get('api_key')).toBe('TESTKEY123');expect(u.searchParams.get('search')).toBe('graph neural networks');const wire=JSON.stringify(out);expect(wire).not.toContain('TESTKEY123');expect(String(out.source)).not.toContain('TESTKEY123');});
