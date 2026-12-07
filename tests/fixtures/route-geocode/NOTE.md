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

## Centroid first-row filter captures, 2026-12-07T06:59Z

Three more real captures, used by `tests/route-centroid-filter.test.ts` as the rows the first-row filter has to refuse.
Each fixture is one row, unmodified, taken from a real `format=jsonv2` answer fetched at 06:59Z with `Accept-Language: en`
and User-Agent `verireceipt-analysis/1.0 (route-eta centroid filter check)`. Reads were spaced 1.5-1.6 s apart, one at a
time, per the Nominatim usage policy.

| file | request | row kept |
| --- | --- | --- |
| `nominatim-kermanshah-city.json` | `q=Kermanshah, Iran&format=jsonv2&limit=5` | row 2 of 2, the city (`addresstype` city, `place_rank` 14) |
| `nominatim-kerman-iran-city.json` | `q=Kerman, Iran&format=jsonv2&limit=5` | row 2 of 2, the city (`addresstype` city, `place_rank` 14) |
| `nominatim-bergen-municipality.json` | `q=Bergen, Norway&format=jsonv2&limit=1` | row 1 of 1, `addresstype` municipality, `place_rank` 14 |

What they show:

- Kermanshah's display name contains "kerman" as a substring, and its own name is not "Kerman". A substring test on the
  display name accepts it; a whole-name test on the row's name or the display name's first component does not.
- Kerman, Iran is the same name in the wrong country for a label that says California, United States. Its display name
  carries neither qualifier, so a region/country agreement check refuses it.
- Bergen's OSM row is `addresstype` municipality at `place_rank` 14 - the same rank the Kerman city row carries, so rank
  cannot separate a municipality from a city. In many countries that unit is county-sized, so the type itself is the only
  thing that can exclude it.

## Language captures, 2026-12-07T07:04Z

Two more real captures, from the reviewer's live case: the OSM geocoder answers in the place's own language unless the
request asks for another, and the label this lookup starts from is English.

| file | request | row kept |
| --- | --- | --- |
| `nominatim-munich-english.json` | `q=Munich, Bavaria, Germany&format=jsonv2&limit=1` | `name` Munich, `addresstype` city, `place_rank` 12, `display_name` "Munich, Bavaria, Germany" |
| `nominatim-oslo-municipality.json` | `q=Oslo, Oslo, Norway&format=jsonv2&limit=1` | `name` Oslo, `addresstype` municipality, `place_rank` 14, `display_name` "Oslo, Norway" |

Both with `Accept-Language: en` and the same User-Agent as above, 1.6 s apart, one at a time.

What they show:

- Without `Accept-Language: en` the same two requests answer "München" (Bavaria) and a row whose country component reads
  "Norge". A name comparison against an English label then refuses a correct place, and a receipt says so in prose. The
  handler now sends the header, which is what these captures record.
- Munich's English row is `place_rank` 12 - lower than the province rows and lower than the Kerman city row at 14 - so
  rank cannot stand in for "is a settlement" either. The address type is the only signal, and it is what the filter uses.
- Oslo's English row is a municipality whose name and country both agree with the label. It is refused on the type alone,
  which is the approved trade, and the refusal says exactly that rather than blaming the language.
