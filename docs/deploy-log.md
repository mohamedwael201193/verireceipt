# Deploy log

One entry per deploy window, newest last. A window is the last quarter hour before an epoch boundary
(:42:25Z every three hours). One change per window, and the entry records what was wrong, what the
receipt showed, and what the same ask answers now, so the sequence accumulates rather than restating
a claim about quality.

The service is https://verireceipt.onrender.com. Receipts are at `/receipts/<id>` and
`/receipts/<id>/raw`.

---

## 2026-12-19 13:33:36Z, a7a2c1a: code-patch verification reads every page of check runs

**Deploy** `dep-dcj8eq0u01pc73bjht90`, started 13:32:23Z with 602 s to the 13:42:25Z boundary of
epoch 226, live 13:33:36Z, `main` fast-forwarded df51a8a..a7a2c1a at 13:34:04Z.

**Sha** `a7a2c1a347461f88c683b2e89fe02bb872d2221c`. Previous live `df51a8a303a1efe2e587f332c32600b2ecb7c703`.

**Change** `CODE_PATCH_VERIFY_GENERAL` now follows the pagination GitHub reports and reads every page
of check runs for a commit before it concludes. It then aggregates the latest run of each check name
on that commit. Five files: `src/handlers/codePatchVerify.ts`, two test files, two fixtures.

**What was wrong.** On 2026-12-18 at 14:08:49Z this ask was asked and answered wrong. Receipt
`rcpt_PSWT0I0WK3CGBM37WOBNUZFS02` recorded `conclusion failure` with `checks_found 100` for
`actions/checkout@f548e57e544e1ff5a4c46bf1e1b8685f8e4a348a`. The stored body says `total_count 105`
and carries 100 runs, 11 of them Dependabot failures, with no additional-pages field, because the
old code never asked for page two. The latest run of every check name on that commit is green. The
same bytes through the new code answer success.

The old answer's own text says "Coverage is paginated and incomplete within the three-call budget; no
all-green pass is asserted", and it concluded failure anyway. We told the caller the read was
incomplete and then emitted a verdict on it. `checks_found 100` against `total_count 105` is the same
fact, visible in the receipt's own fields.

**What the receipt showed.** The new receipt `rcpt_FJ5R9LUVKQZXZVDISEHH1L0518` stores the pages the
source served: `raw_bodies.check_runs` (100 runs, `total_count 105`) and
`raw_bodies.check_runs_additional_pages[0]` (5 runs, `page=2`), plus `commit_status` and `pull`. Its
`conclusion` is `success` and `checks_found` is 12. The stored page-two body is the same document as
`tests/fixtures/code-patch/check-runs-page2-f548e57e.json`: canonicalise both with `jq -S` and the
diff is empty, so the test runs on GitHub's own bytes rather than on our rendering of them. The old
receipt had no page two; this one does, which is the page that was missing when the wrong answer was
produced.

**What the same ask answers now.** `passed=true; conclusion=success; failing checks: none reported.
actions/checkout@f548e57e544e1ff5a4c46bf1e1b8685f8e4a348a: conclusion SUCCESS (checks passed). 12
check(s)/status(es)` with every name completed/success, and no incompleteness clause.

**Two defects, one fixed.** The old code fetched an incomplete set of check runs and concluded from
it. That is two separate faults. This deploy fixes the fetch. It does not fix the second one: a
verdict was asserted over a read the answer itself called incomplete. The parser was not wrong about
the bytes it had; it aggregated them correctly and then asserted anyway. The second fault stays open,
because a complete read would have hidden it.

**Gates.** `git merge-base --is-ancestor df51a8a a7a2c1a` exit 0; `tsc -p tsconfig.json --noEmit`
exit 0; 70 code-patch tests across three files, 0 failed; warm-up 6 consecutive 200s in 11 s; scored
smoke attempt 1 `http=200 rate_pct=5.014`; verify table `ALL CHECKS PASSED`, 0 FAIL.
