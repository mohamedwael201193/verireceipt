# Miner-Intent pair re-test, registration 6220

Build measured: `f1d68faaf78f`

Sampling window: 2026-12-17T00:05:46Z to 2026-12-17T00:12:25Z (UTC). Every verdict below was taken inside this window on this build.

Method: the node's own question shape per Intent from GET /engine/v1/intents/{INTENT} (comparator question_keys where published), answered by the live service, graded against an independent reference read in the same minutes. A pass requires a receipt and a non-null scored field; a 200 on a labelled no-measurement path is a fail.

| Intent | Node state | Verdict | Basis | Served status | Receipt | Evidence |
|---|---|---|---|---|---|---|
| API_HEALTH_CHECK_GENERAL | approved | PASS | shape + receipt | verified | rcpt_KM5IBAL8A938JD8O2ZL0G2KX1A | shape only: scored={}, no reference rule |
| ASSET_RESERVE_ATTESTATION_GENERAL | approved | PASS | shape + receipt | onchain_supply | rcpt_3SSDD3IB9YX5NO0DFXESNZ0NGP | shape only: scored={"attested_reserve": 46697414516857976}, no reference rule |
| CROSS_CHAIN_STATE_VERIFY_GENERAL | approved | PASS | shape + receipt | ethereum: present, status success; base: | rcpt_1FTG92SYJH36QRQTIAS91ED2JG | shape only: scored={"consistent": false}, no reference rule |
| CRYPTO_PRICE_USD | approved | PASS | independent reference | verified | rcpt_VQXJ74T22U380PBTQXVH9YIWBX | BTC/USD ours=43946.520000000004 ref=43961.64 delta=3.44 bps (tol 100) |
| CURRENCY_EXCHANGE_CONVERT | approved | PASS | independent reference | verified | rcpt_SODIYRR8SLRHIKWAX3N91ELJER | 1000 USD in EUR ours=935.267 ref=934.23 delta=11.10 bps (tol 50) |
| DNS_RECORD_LOOKUP_GENERAL | approved | PASS | independent reference | verified | rcpt_AYCY6VIVLKU0BX5L34Z1W0JW0K | google.com A ours has_record=True, dns.google answers=1 |
| EMAIL_SECURITY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_YAGB6N2WQEBDXDWVFK44YR9HFO | shape only: scored={"lookup_ok": true}, no reference rule |
| FINANCIAL_DATA_GENERAL | approved | PASS | shape + receipt | verified | rcpt_I0VGWVUVUGWRT254UTUHKSP1WJ | shape only: scored={"market_cap_usd": 4745774675740}, no reference rule |
| FX_NOW_CAD | approved | PASS | independent reference | verified | rcpt_7D1RHQUMIA5MZYZ14TEMONJH4I | USD/CAD ours=1.447 ref=1.4444 delta=18.00 bps (tol 50) |
| FX_NOW_EUR | approved | PASS | independent reference | verified | rcpt_5OJCN5TFTB6NP2GS7MR7MMQRE9 | USD/EUR ours=0.93423 ref=0.93423 delta=0.00 bps (tol 50) |
| FX_NOW_SEK | approved | PASS | independent reference | verified | rcpt_GTG4V20N5I0T9YZG1WTMO39TQP | USD/SEK ours=10.6208 ref=10.6208 delta=0.00 bps (tol 50) |
| LIQUIDITY_DEPTH_VERIFY_GENERAL | approved | PASS | shape + receipt | single_source | rcpt_4JL836ZNE9E1NP5T8B29C8WMPY | shape only: scored={"liquidity_usd": 51270519.76}, no reference rule |
| MALWARE_DETECTION_HASH | approved | PASS | shape + receipt | verified | rcpt_8WIBKLG763X9QRYI37WPE795BT | shape only: scored={"malicious": true}, no reference rule |
| NEWS_HEADLINES_GENERAL | approved | PASS | shape + receipt | verified | rcpt_PRMG0AQDTXFDST2Y0LGBPMV31D | shape only: scored={}, no reference rule |
| NEWS_SEARCH_GENERAL | approved | PASS | shape + receipt | verified | rcpt_2FJN7IF6N3J9W62HPOCYCXVBJG | shape only: scored={}, no reference rule |
| ONCHAIN_METRIC_VERIFY_GENERAL | approved | PASS | shape + receipt | verified | rcpt_5HS1GB144BEYVE3L86RGDBPJT5 | shape only: scored={"balance_gwei": 5958547127.258313}, no reference rule |
| ONCHAIN_TX_LOOKUP_GENERAL | approved | PASS | independent reference | confirmed | rcpt_63L1IGLN96UA1EN45U6UH2HMYJ | tx block ours=26646364 ref=26646364 delta=0.00 bps (tol 0) |
| OPTIMAL_EXECUTION_ROUTE_GENERAL | approved | PASS | shape + receipt | verified | rcpt_ELGEKVR72AC1OVMIQSS4E2RF1I | shape only: scored={"amount_out": 1357597038}, no reference rule |
| REGULATORY_FILING_MONITOR_GENERAL | approved | PASS | independent reference | verified | rcpt_FXNYL21A6ARFKVQZRXXTNTCF3A | Apple 10-Q in 2025 ours=3 ref=3 delta=0.00 bps (tol 0) |
| SANCTIONS_SCREENING_MATCH_GENERAL | approved | PASS | independent reference | match | rcpt_NZ8XSETGF7498NX2H11VPZZQIV | Vekselberg ours matched=True, OFAC SDN rows=3 |
| SLA_COMPLIANCE_GENERAL | approved | PASS | shape + receipt | found | rcpt_J2XDXWDAMB3Q55DAYRLT5LH52I | shape only: scored={"uptime_pct": 98.6604}, no reference rule |
| SPORTS_SCORE_GENERAL | approved | PASS | shape + receipt | final | rcpt_JAG3NX1QSIUZ2T9GF5I319P5BQ | shape only: scored={"home_score": 2}, no reference rule |
| SSL_VERIFICATION_CERT | approved | PASS | shape + receipt | verified | rcpt_BWIQXH87Q5CVBMP62Q1HY02NDM | shape only: scored={"certificate_valid": true}, no reference rule |
| STOCK_PRICE_US_EQUITY | approved | PASS | independent reference | verified | rcpt_5E8OO2RZ0U6VZ1QXQN9IP635B7 | AAPL ours=326.57 ref=326.57 delta=0.00 bps (tol 100) |
| THREAT_INTELLIGENCE_INDICATOR | approved | PASS | shape + receipt | verified | rcpt_THW2LPPCJPX0NTBCT21ZQ4LRGZ | shape only: scored={"malicious": false}, no reference rule |
| TOKEN_HOLDER_COUNT_GENERAL | approved | PASS | independent reference | verified | rcpt_S6UVJPBHFAUMQC929VAMC6G5I2 | USDC holders ours=9646522 ref=9646522 delta=0.00 bps (tol 100) |
| TRANSACTION_RISK_GENERAL | approved | PASS | shape + receipt | verified | rcpt_W4Y7SK732PL3PRUPYH1OMXCYGC | shape only: scored={}, no reference rule |
| TRAVEL_DISRUPTION_GENERAL | approved | PASS | shape + receipt | JFK: ground delay program | rcpt_HAY87TJX733U1JHY6VP3HA3WNB | shape only: scored={"disrupted": true}, no reference rule |
| URL_SAFE_GENERAL | approved | PASS | shape + receipt | verified | rcpt_BQXFQLVJK5QCFVOBB3PEODYR77 | shape only: scored={"detections": 0}, no reference rule |
| WEATHER_CHECK_TEMPERATURE | approved | PASS | independent reference | verified | rcpt_GVMMIDFZ6OWQOBZGGE125LG6BQ | London temp ours=7 open-meteo=7.0 |
| WEATHER_FORECAST_GENERAL | approved | PASS | shape + receipt | verified | rcpt_CSHGHLMDS3T9ID2LGYPB8GB89O | shape only: scored={"temp_max_c": 10.2}, no reference rule |
| RETURN_POLICY_VERIFY_GENERAL | approved | FAIL | shape + receipt | no_data | rcpt_3GCPFRYQZV7B36V816CLLHEWHI | shape only: scored={"return_window_days": null}, no reference rule |
| ACADEMIC_SEARCH_GENERAL | rejected | PASS | shape + receipt | verified | rcpt_M9R23Y6PUB207ZOVBW39S66DXC | shape only: scored={}, no reference rule |
| AIR_QUALITY_INDEX_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_KMTCYLB5TO6I6LA94QIATGIGBH | shape only: scored={}, no reference rule |
| CODE_PATCH_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_YJLV3B8OFPDDH9I5TPXQ85E8GQ | shape only: scored={"passed": true}, no reference rule |
| CORPORATE_REGISTRY_LOOKUP_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_W9VFUHDHQQAJNHHRE4R5SAOHVG | shape only: scored={"active": true}, no reference rule |
| CRYPTO_YIELD_RATE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_0S51H3IL6XO3YV7BC7FQ8OXLXM | shape only: scored={"supply_apy": 339}, no reference rule |
| CVE_LOOKUP_CVSS | rejected | PASS | independent reference | verified | rcpt_Z8QBASEL3FQBY7IVZ7GQS0B08S | CVE-2021-44228 ours=10 NVD=10.0 |
| GAS_PRICE_GENERAL | rejected | PASS | independent reference | verified | rcpt_1K0NFQZAUCNXBHZ4KNJHP0U4ZH | eth_gasPrice ours=0.073223 ref=0.075162731 delta=258.07 bps (tol 2500) |
| GRID_POWER_PRICE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_K1LBF1E5N5LEMYZ3BFPAAKIFE8 | shape only: scored={"lmp_usd_per_mwh": 38.71573}, no reference rule |
| IP_GEOLOCATION_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_5M45IM8SMWDE4Z1V51Q78HMHJ9 | shape only: scored={"latitude": 37.3393939}, no reference rule |
| MACRO_ECONOMIC_INDICATOR_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_H66KIBYYALCZ158UVWPWG8CSI4 | shape only: scored={"rate_pct": 4.198}, no reference rule |
| MINING_HASHPRICE_VERIFY_GENERAL | rejected | PASS | independent reference | verified | rcpt_I05PSGP3F0ZAGULO8AWWNDPTIM | hashprice=46678.09, mempool tip=980481, tip named in answer=True |
| PAYMENT_METHOD_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_QMQC5USQIPTH8EG0QIRJQUO2DZ | shape only: scored={"valid": true}, no reference rule |
| ROUTE_ETA_GENERAL | rejected | PASS | independent reference | verified | rcpt_WQMYOM31E94VTWYLJM4DDUKI6S | Cairo-Alexandria duration ours=8639 ref=8638.9 delta=0.12 bps (tol 500) |
| SERVER_UPTIME_MONITOR_GENERAL | rejected | PASS | shape + receipt | reachable | rcpt_RUITZC37I2659GB1645TVTNNN5 | shape only: scored={}, no reference rule |
| STORM_ALERT_GENERAL | rejected | PASS | independent reference | verified | rcpt_BDHVKDL2HZP7PYZL8FSLO0LZOG | risk_score=0.2164, NWS active alerts=0 |
| TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL | rejected | PASS | independent reference | verified | rcpt_IH7CFY3TQLRGSWMCUJH914JAV2 | USDC totalSupply ours=46697414516.85797 ref=46696968910.84652 delta=0.10 bps (tol 100) |
| TVL_LOOKUP_GENERAL | rejected | PASS | independent reference | verified | rcpt_WINFDX6XGVYT1ZIPDVQ5HONJAU | Aave V3 TVL ours=11610439279.767517 ref=11610439279.767517 delta=0.00 bps (tol 100) |
| URL_SCAN_VERDICT | rejected | PASS | shape + receipt | verified | rcpt_XGGES1Z32IX38BPQF1CTO8Z2DW | shape only: scored={"safe": false}, no reference rule |
| VALIDATOR_PERFORMANCE_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | active_ongoing | rcpt_9BKK8LTGI4R7OIYGZZZA9JSX4K | shape only: scored={"effective_balance": 32000000000}, no reference rule |
| VENDOR_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_JZ94JI23LU2MSE6DRPZHEHOAKA | shape only: scored={"valid": true}, no reference rule |
| VULNERABILITY_TRIAGE_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_URKGGDCHI8Y0B7DB3POW3U83FL | shape only: scored={"cvss_base_score": 10}, no reference rule |
| WALLET_BALANCE_CHECK_GENERAL | rejected | PASS | shape + receipt | verified | rcpt_R187D86SXNNLT34IQWN9FC3ZJH | shape only: scored={"balance": 5.959547}, no reference rule |
| WASH_TRADING_DETECTION_GENERAL | rejected | PASS | shape + receipt | organic | rcpt_71CQHW6FTWEVC9FW0LRH1X9Z0C | shape only: scored={"wash_volume_pct": 2.230431}, no reference rule |
| WEATHER_FORECAST_VERIFY_GENERAL | inconclusive | PASS | shape + receipt | verified | rcpt_DYQ9S10RL977IYTL4W2MKVQX63 | shape only: scored={"temp_max_c": 12.2}, no reference rule |
| EVENT_OUTCOME_RESOLUTION_GENERAL | rejected | FAIL | shape + receipt | unresolved | - | shape only: scored={"resolved_yes": false}, no reference rule |
| SECURITY_REVIEW_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"vulnerability_count": null}, no reference rule |
| SENSOR_TELEMETRY_VERIFY_GENERAL | inconclusive | FAIL | shape + receipt | unverified | - | shape only: scored={"value": null}, no reference rule |

Counts: approved 32 (PASS 31, FAIL 1, CHECK 0); rejected 13 (PASS 12, FAIL 1, CHECK 0); inconclusive 14 (PASS 12, FAIL 2, CHECK 0)
