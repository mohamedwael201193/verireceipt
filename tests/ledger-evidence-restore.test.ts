// Real recorded data only: the receipt rows below are rebuilt from the public
// desk ledger (desk/ledger/purchases.jsonl) with NO evidence blob, which is the
// state production is in after pruning. The tamper cases are labelled synthetic.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/ledger-evidence-restore-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
import { closeDb, getDb, getReceiptEvidence, saveReceipt } from "../src/core/db";
import { ledgerEvidenceDir, restoreLedgerEvidence } from "../src/core/evidenceRestore";
import { sha256Hex, type Receipt } from "../src/core/receipt";

const EVID = join(__dirname, "..", "docs", "proofs", "ledger-evidence");
const ledger = readFileSync(join(__dirname, "..", "desk", "ledger", "purchases.jsonl"), "utf8")
  .trim().split("\n").map((l) => JSON.parse(l));
const manifest = JSON.parse(readFileSync(join(EVID, "manifest.json"), "utf8")) as {
  proofs: Array<{ receipt_id: string; sha256: string; bytes: number }>;
};
const seed = (row: (typeof ledger)[number], sha?: string): Receipt => ({
  receipt_id: row.miner_receipt.receipt_id, intent: row.intent, upstream_url: row.miner_receipt.upstream_url,
  raw_response_sha256: sha ?? row.miner_receipt.raw_response_sha256, quorum_votes: "1/1 primary source",
  fetched_at: row.bought_at, audit_url: "x",
});
const rowFor = (id: string) => ledger.find((r) => r.miner_receipt.receipt_id === id);
beforeEach(() => { getDb().exec("DELETE FROM miner_receipts"); vi.spyOn(console, "info").mockImplementation(() => {}); });
afterAll(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

describe("ledger evidence restore", () => {
  it("manifest entries equal the ledger digests and their files hash to them", () => {
    expect(manifest.proofs.length).toBe(7);
    for (const p of manifest.proofs) {
      const row = rowFor(p.receipt_id)!;
      expect(row.miner_receipt.raw_response_sha256).toBe(p.sha256);
      expect(row.raw_bytes).toBe(p.bytes);
      const b = readFileSync(join(EVID, `${p.receipt_id}.bin`));
      expect(sha256Hex(b)).toBe(p.sha256);
      expect(b.length).toBe(p.bytes);
    }
  });
  it("restores every pruned blob, serves exact bytes, and is idempotent", async () => {
    for (const p of manifest.proofs) saveReceipt(seed(rowFor(p.receipt_id)!));
    const c = await restoreLedgerEvidence(ledgerEvidenceDir());
    expect(c).toEqual({ restored: 7, present: 0, no_row: 0, mismatch: 0, unreadable: 0 });
    for (const p of manifest.proofs) {
      const e = getReceiptEvidence(p.receipt_id);
      expect(sha256Hex(e.evidence as Buffer)).toBe(p.sha256);
    }
    expect((await restoreLedgerEvidence(ledgerEvidenceDir())).present).toBe(7);
  });
  it("never creates a row", async () => {
    const c = await restoreLedgerEvidence(ledgerEvidenceDir());
    expect(c.no_row).toBe(7);
    expect(getDb().prepare("SELECT count(*) AS n FROM miner_receipts").get()).toEqual({ n: 0 });
  });
  it("refuses when the stored row digest differs (synthetic digest)", async () => {
    const p = manifest.proofs[0];
    saveReceipt(seed(rowFor(p.receipt_id)!, "0".repeat(64)));
    const c = await restoreLedgerEvidence(ledgerEvidenceDir());
    expect(c.mismatch).toBe(1);
    expect(getReceiptEvidence(p.receipt_id).evidence).toBeNull();
  });
  it("refuses a tampered file (synthetic tamper) and leaves the blob empty", async () => {
    const tmp = join(dir, "tampered");
    cpSync(EVID, tmp, { recursive: true });
    const p = manifest.proofs[0];
    writeFileSync(join(tmp, `${p.receipt_id}.bin`), "tampered");
    saveReceipt(seed(rowFor(p.receipt_id)!));
    const c = await restoreLedgerEvidence(tmp);
    expect(c.mismatch).toBe(1);
    expect(getReceiptEvidence(p.receipt_id).evidence).toBeNull();
  });
  it("never overwrites a stored blob", async () => {
    const p = manifest.proofs[0];
    const bytes = readFileSync(join(EVID, `${p.receipt_id}.bin`));
    saveReceipt(seed(rowFor(p.receipt_id)!), bytes);
    const before = getDb().prepare("SELECT evidence_gzip FROM miner_receipts WHERE receipt_id=?").get(p.receipt_id) as { evidence_gzip: Buffer };
    const c = await restoreLedgerEvidence(ledgerEvidenceDir());
    expect(c.present).toBe(1);
    const after = getDb().prepare("SELECT evidence_gzip FROM miner_receipts WHERE receipt_id=?").get(p.receipt_id) as { evidence_gzip: Buffer };
    expect(Buffer.compare(before.evidence_gzip, after.evidence_gzip)).toBe(0);
  });
  it("a missing directory or manifest never throws and logs closed counts only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await restoreLedgerEvidence(null)).toEqual({ restored: 0, present: 0, no_row: 0, mismatch: 0, unreadable: 0 });
    const c = await restoreLedgerEvidence(join(dir, "nope"));
    expect(c.unreadable).toBe(1);
    const line = String(info.mock.calls.at(-1)?.[0]);
    expect(JSON.parse(line)).toEqual({ event: "evidence_restore", restored: 0, present: 0, no_row: 0, mismatch: 0, unreadable: 1 });
  });
  it("a malformed receipt id in the manifest is counted unreadable, not opened", async () => {
    const tmp = join(dir, "badid");
    cpSync(EVID, tmp, { recursive: true });
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify({ proofs: [{ receipt_id: "../../etc/passwd", sha256: "0".repeat(64) }] }));
    expect((await restoreLedgerEvidence(tmp)).unreadable).toBe(1);
  });
  it("an id that would escape the evidence directory is never opened (synthetic traversal)", async () => {
    const sub = join(dir, "sub");
    cpSync(EVID, sub, { recursive: true });
    const outside = Buffer.from("outside");
    writeFileSync(join(dir, "outside.bin"), outside);
    writeFileSync(join(sub, "manifest.json"), JSON.stringify({ proofs: [{ receipt_id: "../outside", sha256: sha256Hex(outside) }] }));
    const c = await restoreLedgerEvidence(sub);
    expect(c).toMatchObject({ unreadable: 1, no_row: 0, mismatch: 0 });
  });
});
