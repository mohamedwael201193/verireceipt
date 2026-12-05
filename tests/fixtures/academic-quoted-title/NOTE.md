# Provenance

- `question-epoch119.txt` — the `query` field of the real ACADEMIC_SEARCH_GENERAL receipt from epoch 119
  (request 2026-12-05 01:42 EET, receipt `rcpt_5J9IXZM3LDDRCML5VLOT4KXZDX`), copied verbatim. Not synthetic.
- `crossref-title-20261205.json` — live Crossref capture, `GET https://api.crossref.org/works?query.bibliographic=<the quoted title>&rows=3`,
  retrieved 2026-12-05 with the project User-Agent. Body stored unedited.

The question is real and the capture is real; together they reproduce the epoch-119 wrong answer:
the whole 256-byte sentence was searched, the title's own word "New" switched the search to a
recent-publication window, and the recent filter returned unrelated list-page records.
