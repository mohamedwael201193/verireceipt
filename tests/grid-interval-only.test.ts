import {afterAll,afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
const tmpDir=mkdtempSync(join(tmpdir(),'grid-interval-'));
process.env.SQLITE_PATH=join(tmpDir,'test.sqlite');
afterAll(()=>rmSync(tmpDir,{recursive:true,force:true}));
import {saveGridPrice} from '../src/core/db';
import {handleGridPrice} from '../src/handlers/gridPrice';
import {__setStorageBackendForTests} from '../src/core/storage';
__setStorageBackendForTests('sqlite');
afterEach(()=>vi.unstubAllGlobals());
const REF='2026-09-13T14:00:00.000Z';
const noNetwork=()=>vi.stubGlobal('fetch',()=>Promise.reject(new Error('NETWORK MUST NOT BE CALLED')));

it('a request naming only interval_start is answered for the CAISO NP15 hub, not MISSING_PARAM',async()=>{
 saveGridPrice('TH_NP15_GEN-APND',REF,41.5,'CAISO',new Date().toISOString());
 noNetwork();
 const res:any=await handleGridPrice({interval_start:'2026-09-13T14:00:00Z'});
 expect(res.lmp_usd_per_mwh).toBe(41.5);
 expect(res.node_or_zone).toBe('TH_NP15_GEN-APND');
 expect(String(res.market)).toContain('NP15 trading hub');
 expect(res.interval_start).toBe(REF);
 expect(res.currency).toBe('USD');
 expect(res.verdict).toBe('verified');
 expect(String(res.answer)).toContain('No node_or_zone or market was supplied');
});

it('an explicit node is never overridden by the CAISO default',async()=>{
 saveGridPrice('TH_NP15_GEN-APND',REF,41.5,'CAISO',new Date().toISOString());
 saveGridPrice('TH_SP15_GEN-APND',REF,52.25,'CAISO',new Date().toISOString());
 noNetwork();
 const res:any=await handleGridPrice({node_or_zone:'SP15',interval_start:'2026-09-13T14:00:00Z'});
 expect(res.node_or_zone).toBe('TH_SP15_GEN-APND');
 expect(res.lmp_usd_per_mwh).toBe(52.25);
 expect(String(res.answer)).not.toContain('No node_or_zone or market was supplied');
});
