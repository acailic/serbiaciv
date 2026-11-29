// A regional gate in the browser: a visitor whose connection the lookup places in a blocked country gets #geo-block
// (index.html) over the page and <html data-geo="blocked">; every other visitor sees nothing of it.
//
// The country comes from Cloudflare's trace endpoint, which answers a plain-text "loc=XX" to any origin, needs no key
// and has no quota; Cloudflare lists Kosovo and Metohija as XK and Albania as AL. The verdict is kept in localStorage
// for TTL_MS, so a visit does not ask again. Every failure lets the visitor through and caches nothing: no lookup
// (offline, the request blocked, an answer after timeoutMs), a non-2xx answer, a body without loc=, storage that
// cannot be read or written. It is a mask, not a barrier: the data is in the page whatever the script does, and a VPN,
// a disabled script or a blocked request walks through it. A real block needs the edge (Cloudflare in front of a
// custom domain).
//
//   parseTrace(text)                    the "loc=" code of a trace body, or null
//   isBlocked(country, blocked?)        whether the country is on the list
//   lookup({ url, fetch, timeoutMs })   Promise of the country code, or null when it cannot be had
//   readVerdict(storage, now?)          the cached country, or null when there is none or it is stale
//   installGeoGate({ … })               the gate of this page: Promise of "blocked" | "allowed" | "unknown"

export const TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
export const BLOCKED_COUNTRIES = Object.freeze(["XK", "AL"]);
export const STORAGE_KEY = "serbiaciv.geo";
export const TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 4000;

/** The `loc=` country code of a cdn-cgi/trace body ("ip=…\nloc=RS\n…"), uppercase; null without one. */
export function parseTrace(text) {
  const m = /^loc=([A-Za-z]{2})\r?$/m.exec(String(text ?? ""));
  return m ? m[1].toUpperCase() : null;
}

/** Whether `country` is on the blocked list; no country (null) is never blocked. */
export function isBlocked(country, blocked = BLOCKED_COUNTRIES) {
  return country != null && blocked.includes(String(country).toUpperCase());
}

/**
 * The visitor's country code from the trace endpoint, or null when it cannot be had: the answer takes longer than
 * `timeoutMs`, is not 2xx, or has no `loc=` line. Never throws.
 */
export async function lookup({ url = TRACE_URL, fetch: fetchFn = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof fetchFn !== "function") return null;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), timeoutMs);
  try {
    const r = await fetchFn(url, { signal: controller?.signal, cache: "no-store" });
    return r?.ok ? parseTrace(await r.text()) : null;
  } catch {
    return null; // offline, blocked by the browser or the network, or abandoned by the timer: the visitor passes
  } finally {
    clearTimeout(timer);
  }
}

/** The country cached by an earlier visit, or null when there is none, it is unreadable, or it is older than TTL_MS. */
export function readVerdict(storage, now = Date.now()) {
  try {
    const v = JSON.parse(storage?.getItem(STORAGE_KEY) || "null");
    const age = now - v?.at;
    if (typeof v?.country !== "string" || !(age >= 0) || age > TTL_MS) return null;
    return v.country;
  } catch {
    return null;
  }
}

function writeVerdict(storage, country, now) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify({ country, at: now }));
  } catch {
    /* storage blocked (private mode, a sandbox): the next visit asks again */
  }
}

function safeStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // a sandboxed page: every visit asks again
  }
}

/**
 * The gate of this page. A cached verdict acts at once; otherwise the lookup runs beside the start-up and nothing
 * waits for it. Shows #geo-block when the country is blocked, and always marks <html data-geo> with the outcome for
 * a stylesheet or a test. Resolves to "blocked", "allowed" or "unknown" (no answer: the visitor passes). `doc`,
 * `fetch`, `storage`, `blocked`, `now` are injectable for the tests.
 */
export function installGeoGate({ doc = globalThis.document, fetch: fetchFn = globalThis.fetch, storage, url = TRACE_URL,
  blocked = BLOCKED_COUNTRIES, now = Date.now, timeoutMs = TIMEOUT_MS } = {}) {
  const store = storage === undefined ? safeStorage() : storage;
  const finish = (outcome) => {
    const overlay = doc?.getElementById("geo-block");
    if (outcome === "blocked" && overlay) overlay.hidden = false;
    if (doc?.documentElement?.dataset) doc.documentElement.dataset.geo = outcome;
    return outcome;
  };
  const verdict = (country) => (isBlocked(country, blocked) ? "blocked" : "allowed");
  const cached = readVerdict(store, now());
  if (cached !== null) return Promise.resolve(finish(verdict(cached)));
  return lookup({ url, fetch: fetchFn, timeoutMs }).then((country) => {
    if (country === null) return finish("unknown");
    writeVerdict(store, country, now());
    return finish(verdict(country));
  });
}
