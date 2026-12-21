#!/usr/bin/env node
// geo-mcp: an MCP server for Geo, appleby.cloud's self-hosted geocoding,
// autocomplete and IP lookup service (geo.appleby.cloud, API at
// geo-api.appleby.cloud). It replaces HERE; it is not HERE, Google or Mapbox.
//
// One file, like sns-mcp. Every tool is a row in TOOLS naming the geo-api
// route it calls; test/parity.test.js fails when a route in routes.json has
// neither a tool nor a documented reason in SKIPS. Every call goes through
// api(), which unwraps geo-api's envelope and masks credentials (sanitise)
// before anything reaches a transcript.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf-8"));

// --- Configuration ---
//
// GEO_API_TOKEN: a geo_pat_ personal token (geo-web: Account -> Tokens). It
//   acts as its account, with the account's org roles; geo-api enforces
//   them, this server never widens them. Used for /admin/v1 and the health
//   check.
// GEO_API_KEY: optional, a geo_sk_ backend key of the app whose lookups the
//   lookup tools make (and whose rate, caps and usage they spend). geo-api
//   accepts only app keys on /v1, never a personal token.
// GEO_API_URL: default https://geo-api.appleby.cloud.
// GEO_ORG / GEO_APP: default org and app (slug or id). An app slug is unique
//   only within its org, so a slug needs the org too.

export function config(env = process.env) {
    return {
        url: (env.GEO_API_URL || "https://geo-api.appleby.cloud").replace(/\/+$/, ""),
        token: env.GEO_API_TOKEN || "",
        key: env.GEO_API_KEY || "",
        org: env.GEO_ORG || "",
        app: env.GEO_APP || "",
    };
}

// --- Masking ---
//
// geo-api never returns a stored secret, but some writes return one once (a
// minted geo_sk_/geo_pk_ key, a geo_pat_ token, a geo_ft_ frontend token),
// and an error can quote input back. Anything that reaches a model's context
// is in a transcript forever, so masking is central (in api(), for every
// tool) and has no off switch.
//
// A secret is masked to its first 4 characters plus a fixed tail, so it stays
// recognisable ("geo_**********") without disclosing its length.

const SECRET_FIELDS = new Set([
    "secret", "key", "token", "frontend_token", "api_key", "private_key", "password",
    "access_token", "refresh_token", "client_secret", "signing_secret", "license_key",
]);

// A whole Geo credential: geo_sk_, geo_pk_, geo_pat_ (random) or geo_ft_
// (<payload>.<signature>). The `prefix` keys and tokens are listed by
// (e.g. geo_pk_3f9a) is shorter than 20 characters after the type and stays
// visible.
const CREDENTIAL = /\bgeo_(sk|pk|pat|ft)_[A-Za-z0-9_.-]{20,}/g;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

export function mask(value) {
    if (typeof value !== "string" || value === "") return value;
    if (value.length < 6) return "**********";
    return `${value.slice(0, 4)}**********`;
}

function scrub(s) {
    return s.replace(PEM, "[private key removed]").replace(CREDENTIAL, (m) => mask(m));
}

// sanitise walks a decoded response and masks every credential: values of
// SECRET_FIELDS when they are strings (a minted token's `token` is its
// metadata object, which is walked, not masked), and any string anywhere
// that is a whole Geo credential or a PEM private key.
export function sanitise(node) {
    if (typeof node === "string") return scrub(node);
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((v) => sanitise(v));
    const out = {};
    for (const [k, v] of Object.entries(node)) {
        out[k] = SECRET_FIELDS.has(k) && typeof v === "string" ? mask(v) : sanitise(v);
    }
    return out;
}

// --- API ---

const DEFAULT_MESSAGE = "request was successful";

// unwrap turns geo-api's envelope into what a tool returns. Success:
// {success, message, data} becomes data, with the message kept only when it
// says something ("miss updated"). Errors keep their fields (error,
// error_message, error_code, and for an app-key refusal the `reason` and
// `metadata` of the error contract) plus the HTTP status and Retry-After.
export function unwrap(status, parsed, raw, retryAfter) {
    if (status >= 200 && status < 300) {
        if (parsed && typeof parsed === "object" && "success" in parsed && "data" in parsed) {
            const msg = typeof parsed.message === "string" ? parsed.message : "";
            return msg && msg !== DEFAULT_MESSAGE ? { message: msg, data: parsed.data } : parsed.data;
        }
        return parsed;
    }
    const out = parsed && typeof parsed === "object"
        ? { ...parsed, success: false, http_status: status }
        : { success: false, http_status: status, error_message: raw ? String(raw).slice(0, 500) : `HTTP ${status}` };
    if (retryAfter) out.retry_after_s = Number(retryAfter) || retryAfter;
    return out;
}

// api is the one chokepoint: every tool's request goes through it, and its
// answer is unwrapped and sanitised here, so a new tool is masked by default.
// auth "admin" sends GEO_API_TOKEN; auth "key" sends GEO_API_KEY (a geo_sk_
// backend key, as a Bearer token: never X-Geo-Key, never in the URL);
// auth "none" sends nothing.
export async function api(method, path, { query, body, auth = "admin" } = {}, cfg = config(), fetchFn = fetch) {
    let url;
    try {
        url = new URL(cfg.url + path);
    } catch {
        return { success: false, error: `GEO_API_URL is not a valid URL: ${cfg.url}` };
    }
    for (const [k, v] of Object.entries(query || {})) {
        if (v === undefined || v === null || v === "") continue;
        url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
    }
    const h = { "User-Agent": `geo-mcp/${pkg.version}` };
    if (auth === "key") {
        if (!cfg.key) return { success: false, error: "GEO_API_KEY is not set: lookups need a geo_sk_ backend key of the app they are charged to (geo-api refuses personal tokens on /v1)" };
        if (!cfg.key.startsWith("geo_sk_")) return { success: false, error: "GEO_API_KEY must be a geo_sk_ backend key: geo_pk_ keys and geo_ft_ tokens only work from a browser or mobile app" };
        h.Authorization = `Bearer ${cfg.key}`;
    } else if (auth === "admin") {
        if (!cfg.token) return { success: false, error: "GEO_API_TOKEN is not set: a geo_pat_ personal token (mint one in geo-web)" };
        h.Authorization = `Bearer ${cfg.token}`;
    }
    const opts = { method, headers: h, signal: AbortSignal.timeout(30000) };
    if (body !== undefined) {
        h["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
    }
    try {
        const res = await fetchFn(url.toString(), opts);
        const raw = await res.text();
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
        return sanitise(unwrap(res.status, parsed, raw, res.headers?.get?.("retry-after")));
    } catch (err) {
        return sanitise({ success: false, error: String(err?.message || err) });
    }
}

// --- Selectors ---

class ToolError extends Error {}

function pick(value, fallback, what) {
    const v = (value || fallback || "").trim();
    if (!v) throw new ToolError(`${what} is required: pass it, or set ${what === "org" ? "GEO_ORG" : "GEO_APP"}`);
    return v;
}

const seg = (s) => encodeURIComponent(s);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// appPath names an app for /admin/v1/apps/{app}: an id alone, or a slug with
// its org (?org=), since slugs are unique only within an org.
function appRef(a, cfg) {
    const app = pick(a.app, cfg.app, "app");
    const org = (a.org || cfg.org || "").trim();
    if (!UUID.test(app) && !org) throw new ToolError(`app "${app}" is a slug: pass org too (or GEO_ORG), or use the app's id`);
    return { app, org: UUID.test(app) ? undefined : org };
}

// appID resolves an app to its id (overrides take ids only).
async function appID(a, { api, cfg }) {
    const { app, org } = appRef(a, cfg);
    if (UUID.test(app)) return app;
    const got = await api("GET", `/admin/v1/apps/${seg(app)}`, { query: { org } });
    if (!got || got.success === false || !got.id) throw new ToolError(`app "${app}" in org "${org}": ${got?.error_message || got?.error || "not found"}`);
    return got.id;
}

// --- Shared input fields ---

const appArg = z.string().optional().describe("App id, or slug together with `org`. Default: GEO_APP.");
const orgArg = z.string().optional().describe("Org slug or id. Default: GEO_ORG.");
const role = z.enum(["owner", "admin", "developer", "viewer"]);
const countries = z.array(z.string().regex(/^[A-Za-z]{2}$/)).optional()
    .describe("ISO 3166-1 alpha-2 codes to search in. Narrowed to the app's own `countries` setting, never widened.");
const latLng = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const language = z.string().optional().describe("BCP 47 language for names, e.g. en or de.");
const limit = z.number().int().min(1).max(50).optional().describe("Results wanted. Capped by the key's max_results.");
const level = z.enum(["country", "region", "county", "locality", "postcode", "district", "street", "address", "poi"]);
const address = z.object({
    house_number: z.string().optional(), street: z.string().optional(), locality: z.string().optional(),
    county: z.string().optional(), region: z.string().optional(), postcode: z.string().optional(),
    country: z.string().optional(),
});
const endpoint = z.enum(["forward", "structured", "reverse", "autocomplete", "batch", "ip_lookup", "ip_me", "ip_batch"]);
const rate = z.object({ per_second: z.number().int().min(0), burst: z.number().int().min(0) });
const cap = z.object({ limit: z.number().int().min(0), mode: z.enum(["hard", "alert"]) });
// structs.KeyLimits. An unset field inherits from the app's defaults (then
// Geo's); a set list replaces the one below whole, an empty list meaning none.
const keyLimits = z.object({
    rate: rate.optional().describe("The whole key's token bucket. per_second 0 is unlimited."),
    per_ip_rate: rate.optional().describe("Per visitor IP (frontend keys only)."),
    daily_cap: cap.optional().describe("Lookups per UTC day. limit 0 is no cap; hard refuses (QUOTA_EXHAUSTED), alert only warns."),
    monthly_cap: cap.optional().describe("Lookups per calendar month (UTC)."),
    max_results: z.number().int().min(1).optional(),
    max_query_length: z.number().int().min(1).optional(),
    min_autocomplete_chars: z.number().int().min(0).optional(),
    allowed_endpoints: z.array(endpoint).optional(),
    allowed_origins: z.array(z.string()).optional().describe("Frontend keys: exact browser origins, e.g. https://www.trailblaze.app."),
    allowed_app_ids: z.array(z.string()).optional().describe("Frontend keys: mobile bundle ids / package names."),
    allowed_networks: z.array(z.string()).optional().describe("Backend keys: CIDR ranges."),
});
const settings = z.object({
    countries: z.array(z.string()).optional().describe("The app's countries (ISO alpha-2); empty is worldwide."),
    backend_key_defaults: keyLimits.optional(),
    frontend_key_defaults: keyLimits.optional(),
    log_raw_queries: z.boolean().optional().describe("Send raw query text to Monitor. Off by default: queries are users' text."),
});

// --- Annotations ---

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const IDEMPOTENT_WRITE = { ...WRITE, idempotentHint: true };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
// Reaches outside Geo: the updater downloads from the data's upstream.
const OUTWARD = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// Lookups that are POSTs only because their input is a list: they change
// nothing (they spend the key's quota, as every lookup does).
export const READ_ONLY_POSTS = new Set(["POST /v1/batch", "POST /v1/ip/batch"]);

const LOOKUP_NOTE = "Needs GEO_API_KEY (a geo_sk_ key): spends that app's rate and caps and shows in its usage.";

function lookupQuery(a) {
    return {
        countries: a.countries?.map((c) => c.toUpperCase()),
        bias: a.bias ? `${a.bias.lat},${a.bias.lng}` : undefined,
        limit: a.limit, lang: a.language,
    };
}

// placeIn turns the tool's place into geo.v1.Place JSON (protojson): enums
// are their full names.
function placeIn(p) {
    if (!p) return undefined;
    const out = { label: p.label, position: p.position };
    if (p.components) out.components = p.components;
    if (p.match_level) out.matchLevel = `MATCH_LEVEL_${p.match_level.toUpperCase()}`;
    if (p.confidence !== undefined) out.confidence = p.confidence;
    return out;
}

const placeArg = z.object({
    label: z.string().describe("What the place is called in answers, e.g. \"Moraga, CA, USA\"."),
    position: latLng,
    components: z.object({
        house_number: z.string().optional(), street: z.string().optional(), locality: z.string().optional(),
        county: z.string().optional(), region: z.string().optional(), region_code: z.string().optional(),
        postcode: z.string().optional(), country: z.string().optional(), country_code: z.string().optional(),
    }).optional(),
    match_level: level.optional(),
    confidence: z.number().min(0).max(1).optional().describe("Default 1."),
});

// --- Tools ---
//
// Each tool names the geo-api route it calls (`route`, "METHOD /template",
// exactly as routes.json lists it). `run(args, ctx)` builds the request;
// ctx = { api, cfg } so tests can run tools against a fake API.

export const TOOLS = [
    // ---- Health and identity ----
    {
        name: "geo_health", route: "GET /healthcheck", annotations: READ,
        description: "geo-api health (no auth): database reachable and the running version. One replica answers; both should.",
        input: {},
        run: (_, { api }) => api("GET", "/healthcheck", { auth: "none" }),
    },
    {
        name: "geo_me", route: "GET /admin/v1/me", annotations: READ,
        description: "Who GEO_API_TOKEN is: the account, whether it is a platform admin, and each org it reaches with its role and permissions (read, manage_app, manage_org, manage_owners). Check this before any write.",
        input: {},
        run: (_, { api }) => api("GET", "/admin/v1/me"),
    },
    {
        name: "geo_list_tokens", route: "GET /admin/v1/me/tokens", annotations: READ,
        description: "Your own geo_pat_ personal tokens by name and prefix, with expiry and last use. Minting is not available here (the secret would enter the transcript): use geo-web.",
        input: {},
        run: (_, { api }) => api("GET", "/admin/v1/me/tokens"),
    },
    {
        name: "geo_revoke_token", route: "DELETE /admin/v1/me/tokens/{id}", annotations: DESTRUCTIVE,
        description: "Revoke one of your geo_pat_ tokens. Revoking the one this server uses ends its access. Ask-first.",
        input: { id: z.string().describe("Token id.") },
        run: (a, { api }) => api("DELETE", `/admin/v1/me/tokens/${seg(a.id)}`),
    },

    // ---- Lookups (/v1, a geo_sk_ key) ----
    {
        name: "geo_geocode", route: "GET /v1/geocode", annotations: READ,
        description: `Forward geocode free text ("Moraga, CA", "1600 Amphitheatre Pkwy") to places: label, position, components, match_level, confidence, source and data_version, plus info.served_from (override, l1, l2, places, photon, here, miss) and classification (e.g. remote). ${LOOKUP_NOTE}`,
        input: { q: z.string().min(1).describe("The text to geocode."), countries, bias: latLng.optional().describe("Prefer results near here."), limit, language },
        run: (a, { api }) => api("GET", "/v1/geocode", { auth: "key", query: { q: a.q, ...lookupQuery(a) } }),
    },
    {
        name: "geo_geocode_structured", route: "GET /v1/geocode/structured", annotations: READ,
        description: `Geocode an address given in parts (street, locality, region, postcode, country). ${LOOKUP_NOTE}`,
        input: { address, countries, limit, language },
        run: (a, { api }) => api("GET", "/v1/geocode/structured", { auth: "key", query: { ...a.address, ...lookupQuery(a) } }),
    },
    {
        name: "geo_reverse", route: "GET /v1/reverse", annotations: READ,
        description: `Reverse geocode a position to places, optionally at one level (locality, postcode, region, ...). ${LOOKUP_NOTE}`,
        input: { at: latLng, level: level.optional(), limit, language },
        run: (a, { api }) => api("GET", "/v1/reverse", { auth: "key", query: { at: `${a.at.lat},${a.at.lng}`, level: a.level, limit: a.limit, lang: a.language } }),
    },
    {
        name: "geo_autocomplete", route: "GET /v1/autocomplete", annotations: READ,
        description: `Autocomplete partial text as a user types. Below the key's min_autocomplete_chars it answers no results without a lookup. ${LOOKUP_NOTE}`,
        input: {
            q: z.string().min(1), countries, bias: latLng.optional(), limit, language,
            session: z.string().optional().describe("Groups one typing session's requests in usage (sessions)."),
        },
        run: (a, { api }) => api("GET", "/v1/autocomplete", { auth: "key", query: { q: a.q, session: a.session, ...lookupQuery(a) } }),
    },
    {
        name: "geo_batch", route: "POST /v1/batch", annotations: READ,
        description: `Up to 1000 lookups in one call, each exactly one of forward, structured or reverse; a failed item carries its own error while the rest answer. Each item is charged as one lookup. ${LOOKUP_NOTE}`,
        input: {
            items: z.array(z.object({
                id: z.string().optional().describe("Your id, echoed back."),
                forward: z.object({ query: z.string(), countries, bias: latLng.optional(), limit, language }).optional(),
                structured: z.object({ address, countries, limit, language }).optional(),
                reverse: z.object({ position: latLng, level: level.optional(), limit, language }).optional(),
            })).min(1).max(1000),
        },
        run: (a, { api }) => {
            for (const [i, it] of a.items.entries()) {
                if ([it.forward, it.structured, it.reverse].filter(Boolean).length !== 1) throw new ToolError(`items[${i}]: exactly one of forward, structured or reverse`);
            }
            return api("POST", "/v1/batch", { auth: "key", body: { items: a.items } });
        },
    },
    {
        name: "geo_lookup_ip", route: "GET /v1/ip/{ip}", annotations: READ,
        description: `Locate an IP address (GeoLite2 or DB-IP): approximate locality, region, country, position with accuracy_radius_km, time zone, network and ASN, data_version and the attribution to show with it. A private or unknown address is found: false. The IP travels in the URL path (edge logs see it): for several, or to keep them out of logs, use geo_lookup_ips. ${LOOKUP_NOTE}`,
        input: { ip: z.string().describe("IPv4 or IPv6."), language },
        run: (a, { api }) => api("GET", `/v1/ip/${seg(a.ip)}`, { auth: "key", query: { language: a.language } }),
    },
    {
        name: "geo_lookup_ips", route: "POST /v1/ip/batch", annotations: READ,
        description: `Locate up to 1000 IPs in one call, answered in request order. ${LOOKUP_NOTE}`,
        input: { ips: z.array(z.string()).min(1).max(1000), language },
        run: (a, { api }) => api("POST", "/v1/ip/batch", { auth: "key", body: { ips: a.ips, language: a.language || "" } }),
    },
    {
        name: "geo_ip_me", route: "GET /v1/ip/me", annotations: READ,
        description: `Where Geo places the machine this server runs on: its public IP and approximate location (Cloudflare's location headers win when the request came through the edge). Puts your own public IP in the transcript. ${LOOKUP_NOTE}`,
        input: { language },
        run: (a, { api }) => api("GET", "/v1/ip/me", { auth: "key", query: { language: a.language } }),
    },

    // ---- Usage, misses and overrides ----
    {
        name: "geo_get_usage", route: "GET /admin/v1/usage", annotations: READ,
        description: "Lookup usage for an org, an app or one key: lookups, refused (rate limits and caps), misses, autocomplete sessions and a server-time histogram (latency, with latency_bucket_bounds_ms), per bucket and grouped as asked. Default the last 7 days by day. Ranges: minute ≤ 1 day, hour ≤ 31 days, day ≤ 400 days, month ≤ 5 years.",
        input: {
            org: orgArg, app: z.string().optional().describe("Only this app (id, or slug with org)."),
            key_id: z.string().optional().describe("Only this key."),
            from: z.string().optional().describe("RFC 3339, e.g. 2026-12-01T00:00:00Z."),
            to: z.string().optional().describe("RFC 3339. Default now."),
            granularity: z.enum(["minute", "hour", "day", "month"]).optional(),
            group_by: z.array(z.enum(["app", "key", "endpoint", "served_from", "origin", "engine", "key_type", "network"])).optional(),
        },
        run: (a, { api, cfg }) => {
            // geo-api scopes by the most specific of key_id, app, org (services.GetUsage) and resolves
            // an app with AppFor(org, app): an app id must go alone, since a GEO_ORG default naming a
            // different org would scope it away, and a slug needs its org (APL-852).
            const q = { from: a.from, to: a.to, granularity: a.granularity, group_by: a.group_by };
            if (a.key_id) q.key_id = a.key_id;
            else if (a.app) Object.assign(q, appRef(a, cfg));
            else q.org = a.org || cfg.org;
            if (!q.org && !q.app && !q.key_id) throw new ToolError("name an org, an app or a key_id (or set GEO_ORG)");
            return api("GET", "/admin/v1/usage", { query: q });
        },
    },
    {
        name: "geo_get_quota", route: "GET /admin/v1/keys/{id}/quota", annotations: READ,
        description: "A key's daily and monthly caps (limit, mode) and how much of each is used, with when they reset.",
        input: { id: z.string().describe("Key id.") },
        run: (a, { api }) => api("GET", `/admin/v1/keys/${seg(a.id)}/quota`),
    },
    {
        name: "geo_list_misses", route: "GET /admin/v1/apps/{app}/misses", annotations: READ,
        description: "An app's misses inbox, most seen first: normalized queries that found nothing (or only a weak match: soft), with count, endpoint, countries and status (open, resolved, ignored). These are the app's users' search text: needs manage_app (developer or higher). Fix one with geo_create_override, or triage it with geo_resolve_miss.",
        input: {
            app: appArg, org: orgArg,
            status: z.enum(["open", "resolved", "ignored"]).optional().describe("Default: every status."),
            endpoint: z.enum(["forward", "structured", "autocomplete"]).optional().describe("Only misses from this endpoint (batch items count as their own kind)."),
        },
        run: (a, { api, cfg }) => {
            const { app, org } = appRef(a, cfg);
            return api("GET", `/admin/v1/apps/${seg(app)}/misses`, { query: { org, status: a.status, endpoint: a.endpoint } });
        },
    },
    {
        name: "geo_resolve_miss", route: "PATCH /admin/v1/misses/{id}", annotations: IDEMPOTENT_WRITE,
        description: "Triage a miss: resolved (optionally naming the override that answers it), ignored (noise, typos, not a place), or open again. Changes only the inbox, never lookups. Needs manage_app. Audited.",
        input: {
            id: z.string().describe("Miss id."),
            status: z.enum(["resolved", "ignored", "open"]),
            override_id: z.string().optional().describe("The override that answers it (must apply to the miss's app)."),
        },
        run: (a, { api }) => api("PATCH", `/admin/v1/misses/${seg(a.id)}`, { body: { status: a.status, override_id: a.override_id } }),
    },
    {
        name: "geo_list_overrides", route: "GET /admin/v1/overrides", annotations: READ,
        description: "Overrides, newest first: an answer pinned for a query (a place, or a classification such as remote), matched on the normalized query before every cache. Filter by app, org or query. Global overrides are listed to platform admins only.",
        input: {
            org: z.string().optional().describe("Only this org's own overrides (slug or id)."),
            app: z.string().optional().describe("Only this app's (id, or slug with org)."),
            query: z.string().optional().describe("Only overrides for this query (normalized the same way)."),
        },
        run: (a, { api }) => api("GET", "/admin/v1/overrides", { query: { org: a.org, app: a.app, query: a.query } }),
    },
    {
        name: "geo_create_override", route: "POST /admin/v1/overrides", annotations: WRITE,
        description: "Pin the answer to a query for one app, one org, or everyone (global: platform admins). The answer is exactly one of a place or a classification (lower-case, e.g. remote for \"WFH\"). It applies on the next lookup, before every cache, and marks the open misses it answers resolved. Changes what real users get: confirm the query, scope and answer with the user first. Needs manage_app (app), manage_org (org) or platform admin (global). Audited.",
        input: {
            scope: z.enum(["app", "org", "global"]).describe("Who it applies to."),
            app: appArg, org: orgArg,
            query: z.string().min(1).max(500).describe("The query as users type it; matched after normalization (case, accents, punctuation)."),
            countries: z.array(z.string()).optional().describe("Only for lookups with this country filter (ISO alpha-2)."),
            place: placeArg.optional(),
            classification: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
            note: z.string().max(500).optional().describe("Why: shown in geo-web and the audit trail."),
        },
        run: async (a, ctx) => {
            if (!!a.place === !!a.classification) throw new ToolError("pass exactly one of place or classification");
            const body = { query: a.query, countries: a.countries, place: placeIn(a.place), classification: a.classification, note: a.note };
            if (a.scope === "app") body.app_id = await appID(a, ctx);
            else if (a.scope === "org") body.org_id = pick(a.org, ctx.cfg.org, "org");
            return ctx.api("POST", "/admin/v1/overrides", { body });
        },
    },
    {
        name: "geo_update_override", route: "PATCH /admin/v1/overrides/{id}", annotations: IDEMPOTENT_WRITE,
        description: "Change an override's answer (a place or a classification) or its note. Its query, countries and scope never change: to change those, create a new override and delete this one. Takes effect on the next lookup. Confirm with the user first. Audited.",
        input: {
            id: z.string().describe("Override id."),
            place: placeArg.optional(),
            classification: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
            note: z.string().max(500).optional(),
        },
        run: (a, { api }) => {
            if (a.place && a.classification) throw new ToolError("pass at most one of place or classification");
            if (!a.place && !a.classification && a.note === undefined) throw new ToolError("pass a place, a classification or a note");
            return api("PATCH", `/admin/v1/overrides/${seg(a.id)}`, {
                body: { place: placeIn(a.place), classification: a.classification, note: a.note },
            });
        },
    },
    {
        name: "geo_delete_override", route: "DELETE /admin/v1/overrides/{id}", annotations: DESTRUCTIVE,
        description: "Delete an override: the query goes back to the engines on the next lookup. Ask-first. Audited.",
        input: { id: z.string().describe("Override id.") },
        run: (a, { api }) => api("DELETE", `/admin/v1/overrides/${seg(a.id)}`),
    },

    // ---- Apps and keys ----
    {
        name: "geo_list_apps", route: "GET /admin/v1/apps", annotations: READ,
        description: "Apps in the orgs this token reaches, optionally one org's, with their settings (countries, key defaults, log_raw_queries).",
        input: { org: z.string().optional().describe("Only this org (slug or id). Default: GEO_ORG if set, else every visible org.") },
        run: (a, { api, cfg }) => api("GET", "/admin/v1/apps", { query: { org: a.org || cfg.org } }),
    },
    {
        name: "geo_get_app", route: "GET /admin/v1/apps/{app}", annotations: READ,
        description: "One app with its settings: countries, backend_key_defaults and frontend_key_defaults (the middle layer of Geo defaults -> app -> key) and log_raw_queries.",
        input: { app: appArg, org: orgArg },
        run: (a, { api, cfg }) => {
            const { app, org } = appRef(a, cfg);
            return api("GET", `/admin/v1/apps/${seg(app)}`, { query: { org } });
        },
    },
    {
        name: "geo_create_app", route: "POST /admin/v1/apps", annotations: WRITE,
        description: "Create an app in an org. Needs manage_app (developer or higher). Keys are minted in geo-web, not here. Audited.",
        input: { org: orgArg, slug: z.string(), name: z.string(), settings: settings.optional() },
        run: (a, { api, cfg }) => api("POST", "/admin/v1/apps", { body: { org: pick(a.org, cfg.org, "org"), slug: a.slug, name: a.name, settings: a.settings } }),
    },
    {
        name: "geo_update_app", route: "PATCH /admin/v1/apps/{app}", annotations: IDEMPOTENT_WRITE,
        description: "Rename an app or replace its settings. Settings are replaced WHOLE: read geo_get_app first and send the full merged settings, or a field you leave out is reset. Changing key defaults changes every key that inherits them within 30 s. Confirm with the user first. Audited (app.settings).",
        input: { app: appArg, org: orgArg, name: z.string().optional(), settings: settings.optional() },
        run: (a, { api, cfg }) => {
            if (a.name === undefined && a.settings === undefined) throw new ToolError("pass name, settings or both");
            const { app, org } = appRef(a, cfg);
            return api("PATCH", `/admin/v1/apps/${seg(app)}`, { query: { org }, body: { name: a.name, settings: a.settings } });
        },
    },
    {
        name: "geo_list_keys", route: "GET /admin/v1/apps/{app}/keys", annotations: READ,
        description: "An app's keys (metadata only, never the secret): name, type (backend geo_sk_ / frontend geo_pk_), prefix, the key's own limits and its effective limits, expiry, last use and revocation. Minting is not available here: use geo-web.",
        input: { app: appArg, org: orgArg },
        run: (a, { api, cfg }) => {
            const { app, org } = appRef(a, cfg);
            return api("GET", `/admin/v1/apps/${seg(app)}/keys`, { query: { org } });
        },
    },
    {
        name: "geo_get_key", route: "GET /admin/v1/keys/{id}", annotations: READ,
        description: "One key's metadata, its own limits and its effective limits (Geo defaults -> app defaults -> key).",
        input: { id: z.string().describe("Key id.") },
        run: (a, { api }) => api("GET", `/admin/v1/keys/${seg(a.id)}`),
    },
    {
        name: "geo_update_key", route: "PATCH /admin/v1/keys/{id}", annotations: IDEMPOTENT_WRITE,
        description: "Rename a key or change its limits. `limits` REPLACES the key's own overrides whole: read geo_get_key first and send the full set you want (an unset field inherits from the app; a set list replaces, [] means none). Backend keys refuse origins and app ids; frontend keys refuse networks and endpoints past forward, autocomplete, ip_me and reverse. Applies within 30 s. Confirm with the user first. Needs manage_app. Audited (key.limits).",
        input: { id: z.string().describe("Key id."), name: z.string().optional(), limits: keyLimits.optional() },
        run: (a, { api }) => {
            if (a.name === undefined && a.limits === undefined) throw new ToolError("pass name, limits or both");
            return api("PATCH", `/admin/v1/keys/${seg(a.id)}`, { body: { name: a.name, limits: a.limits } });
        },
    },
    {
        name: "geo_revoke_key", route: "DELETE /admin/v1/keys/{id}", annotations: DESTRUCTIVE,
        description: "Revoke a key at once (and the geo_ft_ tokens it minted, within 30 s). The backend or page using it stops geocoding. Rotate by creating the successor in geo-web first. Ask-first. Audited.",
        input: { id: z.string().describe("Key id.") },
        run: (a, { api }) => api("DELETE", `/admin/v1/keys/${seg(a.id)}`),
    },

    // ---- Data ----
    {
        name: "geo_list_datasets", route: "GET /admin/v1/datasets", annotations: READ,
        description: "The data behind lookups, per source (photon, places, addresses, geolite2, dbip; addresses is the US house-number index built from TIGER and OpenAddresses): the live and previous versions, what is preparing (with any error), when upstream published it (age_seconds) and the attribution.",
        input: {},
        run: (_, { api }) => api("GET", "/admin/v1/datasets"),
    },
    {
        name: "geo_refresh_dataset", route: "POST /admin/v1/datasets/{source}/refresh", annotations: OUTWARD,
        description: "Make a source due at the updater's next pass (within 5 minutes): it checks upstream and installs a newer version only if there is one. A Photon planet update downloads tens of GB; a first addresses build downloads ~15 GB (TIGER and OpenAddresses) and takes hours. Platform admins only.",
        input: { source: z.enum(["photon", "places", "addresses", "geolite2", "dbip"]) },
        run: (a, { api }) => api("POST", `/admin/v1/datasets/${seg(a.source)}/refresh`),
    },
    {
        name: "geo_rollback_dataset", route: "POST /admin/v1/datasets/{source}/rollback", annotations: { ...DESTRUCTIVE, idempotentHint: false },
        description: "Swap a source's live and previous versions: every app's answers change within 30 s. For a bad data update. ASK-FIRST: refuses unless confirm: true after the user approved it. Platform admins only.",
        input: { source: z.enum(["photon", "places", "addresses"]), confirm: z.boolean().optional().describe("Must be true: the user approved this rollback.") },
        run: (a, { api }) => {
            if (a.confirm !== true) throw new ToolError("a rollback changes every app's answers: get the user's approval, then call again with confirm: true");
            return api("POST", `/admin/v1/datasets/${seg(a.source)}/rollback`);
        },
    },

    // ---- Orgs, members, invites ----
    {
        name: "geo_list_orgs", route: "GET /admin/v1/orgs", annotations: READ,
        description: "Orgs this token reaches (every org for a platform admin).",
        input: {},
        run: (_, { api }) => api("GET", "/admin/v1/orgs"),
    },
    {
        name: "geo_get_org", route: "GET /admin/v1/orgs/{org}", annotations: READ,
        description: "One org.",
        input: { org: orgArg },
        run: (a, { api, cfg }) => api("GET", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}`),
    },
    {
        name: "geo_create_org", route: "POST /admin/v1/orgs", annotations: WRITE,
        description: "Create an org (platform admins only). Audited.",
        input: { slug: z.string(), name: z.string() },
        run: (a, { api }) => api("POST", "/admin/v1/orgs", { body: { slug: a.slug, name: a.name } }),
    },
    {
        name: "geo_update_org", route: "PATCH /admin/v1/orgs/{org}", annotations: IDEMPOTENT_WRITE,
        description: "Rename an org. Needs manage_org. Audited.",
        input: { org: orgArg, name: z.string() },
        run: (a, { api, cfg }) => api("PATCH", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}`, { body: { name: a.name } }),
    },
    {
        name: "geo_list_members", route: "GET /admin/v1/orgs/{org}/members", annotations: READ,
        description: "An org's members and their roles (owner, admin, developer, viewer).",
        input: { org: orgArg },
        run: (a, { api, cfg }) => api("GET", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}/members`),
    },
    {
        name: "geo_set_member", route: "PUT /admin/v1/orgs/{org}/members/{account}", annotations: IDEMPOTENT_WRITE,
        description: "Add an account to an org or change its role. Needs manage_org (manage_owners for owner). Audited.",
        input: { org: orgArg, account: z.string().describe("Account id or email."), role },
        run: (a, { api, cfg }) => api("PUT", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}/members/${seg(a.account)}`, { body: { role: a.role } }),
    },
    {
        name: "geo_remove_member", route: "DELETE /admin/v1/orgs/{org}/members/{account}", annotations: DESTRUCTIVE,
        description: "Remove an account from an org (an org keeps at least one owner). Needs manage_org. Confirm with the user first.",
        input: { org: orgArg, account: z.string().describe("Account id or email.") },
        run: (a, { api, cfg }) => api("DELETE", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}/members/${seg(a.account)}`),
    },
    {
        name: "geo_list_invites", route: "GET /admin/v1/orgs/{org}/invites", annotations: READ,
        description: "An org's open invites.",
        input: { org: orgArg },
        run: (a, { api, cfg }) => api("GET", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}/invites`),
    },
    {
        name: "geo_create_invite", route: "POST /admin/v1/orgs/{org}/invites", annotations: WRITE,
        description: "Invite an email to an org with a role; accepted when that person signs in to geo-web. Needs manage_org.",
        input: { org: orgArg, email: z.string(), role, expires_in_days: z.number().int().positive().optional() },
        run: (a, { api, cfg }) => api("POST", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}/invites`, {
            body: { email: a.email, role: a.role, expires_in_days: a.expires_in_days },
        }),
    },
    {
        name: "geo_revoke_invite", route: "DELETE /admin/v1/orgs/{org}/invites/{id}", annotations: DESTRUCTIVE,
        description: "Revoke an open invite.",
        input: { org: orgArg, id: z.string() },
        run: (a, { api, cfg }) => api("DELETE", `/admin/v1/orgs/${seg(pick(a.org, cfg.org, "org"))}/invites/${seg(a.id)}`),
    },

    // ---- Accounts ----
    {
        name: "geo_list_accounts", route: "GET /admin/v1/accounts", annotations: READ,
        description: "Geo accounts (platform admins only), optionally by status or a name/email substring. Pending accounts signed in through SSO and wait for approval or an invite.",
        input: { status: z.enum(["pending", "active", "suspended"]).optional(), q: z.string().optional() },
        run: (a, { api }) => api("GET", "/admin/v1/accounts", { query: { status: a.status, q: a.q } }),
    },
    {
        name: "geo_get_account", route: "GET /admin/v1/accounts/{account}", annotations: READ,
        description: "One account by id or email, with its memberships.",
        input: { account: z.string().describe("Account id or email.") },
        run: (a, { api }) => api("GET", `/admin/v1/accounts/${seg(a.account)}`),
    },
    {
        name: "geo_create_account", route: "POST /admin/v1/accounts", annotations: WRITE,
        description: "Pre-create an account (platform admins only), so its first SSO sign-in links to it. Accepts every open invite for the email.",
        input: {
            email: z.string(), name: z.string().optional(),
            status: z.enum(["pending", "active", "suspended"]).optional(),
            platform_admin: z.boolean().optional(),
        },
        run: (a, { api }) => api("POST", "/admin/v1/accounts", { body: { email: a.email, name: a.name, status: a.status, platform_admin: a.platform_admin } }),
    },
    {
        name: "geo_update_account", route: "PATCH /admin/v1/accounts/{account}", annotations: IDEMPOTENT_WRITE,
        description: "Approve (active), suspend or rename an account, or change platform admin (platform admins only; never your own status or flag). Suspending ends its sessions and tokens. Confirm with the user first.",
        input: {
            account: z.string().describe("Account id or email."),
            name: z.string().optional(),
            status: z.enum(["pending", "active", "suspended"]).optional(),
            platform_admin: z.boolean().optional(),
        },
        run: (a, { api }) => api("PATCH", `/admin/v1/accounts/${seg(a.account)}`, { body: { name: a.name, status: a.status, platform_admin: a.platform_admin } }),
    },

    // ---- Audit and SSO ----
    {
        name: "geo_list_audit", route: "GET /admin/v1/audit", annotations: READ,
        description: "The audit log, newest first: who changed what (apps and settings, keys and limits, overrides, misses, members, accounts, datasets). Page with `before` (the last entry's id). Without org or app it needs a platform admin; otherwise manage_org.",
        input: {
            org: z.string().optional().describe("Only this org. Default: GEO_ORG if set."),
            app: z.string().optional().describe("Only this app (id, or slug with org)."),
            before: z.number().int().optional().describe("Entries older than this id."),
            limit: z.number().int().min(1).max(500).optional(),
        },
        run: (a, { api, cfg }) => api("GET", "/admin/v1/audit", { query: { org: a.org || cfg.org, app: a.app, before: a.before, limit: a.limit } }),
    },
    {
        name: "geo_list_sso_providers", route: "GET /admin/v1/sso/providers", annotations: READ,
        description: "geo-web's sign-in providers (platform admins): issuer, client id, scopes, enabled, has_client_secret (never the secret) and the redirect_url to register.",
        input: {},
        run: (_, { api }) => api("GET", "/admin/v1/sso/providers"),
    },
];

// Routes with no tool, and why. test/parity.test.js fails on a route in
// routes.json that is in neither TOOLS nor here, and on a skip for a route
// geo-api no longer serves.
export const SKIPS = {
    "HEAD /healthcheck": "same answer as GET /healthcheck (geo_health); Lattice's probe",
    "POST /admin/v1/apps/{app}/keys": "key minting: the new geo_sk_/geo_pk_ secret would enter the transcript. Mint in geo-web",
    "POST /admin/v1/me/tokens": "token minting: the new geo_pat_ token would enter the transcript, and geo-api mints only from a fresh geo-web sign-in",
    "POST /v1/frontend-tokens": "token minting: a geo_ft_ token is for one signed-in user of an app's frontend, minted by its backend; never for an agent",
    "POST /admin/v1/sso/providers": "carries the provider's client_secret: key material never passes through an agent. Configure in geo-web or with curl (geo-api AGENTS.md)",
    "PATCH /admin/v1/sso/providers/{provider}": "may carry the provider's client_secret: key material never passes through an agent. Configure in geo-web or with curl",
    "GET /auth/sso/providers": "browser sign-in flow for geo-web (the login page's provider list), not an API for agents",
    "GET /auth/sso/login": "browser sign-in flow for geo-web: redirects to the identity provider",
    "GET /auth/sso/callback": "browser sign-in flow for geo-web: the identity provider's redirect back",
    "POST /auth/sso/backchannel-logout/{provider}": "called by the identity provider (Forta) to end sessions, never by an agent",
    "POST /auth/logout": "ends a geo-web browser session (cookie); personal tokens are revoked with geo_revoke_token",
    "GET /openapi.json": "geo-api's OpenAPI document (its REST reference for geo-web's Docs tab and Postman), not an operation; an agent reads geo-api's docs, not this endpoint",
    "GET /openapi.yaml": "the same OpenAPI document as YAML; see GET /openapi.json",
    "POST /admin/v1/apps/{app}/playground": "geo-web's playground: runs one /v1 lookup as an app through an admin credential, audited per call and rate limited per person, for the dashboard. The lookup tools do the same with the app's GEO_API_KEY",
};

// runTool runs one tool with argument errors answered as tool errors.
export async function runTool(tool, args, ctx) {
    try {
        return await tool.run(args || {}, ctx);
    } catch (err) {
        if (err instanceof ToolError) return { success: false, error: err.message };
        throw err;
    }
}

// --- Server instructions and prompts ---

export const SERVER_INSTRUCTIONS = `Geo is appleby.cloud's self-hosted geocoding, autocomplete and IP lookup service (geo.appleby.cloud, API geo-api.appleby.cloud). It replaced HERE for appleby.cloud apps; it is not HERE, Google or Mapbox, so never use their docs or keys for it.

- Tenancy: org -> app -> keys. Admin tools act as GEO_API_TOKEN (a geo_pat_ personal token: its account's roles viewer, developer, admin, owner). Something outside its orgs answers 404, a role too low 403. geo_me says what it may do. An app slug is unique only in its org: pass org with a slug, or the app's id.
- Lookups (geo_geocode, geo_geocode_structured, geo_reverse, geo_autocomplete, geo_batch, geo_lookup_ip(s), geo_ip_me) use GEO_API_KEY, a geo_sk_ backend key, and spend that app's rate and caps like any client. Errors carry a reason: RATE_LIMITED, QUOTA_EXHAUSTED, IP_BLOCKED (retry_after_s), KEY_INVALID, KEY_EXPIRED, ENDPOINT_NOT_ALLOWED, INVALID_QUERY (bad or too long input, countries outside the app's). A 503 means the engine or the IP data is unavailable: retry after retry_after_s.
- Answers: info.served_from says where (override, l1, l2, places, photon, here, miss); every place has source, data_version and confidence. IP answers are approximate (accuracy_radius_km). Show the attribution wherever you show IP or OSM-derived data.
- Misses and overrides: a miss is a query that found nothing (soft: only a weak match). Fix one by pinning the answer with geo_create_override (a place, or a classification like remote), which also resolves the misses it answers; triage the rest with geo_resolve_miss. Misses are the app's users' search text: don't copy them anywhere else.
- Writes are ask-first: overrides change what real users get, geo_update_app replaces settings whole and geo_update_key replaces a key's limits whole (read first, send the merged set), revokes and deletes are not recoverable, and geo_rollback_dataset needs confirm: true.
- Secrets never pass through here: minting keys and tokens and setting SSO client secrets are not tools (use geo-web). Masked values (geo_**********) are deliberate.
- Data: geo_list_datasets shows the live Photon, place-list and IP data versions and anything preparing or failed.

Prompts: check (platform health), trace (why a query geocodes the way it does), report (an app's state), triage-misses (work the misses inbox with the user).`;

function userPrompt(body) {
    return { messages: [{ role: "user", content: { type: "text", text: body } }] };
}

export const PROMPTS = [
    {
        name: "check",
        title: "Check Geo",
        description: "Is Geo healthy: API and database, data versions and failed updates, and keys near their caps. Read-only.",
        args: { app: z.string().optional().describe("Also check this app's keys and misses (id, or slug with GEO_ORG).") },
        build: ({ app }) => userPrompt(`Check Geo${app ? ` and app \`${app}\`` : ""}. Read-only: call no write tool.

1. geo_health: database reachable, version.
2. geo_me: which account this check runs as.
3. geo_list_datasets: for each source, the live version and its age_seconds; flag a Photon or places version older than ~2 weeks, IP data older than ~2 weeks, and anything in preparing with an error.
4. ${app ? `geo_list_keys { app: "${app}" }, then geo_get_quota for each active key: flag a cap above 80% used, and keys never used or unused for 30 days. geo_list_misses { app: "${app}", status: "open" }: how many, and the top few by count.` : "geo_get_usage for GEO_ORG (or each org from geo_list_orgs) over the last day grouped by app: flag a high refused or misses share."}
5. If GEO_API_KEY is set: geo_geocode { q: "Moraga, CA" } should answer Moraga, California (served_from places or photon) in well under a second.

Report one line first, "Geo healthy" or what is wrong, then a short table, then anything to act on. Suggest fixes; don't make them.`),
    },
    {
        name: "trace",
        title: "Trace a lookup",
        description: "Why a query geocodes the way it does: the answer, where it was served from, overrides and misses for it. Read-only.",
        args: {
            query: z.string().describe("The text as a user typed it."),
            app: z.string().optional().describe("App id, or slug with GEO_ORG (default GEO_APP)."),
        },
        build: ({ query, app }) => userPrompt(`Trace how Geo answers ${JSON.stringify(query || "")}${app ? ` for app \`${app}\`` : ""}. Read-only.

1. geo_geocode { q: ${JSON.stringify(query || "")} } (and geo_autocomplete if this came from a search box): the top results with label, match_level, confidence, source, data_version, and info.served_from and classification.
2. geo_list_overrides { query: ${JSON.stringify(query || "")}${app ? `, app: "${app}"` : ""} }: an override (app, then org, then global) wins over everything; is one pinning this?
3. geo_list_misses${app ? ` { app: "${app}" }` : ""}: is it in the inbox (as its normalized form), how often, soft or not?
4. geo_list_datasets: the data versions the answer came from.

Report: what users get, why (override, place list, Photon, cache, miss), and whether an override or a data fix would help. Propose any override for my approval; don't create it.`),
    },
    {
        name: "report",
        title: "App report",
        description: "An app's state: settings, keys and their limits and quota, usage, misses and overrides, recent changes. Read-only.",
        args: { app: z.string().optional().describe("App id, or slug with GEO_ORG (default GEO_APP).") },
        build: ({ app }) => userPrompt(`Report on Geo app ${app ? `\`${app}\`` : "(GEO_APP)"}. Read-only.

In parallel: geo_get_app, geo_list_keys, geo_get_usage { app${app ? `: "${app}"` : ""}, granularity: "day", group_by: ["endpoint", "served_from"] }, geo_list_misses { status: "open" }, geo_list_overrides { app }, geo_list_audit { app, limit: 20 }. Then geo_get_quota for each active key.

Report: countries and key defaults; keys (type, prefix, effective limits, last use, cap use); lookups per day by endpoint and the share served from cache, the place list and Photon; refused and misses; the open misses worth an override; the last admin changes.`),
    },
    {
        name: "triage-misses",
        title: "Triage misses",
        description: "Work through an app's open misses with the user: propose an override or ignore for each, and apply only what the user approves.",
        args: { app: z.string().optional().describe("App id, or slug with GEO_ORG (default GEO_APP)."), limit: z.string().optional().describe("How many misses (default 20).") },
        build: ({ app, limit: n }) => userPrompt(`Triage the open misses of Geo app ${app ? `\`${app}\`` : "(GEO_APP)"}.

1. geo_list_misses { status: "open"${app ? `, app: "${app}"` : ""} }; take the top ${n || 20} by count.
2. For each, decide: a place (geo_geocode a better spelling to find where it is), a classification (e.g. remote for "WFH" / "anywhere"), or ignore (typos, not a place, too vague).
3. Show me one table: query, count, proposal (place label and position, classification, or ignore). Wait for my OK; I may change rows.
4. Apply only the approved rows: geo_create_override { scope: "app", ... } for places and classifications (it resolves the matching misses itself), geo_resolve_miss { status: "ignored" } for the rest.
5. Re-run geo_geocode on two or three of them to confirm the override answers (served_from override).

Never copy miss text outside this conversation: it is the app's users' search text.`),
    },
];

// --- Server ---

export function buildServer(cfg = config(), fetchFn = fetch) {
    const server = new McpServer({ name: "geo", version: pkg.version }, { instructions: SERVER_INSTRUCTIONS });
    const ctx = { cfg, api: (m, p, o) => api(m, p, o, cfg, fetchFn) };
    for (const t of TOOLS) {
        server.registerTool(t.name, {
            title: t.name,
            description: `${t.description}\n\nRoute: ${t.route}`,
            inputSchema: t.input,
            annotations: t.annotations,
        }, async (args) => ({ content: [{ type: "text", text: JSON.stringify(await runTool(t, args, ctx), null, 2) }] }));
    }
    for (const p of PROMPTS) {
        server.registerPrompt(p.name, { title: p.title, description: p.description, argsSchema: p.args }, (args) => p.build(args || {}));
    }
    return server;
}

function isMain() {
    try {
        return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isMain()) {
    const cfg = config();
    if (!cfg.token && !cfg.key) {
        console.error("Set GEO_API_TOKEN (a geo_pat_ personal token, for the admin tools) and/or GEO_API_KEY (a geo_sk_ backend key, for lookups). Mint them in geo-web.");
        process.exit(1);
    }
    await buildServer(cfg).connect(new StdioServerTransport());
}
