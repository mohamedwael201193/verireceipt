# Outbound hosts in the miner's source

The README says the answer path is deterministic code over public data and calls no
language model. That is a claim about what the process can reach, so this file lists the
reachable set, read out of the source rather than from observed traffic.

Four parts: what a grep finds first, the fixed upstream hosts named in the source, the
hosts built at runtime, and the check that no model endpoint is among them.

## What a grep will find first

Two hosts in this tree belong to AI companies and neither is a model endpoint:

- `status.openai.com` is OpenAI's public status page. The SLA intent reads status pages for
  39 named vendors, OpenAI among them, to answer "is this service up". It is a status page,
  the same kind as `www.githubstatus.com` in the same map, not an API and not a model.
- `api.gemini.com` is the Gemini cryptocurrency exchange's order-book API, read by the
  liquidity-depth intent. It has nothing to do with Google's Gemini models.

Everything else below is public data: chain RPC, filings, market feeds, weather, news,
security lists, and the host named in the question for five intents.

## 1. Fixed upstream hosts

A file counts if it contains an outbound request (`fetch(`), the shared bounded reader
(`readPublicBody(`), or is the chain configuration (`src/config/`). Inside those files every
`http`/`https` host in a string literal is collected, with comments stripped so a host named
in prose does not count. From the repository root:

```bash
python3 - <<'PY'
import re, glob

def strip(t):
    out=[]; i=0; n=len(t)
    while i < n:
        if t.startswith('//', i):
            j = t.find('\n', i); i = n if j < 0 else j
        elif t.startswith('/*', i):
            j = t.find('*/', i + 2); i = n if j < 0 else j + 2
        elif t[i] in '"\'`':
            q = t[i]; j = i + 1
            while j < n:
                if t[j] == '\\': j += 2; continue
                if t[j] == q: j += 1; break
                j += 1
            out.append(t[i:j]); i = j
        else:
            out.append(t[i]); i += 1
    return ''.join(out)

hosts = {}
for p in sorted(glob.glob('src/**/*.ts', recursive=True)):
    code = strip(open(p, encoding='utf-8').read())
    if re.search(r'\bfetch\s*\(', code) or 'readPublicBody(' in code or p.startswith('src/config/'):
        for m in re.finditer(r'https?://([a-zA-Z0-9._-]+)', code):
            hosts.setdefault(m.group(1), p)
print(len(hosts))
for h in sorted(hosts):
    print(h, hosts[h])
PY
```

That prints **145** hosts. Five entries are attribution or terms links the code never
requests, and are listed here so nothing is over-claimed: `creativecommons.org`,
`opendatacommons.org`, `nominatim.org`, `www.openstreetmap.org`, and `verireceipt.vercel.app`
(our own app, inside a User-Agent string). Every other host is a public data source, a chain
RPC endpoint, or a documentation link quoted inside an answer.

| Host | First source file |
| --- | --- |

| `1rpc.io` | `src/handlers/gasPrice.ts` |
| `air-quality-api.open-meteo.com` | `src/handlers/airQuality.ts` |
| `ais.openwaters.io` | `src/handlers/vesselPositionSource.ts` |
| `api-web.nhle.com` | `src/handlers/sportsHistory.ts` |
| `api.adsbdb.com` | `src/handlers/flightStatus.ts` |
| `api.avax.network` | `src/config/chains.ts` |
| `api.coinbase.com` | `src/handlers/cryptoPrice.ts` |
| `api.coingecko.com` | `src/handlers/keyedMarketSources.ts` |
| `api.coinpaprika.com` | `src/core/sourceReachability.ts` |
| `api.dexscreener.com` | `src/handlers/marketSourceAdapters.ts` |
| `api.dharun.dev` | `src/handlers/paymentMethod.ts` |
| `api.ensdata.net` | `src/handlers/walletBalance.ts` |
| `api.ensideas.com` | `src/handlers/walletBalance.ts` |
| `api.first.org` | `src/handlers/triageSignals.ts` |
| `api.frankfurter.dev` | `src/handlers/currencyConvert.ts` |
| `api.gdeltproject.org` | `src/handlers/newsSources.ts` |
| `api.geckoterminal.com` | `src/handlers/geckoPoolLiquidity.ts` |
| `api.gemini.com` | `src/handlers/cexDepth.ts` |
| `api.github.com` | `src/handlers/codePatchVerify.ts` |
| `api.gleif.org` | `src/handlers/gleifRegistry.ts` |
| `api.kraken.com` | `src/handlers/cryptoPrice.ts` |
| `api.mainnet.solana.com` | `src/config/chains.ts` |
| `api.met.no` | `src/handlers/metForecast.ts` |
| `api.open-meteo.com` | `src/handlers/stormForecast.ts` |
| `api.openalex.org` | `src/handlers/openAlexAcademic.ts` |
| `api.osv.dev` | `src/handlers/packageSecurity.ts` |
| `api.paraswap.io` | `src/handlers/routeAggregator.ts` |
| `api.vatcomply.com` | `src/handlers/currencyConvert.ts` |
| `api.weather.gov` | `src/handlers/stormAlert.ts` |
| `arb1.arbitrum.io` | `src/config/chains.ts` |
| `arbitrum-one.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `arbitrum.drpc.org` | `src/config/chains.ts` |
| `arbitrum.gateway.tenderly.co` | `src/config/chains.ts` |
| `avalanche-c-chain-rpc.publicnode.com` | `src/config/chains.ts` |
| `avalanche.drpc.org` | `src/config/chains.ts` |
| `avalanche.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `aviationweather.gov` | `src/handlers/noaaWeatherSources.ts` |
| `base-mainnet.public.blastapi.io` | `src/config/chains.ts` |
| `base-sepolia-rpc.publicnode.com` | `src/config/chains.ts` |
| `base.drpc.org` | `src/config/chains.ts` |
| `base.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `bsc-dataseed.binance.org` | `src/config/chains.ts` |
| `bsc-dataseed1.defibit.io` | `src/config/chains.ts` |
| `bsc-rpc.publicnode.com` | `src/config/chains.ts` |
| `bsc.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `cdn.jsdelivr.net` | `src/handlers/currencyConvert.ts` |
| `check.torproject.org` | `src/handlers/threatContext.ts` |
| `cinsscore.com` | `src/handlers/threatContext.ts` |
| `circl.lu` | `src/handlers/hashContext.ts` |
| `cloudflare-dns.com` | `src/handlers/dnsLookup.ts` |
| `corporate.walmart.com` | `src/handlers/returnPolicy.ts` |
| `creativecommons.org` | `src/handlers/paymentMethod.ts` |
| `customerservice.costco.com` | `src/handlers/returnPolicy.ts` |
| `cveawg.mitre.org` | `src/handlers/cveLookup.ts` |
| `dashboard.elering.ee` | `src/jobs/gridIngester.ts` |
| `data.sec.gov` | `src/handlers/corporateRegistry.ts` |
| `data.sensor.community` | `src/handlers/airQualitySensors.ts` |
| `design.visa.com` | `src/handlers/paymentMethod.ts` |
| `dns.adguard-dns.com` | `src/handlers/dnsLookup.ts` |
| `dns.google` | `src/handlers/dnsLookup.ts` |
| `docs.misoenergy.org` | `src/jobs/gridIngester.ts` |
| `ec.europa.eu` | `src/handlers/vendorVerify.ts` |
| `eth.blockscout.com` | `src/handlers/tokenHolders.ts` |
| `eth.drpc.org` | `src/config/chains.ts` |
| `ethereum-sepolia-rpc.publicnode.com` | `src/config/chains.ts` |
| `ethereum-sepolia.publicnode.com` | `src/config/chains.ts` |
| `ethereum.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `explorer.optimism.io` | `src/handlers/tokenHolders.ts` |
| `feodotracker.abuse.ch` | `src/handlers/threatContext.ts` |
| `gateway.tenderly.co` | `src/config/chains.ts` |
| `geocoding-api.open-meteo.com` | `src/handlers/routeGeocoder.ts` |
| `github.com` | `src/handlers/codePatchVerify.ts` |
| `gnosis-rpc.publicnode.com` | `src/config/chains.ts` |
| `gnosis.drpc.org` | `src/config/chains.ts` |
| `gnosis.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `hashlookup.circl.lu` | `src/handlers/malwareHash.ts` |
| `hn.algolia.com` | `src/handlers/newsSources.ts` |
| `ip-api.com` | `src/handlers/ipGeolocation.ts` |
| `ipwho.is` | `src/handlers/ipGeolocation.ts` |
| `linea-rpc.publicnode.com` | `src/handlers/gasPrice.ts` |
| `lists.blocklist.de` | `src/handlers/threatIntel.ts` |
| `lookup.binlist.net` | `src/handlers/paymentMethod.ts` |
| `mainnet.base.org` | `src/config/chains.ts` |
| `mainnet.era.zksync.io` | `src/handlers/gasPrice.ts` |
| `mainnet.optimism.io` | `src/config/chains.ts` |
| `mantle-rpc.publicnode.com` | `src/handlers/gasPrice.ts` |
| `mantle.drpc.org` | `src/handlers/gasPrice.ts` |
| `mempool.space` | `src/handlers/financialData.ts` |
| `mis.nyiso.com` | `src/jobs/gridIngester.ts` |
| `nasstatus.faa.gov` | `src/handlers/travelDisruption.ts` |
| `news.google.com` | `src/handlers/newsSources.ts` |
| `news.ycombinator.com` | `src/handlers/newsSources.ts` |
| `nominatim.openstreetmap.org` | `src/handlers/routeGeocoder.ts` |
| `nominatim.org` | `src/handlers/routeEta.ts` |
| `oasis.caiso.com` | `src/jobs/gridIngester.ts` |
| `open-meteo.com` | `src/handlers/routeEta.ts` |
| `open.er-api.com` | `src/handlers/currencyConvert.ts` |
| `opendatacommons.org` | `src/handlers/routeEta.ts` |
| `openphish.com` | `src/handlers/threatIntel.ts` |
| `optimism.drpc.org` | `src/config/chains.ts` |
| `optimism.gateway.tenderly.co` | `src/config/chains.ts` |
| `optimism.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `photon.komoot.io` | `src/handlers/routeEta.ts` |
| `polygon.drpc.org` | `src/config/chains.ts` |
| `polygon.gateway.tenderly.co` | `src/config/chains.ts` |
| `polygon.publicnode.com` | `src/handlers/onchainMetric.ts` |
| `pro-api.coinmarketcap.com` | `src/handlers/keyedMarketSources.ts` |
| `query1.finance.yahoo.com` | `src/handlers/financialData.ts` |
| `raw.githubusercontent.com` | `src/handlers/footballScores.ts` |
| `rdap.org` | `src/handlers/urlStructure.ts` |
| `reference-data-directory.vercel.app` | `src/handlers/reserveAttestation.ts` |
| `router.project-osrm.org` | `src/handlers/routeEta.ts` |
| `rpc.gnosischain.com` | `src/config/chains.ts` |
| `rpc.linea.build` | `src/handlers/gasPrice.ts` |
| `rpc.mantle.xyz` | `src/handlers/gasPrice.ts` |
| `rpc.mevblocker.io` | `src/config/chains.ts` |
| `rpc.scroll.io` | `src/handlers/gasPrice.ts` |
| `rules.emergingthreats.net` | `src/handlers/threatIntel.ts` |
| `sanctionslistservice.ofac.treas.gov` | `src/handlers/fraudDetection.ts` |
| `scroll.drpc.org` | `src/handlers/gasPrice.ts` |
| `scsanctions.un.org` | `src/handlers/sanctionsScreening.ts` |
| `sensor.community` | `src/handlers/airQualitySensors.ts` |
| `sepolia.base.org` | `src/config/chains.ts` |
| `sepolia.gateway.tenderly.co` | `src/config/chains.ts` |
| `services.nvd.nist.gov` | `src/handlers/cveLookup.ts` |
| `site.api.espn.com` | `src/handlers/gameResult.ts` |
| `solana-rpc.publicnode.com` | `src/config/chains.ts` |
| `statsapi.mlb.com` | `src/handlers/mlbFinal.ts` |
| `v6.exchangerate-api.com` | `src/handlers/currencyConvert.ts` |
| `verireceipt.vercel.app` | `src/handlers/airQualitySensors.ts` |
| `webgate.ec.europa.eu` | `src/handlers/sanctionsScreening.ts` |
| `www.apple.com` | `src/handlers/returnPolicy.ts` |
| `www.bitstamp.net` | `src/handlers/cexDepth.ts` |
| `www.cisa.gov` | `src/handlers/triageSignals.ts` |
| `www.ercot.com` | `src/jobs/gridIngester.ts` |
| `www.flightstats.com` | `src/handlers/flightStatus.ts` |
| `www.floatrates.com` | `src/handlers/currencyConvert.ts` |
| `www.gleif.org` | `src/handlers/gleifRegistry.ts` |
| `www.ikea.com` | `src/handlers/returnPolicy.ts` |
| `www.ncei.noaa.gov` | `src/handlers/noaaWeatherSources.ts` |
| `www.openstreetmap.org` | `src/handlers/routeGeocoder.ts` |
| `www.sec.gov` | `src/handlers/corporateRegistry.ts` |
| `www.spamhaus.org` | `src/handlers/threatIntel.ts` |
| `www.target.com` | `src/handlers/returnPolicy.ts` |
| `zksync.drpc.org` | `src/handlers/gasPrice.ts` |

## 2. Hosts built at runtime

**Status pages.** The SLA intent reads a statuspage.io page for the service named in the
question, from this fixed map in `src/handlers/slaCompliance.ts` (39 entries), requested as
`https://<host>/api/v2/summary.json`:

| Service | Status host |
| --- | --- |

| `github` | `www.githubstatus.com` |
| `cloudflare` | `www.cloudflarestatus.com` |
| `openai` | `status.openai.com` |
| `twilio` | `status.twilio.com` |
| `reddit` | `www.redditstatus.com` |
| `atlassian` | `status.atlassian.com` |
| `digitalocean` | `status.digitalocean.com` |
| `vercel` | `www.vercel-status.com` |
| `netlify` | `www.netlifystatus.com` |
| `discord` | `discordstatus.com` |
| `dropbox` | `status.dropbox.com` |
| `npm` | `status.npmjs.org` |
| `figma` | `status.figma.com` |
| `coinbase` | `status.coinbase.com` |
| `shopify` | `www.shopifystatus.com` |
| `sentry` | `status.sentry.io` |
| `mongodb` | `status.mongodb.com` |
| `circleci` | `status.circleci.com` |
| `snowflake` | `status.snowflake.com` |
| `hubspot` | `status.hubspot.com` |
| `asana` | `status.asana.com` |
| `box` | `status.box.com` |
| `newrelic` | `status.newrelic.com` |
| `bitbucket` | `bitbucket.status.atlassian.com` |
| `trello` | `trello.status.atlassian.com` |
| `airtable` | `status.airtable.com` |
| `canva` | `www.canvastatus.com` |
| `segment` | `status.segment.com` |
| `contentful` | `www.contentfulstatus.com` |
| `render` | `status.render.com` |
| `cloudinary` | `status.cloudinary.com` |
| `squarespace` | `status.squarespace.com` |
| `quickbooks` | `status.quickbooks.intuit.com` |
| `gusto` | `status.gusto.com` |
| `wix` | `status.wix.com` |
| `godaddy` | `status.godaddy.com` |
| `linode` | `status.linode.com` |
| `vimeo` | `www.vimeostatus.com` |
| `mapbox` | `status.mapbox.com` |

**Hosts named in the question.** Five intents reach a host the caller supplies. Each one
passes the SSRF guard in `src/handlers/ssrfGuard.ts` first, which refuses private, loopback,
link-local and documentation ranges:

| Intent | What it reaches |
| --- | --- |
| `API_HEALTH_CHECK_GENERAL` | `GET` the `url` in the question |
| `SERVER_UPTIME_MONITOR_GENERAL` | `GET` the `host` in the question |
| `SSL_VERIFICATION_CERT` | a TLS connection to the `host` in the question on port 443 |
| `RETURN_POLICY_VERIFY_GENERAL` | `https://<domain>/policies/refund-policy`, then `/policies/return-policy`, for the retailer domain in the question |
| `DNS_RECORD_LOOKUP_GENERAL` | the name in the question, resolved through the fixed DNS resolvers in part 1 |

## 3. The check for a model endpoint

```bash
grep -rniE 'openai|anthropic|huggingface|replicate|cohere|mistralai|bedrock|vertexai|gemini|ollama|together\.ai|groq|perplexity|langchain|llamaindex' src
```

Every match, and why none is a model endpoint:

| Match | What it is |
| --- | --- |
| `status.openai.com` in `src/handlers/slaCompliance.ts` | OpenAI's public status page, read by the SLA intent to answer "is this service up". A status page, not a model API |
| `openai` in `src/handlers/newsHeadlines.ts` | a keyword in the news topic list |
| `openai` in `src/core/answerClass.ts` | a domain alias used to classify a URL |
| `gemini`, `bitstamp` in `src/handlers/cexDepth.ts` | exchange venue names for order-book depth; `api.gemini.com` is the Gemini exchange API, not Google Gemini |
| `replicate`, `cohere`, `ollama` and the rest | no match |

The dependencies are `better-sqlite3`, `fastify`, `pg` and `zod`. There is no model,
inference or embedding SDK in the tree.

## 4. What this file does not cover

- Environment-configurable hosts: `TELEGRAPH_NODE_URL` (default
  `https://devnode.telegraphprotocol.com`) and the RPC list in `src/config/chains.ts`, which
  is part of the table above.
- DNS itself: any host above resolves to whatever its operator points it at. The list is
  about the names the code asks for, not the addresses they resolve to.
- The frontend, which makes browser requests from the visitor's machine and is not the
  answer path.
