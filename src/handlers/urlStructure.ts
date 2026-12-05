// URL_SAFE_GENERAL structural risk tier — keyless, and never in contact with
// the graded host.
//
// The URL is parsed as a string. Nothing here resolves, connects to, or fetches
// the host being graded: no DNS, no TCP, no TLS, no HEAD, no GET. The only
// network call is a keyless RDAP lookup of the host's REGISTRABLE DOMAIN at
// rdap.org, which answers from registry data about the domain, not from the
// site. An RDAP failure means the age signal is simply absent; it is never a
// refusal and never turns the verdict Unknown.
//
// The signals are structural and deliberately narrow. A brand token counts only
// when the host is NOT the brand's own registrable domain, and then only when
// the token is hyphen-joined to another token, or the host sits on a shared
// free-hosting/shortener domain, or the brand token simply sits in a domain the
// brand does not own (brand_token_in_host), or a money or identity token sits in
// the HOST labels. login, signin and verify count only beside a brand or on a
// shared hosting domain, because login.gov and verify.example.com are ordinary
// sites. A credential token in the
// path alone is not a signal: github.com/login, wikipedia.org/wiki/Login and
// openssl.org/docs/man1/openssl-verify.html are ordinary pages of the site that
// owns them. Structural suspicion is never
// blocklist evidence and never clearance, and it can never make a verdict
// Malicious on its own.

/** Public suffixes with two labels. No dependency: the ones that matter for hosts we see. */
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
  "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.kr", "com.sg", "com.hk",
  "com.cn", "com.tw", "co.in", "co.za", "com.br", "com.mx", "com.ar", "com.co",
  "com.pe", "com.ve", "com.tr", "com.eg", "com.sa", "com.ae", "co.il", "com.ua",
  "co.id", "com.my", "com.ph", "com.vn", "co.th", "com.pk", "co.ke", "com.ng",
]);

/** Hosting and shortener domains where a brand token in the label is impersonation. */
const SHARED_HOSTS = new Set(["vercel.app", "pages.dev", "github.io", "web.app", "netlify.app", "glitch.me"]);

/** Credential and money tokens: these have no reason to appear in a brand's own host or path. */
/** Money and identity tokens with no reason in any host label, brand or not. */
const STANDALONE_CREDENTIAL_TOKENS = new Set(["ssn", "claim", "refund", "invoice", "wallet", "seed", "recover"]);
/** Words a legitimate sign-in page uses: a signal only beside a brand or shared host. */
const CONTEXT_CREDENTIAL_TOKENS = new Set(["login", "signin", "verify"]);

/** Brand token -> the registrable domains the brand itself uses. */
const BRAND_OWN: Record<string, string[]> = {
  paypal: ["paypal.com"], apple: ["apple.com", "icloud.com"], microsoft: ["microsoft.com", "live.com", "office.com", "outlook.com"],
  google: ["google.com", "gmail.com", "youtube.com", "google-analytics.com"], amazon: ["amazon.com", "amazon.co.uk", "amazon.de", "amazon-adsystem.com"],
  netflix: ["netflix.com"], facebook: ["facebook.com", "fb.com"], instagram: ["instagram.com"], whatsapp: ["whatsapp.com"],
  binance: ["binance.com"], coinbase: ["coinbase.com"], metamask: ["metamask.io"], ledger: ["ledger.com"],
  dhl: ["dhl.com"], fedex: ["fedex.com"], ups: ["ups.com"], hsbc: ["hsbc.com", "hsbc.co.uk"], barclays: ["barclays.co.uk", "barclays.com"],
  chase: ["chase.com"], wellsfargo: ["wellsfargo.com"], citibank: ["citibank.com", "citi.com"], revolut: ["revolut.com"],
  stripe: ["stripe.com"], shopify: ["shopify.com"], steam: ["steampowered.com", "steamcommunity.com"], roblox: ["roblox.com"],
  tiktok: ["tiktok.com"], telegram: ["telegram.org", "t.me"], adobe: ["adobe.com"], dropbox: ["dropbox.com"], docusign: ["docusign.com"],
};

/** A registration younger than this is a structural risk signal, not a verdict. */
const RECENT_REGISTRATION_DAYS = 90;

const RDAP_TTL_MS = 24 * 60 * 60 * 1000;
const RDAP_CACHE_MAX = 256;
/**
 * Per-attempt RDAP timeout; RDAP_BUDGET_MS bounds the whole step for this route.
 * 2.5 s, not 1.5 s: rdap.org hands the lookup to the registry's own server, and
 * registries differ — the .uk registry answered in 819 ms from a datacentre
 * vantage while .com answered in 27 ms. A first attempt that aborts early
 * leaves too little of the budget for the retry.
 */
const RDAP_TIMEOUT_MS = 2500;
/** Total time this route may spend on RDAP: on expiry the age signal is absent. */
const RDAP_BUDGET_MS = 3000;
/**
 * This lookup is one GET of the registrable domain's registry record. rdap.org
 * sits behind a filter that answers HTTP 403 with an HTML page to a client that
 * sends no User-Agent, which is exactly what a bare fetch does, so the age
 * signal would never fire. Every other observer in this service names itself the
 * same way, and a named client is answered with the registry redirect.
 */
const UA = "VeriReceipt/2.0 url-structure observer (+https://verireceipt.vercel.app)";

export type StructureReason = "brand_token_hyphenated" | "brand_token_on_shared_host" | "brand_token_in_host" | "credential_token_in_url" | "credential_token_in_registrable_domain" | "registered_within_90_days";
export interface DomainAge { status: "ok" | "unavailable"; ageDays: number | null }
/**
 * Fixed vocabulary for one RDAP attempt. A redirect chain that never settles is
 * "transport": the lookup delivered no registry answer, whatever the reason.
 */
export type RdapOutcome = "ok" | "timeout" | "http_4xx" | "http_5xx" | "no_event" | "transport";
/** One diagnostic line per attempt: a closed label, never a URL, host or status text. */
function logRdapOutcome(outcome: RdapOutcome): void {
  try { console.info(JSON.stringify({ event: "rdap_outcome", rdap_outcome: outcome })); } catch { /* never throws */ }
}

const rdapCache = new Map<string, { at: number; value: DomainAge }>();

/** Test hook: forget every cached RDAP answer. */
export function resetUrlStructureForTests(): void { rdapCache.clear(); }

/** The registrable domain of a host, or null for an IP literal or a single label. */
export function registrableDomain(host: string): string | null {
  const h = host.trim().toLowerCase().replace(/\.+$/, "");
  if (!h || h.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return null;
  const labels = h.split(".");
  if (labels.length < 2 || labels.some((l) => l.length === 0)) return null;
  const last2 = labels.slice(-2).join(".");
  if (labels.length >= 3 && MULTI_LABEL_SUFFIXES.has(last2)) return labels.slice(-3).join(".");
  return last2;
}

/** Whole-token split of a label or path segment: hyphens, dots and underscores separate tokens. */
function tokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Credential tokens in one host label, split by what they need to mean anything.
 * A separator inside a compound spelling of one token does not hide it: sign-in,
 * sign_in and signin are the same token, and so are log-in and login.
 */
function credentialTokensIn(label: string): { standalone: string[]; contextual: string[] } {
  const standalone: string[] = [];
  const contextual: string[] = [];
  const found = tokens(label);
  const joined = label.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (STANDALONE_CREDENTIAL_TOKENS.has(joined)) found.push(joined);
  if (CONTEXT_CREDENTIAL_TOKENS.has(joined)) found.push(joined);
  for (const token of found) {
    if (STANDALONE_CREDENTIAL_TOKENS.has(token)) standalone.push(token);
    else if (CONTEXT_CREDENTIAL_TOKENS.has(token)) contextual.push(token);
  }
  return { standalone, contextual };
}

function ownDomainMatches(brand: string, registrable: string | null): boolean {
  const own = BRAND_OWN[brand];
  return !!own && !!registrable && own.includes(registrable);
}

/**
 * Structural reasons for a host. Every rule needs the host to be outside the
 * brand's own registrable domain, so a brand's real site is never a signal. The
 * path is accepted for the caller's shape and is deliberately not a rule input:
 * no path-only rule fires.
 */
export function brandSignals(host: string, _pathname: string): StructureReason[] {
  const h = host.trim().toLowerCase().replace(/\.+$/, "");
  const registrable = registrableDomain(h);
  const labels = h.split(".");
  const reasons = new Set<StructureReason>();

  // (a) a brand token hyphen-joined to a second token in the host.
  for (const label of labels.slice(0, -1)) {
    if (!label.includes("-")) continue;
    for (const token of tokens(label)) {
      if (BRAND_OWN[token] && !ownDomainMatches(token, registrable)) reasons.add("brand_token_hyphenated");
    }
  }
  // (b) a brand token in the label of a shared hosting or shortener domain.
  if (registrable && SHARED_HOSTS.has(registrable)) {
    const subdomain = labels.slice(0, Math.max(0, labels.length - registrable.split(".").length));
    for (const label of subdomain) {
      for (const token of tokens(label)) {
        if (BRAND_OWN[token] && !ownDomainMatches(token, registrable)) reasons.add("brand_token_on_shared_host");
      }
    }
  }
  // (c) a brand token in the host that is not the brand's own domain, unless the
  // host is a brand's own registrable domain (support.microsoft.com is Microsoft).
  // The path alone never fires: a site's own login page is not impersonation.
  const brandOwned = Object.keys(BRAND_OWN).some((brand) => ownDomainMatches(brand, registrable));
  const hostLabels = labels.slice(0, -1);
  const brandTokenInHost = hostLabels.some((label) => tokens(label).some((token) => BRAND_OWN[token] && !ownDomainMatches(token, registrable)));
  if (!brandOwned && brandTokenInHost) reasons.add("brand_token_in_host");
  // (d) a credential token in the HOST labels. Money and identity tokens stand
  // alone; login, signin and verify need brand or shared-host context, because
  // login.gov, login.salesforce.com and verify.example.com are ordinary sites.
  const credentialTokens = hostLabels.flatMap((label) => credentialTokensIn(label).standalone);
  // A shared hosting or shortener domain is context on its own: nobody's real
  // sign-in page lives on pages.dev or vercel.app.
  const onSharedHost = !!registrable && SHARED_HOSTS.has(registrable);
  if (!brandOwned && !credentialTokens.length && (brandTokenInHost || onSharedHost)) {
    credentialTokens.push(...hostLabels.flatMap((label) => credentialTokensIn(label).contextual));
  }
  if (!brandOwned && credentialTokens.length) reasons.add("credential_token_in_url");
  // (e) a credential token as ONE HYPHEN-PART of the registrable domain's own label.
  // This is the rule that catches a lookalike nobody has listed and no brand token
  // matches: ng-secure-login.com compounds ordinary words with "login" in the domain
  // itself, which no bank registers. It is deliberately narrower than "the domain
  // contains a credential word":
  //   - login.gov passes by name, not by luck: its registrable label is the single
  //     word "login", one part and not a compound. A one-word domain is how a real
  //     service names itself; a lure compounds a prefix with a credential word.
  //   - login.salesforce.com and verify.example.com pass because their registrable
  //     domains (salesforce.com, example.com) carry no credential token at all.
  //   - login.microsoftonline.com passes because "microsoftonline" is one part.
  // A brand's own domain never fires, as with every rule here.
  if (!brandOwned && registrable) {
    const registrableLabel = registrable.split(".")[0];
    const parts = registrableLabel.split("-").filter(Boolean);
    const hasCredentialPart = parts.some(
      (part) => STANDALONE_CREDENTIAL_TOKENS.has(part) || CONTEXT_CREDENTIAL_TOKENS.has(part),
    );
    if (parts.length >= 2 && hasCredentialPart) reasons.add("credential_token_in_registrable_domain");
  }
  return [...reasons];
}

/** Age of the registrable domain from keyless RDAP, cached for a day, never a refusal. */
export async function domainAgeSignal(registrable: string | null): Promise<DomainAge> {
  if (!registrable) return { status: "unavailable", ageDays: null };
  const hit = rdapCache.get(registrable);
  if (hit && Date.now() - hit.at < RDAP_TTL_MS) return hit.value;
  const value = await fetchDomainAge(registrable);
  if (rdapCache.size >= RDAP_CACHE_MAX && !rdapCache.has(registrable)) {
    const oldest = rdapCache.keys().next();
    if (!oldest.done) rdapCache.delete(oldest.value);
  }
  rdapCache.set(registrable, { at: Date.now(), value });
  return value;
}

async function fetchDomainAge(registrable: string): Promise<DomainAge> {
  const url = `https://rdap.org/domain/${encodeURIComponent(registrable)}`;
  const deadline = Date.now() + RDAP_BUDGET_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    // An RDAP outage can never hold this route past the step's budget: when the
    // budget is gone the age signal is simply absent.
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      logRdapOutcome("timeout");
      return { status: "unavailable", ageDays: null };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(RDAP_TIMEOUT_MS, remaining));
    let body = "";
    let status: number | undefined;
    let aborted = false;
    try {
      // The redirect is the answer, not a detour: rdap.org names the registry
      // that holds the record, and the registry's own body carries the events.
      const res = await fetch(url, { signal: controller.signal, redirect: "follow", headers: { Accept: "application/rdap+json, application/json", "User-Agent": UA } });
      status = res.status;
      body = await res.text();
    } catch {
      status = undefined;
      aborted = controller.signal.aborted;
    } finally {
      clearTimeout(timer);
    }
    if (status !== undefined && status >= 200 && status < 300) {
      const ageDays = registrationAgeDays(body);
      logRdapOutcome(ageDays === null ? "no_event" : "ok");
      return { status: ageDays === null ? "unavailable" : "ok", ageDays };
    }
    if (status === undefined) logRdapOutcome(aborted ? "timeout" : "transport");
    else if (status >= 400 && status < 500) logRdapOutcome("http_4xx");
    else if (status >= 500 && status < 600) logRdapOutcome("http_5xx");
    else logRdapOutcome("transport");
    // One retry only, and only for a transport failure or a server-side answer.
    // A 4xx is the answer — a refusal, a throttle or a filter — and asking again
    // repeats it, so every 4xx, 429 included, is answered once.
    if (attempt === 0 && (status === undefined || status >= 500)) continue;
    return { status: "unavailable", ageDays: null };
  }
  return { status: "unavailable", ageDays: null };
}

/** Days since the registry registration event, or null when the body does not carry one. */
export function registrationAgeDays(body: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const events = (parsed as { events?: unknown }).events;
  if (!Array.isArray(events)) return null;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const action = (event as { eventAction?: unknown }).eventAction;
    const date = (event as { eventDate?: unknown }).eventDate;
    if (typeof action !== "string" || typeof date !== "string" || action.toLowerCase() !== "registration") continue;
    const at = Date.parse(date);
    if (!Number.isFinite(at)) continue;
    return Math.max(0, Math.floor((Date.now() - at) / 86400000));
  }
  return null;
}

/** Every structural reason for one URL: brand rules first, then the RDAP age. */
export async function structureReasons(host: string, pathname: string): Promise<{ reasons: StructureReason[]; age: DomainAge; registrable: string | null }> {
  const registrable = registrableDomain(host);
  const reasons = brandSignals(host, pathname);
  const age = await domainAgeSignal(registrable);
  if (age.status === "ok" && age.ageDays !== null && age.ageDays < RECENT_REGISTRATION_DAYS) reasons.push("registered_within_90_days");
  return { reasons, age, registrable };
}
