import {readFileSync,readdirSync} from 'node:fs';import {join} from 'node:path';import {describe,it,expect} from 'vitest';
// Our own deadline must fire before the server's requestTimeout, or a handler that overruns never gets to send
// its bounded, honest answer: Fastify destroys the socket at requestTimeout and the client sees a gateway 502.
// This pins the relationship for every request-path timeout constant in src/handlers.
const handlersDir=join(__dirname,'..','src','handlers');
const serverSource=readFileSync(join(__dirname,'..','src','server.ts'),'utf8');
const serverTimeout=Number(/requestTimeout:\s*([\d_]+)/.exec(serverSource)![1].replace(/_/g,''));
function constants(){const out:{file:string;name:string;value:number}[]=[];
  for(const f of readdirSync(handlersDir)){
    if(!f.endsWith('.ts'))continue;
    const src=readFileSync(join(handlersDir,f),'utf8');
    for(const m of src.matchAll(/(?:export\s+)?const\s+([A-Z0-9_]*(?:TIMEOUT|DEADLINE)_MS)\s*=\s*([\d_]+)/g)){
      out.push({file:f,name:m[1],value:Number(m[2].replace(/_/g,''))});
    }
  }
  return out;
}
describe('handler deadlines sit under the server requestTimeout',()=>{
  it('the server requestTimeout is the bound every handler deadline is compared against',()=>{
    expect(Number.isFinite(serverTimeout)).toBe(true);
    expect(serverTimeout).toBeGreaterThan(0);
  });
  it('no handler deadline equals or exceeds the server requestTimeout',()=>{
    // A warmup that runs off the request path is not a request deadline and cannot race the socket destroy.
    const over=constants().filter(c=>!c.name.includes('WARMUP')).filter(c=>c.value>=serverTimeout);
    expect(over).toEqual([]);
  });
  it('the SEC filings deadline is above its own per-source timeout and below the server timeout',async()=>{
    const {SEC_DEADLINE_MS,SEC_TIMEOUT_MS}=await import('../src/handlers/filings');
    expect(SEC_TIMEOUT_MS).toBeLessThan(SEC_DEADLINE_MS);
    expect(SEC_DEADLINE_MS).toBeLessThan(serverTimeout);
  });
});
