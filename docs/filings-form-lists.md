# Filings: how a slash-separated form list is read

Scope: the `form_type` / `form` value of `/v1/filings`. Added 2026-12-21.

## The incident

On 2026-12-20 an ask for `REGULATORY_FILING_MONITOR_GENERAL` carried
`form_type=10-K/10-Q/8-K` and was refused:

> 422 INVALID_FORM_TYPE: Form type "10-K/10-Q/8-K" is not a valid SEC EDGAR
> form (amendment suffix must be exactly "/A", got "/10-Q/8-K")

Three forms were asked for; the parser read the whole string as one form with
a bad amendment suffix. A miner error is worse than a weak answer: it produces
no answer at all.

## The rule

A `/` between forms is a list separator, and the trailing segment alone decides
whether the string is a list or an amendment, because `/A` is itself a real
EDGAR amendment suffix.

| Value | Read as |
| --- | --- |
| `10-K/10-Q/8-K` | three forms: 10-K, 10-Q, 8-K |
| `10-K / 10-Q / 8-K` | the same three (spaces around the slash are ignored) |
| `144/A`, `10-K/A`, `SC 13D/A` | one form, amended |
| `ATS-N/MA`, `C/A-W` | one form each — these are real EDGAR forms |
| `10-K/10-K` | one form, 10-K |
| `AG/ADR`, `10-K/XYZ`, `10-K/A/10-Q`, `10-K/10-Q/8-K/` | refused, as before |

Two guards make that safe:

1. **A value that is itself a known EDGAR form is never split.** `ATS-N/MA` and
   `C/A-W` are single forms, and `MA` is itself a form, so splitting first
   would read one form as a list of two.
2. **A slash that does not split into forms on every side is refused**, not
   guessed: `10-K/XYZ` is still a 422, and so is `10-K/A/10-Q`, because `A` on
   its own is not a form and the intent is genuinely ambiguous.

## What it does not change

The refusal path is untouched. An unparseable or unknown form is still a 422,
and nothing is inferred that the ask did not name: the union is exactly the
forms written in the value. The free-text entity path is also unchanged — a
free-text entity that glues two forms into one token still refuses.
