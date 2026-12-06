#!/usr/bin/env python3
"""Score the 176 evaluation pairs with the pinned MiniCheck foundation.

Reproduces the Telegraph Evaluators discrimination measurement:
133 of 176 pairs win (75.6%), pooled over 11 intents.

Setup (once):
    python3 -m pip install onnxruntime tokenizers safetensors numpy
    mkdir -p model && cd model
    gh release download minicheck-deberta-v3-large-512-with-ref-v1-with-training-base \
        --repo telegraphprotocol/telegraph-foundation
    sha256sum -c SHA256SUMS        # every listed file must read OK

Score (resumable, so you can run it in slices):
    python3 score.py --pairs pairs-176.jsonl --model-dir model --out scores.jsonl
    python3 score.py --pairs pairs-176.jsonl --model-dir model --out scores.jsonl --end 60

Report:
    python3 score.py --report --pairs pairs-176.jsonl --out scores.jsonl

Input template, truncation and head wiring match how the node builds the
no-reference fallback and how the release ships:
    "### Task:\n<question>\n\n### Answer:\n<answer>"
truncated right to 512 tokens with the closing [SEP] kept, lora.scale = 0 and
every lora.* matrix zeroed (so the graph is the frozen foundation), fp32,
CPUExecutionProvider, one thread. Reward = the graph's single logit output.
A pair is a win when score(chosen) > score(rejected); exact ties are not wins.
"""
import argparse
import json
import os
import sys

MAX = 512
SEP = 2


def build(question, answer):
    return "### Task:\n%s\n\n### Answer:\n%s" % (question, answer)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pairs", default="pairs-176.jsonl")
    ap.add_argument("--model-dir", default="model")
    ap.add_argument("--out", default="scores.jsonl")
    ap.add_argument("--start", type=int, default=0)
    ap.add_argument("--end", type=int, default=None)
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()

    pairs = [json.loads(l) for l in open(a.pairs)]
    if a.end is None:
        a.end = len(pairs)

    if not a.report:
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer
        from safetensors.numpy import load_file

        d = a.model_dir
        for f in ("foundation.onnx", "foundation.onnx.data", "head.safetensors", "tokenizer.json"):
            if not os.path.exists(os.path.join(d, f)):
                sys.exit("missing %s in %s - see README setup" % (f, d))
        tok = Tokenizer.from_file(os.path.join(d, "tokenizer.json"))
        head = load_file(os.path.join(d, "head.safetensors"))
        so = ort.SessionOptions()
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        sess = ort.InferenceSession(os.path.join(d, "foundation.onnx"), so,
                                    providers=["CPUExecutionProvider"])
        base = {"lora.scale": np.zeros((1,), np.float32),
                "head.weight": head["head.weight"].astype(np.float32),
                "head.bias": head["head.bias"].astype(np.float32)}
        for i in sess.get_inputs():
            if i.name.startswith("lora.") and i.name != "lora.scale":
                base[i.name] = np.zeros([x if isinstance(x, int) else 1 for x in i.shape], np.float32)

        # The released tokenizer.json carries truncation at 512 tokens, so encode()
        # cuts long inputs silently and the result is exactly 512 ids. Measure the
        # untruncated length first so the flag below is truthful, then restore the
        # file's own truncation, so the ids scored are exactly the run's ids.
        def score(question, answer):
            text = build(question, answer)
            tok.no_truncation()                     # measure the input as written
            full = len(tok.encode(text).ids)
            tok.enable_truncation(max_length=MAX)   # then restore the file's own cut
            ids = tok.encode(text).ids
            trunc = full > MAX
            if trunc and len(ids) < MAX:      # only if the tokenizer did not cut it
                ids = ids[:MAX - 1] + [SEP]
            f = dict(base)
            f["input_ids"] = np.array([ids], np.int64)
            f["attention_mask"] = np.array([[1] * len(ids)], np.int64)
            return float(np.asarray(sess.run(["logits"], f)[0]).reshape(-1)[0]), len(ids), trunc

        done = set()
        if os.path.exists(a.out):
            for l in open(a.out):
                try:
                    done.add(json.loads(l)["pair_id"])
                except Exception:
                    pass
        with open(a.out, "a") as f:
            for p in pairs[a.start:a.end]:
                if p["pair_id"] in done:
                    continue
                sc, tc, trc = score(p["question"], p["chosen"])
                sr, tr_, trr = score(p["question"], p["rejected"])
                f.write(json.dumps({"pair_id": p["pair_id"], "intent": p["intent"], "set": p["set"],
                                    "split": p["split"], "mutation": p["mutation"],
                                    "score_chosen": sc, "score_rejected": sr,
                                    "tokens_chosen": tc, "tokens_rejected": tr_,
                                    "truncated_chosen": trc, "truncated_rejected": trr,
                                    "chars_chosen": len(p["chosen"]),
                                    "chars_rejected": len(p["rejected"])}) + "\n")
                f.flush()
                if not a.quiet:
                    print("%-46s %-34s chosen=%.4f rejected=%.4f" %
                          (p["pair_id"][:46], p["intent"][:34], sc, sr), flush=True)

    sc = {}
    for l in open(a.out):
        r = json.loads(l)
        sc[r["pair_id"]] = r
    from math import sqrt

    def wilson(k, n):
        if n == 0:
            return (float("nan"), float("nan"))
        p = k / n
        z = 1.96
        c = (p + z * z / (2 * n)) / (1 + z * z / n)
        h = z * sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
        return (c - h, c + h)

    rows = []
    for p in pairs:
        r = sc.get(p["pair_id"])
        if not r:
            continue
        rows.append((p, r, r["score_chosen"] > r["score_rejected"]))
    print("%-46s %4s %4s %8s   %s" % ("intent", "n", "win", "rate", "wilson95"))
    intents = []
    for p, r, _ in rows:
        if p["intent"] not in intents:
            intents.append(p["intent"])
    for it in intents:
        sub = [(p, r, w) for (p, r, w) in rows if p["intent"] == it]
        n = len(sub)
        k = sum(1 for _, _, w in sub if w)
        lo, hi = wilson(k, n)
        print("%-46s %4d %4d %7.1f%%   %.3f-%.3f" % (it, n, k, 100.0 * k / n, lo, hi))
    n = len(rows)
    k = sum(1 for _, _, w in rows if w)
    lo, hi = wilson(k, n)
    print("%-46s %4d %4d %7.1f%%   %.3f-%.3f" % ("POOLED", n, k, 100.0 * k / n, lo, hi))
    for sp in ("dev", "heldout"):
        sub = [(p, r, w) for (p, r, w) in rows if p["split"] == sp]
        if not sub:
            continue
        nn = len(sub)
        kk = sum(1 for _, _, w in sub if w)
        lo, hi = wilson(kk, nn)
        print("%-46s %4d %4d %7.1f%%   %.3f-%.3f" % ("split=" + sp, nn, kk, 100.0 * kk / nn, lo, hi))
    outside = [(p, r, w) for (p, r, w) in rows if p["split"] == "not-in-split"]
    if outside:
        print("outside the split: %d pairs (%s)" % (
            len(outside), ", ".join(sorted({p["intent"] for p, _, _ in outside}))))
    deltas = sorted(abs(r["score_chosen"] - r["score_rejected"]) for _, r, _ in rows)
    if deltas:
        m = len(deltas)
        med = deltas[m // 2] if m % 2 else 0.5 * (deltas[m // 2 - 1] + deltas[m // 2])
        print("median |delta| = %.4f   max |delta| = %.4f" % (med, deltas[-1]))
    print("pairs with an input cut at %d tokens: %d" % (MAX, sum(1 for _, r, _ in rows if r["truncated_chosen"] or r["truncated_rejected"])))


if __name__ == "__main__":
    main()
