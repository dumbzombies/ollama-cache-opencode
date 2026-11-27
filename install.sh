#!/usr/bin/env bash
# Install ollama-cache into opencode.
#   1. plugin file into <config>/plugins/. It starts its own loopback server on
#      127.0.0.1:11500 when opencode loads it, so no external proxy is needed.
#   2. provider block merged into <config>/opencode.jsonc, with the model list
#      generated from a running proxy (or ollama directly) — re-run after new tags.
#   3. /ollama-usage command + the state script on PATH
#
#   ./install.sh                      # from a clone, into ~/.config/opencode
#   curl -fsSL https://raw.githubusercontent.com/dumbzombies/ollama-cache-opencode/main/install.sh | bash
#   OPENCODE_CONFIG_DIR=… ./install.sh
#   OLLAMA_USAGE_BIN=… ./install.sh   # where ollama-usage lands
#   OLLAMA_BASE_URL=… ./install.sh    # probe another ollama server
#   OLLAMA_CACHE_OC_REPO=…            # fetch another source (fork, pin)
#   ./install.sh --dry-run            # print the plan, write nothing
set -eu
self="${BASH_SOURCE[0]:-}"
if [ -n "$self" ] && [ -f "$self" ]; then
  here="$(cd "$(dirname "$self")" && pwd)"
else
  here=""   # piped: everything is fetched below
fi
repo="${OLLAMA_CACHE_OC_REPO:-https://github.com/dumbzombies/ollama-cache-opencode}"
cfg="${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
bin="${OLLAMA_USAGE_BIN:-$HOME/.local/bin}"
ollama="${OLLAMA_BASE_URL:-http://127.0.0.1:11434}"
DRY=0

step() { printf '==> %s\n' "$*"; }
ok() { printf ' ok  %s\n' "$*"; }
note() { printf '     %s\n' "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }

for a in "$@"; do
  case "$a" in
    -h|--help) awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "$0"; exit 0 ;;
    --dry-run) DRY=1 ;;
    *) die "unknown option: $a" ;;
  esac
done

# Every file this script overwrites is backed up first, so a re-run and a
# hand-edited config are both safe.
install_file() {
  local src="$1" dest="$2"
  if [ "$DRY" = 1 ]; then note "would copy $src -> $dest"; return 0; fi
  mkdir -p "$(dirname "$dest")"
  [ -f "$dest" ] && [ ! "$src" -ef "$dest" ] && cp "$dest" "$dest.bak-ollama-cache"
  cp "$src" "$dest"
}

[ -d "$cfg" ] || die "opencode config dir not found: $cfg (create it, or set OPENCODE_CONFIG_DIR)"

# `curl | bash` has no checkout beside it, so fetch one. A clone uses its own
# files, which keeps a local edit installable without a push.
cleanup=""
stage="$here"
if [ -z "$stage" ] || [ ! -f "$stage/plugins/ollama-cache.ts" ]; then
  stage="$(mktemp -d)"
  cleanup="$stage"
  if [ "$DRY" = 1 ]; then
    note "would fetch $repo into $stage"
  else
    git clone --depth 1 "$repo" "$stage/repo" >/dev/null 2>&1 || die "could not fetch $repo"
    stage="$stage/repo"
  fi
fi
trap '[ -n "$cleanup" ] && rm -rf "$cleanup"' EXIT

step "plugin -> $cfg/plugins"
install_file "$stage/plugins/ollama-cache.ts" "$cfg/plugins/ollama-cache.ts"
ok "$cfg/plugins/ollama-cache.ts"

step "command -> $cfg/command"
install_file "$stage/commands/ollama-usage.md" "$cfg/command/ollama-usage.md"
install_file "$stage/bin/ollama-usage.sh" "$bin/ollama-usage"
[ "$DRY" = 1 ] || chmod +x "$bin/ollama-usage"
ok "$bin/ollama-usage"

step "provider block -> $cfg/opencode.jsonc"
conf="$cfg/opencode.jsonc"
if [ ! -f "$conf" ]; then
  if [ "$DRY" = 1 ]; then note "would create $conf"; else printf '{\n  "$schema": "https://opencode.ai/config.json"\n}\n' > "$conf"; fi
fi
if [ "$DRY" = 1 ]; then
  note "would merge provider.ollama-cache into $conf (models from the proxy on ${OLLAMA_OC_PORT:-11500}, else $ollama)"
else
  python3 - "$conf" "$stage/opencode.jsonc.example" "$ollama" "${OLLAMA_OC_PORT:-11500}" <<'PY'
import json, shutil, sys, urllib.error, urllib.request

conf, example, ollama, oc_port = sys.argv[1], sys.argv[2], sys.argv[3].rstrip("/"), sys.argv[4]


def get(base, path, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    headers = {} if payload is None else {"Content-Type": "application/json"}
    request = urllib.request.Request(f"{base}{path}", data=data, headers=headers)
    with urllib.request.urlopen(request, timeout=3) as response:
        return json.load(response)


def context_of(show):
    parameters = show.get("parameters")
    if isinstance(parameters, str):
        for line in parameters.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0] == "num_ctx" and parts[1].isdigit():
                return int(parts[1])
    for key, value in (show.get("model_info") or {}).items():
        if key.endswith(".context_length") and isinstance(value, int) and value > 0:
            return value
    return None


def from_proxy():
    """A running plugin knows the exact display names and limits."""
    payload = get(f"http://127.0.0.1:{oc_port}", "/api/models")
    out = {}
    for model in payload.get("models", []):
        model_id = model.get("id")
        if not model_id:
            continue
        out[model_id] = {
            "name": model.get("name") or model_id,
            "reasoning": bool(model.get("reasoning")),
            "attachment": False,
            "tool_call": True,
            "limit": {"context": int(model.get("contextWindow") or 32768), "output": 32768},
        }
    return out


def from_ollama():
    """Fallback with no proxy running: raw ids, real capability flags."""
    out = {}
    for entry in get(ollama, "/api/tags").get("models", []):
        model_id = entry.get("name") or entry.get("model")
        if not model_id or "embed" in model_id or "rerank" in model_id:
            continue
        try:
            show = get(ollama, "/api/show", {"model": model_id})
        except (urllib.error.URLError, OSError):
            show = {}
        capabilities = [c.lower() for c in (show.get("capabilities") or []) if isinstance(c, str)]
        out[model_id] = {
            "name": model_id,
            "reasoning": "thinking" in capabilities,
            "attachment": False,
            "tool_call": True,
            "limit": {"context": context_of(show) or 32768, "output": 32768},
        }
    return out


try:
    models = from_proxy()
except (urllib.error.URLError, OSError, ValueError):
    try:
        models = from_ollama()
        print("note: no proxy answered; model names are raw ollama ids — restart opencode and re-run install for display names")
    except (urllib.error.URLError, OSError, ValueError) as error:
        print(f"warning: could not probe {ollama} ({error}); writing an empty model map — re-run install when ollama is up")
        models = {}

with open(example) as f:
    block = json.load(f)["provider"]["ollama-cache"]
block["models"] = models

with open(conf) as f:
    data = json.load(f)
if data.get("provider", {}).get("ollama-cache") == block:
    print("provider already present in", conf)
    raise SystemExit
shutil.copy(conf, conf + ".bak-ollama-cache")
data.setdefault("provider", {})["ollama-cache"] = block
with open(conf, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
print(f"merged ollama-cache provider into {conf} with {len(models)} model(s) (backup: opencode.jsonc.bak-ollama-cache)")
PY
fi

step "next"
cat <<EOF
    restart opencode, pick an ollama-cache/* model, then run /ollama-usage.
    The plugin binds 127.0.0.1:11500 on load; nothing else needs to run.
    Port taken? A second opencode process reuses a server that answers
    /healthz with service "ollama-cache-opencode"; a foreign listener is
    reported instead. Set OLLAMA_OC_PORT (and the provider baseURL).
    New ollama tags? Re-run this script: opencode's model list is static.
    Bound port: ~/.cache/ollama-cache/opencode-server.json (ollama-usage reads it).
EOF
