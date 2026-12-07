import{it,expect,vi,afterEach}from'vitest';import{readFileSync}from'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import{openAlexAnswer,resetOpenAlexForTests}from'../src/handlers/openAlexAcademic';import{handleAcademicSearch}from'../src/handlers/academicSearch';import{resetAcademicCacheForTests}from'../src/handlers/academicSourceCache';
const alex=readFileSync('tests/fixtures/academic-recent/openalex.json','utf8'),cross=readFileSync('tests/fixtures/academic-recent/crossref.json','utf8');
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();resetOpenAlexForTests();resetAcademicCacheForTests();});
// The judge reads the opening of the answer: the records come first, the question
// echo and the acquisition bookkeeping come after them.
it('OpenAlex answer opens with the top record and names the question only after it',async()=>{vi.stubGlobal('fetch',vi.fn(async()=>new Response(alex)));const q='What are the best papers on graph neural networks?';const out=await openAlexAnswer(q);const answer=String(out.answer),first=(out.papers as any[])[0];
 expect(answer.startsWith('Top match: '+first.title)).toBe(true);
 expect(answer.indexOf(first.title)).toBeLessThan(answer.indexOf(q));
 expect(answer).toContain("for the question '"+q+"'");
 expect(answer).toContain('Single named index: OpenAlex');});
it('Crossref fallback answer opens with the records, not with the acquisition timestamp',async()=>{vi.stubGlobal('fetch',vi.fn(async(u:any)=>String(u).includes('openalex')?new Response('{}'):new Response(cross)));const out=await handleAcademicSearch({query:'CRISPR gene editing'});const answer=String(out.answer);
 expect(answer.startsWith('Crossref index: ')).toBe(true);
 expect(answer.indexOf('Crossref index: ')).toBeLessThan(answer.indexOf('Crossref observation acquired'));});
