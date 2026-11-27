# ollama-cache-opencode

Ollama prefix-cache maximizer for [opencode](https://opencode.ai): a self-contained
OpenAI-compatible loopback proxy that stabilizes prompt bytes before they reach `ollama`,
plus `/ollama-usage`.

Ollama's prefix cache is automatic and client-invisible: it keys on the exact bytes of
system prompt + tool schemas + message prefix and reports the hit as
`prompt_eval_cached_count`. This plugin never memoizes responses, dedupes requests or wraps
`fetch`. It only stabilizes the bytes opencode already sends.

Sibling repos: [ollama-cache-pi](https://github.com/dumbzombies/ollama-cache-pi) (the omp/pi
extension, which carries the same rule set natively) and
[ollama-cache-hermes](https://github.com/dumbzombies/ollama-cache-hermes) (the Python
model-provider port).

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/dumbzombies/ollama-cache-opencode/main/install.sh | bash
```

Or from a clone, which installs your local files rather than fetching:

```bash
git clone https://github.com/dumbzombies/ollama-cache-opencode
cd ollama-cache-opencode && ./install.sh
```

`install.sh` copies the plugin, the `/ollama-usage` command and the state script, then merges
the `provider.ollama-cache` block into `~/.config/opencode/opencode.jsonc`, generating the
model list from the live `/api/tags` + `/api/show` probe. Every overwritten file is backed up
as `*.bak-ollama-cache`. A re-run is idempotent. `--dry-run` prints the plan and writes
nothing.

`OPENCODE_CONFIG_DIR` and `OLLAMA_USAGE_BIN` override the two destinations.
`OLLAMA_CACHE_OC_REPO` points the curl path at a fork or a pinned copy.

## First run

Restart opencode, then:

```
/model          pick an ollama-cache/* model
/ollama-usage   local counters + account block
```

**opencode's `models` config is static**, so a new ollama tag is not visible until
`install.sh` runs again. The proxy's own `GET /v1/models` is always live; re-run install (or
edit the block by hand) when the catalog changes.

## Why a proxy, not a plain baseURL

opencode v2.x has no per-request request-body transform hook, so the only place to touch the
payload before it reaches ollama is in front of the socket. The plugin binds
`127.0.0.1:11500` at module load and `opencode.jsonc` points the `ollama-cache` provider at
it.

## What the proxy does

Request side only — responses are piped through byte-for-byte, stream SSE and non-stream
alike.

1. **Reminder stripping.** `<system-reminder>` blocks carrying a date (`Today: YYYY-MM-DD`),
   `current working directory`, or `cwd:` are cut from the system message and from user
   messages. Fence-aware: a pasted sample inside a ``` block is content, not markup.
2. **Volatile lines.** In the system message only, standalone `Today:` / directory /
   `date:` / `session-id:` / `context left` / `This session may have run before.` lines are
   dropped, and the text is `.trimEnd()`ed. User-authored text outside a reminder block is
   never rewritten; assistant messages are never touched.
3. **Fixed tool order.** `tools` is sorted by `function.name ?? name`, because ollama hashes
   tools in order.
4. **Append-only assert.** The prefix (`model` + system text + tools + messages, each element
   `JSON.stringify`ed and joined with `\u0000` — no enclosing array, which would never be a
   prefix of its own growth) is compared with the previous request's. A non-append is logged
   as `[ollama-cache] prefix drift at byte N` when `OLLAMA_CACHE_DEBUG=1`. Diagnostic only:
   the request still goes out.
5. **Metering.** Requests, errors and token counts (from JSON bodies and from the last SSE
   chunk carrying `usage`) are published to `~/.cache/ollama-cache/opencode-server.json`
   atomically after each request.

No `<environment>` item is injected: opencode ships its own environment block, and a second
source would only add bytes.

## Endpoints

| route | purpose |
|---|---|
| `GET /healthz` | liveness + `service: "ollama-cache-opencode"` (the port-reuse contract) |
| `GET /v1/models` | ollama catalog mapped to the OpenAI list shape (5 min cache, mirrored to `models.json`) |
| `POST /v1/chat/completions` | rewrite → forward → passthrough |
| `GET /api/state` | meter + account, what `/ollama-usage` reads |

Port contract: the provider block carries a fixed `baseURL`, so the plugin hides nothing by
walking ports. A second opencode process finds 11500 answering with
`service: "ollama-cache-opencode"` and shares it; a foreign listener is reported on stderr
and left alone.

## Configuration

| variable | default | meaning |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | ollama server the proxy forwards to |
| `OLLAMA_OC_PORT` | `11500` | loopback port (must match the provider `baseURL`) |
| `OLLAMA_CLOUD_KEY` | — | ollama.com account key for the `account:` lines |
| `OLLAMA_CLOUD_URL` | `https://ollama.com` | account API host (mirror or test double) |
| `OLLAMA_CACHE_STATE_DIR` | `~/.cache/ollama-cache` | where state and the model mirror are written |
| `OLLAMA_CACHE_DEBUG` | — | `1` logs prefix drift, probe failures and port reuse to stderr |

The account key is env-only here: there is no `/login` credential store for ollama-cloud in
opencode. Without `OLLAMA_CLOUD_KEY` the report prints `account: no OLLAMA_CLOUD_KEY set`
and the local counters still work.

## Troubleshooting

`/ollama-usage` says no server: opencode was started without the plugin, or it failed to
load; launch `opencode run` from a terminal to see the error.
`port 11500 is held by another service`: something else owns the port. Set `OLLAMA_OC_PORT`
and set the same value in the provider block's `baseURL`.
No models in `/model`: the provider block is missing or empty — re-run `install.sh` with
ollama answering.
A new tag is missing: opencode's model list is static; re-run `install.sh`.
Cache hit rate low: check `prefix drift` in `/ollama-usage` with `OLLAMA_CACHE_DEBUG=1`; a
non-append means the client rewrote earlier messages.

## Tests

```bash
bun test        # 17 tests: rewrite, passthrough, metering, catalog, port contract
bash -n install.sh && bash -n bin/ollama-usage.sh
```

End-to-end against a stub ollama server: a two-turn session shows the turn-2 request prefix
starting with turn-1's, tools sorted in both, and `requests: 2` in
`~/.cache/ollama-cache/opencode-server.json`.

## Limits

- A stripped reminder reaches the model only as absent — opencode re-adds the current one on
  the next turn, which is the next request's head, so the strip is what keeps the prefix
  stable.
- The model mirror is a cache: delete `~/.cache/ollama-cache/models.json` to force a fresh
  probe.
- Costs are zero for local ollama; `/ollama-usage` reports tokens rather than money.

## License

MIT
