// Parity: every REST route geo-api serves (routes.json, generated from its
// router by scripts/sync-routes.sh) has a tool or a documented skip, and
// nothing here points at a route geo-api doesn't serve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS, SKIPS, READ_ONLY_POSTS } from "../index.js";

const routes = JSON.parse(readFileSync(new URL("../routes.json", import.meta.url), "utf-8")).routes;
const served = new Set(routes);
const tooled = new Set(TOOLS.map((t) => t.route));

test("routes.json is geo-api's router, not empty", () => {
    assert.ok(routes.length > 50, `only ${routes.length} routes: re-run scripts/sync-routes.sh`);
    assert.ok(served.has("GET /v1/geocode") && served.has("GET /admin/v1/me"));
});

test("every geo-api route has a tool or a documented skip", () => {
    const missing = routes.filter((r) => !tooled.has(r) && !SKIPS[r]);
    assert.deepEqual(missing, [], "add a tool to TOOLS or a reason to SKIPS in index.js (see AGENTS.md, Parity)");
});

test("no tool or skip names a route geo-api doesn't serve", () => {
    const stale = [...tooled, ...Object.keys(SKIPS), ...READ_ONLY_POSTS].filter((r) => !served.has(r));
    assert.deepEqual(stale, [], "re-run scripts/sync-routes.sh, or drop the stale entry");
});

test("a route is a tool or a skip, not both", () => {
    assert.deepEqual(Object.keys(SKIPS).filter((r) => tooled.has(r)), []);
});

test("skips say why", () => {
    for (const [r, why] of Object.entries(SKIPS)) assert.ok(why.length > 20, r);
});

test("minting is a skip, never a tool", () => {
    for (const r of ["POST /admin/v1/apps/{app}/keys", "POST /admin/v1/me/tokens", "POST /v1/frontend-tokens"]) {
        assert.ok(SKIPS[r], `${r} must be a documented skip`);
        assert.ok(!tooled.has(r), `${r} must not be a tool`);
    }
});

test("tool names are unique, geo_-prefixed, and annotated", () => {
    const names = TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    for (const t of TOOLS) {
        assert.match(t.name, /^geo_[a-z_]+$/);
        assert.equal(typeof t.annotations?.readOnlyHint, "boolean", t.name);
        assert.equal(typeof t.annotations?.openWorldHint, "boolean", t.name);
        if (!t.annotations.readOnlyHint) assert.equal(typeof t.annotations.destructiveHint, "boolean", t.name);
        // A read tool is a GET, or a lookup that POSTs only to carry a list.
        const reads = t.route.startsWith("GET ") || READ_ONLY_POSTS.has(t.route);
        assert.equal(t.annotations.readOnlyHint, reads, t.name);
        if (t.route.startsWith("DELETE ")) assert.equal(t.annotations.destructiveHint, true, t.name);
    }
});

test("AGENTS.md lists every tool with its route, and every skip", () => {
    const agents = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf-8");
    for (const t of TOOLS) assert.ok(agents.includes(`| \`${t.name}\` | \`${t.route}\``), `${t.name} missing from AGENTS.md`);
    for (const r of Object.keys(SKIPS)) assert.ok(agents.includes(`\`${r}\``), `skip ${r} missing from AGENTS.md`);
});
