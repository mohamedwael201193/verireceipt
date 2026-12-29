// Payment-context chargeback rubric for TRANSACTION_RISK_GENERAL free text.
// Pure, deterministic regex parsing. Nothing is guessed: text no rule covers is listed as not assessed.
// Points are kept in integer hundredths so sums never carry float noise.

export const PAYMENT_RUBRIC = [
  'Rule-based heuristic on a 0 to 1 scale, NOT a calibrated chargeback probability. Score = min(1.00, sum of points), 2 decimals.',
  'Amount (USD): under 100 = 0.00; 100 to 499 = 0.05; 500 to 999 = 0.10; 1,000 to 2,499 = 0.20; 2,500 and above = 0.30.',
  'Velocity with a window: window up to 60 minutes: 5 or more = 0.30, 3 to 4 = 0.15, 2 = 0.05; window over 60 minutes up to 24 hours: 5 or more = 0.10, else 0; window over 24 hours = 0. No window given: 5 or more = 0.10, else 0.',
  'Chargeback history: 2 or more prior = 0.30; 1 prior = 0.20; none = 0; mentioned without a count = 0.',
  'Merchant category (closed lists): high-risk goods (electronics, jewelry, gift or prepaid cards, crypto, digital goods, video games, gaming credits, money or wire transfer, gambling, casino, luxury, watches) = 0.15; medium (travel, airline, flights, hotel, tickets, apparel, clothing, sneakers, furniture, online marketplace) = 0.05; low (grocery, utilities, pharmacy, restaurant, fuel, subscription, insurance, tuition, donation) = 0.00.',
  'Flags, each only when asserted and not negated: card not present, online or e-commerce = 0.05; first-time or new customer, new account, first purchase = 0.05; cross-border, international or foreign = 0.05; billing and shipping mismatch = 0.10; high-risk country = 0.10; 3-D Secure or AVS match = 0.00 (recorded as mitigating context, nothing subtracted).',
  'Named behaviours, read clause by clause and dropped when the clause denies them (not, no, without, never, unless, rather than, instead of): account opened or aged under 24 hours = 0.15; conversion to a privacy coin = 0.20; conversion completed within 10 minutes = 0.15; withdrawal or transfer to an unhosted or self-custodied wallet = 0.20; AVS mismatch = 0.10; CVV failure or mismatch = 0.10; shipping to a freight forwarder = 0.10; minAmountOut set to zero = 0.15; submission directly to the public mempool = 0.10.',
  'Levels: under 0.25 LOW, under 0.50 MEDIUM, under 0.75 HIGH, otherwise CRITICAL. Inputs without a dollar amount and at least one other payment signal are not scored by this rubric.',
].join('\n');

export interface PaymentSignal { signal: string; hundredths: number; value: string }
export interface PaymentAssessment {
  score: number; // 0..1, two decimals
  signals: PaymentSignal[];
  notAssessed: string[];
  parsed: Record<string, unknown>;
}

const pts = (h: number): string => '+' + (h / 100).toFixed(2);
export function formatPoints(h: number): string { return pts(h); }

const HIGH = ['electronics', 'jewelry', 'jewellery', 'gift cards?', 'prepaid cards?', 'crypto', 'cryptocurrency', 'digital goods', 'video games?', 'gaming credits', 'money transfer', 'wire transfer', 'gambling', 'casino', 'luxury', 'watches'];
const MEDIUM = ['travel', 'airline', 'flights?', 'hotel', 'tickets?', 'apparel', 'clothing', 'sneakers', 'furniture', 'online marketplace'];
const LOW = ['groceries', 'grocery', 'utilities', 'utility bill', 'pharmacy', 'restaurant', 'fuel', 'gas station', 'subscription', 'insurance', 'tuition', 'donation'];
const catRe = (words: string[]) => new RegExp('\\b(?:' + words.join('|') + ')\\b', 'i');
const CATS: { re: RegExp; h: number }[] = [{ re: catRe(HIGH), h: 15 }, { re: catRe(MEDIUM), h: 5 }, { re: catRe(LOW), h: 0 }];

const AMOUNT_SYMBOL = /\$\s?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.([0-9]{1,2}))?/;
const AMOUNT_WORD = /(?<![0-9,.$])([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.([0-9]{1,2}))?\s*(?:usd|dollars?)\b/i;
const VELOCITY = /(?<![0-9,.$])(\d+)\s+(?:attempts?|transactions?|purchases?|authori[sz]ations?|tries)\s+(?:in|within|over)\s+(?:the\s+(?:last|past)\s+)?(\d+)\s*(minutes?|mins?|hours?|hrs?|days?)/i;
// Bare counts need an attempt word: "$500 purchase" must never read as 500 purchases.
const VELOCITY_BARE = /(?<![0-9,.$])(\d+)\s+(?:attempts?|authori[sz]ations?|tries)\b/i;
const CB_COUNT = /(?<![0-9,.$])(\d+)\s+(?:(?:prior|previous|past)\s+)?chargebacks?/i;
const CB_ZERO = /\b(?:no\s+(?:prior\s+|previous\s+|past\s+)?chargebacks?|zero\s+(?:prior\s+|previous\s+|past\s+)?chargebacks?|clean\s+chargeback\s+history)\b/i;
const CB_HISTORY = /\bchargebacks?\s+history\b|\bhistory\s+of\s+chargebacks?\b|\b(?:prior|previous|past)\s+chargebacks?\b/i;
const NEGATION = /\b(?:not|no|without|never|unless)\b/i;

interface Flag { name: string; h: number; re: RegExp; mitigating?: boolean }
const FLAGS: Flag[] = [
  { name: 'CARD_NOT_PRESENT_ONLINE', h: 5, re: /\bcnp\b|\bonline\b|\be-?commerce\b/i },
  { name: 'NEW_CUSTOMER', h: 5, re: /\b(?:first-?time customer|new customer|new account|first purchase)\b/i },
  { name: 'CROSS_BORDER', h: 5, re: /\b(?:cross-?border|international|foreign)\b/i },
  { name: 'BILLING_SHIPPING_MISMATCH', h: 10, re: /\b(?:billing|shipping)\b.*\b(?:mismatch(?:ed)?|differs?|different|mismatch)\b|\bmismatch(?:ed)?\b.*\b(?:billing|shipping)\b/i },
  { name: 'HIGH_RISK_COUNTRY', h: 10, re: /\bhigh-?risk countr(?:y|ies)\b/i },
  { name: 'THREE_DS_OR_AVS_PASSED', h: 0, re: /\b(?:3-?d secure passed|3ds passed|avs match(?:ed)?)\b/i, mitigating: true },
];

/** BEHAVIOURS NAMED IN THE ASK (2026-12-29). The pool's TRANSACTION_RISK asks are prose scenarios, and the signals
 *  that decide them are behaviours - a four-minute-old account, a privacy coin, an unhosted wallet, an AVS mismatch -
 *  none of which the chargeback rubric priced. Each is a disclosed heuristic with a published weight, asserted only
 *  when the text states it, and negated wording is excluded by the same rule the flags use. Nothing here is a
 *  probability: the points are the rubric, and the answer names which ones fired. */
interface Behaviour { name: string; h: number; re: RegExp }
/** Negation for a behaviour, wider than NEGATION: a phrase can deny a behaviour without a negative word - "withdrawal
 *  to a KYC'd exchange RATHER THAN an unhosted wallet", "paid to a custodial account INSTEAD OF an unhosted wallet". */
const BEHAVIOUR_NEGATION = /\b(?:not|no|without|never|unless|rather than|instead of)\b/i;
const BEHAVIOURS: Behaviour[] = [
  { name: 'ACCOUNT_AGE_UNDER_24H', h: 15, re: /\b(?:account\s+(?:age|aged|opened|created)\s+(?:of\s+)?(?:\d+\s*(?:minutes?|mins?|hours?|hrs?)|under\s+24\s*hours?|less\s+than\s+24\s*hours?)|newly\s+opened\s+account|(?:\d+)\s*(?:minutes?|mins?)\s+old)\b/i },
  { name: 'PRIVACY_COIN_CONVERSION', h: 20, re: /\b(?:privacy\s+coins?|monero|xmr|zcash|zec)\b/i },
  { name: 'CONVERSION_UNDER_10_MIN', h: 15, re: /\b(?:converts?|converted|conversion|swaps?|swapped)\b[^.]{0,40}\bwithin\s+(?:\d+|a\s+few|several)\s*(?:minutes?|mins?)\b/i },
  { name: 'UNHOSTED_WALLET_WITHDRAWAL', h: 20, re: /\b(?:unhosted|self-?custod(?:y|ial)|non-?custodial|external\s+wallet)\b/i },
  { name: 'AVS_MISMATCH', h: 10, re: /\bavs\s+(?:mismatch|fail(?:ed|ure)?|not\s+match(?:ed)?)\b/i },
  { name: 'CVV_FAILURE', h: 10, re: /\bcvv\s+(?:fail(?:ed|ure)?|mismatch|invalid)\b/i },
  { name: 'FREIGHT_FORWARDER', h: 10, re: /\bfreight\s+forward(?:er|ing)\b/i },
  { name: 'MIN_AMOUNT_OUT_ZERO', h: 15, re: /\bmin(?:imum)?\s*amount\s*out\s*(?:is\s*)?(?:set\s+to\s+)?0\b|\bminamountout\s*(?:=|:)?\s*0\b/i },
  { name: 'PUBLIC_MEMPOOL_SUBMIT', h: 10, re: /\bpublic\s+mempool\b/i },
];
export const BEHAVIOUR_NAMES: ReadonlySet<string> = new Set(BEHAVIOURS.map((b) => b.name));

function amountHundredths(text: string): { usd: number; display: string } | null {
  const m = AMOUNT_SYMBOL.exec(text) ?? AMOUNT_WORD.exec(text);
  if (!m) return null;
  const whole = m[1].replace(/,/g, '');
  if (whole.length > 12) return null;
  const usd = Number(whole + (m[2] ? '.' + m[2].padEnd(2, '0') : ''));
  const shown = Number(whole).toLocaleString('en-US') + (m[2] ? '.' + m[2].padEnd(2, '0') : '');
  return { usd, display: shown };
}
function amountPoints(usd: number): number { return usd < 100 ? 0 : usd < 500 ? 5 : usd < 1000 ? 10 : usd < 2500 ? 20 : 30; }
const UNIT_MIN: [RegExp, number][] = [[/^m/i, 1], [/^h/i, 60], [/^d/i, 1440]];
function velocityPoints(count: number, windowMin: number | null): number {
  if (windowMin === null) return count >= 5 ? 10 : 0;
  if (windowMin <= 60) return count >= 5 ? 30 : count >= 3 ? 15 : count === 2 ? 5 : 0;
  if (windowMin <= 1440) return count >= 5 ? 10 : 0;
  return 0;
}

/** Brief 21 amendment: a top-level JSON object carrying a vendor string and a numeric
 * amount field is payment context, with the amount taken from that field. Prose that
 * does not parse as such an object keeps its existing classification byte-for-byte. */
function jsonPayment(text: string): { usd: number; display: string; field: string } | null {
  let obj: unknown;
  try { obj = JSON.parse(text.trim()); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, unknown>;
  if (typeof r.vendor !== "string" || r.vendor.trim() === "") return null;
  for (const field of ["amount_usd", "amount"]) {
    const v = r[field];
    if (typeof v === "number" && v >= 0) {
      const usd = Math.round(v * 100) / 100;
      return { usd, display: usd.toLocaleString("en-US", { maximumFractionDigits: 2 }), field };
    }
  }
  return null;
}

/** Null unless the text has a dollar amount AND at least one more payment signal group. */
export function assessPayment(text: string): PaymentAssessment | null {
  const json = jsonPayment(text);
  const amount = json ? { usd: json.usd, display: json.display } : amountHundredths(text);
  if (!amount) return null;
  const signals: PaymentSignal[] = [];
  const parsed: Record<string, unknown> = { amount_usd: amount.usd };
  // A JSON object with a vendor and an amount is payment context on its own; a prose
  // input still needs a second signal group before it is scored.
  let other = json !== null;
  if (json) { parsed.source = 'json_object'; parsed.amount_field = json.field; }
  const covered = (clause: string) => clause.length > 0;
  void covered;

  // velocity
  let vText: string | null = null;
  const vm = VELOCITY.exec(text);
  if (vm) {
    const count = Number(vm[1]), n = Number(vm[2]);
    const unit = vm[3], minutes = n * (UNIT_MIN.find(([r]) => r.test(unit))?.[1] ?? 1);
    const h = velocityPoints(count, minutes);
    vText = `${count} attempts in ${n} ${unit.toLowerCase()}`;
    signals.push({ signal: 'VELOCITY', hundredths: h, value: vText });
    parsed.velocity = { count, window_minutes: minutes };
    other = true;
  } else {
    const bm = VELOCITY_BARE.exec(text);
    if (bm) {
      const count = Number(bm[1]);
      vText = `${count} attempts, no window given`;
      signals.push({ signal: 'VELOCITY', hundredths: velocityPoints(count, null), value: vText });
      parsed.velocity = { count, window_minutes: null };
      other = true;
    }
  }
  // chargeback history
  const cz = CB_ZERO.exec(text), cc = CB_COUNT.exec(text);
  if (cz || cc) {
    const n = cz ? 0 : Number(cc![1]);
    signals.push({ signal: 'CHARGEBACK_HISTORY', hundredths: n >= 2 ? 30 : n === 1 ? 20 : 0, value: `${n} prior chargebacks` });
    parsed.chargebacks = n;
    other = true;
  } else if (CB_HISTORY.test(text)) {
    signals.push({ signal: 'CHARGEBACK_HISTORY', hundredths: 0, value: 'mentioned without a count' });
    parsed.chargebacks = 'unspecified';
    other = true;
  }
  // merchant category: earliest mention across the closed lists
  let best: { idx: number; h: number; word: string } | null = null;
  for (const c of CATS) { const m = c.re.exec(text); if (m && (best === null || m.index < best.idx)) best = { idx: m.index, h: c.h, word: m[0].toLowerCase() }; }
  if (best) { signals.push({ signal: 'MERCHANT_CATEGORY', hundredths: best.h, value: best.word }); parsed.merchant_category = best.word; other = true; }
  // flags, clause by clause
  const clauses = text.split(/(?:[;!\n]+|\.(?=\s|$)|,\s+|\s+(?:and|but)\s+)/i).map(x => x.trim()).filter(Boolean);
  const flagsHit = new Set<string>();
  const behavioursHit = new Set<string>();
  // FLAGS AND BEHAVIOURS TAKE THE SAME RULE: a clause carrying a negation is dropped before any signal in it is read.
  // The behaviour scan used to sit BELOW the `if (!other) return null;` guard, so its own `other = true` was dead code
  // and a text whose only signals were behaviours still fell through to the scenario path - the shape this change
  // exists for. It also used a 12-character lookback that caught "no privacy coin" and missed "rather than",
  // "instead of" and every other way English negates. BEHAVIOUR_NEGATION adds those forms, and the caller-facing
  // promise is narrowed to what the rule actually does.
  for (const clause of clauses) {
    let c = clause.replace(/\bcard[- ]not[- ]present\b/gi, 'cnp').replace(/\b(?:do|does) not match\b/gi, 'mismatch');
    if (NEGATION.test(c)) continue;
    for (const f of FLAGS) {
      if (flagsHit.has(f.name) || !f.re.test(c)) continue;
      flagsHit.add(f.name);
      signals.push({ signal: f.name, hundredths: f.h, value: f.mitigating ? 'mitigating context, no subtraction' : 'asserted' });
      other = true;
    }
    if (BEHAVIOUR_NEGATION.test(c)) continue;
    for (const b of BEHAVIOURS) {
      if (behavioursHit.has(b.name)) continue;
      const m = b.re.exec(c);
      if (!m) continue;
      behavioursHit.add(b.name);
      signals.push({ signal: b.name, hundredths: b.h, value: m[0].replace(/\s+/g, ' ').trim() });
      parsed[b.name.toLowerCase()] = m[0];
      other = true;
    }
  }
  if (!other) return null;
  signals.unshift({ signal: 'AMOUNT', hundredths: amountPoints(amount.usd), value: amount.display + ' USD' });
  parsed.flags = [...flagsHit];
  // clauses no rule touched
  // A CLAUSE A BEHAVIOUR RULE READ IS NOT UNASSESSED (2026-12-29). This predicate checked the amount, velocity,
  // chargeback, category and flag rules but not BEHAVIOURS, so a text that priced "AVS mismatch" in the answer still
  // carried "AVS mismatch" in not_assessed beside a notice saying uncovered details were not assessed. The answer and
  // the field contradicted each other in one body. A behaviour clause is read whether it fires or is denied, the same
  // way a flag clause is, so the whole rule set is consulted here.
  const notAssessed: string[] = [];
  // Clause-level not-assessed notes are a prose device; a structured blob is not split into clauses.
  for (const clause of (json ? [] : clauses)) {
    const c = clause.replace(/\bcard[- ]not[- ]present\b/gi, 'cnp');
    const touched = AMOUNT_SYMBOL.test(c) || AMOUNT_WORD.test(c) || VELOCITY_BARE.test(c) || CB_COUNT.test(c) || CB_ZERO.test(c) || CB_HISTORY.test(c)
      || CATS.some(x => x.re.test(c)) || FLAGS.some(f => f.re.test(c.replace(/\b(?:do|does) not match\b/gi, 'mismatch')))
      || BEHAVIOURS.some(b => b.re.test(c));
    if (!touched && notAssessed.length < 5) notAssessed.push(clause.length > 80 ? clause.slice(0, 80) : clause);
  }
  const total = Math.min(100, signals.reduce((n, s) => n + s.hundredths, 0));
  return { score: total / 100, signals, notAssessed, parsed };
}
