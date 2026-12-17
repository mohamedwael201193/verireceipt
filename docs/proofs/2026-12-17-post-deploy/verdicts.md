# Miner-Intent pair re-test, registration 6220

Build measured: `1c6f782cc34d`

Sampling window: 2026-12-17T19:27:35Z to 2026-12-17T19:32:33Z (UTC). Every verdict below was taken inside this window on this build.

Build notes for this document. The build measured is the deployed lineage at 2026-12-17T19:27Z (`1c6f782cc34d...`), not the `0aa4590` commit, which had not been deployed when this run was taken. On this build the NVD read is present, and three CVE facts follow from that: a publisher disagreement still returns HTTP 502 with code `CVE_ASSESSMENTS_DISAGREE` (CVE-2023-38545: NVD 9.8 against CISA-ADP 8.8, refusing to average them); at least one CVE (CVE-2024-21762) serves the CNA number 9.6 as the base score with NVD's 9.8 absent; and the CVE pair in this table passes on the question asked (CVE-2021-44228, 10 against NVD 10.0). Nothing in this table should be read as having fixed the disagreement behaviour or the CNA-number case.

Method: the node's own question shape per Intent from GET /engine/v1/intents/{INTENT} (comparator question_keys where published), answered by the live service, graded against an independent reference read in the same minutes. A pass requires a receipt and a non-null scored field; a 200 on a labelled no-measurement path is a fail.

| Intent | Node state | Verdict | Basis | Served status | Receipt | Evidence |
|---|---|---|---|---|---|---|
| API_HEALTH_CHECK_GENERAL | approved | PASS | shape + receipt | verified | rcpt_BZFU1U67YJ83MYL202Z1FI5FBQ | shape only: scored={}, no reference rule |
| ASSET_RESERVE_ATTESTATION_GENERAL | approved | PASS | shape + receipt | onchain_supply | rcpt_1L1J9P5B8BSTQV993BPX0APSTD | shape only: scored={"attested_reserve": 46551517522529280}, no reference rule |
| CROSS_CHAIN_STATE_VERIFY_GENERAL | approved | PASS | shape + receipt | ethereum: present, status success; base: | rcpt_8OIS9M96S0AIHDSH6G5DMF0KPH | shape only: scored={"consistent": false}, no reference rule |
| CRYPTO_PRICE_USD | approved | PASS | independent reference | verified | rcpt_1P9Q77139NL1PBY0HOLT1IBW1O | BTC/USD ours=45885.375 ref=45933.88 delta=10.56 bps (tol 100) |
| CURRENCY_EXCHANGE_CONVERT | approved | PASS | independent reference | verified | rcpt_44Y2AUHGXV171CELWU2QNH3CG5 | 1000 USD in EUR ours=933.62 ref=933.62 delta=0.00 bps (tol 50) |
| DNS_RECORD_LOOKUP_GENERAL | approved | PASS | independent reference | verified | rcpt_8RXIE9XVVAI1JCKO4BRRKNBJC9 | google.com A ours has_record=True, dns.google answers=1 |
| EMAIL_SECURITY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_WWHOQMFR6W7FRT7KFCWQXDRMED | shape only: scored={"lookup_ok": true}, no reference rule |
| FINANCIAL_DATA_GENERAL | approved | PASS | shape + receipt | verified | rcpt_2RZNXVNF3FZEXFJEP9HQOJMZEN | shape only: scored={"market_cap_usd": 4778181441600}, no reference rule |
| FX_NOW_CAD | approved | PASS | independent reference | verified | rcpt_PJNIG4ZHXLBQENFA1B84OOKBNZ | USD/CAD ours=1.447 ref=1.4438 delta=22.16 bps (tol 50) |
| FX_NOW_EUR | approved | PASS | independent reference | verified | rcpt_EB9DNE3A88N2BKWF0FKHG3UUME | USD/EUR ours=0.93362 ref=0.93362 delta=0.00 bps (tol 50) |
| FX_NOW_SEK | approved | PASS | independent reference | verified | rcpt_304LCYW15OCKJJ9QITYOXFMUBO | USD/SEK ours=10.583 ref=10.583 delta=0.00 bps (tol 50) |
| LIQUIDITY_DEPTH_VERIFY_GENERAL | approved | PASS | shape + receipt | single_source | rcpt_CPYNHLRBKMTQGSDVZZKMCHQ7JL | shape only: scored={"liquidity_usd": 55652746.15}, no reference rule |
| MALWARE_DETECTION_HASH | approved | PASS | shape + receipt | verified | rcpt_RRZAOIV2ROB26P9PQM8LBMH903 | shape only: scored={"malicious": true}, no reference rule |
| NEWS_HEADLINES_GENERAL | approved | PASS | shape + receipt | verified | rcpt_1PIUXFRNAN02C1YPIDN8XE2XXI | shape only: scored={}, no reference rule |
| NEWS_SEARCH_GENERAL | approved | PASS | shape + receipt | verified | rcpt_PMPEB08Y9J8BF4GT1BXSHMMK03 | shape only: scored={}, no reference rule |
| ONCHAIN_METRIC_VERIFY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_NG9IPW1LWDKQSX88V28JI1NIQ5 | shape only: scored={"balance_gwei": 5964179008.952528}, no reference rule |
| ONCHAIN_TX_LOOKUP_GENERAL | approved | PASS | independent reference | confirmed | rcpt_D6IJSZ1M274LHTIZKY489KCKHV | tx block ours=26652154 ref=26652154 delta=0.00 bps (tol 0) |
| OPTIMAL_EXECUTION_ROUTE_GENERAL | approved | PASS | shape + receipt | verified | rcpt_7U3CDCW0XKVJTF07PMHE6RP0EW | shape only: scored={"amount_out": 1486218869}, no reference rule |
| REGULATORY_FILING_MONITOR_GENERAL | approved | PASS | independent reference | verified | rcpt_MFDDOFCYEUUVWRIMZV12DDSKSK | Apple 10-Q in 2025 ours=3 ref=3 delta=0.00 bps (tol 0) |
| RETURN_POLICY_VERIFY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_U9ANMJ2VGSMF69EJ5E0FI6GUF2 | shape only: scored={"return_window_days": 90}, no reference rule |
| SANCTIONS_SCREENING_MATCH_GENERAL | approved | PASS | independent reference | match | rcpt_H0DNBNIA9PD61101ZM96HV7O95 | Vekselberg ours matched=True, OFAC SDN rows=3 |
| SLA_COMPLIANCE_GENERAL | approved | PASS | shape + receipt | found | rcpt_SM9YIM2SNY57XE68O0S5IR7A6U | shape only: scored={"uptime_pct": 98.6604}, no reference rule |
| SPORTS_SCORE_GENERAL | approved | PASS | shape + receipt | final | rcpt_P9KO7TO4CDBMLCDRZQI1LQYLHM | shape only: scored={"home_score": 2}, no reference rule |
| SSL_VERIFICATION_CERT | approved | PASS | shape + receipt | verified | rcpt_DURSV5SAIG0B8YPJPD23HMDFIH | shape only: scored={"certificate_valid": true}, no reference rule |
| STOCK_PRICE_US_EQUITY | approved | PASS | independent reference | verified | rcpt_200M9WAYMUT8ON5O2L4NAGE08Z | AAPL ours=328.8 ref=328.78 delta=0.61 bps (tol 100) |
| THREAT_INTELLIGENCE_INDICATOR | approved | PASS | shape + receipt | verified | rcpt_W38JCMHKZVW2FWGG0JQU7MUF2X | shape only: scored={"malicious": false}, no reference rule |
| TOKEN_HOLDER_COUNT_GENERAL | approved | PASS | independent reference | verified | rcpt_ZKA1WLHFOLCMJ0MAX77CRGYU2N | USDC holders ours=9652929 ref=9652929 delta=0.00 bps (tol 100) |
| TRANSACTION_RISK_GENERAL | approved | PASS | shape + receipt | verified | rcpt_47RUUKX4S6NJTV7HWXGSKVW35S | shape only: scored={}, no reference rule |
| TRAVEL_DISRUPTION_GENERAL | approved | PASS | shape + receipt | no active FAA-listed disruption | rcpt_V0Z94WKPN74GJKDDTSFL7O6H46 | shape only: scored={"disrupted": false}, no reference rule |
| URL_SAFE_GENERAL | approved | PASS | shape + receipt | verified | rcpt_6AXUIIEA0FG9M6G25DPUJXBHPC | shape only: scored={"detections": 0}, no reference rule |
| WEATHER_CHECK_TEMPERATURE | approved | PASS | independent reference | verified | rcpt_0I5X4QTB53MVPC4MBJBVLTG241 | London temp ours=9.7 open-meteo=9.7 |
| WEATHER_FORECAST_GENERAL | approved | PASS | shape + receipt | verified | rcpt_7IJ2UA7IHLJMDU3NKRCQSH9OQS | shape only: scored={"temp_max_c": 10.1}, no reference rule |
| ACADEMIC_SEARCH_GENERAL | rejected | PASS | shape + receipt | verified | rcpt_V3G6O2JJHIW4PZZ8EB4GCQ83J8 | shape only: scored={}, no reference rule |
| AIR_QUALITY_INDEX_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_AXZTY3OHP2PE4SFVSOTTBNAMOO | shape only: scored={}, no reference rule |
| CODE_PATCH_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_PDZOPW1OLM88BCMRDIR3WS6IM4 | shape only: scored={"passed": true}, no reference rule |
| CORPORATE_REGISTRY_LOOKUP_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_JQ3N1IR2N714FBYWMXRBQG4Z2J | shape only: scored={"active": true}, no reference rule |
| CVE_LOOKUP_CVSS | rejected | PASS | independent reference | verified | rcpt_1HYWCKAQ870GKNH74XOFI45S39 | CVE-2021-44228 ours=10 NVD=10.0 |
| GAS_PRICE_GENERAL | rejected | PASS | independent reference | verified | rcpt_H66T2A4NKOTGBN1XHVKPSHW76X | eth_gasPrice ours=0.20746 ref=0.207459732 delta=0.01 bps (tol 2500) |
| GRID_POWER_PRICE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_2ML3HY443CK8INX9NZOV7BKBI9 | shape only: scored={"lmp_usd_per_mwh": 38.71573}, no reference rule |
| IP_GEOLOCATION_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_K7UUTVO0POHQL920LH1NCAJHRE | shape only: scored={"latitude": 37.3393939}, no reference rule |
| MACRO_ECONOMIC_INDICATOR_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_L2W6606UNGPF4F5YFNU9G6K616 | shape only: scored={"rate_pct": 4.198}, no reference rule |
| MINING_HASHPRICE_VERIFY_GENERAL | rejected | PASS | independent reference | verified | rcpt_X072R914JCYZKUV0QB70X6BRJ6 | hashprice=46410.41, mempool tip=980573, tip named in answer=True |
| PAYMENT_METHOD_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_3IPZKLUPKOM8DV4A44MN6QFWYB | shape only: scored={"valid": true}, no reference rule |
| ROUTE_ETA_GENERAL | rejected | PASS | independent reference | verified | rcpt_NS7CA8O9H9GKGUZTBPU2DX04JO | Cairo-Alexandria duration ours=8639 ref=8638.9 delta=0.12 bps (tol 500) |
| SERVER_UPTIME_MONITOR_GENERAL | rejected | PASS | shape + receipt | reachable | rcpt_0KYSIKBCZCGJU3CRMY3FY34AWF | shape only: scored={}, no reference rule |
| STORM_ALERT_GENERAL | rejected | PASS | independent reference | verified | rcpt_ZMXTM8BYDCD257927AHL2WB0ZK | risk_score=0.1219, NWS active alerts=0 |
| TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL | rejected | PASS | independent reference | verified | rcpt_KH0APKGMRT6CEIHFI4DG9P4LIT | USDC totalSupply ours=46551517522.52928 ref=46550580219.99777 delta=0.20 bps (tol 100) |
| TVL_LOOKUP_GENERAL | rejected | PASS | independent reference | verified | rcpt_JXYT7XGBM3I6CC73SKIX8V4C5L | Aave V3 TVL ours=12411775557.0855 ref=12421827836.085724 delta=8.09 bps (tol 100) |
| URL_SCAN_VERDICT | rejected | PASS | shape + receipt | verified | rcpt_3S2F5DLLSH2S50AC4Z00RKULDJ | shape only: scored={"safe": false}, no reference rule |
| VALIDATOR_PERFORMANCE_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | active_ongoing | rcpt_4CFDI99PV9REFFG16PWZ0T9Q6C | shape only: scored={"effective_balance": 32000000000}, no reference rule |
| VENDOR_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_LZBI87WUF6KLFNR8BD6YXWQ830 | shape only: scored={"valid": true}, no reference rule |
| VULNERABILITY_TRIAGE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_EH8UEPNA7QKAAA3U6BJUPH5P56 | shape only: scored={"cvss_base_score": 10}, no reference rule |
| WALLET_BALANCE_CHECK_GENERAL | rejected | PASS | shape + receipt | verified | rcpt_WLSD4JOOFCD1P30C57V1ASSJKC | shape only: scored={"balance": 5.964179}, no reference rule |
| WASH_TRADING_DETECTION_GENERAL | rejected | PASS | shape + receipt | organic | rcpt_D1IAE2BJNFKIOC3T4V6IFRB60O | shape only: scored={"wash_volume_pct": 3.000443}, no reference rule |
| WEATHER_FORECAST_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_CHCTKERBDFD3CSLP8TK8DQBQG5 | shape only: scored={"temp_max_c": 12.2}, no reference rule |
| CRYPTO_YIELD_RATE_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"supply_apy": null}, no reference rule |
| EVENT_OUTCOME_RESOLUTION_GENERAL | rejected | FAIL | shape + receipt | unresolved | - | shape only: scored={"resolved_yes": false}, no reference rule |
| SECURITY_REVIEW_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"vulnerability_count": null}, no reference rule |
| SENSOR_TELEMETRY_VERIFY_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"value": null}, no reference rule |

Counts: approved 32 (PASS 32, FAIL 0, CHECK 0); rejected 13 (PASS 12, FAIL 1, CHECK 0); inconclusive 14 (PASS 11, FAIL 3, CHECK 0)
