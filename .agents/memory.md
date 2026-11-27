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

## 2026-11-27 (2) — published; piped install; family alignment

- **Published:** `dumbzombies/ollama-cache-opencode`, public, default branch
  `main` (renamed from `master` before the first push so the `curl | bash` URL
  and the README clone URL resolve).
- **Piped install added.** The installer was clone-only
  (`die "run this from the repo clone"`), which is the one install path the
  mistral-vibe sibling offers and this one did not. It now mirrors
  `mistral-vibe-opencode/install.sh`: `stage="$here"`, and when no
  `plugins/ollama-cache.ts` sits beside the script it clones the repo
  (`OLLAMA_CACHE_OC_REPO` override) into a `mktemp -d` with an `EXIT` trap.
  **Gotcha:** the provider-merge step also referenced `$here/opencode.jsonc.example`
  — after staging it must read `$stage/opencode.jsonc.example`, or the piped
  path fails at the last step with "no such file" while every earlier step
  reported `ok`.
- **Verified the piped path for real,** not just `bash -n`: fetched the raw
  `main/install.sh`, ran `--dry-run` (writes nothing, prints the fetch), then a
  real run against a stub ollama — provider block merged with the probed model.
- **`package.json` gained `homepage` + `repository`** and `.gitignore` gained
  `.DS_Store`, matching the vibe trio's files.
- **Vision is not modelled here:** unlike `ollama-cache-pi` (which stores
  `input: ["text","image"]` per model and had a mirror-parsing bug for it),
  this port's `OllamaModel` has no vision field and the provider example always
  writes `"attachment": false`. That is a capability gap shared with the vibe
  sibling (`mistral-vibe-opencode` writes `attachment` per model), so filling it
  is a feature, not an alignment fix — leave it until a vision tag needs it.

## 2026-11-27 (3) — sync hygiene: do not record a HEAD you are about to move

- `state.md` had `HEAD <sha>`, but writing that file is a commit, so the recorded
  sha was always one behind. Now: **"code as of `<sha>` — later commits here only
  touch this bank"**, which stays true.
- No source changed; `bun test` 17/17 and `bash -n` clean.
