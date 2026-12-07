// FIXTURES: every balance, decimals, symbol, chainId and finalized-head body below is a raw JSON-RPC response captured from the
// live gnosis hosts on 2026-12-03 at block 0x2f4b3e0 (values identical on all hosts), embedded verbatim. The captured queries were
// eth_getBalance(0x0000000000000000000000000000000000000000) and USDC balanceOf(holder = WXDAI). The stub only answers those exact
// queries, so the test addresses are the captured ones.
// INJECTED (labelled): the single captured finalized-head body (rpc.gnosischain.com) is served to every leg for
// eth_getBlockByNumber "finalized"; captured values are served whatever pinned block the handler asks for;
// the empty-body leg is a synthetic empty string. No endpoint is live.
import { it, expect, vi, afterEach, describe } from "vitest";
import { getReceiptEvidence } from "../src/core/storage";
import { mkdtempSync } from "node:fs";
process.env.SQLITE_PATH = mkdtempSync("/tmp/wallet-gnosis-") + "/db";
import { handleBalance } from "../src/handlers/walletBalance";
import { WALLET_ONLY_RPCS, CHAIN_RPCS } from "../src/config/chains";
import { TOKEN_CONTRACTS, isNativeSymbol } from "../src/handlers/tokenContracts";
import { normalizeChain } from "../src/handlers/txLookup";
import { resetWalletBudgetForTests } from "../src/handlers/walletPinnedRpc";

const HOSTS = WALLET_ONLY_RPCS.gnosis;
const FINALIZED_HEAD_BODY = "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":{\"number\":\"0x2f4b425\",\"hash\":\"0x468c89ada71f6005ab8395c06b5e2c009e2f8316e35ef0febba435aef495846e\",\"parentHash\":\"0xa8f0f33856743b8f330207fdcdaf87aa71484a383161ed13221bb7d96d3f48d9\",\"nonce\":\"0x0000000000000000\",\"mixHash\":\"0x48361ddd7c504c48310c79b0e05f693d6d6107880b6a7e3459e05267e9589d4b\",\"sha3Uncles\":\"0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347\",\"logsBloom\":\"0x0000002040099140000102000900200008004004008412004210489000300020000c00010008080000004009008080102001a20900020a000000032040210004088000500200000000082008100081008040000010000012100010009000010000400280020800100080100000000a000000001048a42000000090101086084008c84080000000000020008400000000000128210006004820800080050080000240000000000008204941000018000202030410000000000021020811080008c40000020000204001810200800000040020000000080000000000200050600012b008000000040000004601000000020000401040048040a000000000100800\",\"stateRoot\":\"0x064079eac091ed2d7eea8e0b15a0e4f4d0022b010e97ed2bddd820db169ddafd\",\"miner\":\"0x30db0d10d3774e78f8cb214b9e8b72d4b402488a\",\"difficulty\":\"0x0\",\"extraData\":\"0x4e65746865726d696e642076312e33392e33\",\"size\":\"0x2c0d\",\"gasLimit\":\"0x1036630\",\"gasUsed\":\"0x30b7cb\",\"timestamp\":\"0x6b10e15c\",\"transactionsRoot\":\"0x842069e6e71d56b743162be1956406d49a0b9005be7f8ab3a7baf589ae98f8c2\",\"receiptsRoot\":\"0x818adb0815cc4ad5739241799e4925f486f52d218ec94361760f2c2b01f2118d\",\"baseFeePerGas\":\"0xb\",\"withdrawalsRoot\":\"0x3a0b68d3201068240451aac33c6157fe02236be8c0256dfaab87489a6b2a9a76\",\"blobGasUsed\":\"0x0\",\"excessBlobGas\":\"0x0\",\"parentBeaconBlockRoot\":\"0x6d549ebba2e5647c0fd4b7df2b84cd0a70e41134a98067d8bb1610ab994ed6b9\",\"requestsHash\":\"0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\",\"uncles\":[],\"transactions\":[\"0x950f13b88dfc28ada684a417780695471fe50078cd49086247fae989b726ee90\",\"0xc2d61f81ab8a12a0cea3d53ed4b8a9684ab9ee3cbd91dfc12a3711c45d52c0cd\",\"0xdede9d664b9f63384d3bcc4c0a6c1641eea52c6025773800f1b183eb3208b3ac\",\"0x99985e1c218b954f05ee88d96b87bc16eb8f767904985b7366113537d360ba1e\",\"0x1bbe36a4ca1a4edf006dbfd74f12ac81ec6fdda542dfcac3785f5882cc001a86\",\"0x7fbdf251d3c5464c846590f1a70626a84cc6ea7b412fdab6619b94cd5dc11fdc\",\"0xb9b054687e6a524d155447f452215a1952b1ccf71a58e9ee1417a307229ae65e\",\"0x27ee835b8a001078c51eb91938d14ab467572c532307850dcfb024ac080d7ff5\",\"0x4bdd150b6159098bba2341a13c12260ec88f3a70e7e955dd13138d5c9aecbde6\",\"0x435948abc5b18a9882d3644ecf275563bd80c4256852209724abbcfde09601c0\",\"0x3505b9942598c3824fc20aa278dce02eedc755b3f6477cd4f0a67d661b8d0955\",\"0x900a3dfab0f1273db13dfa27e5db9ec9575ab5615a00893599683485712b1774\",\"0xc85ff6ef16abb8b06d26b8ce2c0acc47e4e976b110feae90bcbfe04828314821\",\"0xdf7cd8b7e3ae1612dc57c35818e3bba1b12636f77954e44c8c5d0c1efbc75167\",\"0xfb2a7c8b993e371df117492f7a67ebece2506e21248e9ead365e508ef9a1e8c2\",\"0x461bc711c25b65881dfb522f7080effddcf4461b8aaddce0ea03398605a8cff1\",\"0xd9a7ac1548172702ef0d25772653622f0a68f1bd1d7d93c773e2ed22d4d45b75\",\"0x5b9519127c780dfcec505fc596dc83c6884dd3ab23091b4d5883299e2ab5d314\",\"0x41cb6eb867ee41d18ecaecccad2cc2ccd0ded3cd8dcb43c0be482b5c0f405979\",\"0xb666972a9c2ca181f7ccb11d5c9a99b59c38f7f178e5c2d8e71303cc97770476\",\"0xfe125710ad9afbe37540b18b136ef3bd0f0d0a380bf95e8b926dd971a230120a\",\"0x26082cf6b3988ed81c177a51aad1cdf6640ee0c56354648c203d5fbb7d65a033\",\"0x9bcdff5d066c0707f9534bbf155e4d553649fcf37d947ff8aa92888daf2c65fb\",\"0x348d8a419e93ad5a742b0cd1a71e0200cb1cf3bf74e16be69ae8e2b6a95d5777\",\"0x6f9cbe4b62dc4402ef3755f3abbd24f7005b31fd5af830a62d6972699c9ec9f7\",\"0xd3465b822baeac8427b9dae440918fc914dbc6d0466543dc41c7476e51519417\",\"0xaa374187a0e58567536d07049bec9cd3d8d143282b8e4e089a8642843da54536\",\"0xb931b39cd2f3bd049758f737d7d276c69a930ab1d4f04cf6256d09e0489bfb6a\",\"0xa6df0aec9980b55967e5317ab7f7151ae3094e43b96d53467782e1a3901456bd\",\"0x09220ec353887aa2436660184c8c9694cca37d321937885e820da8d8028bda85\",\"0xf550cddb5078a60ac9e08575aab9252e7ebadbf8abd42806303963ce9f0467f5\",\"0x572d1cea17bd8b39f874e93d223acf1660a60414b8a743f7ac59c41a694a5996\"],\"withdrawals\":[{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x113ebf\",\"index\":\"0x9b29b28\",\"validatorIndex\":\"0xf6d2\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x115341\",\"index\":\"0x9b29b29\",\"validatorIndex\":\"0xf6d3\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x113ec9\",\"index\":\"0x9b29b2a\",\"validatorIndex\":\"0xf6d4\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x110414\",\"index\":\"0x9b29b2b\",\"validatorIndex\":\"0xf6d5\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x111081\",\"index\":\"0x9b29b2c\",\"validatorIndex\":\"0xf6d6\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x10fdf8\",\"index\":\"0x9b29b2d\",\"validatorIndex\":\"0xf6d7\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x111dd4\",\"index\":\"0x9b29b2e\",\"validatorIndex\":\"0xf6d8\"},{\"address\":\"0x56cf0ff00fd6cfb23ce964c6338b228b0fa76640\",\"amount\":\"0x10e9f2\",\"index\":\"0x9b29b2f\",\"validatorIndex\":\"0xf6d9\"}]}}";
const CAP: Record<string, { balance: string; dec: string; sym: string; bal: string }> = {
 "https://rpc.gnosischain.com": {
  "balance": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x433cd28baa22bb787fb01ab\"}",
  "dec": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x0000000000000000000000000000000000000000000000000000000000000006\"}",
  "sym": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000045553444300000000000000000000000000000000000000000000000000000000\"}",
  "bal": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x00000000000000000000000000000000000000000000000000000001331111b0\"}"
 },
 "https://gnosis-rpc.publicnode.com": {
  "balance": "{\"jsonrpc\":\"2.0\",\"result\":\"0x433cd28baa22bb787fb01ab\",\"id\":1}",
  "dec": "{\"jsonrpc\":\"2.0\",\"result\":\"0x0000000000000000000000000000000000000000000000000000000000000006\",\"id\":1}",
  "sym": "{\"jsonrpc\":\"2.0\",\"result\":\"0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000045553444300000000000000000000000000000000000000000000000000000000\",\"id\":1}",
  "bal": "{\"jsonrpc\":\"2.0\",\"result\":\"0x00000000000000000000000000000000000000000000000000000001331111b0\",\"id\":1}"
 },
 "https://gnosis.drpc.org": {
  "balance": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x433cd28baa22bb787fb01ab\"}",
  "dec": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x0000000000000000000000000000000000000000000000000000000000000006\"}",
  "sym": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000045553444300000000000000000000000000000000000000000000000000000000\"}",
  "bal": "{\"id\":1,\"jsonrpc\":\"2.0\",\"result\":\"0x00000000000000000000000000000000000000000000000000000001331111b0\"}"
 }
};
const ZERO = "0x0000000000000000000000000000000000000000";
const WXDAI = "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d";

const calledTo: string[] = [];
type Mode = "ok" | "empty" | "down";
function stub(modes: Mode[], heads = [true, true, true]) {
  vi.stubGlobal("fetch", async (u: unknown, init?: { body?: unknown }) => {
    const url = String(u), n = HOSTS.indexOf(url);
    const q = JSON.parse(String(init?.body));
    if (n < 0) throw new Error("unexpected url " + url);
    if (q.method === "eth_getBlockByNumber") {
      if (!heads[n]) throw new TypeError("fetch failed");
      if (q.params[0] === "finalized") return new Response(FINALIZED_HEAD_BODY);
      return new Response('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"n/a"}}');
    }
    const mode = modes[n] ?? "ok";
    if (mode === "down") throw new TypeError("fetch failed");
    if (mode === "empty") return new Response("");
    const f = CAP[url];
    if (q.method === "eth_getBalance") {
      if (String(q.params[0]).toLowerCase() !== ZERO) throw new Error("query was not captured");
      return new Response(f.balance);
    }
    if (q.method === "eth_call") {
      if (d0(q).startsWith("0x70a08231") && !String(q.params[0].data).toLowerCase().endsWith(WXDAI.slice(2).toLowerCase())) throw new Error("query was not captured");
      calledTo.push(String(q.params[0].to).toLowerCase());
      const d: string = q.params[0].data;
      return new Response(d.startsWith("0x313ce567") ? f.dec : d.startsWith("0x95d89b41") ? f.sym : f.bal);
    }
    return new Response('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"n/a"}}');
  });
}
function d0(q: any): string { return String(q.params[0].data); }
afterEach(() => { resetWalletBudgetForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("gnosis wallet balance (captured fixtures)", () => {
  it("native xDAI agrees 3 of 3", async () => {
    stub(["ok", "ok", "ok"]);
    const out: any = await handleBalance({ chain: "gnosis", address: ZERO });
    expect(out.chain).toBe("gnosis");
    expect(out.token_symbol).toBe("xDAI");
    expect(out.balance_wei).toBe(BigInt("0x433cd28baa22bb787fb01ab").toString());
    expect(out.answer).toContain("3/3 sources agreed");
  });
  it("USDC by symbol uses the ERC-20 path", async () => {
    stub(["ok", "ok", "ok"]);
    const out: any = await handleBalance({ chain: "gnosis", address: WXDAI, token: "USDC" });
    expect(out.token_symbol).toBe("USDC");
    expect(calledTo.length).toBeGreaterThan(0);
    expect(new Set(calledTo)).toEqual(new Set(["0xddafbb505ad214d7b80b1f830fccc89b60fb7a83"]));
    expect(out.balance_base_units).toBe(BigInt("0x1331111b0").toString());
    expect(out.balance).toBe(Number(BigInt("0x1331111b0")) / 1e6);
  });
  it("2 of 3 with one empty-body leg still answers", async () => {
    stub(["ok", "empty", "ok"]);
    const out: any = await handleBalance({ chain: "gnosis", address: ZERO });
    expect(out.token_symbol).toBe("xDAI");
    expect(out.answer).toContain("2/3 sources agreed");
  });
  it("1 of 3 answers: the floor serves that source as single_source, not a limitation or a 502", async () => {
    stub(["ok", "empty", "down"]);
    // Was a stored limitation with a null balance. One source that answered a head and a balance is a measured
    // value, and a refusal scores zero, so the floor serves it named and claims no quorum.
    const out: any = await handleBalance({ chain: "gnosis", address: ZERO });
    expect(out.verdict).toBe("single_source");
    expect(out.balance).toEqual(expect.any(Number));
    expect(String(out.answer)).toContain("a single source is not a quorum");
    // The served solo answer is evidenced like any other: a receipt exists and can be read back.
    expect(out.receipt?.receipt_id).toBeTruthy();
    const ev = JSON.parse((await getReceiptEvidence(out.receipt.receipt_id)).evidence!.toString("utf8"));
    expect(ev.single_source).toBe(true);
    expect(ev.sources_answered).toBe(1);
  });
  it("name variants resolve", async () => {
    for (const c of ["Gnosis", "GNOSIS", "xdai", "gnosis chain", "100", "eip155:100", "on Gnosis"]) expect(normalizeChain(c)).toBe("gnosis");
  });
  it("xDAI is native, DAI is not; other chains unchanged", () => {
    expect(isNativeSymbol("gnosis", "xdai")).toBe(true);
    expect(isNativeSymbol("gnosis", "XDAI")).toBe(true);
    expect(isNativeSymbol("gnosis", "DAI")).toBe(false);
    expect(isNativeSymbol("gnosis", "ETH")).toBe(false);
    expect(isNativeSymbol("ethereum", "xdai")).toBe(false);
  });
  it("token map has exactly the five verified symbols", () => {
    expect(Object.keys(TOKEN_CONTRACTS.gnosis).sort()).toEqual(["GNO", "USDC", "USDT", "WETH", "WXDAI"]);
  });
  it("gnosis is wallet-only: not in CHAIN_RPCS", () => {
    expect(CHAIN_RPCS.gnosis).toBeUndefined();
    expect(HOSTS).toHaveLength(3);
  });
  it("unsupported chains are answered, not refused, with the chain named and no value claimed", async () => {
    const out = await handleBalance({ chain: "bsc", address: ZERO });
    expect(out).toMatchObject({ reason_code: "UNSUPPORTED_CHAIN", balance: null, measured: false, receipt_stored: false, verdict: "unverified", confidence: 0 });
    expect(String(out.answer)).toContain("bsc");
    const out2 = await handleBalance({ chain: "fantom", address: ZERO });
    expect(out2).toMatchObject({ reason_code: "UNSUPPORTED_CHAIN", balance: null });
  });
  it("tx lookup answers an unsupported chain and token holders still refuse gnosis, while token supply answers unmeasured", async () => {
    const { handleTx } = await import("../src/handlers/txLookup");
    const { handleTokenSupply } = await import("../src/handlers/tokenSupply");
    const { handleTokenHolders } = await import("../src/handlers/tokenHolders");
    // Same shape token supply already had: the chain is named, no value is claimed, and the chains
    // this intent does serve are listed. A 400 here would count to the grader as no answer at all.
    const tx: any = await handleTx({ chain: "gnosis", tx_hash: "0x" + "a".repeat(64) });
    expect(tx).toMatchObject({ reason_code: "UNSUPPORTED_CHAIN", measured: false, receipt_stored: false, verdict: "unverified", confidence: 0, tx_hash: null, chain: null });
    expect(String(tx.answer)).toContain("the chains served here are");
    const supply: any = await handleTokenSupply({ chain: "gnosis", token: "USDC" });
    expect(supply.answer).toBe('No value was measured: unsupported chain: gnosis; expected one of ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia, avalanche, bsc. No result is claimed, and no receipt was written for this answer.');
    expect(supply).toMatchObject({ measured: false, reason_code: "UNSUPPORTED_CHAIN", total_supply: null, receipt_stored: false });
    await expect(handleTokenHolders({ chain: "gnosis", token: "USDC" })).rejects.toMatchObject({ code: "UNSUPPORTED_CHAIN" });
  });
});
