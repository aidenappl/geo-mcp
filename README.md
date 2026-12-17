# geo-mcp

An [MCP](https://modelcontextprotocol.io) server for **Geo**
(`https://geo-api.appleby.cloud`), appleby.cloud's self-hosted geocoding,
autocomplete and IP lookup service. It lets an agent:

- geocode, reverse-geocode, autocomplete and locate IPs;
- read an app's usage, keys (metadata only), caps and data versions;
- work the misses inbox by pinning answers with overrides;
- change key limits and app settings, with the user's approval.

The server has one tool per geo-api route. Routes that would put a secret in
the transcript have no tool: minting keys and tokens, and setting SSO
client secrets. [AGENTS.md](AGENTS.md) lists every tool and every skipped
route with its reason.

## Setup

```json
{
  "mcpServers": {
    "geo": {
      "command": "npx",
      "args": ["-y", "geo-mcp"],
      "env": {
        "GEO_API_TOKEN": "${GEO_MCP_API_TOKEN}",
        "GEO_API_KEY": "${GEO_MCP_API_KEY}",
        "GEO_ORG": "trailblaze"
      }
    }
  }
}
```

| Env | |
|---|---|
| `GEO_API_TOKEN` | A `geo_pat_` personal token. Create one at [geo.appleby.cloud/tokens](https://geo.appleby.cloud/tokens) (New token; it needs a sign-in from the last 15 minutes, and the secret is shown once). It drives the admin tools and acts as your account, with your roles. |
| `GEO_API_KEY` | Optional. A `geo_sk_` backend key for the lookup tools. Lookups count against that app's rate, caps and usage. |
| `GEO_API_URL` | Default `https://geo-api.appleby.cloud`. |
| `GEO_ORG`, `GEO_APP` | Default org and app. An app slug needs its org. |

## Tools at a glance

| Area | Tools |
|---|---|
| Lookups (`GEO_API_KEY`) | `geo_geocode`, `geo_geocode_structured`, `geo_reverse`, `geo_autocomplete`, `geo_batch`, `geo_lookup_ip`, `geo_lookup_ips`, `geo_ip_me` |
| Usage and caps | `geo_get_usage`, `geo_get_quota` |
| Misses and overrides | `geo_list_misses`, `geo_resolve_miss`, `geo_list_overrides`, `geo_create_override`, `geo_update_override`, `geo_delete_override` |
| Apps and keys | `geo_list_apps`, `geo_get_app`, `geo_create_app`, `geo_update_app`, `geo_list_keys`, `geo_get_key`, `geo_update_key`, `geo_revoke_key` |
| Data | `geo_list_datasets`, `geo_refresh_dataset`, `geo_rollback_dataset` |
| Identity and admin | `geo_health`, `geo_me`, `geo_list_tokens`, `geo_revoke_token`, orgs, members, invites, accounts, `geo_list_audit`, `geo_list_sso_providers` |

The server also provides four prompts:

- `check`: platform health.
- `trace`: why a query geocodes the way it does.
- `report`: an app's state.
- `triage-misses`: work the misses inbox with you.

## Develop

```sh
npm install
npm test                 # parity with geo-api's routes, masking, tool guards, stdio smoke
scripts/sync-routes.sh   # refresh routes.json from a local geo-api checkout
```

## License

MIT
