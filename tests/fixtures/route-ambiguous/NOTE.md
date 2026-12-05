# Provenance

Real captures, unedited.

- `open-meteo-times-square.json`, `open-meteo-central-park.json` — the city-geocoder bodies captured
  inside the live route receipt `rcpt_*` of the 2026-12-05 02:31 EET Times Square to Central Park
  request (the answer that resolved Central Park to New Jersey, 178.1 km away).
- `photon-times-square.json`, `photon-central-park.json` — live `https://photon.komoot.io/api/`
  captures for the same two names (`limit=10&lang=en`), retrieved 2026-12-05.

They show the real defect: for "Central Park" the city index holds only small populated places
(Washington, Georgia, New Jersey, Virginia, New Hampshire, Wisconsin) and not the New York park,
while the street geocoder's own rank-1 row for the name is the park.

- `open-meteo-highland-park.json`, `photon-highland-park.json` — live captures for "Highland Park",
  retrieved 2026-12-05. The city index returns only small towns of that name (Illinois 29,743, New Jersey
  14,347, Michigan, Pennsylvania, Florida) and the street geocoder's rank-1 row is Highland Park, Illinois,
  typed `city` (place=town). This is the case where a shared name is a real town, so proximity must still
  decide and the landmark rule must not fire.
