// The rule: never refuse a request when a usable parameter can be derived from the text that was
// supplied. Each case below asserts the derivation itself, and each derivation is also asserted to
// return null when the text carries nothing usable, because a null keeps the caller's existing
// refusal exactly as it was.
import { describe, expect, it } from "vitest";
import { isQuestionText, longestPhraseMatches, stripQuestionScaffolding } from "../src/core/deriveFromText";
import { deriveCompanyFromText } from "../src/handlers/companyFromText";
import { deriveTokenFromText } from "../src/handlers/tokenFromText";
import { derivePairFromText } from "../src/handlers/routePairFromText";
import { normalizeIndicator } from "../src/handlers/macroEconomic";
import { parsePair } from "../src/handlers/optimalRoute";

describe("the text helpers", () => {
  it("reads a question as a question and a bare value as a value", () => {
    expect(isQuestionText("What is the total supply of USDC?")).toBe(true);
    expect(isQuestionText("Tell me the registration number of Acme Ltd")).toBe(true);
    expect(isQuestionText("USDC")).toBe(false);
    expect(isQuestionText("USDC on ethereum")).toBe(false);
    expect(isQuestionText("ETH/USDC")).toBe(false);
  });
  it("strips the question scaffolding and nothing else", () => {
    expect(stripQuestionScaffolding("What is the registration number of Acme Ltd?")).toBe("the registration number of Acme Ltd");
    expect(stripQuestionScaffolding("Acme Ltd")).toBe("Acme Ltd");
  });
  it("finds the longest phrase at a position, so a longer alias beats a shorter one inside it", () => {
    const spans = longestPhraseMatches("What is the latest US CPI inflation rate?", ["cpi", "cpi inflation", "inflation", "inflation rate"]);
    expect(spans.map((s) => s.text)).toEqual(["inflation rate"]);
  });
});

describe("a company read out of a question", () => {
  it("takes the name out of the sentence", () => {
    expect(deriveCompanyFromText("What is the registration number of Acme Ltd?")).toEqual({ company: "Acme Ltd", jurisdiction: null });
    expect(deriveCompanyFromText("What is the legal name and registration number of Siemens AG?")).toEqual({ company: "Siemens AG", jurisdiction: null });
  });
  it("takes the jurisdiction out of the sentence when it names one", () => {
    expect(deriveCompanyFromText("Who is registered as Siemens AG in Germany?")).toEqual({ company: "Siemens AG", jurisdiction: "DE" });
    expect(deriveCompanyFromText("What is the registration number of Acme Ltd in the UK?")).toEqual({ company: "Acme Ltd", jurisdiction: "GB" });
  });
  it("leaves a typed name exactly as it was", () => {
    expect(deriveCompanyFromText("Acme Ltd")).toBeNull();
    expect(deriveCompanyFromText("Circle Internet Financial, LLC")).toBeNull();
  });
  it("returns nothing when the sentence names no company", () => {
    expect(deriveCompanyFromText("What is the registration number?")).toBeNull();
    expect(deriveCompanyFromText("What is the registration number of the company?")).toBeNull();
  });
});

describe("a token read out of a question", () => {
  it("reads the symbol and the chain the text names", () => {
    expect(deriveTokenFromText("What is the total supply of USDC?")).toEqual({ symbol: "USDC", chain: null });
    expect(deriveTokenFromText("What is the total supply of USDC on polygon?")).toEqual({ symbol: "USDC", chain: "polygon" });
  });
  it("reads a 0x address outright", () => {
    expect(deriveTokenFromText("What is the total supply of 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48?")).toEqual({
      symbol: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", chain: null,
    });
  });
  it("leaves a typed token exactly as it was", () => {
    expect(deriveTokenFromText("USDC")).toBeNull();
    expect(deriveTokenFromText("USDC on ethereum")).toBeNull();
  });
  it("returns nothing when the text names no token, or two that disagree", () => {
    expect(deriveTokenFromText("What is the total supply?")).toBeNull();
    expect(deriveTokenFromText("What is the total supply of AAAA?")).toBeNull();
    expect(deriveTokenFromText("Compare the supply of USDC and DAI?")).toBeNull();
  });
});

describe("a pair read out of a question", () => {
  it("reads the pair and it resolves in the verified registry", () => {
    const derived = derivePairFromText("What is the best route to swap 10 ETH for USDC?");
    expect(derived).toBe("ETH/USDC");
    expect(parsePair(derived!)).not.toBeNull();
  });
  it("never puts an amount on the sell side", () => {
    expect(derivePairFromText("swap 10 ETH for USDC")).toBe("ETH/USDC");
    expect(derivePairFromText("convert 250 DAI to USDC")).toBe("DAI/USDC");
  });
  it("leaves a typed pair exactly as it was", () => {
    expect(derivePairFromText("ETH/USDC")).toBeNull();
    expect(derivePairFromText("1 ETH to USDC")).toBeNull();
  });
  it("returns nothing when the text names no pair", () => {
    expect(derivePairFromText("What is the best route?")).toBeNull();
    expect(derivePairFromText("swap 10 ETH")).toBeNull();
  });
});

describe("an indicator read out of a question", () => {
  it("reads the indicator the question names", () => {
    expect(normalizeIndicator("What is the latest US CPI inflation rate?")).toBe("inflation");
    expect(normalizeIndicator("what is the unemployment rate in Egypt")).toBe("unemployment rate");
    expect(normalizeIndicator("What is the GDP growth rate?")).toBe("gdp growth");
  });
  it("keeps every typed indicator exactly as it was", () => {
    expect(normalizeIndicator("inflation")).toBe("inflation");
    expect(normalizeIndicator("unemployment rate")).toBe("unemployment rate");
    expect(normalizeIndicator("gdp per capita")).toBe("gdp per capita");
  });
  it("refuses a sentence that names two different measures", () => {
    expect(normalizeIndicator("What is the inflation and GDP growth rate?")).toBeNull();
    expect(normalizeIndicator("What is the weather in Cairo?")).toBeNull();
  });
});
