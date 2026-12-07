import{it,expect,vi,afterEach}from'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import{handleAcademicSearch}from'../src/handlers/academicSearch';import{resetOpenAlexForTests}from'../src/handlers/openAlexAcademic';import{resetAcademicCacheForTests}from'../src/handlers/academicSourceCache';
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();resetOpenAlexForTests();resetAcademicCacheForTests();});
// A Crossref record with no year and no named author is a bare database entry, not
// a paper: it is counted as skipped and never presented as a top match.
const body=JSON.stringify({message:{'total-results':4,items:[
 {title:['Unidentifiable dataset'],DOI:'10.test/anon',type:'dataset','container-title':['AccessScience']},
 {title:['Authored repository record'],DOI:'10.test/authored',type:'posted-content',author:[{given:'Ada',family:'Example'}],'container-title':['A Repository']},
 {title:['Venue-only database entry'],DOI:'10.test/venueonly',type:'database','container-title':['AccessScience']},
 {title:['Yeared journal article'],DOI:'10.test/yeared',type:'journal-article',published:{'date-parts':[[2024]]},'is-referenced-by-count':2},
]}});
it('drops records with no publication year and no named author, keeps year-only and author-only records',async()=>{vi.stubGlobal('fetch',vi.fn(async(u:any)=>String(u).includes('openalex')?new Response('{}'):new Response(body)));const out=await handleAcademicSearch({query:'CRISPR gene editing'});const answer=String(out.answer);
 expect((out.papers as any[]).map(p=>p.doi)).toEqual(['10.test/authored','10.test/yeared']);
 expect(answer).not.toContain('Unidentifiable dataset');
 expect(answer).not.toContain('Venue-only database entry');
 expect(answer).toContain('Authored repository record');
 expect(answer).toContain('2 returned item(s) lacked title/DOI, had no publication year and no named author');});
it('the omitted-records rule is stated in the answer when nothing is eligible',async()=>{vi.stubGlobal('fetch',vi.fn(async(u:any)=>String(u).includes('openalex')?new Response('{}'):new Response(JSON.stringify({message:{'total-results':1,items:[{title:['Unidentifiable dataset'],DOI:'10.test/anon',type:'dataset','container-title':['AccessScience']}]}}))));const out=await handleAcademicSearch({query:'CRISPR gene editing'});const answer=String(out.answer);
 expect(out.papers).toEqual([]);
 expect(answer).toContain('Records with no publication year and no named author are omitted.');});
