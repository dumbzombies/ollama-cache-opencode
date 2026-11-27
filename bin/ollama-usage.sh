#!/usr/bin/env bash
# ollama-cache state, for /ollama-usage and for hand.
#
#   ollama-usage          human-readable
#   ollama-usage --json   raw /api/state
#
# The plugin publishes the port it bound in
# ~/.cache/ollama-cache/opencode-server.json, so an install on a non-default
# OLLAMA_OC_PORT is still reachable. The file outlives a killed session, so the
# published port is only trusted when something answers there with our service.
set -u

STATE_DIR="${OLLAMA_CACHE_STATE_DIR:-$HOME/.cache/ollama-cache}"
STATE_FILE="$STATE_DIR/opencode-server.json"
JSON=0
[ "${1:-}" = "--json" ] && JSON=1

port=""
if [ -f "$STATE_FILE" ]; then
  published="$(jq -r '.port // empty' "$STATE_FILE" 2>/dev/null || true)"
  if [ -n "$published" ]; then
    svc="$(curl -fsS --max-time 2 "http://127.0.0.1:$published/healthz" 2>/dev/null | jq -r '.service // empty' 2>/dev/null || true)"
    [ "$svc" = "ollama-cache-opencode" ] && port="$published"
  fi
fi
[ -z "$port" ] && port="${OLLAMA_OC_PORT:-11500}"

base="http://127.0.0.1:$port"
state="$(curl -fsS --max-time 4 "$base/api/state" 2>/dev/null || true)"
if [ -z "$state" ]; then
  echo "ollama-cache: no server on $base — start opencode with the ollama-cache plugin loaded" >&2
  exit 1
fi

if [ "$JSON" = 1 ]; then
  printf '%s\n' "$state"
  exit 0
fi

printf '%s' "$state" | jq -r '
  def num: if . == null then "0" else tostring end;
  "Ollama usage",
  "server \(.upstream) · port \(.port) · v\(.version) · up \(.uptime_s // 0)s",
  "requests \(.requests | num) · errors \(.errors | num) · catalog \(.models | length) models",
  "tokens \(.input_tokens | num) in · \(.cached_tokens | num) cached · \(.output_tokens | num) out"
    + (if (.input_tokens // 0) > 0 then " · \(((1000 * (.cached_tokens // 0)) / .input_tokens | floor) / 10)% cached" else "" end),
  (if .hasKey != true then "account: no OLLAMA_CLOUD_KEY set"
   else
     ( .cloud.plan
       | select(. != null)
       | "account: plan $\(.balance // 0) left of $\(.allowance // 0)" +
         (if .resetsAt then " · resets \(.resetsAt | split("T")[0])" else "" end)
     ),
     ( .cloud.purchased | select(. != null) | "account: credits $\(.) purchased" ),
     ( .cloud.total | select(. != null) | "account: total $\(.) available" ),
     ( .cloud.usage
       | select(. != null)
       | "account: 24h \(.requests // 0) req · $\(.usd // 0) · \(.input // 0) in · \(.output // 0) out"
     ),
     ( .cloud.error | select(. != null) | "account: \(.)" )
   end)'
