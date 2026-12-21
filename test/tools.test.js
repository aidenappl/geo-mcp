import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, runTool } from "../index.js";

const tool = (n) => TOOLS.find((t) => t.name === n);
const APP_ID = "0190c5a2-1b2c-7d3e-8f40-123456789abc";
function fake(cfg = { org: "trailblaze", app: "web" }, answer = () => ({ ok: true })) {
    const calls = [];
    return { calls, ctx: { cfg, api: async (m, p, o) => { calls.push({ m, p, o }); return answer(m, p, o); } } };
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test("an app slug travels with its org; an id alone", async () => {
    const { calls, ctx } = fake();
    await runTool(tool("geo_get_app"), {}, ctx);
    await runTool(tool("geo_list_keys"), { app: APP_ID }, ctx);
    assert.equal(calls[0].p, "/admin/v1/apps/web");
    assert.equal(calls[0].o.query.org, "trailblaze");
    assert.equal(calls[1].p, `/admin/v1/apps/${APP_ID}/keys`);
    assert.equal(calls[1].o.query.org, undefined);
    const none = fake({ org: "", app: "web" });
    assert.match((await runTool(tool("geo_list_misses"), {}, none.ctx)).error, /slug: pass org/);
    assert.match((await runTool(tool("geo_get_app"), {}, fake({ org: "", app: "" }).ctx)).error, /GEO_APP/);
    assert.equal(none.calls.length, 0);
});

test("lookups map to geo-api's query parameters and use the app key", async () => {
    const { calls, ctx } = fake();
    await runTool(tool("geo_geocode"), { q: "Moraga, CA", countries: ["us"], bias: { lat: 37.8, lng: -122.1 }, limit: 3, language: "en" }, ctx);
    assert.equal(calls[0].p, "/v1/geocode");
    assert.equal(calls[0].o.auth, "key");
    assert.deepEqual(plain(calls[0].o.query), { q: "Moraga, CA", countries: ["US"], bias: "37.8,-122.1", limit: 3, lang: "en" });
    await runTool(tool("geo_reverse"), { at: { lat: 37.83, lng: -122.12 }, level: "locality" }, ctx);
    assert.deepEqual(plain(calls[1].o.query), { at: "37.83,-122.12", level: "locality" });
    await runTool(tool("geo_geocode_structured"), { address: { locality: "Moraga", region: "CA" } }, ctx);
    assert.deepEqual(plain(calls[2].o.query), { locality: "Moraga", region: "CA" });
    await runTool(tool("geo_lookup_ip"), { ip: "2001:db8::1" }, ctx);
    assert.equal(calls[3].p, "/v1/ip/2001%3Adb8%3A%3A1");
    for (const c of calls) assert.equal(c.o.auth, "key");
});

test("a batch item is exactly one kind of lookup", async () => {
    const { calls, ctx } = fake();
    const bad = await runTool(tool("geo_batch"), { items: [{ forward: { query: "a" } }, { forward: { query: "b" }, reverse: { position: { lat: 0, lng: 0 } } }] }, ctx);
    assert.match(bad.error, /items\[1\]: exactly one/);
    assert.equal(calls.length, 0);
    await runTool(tool("geo_batch"), { items: [{ id: "a", forward: { query: "moraga" } }] }, ctx);
    assert.deepEqual(calls[0].o.body, { items: [{ id: "a", forward: { query: "moraga" } }] });
});

test("an app override resolves a slug to the app's id, and the place to geo.v1 JSON", async () => {
    const { calls, ctx } = fake(undefined, (m) => (m === "GET" ? { id: APP_ID, slug: "web" } : { ok: true }));
    await runTool(tool("geo_create_override"), {
        scope: "app", query: "Ca - Moraga", note: "HERE got this wrong",
        place: { label: "Moraga, CA, USA", position: { lat: 37.835, lng: -122.13 }, match_level: "locality" },
    }, ctx);
    assert.equal(calls[0].p, "/admin/v1/apps/web");
    assert.equal(calls[0].o.query.org, "trailblaze");
    assert.equal(calls[1].p, "/admin/v1/overrides");
    assert.deepEqual(plain(calls[1].o.body), {
        query: "Ca - Moraga", note: "HERE got this wrong", app_id: APP_ID,
        place: { label: "Moraga, CA, USA", position: { lat: 37.835, lng: -122.13 }, matchLevel: "MATCH_LEVEL_LOCALITY" },
    });
});

test("an override is a place or a classification, scoped as asked", async () => {
    const { calls, ctx } = fake();
    assert.match((await runTool(tool("geo_create_override"), { scope: "global", query: "wfh" }, ctx)).error, /exactly one/);
    assert.match((await runTool(tool("geo_create_override"), { scope: "global", query: "wfh", classification: "remote",
        place: { label: "x", position: { lat: 0, lng: 0 } } }, ctx)).error, /exactly one/);
    assert.equal(calls.length, 0);
    await runTool(tool("geo_create_override"), { scope: "org", query: "wfh", classification: "remote" }, ctx);
    await runTool(tool("geo_create_override"), { scope: "global", query: "anywhere", classification: "remote" }, ctx);
    assert.deepEqual(plain(calls[0].o.body), { query: "wfh", classification: "remote", org_id: "trailblaze" });
    assert.deepEqual(plain(calls[1].o.body), { query: "anywhere", classification: "remote" });
});

test("updates refuse an empty change instead of sending one", async () => {
    const { calls, ctx } = fake();
    assert.match((await runTool(tool("geo_update_key"), { id: "k" }, ctx)).error, /name, limits/);
    assert.match((await runTool(tool("geo_update_app"), {}, ctx)).error, /name, settings/);
    assert.match((await runTool(tool("geo_update_override"), { id: "o" }, ctx)).error, /place, a classification or a note/);
    assert.equal(calls.length, 0);
    const limits = { daily_cap: { limit: 100000, mode: "hard" }, allowed_origins: ["https://www.trailblaze.app"] };
    await runTool(tool("geo_update_key"), { id: "k1", limits }, ctx);
    assert.equal(calls[0].m, "PATCH");
    assert.equal(calls[0].p, "/admin/v1/keys/k1");
    assert.deepEqual(plain(calls[0].o.body), { limits });
});

test("a dataset rollback needs confirm: true", async () => {
    const { calls, ctx } = fake();
    assert.match((await runTool(tool("geo_rollback_dataset"), { source: "photon" }, ctx)).error, /confirm: true/);
    assert.equal(calls.length, 0);
    await runTool(tool("geo_rollback_dataset"), { source: "photon", confirm: true }, ctx);
    assert.equal(calls[0].p, "/admin/v1/datasets/photon/rollback");
});

test("usage names what it reads", async () => {
    const none = fake({ org: "", app: "" });
    assert.match((await runTool(tool("geo_get_usage"), {}, none.ctx)).error, /org, an app or a key_id/);
    const { calls, ctx } = fake();
    await runTool(tool("geo_get_usage"), { granularity: "hour", group_by: ["endpoint", "served_from"] }, ctx);
    assert.deepEqual(plain(calls[0].o.query), { org: "trailblaze", granularity: "hour", group_by: ["endpoint", "served_from"] });
});

test("usage sends an app id alone and a slug with its org (APL-852)", async () => {
    const id = "7a3f3948-7fd3-4fbe-854b-e2f6ca54c888";
    const { calls, ctx } = fake();
    await runTool(tool("geo_get_usage"), { app: id, from: "2026-12-18T00:00:00Z", granularity: "hour" }, ctx);
    assert.deepEqual(plain(calls[0].o.query), { app: id, from: "2026-12-18T00:00:00Z", granularity: "hour" });
    await runTool(tool("geo_get_usage"), { app: "atlas", org: "appleby" }, ctx);
    assert.deepEqual(plain(calls[1].o.query), { app: "atlas", org: "appleby" });
    await runTool(tool("geo_get_usage"), { key_id: "k1", app: "atlas" }, ctx);
    assert.deepEqual(plain(calls[2].o.query), { key_id: "k1" });
    const none = fake({ org: "", app: "" });
    assert.match((await runTool(tool("geo_get_usage"), { app: "atlas" }, none.ctx)).error, /is a slug: pass org/);
});

test("path segments are escaped", async () => {
    const { calls, ctx } = fake();
    await runTool(tool("geo_resolve_miss"), { id: "a/b?c", status: "ignored" }, ctx);
    assert.equal(calls[0].p, "/admin/v1/misses/a%2Fb%3Fc");
});
