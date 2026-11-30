import {expect,it} from 'vitest';
import {gleifJurisdiction} from '../src/handlers/gleifRegistry';

// Brief Y: fixed English-name aliases to ISO 3166-1 alpha-2 codes.
const TABLE:[string,string][]=[
 ['czech republic','CZ'],['turkey','TR'],['hong kong','HK'],['ivory coast','CI'],['macau','MO'],['myanmar','MM'],['burma','MM'],
 ['macedonia','MK'],['east timor','TL'],['uae','AE'],['u.a.e.','AE'],['the netherlands','NL'],['holland','NL'],['korea','KR'],
 ['republic of korea','KR'],['russian federation','RU'],['viet nam','VN'],['palestine','PS'],['swaziland','SZ'],['u.s.','US'],
 ['u.s.a.','US'],['u.k.','GB'],['democratic republic of the congo','CD'],['republic of the congo','CG'],
];
const region=new Intl.DisplayNames(['en'],{type:'region'});

it.each(TABLE)('%s maps to %s',(name,code)=>{
 expect(gleifJurisdiction(name)).toBe(code);
});
it.each(TABLE)('%s is matched case-insensitively and trimmed',(name,code)=>{
 expect(gleifJurisdiction('  '+name.toUpperCase()+' ')).toBe(code);
});
it('every mapped code is a real ISO region code',()=>{
 for(const [,code] of TABLE){expect(code).toMatch(/^[A-Z]{2}$/);expect(region.of(code)).not.toBe(code);}
});
it('bare congo stays refused, and unknown strings are still INVALID_JURISDICTION',()=>{
 for(const v of ['congo','Congo','Atlantis','the congo','republic of','czech','hong','korea north south','constructor','__proto__','toString','hasOwnProperty','u.s.s.r.','u s','']){
  let err:any;try{gleifJurisdiction(v);}catch(e){err=e;}
  expect(err?.code,v).toBe('INVALID_JURISDICTION');
 }
});
it('existing behavior is unchanged',()=>{
 for(const [v,c] of [['uk','GB'],['UK','GB'],['United Kingdom','GB'],['Great Britain','GB'],['england','GB'],['usa','US'],['United States of America','US'],['FR','FR'],['fr','FR'],['Germany','DE'],['United States','US'],['US-CA','US-CA']])
  expect(gleifJurisdiction(v)).toBe(c);
});
