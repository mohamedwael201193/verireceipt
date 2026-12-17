import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import * as dns from "node:dns/promises";
import * as tls from "node:tls";
import { EventEmitter } from "node:events";
vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  return { ...actual, connect: vi.fn(actual.connect) };
});
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});
const scratch = mkdtempSync("/tmp/ssl-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {vi.restoreAllMocks();resetSslCacheForTests();});
import { resetSslCacheForTests, certificateVerdict, handleSsl, isPublicTlsAddress, normalizeTlsHost } from "../src/handlers/sslVerification";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

describe("TLS safety and classification", () => {
  it("rejects URLs, ports, credentials, literal IPs and malformed hosts", () => {
    for (const host of ["", "https://google.com", "google.com:443", "u@google.com", "127.0.0.1", "[::1]", "google.com/a", "localhost", "bad-.com"]) {
      expect(() => normalizeTlsHost(host), host).toThrow();
    }
  });
  it("normalizes case, terminal dot and IDN", () => {
    expect(normalizeTlsHost(" GOOGLE.COM. ")).toBe("google.com");
    expect(normalizeTlsHost("bücher.de")).toBe("xn--bcher-kva.de");
  });
  it("blocks private, loopback, metadata, multicast, reserved, documentation and IPv6 sockets", () => {
    for (const ip of ["0.1.2.3", "10.2.3.4", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.1.1", "192.168.0.1", "192.0.0.1", "192.0.2.1", "192.88.99.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "::1", "::ffff:127.0.0.1"]) {
      expect(isPublicTlsAddress(ip), ip).toBe(false);
    }
    expect(isPublicTlsAddress("8.8.8.8")).toBe(true);
    expect(isPublicTlsAddress("1.1.1.1")).toBe(true);
  });
  it("requires host", async () => {
    await expect(handleSsl({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
  });
  it("hostname mismatch refutes even an otherwise trusted certificate", () => {
    expect(certificateVerdict(true, null, true)).toBe(false);
    expect(certificateVerdict(true, null, false)).toBe(true);
  });
  it("known certificate errors refute but unknown verification errors refuse", () => {
    for (const code of ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
      expect(certificateVerdict(false, code, false)).toBe(false);
    }
    expect(() => certificateVerdict(false, "UNEXPECTED_INTERNAL_FAILURE", false)).toThrow();
    expect(() => certificateVerdict(false, null, false)).toThrow();
  });
  it("DNS failure answers a limitation with the host read and no certificate value", async () => {
    resetSslCacheForTests();
    vi.mocked(dns.lookup).mockRejectedValueOnce(new Error("resolver unavailable"));
    const out: any = await handleSsl({ host: "example.com" });
    expect(out.answer).toBe("No value was measured: could not resolve a public IPv4 address for example.com, so no TLS handshake was attempted. No result is claimed, and no receipt was written for this answer.");
    expect(out).toMatchObject({ certificate_valid: null, host: "example.com", as_of: null, valid_from: null, valid_to: null, fingerprint_sha256: null, measured: false, reason_code: "TLS_DNS_UNAVAILABLE", receipt_stored: false, verdict: "unverified", confidence: 0 });
    expect(out.receipt.quorum_votes).toBeNull();
  });
  it("resolved private address is blocked before the TLS connection", async () => {
    vi.mocked(dns.lookup).mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }] as never);
    await expect(handleSsl({ host: "example.com" })).rejects.toMatchObject({ status: 400, code: "PRIVATE_HOST" });
  });
  it("transient first round failure retries and saves the actual second-round certificate", async () => {
    const before = vi.mocked(tls.connect).mock.calls.length;
    for (let i = 0; i < 2; i++) {
      vi.mocked(tls.connect).mockImplementationOnce((() => {
        const failed = new EventEmitter() as EventEmitter & { destroy: () => void };
        failed.destroy = () => {};
        queueMicrotask(() => failed.emit("error", new Error("transient transport failure")));
        return failed;
      }) as never);
    }
    const liveAddresses = await dns.lookup("google.com", { all: true, family: 4 });
    expect(liveAddresses.length).toBeGreaterThan(0);
    vi.mocked(dns.lookup).mockResolvedValueOnce([liveAddresses[0], liveAddresses[0]] as never);
    // Retry reaches a real Google TLS peer; only the initial transport
    // failures are injected, never the resulting certificate or score.
    const result = await handleSsl({ host: "google.com" });
    expect(result.certificate_valid).toBe(true);
    expect(vi.mocked(tls.connect).mock.calls.length - before).toBe(3);
    const receipt = result.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("no retry evidence");
    expect(JSON.parse(stored.evidence.toString()).failed_attempts).toHaveLength(2);
  }, 12000);

  it("both rounds failing answer a limitation, with at most four TLS attempts", async () => {
    const before = vi.mocked(tls.connect).mock.calls.length;
    for (let i = 0; i < 4; i++) {
      vi.mocked(tls.connect).mockImplementationOnce((() => {
        const failed = new EventEmitter() as EventEmitter & { destroy: () => void };
        failed.destroy = () => {};
        queueMicrotask(() => failed.emit("error", new Error("transport unavailable")));
        return failed;
      }) as never);
    }
    vi.mocked(dns.lookup).mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }, { address: "1.1.1.1", family: 4 }] as never);
    resetSslCacheForTests();
    const out: any = await handleSsl({ host: "example.com" });
    expect(out.answer).toBe("No value was measured: no TLS handshake with example.com on port 443 completed, so no certificate was observed. No result is claimed, and no receipt was written for this answer.");
    expect(out).toMatchObject({ certificate_valid: null, host: "example.com", measured: false, reason_code: "TLS_PROBE_UNAVAILABLE", receipt_stored: false });
    expect(out.receipt.quorum_votes).toBeNull();
    expect(vi.mocked(tls.connect).mock.calls.length - before).toBe(4);
  });

  it("mixed public/private answer refuses, no rebinding escape", async () => {
    vi.mocked(dns.lookup).mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }, { address: "169.254.169.254", family: 4 }] as never);
    await expect(handleSsl({ host: "example.com" })).rejects.toMatchObject({ status: 400, code: "PRIVATE_HOST" });
  });
});

describe("real live TLS peers, no simulated certificates", () => {
  // The three negative cases (expired, self-signed, wrong host) moved to tests/ssl-negative-certs.test.ts on 2026-12-17
  // with fixed certificate bytes, because live badssl.com made this block's red set vary run to run and a varying red
  // baseline is where a real regression hides. What stays HERE is the part only a live handshake can prove: that a real
  // peer with a good certificate is verified and its exact DER chain is captured. Hosts chosen for staying up.
  for (const [host, expected] of [["google.com", true], ["github.com", true]] as const) {
    it(`${host} -> certificate_valid=${expected} with exact DER evidence`, async () => {
      const result = await handleSsl({ host });
      expect(result.certificate_valid).toBe(expected);
      expect(result.verdict).toBe("verified");
      const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string };
      const stored = await getReceiptEvidence(receipt.receipt_id);
      if (!stored.evidence) throw new Error("missing TLS evidence");
      expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
      const evidence = JSON.parse(stored.evidence.toString("utf8"));
      expect(evidence.host).toBe(host);
      expect(evidence.chain_der_base64.length).toBeGreaterThan(0);
      const leaf = new X509Certificate(Buffer.from(evidence.chain_der_base64[0], "base64"));
      expect(leaf.fingerprint256).toBe(result.fingerprint_sha256);
      expect(String(result.answer)).toContain("not a revocation");
    }, 15000);
  }
});
it('SSL cached real observation preserves DER receipt and expires by ten minutes',async()=>{const a=await handleSsl({host:'google.com'});const start=Date.now(),calls=vi.mocked(tls.connect).mock.calls.length;vi.useFakeTimers();try{vi.setSystemTime(start+599999);const b=await handleSsl({host:'GOOGLE.COM.'});expect(vi.mocked(tls.connect).mock.calls.length).toBe(calls);expect(b.receipt).toEqual(a.receipt);expect(b.as_of).toBe(a.as_of);expect(b.observation_cached).toBe(true);expect(b.answer).toContain('not a new source check');vi.setSystemTime(start+600001);vi.mocked(dns.lookup).mockRejectedValueOnce(Error('test unavailable'));const after:any=await handleSsl({host:'google.com'});expect(after.answer).toBe('No value was measured: could not resolve a public IPv4 address for google.com, so no TLS handshake was attempted. No result is claimed, and no receipt was written for this answer.');expect(after).toMatchObject({certificate_valid:null,measured:false,reason_code:'TLS_DNS_UNAVAILABLE',receipt_stored:false});}finally{vi.useRealTimers();}},15000);
it('SSL cache recomputes after receipt evidence is pruned',async()=>{const a=await handleSsl({host:'google.com'});const {getDb}=await import('../src/core/db');getDb().prepare('UPDATE miner_receipts SET evidence_gzip=NULL,evidence_bytes=0 WHERE receipt_id=?').run((a.receipt as any).receipt_id);expect((await getReceiptEvidence((a.receipt as any).receipt_id)).evidence).toBeNull();const b=await handleSsl({host:'google.com'});expect(b.observation_cached).toBe(false);expect((b.receipt as any).receipt_id).not.toBe((a.receipt as any).receipt_id);expect((await getReceiptEvidence((b.receipt as any).receipt_id)).evidence?.length).toBeGreaterThan(0);},15000);

import { runHedged } from "../src/handlers/sslVerification";
describe("hedged TLS attempt scheduler", () => {
  const never = (_i: string, _b: number, signal: AbortSignal) => new Promise<string>((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
  it("first stalls, second wins at hedge time plus its own latency; loser is aborted", async () => {
    vi.useFakeTimers();
    try {
      const aborted: string[] = [];
      const t0 = Date.now();
      const p = runHedged(["a", "b", "a", "b"], (item, _b, signal) => {
        if (item === "a") { signal.addEventListener("abort", () => aborted.push("a")); return new Promise<string>(() => {}); }
        return new Promise<string>((res) => setTimeout(() => res("b-done"), 300));
      }, { deadline: Date.now() + 8000 });
      await vi.advanceTimersByTimeAsync(1199);
      await vi.advanceTimersByTimeAsync(301);
      const r = await p;
      expect(r.ok && r.value).toBe("b-done");
      expect(Date.now() - t0).toBe(1500);
      expect(aborted).toEqual(["a"]);
    } finally { vi.useRealTimers(); }
  });
  it("does not hedge before 1200ms", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const p = runHedged(["a", "b"], (item) => { started.push(item); return new Promise<string>((res) => setTimeout(() => res(item), 1000)); }, { deadline: Date.now() + 8000 });
      await vi.advanceTimersByTimeAsync(1000);
      const r = await p;
      expect(started).toEqual(["a"]);
      expect(r.ok && r.value).toBe("a");
    } finally { vi.useRealTimers(); }
  });
  it("all stall: refusal after the shared deadline with every attempt recorded, per-attempt cap 3000", async () => {
    vi.useFakeTimers();
    try {
      const budgets: number[] = [];
      const t0 = Date.now();
      const p = runHedged(["a", "b", "a", "b"], (i, b, s) => { budgets.push(b); return never(i, b, s); }, { deadline: Date.now() + 8000 });
      await vi.advanceTimersByTimeAsync(8000);
      const r = await p;
      expect(r.ok).toBe(false);
      expect(r.failures.length).toBe(4);
      expect(Math.max(...budgets)).toBeLessThanOrEqual(3000);
      expect(Date.now() - t0).toBeLessThanOrEqual(8000);
    } finally { vi.useRealTimers(); }
  });
  it("first fails fast: second starts immediately", async () => {
    vi.useFakeTimers();
    try {
      const startedAt: number[] = [];
      const t0 = Date.now();
      const p = runHedged(["a", "b"], (item) => { startedAt.push(Date.now() - t0); return item === "a" ? Promise.reject(new Error("ECONNRESET")) : Promise.resolve("ok"); }, { deadline: Date.now() + 8000 });
      const r = await p;
      expect(startedAt).toEqual([0, 0]);
      expect(r.ok && r.value).toBe("ok");
      expect(r.failures).toEqual([{ item: "a", error: "ECONNRESET" }]);
    } finally { vi.useRealTimers(); }
  });
  it("a conclusive result is returned without a second probe", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const r = await runHedged(["a", "b"], (item) => { started.push(item); return Promise.resolve({ valid: false }); }, { deadline: Date.now() + 8000 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(started).toEqual(["a"]);
      expect(r.ok && r.value).toEqual({ valid: false });
    } finally { vi.useRealTimers(); }
  });
});
