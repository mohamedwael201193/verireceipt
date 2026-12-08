// Limits, plainly.
//
// A static block, deliberately not wired to any API: these are the numbers a
// careful reader needs before trusting the rest of the page, and they must not
// drift into whatever the last request happened to return. Each figure was
// read from the Telegraph registry by hand for epoch 140 and is dated in the
// footnote. If a number here goes stale it stays honestly stale, not silently
// refreshed into a claim.
const ROWS: { k: string; head: string; body: string }[] = [
  {
    k: "01",
    head: "Testnet only.",
    body: "Every bond, purchase and delivery on this site is Sepolia test USDC. Nothing here moves real money.",
  },
  {
    k: "02",
    head: "Coverage is partial.",
    body: "Epoch 140 scored us on 27 of the 59 intents we register. The other 32 did not earn a score for us that epoch.",
  },
  {
    k: "03",
    head: "Where we are near zero, the number is printed.",
    body: "Epoch 140: MINING_HASHPRICE_VERIFY_GENERAL 0.0000, EVENT_OUTCOME_RESOLUTION_GENERAL 0.0013, FINANCIAL_DATA_GENERAL 0.0017, SANCTIONS_SCREENING_MATCH_GENERAL 0.0039.",
  },
  {
    k: "04",
    head: "What a first place means.",
    body: "We ranked first on 5 intents and in the top five on 14 in epoch 140. That is a rank among the miners who submitted, not proof that the answer is right.",
  },
  {
    k: "05",
    head: "A receipt proves what a source returned.",
    body: "Byte for byte, it does not prove the source itself is correct, current or complete. Nothing here is financial, legal or safety advice.",
  },
];

// Long intent names break at their underscores, not inside a word: the
// underscore stays with the left part and a <wbr> gives the browser a place
// to wrap. Nothing invisible goes into the text, so a copy of the name is
// still the name.
function withBreaks(text: string) {
  return text.split(/(\s+)/).map((tok, i) => {
    if (!tok.includes("_")) return <span key={i}>{tok}</span>;
    const parts = tok.split("_");
    return (
      <span key={i}>
        {parts.map((p, j) => (
          <span key={j}>
            {p}
            {j < parts.length - 1 ? (
              <>
                _<wbr />
              </>
            ) : null}
          </span>
        ))}
      </span>
    );
  });
}

export function Limits() {
  return (
    <section id="limits" className="limits-wrap" aria-labelledby="limits-title" style={{ padding: "56px 0" }}>
      <div className="container">
        <div
          className="mono"
          style={{ fontSize: 11.5, color: "var(--muted)", letterSpacing: ".08em", marginBottom: 10 }}
        >
          // limits, plainly
        </div>
        <h2
          id="limits-title"
          style={{
            fontFamily: "var(--serif, inherit)",
            fontSize: "clamp(22px, 2.6vw, 32px)",
            lineHeight: 1.15,
            margin: "0 0 18px",
            color: "var(--text)",
            fontWeight: 400,
          }}
        >
          What this does not do
        </h2>
        <div style={{ display: "grid", gap: 0, borderTop: "1px solid var(--border)" }}>
          {ROWS.map((r) => (
            <div
              key={r.k}
              style={{
                display: "grid",
                gridTemplateColumns: "44px minmax(0,1fr)",
                gap: 16,
                padding: "14px 0",
                borderBottom: "1px solid var(--border)",
              }}
            >
              <div className="mono" style={{ fontSize: 11.5, color: "var(--muted)", paddingTop: 2 }}>
                {r.k}
              </div>
              <div style={{ fontSize: 14.5, lineHeight: 1.55, color: "var(--text)", overflowWrap: "break-word" }}>
                <span style={{ fontWeight: 600 }}>{r.head}</span> {withBreaks(r.body)}
              </div>
            </div>
          ))}
        </div>
        <div className="mono" style={{ fontSize: 11, color: "var(--muted)", marginTop: 12, lineHeight: 1.6 }}>
          Figures read from the Telegraph registry API for epoch 140 (last scored 2026-12-08T02:48:46Z),
          {" "}59 intents from the repo manifest. Testnet only.
        </div>
      </div>
    </section>
  );
}
