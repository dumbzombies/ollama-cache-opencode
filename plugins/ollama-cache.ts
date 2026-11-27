// ollama-cache for opencode — self-contained.
//
// Why a loopback server rather than a plain baseURL: opencode v2.x has no
// per-request body transform hook, so the only place to stabilize prompt bytes
// before they reach ollama is in front of the socket. This plugin starts an
// OpenAI-compatible server on 127.0.0.1:11500 and the provider block in
// opencode.jsonc points at it. Nothing else runs.
//
// What it rewrites (request side only; responses are piped through untouched):
//   * date/cwd `<system-reminder>` blocks are cut from the system message and
//     from user messages, fence-aware (fenced samples are content, not markup);
//   * standalone volatile lines in the SYSTEM message (Today:, cwd:, date:,
//     session id, context left) are dropped;
//   * `tools` is sorted by name, because ollama hashes tools in order;
//   * the message prefix is compared with the previous request's and a
//     non-append is logged (diagnostic only, never a rewrite).
//
// Environment is NOT injected here: opencode ships its own env block, so a
// second source would only add bytes.
//
// opencode evaluates plugin modules at startup and never calls the exported
// `server` hook in this build, so the bind happens at module load.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const VERSION = "1.0.0";
const SERVICE = "ollama-cache-opencode";
const PORT = Number(process.env.OLLAMA_OC_PORT ?? 11500);
const BASE = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
const STATE_DIR = process.env.OLLAMA_CACHE_STATE_DIR ?? join(homedir(), ".cache", "ollama-cache");
const STATE_FILE = join(STATE_DIR, "opencode-server.json");
const MODELS_FILE = join(STATE_DIR, "models.json");
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_DRAIN_BYTES = 64 * 1024 * 1024;
const MODELS_TTL_MS = 5 * 60_000;
const CLOUD_TTL_MS = 60_000;
const CLOUD_TIMEOUT_MS = 4_000;
const CLOUD_ATTEMPTS = 3;
/** Statuses worth retrying on the account API (mirrors the pi extension). */
const RETRY_STATUS = new Set([401, 403, 429, 500, 502, 503, 504]);

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined;
}

function debug(message: string): void {
  if (process.env.OLLAMA_CACHE_DEBUG === "1") console.error(`[ollama-cache] ${message}`);
}

//#region text sanitation

const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";
const FENCE_LINE = /^\s*(```|~~~)/;
const REMINDER_NEEDLE = /<system-reminder>|current working directory|Today: \d{4}-\d{2}-\d{2}/;

/** Whole lines that are regenerated per render and carry no user intent. */
const VOLATILE_LINE = [
  /^\s*Today:\s*\d{4}-\d{2}-\d{2}\b.*$/i,
  /^\s*(?:current )?(?:working )?directory\s*[:=]\s*.+$/i,
  /^\s*cwd\s*[:=]\s*.+$/i,
  /^\s*(?:current )?(?:date|time)\s*[:=]\s*.+$/i,
  /^\s*(?:session|request)[-_ ]?id\s*[:=]\s*.+$/i,
  /^\s*(?:context (?:left|window|used))\b.*$/i,
  /^\s*This session may have run before\..*$/i,
];

const VOLATILE_LINE_GATE = new RegExp(VOLATILE_LINE.map((re) => re.source).join("|"), "im");

/** A reminder block is volatile when it carries a clock or working directory. */
function reminderIsVolatile(block: string): boolean {
  return (
    /current working directory/i.test(block) ||
    /Today:\s*\d{4}-\d{2}-\d{2}/.test(block) ||
    /\bcwd\s*[:=]/i.test(block)
  );
}

export interface SanitizeResult {
  text: string;
  changed: boolean;
}

/**
 * Remove volatile reminder blocks from `text`.
 *
 * Fenced code is copied verbatim: a pasted `<system-reminder>` sample inside a
 * ``` block is content, not an injection point. `lineRules` also drops
 * standalone volatile lines (system message only — user text is never rewritten
 * outside a reminder block).
 */
export function sanitizeText(text: string, lineRules: boolean): SanitizeResult {
  if (!REMINDER_NEEDLE.test(text) && !(lineRules && VOLATILE_LINE_GATE.test(text))) {
    return { text, changed: false };
  }
  const out: string[] = [];
  let changed = false;
  let fenced = false;
  let inReminder = false;
  let block: string[] = [];
  const flush = () => {
    if (reminderIsVolatile(block.join("\n"))) changed = true;
    else out.push(...block);
    block = [];
  };
  for (const line of text.split("\n")) {
    if (!inReminder && FENCE_LINE.test(line)) {
      fenced = !fenced;
      out.push(line);
      continue;
    }
    if (fenced) {
      out.push(line);
      continue;
    }
    if (inReminder) {
      block.push(line);
      if (line.includes(REMINDER_CLOSE)) {
        inReminder = false;
        flush();
      }
      continue;
    }
    const open = line.indexOf(REMINDER_OPEN);
    if (open !== -1) {
      const before = line.slice(0, open);
      if (before.trim()) out.push(before);
      const close = line.indexOf(REMINDER_CLOSE, open);
      if (close !== -1) {
        const body = line.slice(open, close + REMINDER_CLOSE.length);
        if (reminderIsVolatile(body)) changed = true;
        else out.push(body);
        const after = line.slice(close + REMINDER_CLOSE.length);
        if (after.trim()) out.push(after);
      } else {
        inReminder = true;
        block.push(line.slice(open));
      }
      continue;
    }
    if (lineRules && VOLATILE_LINE.some((re) => re.test(line))) {
      // Dropped outright: a fixed-width marker would still come and go with the
      // line it replaced, which is the instability being removed.
      changed = true;
      continue;
    }
    out.push(line);
  }
  if (inReminder) flush();
  if (!changed) return { text, changed: false };
  return { text: out.join("\n"), changed: true };
}

/** Wide content part shape; ollama and opencode both speak this. */
function joinablePart(part: { type?: unknown }): boolean {
  return part.type === "text" || part.type === "input_text";
}

function rewriteContent(content: unknown, lineRules: boolean): { content: unknown; changed: boolean } {
  if (typeof content === "string") {
    const result = sanitizeText(content, lineRules);
    // System text loses its trailing whitespace so equal prompts really are
    // equal byte for byte; user text is never trimmed.
    const text = lineRules ? result.text.trimEnd() : result.text;
    return { content: text, changed: result.changed || text !== content };
  }
  if (!Array.isArray(content)) return { content, changed: false };
  let changed = false;
  const next: unknown[] = [];
  for (const part of content) {
    const p = rec(part);
    if (!p || typeof p.text !== "string" || !joinablePart({ type: p.type })) {
      next.push(part);
      continue;
    }
    const result = sanitizeText(p.text, lineRules);
    if (!result.changed) {
      next.push(part);
      continue;
    }
    changed = true;
    const text = lineRules ? result.text.trimEnd() : result.text;
    if (text.trim() !== "") next.push({ ...p, text });
  }
  return { content: next, changed };
}

/**
 * Strip volatile reminder bytes from a chat/completions `messages` array.
 * System/developer messages get the whole-line rules too; assistant messages are
 * never touched. Returns the same array when nothing changed.
 */
export function sanitizeMessages(messages: unknown[]): unknown[] {
  let changed = false;
  const next = messages.map((message) => {
    const m = rec(message);
    if (!m) return message;
    const role = typeof m.role === "string" ? m.role : "";
    const lineRules = role === "system" || role === "developer";
    if (!lineRules && role !== "user") return message;
    const result = rewriteContent(m.content, lineRules);
    if (!result.changed) return message;
    changed = true;
    // A stripped-to-empty system message keeps an empty string rather than
    // vanishing: opencode's provider expects the system turn to exist.
    return { ...m, content: result.content };
  });
  return changed ? next : messages;
}

//#endregion

//#region tool ordering

function toolName(tool: unknown): string {
  const t = rec(tool);
  if (!t) return "";
  if (typeof t.name === "string") return t.name;
  const fn = rec(t.function);
  return typeof fn?.name === "string" ? fn.name : "";
}

/** Stable name order; the original array when it is already sorted. */
export function sortTools(tools: unknown[]): unknown[] {
  let sorted = true;
  for (let i = 1; i < tools.length; i++) {
    if (toolName(tools[i - 1]) > toolName(tools[i])) {
      sorted = false;
      break;
    }
  }
  if (sorted) return tools;
  return [...tools].sort((a, b) => (toolName(a) < toolName(b) ? -1 : toolName(a) > toolName(b) ? 1 : 0));
}

//#endregion

//#region append-only assert

export function firstDiffOffset(prev: string, cur: string): number {
  const n = Math.min(prev.length, cur.length);
  for (let i = 0; i < n; i++) if (prev[i] !== cur[i]) return i;
  return n;
}

let baseline: string | null = null;

/** Test hook: forget the append-only baseline. */
export function resetBaselineForTests(): void {
  baseline = null;
}

/**
 * Compare the request prefix with the previous one's. Items are joined without
 * an enclosing array: a closed `[…]` never has a longer prefix as its own
 * prefix, so the check would false-positive on the very growth it expects.
 *
 * Diagnostic only — the request is never altered, and a drift never fails a turn.
 */
export function assertAppendOnly(prefix: string, model: string): boolean {
  const previous = baseline;
  baseline = prefix;
  if (previous === null || prefix.startsWith(previous)) return true;
  const offset = firstDiffOffset(previous, prefix);
  debug(
    `prefix drift at byte ${offset} (prev ${previous.length}B, cur ${prefix.length}B, model ${model || "?"}): ` +
      JSON.stringify(prefix.slice(Math.max(0, offset - 40), offset + 60)),
  );
  return false;
}

//#endregion

//#region models

const BRAND: Record<string, string> = {
	gpt: "GPT",
	oss: "OSS",
	glm: "GLM",
	qwen: "Qwen",
	llama: "Llama",
	gemma: "Gemma",
	phi: "Phi",
	mistral: "Mistral",
	ministral: "Ministral",
	magistral: "Magistral",
	devstral: "Devstral",
	codestral: "Codestral",
	deepseek: "DeepSeek",
	qwq: "QwQ",
	qwen2: "Qwen",
	nomic: "Nomic",
	snowflake: "Snowflake",
	command: "Command",
	cogito: "Cogito",
	yi: "Yi",
	kimi: "Kimi",
	minimax: "MiniMax",
	nemotron: "Nemotron",
	lfm: "LFM",
	smollm: "SmolLM",
	smol: "Smol",
	tinyllama: "TinyLlama",
	starcoder: "StarCoder",
	codegemma: "CodeGemma",
	granite: "Granite",
	olmo: "OLMo",
	falcon: "Falcon",
	vicuna: "Vicuna",
	openchat: "OpenChat",
	aya: "Aya",
	exaone: "EXAONE",
	glm4: "GLM",
};

export function displayName(id: string): string {
	const suffix = " (Ollama)";
	const base = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	const colon = base.indexOf(":");
	const name = colon === -1 ? base : base.slice(0, colon);
	const tag = colon === -1 ? "" : base.slice(colon + 1);
	const TOKEN = /[a-z]+[0-9]*(?:\.[0-9]+)*|[0-9]+(?:\.[0-9]+)*[a-z]*/gi;
	const parts: string[] = [];
	for (const chunk of name.split(/[-_\s]+/)) if (chunk) parts.push(...(chunk.match(TOKEN) ?? []));
	if (tag && !/^(latest|f16|f32|fp16|fp32|bf16)$/i.test(tag)) parts.push(...(tag.match(TOKEN) ?? []));
	while (parts.length > 1 && /^\d{3,}$/.test(parts[parts.length - 1])) parts.pop();
	// `…-4-0` is a version: consecutive bare numbers read better as `4.0`.
	const tokens: string[] = [];
	for (const part of parts) {
		const previous = tokens[tokens.length - 1];
		if (previous && /^\d+(?:\.\d+)*$/.test(previous) && /^\d+$/.test(part)) tokens[tokens.length - 1] = `${previous}.${part}`;
		else tokens.push(part);
	}
	const words: string[] = [];
	for (const token of tokens) {
		const lower = token.toLowerCase();
		const brand = BRAND[lower];
		if (brand) words.push(brand);
		else if (/^\d/.test(token)) words.push(token.toUpperCase());
		else if (/^[a-z]/.test(token)) words.push(token[0].toUpperCase() + token.slice(1));
		else words.push(token);
	}
	const joined = words
		.join(" ")
		.replace(/\bGPT OSS\b/, "GPT-OSS")
		.replace(/\bGPT OSS\b/g, "GPT-OSS");
	return joined ? `${joined}${suffix}` : id;
}

export interface OllamaModel {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

interface ModelCache {
  models: OllamaModel[];
  at: number;
}

let modelCache: ModelCache | null = null;
let modelInFlight: Promise<OllamaModel[]> | null = null;

function readModelMirror(): ModelCache {
  try {
    const raw: unknown = JSON.parse(readFileSync(MODELS_FILE, "utf8"));
    const list = rec(raw)?.models;
    const at = typeof rec(raw)?.at === "number" ? Number(rec(raw)?.at) : 0;
    if (!Array.isArray(list)) return { models: [], at };
    const models = list.flatMap((entry): OllamaModel[] => {
      const m = rec(entry);
      if (typeof m?.id !== "string" || !m.id) return [];
      return [
        {
          id: m.id,
          name: typeof m.name === "string" && m.name ? m.name : displayName(m.id),
          reasoning: m.reasoning === true,
          contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : 32768,
          maxTokens: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : 32768,
        },
      ];
    });
    return { models, at };
  } catch (error) {
    debug(`model mirror unreadable: ${String(error)}`);
    return { models: [], at: 0 };
  }
}

function writeModelMirror(models: OllamaModel[]): void {
  try {
    mkdirSync(dirname(MODELS_FILE), { recursive: true });
    const body = `${JSON.stringify({ version: 1, at: Date.now(), models }, null, 2)}\n`;
    const tmp = `${MODELS_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, MODELS_FILE);
  } catch (error) {
    debug(`model mirror not written: ${String(error)}`);
  }
}

async function json(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${BASE}${path}`, {
      method: init?.method ?? "GET",
      headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
    return response.ok ? await response.json() : undefined;
  } catch (error) {
    debug(`probe ${path} failed: ${String(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Embedding/rerank tags cannot chat; a tag entry for one is not a chat model. */
const NOT_CHAT = /(?:^|[^a-z])(?:embed|rerank)(?:$|[^a-z])/i;

function contextFromShow(show: Rec | undefined): number | undefined {
  if (typeof show?.parameters === "string") {
    const match = show.parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)/);
    if (match) return Number(match[1]);
  }
  const info = rec(show?.model_info);
  if (info) {
    for (const [key, value] of Object.entries(info)) {
      if (!key.endsWith(".context_length") || typeof value !== "number" || value <= 0) continue;
      return value;
    }
  }
  return undefined;
}

async function fetchModels(): Promise<OllamaModel[]> {
  const tags = await json("/api/tags");
  const raw = rec(tags)?.models;
  const ids = (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    const id = rec(entry)?.name ?? rec(entry)?.model;
    return typeof id === "string" && id && !NOT_CHAT.test(id) ? [id] : [];
  });
  // Six at a time: a phone CPU should not open a dozen sockets for a name list.
  const shows: (Rec | undefined)[] = [];
  for (let i = 0; i < ids.length; i += 6) {
    const batch = ids.slice(i, i + 6);
    shows.push(...(await Promise.all(batch.map(async (id) => rec(await json("/api/show", { method: "POST", body: { model: id } }))))));
  }
  return ids.map((id, index) => {
    const capabilities = Array.isArray(shows[index]?.capabilities)
      ? (shows[index]?.capabilities as unknown[]).flatMap((cap) => (typeof cap === "string" ? [cap.toLowerCase()] : []))
      : [];
    return {
      id,
      name: displayName(id),
      reasoning: capabilities.includes("thinking"),
      contextWindow: contextFromShow(shows[index]) ?? 32768,
      maxTokens: 32768,
    };
  });
}

/** Cached catalog; one in-flight probe at a time so parallel callers cost one round trip. */
export async function catalog(): Promise<OllamaModel[]> {
  if (modelCache && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache.models;
  if (modelInFlight) return modelInFlight;
  const run = fetchModels()
    .then((models) => {
      if (models.length > 0) {
        modelCache = { models, at: Date.now() };
        writeModelMirror(models);
        return models;
      }
      return modelCache?.models ?? readModelMirror().models;
    })
    .catch((error) => {
      debug(`catalog probe failed: ${String(error)}`);
      return modelCache?.models ?? readModelMirror().models;
    });
  modelInFlight = run;
  try {
    return await run;
  } finally {
    if (modelInFlight === run) modelInFlight = null;
  }
}

//#endregion

//#region metering + account

interface Stats {
  startedAt: number;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

const stats: Stats = {
  startedAt: Date.now(),
  requests: 0,
  errors: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
};

function writeState(): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const body = `${JSON.stringify(
      {
        service: SERVICE,
        version: VERSION,
        port: boundPort ?? PORT,
        pid: process.pid,
        upstream: BASE,
        startedAt: stats.startedAt,
        requests: stats.requests,
        errors: stats.errors,
        input_tokens: stats.inputTokens,
        output_tokens: stats.outputTokens,
        cached_tokens: stats.cachedTokens,
        at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`;
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, STATE_FILE);
  } catch (error) {
    debug(`state file not written: ${String(error)}`);
  }
}

/** Count a `usage` object from a JSON body or an SSE chunk. */
export function recordUsage(usage: Rec | undefined): void {
  if (!usage) return;
  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  stats.inputTokens += num(usage.prompt_tokens ?? usage.input_tokens);
  stats.outputTokens += num(usage.completion_tokens ?? usage.output_tokens);
  // ollama reports prompt_eval_cached style counters through the OpenAI shape's
  // `prompt_tokens_details.cached_tokens` when caching is on.
  stats.cachedTokens += num(rec(usage.prompt_tokens_details)?.cached_tokens ?? usage.cached_tokens);
}

interface CloudInfo {
  plan?: { balance?: number; allowance?: number; remainingPercent?: number; resetsAt?: string };
  purchased?: number;
  total?: number;
  usage?: { requests?: number; usd?: number; input?: number; cached?: number; output?: number };
  error?: string;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Parse `/api/balance` + `/api/usage` into the report shape. */
export function readCloudInfo(balance: unknown, usage: unknown): CloudInfo {
  const out: CloudInfo = {};
  const root = rec(balance);
  const included = rec(root?.included);
  if (included) {
    out.plan = {
      balance: num(included.balance_usd),
      allowance: num(included.allowance_usd),
      remainingPercent: num(rec(included.remaining_percent)?.value),
      resetsAt:
        typeof rec(included.period)?.until === "string" ? String(rec(included.period)?.until) : undefined,
    };
  }
  const purchased = num(rec(root?.purchased)?.balance_usd);
  if (purchased !== undefined) out.purchased = purchased;
  const spendable = (out.plan?.balance ?? 0) + (purchased ?? 0);
  if (out.plan?.balance !== undefined || purchased !== undefined) out.total = spendable;
  const totals = rec(rec(usage)?.totals);
  if (totals) {
    out.usage = {
      requests: num(totals.request_count),
      usd: num(totals.usage_usd),
      input: num(totals.input_tokens),
      cached: num(totals.cached_input_tokens),
      output: num(totals.output_tokens),
    };
  }
  return out;
}

let cloudCache: { at: number; info: CloudInfo } | null = null;

/** Test hook: forget the cached account read. */
export function resetCloudCacheForTests(): void {
  cloudCache = null;
}

export async function cloudInfo(key: string | undefined): Promise<CloudInfo> {
  if (!key) return {};
  if (cloudCache && Date.now() - cloudCache.at < CLOUD_TTL_MS) return cloudCache.info;
  const host = (process.env.OLLAMA_CLOUD_URL?.trim() || "https://ollama.com").replace(/\/+$/, "");
  const read = async (path: string): Promise<{ ok: unknown; status?: number }> => {
    for (let attempt = 1; attempt <= CLOUD_ATTEMPTS; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS);
      try {
        const response = await fetch(`${host}${path}`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: controller.signal,
        });
        if (response.ok) return { ok: await response.json() };
        if (!RETRY_STATUS.has(response.status) || attempt === CLOUD_ATTEMPTS) return { status: response.status };
        const wait = Math.min((Number(response.headers.get("retry-after")) || 1) * 1000, 5000);
        await new Promise((resolve) => setTimeout(resolve, wait));
      } catch (error) {
        debug(`account ${path} unreachable: ${String(error)}`);
        return {};
      } finally {
        clearTimeout(timer);
      }
    }
    return {};
  };
  const [balance, usage] = await Promise.all([read("/api/balance"), read("/api/usage?range=24h")]);
  const info = readCloudInfo(balance.ok, usage.ok);
  if (balance.ok === undefined && usage.ok === undefined) {
    if (balance.status === 429 || usage.status === 429) {
      info.error = "account rate limited (HTTP 429) — try again in a minute";
      cloudCache = null;
      return info;
    }
    info.error =
      balance.status !== undefined || usage.status !== undefined
        ? `account HTTP ${balance.status ?? usage.status} (key rejected or endpoint down)`
        : "account endpoint unreachable or key rejected";
  }
  cloudCache = { at: Date.now(), info };
  return info;
}

//#endregion

//#region http

const UPSTREAM_HEADERS = new Set(["content-type", "accept"]);

async function readBody(req: IncomingMessage): Promise<{ text: string } | { tooLarge: true }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  let drained = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    if (tooLarge) {
      drained += buf.length;
      if (drained > MAX_DRAIN_BYTES) break;
      continue;
    }
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buf);
  }
  return tooLarge ? { tooLarge: true } : { text: Buffer.concat(chunks).toString("utf8") };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: { message, type: "invalid_request_error", code: String(status) } });
}

/** The prefix used by the append-only assert: model, system text, tools, messages. */
export function canonicalPrefix(body: Rec): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages.find((m) => rec(m)?.role === "system");
  const rest = messages.filter((m) => rec(m)?.role !== "system");
  const head = JSON.stringify([body.model ?? "", rec(system)?.content ?? "", body.tools ?? []]);
  // Items joined without an enclosing array: a closed `[…]` is never a prefix of
  // its own growth, which would false-positive every turn.
  const tail = rest.map((message) => JSON.stringify(message)).join("\u0000");
  return `${head}\u0000${tail}`;
}

/**
 * Apply the rewrite to a parsed request body. Returns the same object (mutated
 * in place) so the caller can forward it without a copy.
 */
export function rewriteRequest(body: Rec): Rec {
  if (Array.isArray(body.messages)) {
    const before = body.messages;
    const after = sanitizeMessages(before);
    if (after !== before) body.messages = after;
  }
  if (Array.isArray(body.tools) && body.tools.length > 1) {
    const before = body.tools;
    const after = sortTools(before);
    if (after !== before) body.tools = after;
  }
  return body;
}

async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const read = await readBody(req);
  if ("tooLarge" in read) {
    res.setHeader("Connection", "close");
    return sendError(res, 413, "request body too large");
  }
  let body: Rec;
  try {
    body = rec(JSON.parse(read.text)) ?? {};
  } catch {
    return sendError(res, 400, "invalid JSON body");
  }

  rewriteRequest(body);
  assertAppendOnly(canonicalPrefix(body), typeof body.model === "string" ? body.model : "");

  stats.requests++;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    // Only content negotiation is forwarded: ollama is local and keyless, and a
    // client's Authorization must not leak to a server that would ignore it.
    if (!UPSTREAM_HEADERS.has(key) || typeof value !== "string") continue;
    headers[key] = value;
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  } catch (error) {
    stats.errors++;
    // Nothing has been sent yet, so a 502 with the upstream address is the most
    // useful thing the client can see (opencode surfaces the message verbatim).
    return sendError(res, 502, `could not reach ollama (${BASE}): ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!upstream.ok) {
    stats.errors++;
    const text = (await upstream.text()).slice(0, 2048);
    res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
    return res.end(text);
  }

  const stream = body.stream === true;
  if (!stream) {
    // Responses are never modified, but a non-stream body is read once anyway to
    // meter its usage; the bytes sent to the client stay identical.
    const text = await upstream.text();
    try {
      recordUsage(rec(rec(JSON.parse(text))?.usage));
    } catch {
      // A body that is not JSON is passed through as-is.
    }
    writeState();
    res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
    return res.end(text);
  }

  res.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (!upstream.body) return res.end();
  // Usage arrives in the final chunks of an SSE stream; scan for it while the
  // bytes go out untouched.
  let carry = "";
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded) {
        // The client hung up: stop pulling (the tokens are already paid for).
        await reader.cancel().catch(() => undefined);
        return;
      }
      const text = Buffer.from(value).toString("utf8");
      carry += text;
      // Only complete SSE events are scanned, so a chunk split mid-JSON cannot
      // parse into a bogus usage.
      const cut = carry.lastIndexOf("\n\n");
      if (cut !== -1) {
        const events = carry.slice(0, cut);
        carry = carry.slice(cut + 2);
        for (const line of events.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            recordUsage(rec(rec(JSON.parse(payload))?.usage));
          } catch {
            // Keep-alive comments and non-JSON payloads are ignored.
          }
        }
        writeState();
      }
      res.write(value);
    }
  } finally {
    res.end();
  }
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? "/").split("?")[0];
  if (req.method === "GET" && path === "/healthz") {
    return sendJson(res, 200, { ok: true, service: SERVICE, version: VERSION, port: boundPort ?? PORT, upstream: BASE });
  }
  if (req.method === "GET" && path === "/v1/models") {
    const models = await catalog();
    return sendJson(res, 200, {
      object: "list",
      data: models.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "ollama" })),
    });
  }
  if (req.method === "GET" && path === "/api/models") {
    // Full metadata, so install.sh can write opencode's static `models` block
    // with the same names and limits this proxy serves at runtime.
    return sendJson(res, 200, { models: await catalog() });
  }
  if (req.method === "GET" && path === "/api/state") {
    const key = process.env.OLLAMA_CLOUD_KEY?.trim() || undefined;
    return sendJson(res, 200, {
      ok: true,
      service: SERVICE,
      version: VERSION,
      port: boundPort ?? PORT,
      upstream: BASE,
      uptime_s: Math.round((Date.now() - stats.startedAt) / 1000),
      requests: stats.requests,
      errors: stats.errors,
      input_tokens: stats.inputTokens,
      output_tokens: stats.outputTokens,
      cached_tokens: stats.cachedTokens,
      hasKey: Boolean(key),
      cloud: await cloudInfo(key),
      models: (await catalog()).map((m) => m.id),
    });
  }
  if (req.method === "POST" && path === "/v1/chat/completions") return chat(req, res);
  return sendError(res, 404, `unknown route ${req.method} ${path}`);
}

let boundPort: number | undefined;

const server = createServer((req, res) => {
  void route(req, res).catch((error) => {
    stats.errors++;
    debug(`request failed: ${String(error)}`);
    if (!res.headersSent) sendError(res, 500, error instanceof Error ? error.message : "internal error");
    else res.end();
  });
});

server.on("listening", () => {
  boundPort = PORT;
  writeState();
  debug(`loopback on ${PORT}`);
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") {
    console.error("[ollama-cache]", error.message);
    return;
  }
  // The provider block carries a fixed baseURL, so walking ports would point it
  // at nothing. Reuse the listener only when it answers with our own service
  // name; anything else is a conflict the user has to resolve.
  void fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(2000) })
    .then(async (response) => {
      const data = rec(await response.json().catch(() => null));
      if (data?.service === SERVICE) {
        boundPort = PORT;
        debug(`reusing the ${SERVICE} server already on ${PORT}`);
        return;
      }
      console.error(
        `[ollama-cache] port ${PORT} is held by another service; set OLLAMA_OC_PORT (and the provider baseURL) to a free port`,
      );
    })
    .catch(() => {
      console.error(`[ollama-cache] port ${PORT} is held by another service; set OLLAMA_OC_PORT to a free port`);
    });
});

server.listen(PORT, "127.0.0.1");

export default {
  id: "ollama-cache.in-process",
  async setup() {
    return async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      await promise;
    };
  },
};
