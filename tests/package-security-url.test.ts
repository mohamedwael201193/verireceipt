import {afterEach,expect,it,vi} from 'vitest';
vi.mock('../src/core/storage',async(importOriginal)=>({...await importOriginal<typeof import('../src/core/storage')>(),saveReceipt:vi.fn(async()=>{})}));
import {handlePackageSecurity,parseSecurityTarget,parseSecurityUrl,resetPackageSecurityForTests} from '../src/handlers/packageSecurity';
afterEach(()=>{resetPackageSecurityForTests();vi.unstubAllGlobals();});

it('a registry URL that names a package and a version resolves to that exact package',()=>{
 for(const [url,name,version] of [
  ['https://www.npmjs.com/package/left-pad/v/1.3.0','left-pad','1.3.0'],
  ['https://registry.npmjs.org/left-pad/1.3.0','left-pad','1.3.0'],
  ['https://www.npmjs.com/package/@scope/pkg/v/2.0.0','@scope/pkg','2.0.0'],
  ['https://pypi.org/project/requests/2.31.0/','requests','2.31.0'],
 ] as const){
  const t:any=parseSecurityTarget(url);
  expect(t.kind).toBe('package');
  expect(t.name).toBe(name);
  expect(t.version).toBe(version);
 }
});

it('a URL that does not unambiguously name a published package keeps the refusal',()=>{
 for(const url of ['https://github.com/expressjs/express','https://example.com/article','https://www.npmjs.com/package/','https://pypi.org/'])expect(parseSecurityUrl(url)).toBeNull();
 for(const url of ['https://github.com/expressjs/express','https://example.com/article']){
  const t:any=parseSecurityTarget(url);
  expect(t.kind).toBe('unsupported');
  expect(t.shape).toBe('url');
 }
});

it('a version-less registry URL resolves the registry current version and queries OSV for it',async()=>{
 const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(u:any,o:any)=>{calls.push({u:String(u),body:o?.body});
  if(String(u).includes('registry.npmjs.org'))return new Response(JSON.stringify({version:'1.3.0'}));
  if(String(u).includes('api.osv.dev'))return new Response(JSON.stringify({vulns:[]}));
  throw new Error('unexpected upstream');}));
 // POLICY CHANGE, 2026-12-07, owner decision: this used to pin a NO_ADVISORY_COVERAGE refusal. A version-less registry
 // URL now RESOLVES, because the intent's own parameter is "Code, package, contract or site to review" - a URL-shaped
 // target is expected - and the version is read out of the registry body rather than assumed, so the answer is a
 // measurement of the version the registry named. The pin was changed deliberately, not broken: the answer names the
 // resolved version and the moment it was resolved, which is what makes a moving target legible.
 const out:any=await handlePackageSecurity({target:'https://www.npmjs.com/package/left-pad'});
 expect(out.verdict).toBe('Secure');
 expect(out.vulnerability_count).toBe(0);
 expect(String(out.answer)).toContain("resolved the registry's current version 1.3.0 at");
 expect(calls[0].u).toBe('https://registry.npmjs.org/left-pad/latest');
 const osv=calls.find(c=>c.u.includes('api.osv.dev'));
 expect(JSON.parse(osv.body)).toMatchObject({package:{name:'left-pad',ecosystem:'npm'},version:'1.3.0'});
});

it('a URL naming a package the registry does not publish still refuses with no OSV lookup',async()=>{
 const calls:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(u:any)=>{calls.push(String(u));return new Response('{}',{status:404});}));
 const out:any=await handlePackageSecurity({target:'https://www.npmjs.com/package/this-name-is-not-published-xyz'});
 expect(out.verdict).toBe('unverified');
 expect(JSON.stringify(out)).toContain('not published');
 expect(calls.some(u=>u.includes('api.osv.dev'))).toBe(false);
});

