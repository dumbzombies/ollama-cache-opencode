# Memory — ollama-cache-opencode

## 2026-11-27 — initial port

- **opencode 2.3.2 has no per-request request-body hook**, and it evaluates
  plugin modules at startup but never calls an exported `server` hook. Anything
  deferred does not run, so the bind must happen at module load. That is why this
  is a loopback proxy rather than a `baseURL`-only provider.
- **Port contract is fixed, not walked.** The provider block carries a constant
  `baseURL`, so walking ports would point the provider at nothing. On
  `EADDRINUSE` the plugin probes `/healthz`; if the answer's `service` is ours it
  reuses that server, otherwise it prints a conflict warning and leaves the
  foreign listener alone (a test asserts the second `Bun.serve` on the taken port
  throws while the first keeps serving).
- **`models` in `opencode.jsonc` is static** — opencode does not fetch
  `/v1/models` for an `@ai-sdk/openai-compatible` provider, so a new ollama tag
  stays invisible until the config is regenerated. Hence `install.sh` generates
  the block from a *running* proxy's `GET /api/models` (exact display names and
  contexts), falling back to a raw `/api/tags` probe, then to `models: {}` with
  a printed warning. That is also why `/api/models` exists alongside
  `/v1/models`.
- **A non-SSE stub causes a retry storm.** Answering a `stream:true` request with
  a JSON body makes opencode retry ~10 times with `OpenAI Chat stream ended
  without finish_reason`. Any E2E fixture must emit real SSE
  (`data: {...}\n\n` … `data: [DONE]`) and a `finish_chunk` with
  `finish_reason`.
- **Rewrite fidelity details that matter:**
  - System text is right-trimmed as part of sanitization; user text is only
    touched inside a volatile `<system-reminder>` block. Assistant messages are
    copied through untouched.
  - A stripped-to-empty system message keeps `""` rather than disappearing —
    the provider expects the system turn to exist.
  - `sanitizeMessages`/`sortTools` return the original array when nothing
    changed, so the hot path allocates nothing.
  - Tool ordering keys on `function.name ?? name`, because ollama hashes tools in
    order.
- **Append-only serialization:** `JSON.stringify` each element and join with
  `\u0000`, no enclosing array. Wrapping the list makes a closed `[…]` the
  comparison base, which is never a prefix of its own growth and false-positives
  every turn. Prefix = `model` + system content + `tools` + non-system messages.
- **Responses are never modified**, so passthrough is plain byte copying: read
  the body once for non-stream (to meter it) and re-emit the same bytes; for
  streams copy chunks through while scanning only *complete* SSE events
  (buffered until `\n\n`) so a chunk split mid-JSON cannot parse into bogus usage.
- **Only `content-type` and `accept` are forwarded upstream.** ollama is local
  and keyless, and a client's `Authorization` must never be sent to a server that
  would ignore it.
- **`displayName` is copied verbatim from `ollama-cache-pi`**, including the
  `BRAND` table and the version fold. A hand-rolled splitter produced
  `Qwen 3 Coder 30b` / `DeepSeek V4 4 1 Flash 1017`; the verbatim port yields
  `Qwen3 Coder 30B` / `DeepSeek V4.1 Flash`.
- **Test harness needs a dynamic import** (`await import("../plugins/…")`) with a
  comment explaining why: the module binds its port at load, so the env
  (upstream URL, port, scratch state dir) must be set first; a static import
  hoists above those assignments. Ports come from a free-port helper, never a
  fixed constant.
- **The usage script trusts the published port only if `/healthz` answers with
  our `service`** — the state file outlives a killed session, and a stale port
  would otherwise be reported as a live proxy.
