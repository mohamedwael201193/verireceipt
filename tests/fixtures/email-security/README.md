# Archived source fixtures

These are exact real public DNS-over-HTTPS responses, captured November 22, 2026. They are not runtime fallback data. Constructed negative transport tests live only in test code.

## dns-cloudflare-nodata-exact-accept.json

Source: https://cloudflare-dns.com/dns-query?name=www.iana.org&type=15

Captured: 2026-11-22T04:49:26.994385+00:00

SHA-256: `8735e16c7526b5da2f31ec30da29f071e622c3595f8fda8f186836e352e83355`

## dns-google-dnssec.json

Source: https://dns.google/resolve?name=dnssec-failed.org&type=A

Captured: 2026-11-22T04:48:57.897958+00:00

SHA-256: `8c87d65bf0204d88d786e2de0260d69f2cd3b52297120243d2b37d1c02c404d0`

## dns-google-nodata.json

Source: https://dns.google/resolve?name=www.iana.org&type=MX

Captured: 2026-11-22T04:48:57.896662+00:00

SHA-256: `6629439e2f72d98b30606819cb389fcf9ecf0151d8f8d0a07d286400943ac545`

## dns-google-reserved-invalid.json

Source: https://dns.google/resolve?name=verireceipt-probe.invalid&type=MX

Captured: 2026-11-22T04:49:27.068912+00:00

SHA-256: `6b6a386c3b9802b789d215bd5fb33484fcc56b26165377965493b96cf8edfcd8`

## dns-google-txt-cloudflare.json

Source: https://dns.google/resolve?name=cloudflare.com&type=TXT

Captured: 2026-12-31T10:06Z

Records: 30

SHA-256: `09e44413705527822f484cbd8c64539c1aa86d8885f9635c19a9b60434300f6b`

## dns-cloudflare-txt-cloudflare.json

Source: https://cloudflare-dns.com/dns-query?name=cloudflare.com&type=TXT

Captured: 2026-12-31T10:06Z

Records: 30

SHA-256: `964f73a8a7e24f61653f54ee8584ba2f088e6127b709b8051f7c3c3fd97fc6cd`

## dns-google-txt-adobe.json

Source: https://dns.google/resolve?name=adobe.com&type=TXT

Captured: 2026-12-31T10:06Z

Records: 76

SHA-256: `5063f9d0b1b1db068160cf652c43d991a5d62a9446af5d49737e8e6be0001555`

## dns-cloudflare-txt-adobe.json

Source: https://cloudflare-dns.com/dns-query?name=adobe.com&type=TXT

Captured: 2026-12-31T10:06Z

Records: 76

SHA-256: `938b3150a1c245bfcc3172f45a1ffebc3998b3a62b7e899fb8c0740539ba842d`

## dns-google-txt-cisco.json

Source: https://dns.google/resolve?name=cisco.com&type=TXT

Captured: 2026-12-31T10:06Z

Records: 91

SHA-256: `d41c8579f0fbb2b39e71689d960f45b143a9960189fb91d3ca88faa48941f400`

## dns-cloudflare-txt-cisco.json

Source: https://cloudflare-dns.com/dns-query?name=cisco.com&type=TXT

Captured: 2026-12-31T10:06Z

Records: 91

SHA-256: `5ddc43e7793b7ac2f4d51c33a2fb798c2ebba19c7d94a6247457afba81740ade`

## A cap test that turns red after a fixture refresh is the bound firing, not a flake

The 6000 cap governs the record LIST, not the whole answer. adobe.com's 76-record list is
5,386 rendered characters and cisco.com's 91-record list is 6,086, so a set that grows by a
few hundred characters starts printing the omission clause again, and a domain that shrinks
stops. When one of the cap fixtures flips, the archived response changed under it: refresh
that fixture and treat the diff as a test change. Do not raise the cap to make the red go
away - the clause is the honest bound, and at atlassian.com's 12,894 characters the answer
is record text no reader will finish.
