// The published WMO weather-code vocabulary, in ONE place.
//
// WHY THIS MODULE EXISTS (2026-12-15): the forecast path and the archive path each carried their own transcription of
// this table - WMO_CONDITIONS in src/handlers/weatherForecast.ts and WMO_DAY in src/handlers/openMeteoArchive.ts. They
// agreed on the day this module was written (29 entries each) and nothing compared them: a new code added to the
// forecast table, plus its line in that table's own vocabulary test, left all 14 tests across both files green while the
// archive table did not have the code. The archive would then describe a published code it did not know, which is the
// false claim this pair of changes exists to stop. Two copies of a vocabulary that must agree is the defect; the
// agreement itself was never the point.
//
// The keys are the codes Open-Meteo publishes as "wmo code"; the values are the source's own words, so an answer can say
// what the source said rather than inventing a description. An unknown code yields no entry, and every caller already
// falls back to naming the raw code rather than guessing a condition.
//
// NOT MERGED HERE: the MET fallback vocabulary in src/handlers/metForecast.ts. It is a different key space - MET symbol
// numbers to words - and forcing it into this table would put two vocabularies under one name.
export const WMO_CONDITION_BY_CODE: Record<number, string> = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "depositing rime fog",
  51: "light drizzle", 53: "moderate drizzle", 55: "dense drizzle",
  56: "light freezing drizzle", 57: "dense freezing drizzle",
  61: "slight rain", 63: "moderate rain", 65: "heavy rain",
  66: "light freezing rain", 67: "heavy freezing rain",
  71: "slight snowfall", 73: "moderate snowfall", 75: "heavy snowfall", 77: "snow grains",
  80: "slight rain showers", 81: "moderate rain showers", 82: "violent rain showers",
  85: "slight snow showers", 86: "heavy snow showers",
  95: "thunderstorm", 96: "thunderstorm with slight hail", 97: "heavy thunderstorm", 99: "thunderstorm with heavy hail",
};
