# Miner-Intent pair re-test, registration 6220

Build measured: `252f100e2de6`

Sampling window: 2026-12-17T22:37:08Z to 2026-12-17T22:41:44Z (UTC). Every verdict below was taken inside this window on this build.

Build notes for this document. The build measured is `252f100e2de6...`, the build deployed at 22:30Z on 17 December. CVE behaviour on this build, measured at 22:37Z in the same window: the 502 `CVE_ASSESSMENTS_DISAGREE` refusal seen on 1c6f782 is gone. CVE-2023-38545 now returns 200 with 8.8 (CISA-ADP) where NVD's primary is 9.8, and CVE-2024-21762 returns 200 with 9.6 (fortinet) where NVD's primary is 9.8. Both answers say "no NVD API data used in this response" and "coverage is degraded", so the CNA number is labelled as a CNA number rather than presented as the NVD base score. The CVE pair in the table passes on the question asked (CVE-2021-44228, 10 against NVD 10.0). Read together: the answer is honest about which source it used, and it is not the NVD primary score.

Method: the node's own question shape per Intent from GET /engine/v1/intents/{INTENT} (comparator question_keys where published), answered by the live service, graded against an independent reference read in the same minutes. A pass requires a receipt and a non-null scored field; a 200 on a labelled no-measurement path is a fail.

| Intent | Node state | Verdict | Basis | Served status | Receipt | Evidence |
|---|---|---|---|---|---|---|
| API_HEALTH_CHECK_GENERAL | approved | PASS | shape + receipt | verified | rcpt_U0LQVE946CTLY8QD9FJYX9EH0Z | shape only: scored={}, no reference rule |
| ASSET_RESERVE_ATTESTATION_GENERAL | approved | PASS | shape + receipt | onchain_supply | rcpt_V005U3EU14AC6JEVDM5CVAJE23 | shape only: scored={"attested_reserve": 46446903038453010}, no reference rule |
| CROSS_CHAIN_STATE_VERIFY_GENERAL | approved | PASS | shape + receipt | ethereum: present, status success; base: | rcpt_XI6S1AN83FKYVNQPYIKDVKWABC | shape only: scored={"consistent": false}, no reference rule |
| CRYPTO_PRICE_USD | approved | PASS | independent reference | verified | rcpt_B3L1XSTXZODFHFECHZ2ABVLEJN | BTC/USD ours=45701.1 ref=45686.69 delta=3.15 bps (tol 100) |
| CURRENCY_EXCHANGE_CONVERT | approved | PASS | independent reference | verified | rcpt_FQL65B6X2L69089YBZY832VAO6 | 1000 USD in EUR ours=933.62 ref=933.62 delta=0.00 bps (tol 50) |
| DNS_RECORD_LOOKUP_GENERAL | approved | PASS | independent reference | verified | rcpt_OCJCBMLFMZ9LLFU0LYOPCSPJKS | google.com A ours has_record=True, dns.google answers=6 |
| EMAIL_SECURITY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_4CFGBZ0WLQPDS6ZQR3R28TYLHK | shape only: scored={"lookup_ok": true}, no reference rule |
| FINANCIAL_DATA_GENERAL | approved | PASS | shape + receipt | verified | rcpt_ZE622DDHPQ3NRF72HP48YXFZT5 | shape only: scored={"market_cap_usd": 4777164188860}, no reference rule |
| FX_NOW_CAD | approved | PASS | independent reference | verified | rcpt_6FFLDXXI9T9OZB4HMFZR0REFF2 | USD/CAD ours=1.4449 ref=1.4438 delta=7.62 bps (tol 50) |
| FX_NOW_EUR | approved | PASS | independent reference | verified | rcpt_BNKPIO6I4IR7HN60N8JEQDVIDR | USD/EUR ours=0.93362 ref=0.93362 delta=0.00 bps (tol 50) |
| FX_NOW_SEK | approved | PASS | independent reference | verified | rcpt_RCIP8T224ESOOCJ2R4N12Q0EEL | USD/SEK ours=10.583 ref=10.583 delta=0.00 bps (tol 50) |
| LIQUIDITY_DEPTH_VERIFY_GENERAL | approved | PASS | shape + receipt | single_source | rcpt_648XG004T7STR02HDXZY5PDMGP | shape only: scored={"liquidity_usd": 55300382.94}, no reference rule |
| MALWARE_DETECTION_HASH | approved | PASS | shape + receipt | verified | rcpt_E3LQFBXPZAZU82HVI8H342S2FF | shape only: scored={"malicious": true}, no reference rule |
| NEWS_HEADLINES_GENERAL | approved | PASS | shape + receipt | verified | rcpt_XJS4HPFWIE5O5LPY3RUI3G9DU7 | shape only: scored={}, no reference rule |
| NEWS_SEARCH_GENERAL | approved | PASS | shape + receipt | verified | rcpt_8OWIQHPL0O2W9FGDXRYDB221J0 | shape only: scored={}, no reference rule |
| ONCHAIN_METRIC_VERIFY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_5K6LIWC8UMCDTORODOZLQFZHPX | shape only: scored={"balance_gwei": 5964179008.952528}, no reference rule |
| ONCHAIN_TX_LOOKUP_GENERAL | approved | PASS | independent reference | confirmed | rcpt_Q1MFQKWY32W0X9CDUNRAR2NXGM | tx block ours=26653098 ref=26653098 delta=0.00 bps (tol 0) |
| OPTIMAL_EXECUTION_ROUTE_GENERAL | approved | PASS | shape + receipt | verified | rcpt_HMQOBS8F7GUUMVI7E49W5TCH0D | shape only: scored={"amount_out": 1474566845}, no reference rule |
| REGULATORY_FILING_MONITOR_GENERAL | approved | PASS | independent reference | verified | rcpt_S4JWF4ZCJ511EL1NPZRUX84IXX | Apple 10-Q in 2025 ours=3 ref=3 delta=0.00 bps (tol 0) |
| RETURN_POLICY_VERIFY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_KMXJCC1D0WZP4O1ECQ2FQ2E3DW | shape only: scored={"return_window_days": 90}, no reference rule |
| SANCTIONS_SCREENING_MATCH_GENERAL | approved | PASS | independent reference | match | rcpt_WW5QE4BAGF6LMEK2M90FHPRLXZ | Vekselberg ours matched=True, OFAC SDN rows=3 |
| SLA_COMPLIANCE_GENERAL | approved | PASS | shape + receipt | found | rcpt_OF9NPXDCQP7SC5N8UAZUBR0AP0 | shape only: scored={"uptime_pct": 98.6604}, no reference rule |
| SPORTS_SCORE_GENERAL | approved | PASS | shape + receipt | final | rcpt_66R5MZKMCRP7HRIBADZ2CP4JSK | shape only: scored={"home_score": 2}, no reference rule |
| SSL_VERIFICATION_CERT | approved | PASS | shape + receipt | verified | rcpt_6IEJMC0K4CYATVSRV9L4CN5XBN | shape only: scored={"certificate_valid": true}, no reference rule |
| STOCK_PRICE_US_EQUITY | approved | PASS | independent reference | verified | rcpt_6H5DAR2AMW4DLU8TUE8PC19S5E | AAPL ours=328.73 ref=328.73 delta=0.00 bps (tol 100) |
| THREAT_INTELLIGENCE_INDICATOR | approved | PASS | shape + receipt | verified | rcpt_K85TZ4ZNXZHMZRN6DA6JSW7ZQO | shape only: scored={"malicious": false}, no reference rule |
| TOKEN_HOLDER_COUNT_GENERAL | approved | PASS | independent reference | verified | rcpt_UC54HE0ABBQFP6ER51OCCCOWCG | USDC holders ours=9654424 ref=9654468 delta=0.05 bps (tol 100) |
| TRANSACTION_RISK_GENERAL | approved | PASS | shape + receipt | verified | rcpt_PQN53WEQFHBCXU6LL3DQ6KCIN3 | shape only: scored={}, no reference rule |
| TRAVEL_DISRUPTION_GENERAL | approved | PASS | shape + receipt | no active FAA-listed disruption | rcpt_SNWO0U50KNRWW1D768PRXKFF4D | shape only: scored={"disrupted": false}, no reference rule |
| URL_SAFE_GENERAL | approved | PASS | shape + receipt | verified | rcpt_O84VYCSEXHR4SIAMY8WOL1RF4O | shape only: scored={"detections": 0}, no reference rule |
| WEATHER_FORECAST_GENERAL | approved | PASS | shape + receipt | verified | rcpt_LBEZC1X1R9FEY8K9SZF3AXJIMB | shape only: scored={"temp_max_c": 10.2}, no reference rule |
| WEATHER_CHECK_TEMPERATURE | approved | FAIL | independent reference | verified | rcpt_VZZ7CHA7CZ9XOPODZ3QGLA3JAR | London temp ours=8 open-meteo=9.7 |
| ACADEMIC_SEARCH_GENERAL | rejected | PASS | shape + receipt | verified | rcpt_EZ6KK3MIXQ86JI225YWSX0AKDK | shape only: scored={}, no reference rule |
| AIR_QUALITY_INDEX_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_D7KSGBFRI0RQGXQF4FUPV5UZXG | shape only: scored={}, no reference rule |
| CODE_PATCH_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_QNDZN8STT139FGAEZVZ3IZHY5A | shape only: scored={"passed": true}, no reference rule |
| CORPORATE_REGISTRY_LOOKUP_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_ODKTLZN6JPLLFRGDIM3Q9ZLHUN | shape only: scored={"active": true}, no reference rule |
| CRYPTO_YIELD_RATE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_V2Q6WUZJ4W4Y284ZG7QK6UVUNB | shape only: scored={"supply_apy": 320}, no reference rule |
| CVE_LOOKUP_CVSS | rejected | PASS | independent reference | verified | rcpt_COCKA4P9UK374QDYEB7M5GN6JN | CVE-2021-44228 ours=10 NVD=10.0 |
| GAS_PRICE_GENERAL | rejected | PASS | independent reference | verified | rcpt_F6P8HH7N67GVVNSJD2JR8KG193 | eth_gasPrice ours=0.090705 ref=0.091458672 delta=82.41 bps (tol 2500) |
| GRID_POWER_PRICE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_552JH368K0RO9DSCOX2PLWOB8C | shape only: scored={"lmp_usd_per_mwh": 38.71573}, no reference rule |
| IP_GEOLOCATION_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_WAE8KWESC9O3I3H58OHPCMKQOI | shape only: scored={"latitude": 37.3393939}, no reference rule |
| MACRO_ECONOMIC_INDICATOR_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_CAOK5VSLDHKKOZEAFMG727CYAI | shape only: scored={"rate_pct": 4.198}, no reference rule |
| MINING_HASHPRICE_VERIFY_GENERAL | rejected | PASS | independent reference | verified | rcpt_E45JU4C0ZJ6BV01CH6SV5I9WWB | hashprice=46415.54, mempool tip=980595, tip named in answer=True |
| PAYMENT_METHOD_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_QCWAXH1IMNVBPR04DOTV1WKVAA | shape only: scored={"valid": true}, no reference rule |
| ROUTE_ETA_GENERAL | rejected | PASS | independent reference | verified | rcpt_94LOQMRILIBTTBEIAATS8UW3EF | Cairo-Alexandria duration ours=8639 ref=8638.9 delta=0.12 bps (tol 500) |
| SERVER_UPTIME_MONITOR_GENERAL | rejected | PASS | shape + receipt | reachable | rcpt_FO5RKVOBLAMYG9QTIUE56TTGDS | shape only: scored={}, no reference rule |
| STORM_ALERT_GENERAL | rejected | PASS | independent reference | verified | rcpt_VFBOTWHLHXZOEEBW9MNY3EOBLE | risk_score=0, NWS active alerts=0 |
| TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL | rejected | PASS | independent reference | verified | rcpt_6E5B8FVL0ZJ8KUSK75NSQEKO0V | USDC totalSupply ours=46446903038.45301 ref=46445455446.013374 delta=0.31 bps (tol 100) |
| TVL_LOOKUP_GENERAL | rejected | PASS | independent reference | verified | rcpt_ODUIB7XYNCBOXZAO8K1R97YB41 | Aave V3 TVL ours=12401579860.827488 ref=12401579860.827488 delta=0.00 bps (tol 100) |
| URL_SCAN_VERDICT | rejected | PASS | shape + receipt | verified | rcpt_JCOWL92YBICMW1JXOYVJV7MJNB | shape only: scored={"safe": false}, no reference rule |
| VALIDATOR_PERFORMANCE_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | active_ongoing | rcpt_ZT48P85N3J60SB5F9F785GWZV3 | shape only: scored={"effective_balance": 32000000000}, no reference rule |
| VENDOR_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_9N2SIMG32X6WO7GBUS24Y0NWZ1 | shape only: scored={"valid": true}, no reference rule |
| VULNERABILITY_TRIAGE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_2HVWHOJ2K32MZM9EIU1ZSFL482 | shape only: scored={"cvss_base_score": 10}, no reference rule |
| WALLET_BALANCE_CHECK_GENERAL | rejected | PASS | shape + receipt | verified | rcpt_M8IVG2PBAUW361C1BK4DAI1WP6 | shape only: scored={"balance": 5.964179}, no reference rule |
| WASH_TRADING_DETECTION_GENERAL | rejected | PASS | shape + receipt | organic | rcpt_A0H03BIQAR3XRUPI4XVB7CPW1K | shape only: scored={"wash_volume_pct": 0.436091}, no reference rule |
| WEATHER_FORECAST_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_RIWIO7OEUHLNKTHUBYD6HOQVGC | shape only: scored={"temp_max_c": 12.2}, no reference rule |
| EVENT_OUTCOME_RESOLUTION_GENERAL | rejected | FAIL | shape + receipt | unresolved | - | shape only: scored={"resolved_yes": false}, no reference rule |
| SECURITY_REVIEW_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"vulnerability_count": null}, no reference rule |
| SENSOR_TELEMETRY_VERIFY_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"value": null}, no reference rule |

Counts: approved 32 (PASS 31, FAIL 1, CHECK 0); rejected 13 (PASS 12, FAIL 1, CHECK 0); inconclusive 14 (PASS 12, FAIL 2, CHECK 0)
