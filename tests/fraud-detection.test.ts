import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleFraudDetection} from '../src/handlers/fraudDetection';
import {resetThreatIntelCacheForTests} from '../src/handlers/threatIntel';
import {extractSdnCryptoAddresses} from '../src/handlers/transactionRisk';
import {sha256Hex} from '../src/core/receipt';
const sdn=readFileSync(join(__dirname,'fixtures/fraud/sdn.csv'),'utf8');
// Family-aware, not order-dependent: the extractor's first row is whatever family the file lists first, and this file
// uppercases the subject, so an address must be picked by its family rather than by position.
const listed=extractSdnCryptoAddresses(sdn).find((a)=>/^0x/i.test(a))??extractSdnCryptoAddresses(sdn)[0];
const listedTron=extractSdnCryptoAddresses(sdn).find((a)=>/^T[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(a));
const fixtures:Record<string,string>={'spamhaus.org':'spamhaus-drop','emergingthreats.net':'et-compromised','blocklist.de':'blocklistde','stamparm':'ipsum','Phishing.Database':'phishing-db','hagezi':'hagezi-tif','openphish':'openphish'};
beforeEach(()=>resetThreatIntelCacheForTests({}));
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();resetThreatIntelCacheForTests();});
it('actual captured OFAC address is suspicious exposure, not proven fraud; exact body/digest retained',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(sdn));const out=await handleFraudDetection({subject:listed.toUpperCase()});
 expect(out.verdict).toBe('SUSPICIOUS');expect(out.risk_score).toBe(1);expect(out.assessment_status).toBe('unverified');
 expect(String(out.answer)).toContain('not a probability of fraud');
 const[r,e]=vi.mocked(saveReceipt).mock.calls[0];expect(r.raw_response_sha256).toBe(sha256Hex(e));expect(JSON.parse(e).raw_body).toBe(sdn);
});
it('a listed Tron address is screened through the same corpus gate, not called inconclusive',async()=>{
 expect(listedTron).toBeDefined();
 vi.stubGlobal('fetch',async()=>new Response(sdn));const out=await handleFraudDetection({subject:String(listedTron)});
 expect(out.verdict).toBe('SUSPICIOUS');expect(out.risk_score).toBe(1);
 expect(String(out.answer)).toContain('not a probability of fraud');
});
it('a corpus that cannot hold the subject family fails closed by name instead of reporting no match',async()=>{
 // A synthetic all-EVM corpus of 60 rows: well formed, past the handler's 50-address floor, and structurally unable to
 // hold a Tron address. The gate must refuse by name rather than serve a clean negative.
 const ethOnly=Array.from({length:60},(_,i)=>`"${90000+i}","Test Entity ${i}","Entity","-0- ","Digital Currency Address - ETH 0x${String(i).padStart(40,'a')}"`).join('\n');
 vi.stubGlobal('fetch',async()=>new Response(ethOnly));
 await expect(handleFraudDetection({subject:String(listedTron)})).rejects.toMatchObject({code:'SANCTIONS_UNAVAILABLE'});
});
it('absence does not become legitimate or measured zero risk',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(sdn));const out=await handleFraudDetection({subject:'0x'+'0'.repeat(40)});
 expect(out.verdict).toBe('INCONCLUSIVE');expect(out.risk_score).toBeNull();expect(String(out.answer)).toContain('not checked');
});
it.each(['A person claims this address is sanctioned','Transaction reverted','some unfamiliar business'])('free text stays inconclusive with no invented score or source: %s',async(subject)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);const out=await handleFraudDetection({subject});expect(out.verdict).toBe('INCONCLUSIVE');expect(out.risk_score).toBeNull();expect(f).not.toHaveBeenCalled();
});
function feeds(down=false){vi.stubGlobal('fetch',async(url:unknown)=>{for(const[k,v]of Object.entries(fixtures))if(String(url).includes(k)){if(down&&k==='openphish')throw new Error('outage');return new Response(readFileSync(join(__dirname,'fixtures/threat-indicator',v+'.txt'),'utf8'));}throw new Error('unexpected');});}
it('real excerpt blocklist match is suspicious, without fabricated fraud probability',async()=>{
 feeds();const out=await handleFraudDetection({subject:'185.220.101.4'});expect(out.verdict).toBe('SUSPICIOUS');expect(out.risk_score).toBeNull();expect(String(out.answer)).toContain('stamparm ipsum');
});
it('negative IP is inconclusive, never legitimate',async()=>{
 feeds();const out=await handleFraudDetection({subject:'8.8.8.8'});expect(out.verdict).toBe('INCONCLUSIVE');expect(out.risk_score).toBeNull();
});
// DEGRADE WITH DISCLOSURE (22 Dec, parent ruling): a dead feed no longer turns FRAUD_DETECTION into a total outage.
// Its verdict word is INCONCLUSIVE or SUSPICIOUS and is never clean, so it carries the clause rather than a null.
it('a degraded feed set is disclosed in the sentence, not refused',async()=>{
 feeds(true);const out=await handleFraudDetection({subject:'8.8.8.8'});
 expect(out.verdict).toBe('INCONCLUSIVE');expect(out.risk_score).toBeNull();expect(out.screening_complete).toBe(false);
 expect(String(out.answer)).toContain('OpenPhish community feed');expect(String(out.answer)).toContain('not a clean result');
 expect(String(out.answer)).not.toContain('Safe');
});
it('zero applicable feeds is the one refusal left, and incomplete OFAC still fails closed',async()=>{
 // Every domain/wildcard/url feed down, then a domain subject: nothing applicable was read, so there is no screening.
 vi.stubGlobal('fetch',async(url:unknown)=>{const u=String(url);if(/openphish|hagezi|Phishing\.Database/.test(u))throw new Error('outage');for(const[k,v]of Object.entries(fixtures))if(u.includes(k))return new Response(readFileSync(join(__dirname,'fixtures/threat-indicator',v+'.txt'),'utf8'));throw new Error('unexpected');});
 await expect(handleFraudDetection({subject:'example.com'})).rejects.toMatchObject({code:'THREAT_FEED_DEGRADED'});
 vi.stubGlobal('fetch',async()=>new Response('truncated'));await expect(handleFraudDetection({subject:listed})).rejects.toMatchObject({code:'SANCTIONS_UNAVAILABLE'});expect(saveReceipt).not.toHaveBeenCalled();
});
it('storage failure cannot return screening answer',async()=>{
 vi.mocked(saveReceipt).mockRejectedValueOnce(new Error('storage'));await expect(handleFraudDetection({subject:'Unknown subject'})).rejects.toMatchObject({code:'RECEIPT_PERSIST_FAILED'});
});
it('URL IPv4 host retains the captured IP-feed hit',async()=>{
 feeds();const out=await handleFraudDetection({subject:'http://185.220.101.4/path'});
 expect(out.verdict).toBe('SUSPICIOUS');expect(String(out.answer)).toContain('stamparm ipsum');
});
it.each(['http://0xb9dc6504/','http://[::ffff:185.220.101.4]/'])('ambiguous or mapped URL never becomes inconclusive clearance: %s',async subject=>{
 feeds();await expect(handleFraudDetection({subject})).rejects.toMatchObject({status:400});
});
