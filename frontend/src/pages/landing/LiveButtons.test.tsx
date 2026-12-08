// The four live buttons must show three things per press - the answer, the
// miner's receipt id, and this browser's read time - and a failed call must
// say it failed instead of sitting on "Reading…".
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getTx: vi.fn(),
  getFilings: vi.fn(),
  getTvl: vi.fn(),
  getValidator: vi.fn(),
}));
vi.mock("../../lib/api", () => api);

import { LiveButtons } from "./LiveButtons";

const RECEIPT = {
  receipt_id: "rcpt-live-test",
  upstream_url: "https://example.com/upstream",
  raw_response_sha256: "a".repeat(64),
  fetched_at: "2026-12-08T00:00:00Z",
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("live buttons", () => {
  it("renders one button per keyless question", () => {
    render(<LiveButtons />);
    for (const label of [
      "Is this transaction confirmed?",
      "How many SEC filings does AAPL have?",
      "What is aave-v3's TVL?",
      "What is validator 1's effective balance?",
    ]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.getAllByText("not asked yet")).toHaveLength(4);
  });

  it("prints the answer, the receipt id and a measured read time", async () => {
    api.getTx.mockResolvedValue({
      tx_hash: "0xafdb",
      status: "confirmed",
      from: null,
      to: null,
      block_number: 26454869,
      value_eth: "0",
      receipt: RECEIPT,
    });
    render(<LiveButtons />);
    fireEvent.click(screen.getByRole("button", { name: "Is this transaction confirmed?" }));
    await waitFor(() => {
      expect(screen.getByText(/confirmed · block 26454869/)).toBeInTheDocument();
    });
    expect(screen.getByText(/rcpt-live-test · read in \d+ ms/)).toBeInTheDocument();
  });

  it("says a failed call failed, and does not keep reading", async () => {
    api.getTvl.mockRejectedValue(new Error("HTTP 503 from /v1/tvl"));
    render(<LiveButtons />);
    const btn = screen.getByRole("button", { name: "What is aave-v3's TVL?" });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByText(/failed after \d+ ms: HTTP 503 from \/v1\/tvl/)).toBeInTheDocument();
    });
    // The button goes back to its label: no spinner left behind.
    expect(screen.getByRole("button", { name: "What is aave-v3's TVL?" })).toBeEnabled();
  });
});
