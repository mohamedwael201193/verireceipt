import {it,expect,vi,afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',async(importOriginal)=>({...await importOriginal<typeof import('../src/core/storage')>(),saveReceipt:vi.fn(async()=>{})}));
vi.mock('../src/handlers/sanctionsScreening',()=>({handleSanctionsScreen:vi.fn(async()=>({matched:false,matches:[],lists:['OFAC SDN','UN Consolidated'],match_score:0,receipt:{receipt_id:'fixture-subreceipt'}}))}));
import {handleVendorVerify} from '../src/handlers/vendorVerify';
import {resetGleifForTests} from '../src/handlers/gleifRegistry';
import {saveReceipt} from '../src/core/storage';
const raw=readFileSync('tests/fixtures/vendor-name/apple.json','utf8');
afterEach(()=>{resetGleifForTests();vi.unstubAllGlobals();vi.clearAllMocks();});
const stub=(body:string)=>vi.stubGlobal('fetch',vi.fn(async()=>new Response(body)));

it('a unique GLEIF exact legal-name match fills registered_name and registered_address',async()=>{
 stub(raw);
 const out:any=await handleVendorVerify({vendor:'Apple Inc.'});
 expect(out.registered_name).toBe('Apple Inc.');
 expect(String(out.registered_address)).toContain('330 N. Brand Blvd');
 expect(String(out.registered_address)).toContain('Glendale');
 // Identity data from the registry is not a VAT verdict.
 expect(out.vat_number).toBeNull();
 expect(out.valid).toBeNull();
 expect(String(out.answer)).toContain('GLEIF exact legal-name match');
 expect(String(out.answer)).toContain('VAT validity was not established because no VAT number was supplied');
 expect(out.verdict).toBe('identity_verified');
 expect(out.vat_status).toBe('not_established');
 const evidence=JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1] as string);
 expect(evidence.registered_name).toBe('Apple Inc.');
 expect(evidence.registered_address).toContain('Glendale');
});

it('two distinct exact legal names assert no registered name or address',async()=>{
 const d=JSON.parse(raw);
 const twin=JSON.parse(JSON.stringify(d.data[0]));
 twin.attributes.lei='HWUPKR0MPOU8FGXBT395';
 twin.attributes.entity.jurisdiction='US-DE';
 d.data.push(twin);
 d.meta.pagination.total=d.data.length;d.meta.pagination.to=d.data.length;
 stub(JSON.stringify(d));
 const out:any=await handleVendorVerify({vendor:'Apple Inc.'});
 expect(out.registered_name).toBeNull();
 expect(out.registered_address).toBeNull();
 expect(String(out.answer)).toContain('distinct exact legal-name matches');
 expect(out.valid).toBeNull();
 expect(out.verdict).toBe('no_data');
 expect(out.vat_status).toBeUndefined();
});

it('a name with no exact registry match asserts neither field',async()=>{
 stub(raw);
 const out:any=await handleVendorVerify({vendor:'Apple'});
 expect(out.registered_name).toBeNull();
 expect(out.registered_address).toBeNull();
 expect(String(out.answer)).not.toContain('GLEIF exact legal-name match');
});
