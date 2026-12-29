import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/email-alias-');process.env.SQLITE_PATH=join(dir,'receipts.sqlite');
import {handleEmailSecurity,resolveEmailDnsQuery} from '../src/handlers/emailSecurity';
import {buildServer} from '../src/server';import {getReceiptEvidence} from '../src/core/storage';import {sha256Hex} from '../src/core/receipt';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
function body(label:string,provider:string){return readFileSync(join(__dirname,'fixtures/email-alias',`${label.toLowerCase()}-${provider}.json`),'utf8');}
function stub(label:string){vi.stubGlobal('fetch',vi.fn(async(u:unknown)=>new Response(body(label,String(u).includes('dns.google')?'google':'cloudflare'))));}
describe('email DNS mechanism aliases backed by actual resolver bodies',()=>{
 it.each(['SPF','DMARC','DKIM','MTA-STS','TLS-RPT','MX'])('%s derives a bound query and discloses mapping',async(label)=>{
  stub(label);const r=await handleEmailSecurity({domain:'google.com',record_type:label.toLowerCase()});expect(r.lookup_ok).toBe(true);
  const query=resolveEmailDnsQuery('google.com',label);expect(String(r.answer)).toContain(query.mapping);
  for(const call of (fetch as any).mock.calls){const u=new URL(String(call[0]));expect(u.searchParams.get('name')).toBe(query.name);expect(u.searchParams.get('type')).toBe(label==='MX'?'15':'16');}
  const receipt=r.receipt as any;const ev=(await getReceiptEvidence(receipt.receipt_id)).evidence!;expect(sha256Hex(ev)).toBe(receipt.raw_response_sha256);
  const j=JSON.parse(ev.toString());expect(j.queried_name).toBe(query.name);expect(j.observations[0].raw_body).toBe(body(label,'google'));
  if(label==='DKIM')expect(String(r.answer)).toContain('no selector supplied or guessed');
 });
 it('BIMI NXDOMAIN means false, not missing transport evidence',async()=>{stub('BIMI');const r=await handleEmailSecurity({domain:'verireceipt-probe.invalid',record_type:'bImI'});expect(r.lookup_ok).toBe(false);expect(String(r.answer)).toContain('default._bimi.verireceipt-probe.invalid');});
 it.each(['16','junk label','BOGUS_TYPE'])('%s resolves at bare domain with actual TXT fixture',async(label)=>{stub('SPF');const r=await handleEmailSecurity({domain:'google.com',record_type:label});expect(r.lookup_ok).toBe(true);if(label!=='16')expect(String(r.answer)).toContain('defaulted to TXT');});
 it('answers a resolver body that does not answer the derived question, instead of a 502',async()=>{stub('SPF');const out:any=await handleEmailSecurity({domain:'google.com',record_type:'DMARC'});expect(out).toMatchObject({reason_code:'EMAIL_DNS_SOURCES_DOWN',lookup_ok:null,measured:false,verdict:'unverified',confidence:0,receipt_stored:false});expect(String(out.answer)).toContain('lookup_ok is null (not false)');expect(out.receipt.audit_url).toBeUndefined();});
 it('a URL domain is read for its host, and an unused parameter is disclosed by the handler',async()=>{
  stub('DMARC');
  const r=await handleEmailSecurity({domain:'https://google.com/path',record_type:'DMARC'});
  expect(r.domain).toBe('google.com');expect(String(r.answer)).toContain('read from the URL');
  // The HTTP route no longer refuses an undeclared key: it serves the answer and names
  // the key it did not read, so an extra key can never cost the answer.
  const app=buildServer();try{const res=await app.inject({method:'GET',url:'/v1/email-security?domain=google.com&record_type=DMARC&extra=1'});expect(res.statusCode).toBe(200);expect(res.json().ignored_parameters).toEqual(['extra']);expect(String(res.json().answer)).toContain(' Parameter not used by this intent: extra.');}finally{await app.close();}
 });
 it('logs the requested value bounded and JSON escaped',async()=>{stub('SPF');const spy=vi.spyOn(console,'info').mockImplementation(()=>{});const value='junk\n'+ 'x'.repeat(200);await handleEmailSecurity({domain:'google.com',record_type:value});const entry=JSON.parse(String(spy.mock.calls.find(c=>String(c[0]).includes('email_record_type'))![0]));expect(entry.value).toBe(value.slice(0,80));expect(entry.truncated).toBe(true);expect(String(spy.mock.calls[0][0]).split('\n')).toHaveLength(1);});
});

// THE BRANCH KEYS ON DNS STATUS 3, AND ONLY CLAIMS THE DOMAIN WHEN THE NAME IS THE DOMAIN (2026-12-29, reviewer
// question). Two ways this could have been wrong and is not: NODATA - a name that exists and publishes no record - is
// status 0 with an empty answer, so it keeps the ordinary sentence; and a status 3 for a PREFIXED name
// (_dmarc.<domain>) says that name does not exist, not that the domain does.
it('a prefixed name that does not exist does not claim the domain does not exist',async()=>{
  stub('BIMI');
  const r:any=await handleEmailSecurity({domain:'verireceipt-probe.invalid',record_type:'BIMI'});
  const a=String(r.answer);
  expect(r.lookup_ok).toBe(false);
  expect(a).toContain('default._bimi.verireceipt-probe.invalid does not exist');
  expect(a).not.toContain('The domain verireceipt-probe.invalid does not exist');
  expect(a).not.toContain('cannot receive mail');
});
