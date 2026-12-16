import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitise, unwrap, api, mask } from "../index.js";

// Built at runtime so no credential-shaped literal sits in the repo.
const fake = (t) => `geo_${t}_${"A1b2C3d4".repeat(5)}xyz`;
const fakeFT = () => `geo_ft_${"eyJhcHAi".repeat(4)}.${"c2lnbmF0".repeat(4)}`;

test("masks secret fields wherever they are nested, and walks metadata objects", () => {
    const out = sanitise({
        api_key: { id: "k1", prefix: "geo_pk_3f9a" }, key: fake("pk"),
        token: { id: "t1", prefix: "geo_pat_ab" }, secret: fake("pat"),
        rows: [{ frontend_token: fakeFT(), n: 1 }],
    });
    assert.equal(out.key, "geo_**********");
    assert.equal(out.secret, "geo_**********");
    assert.equal(out.rows[0].frontend_token, "geo_**********");
    assert.equal(out.rows[0].n, 1);
    // Metadata objects named like secrets are walked, and their prefix kept.
    assert.deepEqual(out.api_key, { id: "k1", prefix: "geo_pk_3f9a" });
    assert.deepEqual(out.token, { id: "t1", prefix: "geo_pat_ab" });
});

test("masks a whole Geo credential of every kind in any string", () => {
    const out = sanitise({ note: `use ${fake("sk")} now`, list: [fake("pk"), fake("pat"), fakeFT()] });
    assert.equal(out.note, "use geo_********** now");
    assert.deepEqual(out.list, Array(3).fill("geo_**********"));
    assert.ok(!JSON.stringify(out).includes("A1b2C3d4") && !JSON.stringify(out).includes("c2lnbmF0"));
});

test("a key prefix is not a credential", () => {
    assert.deepEqual(sanitise({ prefix: "geo_sk_3f9a", label: "Moraga, CA, USA" }), { prefix: "geo_sk_3f9a", label: "Moraga, CA, USA" });
});

test("short values are fully masked", () => {
    assert.equal(mask("abc"), "**********");
    assert.equal(mask(""), "");
});

test("unwrap returns data, keeps a non-default message, and the error contract", () => {
    assert.deepEqual(unwrap(200, { success: true, message: "request was successful", data: [1] }), [1]);
    assert.deepEqual(unwrap(200, { success: true, message: "miss updated", data: { a: 1 } }), { message: "miss updated", data: { a: 1 } });
    const limited = unwrap(429, { success: false, error: "RATE_LIMITED", error_message: "slow down", error_code: 429,
        reason: "RATE_LIMITED", metadata: { scope: "key", retry_after_ms: "1200" } }, "", "2");
    assert.equal(limited.reason, "RATE_LIMITED");
    assert.equal(limited.metadata.scope, "key");
    assert.equal(limited.http_status, 429);
    assert.equal(limited.retry_after_s, 2);
    assert.equal(unwrap(502, null, "<html>bad gateway</html>").http_status, 502);
});

function recorder(answer = { success: true, message: "store the key now: it is not shown again", data: { api_key: { prefix: "geo_sk_3f9a" }, key: fake("sk") } }) {
    const calls = [];
    const fetchFn = async (url, opts) => {
        calls.push({ url, opts });
        return new Response(JSON.stringify(answer), { status: 200 });
    };
    return { calls, fetchFn };
}
const cfg = { url: "https://geo.example.test", token: "pat-value", key: "", org: "", app: "" };

test("api() unwraps and sanitises every answer centrally, with the personal token", async () => {
    const { calls, fetchFn } = recorder();
    const out = await api("POST", "/admin/v1/apps/x/keys", { body: { name: "n" } }, cfg, fetchFn);
    assert.equal(out.data.key, "geo_**********");
    assert.equal(calls[0].opts.headers.Authorization, "Bearer pat-value");
});

test("lookups send GEO_API_KEY as a Bearer token, and only a geo_sk_ key", async () => {
    const { calls, fetchFn } = recorder({ success: true, data: { results: [] } });
    const sk = fake("sk");
    await api("GET", "/v1/geocode", { auth: "key", query: { q: "moraga", countries: ["US", "CA"] } }, { ...cfg, key: sk }, fetchFn);
    assert.equal(calls[0].opts.headers.Authorization, `Bearer ${sk}`);
    assert.equal(calls[0].opts.headers["X-Geo-Key"], undefined);
    assert.equal(calls[0].opts.headers.Origin, undefined);
    assert.equal(new URL(calls[0].url).searchParams.get("countries"), "US,CA");
    assert.ok(!calls[0].url.includes(sk));
    assert.match((await api("GET", "/v1/geocode", { auth: "key" }, cfg, fetchFn)).error, /GEO_API_KEY is not set/);
    assert.match((await api("GET", "/v1/geocode", { auth: "key" }, { ...cfg, key: fake("pk") }, fetchFn)).error, /geo_sk_/);
    assert.equal(calls.length, 1);
});

test("the health check sends no credential", async () => {
    const { calls, fetchFn } = recorder({ status: "ok" });
    await api("GET", "/healthcheck", { auth: "none" }, cfg, fetchFn);
    assert.equal(calls[0].opts.headers.Authorization, undefined);
});
