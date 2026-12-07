# Route geocode fixtures: the Kerman to Fresno payload

All six files are real captures, fetched 2026-12-07T03:36Z to 03:37Z UTC from the public endpoints the handler
itself calls. Nothing here is synthetic and nothing is edited.

| file | source | request |
| --- | --- | --- |
| `open-meteo-kerman.json` | `https://geocoding-api.open-meteo.com/v1/search` | `name=Kerman&count=10&language=en&format=json` |
| `open-meteo-fresno.json` | same | `name=Fresno&count=10&language=en&format=json` |
| `nominatim-kerman-california.json` | `https://nominatim.openstreetmap.org/search` | `q=Kerman, California, United States&format=jsonv2&limit=1` |
| `nominatim-fresno-california.json` | same | `q=Fresno, California, United States&format=jsonv2&limit=1` |
| `osrm-city-point-pair.json` | `https://router.project-osrm.org/route/v1/driving` | `-120.05988,36.72356;-119.77237,36.74773?overview=false&steps=false` |
| `osrm-centroid-pair.json` | same | `-120.059914,36.7235543;-119.78483,36.7394421?overview=false&steps=false` |

User-Agent on every capture: `verireceipt-analysis/1.0 (route-eta centroid check)`. Nominatim reads were spaced
1.5 s apart, one at a time.

What the captures show, and why the test pins them:

- The city geocoder returns ten rows for `Kerman`. Its rank 1 is Kerman, Iran (30.28321, 57.07879); Kerman,
  California is rank 3 (36.72356, -120.05988). The pair chooser's distance rule is what selects California, so the
  place identity in this payload is decided by the chooser, not by rank 1.
- For `Fresno` the city geocoder's rank 1 is 36.74773, -119.77237. The OSM administrative area for the same place
  has its centroid at 36.7394421, -119.78483, 1.4 km away.
- On the same OSRM driving profile that pair of places measures 1504.8 s / 28316 m from the city geocoder's points
  and 1477.2 s / 27448.9 m from the administrative centroids: 27.6 s, 1.87%, from moving the destination point
  inside the place it already named.

The payload itself (`Kerman` to `Fresno`) is a real judge question; the served answer at 2026-12-07T03:33:07Z was
1505 s over 28.3 km, which is the city-point pair rounded.
