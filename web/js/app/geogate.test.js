import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_COUNTRIES, STORAGE_KEY, TTL_MS, TRACE_URL, installGeoGate, isBlocked, lookup, parseTrace,
  readVerdict } from "./geogate.js";

// The body of a real answer, with the line that matters near the end.
const TRACE = "fl=123\nh=www.cloudflare.com\nip=203.0.113.7\nts=1.7e9\nvisit_scheme=https\nuag=Mozilla/5.0\ncolo=BEG\n"
  + "sliver=none\nhttp=http/2\nloc=RS\ntls=TLSv1.3\nsni=encrypted\nwarp=off\ngateway=off\nrbi=off\nkex=X25519\n";

const fakeStorage = () => {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } };
};
const fakeDoc = () => {
  const overlay = { hidden: true };
  return { overlay, getElementById: (id) => (id === "geo-block" ? overlay : null), documentElement: { dataset: {} } };
};
// A fetch that answers `body` with HTTP 200.
const respond = (body, ok = true) => async () => ({ ok, text: async () => body });

test("the country code is the loc= line of a trace body, and nothing else", () => {
  assert.equal(parseTrace(TRACE), "RS");
  assert.equal(parseTrace("ip=1.1.1.1\r\nloc=xk\r\n"), "XK");
  assert.equal(parseTrace("ip=1.1.1.1"), null);
  assert.equal(parseTrace("location=RS"), null);
  assert.equal(parseTrace("<html>blocked</html>"), null);
  assert.equal(parseTrace(""), null);
  assert.equal(parseTrace(null), null);
});

test("only a listed country is blocked, and no country is not", () => {
  assert.deepEqual(BLOCKED_COUNTRIES, ["XK", "AL"]);
  assert.equal(isBlocked("XK"), true);
  assert.equal(isBlocked("xk"), true);
  assert.equal(isBlocked("AL"), true);
  assert.equal(isBlocked("RS"), false);
  assert.equal(isBlocked("XX"), false, "Cloudflare's code for an unknown country");
  assert.equal(isBlocked(null), false);
  assert.equal(isBlocked("RS", ["RS", "XK"]), true);
});

test("the lookup answers the country, and null for anything it cannot use", async () => {
  const calls = [];
  const seen = (url, init) => { calls.push([url, init]); return Promise.resolve(respond("loc=XK\n")()); };
  assert.equal(await lookup({ fetch: seen }), "XK");
  assert.equal(calls[0][0], TRACE_URL);
  assert.ok(calls[0][1].signal, "the request carries the abort signal of the timer");
  assert.equal(await lookup({ fetch: respond(TRACE) }), "RS");
  assert.equal(await lookup({ fetch: respond("no country here") }), null);
  assert.equal(await lookup({ fetch: async () => ({ ok: false, status: 429, text: async () => "loc=XK" }) }), null);
  assert.equal(await lookup({ fetch: async () => { throw new TypeError("Failed to fetch"); } }), null);
  assert.equal(await lookup({ fetch: null }), null, "no fetch at all");
});

test("an answer that takes too long is abandoned", async () => {
  const hanging = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  assert.equal(await lookup({ fetch: hanging, timeoutMs: 20 }), null);
});

test("a cached verdict is the country, within the time to live", () => {
  const storage = fakeStorage();
  assert.equal(readVerdict(storage, 1000), null, "nothing stored");
  storage.setItem(STORAGE_KEY, JSON.stringify({ country: "XK", at: 1000 }));
  assert.equal(readVerdict(storage, 1000 + TTL_MS - 1), "XK");
  assert.equal(readVerdict(storage, 1000 + TTL_MS + 1), null, "stale");
  assert.equal(readVerdict(storage, 999), null, "a clock that moved back");
  storage.setItem(STORAGE_KEY, "{not json");
  assert.equal(readVerdict(storage, 1000), null);
  storage.setItem(STORAGE_KEY, JSON.stringify({ at: 1000 }));
  assert.equal(readVerdict(storage, 1000), null);
  assert.equal(readVerdict({ getItem() { throw new Error("SecurityError"); } }, 1000), null);
  assert.equal(readVerdict(null, 1000), null);
});

test("a cached blocked country gates the page at once, without asking", async () => {
  const doc = fakeDoc();
  const storage = fakeStorage();
  storage.setItem(STORAGE_KEY, JSON.stringify({ country: "XK", at: Date.now() }));
  let asked = 0;
  const outcome = await installGeoGate({ doc, storage, fetch: async () => { asked += 1; return respond("loc=RS")(); } });
  assert.equal(outcome, "blocked");
  assert.equal(doc.overlay.hidden, false);
  assert.equal(doc.documentElement.dataset.geo, "blocked");
  assert.equal(asked, 0);
});

test("a cached allowed country lets the page through, without asking", async () => {
  const doc = fakeDoc();
  const storage = fakeStorage();
  storage.setItem(STORAGE_KEY, JSON.stringify({ country: "RS", at: Date.now() }));
  const outcome = await installGeoGate({ doc, storage, fetch: async () => assert.fail("asked although cached") });
  assert.equal(outcome, "allowed");
  assert.equal(doc.overlay.hidden, true);
  assert.equal(doc.documentElement.dataset.geo, "allowed");
});

test("a fresh lookup gates a blocked country and keeps the verdict for the next visit", async () => {
  const doc = fakeDoc();
  const storage = fakeStorage();
  const now = 1_800_000_000_000;
  assert.equal(await installGeoGate({ doc, storage, now: () => now, fetch: respond("loc=XK\n") }), "blocked");
  assert.equal(doc.overlay.hidden, false);
  assert.equal(readVerdict(storage, now), "XK");
});

test("a fresh lookup of an allowed country passes, and is kept as well", async () => {
  const doc = fakeDoc();
  const storage = fakeStorage();
  assert.equal(await installGeoGate({ doc, storage, fetch: respond(TRACE) }), "allowed");
  assert.equal(doc.overlay.hidden, true);
  assert.equal(JSON.parse(storage.map.get(STORAGE_KEY)).country, "RS");
});

test("no answer lets the visitor through and caches nothing", async () => {
  const failures = [async () => { throw new Error("offline"); }, async () => ({ ok: false }), respond("<html>")];
  for (const fetch of failures) {
    const doc = fakeDoc();
    const storage = fakeStorage();
    assert.equal(await installGeoGate({ doc, storage, fetch }), "unknown", String(fetch));
    assert.equal(doc.overlay.hidden, true);
    assert.equal(doc.documentElement.dataset.geo, "unknown");
    assert.equal(storage.map.size, 0);
  }
});

test("a stale verdict asks again, and storage that cannot be written does not fail the gate", async () => {
  const doc = fakeDoc();
  const storage = fakeStorage();
  storage.setItem(STORAGE_KEY, JSON.stringify({ country: "RS", at: 0 }));
  assert.equal(await installGeoGate({ doc, storage, fetch: respond("loc=XK\n") }), "blocked", "the stale RS is gone");
  const sealed = { getItem: () => null, setItem() { throw new Error("QuotaExceededError"); } };
  assert.equal(await installGeoGate({ doc: fakeDoc(), storage: sealed, fetch: respond("loc=XK\n") }), "blocked");
});

test("without a document or a storage the gate still answers", async () => {
  assert.equal(await installGeoGate({ doc: null, storage: null, fetch: respond("loc=XK\n") }), "blocked");
  assert.equal(await installGeoGate({ doc: undefined, storage: undefined, fetch: respond("loc=RS\n") }), "allowed");
});
