import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
vi.mock("node:https", async importOriginal => ({ ...await importOriginal<typeof import("node:https")>(), request: vi.fn() }));
vi.mock("node:http", async importOriginal => ({ ...await importOriginal<typeof import("node:http")>(), request: vi.fn() }));
const scratch = mkdtempSync("/tmp/api-health-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetHealthReuseForTests(); resetUptimeRefusalsForTests(); vi.unstubAllGlobals(); vi.clearAllMocks(); __setLookupForTests(null); });
import { handleApiHealth, resetHealthReuseForTests } from "../src/handlers/apiHealth";
import { handleServerUptime, resetUptimeRefusalsForTests } from "../src/handlers/serverUptime";
import { guardPublicHttpUrl, __setLookupForTests, __clearRateLimitsForTests } from "../src/handlers/ssrfGuard";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
type Lookup = typeof import("node:dns/promises").lookup;
function fakeDns(table: Record<string, string[] | null>): void {
  const fn = (async (host: string, opts?: unknown) => {
    const addrs = table[host];
    if (!addrs) throw new Error("ENOTFOUND");
    if (opts && (opts as { all?: boolean }).all) return addrs.map((a) => ({ address: a, family: a.includes(":") ? 6 : 4 }));
    return { address: addrs[0], family: 4 };
  }) as unknown as Lookup;
  __setLookupForTests(fn);
}
function stubFetch(status: number | "ABORT" | "FAIL", latencyMs = 5): void {
  vi.mocked(httpsRequest).mockImplementation(((_url: unknown, _options: unknown, response: any) => {
    const request = new EventEmitter() as any;
    request.destroy = vi.fn();
    request.end = () => setTimeout(() => {
      if (status === "ABORT" || status === "FAIL") {
        const error = new Error("connect failed"); if (status === "ABORT") error.name = "AbortError";
        request.emit("error", error);
      } else response({statusCode:status,destroy:vi.fn()});
    }, latencyMs);
    return request;
  }) as any);
}
describe("SSRF guard", () => {
  it("blocks private, loopback, link-local, metadata and internal names before any fetch", async () => {
    fakeDns({
      "internal.example.com": ["10.1.2.3"],
      "rebind.example.com": ["93.184.216.34", "169.254.169.254"], // mixed: rebinding refusal
      "metadata.example.com": ["169.254.169.254"],
    });
    for (const t of ["localhost", "foo.localhost", "db.internal", "10.0.0.1", "192.168.0.1", "127.0.0.1", "169.254.169.254", "100.64.1.1", "192.0.2.4", "https://[::ffff:127.0.0.1]", "https://[2001:db8::1]", "https://[2002:7f00:1::]"]) {
      await expect(guardPublicHttpUrl(t, "url")).rejects.toMatchObject({ status: 422 });
    }
    await expect(guardPublicHttpUrl("internal.example.com", "url")).rejects.toMatchObject({ code: "PRIVATE_HOST" });
    await expect(guardPublicHttpUrl("rebind.example.com", "url")).rejects.toMatchObject({ code: "PRIVATE_HOST" });
    await expect(guardPublicHttpUrl("metadata.example.com", "url")).rejects.toMatchObject({ code: "PRIVATE_HOST" });
    await expect(guardPublicHttpUrl("gone.example.com", "url")).rejects.toMatchObject({ code: "DNS_UNRESOLVABLE" });
  });
  it("rejects credentials, non-http schemes and non-80/443 ports", async () => {
    await expect(guardPublicHttpUrl("ftp://example.com", "url")).rejects.toMatchObject({ code: "BAD_SCHEME" });
    await expect(guardPublicHttpUrl("https://user:pw@example.com", "url")).rejects.toMatchObject({ code: "BAD_URL" });
    fakeDns({ "example.com": ["93.184.216.34"] });
    await expect(guardPublicHttpUrl("https://example.com:22", "url")).rejects.toMatchObject({ code: "PORT_NOT_CHECKED" });
  });
  it("rate-limits a repeated target", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    await guardPublicHttpUrl("https://example.com", "url");
    await expect(guardPublicHttpUrl("https://example.com", "url")).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});
describe("API_HEALTH_CHECK_GENERAL", () => {
  it("serves only what was measured, with honest vantage wording", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(200);
    const result = await handleApiHealth({ url: "https://example.com/api" });
    expect(result.healthy).toBe(true);
    expect(result.http_status).toBe(200);
    expect(Number(result.latency_ms)).toBeGreaterThanOrEqual(0);
    const ans = String(result.answer);
    expect(ans).toContain("measured once from this server");
    expect(ans).toContain("not a global-availability");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("API_HEALTH_CHECK_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const ev = JSON.parse(stored.evidence.toString("utf8"));
    expect(ev.resolved_addresses).toEqual(["93.184.216.34"]);
  });
  it("a 503 is reachable but unhealthy; a timeout is unreachable; neither is hidden", async () => {
    fakeDns({ "a.example.com": ["93.184.216.34"], "b.example.com": ["93.184.216.34"] });
    stubFetch(503);
    const r1 = await handleApiHealth({ url: "https://a.example.com" });
    expect(r1.healthy).toBe(false);
    expect(r1.reachable).toBe(true);
    vi.unstubAllGlobals();
    stubFetch("ABORT");
    const r2 = await handleApiHealth({ url: "https://b.example.com" });
    expect(r2.reachable).toBe(false);
    expect(String(r2.answer)).toContain("may be reachable from elsewhere");
  });
});
describe("SERVER_UPTIME_MONITOR_GENERAL", () => {
  it("is point-in-time reachability, never an uptime percentage", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(200);
    const result = await handleServerUptime({ host: "example.com" });
    expect(result.reachable_now).toBe(true);
    const stA = await getReceiptEvidence((result.receipt as any).receipt_id);
    expect(JSON.parse(stA.evidence!.toString()).vantage).toContain("uptime percentage or history");
    const receipt = result.receipt as { intent: string };
    expect(receipt.intent).toBe("SERVER_UPTIME_MONITOR_GENERAL");
  });
  it("a connect failure is reported as unmeasured-down, from one vantage", async () => {
    fakeDns({ "down.example.com": ["93.184.216.34"] });
    stubFetch("FAIL");
    const result = await handleServerUptime({ host: "down.example.com" });
    expect(result.reachable_now).toBe(false);
    const stB = await getReceiptEvidence((result.receipt as any).receipt_id);
    expect(JSON.parse(stB.evidence!.toString()).sample.sample_scope).toContain("may be up and reachable from elsewhere");
  });
});
describe("routes", () => {
  it("GET /v1/api-health and /v1/server-uptime are wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/api-health" })).toBe(true);
    expect(app.hasRoute({ method: "GET", url: "/v1/server-uptime" })).toBe(true);
    await app.close();
  });
});

describe("SSRF follow-ups (reviewer)", () => {
  it("pins the connect address while preserving the original TLS hostname and stops at redirect headers", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(302);
    const target=await guardPublicHttpUrl("https://example.com/path", "url");
    const { measureGet } = await import("../src/handlers/ssrfGuard");
    const r=await measureGet(target,1000,"test-agent");
    expect(r.status).toBe(302);
    const call=vi.mocked(httpsRequest).mock.calls.at(-1)! as any;
    expect(call[0].hostname).toBe("example.com");
    expect(call[1].agent).toBe(false);
    const callback=vi.fn();call[1].lookup("example.com",{all:true},callback);
    await Promise.resolve();
    expect(callback).toHaveBeenCalledWith(null,[{address:"93.184.216.34",family:4}]);
    // A second lookup can never substitute a private answer after validation.
    const again=vi.fn();call[1].lookup("example.com",{},again);
    await Promise.resolve();
    expect(again).toHaveBeenCalledWith(null,"93.184.216.34",4);
  });
  it("bounds a hung socket with an absolute deadline",async()=>{
    vi.mocked(httpsRequest).mockImplementation((() => {const req=new EventEmitter() as any;req.end=vi.fn();req.destroy=vi.fn();return req;}) as any);
    const {measureGet}=await import("../src/handlers/ssrfGuard");
    await expect(measureGet({url:"https://example.com",hostname:"example.com",port:443,addresses:["93.184.216.34"]},10,"test")).rejects.toMatchObject({name:"AbortError"});
  });
  it("uses the direct HTTP branch and prefers IPv4 when both are validated",async()=>{
    stubFetch(200);vi.mocked(httpRequest).mockImplementation(vi.mocked(httpsRequest).getMockImplementation()! as any);
    const {measureGet}=await import("../src/handlers/ssrfGuard");
    const r=await measureGet({url:"http://example.com",hostname:"example.com",port:80,addresses:["2606:4700:4700::1111","93.184.216.34"]},1000,"test");
    expect(r.status).toBe(200);const call=vi.mocked(httpRequest).mock.calls.at(-1)! as any;
    expect(call[1].family).toBe(4);
  });
  it("literal IPv6 uses the same global validation without an extra DNS resolution",async()=>{
    const target=await guardPublicHttpUrl("https://[2606:4700:4700::1111]", "url");
    expect(target.addresses).toEqual(["2606:4700:4700::1111"]);
  });
  it("a repeated recognised parameter fails before a connection; an unread one is disclosed, not refused",async()=>{
    const app=buildServer();try{
      expect((await app.inject({method:"GET",url:"/v1/api-health?url=example.com&url=example.org"})).statusCode).toBe(400);
      const r=await app.inject({method:"GET",url:"/v1/server-uptime?host=localhost&extra=1"});
      expect(r.statusCode).toBe(200);expect(r.json()).toMatchObject({ignored_parameters:['extra'],ignored_parameter_count:1,guard_code:'PRIVATE_HOST'});
    }finally{await app.close();}
  });
  it("a trailing-dot hostname shares the rate-limit key with its plain form", async () => {
    __clearRateLimitsForTests();
    fakeDns({ "example.com": ["93.184.216.34"] });
    await guardPublicHttpUrl("example.com", "url");
    await expect(guardPublicHttpUrl("example.com.", "url")).rejects.toMatchObject({ status: 422, code: "RATE_LIMITED" });
  });
});

it('header probe retains only allowed raw headers, validates TLS and destroys the response without reading body',async()=>{
 const destroy=vi.fn();
 vi.mocked(httpsRequest).mockImplementation(((_url:unknown,_options:unknown,response:any)=>{
  const request=new EventEmitter() as any;request.destroy=vi.fn();request.end=()=>queueMicrotask(()=>response({statusCode:302,headers:{location:'https://next.example/'},rawHeaders:['Date','Mon, 23 Nov 2026 22:00:00 GMT','Location','https://next.example/','Set-Cookie','synthetic-do-not-retain','Authorization','synthetic-do-not-retain'],socket:{authorized:true},destroy}));return request;
 }) as any);
 const {measureHeaders}=await import('../src/handlers/ssrfGuard');
 const out=await measureHeaders({url:'https://example.com/',hostname:'example.com',port:443,addresses:['93.184.216.34']},1000,'test');
 expect(out.tls_verified).toBe(true);expect(out.location).toBe('https://next.example/');expect(out.raw_headers).toEqual(['Date','Mon, 23 Nov 2026 22:00:00 GMT','Location','https://next.example/']);expect(destroy).toHaveBeenCalledTimes(1);
});

it('API health records failed DNS as a real negative observation, never an invented HTTP result',async()=>{
 fakeDns({});vi.mocked(httpsRequest).mockClear();vi.mocked(httpRequest).mockClear();
 const result=await handleApiHealth({url:'https://api.example.com/status'});
 expect(result.healthy).toBe(false);expect(result.reachable).toBe(false);expect(result.http_status).toBeNull();expect(result.latency_ms).toBeNull();
 expect(result.dns_status).toBe('resolution_failed');expect(result.http_attempted).toBe(false);expect(result.answer).toContain('No HTTP connection was attempted');
 expect(httpsRequest).not.toHaveBeenCalled();expect(httpRequest).not.toHaveBeenCalled();
 const receipt=result.receipt as any;const stored=await getReceiptEvidence(receipt.receipt_id);expect(stored.evidence).toBeTruthy();
 expect(sha256Hex(stored.evidence!)).toBe(receipt.raw_response_sha256);const raw=JSON.parse(stored.evidence!.toString());
 expect(raw.dns_observation).toMatchObject({kind:'resolution_failed',http_attempted:false});expect(raw.resolved_addresses).toEqual([]);expect(raw.measured.http_status).toBeNull();
 expect(await handleApiHealth({url:'https://api.example.com/status'})).toMatchObject({reused_measurement:true});
});
it('DNS empty result is not connection refused and uptime discloses not-probed',async()=>{
 fakeDns({'empty.example.com':[]});
 expect((await handleApiHealth({url:'empty.example.com'})).dns_status).toBe('no_addresses');
 __clearRateLimitsForTests();expect(await handleServerUptime({host:'missing.example.com'})).toMatchObject({guard_code:'DNS_UNRESOLVABLE',status:'not_measured',http_attempted:false,reachable_now:null});
});
it('DNS deadline emits a timeout observation at2s with no HTTP attempt',async()=>{
 vi.useFakeTimers();__setLookupForTests((async()=>new Promise(()=>{}))as any);vi.mocked(httpsRequest).mockClear();
 try{const pending=handleApiHealth({url:'slow.example.com'});await vi.advanceTimersByTimeAsync(2000);const result=await pending;expect(result.dns_status).toBe('resolution_timeout');expect(result.dns_latency_ms).toBe(2000);expect(httpsRequest).not.toHaveBeenCalled();}
 finally{vi.useRealTimers();}
});
it('private and mixed DNS answers are still refusals, never negative health answers',async()=>{
 fakeDns({'private.example.com':['10.0.0.1'],'mixed.example.com':['93.184.216.34','127.0.0.1']});
 for(const url of ['private.example.com','mixed.example.com','localhost','https://user:pw@example.com'])await expect(handleApiHealth({url})).rejects.toMatchObject({status:expect.any(Number)});
});
it('arbitrary guard errors have no DNS metadata',async()=>{
 const {dnsProbeFailure}=await import('../src/handlers/ssrfGuard');let read=false;
 const e=Object.defineProperty({},'status',{get(){read=true;throw Error();}});expect(dnsProbeFailure(e)).toBeUndefined();expect(read).toBe(false);
 const proxy=new Proxy({},{get(){read=true;throw Error();}});expect(dnsProbeFailure(proxy)).toBeUndefined();expect(read).toBe(false);
});
it.each(['localhost','127.0.0.1','https://example.com:22','metadata.example.com'])('uptime guard discloses not-probed %s without connecting or inventing a negative measurement',async host=>{
 fakeDns({'metadata.example.com':['169.254.169.254']});
 vi.mocked(httpsRequest).mockClear();vi.mocked(httpRequest).mockClear();
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 try{
  const result=await handleServerUptime({host});expect(result).toMatchObject({reachable_now:null,http_status:null,latency_ms:null,http_attempted:false,verdict:'unverified',confidence:0});
  expect(result.answer).toMatch(/^Not probed: /);expect(httpsRequest).not.toHaveBeenCalled();expect(httpRequest).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(JSON.stringify({event:'server_uptime_not_probed',guard_code:result.guard_code}));
  const receipt=result.receipt as any;const stored=await getReceiptEvidence(receipt.receipt_id);expect(sha256Hex(stored.evidence!)).toBe(receipt.raw_response_sha256);expect(JSON.parse(stored.evidence!.toString())).toMatchObject({http_attempted:false,reachable_now:null});expect(JSON.parse(stored.evidence!.toString()).scope).toContain('guard decision only');expect(Object.keys(JSON.parse(stored.evidence!.toString())).sort()).toEqual(['checked_at','guard_code','http_attempted','http_status','latency_ms','reachable_now','requested_target_sha256','scope'].sort());expect(stored.evidence!.toString()).not.toContain(host);expect(JSON.stringify(result)).not.toContain(host);expect(JSON.stringify(log.mock.calls)).not.toContain(host);
 }finally{log.mockRestore();}
});
it('uptime malformed/missing input remain refusals; a repeat target is answered from the reading just taken, not refused',async()=>{
 const none=await handleServerUptime({});expect(none).toMatchObject({is_up:null,status_code:null,error:'no address was given to check',http_attempted:false});expect(String(none.answer)).toContain('Nothing was probed');
 await expect(handleServerUptime({host:'ftp://example.com'})).rejects.toMatchObject({code:'BAD_SCHEME'});
 fakeDns({'example.com':['93.184.216.34']});stubFetch(200);
 const first=await handleServerUptime({host:'example.com'});const probes=vi.mocked(httpsRequest).mock.calls.length;
 const again=await handleServerUptime({host:'example.com'});
 expect(vi.mocked(httpsRequest).mock.calls.length).toBe(probes);
 expect(again).toMatchObject({served_from_cache:true,http_status:200,reachable_now:true,status:'reachable',probe_successes:3});
 expect(again.age_seconds).toBeGreaterThanOrEqual(0);
 expect(String(again.answer)).toMatch(/^example\.com \(port 443\) is UP: HTTP 200 in \d+ ms, 3 of 3 probes answered, checked \d+s ago\. This repeats that reading; no new probe was made\.$/);
 expect((again.receipt as any).receipt_id).not.toBe((first.receipt as any).receipt_id);
 const stored=await getReceiptEvidence((again.receipt as any).receipt_id);
 expect(JSON.parse(stored.evidence!.toString())).toMatchObject({served_from_cache:true,no_new_probe:true});
});
it('a repeat after the one-minute window probes again instead of repeating the old reading',async()=>{
 vi.useFakeTimers({shouldAdvanceTime:true});
 try{
  fakeDns({'example.net':['93.184.216.34']});stubFetch(200);
  const first=await handleServerUptime({host:'example.net'});const probes=vi.mocked(httpsRequest).mock.calls.length;
  expect(first.served_from_cache).toBeUndefined();
  await vi.advanceTimersByTimeAsync(61000);
  const second=await handleServerUptime({host:'example.net'});
  expect(vi.mocked(httpsRequest).mock.calls.length).toBeGreaterThan(probes);
  expect(second.served_from_cache).toBeUndefined();
 }finally{vi.useRealTimers();}
});

it('blocked uptime route returns an honest200unknown envelope without probing',async()=>{
 const app=buildServer();vi.mocked(httpsRequest).mockClear();vi.mocked(httpRequest).mockClear();
 try{const r=await app.inject({method:'GET',url:'/v1/server-uptime?host=localhost'});expect(r.statusCode).toBe(200);expect(r.json()).toMatchObject({http_attempted:false,status:'not_measured',reachable_now:null,verdict:'unverified',guard_code:'PRIVATE_HOST'});expect(httpsRequest).not.toHaveBeenCalled();expect(httpRequest).not.toHaveBeenCalled();}finally{await app.close();}
});

it('deduplicates guard refusal writes for one raw-input hash for60s, with bounded capacity',async()=>{
 vi.useFakeTimers();try{await handleServerUptime({host:'localhost'});await expect(handleServerUptime({host:'localhost'})).rejects.toMatchObject({code:'RATE_LIMITED'});await vi.advanceTimersByTimeAsync(60000);expect(await handleServerUptime({host:'localhost'})).toMatchObject({http_attempted:false});}finally{vi.useRealTimers();}
});
it('guard refusal capacity admits1024distinct input hashes, refuses1025without receipt and frees after60s',async()=>{
 vi.useFakeTimers();const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 try{
  for(let i=0;i<1024;i++)await handleServerUptime({host:'blocked'+i+'.internal'});
  const {getDb}=await import('../src/core/db');const count=()=>((getDb().prepare('SELECT COUNT(*) AS n FROM miner_receipts').get())as any).n;
  const before=count();await expect(handleServerUptime({host:'overflow.internal'})).rejects.toMatchObject({code:'RATE_LIMITED'});expect(count()).toBe(before);
  await vi.advanceTimersByTimeAsync(60000);expect(await handleServerUptime({host:'overflow.internal'})).toMatchObject({http_attempted:false});expect(count()).toBe(before+1);
 }finally{log.mockRestore();vi.useRealTimers();}
});

it('health exactURLreuse is evidence-backed, different paths get4realchecks then disclosed priorURLreuse',async()=>{
 fakeDns({'example.com':['93.184.216.34']});stubFetch(200);
 const first=await handleApiHealth({url:'https://example.com/a'});const second=await handleApiHealth({url:'https://example.com/a'});
 expect(second.reused_measurement).toBe(true);expect(second.receipt).toEqual(first.receipt);expect(httpsRequest).toHaveBeenCalledTimes(1);
 for(const path of ['b','c','d']){const out=await handleApiHealth({url:'https://example.com/'+path});expect(out.reused_measurement).toBeUndefined();}
 expect(httpsRequest).toHaveBeenCalledTimes(4);const capped=await handleApiHealth({url:'https://example.com/e'});expect(capped.requested_url).toBe('https://example.com/e');expect(capped.url).toBe('https://example.com/d');expect(capped.reuse_scope).toContain('NOT checked');expect(httpsRequest).toHaveBeenCalledTimes(4);
});
it('health reuse never bypasses new private DNS or port guard',async()=>{
 fakeDns({'example.com':['93.184.216.34']});stubFetch(200);await handleApiHealth({url:'https://example.com/a'});
 fakeDns({'example.com':['10.0.0.1']});await expect(handleApiHealth({url:'https://example.com/a'})).rejects.toMatchObject({code:'PRIVATE_HOST'});await expect(handleApiHealth({url:'https://example.com:22/a'})).rejects.toMatchObject({code:'PORT_NOT_CHECKED'});expect(httpsRequest).toHaveBeenCalledTimes(1);
});
it('expired health measurement rechecks exactURL instead of reusing',async()=>{
 fakeDns({'example.com':['93.184.216.34']});stubFetch(200);await handleApiHealth({url:'https://example.com/a'});const now=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(now+60001);try{expect((await handleApiHealth({url:'https://example.com/a'})).reused_measurement).toBeUndefined();expect(httpsRequest).toHaveBeenCalledTimes(2);}finally{clock.mockRestore();}
});

describe("uptime target names: any documented spelling is the same request", () => {
  it("accepts url with a full URL, a bare host, a path, and every alias name", async () => {
    fakeDns({ "api.github.com": ["140.82.112.3"], "example.com": ["93.184.216.34"] });
    stubFetch(200);
    const viaUrl = await handleServerUptime({ url: "https://api.github.com" });
    expect(viaUrl).toMatchObject({ host: "api.github.com", port: 443, is_up: true, status_code: 200, service: "api.github.com", probed: "https://api.github.com/", uptime_pct: null, compliant: null });
    expect(String(viaUrl.summary)).toMatch(/^api\.github\.com is UP: HTTP 200 in \d+ ms$/);
    __clearRateLimitsForTests(); resetUptimeRefusalsForTests();
    const viaPath = await handleServerUptime({ url: "example.com/health" });
    expect(viaPath).toMatchObject({ host: "example.com", probed: "https://example.com/" });
    expect(String(viaPath.path_note)).toContain("/health");
    for (const key of ["target", "hostname", "domain", "q", "question"] as const) {
      __clearRateLimitsForTests(); resetUptimeRefusalsForTests();
      const out = await handleServerUptime({ [key]: "example.com" });
      expect(out).toMatchObject({ host: "example.com", is_up: true });
    }
  });

  it("answers a request with no address instead of refusing it", async () => {
    const out = await handleServerUptime({});
    expect(out).toMatchObject({ is_up: null, status_code: null, error: "no address was given to check", http_attempted: false, service: null });
    expect(String(out.summary)).toContain("UPTIME NOT CHECKED");
    expect(vi.mocked(httpsRequest)).not.toHaveBeenCalled();
  });

  it("answers two different addresses honestly instead of picking one", async () => {
    fakeDns({ "example.com": ["93.184.216.34"], "example.org": ["93.184.216.35"] });
    stubFetch(200);
    const out = await handleServerUptime({ host: "example.com", url: "example.org" });
    expect(out).toMatchObject({ is_up: null, status: "not_measured" });
    expect(String(out.answer).toLowerCase()).toContain("more than one address was named");
    expect(vi.mocked(httpsRequest)).not.toHaveBeenCalled();
  });

  it("a value carrying credentials is still refused by the guard, never quietly reduced to its host", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(200);
    await expect(handleServerUptime({ url: "https://user:pw@example.com" })).rejects.toMatchObject({ code: "BAD_URL" });
    await expect(handleServerUptime({ host: "user:pw@example.com" })).rejects.toMatchObject({ code: "BAD_URL" });
    expect(vi.mocked(httpsRequest)).not.toHaveBeenCalled();
  });

  it("a bracketed IPv6 literal is a URL, not an unreadable value", async () => {
    stubFetch(200);
    const out = await handleServerUptime({ host: "https://[2606:4700:4700::1111]" });
    expect(out.host).toBe("2606:4700:4700::1111");
    expect(out).toMatchObject({ is_up: true, status_code: 200 });
    expect(String(out.answer)).not.toContain("not a URL or hostname");
  });

  it("the route reads url as the target and does not report it as an unused parameter", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(200);
    const app = buildServer();
    try {
      const r = await app.inject({ method: "GET", url: "/v1/server-uptime?url=https://example.com" });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ host: "example.com", is_up: true });
      expect(r.json().ignored_parameters).toBeUndefined();
    } finally { await app.close(); }
  });
});
