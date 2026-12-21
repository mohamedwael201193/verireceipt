// Pure sanctions-list parsing and fuzzy name matching. Zero I/O, zero
// imports: shared by the live miner handler (sanctionsScreening.ts) and by
// the research desk's independent primary recompute, so both always run the
// exact same algorithm. Moved verbatim out of sanctionsScreening.ts.

export interface ListEntry { list: string; name: string; raw: string; kind: "primary" | "alias";
  /** What the list itself publishes about the entry: the subject type it gives (individual, entity,
   *  vessel, person, enterprise) and the programme or regime it was designated under. Both are copied
   *  from the list, never inferred; absent means the list did not publish it for this entry. */
  type?: string; program?: string }

/** Minimal RFC-4180-ish line splitter: SDN/ALT use quoted fields with
 * embedded commas; "-0- " is OFAC's empty marker. */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((f) => f.trim());
}

export function parseSdn(raw: string): { entries: Map<string, string>; lines: Map<string, string>; meta: Map<string, { type?: string; program?: string }> } {
  const entries = new Map<string, string>();
  const lines = new Map<string, string>();
  const meta = new Map<string, { type?: string; program?: string }>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const f = parseCsvLine(line);
    const num = f[0];
    const name = f[1];
    if (!num || !/^\d+$/.test(num) || !name) continue;
    entries.set(num, name);
    lines.set(num, line.trim());
    // SDN.CSV: ent_num, SDN_Name, SDN_Type, Program, ... "-0- " is OFAC's empty marker, so an
    // unpublished field stays absent rather than becoming a value.
    const clean = (v: string | undefined) => { const t = (v ?? "").trim(); return t && t !== "-0-" ? t.toLowerCase() : undefined; };
    const type = clean(f[2]);
    const program = (f[3] ?? "").trim();
    meta.set(num, { ...(type ? { type } : {}), ...(program && program !== "-0-" ? { program: program.toUpperCase() } : {}) });
  }
  return { entries, lines, meta };
}

export function parseAlt(raw: string): { altNum: string; name: string; raw: string }[] {
  const out: { altNum: string; name: string; raw: string }[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const f = parseCsvLine(line);
    if (!f[0] || !/^\d+$/.test(f[0]) || !f[3]) continue;
    out.push({ altNum: f[0], name: f[3], raw: line.trim() });
  }
  return out;
}

export function parseUn(raw: string): { name: string; raw: string; kind: "primary" | "alias"; type?: string; program?: string }[] {
  const out: { name: string; raw: string; kind: "primary" | "alias"; type?: string; program?: string }[] = [];
  const blocks = raw.match(/<(INDIVIDUAL|ENTITY)>[\s\S]*?<\/\1>/g) ?? [];
  for (const block of blocks) {
    const parts: string[] = [];
    for (const tag of ["FIRST_NAME", "SECOND_NAME", "THIRD_NAME", "FOURTH_NAME", "NAME"]) {
      const m = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(block);
      if (m?.[1]?.trim()) parts.push(m[1].trim());
    }
    // The block tag is the subject type the list publishes; UN_LIST_TYPE is the regime it sits under.
    const type = /^<(INDIVIDUAL|ENTITY)>/.exec(block)?.[1]?.toLowerCase();
    const program = /<UN_LIST_TYPE>([^<]+)<\/UN_LIST_TYPE>/.exec(block)?.[1]?.trim();
    const meta = { ...(type ? { type } : {}), ...(program ? { program } : {}) };
    if (parts.length) {
      out.push({ name: parts.join(" "), raw: block.replace(/\s+/g, " ").slice(0, 1000), kind: "primary", ...meta });
    }
    for (const m of block.matchAll(/<ALIAS_NAME>([^<]+)<\/ALIAS_NAME>/g)) {
      if (m[1]?.trim()) out.push({ name: m[1].trim(), raw: `<ALIAS_NAME>${m[1].trim()}</ALIAS_NAME>`, kind: "alias", ...meta });
    }
  }
  return out;
}

/**
 * EU FSF full consolidated list (XML 1.1). Persons and entities fold into the
 * same stream: each sanctionEntity contributes one primary name (the strong
 * alias when the entry marks one) and one alias entry per remaining nameAlias.
 * Defensive: a block with no usable name is skipped, never guessed.
 */
export function parseEu(raw: string): { name: string; raw: string; kind: "primary" | "alias"; type?: string; program?: string }[] {
  const out: { name: string; raw: string; kind: "primary" | "alias"; type?: string; program?: string }[] = [];
  const blocks = raw.match(/<sanctionEntity\b[\s\S]*?<\/sanctionEntity>/g) ?? [];
  for (const block of blocks) {
    const subject = /<subjectType\b[^>]*\bcode="([^"]*)"/.exec(block)?.[1] ?? "unknown";
    const programme = /<regulation\b[^>]*\bprogramme="([^"]*)"/.exec(block)?.[1]?.trim();
    const meta = { ...(subject !== "unknown" ? { type: subject === "person" ? "individual" : subject === "enterprise" ? "entity" : subject } : {}), ...(programme ? { program: programme } : {}) };
    const aliases = [...block.matchAll(/<nameAlias\b([^>]*?)\/?>/g)].map((m) => m[1] ?? "");
    const names = aliases.map((attrs) => {
      const get = (key: string) => new RegExp(`\\b${key}="([^"]*)"`).exec(attrs)?.[1]?.trim() ?? "";
      const parts = [get("firstName"), get("middleName"), get("lastName")].filter(Boolean);
      return { name: get("wholeName") || parts.join(" "), strong: /\bstrong="true"/.test(attrs) };
    }).filter((n) => n.name.length > 0);
    if (names.length === 0) continue;
    const primary = (names.find((n) => n.strong) ?? names[0]).name;
    out.push({ name: primary, raw: `<sanctionEntity subjectType="${subject}"> ${block.replace(/\s+/g, " ").slice(0, 1000)}`, kind: "primary", ...meta });
    for (const n of names) {
      if (n.name !== primary) out.push({ name: n.name, raw: `<nameAlias>${n.name}</nameAlias> (EU FSF alias)`, kind: "alias", ...meta });
    }
  }
  return out;
}

export function normalizeName(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    // DOTTED LEGAL FORMS (2026-12-21). "S.A." and "S.p.A." are the same forms as "SA" and "SPA", but the generic
    // non-alphanumeric collapse below splits them into single letters ("s a", "s p a"), which no legal-form token
    // matches - so a dotted abbreviation was a false clear: "Nestle S.A." vs "NESTLE" never stripped its suffix.
    // A run of single letters separated by dots becomes one token. This cannot touch an ordinary word, and both
    // sides are normalised the same way, so it changes what matches, never how a pair is compared.
    .replace(/\b(?:[a-z]\.){2,}[a-z]?\.?/g, (m) => m.replace(/\./g, ""))
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/** Legal-form tokens are jurisdiction boilerplate, not identity: the
 * company behind "PJSC MTS BANK" is MTS BANK. They are dropped from both
 * names before scoring (graded receipt rcpt_2ZJWV2G5XZDSTWD2YZK98VEJIF:
 * "MTS BANK" scored 0.8 against the SDN alias "PJSC MTS BANK" and stayed
 * under the 0.85 threshold on the legal-form token alone). */
const LEGAL_FORM_TOKENS = new Set([
  "pjsc", "jsc", "ojsc", "cjsc", "pao", "oao", "zao", "ao", "llc", "ooo",
  "ltd", "limited", "inc", "corp", "corporation", "co", "company", "plc",
  "sa", "ag", "gmbh", "nv", "bv", "public", "joint", "stock",
  // NATIONAL FORMS (2026-12-18). Estonian "OU" was missing, and that alone turned a listed entity into a clear:
  // matchScore("Garantex Europe","GARANTEX EUROPE OU") scored 0.8333 against the 0.85 threshold while
  // "Garantex Europe OU" scored 1, so the shortened form answered "no match" for an OFAC SDN designation. The
  // feed asks both forms. These are suffixes only; a name made entirely of them keeps its tokens (see
  // withoutLegalForms), so the rule cannot collapse two legal-form-only names into a match.
  // Suffixes only, and only the unambiguous ones: "as", "ab" and "sp" are dropped deliberately because they are
  // also ordinary words inside brand names. The equal-core rule still requires the stripped cores to be IDENTICAL,
  // so this can only turn a true same-core pair into a match - it cannot lift a different-core pair to 1, which is
  // the property the 39,528-name measurement above established and this list does not change.
    // "spa" is deliberately NOT here (reviewer, 21 Dec): it is an ordinary English word, and stripping it turned
  // "Canyon Ranch Spa" vs "CANYON RANCH" from 0.8 to 1.0, "Bali Spa" vs "BALI" from 0.667 to 1.0 and "Wellness Spa
  // Resort" vs "WELLNESS RESORT" from 0.8 to 1.0 - three false matches on the intent where a match is an allegation.
  // It did not buy the Italian form either: "Eni S.p.A." vs "ENI" was still 0.4, because the dotted spelling is how
  // OFAC usually writes it. The dotted forms are handled in normalizeName instead, which fixes the ones that can be
  // fixed without turning a word into a legal suffix.
  "ou", "oy", "ehf", "sarl", "sas", "srl", "doo", "dooel", "kft", "zrt", "sro",
]);

/** A name that stripping would empty keeps its tokens: two legal-form-only
 * names must never collapse into an empty-string "match". */
function withoutLegalForms(tokens: string[]): string[] {
  const kept = tokens.filter((t) => !LEGAL_FORM_TOKENS.has(t));
  return kept.length ? kept : tokens;
}

/** One normalized pair: max of Sørensen-Dice on the token sets and
 * normalized Levenshtein on the whole string. */
function pairScore(a: string, b: string): number {
  if (a === b) return 1;
  const ta = a.split(" ");
  const tb = b.split(" ");
  // Distinct tokens on both sides: a token the query repeats ("Mohammed Mohammed") is
  // one token, not two, so the intersection can never be larger than either side and
  // Dice stays inside [0,1]. Counting the query's array against a Set of the candidate's
  // tokens let a repeated token be counted once per repetition while both denominators
  // counted the array, which scored a doubled name above 1 and matched it.
  const setA = new Set(ta);
  const setB = new Set(tb);
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const dice = (2 * inter) / (setA.size + setB.size);
  const lev = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return Math.round(Math.max(dice, lev) * 1e6) / 1e6;
}

/** Slavic patronymic suffixes: the extra token in a listed name that a
 * short public name lacks ("KADYROV, Ramzan Akhmatovich" vs the public
 * "Ramzan Kadyrov"). Covers Russian and common transliteration variants
 * (ovich/ovitch, evich, ovych/evych) and the female forms (ovna/evna,
 * ivna/yivna). */
const PATRONYMIC = /(ovich|ovitch|evich|ovych|evych|ovna|evna|ivna|yivna)$/;

/** The documented score: max of Sørensen-Dice on the token sets and
 * normalized Levenshtein on the whole normalized string — with two
 * legal-form rules on the stripped cores.
 *
 * Equal core: when both names reduce to the SAME token set once legal-form
 * tokens are dropped (same core, differing only in jurisdiction
 * boilerplate like "PJSC MTS BANK" vs "MTS BANK"), the score is 1.
 *
 * Patronymic core: when the query core has at least 2 tokens, each at
 * least 3 characters, every query token appears in the candidate core,
 * and every EXTRA candidate token is a Slavic patronymic, the score is
 * the raw comparison raised to a 0.9 floor. A public short name is the
 * same person as a listed name that only adds a patronymic (graded
 * evidence: prod answered matched=false, best 0.8, for "Ramzan Kadyrov"
 * against SDN #23343 "KADYROV, Ramzan Akhmatovich", tokens
 * {ramzan,kadyrov} vs {kadyrov,ramzan,akhmatovich}, Dice 4/5 = 0.8 under
 * the 0.85 threshold). The floor is 0.9, not 1: a subset is weaker
 * evidence than an equal core. The guard rails are what keep the rule
 * safe (measured on the real SDN+ALT+UN lists, 2026-11-27): a plain
 * subset rule newly lifts 4,419 cross-entity pairs to >=0.85; requiring
 * patronymic-only extras, forward direction, and the 2-token/3-char
 * minimums leaves 19, each a first+last name shared with a genuinely
 * listed person (6 the same person across the UN and OFAC lists, 13 a
 * name collision between two listed individuals). A single-token side
 * never takes this path, tokens shorter than 3 characters never
 * participate, and the reverse direction (a short listed alias inside a
 * longer query) never fires. Anything short of this scores exactly the
 * raw comparison. */
export function matchScore(query: string, candidate: string): number {
  const a = normalizeName(query);
  const b = normalizeName(candidate);
  if (!a || !b) return 0;
  const strippedA = withoutLegalForms(a.split(" "));
  const strippedB = withoutLegalForms(b.split(" "));
  const setA = new Set(strippedA);
  const setB = new Set(strippedB);
  if (setA.size === setB.size && [...setA].every((t) => setB.has(t))) return 1;
  const raw = pairScore(a, b);
  if (
    setA.size >= 2 &&
    [...setA].every((t) => t.length >= 3 && setB.has(t)) &&
    [...setB].every((t) => setA.has(t) || PATRONYMIC.test(t))
  ) {
    return Math.max(raw, 0.9);
  }
  return raw;
}
