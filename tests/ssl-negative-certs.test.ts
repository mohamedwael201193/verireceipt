// NEGATIVE TLS CASES, STUBBED PEER CERTIFICATES - deliberately NOT a live-peer test.
//
// WHY THIS FILE EXISTS. These three cases (expired, self-signed, wrong host) used to live inside tests/ssl.test.ts,
// in a block titled "real live TLS peers, no simulated certificates" that opened real sockets to badssl.com. That made
// the base-red set vary run to run on a third-party volunteer service, and a red baseline is where a real regression
// hides. The split keeps what the live block is genuinely good for - a real handshake against hosts that stay up - and
// moves the negative cases here, where the certificate bytes are fixed fixtures and the verdict is driven by the
// recorded authorization error rather than by whether a volunteer service answered.
//
// WHAT IT STILL PROVES, unchanged from the live block: the exact DER chain is captured, the leaf fingerprint is the
// leaf's own, and the stored evidence hashes to the receipt's raw_response_sha256. What it no longer proves, and must
// not be read as proving, is that Node's TLS stack rejects these certificates on its own - that is Node's job, and the
// live block still exercises it for the two hosts that stay up.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import * as dns from "node:dns/promises";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});
vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  return { ...actual, connect: vi.fn() };
});

const scratch = mkdtempSync("/tmp/ssl-neg-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

import * as tls from "node:tls";
import { resetSslCacheForTests, handleSsl } from "../src/handlers/sslVerification";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

afterEach(() => { vi.clearAllMocks(); resetSslCacheForTests(); });

/** The peer-certificate shape Node hands the handler, built from FIXED fixture bytes. */
function peerFrom(pemFile: string) {
  const x = new X509Certificate(readFileSync(join(__dirname, "fixtures", "tls", pemFile)));
  return {
    raw: x.raw, subject: x.subject, issuer: x.issuer,
    valid_from: x.validFrom, valid_to: x.validTo,
    fingerprint: x.fingerprint, fingerprint256: x.fingerprint256,
    subjectaltname: x.subjectAltName,
  };
}

/** A socket that emits secureConnect with the given peer and records the handler's verdict inputs. */
function fakeSocket(peer: ReturnType<typeof peerFrom>, authorized: boolean, authorizationError: string | null) {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  s.authorized = authorized;
  s.authorizationError = authorizationError;
  s.getPeerCertificate = () => peer;
  s.getProtocol = () => "TLSv1.3";
  s.destroy = () => undefined;
  setImmediate(() => s.emit("secureConnect"));
  return s;
}

describe("negative TLS cases, stubbed peer certificates (fixed bytes)", () => {
  const cases = [
    { name: "expired certificate", host: "expired.badssl.com", pem: "expired.pem", authorized: false, err: "CERT_HAS_EXPIRED" },
    { name: "self-signed certificate", host: "self-signed.badssl.com", pem: "selfsigned.pem", authorized: false, err: "DEPTH_ZERO_SELF_SIGNED_CERT" },
    { name: "certificate for another host", host: "wrong.host.badssl.com", pem: "wronghost.pem", authorized: true, err: null },
  ] as const;

  for (const c of cases) {
    it(`${c.name} -> certificate_valid=false with the exact DER chain, leaf fingerprint and stored evidence hash`, async () => {
      vi.mocked(dns.lookup).mockResolvedValue([{ address: "8.8.8.8", family: 4 }] as never);
      const peer = peerFrom(c.pem);
      vi.mocked(tls.connect).mockImplementation((() => fakeSocket(peer, c.authorized, c.err)) as never);
      const result = await handleSsl({ host: c.host });
      expect(result.certificate_valid).toBe(false);
      expect(result.verdict).toBe("verified");
      const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string };
      const stored = await getReceiptEvidence(receipt.receipt_id);
      if (!stored.evidence) throw new Error("missing TLS evidence");
      // the stored evidence hashes to the receipt's own digest - the assertion the live block made
      expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
      const evidence = JSON.parse(stored.evidence.toString("utf8"));
      expect(evidence.host).toBe(c.host);
      // the DER chain is the fixture's own bytes, and the leaf fingerprint is that leaf's
      expect(evidence.chain_der_base64.length).toBeGreaterThan(0);
      const leaf = new X509Certificate(Buffer.from(evidence.chain_der_base64[0], "base64"));
      expect(leaf.fingerprint256).toBe(result.fingerprint_sha256);
      expect(leaf.raw.toString("base64")).toBe(peer.raw.toString("base64"));
      expect(evidence.authorization_error).toBe(c.err);
    });
  }
});
