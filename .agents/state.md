# State — ollama-cache-opencode

## Goal
Give opencode the same ollama prefix-cache benefit the omp/pi extension gets
natively: a self-contained OpenAI-compatible loopback proxy that stabilizes
prompt bytes before they reach ollama, plus `/ollama-usage`.

## Current (v1.0.0, public `dumbzombies/ollama-cache-opencode`, branch `main`, code as of `2bd2eb3` — later commits here only touch this bank)

`plugins/ollama-cache.ts` binds `127.0.0.1:${OLLAMA_OC_PORT ?? 11500}` at module
load (opencode evaluates plugin modules at startup and never calls the exported
`server` hook). Routes:

| route | behaviour |
|---|---|
| `GET /healthz` | `{ok, service:"ollama-cache-opencode", version, port, upstream}` — the port-reuse contract |
| `GET /v1/models` | ollama `/api/tags` mapped to the OpenAI list shape (5 min cache, mirrored to `~/.cache/ollama-cache/models.json`) |
| `GET /api/models` | full rows (`id`, `name`, `reasoning`, `contextWindow`, `maxTokens`) for `install.sh` |
| `POST /v1/chat/completions` | rewrite (`sanitizeMessages`, `sortTools`) → append-only assert → forward to `${OLLAMA_BASE_URL}/v1/chat/completions` → passthrough with upstream status/content-type; SSE streamed unmodified while complete SSE events are scanned for `usage` |
| `GET /api/state` | meter (`requests`, `errors`, token counts) + cloud info |

No `<environment>` item is injected — opencode ships its own env block. Cloud
account key is env-only (`OLLAMA_CLOUD_KEY`).

Supporting files: `commands/ollama-usage.md` (`!` runs the script),
`bin/ollama-usage.sh` (reads the published state file, verifies `/healthz`
`service` before trusting the port, prints `server …` / `requests …` / token
lines / `account:`-prefixed account lines, `--json` for raw state),
`install.sh` (`--dry-run`, `*.bak-ollama-cache` backups, copies plugin + command
+ script, merges `provider.ollama-cache` into `opencode.jsonc` with a Python
JSONC merge, model list from a running proxy's `/api/models` → raw `/api/tags`
fallback → `{}` with a warning), `opencode.jsonc.example`, `README.md`,
`LICENSE`, `package.json` (`files: ["plugins","commands","bin"]`, `homepage` +
`repository`).

`install.sh` now also supports the piped path: with no checkout beside the
script it clones `https://github.com/dumbzombies/ollama-cache-opencode`
(`OLLAMA_CACHE_OC_REPO` overrides, `--dry-run` prints the fetch line) into a
`mktemp -d` that an `EXIT` trap removes, and reads
`opencode.jsonc.example` from that staged tree.

## Verification
- `bun test` → 17 pass / 0 fail: rewrite (system+user reminder stripped, fenced
  sample kept, assistant untouched, tools sorted), byte-identical non-stream and
  SSE passthrough, metering into the state file from both shapes, `/v1/models`
  catalog mapping, `/api/state`, `/healthz`, port-taken contract, 404 route.
- `bash -n install.sh && bash -n bin/ollama-usage.sh` → clean.
- **Piped install proven end to end:** fetched
  `raw.githubusercontent.com/.../main/install.sh`, ran `--dry-run` (prints the
  fetch, writes nothing) and then a real run against a stub ollama on 11999 —
  plugin/command/script copied into a scratch config dir and
  `provider.ollama-cache` merged with the probed model (`qwen3-coder:30b`, ctx
  65536, `apiKey: "local"`, `baseURL: http://127.0.0.1:11500/v1`).
- Two-turn E2E against the **installed** plugin file: turn-2 message prefix
  extends turn-1, system text stripped, tools `a,z`, `requests: 2` in
  `opencode-server.json`.
- Installed into `~/.config/opencode` (plugin, `command/ollama-usage.md`,
  `~/.local/bin/ollama-usage`); `opencode models` lists
  `ollama-cache/qwen3-coder:30b` and `ollama-cache/gpt-oss:20b` with display
  names; `/ollama-usage` renders (prints "no server" when opencode is not
  running, which is correct).

## Blockers
None.

## Next actions
- Re-run `install.sh` after pulling new ollama tags — opencode's `models`
  config is static; the proxy endpoints are always live.
- A live `opencode run` needs a real ollama (or an SSE-emitting stub): a stub
  answering `stream:true` with JSON makes opencode retry 10 times.
