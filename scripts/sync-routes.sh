#!/usr/bin/env bash
# Regenerates routes.json: every REST route geo-api serves, read with
# gorilla/mux's Walk from geo-api's own router (routers.New), not parsed from
# source. Run it when geo-api gains or drops a route, then give the route a
# tool or a documented skip (AGENTS.md, "Parity").
#
# Usage: scripts/sync-routes.sh [geo-api checkout] [git ref]
#   defaults: ~/Repos/Personal/geo-api and origin/main
# Needs Go. Reads the checkout through `git archive`, so it never touches the
# checkout's working tree.
set -euo pipefail

repo=${1:-$HOME/Repos/Personal/geo-api}
ref=${2:-origin/main}
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

commit=$(git -C "$repo" rev-parse --short=12 "$ref")
git -C "$repo" archive "$ref" | tar -x -C "$tmp"
mkdir -p "$tmp/cmd/geo-mcp-routes"
cat > "$tmp/cmd/geo-mcp-routes/main.go" <<'GO'
package main

import (
	"encoding/json"
	"os"
	"sort"

	"github.com/aidenappl/geo-api/routers"
	"github.com/gorilla/mux"
)

func main() {
	r, ok := routers.New().(*mux.Router)
	if !ok {
		panic("routers.New() is no longer a *mux.Router: update scripts/sync-routes.sh")
	}
	var out []string
	_ = r.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		path, err := route.GetPathTemplate()
		if err != nil {
			return nil
		}
		methods, err := route.GetMethods()
		if err != nil {
			return nil // a subrouter prefix or the Connect mount, not a route
		}
		for _, m := range methods {
			out = append(out, m+" "+path)
		}
		return nil
	})
	sort.Strings(out)
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(map[string]any{"source": os.Args[1], "routes": out})
}
GO
(cd "$tmp" && GOFLAGS=-p=2 go run ./cmd/geo-mcp-routes "aidenappl/geo-api@$commit") > "$root/routes.json"
echo "routes.json: $(grep -c '"[A-Z]* /' "$root/routes.json") routes from geo-api@$commit"
