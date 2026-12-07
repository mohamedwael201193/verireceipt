import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-risk-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, extractSdnCryptoAddresses, riskLevel } from "../src/handlers/transactionRisk";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
// Real mainnet RPC bodies retrieved 2026-11-23 (shared with crypto-transfer).
const txResult = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-tx.json"), "utf8"));
const receiptResult = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-receipt.json"), "utf8"));
const TX_HASH = String(txResult.hash).toLowerCase();
const T_FROM = "0xc917c3fa468f2c4b9c84c72caa46420eb9825249"; // the fixture tx sender
// Synthetic-labelled SDN excerpt carrying T_FROM as a Digital Currency Address.
const sdnWith = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
const sdnWithout = sdnWith.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");
function rpcBody(result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, result });
}
// Brief 21: a bare hash is probed once per chain (ethereum, base, arbitrum, optimism,
// polygon). These stubs answer on the ethereum RPCs only; every other chain's probe
// answers a clean null, exactly as a chain that does not hold the transaction would.
const ETH_HOSTS = ["gateway.tenderly.co", "eth.drpc.org", "rpc.mevblocker.io"];
const isEthRpc = (u: string) => ETH_HOSTS.some((h) => u.includes(h));
const notThisChain = () => new Response(rpcBody(null), { status: 200 });
type Opts = { sdn?: string | "ERR"; rpc?: "ok" | "down" | "notfound" };
function stub(opts: Opts = {}): void {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
    if (u.includes("ofac.treas.gov")) {
      if (opts.sdn === "ERR") throw new Error("sdn outage");
      return new Response(opts.sdn ?? sdnWithout, { status: 200 });
    }
    if (opts.rpc === "down") throw new Error("rpc outage");
    const method = JSON.parse(String(init?.body ?? "{}")).method;
    if (opts.rpc === "notfound") return new Response(rpcBody(null), { status: 200 });
    if (!isEthRpc(u)) return notThisChain();
    return new Response(rpcBody(method === "eth_getTransactionReceipt" ? receiptResult : txResult), { status: 200 });
  });
}
describe("TRANSACTION_RISK_GENERAL", () => {
  it("a missing transaction is answered, not refused: 200 naming the field, and a bad hash is unassessed", async () => {
    // A 400 counts to the node as an empty answer, so a missing field is a 200
    // that says which field was missing and which names we accept.
    const body = await handleTransactionRisk({});
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.missing_field).toBe("transaction");
    expect(body.measured).toBe(false);
    expect((await handleTransactionRisk({transaction:"1234"})).risk_level).toBeNull();
  });
  it("extracts only Digital Currency Address entries from the SDN text", () => {
    const addrs = extractSdnCryptoAddresses(sdnWith);
    expect(addrs).toContain(T_FROM);
    expect(addrs).toHaveLength(2);
  });
  it("a clean tx is LOW with the heuristic disclaimer, never a safety claim", async () => {
    stub();
    const result = await handleTransactionRisk({ transaction: TX_HASH });
    expect(result.risk_level).toBe("LOW");
    expect(result.risk_score).toBe(0);
    const ans = String(result.answer);
    expect(ans).toContain("LOW means no listed signal raised this transaction above LOW");
    expect(ans).toContain("not a claim that the transaction is safe");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("TRANSACTION_RISK_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const ev = String(stored.evidence);
    expect(ev).toContain("heuristic_notice");
    expect(ev).toContain("located by sequential single-probe scan over 5 EVM chains");
    expect(ev).toContain('"chain":"ethereum"');
  });
  it("an SDN-listed counterparty is CRITICAL 1.0 with the list named as ground truth", async () => {
    stub({ sdn: sdnWith });
    const result = await handleTransactionRisk({ transaction: TX_HASH });
    expect(result.risk_level).toBe("CRITICAL");
    expect(result.risk_score).toBe(1);
    const sigs = (result.signals as string[]).join(" ");
    expect(sigs).toContain("SANCTIONED_COUNTERPARTY");
    expect(sigs).toContain("OFAC SDN");
    expect(String(result.answer)).toContain("CRITICAL");
  });
  it("the sanctions leg down fails closed, never a grade without screening", async () => {
    stub({ sdn: "ERR" });
    // An unscreened risk grade is never served, and it is also never a 5xx: the answer says the screening leg
    // failed and grades nothing.
    expect(await handleTransactionRisk({ transaction: TX_HASH })).toMatchObject({ risk_level: null, measured: false, reason_code: "SANCTIONS_UNAVAILABLE" });
  });
  it("an RPC outage is a limitation answer and an unknown hash is an unassessed refusal, not a LOW grade", async () => {
    stub({ rpc: "down" });
    const outage = (await handleTransactionRisk({ transaction: TX_HASH })) as Record<string, any>;
    expect(outage.risk_level).toBeNull();
    expect(outage.risk_score).toBeNull();
    expect(outage.found).toBeNull();
    expect(outage.measured).toBe(false);
    expect(outage.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(String(outage.answer)).toContain("No chain answered");
    vi.unstubAllGlobals();
    stub({ rpc: "notfound" });
    const out = (await handleTransactionRisk({ transaction: TX_HASH })) as Record<string, any>;
    expect(out.found).toBe(false);
    // Rewritten 2026-12-07: an unknown hash used to be graded LOW/0.2 here. A risk verdict on a transaction we never
    // located is the same defect class as asserting a quorum that never ran, so both graded fields are now null.
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.verdict).toBe("unverified");
  });
  it("risk levels follow the published rubric", () => {
    expect(riskLevel(0)).toBe("LOW");
    expect(riskLevel(0.3)).toBe("MEDIUM");
    expect(riskLevel(0.5)).toBe("HIGH");
    expect(riskLevel(1)).toBe("CRITICAL");
  });
  it("GET /v1/transaction-risk is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/transaction-risk" })).toBe(true);
    await app.close();
  });
});

describe("transaction-risk follow-ups (reviewer)", () => {
  it("heuristic-only combinations are capped at 0.4 MEDIUM, never HIGH", async () => {
    // Reverted (+0.3) contract creation (+0.1) carrying 200 ETH (+0.1)
    // sums to 0.5 by raw weights but must cap at 0.4.
    const bigCreationTx = { ...txResult, to: null, value: "0xad78ebc5ac6200000" }; // 200 ETH
    const revertedReceipt = { ...receiptResult, status: "0x0", logs: [] };
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      if (!isEthRpc(u)) return notThisChain();
      const method = JSON.parse(String(init?.body ?? "{}")).method;
      return new Response(rpcBody(method === "eth_getTransactionReceipt" ? revertedReceipt : bigCreationTx), { status: 200 });
    });
    const result = await handleTransactionRisk({ transaction: TX_HASH });
    expect(result.risk_score).toBe(0.4);
    expect(result.risk_level).toBe("MEDIUM");
  });
  it("legacy root before fork means effective success; a receipt with neither status nor root is never read as success", async () => {
    const byzantine = { ...receiptResult, blockNumber: "0xb443" };
    delete (byzantine as Record<string, unknown>).status;
    (byzantine as Record<string, unknown>).root = "0x" + "ab".repeat(32);
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      if (!isEthRpc(u)) return notThisChain();
      const method = JSON.parse(String(init?.body ?? "{}")).method;
      return new Response(rpcBody(method === "eth_getTransactionReceipt" ? byzantine : {...txResult,blockNumber:byzantine.blockNumber}), { status: 200 });
    });
    const ok = await handleTransactionRisk({ transaction: TX_HASH });
    expect(ok.risk_level).toBe("LOW"); // root present: NOT flagged reverted
    vi.unstubAllGlobals();
    const noRoot = { ...receiptResult };
    delete (noRoot as Record<string, unknown>).status;
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      if (!isEthRpc(u)) return notThisChain();
      const method = JSON.parse(String(init?.body ?? "{}")).method;
      return new Response(rpcBody(method === "eth_getTransactionReceipt" ? noRoot : txResult), { status: 200 });
    });
    // Updated with the quorum-limitation fix: a receipt the quorum will not read is a limitation answer now, not a
    // refusal. The intent is unchanged - nothing is called success - but it leaves as 200 with nothing graded and the
    // quorum's own code carried through, because a non-2xx here scores nothing at the node.
    const unreadable = (await handleTransactionRisk({ transaction: TX_HASH })) as Record<string, any>;
    expect(unreadable.measured).toBe(false);
    expect(unreadable.reason_code).toBe("RPC_QUORUM_DISAGREEMENT");
    expect(unreadable.risk_level).toBeNull();
    expect(unreadable.risk_score).toBeNull();
  });

  // A1 (2026-12-07): the graded sentence states what this call measured - chain, block, value, logs, the screening
  // result, the recorded probe set and the quorum chain - and it stays true when a signal fires. The probe list is
  // read back out of the stored evidence, so a constant written into the sentence would fail this test.
  it("the graded answer names the measured numbers and the recorded probe set", async () => {
    stub();
    const result = await handleTransactionRisk({ transaction: TX_HASH });
    expect(result.risk_level).toBe("LOW");
    const receipt = result.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const ev = JSON.parse(stored.evidence.toString()) as { probe_bodies: Record<string, unknown> };
    const recordedProbes = Object.keys(ev.probe_bodies).join(", ");
    expect(recordedProbes.length).toBeGreaterThan(0);
    const logs = (receiptResult.logs as unknown[] | undefined) ?? [];
    const expected =
      `Transaction ${TX_HASH} on Ethereum is LOW risk: found on ethereum at block ${Number(BigInt(txResult.blockNumber))}, ` +
      `value ${BigInt(String(txResult.value)).toString()} wei, ${logs.length} logs emitted, and neither party on the OFAC SDN list\\. ` +
      `Located by one probe per chain across ${recordedProbes}, then graded on a 2-of-N quorum on ethereum at \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z\\. ` +
      `LOW means no listed signal raised this transaction above LOW; it is not a claim that the transaction is safe\\.`;
    expect(String(result.answer)).toMatch(new RegExp(`^${expected}$`));
  });

  it("the sanctions clause states the finding when the screening fires, and the verdict clause names the signal", async () => {
    stub({ sdn: sdnWith });
    const result = await handleTransactionRisk({ transaction: TX_HASH });
    expect(result.risk_level).toBe("CRITICAL");
    const ans = String(result.answer);
    expect(ans).toContain("is CRITICAL risk");
    expect(ans).toContain(`the sender ${T_FROM} appears verbatim in the OFAC SDN digital-currency address list`);
    expect(ans).toContain("The verdict rests on SANCTIONED_COUNTERPARTY");
    expect(ans).not.toContain("neither party on the OFAC SDN list");
    expect(ans).toContain("not a claim that the transaction is safe");
  });

  // The five fields the graded sentence names, and the response shape miner.yaml declares for this intent. miner.yaml
  // declares no response field list for /v1/transaction-risk, only the endpoint, its intent and its required param,
  // so the declared shape that a body must satisfy is the global signal_mapping: confidence, answer, source.
  it("the body satisfies what miner.yaml declares for this intent, with the sentence's own values as fields", async () => {
    stub();
    const out = (await handleTransactionRisk({ transaction: TX_HASH })) as Record<string, any>;
    const yamlText = readFileSync(join(__dirname, "../miner.yaml"), "utf8");
    const declared = (key: string) => yamlText.match(new RegExp(`${key}:\\s*(\\w+)`))?.[1];
    expect(declared("confidence_field")).toBe("confidence");
    expect(declared("label_field")).toBe("answer");
    expect(declared("reason_field")).toBe("source");
    expect(typeof out.confidence).toBe("number");
    expect(typeof out.answer).toBe("string");
    expect(typeof out.source).toBe("string");
    expect(yamlText).toContain("path: /v1/transaction-risk");
    expect(out.receipt.intent).toBe("TRANSACTION_RISK_GENERAL");
    // The fields the sentence names, typed, all read from evidence this call already holds.
    expect(out.found_chain).toBe("ethereum");
    expect(out.block_number).toBe(Number(BigInt(txResult.blockNumber)));
    expect(out.value_wei).toBe(BigInt(String(txResult.value)).toString());
    expect(out.log_count).toBe(((receiptResult.logs as unknown[] | undefined) ?? []).length);
    expect(out.sanctioned_counterparty).toBeNull();
    // And the sentence states exactly those values, so the two cannot drift apart.
    const ans = String(out.answer);
    expect(ans).toContain(`found on ${out.found_chain} at block ${out.block_number}`);
    expect(ans).toContain(`value ${out.value_wei} wei`);
    expect(ans).toContain(`${out.log_count} logs emitted`);
  });

  // The branches where a listed signal fires and the verdict still lands LOW. The old closing clause ("LOW means no
  // listed signal fired") was false in both, in the same sentence that listed the signal.
  const stubBody = (tx: Record<string, unknown>, rc: Record<string, unknown>) => {
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      if (!isEthRpc(u)) return notThisChain();
      const method = JSON.parse(String(init?.body ?? "{}")).method;
      return new Response(rpcBody(method === "eth_getTransactionReceipt" ? rc : tx), { status: 200 });
    });
  };

  it.each([
    ["contract creation", { to: null }, "CONTRACT_CREATION"],
    ["a 100 ETH transfer", { value: "0x" + (200n * 10n ** 18n).toString(16) }, "LARGE_VALUE"],
  ])("a listed signal under a LOW verdict is stated honestly: %s", async (_label, patch, signal) => {
    stubBody({ ...txResult, ...patch }, receiptResult);
    const out = (await handleTransactionRisk({ transaction: TX_HASH })) as Record<string, any>;
    expect(out.risk_level).toBe("LOW");
    const ans = String(out.answer);
    expect(out.signals.join(" ")).toContain(signal);
    expect(ans).toContain(signal);
    expect(ans).not.toContain("no listed signal fired");
    expect(ans).toContain("did not raise this transaction above LOW");
    expect(ans).toContain("it is not a claim that the transaction is safe");
  });
});

it('null-vs-found receipt recovery preserves actual risk and all attempts in stored evidence',async()=>{
 const calls=new Map<string,number>();vi.stubGlobal('fetch',async(u:unknown,init?:RequestInit)=>{
  const url=String(u);if(url.includes('ofac.treas.gov'))return new Response(sdnWithout);if(!isEthRpc(url))return notThisChain();
  const method=JSON.parse(String(init?.body)).method;if(method!=='eth_getTransactionReceipt')return new Response(rpcBody(txResult));
  calls.set(url,(calls.get(url)??0)+1);return new Response(rpcBody(url.includes('mevblocker')?null:receiptResult));
 });
 const out=await handleTransactionRisk({transaction:TX_HASH});expect(out.risk_level).toBe('LOW');expect([...calls.values()]).toEqual([2,2,2]);
 const stored=await getReceiptEvidence((out.receipt as any).receipt_id),ev=JSON.parse(stored.evidence!.toString());expect(Object.keys(ev.raw_bodies.receipt)).toHaveLength(6);expect(ev.receipt_quorum_policy).toContain('1100ms');expect(sha256Hex(stored.evidence!)).toBe((out.receipt as any).raw_response_sha256);
});
it('RPC error envelopes never masquerade as null not-found quorum',async()=>{
 vi.stubGlobal('fetch',async(u:unknown)=>new Response(String(u).includes('ofac.treas.gov')?sdnWithout:JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32029,message:'synthetic rate limit'}})));
 const out=(await handleTransactionRisk({transaction:TX_HASH})) as Record<string,any>;
 // A rate-limit envelope is unknown, never a null result: no negative, no grade, the limitation named.
 expect(out.found).toBeNull();expect(out.risk_level).toBeNull();expect(out.risk_score).toBeNull();
 expect(out.measured).toBe(false);expect(out.reason_code).toBe('RPC_PROBE_INCOMPLETE');
 expect(String(out.answer)).not.toContain('every probe answered cleanly');
 expect(String(out.answer)).toContain('absence from the probed chains is not established');
});

it.each(['','<html>unavailable</html>','transaction data unavailable','"123","entity","no currency addresses"'])('200invalid corpus never means sanctions clear: %s',async body=>{stub({sdn:body});expect(await handleTransactionRisk({transaction:TX_HASH})).toMatchObject({risk_level:null,measured:false,reason_code:'SANCTIONS_UNAVAILABLE'});});
it.each(['blockHash','blockNumber'])('cross-binds independent tx/receipt quorum %s',async field=>{stub();const base=fetch;vi.stubGlobal('fetch',async(u:unknown,o:any)=>{const method=o?.body?JSON.parse(String(o.body)).method:null;if(method==='eth_getTransactionReceipt'){const r=structuredClone(receiptResult);r[field]=field==='blockHash'?'0x'+'a'.repeat(64):'0x123';return new Response(rpcBody(r));}return base(u as string,o);});const out=(await handleTransactionRisk({transaction:TX_HASH})) as Record<string,any>;expect(out.measured).toBe(false);expect(out.reason_code).toBe('TX_RECEIPT_BLOCK_MISMATCH');expect(out.risk_level).toBeNull();});
it('oversized sanctions body refuses rather than grading LOW',async()=>{stub({sdn:sdnWithout+' '.repeat(12000001)});expect(await handleTransactionRisk({transaction:TX_HASH})).toMatchObject({risk_level:null,measured:false,reason_code:'SANCTIONS_UNAVAILABLE'});});
it('sanctions hard deadline covers a source ignoring abort',async()=>{vi.useFakeTimers();try{vi.stubGlobal('fetch',()=>new Promise(()=>{}));const p=handleTransactionRisk({transaction:TX_HASH}).then(x=>x,e=>e);await vi.advanceTimersByTimeAsync(15101);expect(await p).toMatchObject({reason_code:'REQUEST_BUDGET_EXCEEDED',risk_level:null});}finally{vi.useRealTimers();}});

it('follows exactly the verified government publication host without retaining signed URL',async()=>{stub();const base=fetch,seen:string[]=[];vi.stubGlobal('fetch',async(u:unknown,o:any)=>{const url=String(u);seen.push(url);if(url.includes('ofac.treas.gov')){expect(o.redirect).toBe('manual');return new Response('',{status:302,headers:{location:'https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/control/SDN.CSV?signature=CONTROL_ONLY'}});}if(url.includes('amazonaws.com')){expect(o.redirect).toBe('error');return new Response(sdnWithout);}return base(u as string,o);});const out=await handleTransactionRisk({transaction:TX_HASH});expect(out.risk_level).toBe('LOW');const stored=await getReceiptEvidence((out.receipt as any).receipt_id);expect(stored.evidence!.toString()).not.toContain('CONTROL_ONLY');expect(JSON.stringify(out)).not.toContain('CONTROL_ONLY');expect(seen.some(s=>s.includes('amazonaws.com'))).toBe(true);});
it.each(['https://evil.example/Published/SDN.CSV','http://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/x','https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/not-published/x'])('refuses unapproved sanctions redirect destination %s',async location=>{const f=vi.fn(async()=>new Response('',{status:302,headers:{location}}));vi.stubGlobal('fetch',f);expect(await handleTransactionRisk({transaction:TX_HASH})).toMatchObject({measured:false,reason_code:'SANCTIONS_UNAVAILABLE'});expect(f).toHaveBeenCalledTimes(1);});
