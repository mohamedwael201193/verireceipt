// openalex_failure log line: closed class only. OpenAlex failure responses are SYNTHETIC stubs (status codes and
// bodies are made up for the mapping); the Crossref fallback body is the repo's real captured fixture.
import {it,expect,vi,beforeEach,afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {handleAcademicSearch} from '../src/handlers/academicSearch';
import {resetOpenAlexForTests} from '../src/handlers/openAlexAcademic';
const cross=readFileSync('tests/fixtures/academic/crossref-verifiable-compute-receipts.json','utf8');
const good=readFileSync('tests/fixtures/openalex-works-20261125.json','utf8');
let logs:string[]=[];
beforeEach(()=>{logs=[];for(const m of ['info','log','warn','error'] as const)vi.spyOn(console,m).mockImplementation((...a:unknown[])=>{logs.push(a.map(String).join(' '));});});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks();resetOpenAlexForTests();});
const failures=()=>logs.filter(l=>l.includes('openalex_failure')).map(l=>JSON.parse(l));
let n=0;
async function run(open:(u:any)=>Promise<Response>|Response){
  const q=`zq canary topic ${++n} secretword${n}`;
  vi.stubGlobal('fetch',async(u:any)=>String(u).includes('openalex')?open(u):new Response(cross));
  const out=await handleAcademicSearch({query:q});
  expect(String(out.source)).toContain('crossref');
  return q;
}
const cases:[string,number,string][]=[['429',429,'http_429'],['402',402,'http_402'],['403',403,'http_403'],['500',500,'http_5xx'],['503',503,'http_5xx'],['404',404,'http_other'],['302',302,'http_other']];
for(const [name,status,cls] of cases)it(`HTTP ${name} maps to ${cls}`,async()=>{
  const q=await run(()=>new Response('SYNTHETIC body secretbody',{status}));
  expect(failures()).toEqual([{event:'openalex_failure',class:cls,fell_back_to:'crossref'}]);
  const all=logs.join('\n');expect(all).not.toContain(q);expect(all).not.toContain('secretword');expect(all).not.toContain('secretbody');expect(all).not.toContain('api.openalex.org');
});
it('transport failure maps to transport and the thrown message never reaches the log',async()=>{
  await run(()=>{throw Error('connect ECONNRESET api.openalex.org secretword');});
  expect(failures()).toEqual([{event:'openalex_failure',class:'transport',fell_back_to:'crossref'}]);
  expect(logs.join('\n')).not.toContain('ECONNRESET');
});
it('oversized body maps to body_limit',async()=>{
  await run(()=>new Response('x'.repeat(2000001)));
  expect(failures()[0]?.class).toBe('body_limit');
});
it('malformed body maps to parse',async()=>{
  await run(()=>new Response('{}'));
  expect(failures()[0]?.class).toBe('parse');
  logs=[];await run(()=>new Response('not json secretword'));
  expect(failures()).toEqual([{event:'openalex_failure',class:'parse',fell_back_to:'crossref'}]);
});
it('hung primary maps to timeout',async()=>{
  vi.useFakeTimers();
  vi.stubGlobal('fetch',(u:any,init?:any)=>String(u).includes('openalex')?new Promise((_,rej)=>init?.signal?.addEventListener('abort',()=>rej(new Error('aborted')))):Promise.resolve(new Response(cross)));
  const p=handleAcademicSearch({query:`zq hung topic ${++n}`});
  await vi.advanceTimersByTimeAsync(2600);
  await p;
  expect(failures()).toEqual([{event:'openalex_failure',class:'timeout',fell_back_to:'crossref'}]);
});
it('healthy primary logs nothing',async()=>{
  vi.stubGlobal('fetch',async()=>new Response(good));
  await handleAcademicSearch({query:`zq healthy ${++n}`});
  expect(failures()).toEqual([]);
});
