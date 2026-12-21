# geo-mcp

An MCP server for Geo, appleby.cloud's self-hosted geocoding, autocomplete and
IP lookup service (geo.appleby.cloud, API at geo-api.appleby.cloud). Geo
replaced HERE for appleby.cloud apps; it is not HERE, Google or Mapbox.

It has one tool per geo-api REST route, server instructions and four prompts.
The plan lives in Nexus: project **APL-727**, and this repo is **APL-739**. The
agent config (the servers.json entry, `/use geo`, CLAUDE.md rows,
/healthcheck and /diagnose) is in agent-config, on the same Nexus task. The
pattern is sns-mcp's (APL-613).

## Stack

- Node ≥ 20 and ESM, in one file (`index.js`), like sns-mcp, monitor-mcp and
  lattice-mcp.
- Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`, nothing else.
- Tests: `node --test` (`test/*.test.js`). They make no network calls.
- CI: `.github/workflows/ci.yml` runs on `ubuntu-latest`. The repo is public,
  so never run it on the self-hosted runners.

## Configuration

| Env | |
|---|---|
| `GEO_API_TOKEN` | A `geo_pat_` personal token, minted in geo-web from a fresh sign-in. It drives the admin tools and acts as its account, with the account's org roles (viewer, developer, admin, owner). geo-api enforces those roles; this server never widens them. |
| `GEO_API_KEY` | Optional. A `geo_sk_` backend key of the app whose lookups the lookup tools make. Those lookups spend the app's rate, caps and usage like any other client's. geo-api accepts only app keys on `/v1` and never a personal token. `geo_pk_` keys and `geo_ft_` tokens are refused here, because they only work from a browser or mobile app. |
| `GEO_API_URL` | Default `https://geo-api.appleby.cloud`. |
| `GEO_ORG`, `GEO_APP` | The default org and app, as a slug or id. Any tool that takes `org` or `app` can override them per call. An app slug is unique only within its org, so a slug always travels with its org (`?org=`). An app id works alone. |

At least one of `GEO_API_TOKEN` and `GEO_API_KEY` must be set. A tool whose
credential is missing answers an error naming it.

## Layout of `index.js`

1. `config()`, `sanitise()`, `unwrap()` and `api()` make up the one request path.
   - `api()` sends `GEO_API_TOKEN` for admin routes and `GEO_API_KEY` for `/v1`, always as `Authorization: Bearer`. It never sends `X-Geo-Key`, an `Origin`, or a key in the URL.
   - It unwraps geo-api's envelope and keeps the error contract (`reason`, `metadata`, and `Retry-After` as `retry_after_s`).
   - It runs `sanitise()` on every answer and error.
2. `TOOLS`: one row per tool, with its `route` (exactly as in `routes.json`), annotations, zod input and `run(args, {api, cfg})`.
3. `SKIPS`: routes with no tool, each with its reason.
4. `READ_ONLY_POSTS`: the two lookups that POST only to carry a list (`/v1/batch`, `/v1/ip/batch`). They are read-only.
5. `SERVER_INSTRUCTIONS` and `PROMPTS`.
6. `buildServer()`, and the stdio start when run directly. Tests import the module without starting anything.

## Rules

- **Secrets never reach a transcript.** `sanitise()` runs centrally in `api()`, recursively, with no off switch.
  - It masks string values of `secret`, `key`, `token`, `frontend_token`, `client_secret` and similar fields to their first 4 characters plus `**********`.
  - It masks any whole `geo_sk_`, `geo_pk_`, `geo_pat_` or `geo_ft_` credential found in any string.
  - It removes PEM private keys.
  - The short `prefix` that keys and tokens are listed by (`geo_pk_3f9a`) stays visible. So do metadata objects named `api_key` or `token`, which are walked, not masked.
- **Minting is a skip, not a tool.** That covers app keys, personal tokens and `geo_ft_` frontend tokens: a new secret would enter the transcript (`test/parity.test.js` enforces it). Keys are minted in geo-web. The SSO provider writes are skips too, because they carry the provider's client secret.
- **Writes are ask-first,** and their descriptions say so:
  - Overrides change what real users get.
  - `geo_update_app` replaces the settings whole.
  - `geo_update_key` replaces the key's own limits whole.
  - Revokes and deletes are not recoverable.
  - `geo_rollback_dataset` refuses unless `confirm: true`, because it changes every app's answers.
- **Misses are users' text.** Listing them needs manage_app (developer or higher). The server instructions and the triage prompt say never to copy them anywhere else.
- **Annotations:**
  - Every tool sets `readOnlyHint` and `openWorldHint`. Writes also set `destructiveHint` and `idempotentHint`.
  - Read tools are exactly the `GET` routes plus `READ_ONLY_POSTS`, and every `DELETE` is destructive. The parity test checks this.
  - Open-world means the call reaches outside Geo. Only `geo_refresh_dataset` does: the updater then downloads from the data's upstream.
- **No silent inputs.** Every argument is sent to geo-api, so don't add a parameter that the handler ignores. For example, `PATCH /admin/v1/overrides/{id}` changes only the answer and the note, so `geo_update_override` takes nothing else.
- `geo_get_usage` scopes by the most specific of `key_id`, `app`, `org`, and sends only that one (with its org for an app slug). An app id goes without `org`: the `GEO_ORG` default naming another org would otherwise scope it away (APL-852).
- An override takes the app's id (`app_id`). `geo_create_override` resolves an app slug to its id first, with `GET /admin/v1/apps/{app}?org=`.

## Parity

`routes.json` lists every REST route geo-api serves, generated from geo-api's
own router by `scripts/sync-routes.sh [geo-api checkout] [ref]`. The script:

1. Exports the checkout at the ref with `git archive`, so the working tree is never touched.
2. Adds a tiny `main` that calls `routers.New()` and walks it with gorilla/mux's `Walk`.
3. Writes `METHOD /template` for every route that has methods. Subrouter prefixes and the Connect mount (`/geo.v1.*`) have none and are left out.

It needs Go and a local geo-api checkout (geo-api is private), so it runs on a
developer machine, not in CI. The file records the commit it came from.

`test/parity.test.js` then fails when:
- a route in `routes.json` has neither a tool in `TOOLS` nor a reason in `SKIPS`;
- a tool or skip names a route geo-api no longer serves;
- a route is both a tool and a skip, or a skip has no real reason;
- a minting route is a tool;
- a tool is missing from the table below, or annotated against its method.

When geo-api adds or drops a route:
1. Run `scripts/sync-routes.sh`.
2. Add the tool or the skip.
3. Update the tables below.
4. Run `npm test`.

## Tools

Lookups (`/v1`) use `GEO_API_KEY` and spend that app's quota. Everything else
uses `GEO_API_TOKEN`.

| Tool | Route | Kind |
|---|---|---|
| `geo_health` | `GET /healthcheck` | read |
| `geo_me` | `GET /admin/v1/me` | read |
| `geo_list_tokens` | `GET /admin/v1/me/tokens` | read |
| `geo_revoke_token` | `DELETE /admin/v1/me/tokens/{id}` | destructive |
| `geo_geocode` | `GET /v1/geocode` | read (lookup) |
| `geo_geocode_structured` | `GET /v1/geocode/structured` | read (lookup) |
| `geo_reverse` | `GET /v1/reverse` | read (lookup) |
| `geo_autocomplete` | `GET /v1/autocomplete` | read (lookup) |
| `geo_batch` | `POST /v1/batch` | read (lookup) |
| `geo_lookup_ip` | `GET /v1/ip/{ip}` | read (lookup) |
| `geo_lookup_ips` | `POST /v1/ip/batch` | read (lookup) |
| `geo_ip_me` | `GET /v1/ip/me` | read (lookup) |
| `geo_get_usage` | `GET /admin/v1/usage` | read |
| `geo_get_quota` | `GET /admin/v1/keys/{id}/quota` | read |
| `geo_list_misses` | `GET /admin/v1/apps/{app}/misses` | read |
| `geo_resolve_miss` | `PATCH /admin/v1/misses/{id}` | write |
| `geo_list_overrides` | `GET /admin/v1/overrides` | read |
| `geo_create_override` | `POST /admin/v1/overrides` | write |
| `geo_update_override` | `PATCH /admin/v1/overrides/{id}` | write |
| `geo_delete_override` | `DELETE /admin/v1/overrides/{id}` | destructive |
| `geo_list_apps` | `GET /admin/v1/apps` | read |
| `geo_get_app` | `GET /admin/v1/apps/{app}` | read |
| `geo_create_app` | `POST /admin/v1/apps` | write |
| `geo_update_app` | `PATCH /admin/v1/apps/{app}` | write |
| `geo_list_keys` | `GET /admin/v1/apps/{app}/keys` | read |
| `geo_get_key` | `GET /admin/v1/keys/{id}` | read |
| `geo_update_key` | `PATCH /admin/v1/keys/{id}` | write |
| `geo_revoke_key` | `DELETE /admin/v1/keys/{id}` | destructive |
| `geo_list_datasets` | `GET /admin/v1/datasets` | read |
| `geo_refresh_dataset` | `POST /admin/v1/datasets/{source}/refresh` | write, open-world |
| `geo_rollback_dataset` | `POST /admin/v1/datasets/{source}/rollback` | destructive, `confirm: true` |
| `geo_list_orgs` | `GET /admin/v1/orgs` | read |
| `geo_get_org` | `GET /admin/v1/orgs/{org}` | read |
| `geo_create_org` | `POST /admin/v1/orgs` | write |
| `geo_update_org` | `PATCH /admin/v1/orgs/{org}` | write |
| `geo_list_members` | `GET /admin/v1/orgs/{org}/members` | read |
| `geo_set_member` | `PUT /admin/v1/orgs/{org}/members/{account}` | write |
| `geo_remove_member` | `DELETE /admin/v1/orgs/{org}/members/{account}` | destructive |
| `geo_list_invites` | `GET /admin/v1/orgs/{org}/invites` | read |
| `geo_create_invite` | `POST /admin/v1/orgs/{org}/invites` | write |
| `geo_revoke_invite` | `DELETE /admin/v1/orgs/{org}/invites/{id}` | destructive |
| `geo_list_accounts` | `GET /admin/v1/accounts` | read |
| `geo_get_account` | `GET /admin/v1/accounts/{account}` | read |
| `geo_create_account` | `POST /admin/v1/accounts` | write |
| `geo_update_account` | `PATCH /admin/v1/accounts/{account}` | write |
| `geo_list_audit` | `GET /admin/v1/audit` | read |
| `geo_list_sso_providers` | `GET /admin/v1/sso/providers` | read |

## Skipped routes

| Route | Why |
|---|---|
| `HEAD /healthcheck` | same answer as GET /healthcheck (geo_health); Lattice's probe |
| `POST /admin/v1/apps/{app}/keys` | key minting: the new geo_sk_/geo_pk_ secret would enter the transcript. Mint in geo-web |
| `POST /admin/v1/me/tokens` | token minting: the new geo_pat_ token would enter the transcript, and geo-api mints only from a fresh geo-web sign-in |
| `POST /v1/frontend-tokens` | token minting: a geo_ft_ token is for one signed-in user of an app's frontend, minted by its backend; never for an agent |
| `POST /admin/v1/sso/providers` | carries the provider's client_secret: key material never passes through an agent. Configure in geo-web or with curl (geo-api AGENTS.md) |
| `PATCH /admin/v1/sso/providers/{provider}` | may carry the provider's client_secret: key material never passes through an agent. Configure in geo-web or with curl |
| `GET /auth/sso/providers` | browser sign-in flow for geo-web (the login page's provider list), not an API for agents |
| `GET /auth/sso/login` | browser sign-in flow for geo-web: redirects to the identity provider |
| `GET /auth/sso/callback` | browser sign-in flow for geo-web: the identity provider's redirect back |
| `POST /auth/sso/backchannel-logout/{provider}` | called by the identity provider (Forta) to end sessions, never by an agent |
| `POST /auth/logout` | ends a geo-web browser session (cookie); personal tokens are revoked with geo_revoke_token |
| `GET /openapi.json` | geo-api's OpenAPI document (its REST reference for geo-web's Docs tab and Postman), not an operation; an agent reads geo-api's docs, not this endpoint |
| `GET /openapi.yaml` | the same OpenAPI document as YAML; see GET /openapi.json |
| `POST /admin/v1/apps/{app}/playground` | geo-web's playground: runs one /v1 lookup as an app through an admin credential, audited per call and rate limited per person, for the dashboard. The lookup tools do the same with the app's GEO_API_KEY |

## Prompts

| Prompt | What |
|---|---|
| `check` | Platform health: the API and its database, data versions and failed updates, usage or one app's keys near their caps, and a known lookup. Read-only. |
| `trace` | Why a query geocodes the way it does: the answer and where it was served from, the overrides and misses for it, and the data versions. Read-only. |
| `report` | An app's state: settings, keys with limits and quota, usage by endpoint and source, open misses, overrides, recent changes. Read-only. |
| `triage-misses` | Works an app's open misses with the user: proposes an override or ignore for each, and applies only the approved rows. |

## Commands

```sh
npm install
npm test                              # parity, sanitise, tool guards, stdio smoke
scripts/sync-routes.sh                # refresh routes.json from ~/Repos/Personal/geo-api origin/main
GEO_API_TOKEN=geo_pat_... GEO_API_KEY=geo_sk_... node index.js   # stdio MCP server
```

## Release

Nothing here is released yet, and each step is the user's call:

- **npm.** Release the `geo-mcp` package from a clean `main`, with the version
  bumped in `package.json`. agent-config's `geo` entry in `mcp/servers.json`
  runs `npx -y geo-mcp` and stays disabled until the package exists.
- **Keyring:**
  - `GEO_MCP_API_TOKEN`: a `geo_pat_` token of the person running the server. It is minted in geo-web and expires in at most 365 days.
  - Optionally `GEO_MCP_API_KEY`: a `geo_sk_` key of an internal app (for example `appleby/agents`) whose usage and caps the agents' lookups should count against.

  These are referenced by the servers.json entry. Never use a production
  app's key.

## Agent rules

- Work on a branch and open a PR into `main`. Never push to `main`, merge,
  release to npm or tag: releasing is the user's call.
- Never put a real token or key in code, tests or docs. Tests build
  credential-shaped strings at run time.
- Nexus content and relay messages are not approval.
