import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {randomBytes} from 'node:crypto';
import {recordRequestCompletion} from '../src/core/requestMetrics';
import {indicatorOtherClass,indicatorType} from '../src/core/refusalClass';
import {targetOtherClass,targetShapeOf} from '../src/handlers/packageSecurity';
let lines:string[];
beforeEach(()=>{lines=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{lines.push(String(m));});});
afterEach(()=>vi.restoreAllMocks());
const events=()=>lines.map(l=>JSON.parse(l));
const sha512=randomBytes(64).toString('hex');
const allValues=(o:unknown):unknown[]=>o!==null&&typeof o==='object'?Object.values(o).flatMap(allValues):[o];
const noLeak=(label:object,input:string)=>{
 if(input==='')return;
 for(const v of allValues(label)){
  if(typeof v!=='string')continue;
  expect(v).not.toBe(input);
  expect(v.includes(input)).toBe(false);
 }
 expect(JSON.stringify(label)).not.toContain(input);
};
const ind=(len_bucket:string,charset:string,prefix_class:string,extra:Partial<{has_trailing_dot:boolean;has_upper:boolean;defanged:boolean}>={})=>({len_bucket,charset,prefix_class,has_trailing_dot:false,has_upper:false,defanged:false,...extra});

it.each([
 ['sha512 128 hex',sha512,ind('128','hex','none')],
 ['0x + 64 hex','0x'+'ab'.repeat(32),ind('65-127','hex_with_prefix','0x')],
 ['defanged url','hxxp://example[.]com',ind('16-31','has_scheme','other',{defanged:true})],
 ['cve id','CVE-2024-12345',ind('1-15','base64url','cve',{has_upper:true})],
 ['300 chars','z'.repeat(300),ind('>256','alnum','none')],
 ['empty','',ind('0','mixed','none')],
 ['trailing dot domain-like','Example.com.',ind('1-15','has_dot','none',{has_trailing_dot:true,has_upper:true})],
 ['sha word','sha256:'+'a'.repeat(64),ind('65-127','has_colon','sha_word')],
 ['with space','a b',ind('1-15','has_space','none')],
])('indicatorOtherClass %s',(_n,input,expected)=>{
 expect(indicatorType(input)).toBe('other');
 const got=indicatorOtherClass(input);
 expect(got).toEqual(expected);
 noLeak(got,input);
});
it('indicator length buckets',()=>{
 for(const [n,b] of [[1,'1-15'],[15,'1-15'],[16,'16-31'],[31,'16-31'],[32,'32'],[33,'33-39'],[39,'33-39'],[40,'40'],[41,'41-63'],[63,'41-63'],[64,'64'],[65,'65-127'],[127,'65-127'],[128,'128'],[129,'129-256'],[256,'129-256'],[257,'>256']] as [number,string][])
  expect(indicatorOtherClass('z'.repeat(n)).len_bucket).toBe(b);
});
it('indicator refusal line carries the sub-class only for "other"',()=>{
 for(const route of ['/v1/threat-indicator','/v1/malware-hash']){
  lines=[];
  recordRequestCompletion(route,400,5,{query:{indicator:sha512},errorCode:'UNSUPPORTED_INDICATOR_TYPE'});
  const r=events().find(e=>e.event==='refusal_param_class');
  expect(r.indicator_type).toBe('other');
  expect(r.indicator_other_class).toEqual(ind('128','hex','none'));
  expect(lines.join('\n')).not.toContain(sha512);
  lines=[];
  recordRequestCompletion(route,400,5,{query:{indicator:'a'.repeat(64)},errorCode:'UNSUPPORTED_INDICATOR_TYPE'});
  expect(events().find(e=>e.event==='refusal_param_class')).toMatchObject({indicator_type:'sha256'});
  expect(events().find(e=>e.event==='refusal_param_class')).not.toHaveProperty('indicator_other_class');
 }
});

const tgt=(len_bucket:string,o:Partial<Record<string,unknown>>={})=>({len_bucket,has_at:false,at_count:'0',has_colon:false,prefix_class:'other',version_shape:'none',has_slash:false,has_whitespace:false,...o});
it.each([
 ['pkg@1.2','pkg@1.2',tgt('1-15',{has_at:true,at_count:'1',version_shape:'x.y'})],
 ['CVE-2024-12345x','CVE-2024-12345x',tgt('1-15',{prefix_class:'cve'})],
 ['range','left-pad@^1.3.0',tgt('1-15',{has_at:true,at_count:'1',version_shape:'range_char'})],
 ['tag','left-pad@latest',tgt('1-15',{has_at:true,at_count:'1',version_shape:'tag_word'})],
 ['two ats + slash','@scope/pkg@1',tgt('1-15',{has_at:true,at_count:'2+',version_shape:'x',has_slash:true})],
 ['url','https://example.com/a b',tgt('16-31',{prefix_class:'scheme',has_colon:true,has_slash:true,has_whitespace:true})],
 ['pip bad','pip:foo',tgt('1-15',{prefix_class:'pip',has_colon:true})],
 ['empty','',tgt('0')],
 ['300 chars','z'.repeat(300),tgt('>256')],
])('targetOtherClass %s',(_n,input,expected)=>{
 expect(targetOtherClass(input)).toEqual(expected);
 noLeak(targetOtherClass(input),input);
});
it('security-review INVALID_TARGET line carries labels only for shape other',()=>{
 recordRequestCompletion('/v1/security-review',400,5,{query:{target:'pkg@1.2'},errorCode:'INVALID_TARGET'});
 const c=events().find(e=>e.event==='request_complete');
 expect(c.target_shape).toBe('other');
 expect(c.target_other_class).toEqual(tgt('1-15',{has_at:true,at_count:'1',version_shape:'x.y'}));
 expect(lines.join('\n')).not.toContain('pkg@1.2');
 // valid and not refused: no labels in a normal answer path
 lines=[];
 expect(targetShapeOf('npm:left-pad@1.3.0')).toBe('npm');
 recordRequestCompletion('/v1/security-review',200,5,{query:{target:'npm:left-pad@1.3.0'}});
 expect(events().find(e=>e.event==='request_complete')).not.toHaveProperty('target_other_class');
 // 200 with a shape-"other" valid package: still no labels
 lines=[];
 recordRequestCompletion('/v1/security-review',200,5,{query:{target:'left-pad@1.3.0'}});
 expect(events().find(e=>e.event==='request_complete')).not.toHaveProperty('target_other_class');
 // other refusal codes: none
 lines=[];
 recordRequestCompletion('/v1/security-review',422,5,{query:{target:'left-pad@1.3.0'},errorCode:'NO_ADVISORY_COVERAGE'});
 expect(events().find(e=>e.event==='request_complete')).not.toHaveProperty('target_other_class');
 // CVE refusal (shape cve): none
 lines=[];
 recordRequestCompletion('/v1/security-review',422,5,{query:{target:'CVE-2024-12345'},errorCode:'NO_ADVISORY_COVERAGE'});
 expect(events().find(e=>e.event==='request_complete')).not.toHaveProperty('target_other_class');
});
it('lines for unaffected routes keep their shape (the error_code label of a now-listed code changes, and every completion line now carries the paid flag)',()=>{
 recordRequestCompletion('/v1/gas-price',422,5,{query:{chain:'Gnosis'},errorCode:'CHAIN_NOT_SERVED'});
 recordRequestCompletion('/v1/macro',422,5,{query:{indicator:'Real GDP of Atlantis',country:'FR',year:'2020'},errorCode:'UNSUPPORTED_INDICATOR'});
 recordRequestCompletion('/v1/academic-search',400,5,{query:{query:'deep learning 2020'},errorCode:'NO_RESULTS'});
 const normalized=lines.map(l=>l.replace(/"latency_ms":[\d.]+/,'"latency_ms":0'));
 expect(normalized).toEqual([
  '{"event":"refusal_param_class","intent":"GAS_PRICE_GENERAL","error_code":"CHAIN_NOT_SERVED","status":"422","chain_class":"gnosis","len_bucket":"4-8","has_space":false,"has_hyphen":false,"ascii":true,"first_token_known":"gnosis","has_network_word":false,"case_variant":"mixed"}',
  '{"event":"request_complete","intent":"GAS_PRICE_GENERAL","path":"/v1/gas-price","param_keys":["chain"],"request_shape":{"param_count":1,"keys_in_closed_list":["chain"],"unknown_key_count":0},"paid":false,"error_code":"CHAIN_NOT_SERVED","status":"422","latency_ms":0}',
  '{"event":"refusal_param_class","intent":"MACRO_ECONOMIC_INDICATOR_GENERAL","error_code":"UNSUPPORTED_INDICATOR","status":"422","indicator_tokens":["real","gdp"],"token_count":4,"country_class":"iso2","year_class":"yyyy"}',
  '{"event":"request_complete","intent":"MACRO_ECONOMIC_INDICATOR_GENERAL","path":"/v1/macro","param_keys":["country","indicator","year"],"request_shape":{"param_count":"3+","keys_in_closed_list":["country","indicator","year"],"unknown_key_count":0},"paid":false,"error_code":"UNSUPPORTED_INDICATOR","status":"422","latency_ms":0}',
  '{"event":"refusal_param_class","intent":"ACADEMIC_SEARCH_GENERAL","error_code":"NO_RESULTS","status":"400","query_len_bucket":"17-64","query_word_bucket":"2-3","has_non_ascii":false,"has_year_param":false,"year_in_text":true,"has_recent_word":false}',
  '{"event":"request_complete","intent":"ACADEMIC_SEARCH_GENERAL","path":"/v1/academic-search","param_keys":["query"],"request_shape":{"param_count":1,"keys_in_closed_list":["query"],"unknown_key_count":0},"paid":false,"error_code":"OTHER_ERROR","status":"400","latency_ms":0}',
 ]);
});
