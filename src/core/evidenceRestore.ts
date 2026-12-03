// Boot-time restore of hash-verified receipt evidence.
//
// Evidence blobs are pruned oldest-first when the retention budget fills
// (see db.pruneEvidence); the receipt row and its sha256 stay. For the public
// ledger receipts the exact bytes are kept in docs/proofs/ledger-evidence and
// put back here. A blob is restored only when its bytes hash to BOTH the
// manifest digest and the stored row's raw_response_sha256, only on a row that
// already exists, and only into an empty blob. Nothing is ever overwritten or
// created. Failures are swallowed: this must never stop the server booting.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RECEIPT_ID_RE, sha256Hex } from "./receipt";
import { restoreEvidenceBlob } from "./storage";

export interface RestoreCounts {
  restored: number;
  present: number;
  no_row: number;
  mismatch: number;
  unreadable: number;
}

const MAX_ENTRIES = 64;
const MAX_BYTES = 2 * 1024 * 1024;

export function ledgerEvidenceDir(): string | null {
  for (const base of [process.cwd(), resolve(__dirname, "..", "..")]) {
    const dir = join(base, "docs", "proofs", "ledger-evidence");
    if (existsSync(join(dir, "manifest.json"))) return dir;
  }
  return null;
}

export async function restoreLedgerEvidence(dir: string | null = ledgerEvidenceDir()): Promise<RestoreCounts> {
  const counts: RestoreCounts = { restored: 0, present: 0, no_row: 0, mismatch: 0, unreadable: 0 };
  try {
    if (dir === null) return counts;
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { proofs?: unknown };
    const entries = Array.isArray(manifest.proofs) ? manifest.proofs.slice(0, MAX_ENTRIES) : [];
    for (const e of entries as Array<Record<string, unknown>>) {
      try {
        const id = e.receipt_id;
        const digest = e.sha256;
        if (typeof id !== "string" || !RECEIPT_ID_RE.test(id) || typeof digest !== "string") { counts.unreadable++; continue; }
        const bytes = readFileSync(join(dir, `${id}.bin`));
        if (bytes.length > MAX_BYTES || sha256Hex(bytes) !== digest) { counts.mismatch++; continue; }
        counts[await restoreEvidenceBlob(id, bytes)]++;
      } catch {
        counts.unreadable++;
      }
    }
  } catch {
    counts.unreadable++;
  }
  console.info(JSON.stringify({ event: "evidence_restore", ...counts }));
  return counts;
}
