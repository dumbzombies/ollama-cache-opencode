import { describe, expect, test } from "bun:test";

// Free port: a fixed one makes the suite depend on whatever else is running.
function freePort(start: number): number {
  for (let p = start; p < start + 400; p++) {
    try {
      const s = Bun.serve({ port: p, hostname: "127.0.0.1", fetch: () => new Response("") });
      s.stop(true);
      return p;
    } catch {
      /* occupied, try the next */
    }
  }
  throw new Error("no free port");
}

const UPSTREAM_PORT = freePort(18900);
const MOCK = `http://127.0.0.1:${UPSTREAM_PORT}`;
const OC_PORT = freePort(UPSTREAM_PORT + 1);
const STATE_DIR = `${process.env.TMPDIR ?? "/tmp"}/oc-cache-state-${process.pid}`;

process.env.OLLAMA_BASE_URL = MOCK;
process.env.OLLAMA_OC_PORT = String(OC_PORT);
process.env.OLLAMA_CACHE_STATE_DIR = STATE_DIR;
delete process.env.OLLAMA_CACHE_DEBUG;
delete process.env.OLLAMA_CLOUD_KEY;

// Captured upstream requests, so the rewrite can be asserted on the wire.
const seen: Record<string, unknown>[] = [];
let scripted: ((body: Record<string, unknown>) => Response) | null = null;

const upstream = Bun.serve({
  port: UPSTREAM_PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/tags") {
      return Response.json({
        models: [{ name: "qwen3-coder:30b" }, { name: "gpt-oss:20b" }, { name: "nomic-embed-text:latest" }],
      });
    }
    if (url.pathname === "/api/show") {
      const body = (await req.json()) as { model: string };
      return Response.json({
        capabilities: body.model.startsWith("gpt-oss") ? ["completion", "thinking"] : ["completion"],
        model_info: { "llama.context_length": body.model.startsWith("qwen3") ? 65536 : 131072 },
      });
    }
    if (url.pathname === "/v1/chat/completions") {
      const body = (await req.json()) as Record<string, unknown>;
      seen.push(body);
      if (scripted) return scripted(body);
      return Response.json({
        id: "cmpl-1",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

// Dynamic import is required: the plugin binds its loopback port at module
// load, so the env below (upstream URL, port, scratch state dir) must be set
// before the module is evaluated — a static import would hoist above them.
const plugin = await import("../plugins/ollama-cache.ts");
const { displayName, sanitizeText, sortTools, assertAppendOnly, resetBaselineForTests, recordUsage, readCloudInfo } =
  plugin;

const BASE = `http://127.0.0.1:${OC_PORT}`;

function state() {
  return JSON.parse(require("node:fs").readFileSync(`${STATE_DIR}/opencode-server.json`, "utf8")) as Record<
    string,
    number | string
  >;
}

async function chat(body: Record<string, unknown>): Promise<{ status: number; text: string; type: string | null }> {
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), type: response.headers.get("content-type") };
}

const reminder = "<system-reminder>\nToday: 2026-11-26; current working directory: '/tmp/x'.\n</system-reminder>";

describe("displayName", () => {
  test("matches the pi extension's names", () => {
    expect(displayName("deepseek-v4.1-flash-1017")).toBe("DeepSeek V4.1 Flash (Ollama)");
    expect(displayName("qwen3-coder:30b")).toBe("Qwen3 Coder 30B (Ollama)");
    expect(displayName("llama3.2:latest")).toBe("Llama3.2 (Ollama)");
    expect(displayName("gpt-oss:20b")).toBe("GPT-OSS 20B (Ollama)");
    expect(displayName("mistral-large-4-0")).toBe("Mistral Large 4.0 (Ollama)");
  });
});

describe("sanitizeText", () => {
  test("drops a volatile reminder and keeps a stable one", () => {
    const volatile = `${reminder}\nhello`;
    expect(sanitizeText(volatile, false).text).not.toContain("2026-11-26");
    const stable = "<system-reminder>Always run tests.</system-reminder>";
    expect(sanitizeText(stable, false)).toEqual({ text: stable, changed: false });
  });

  test("never touches a fenced sample", () => {
    const fenced = `\`\`\`\n${reminder}\n\`\`\``;
    expect(sanitizeText(fenced, false).changed).toBe(false);
  });

  test("drops volatile whole lines only with lineRules", () => {
    const text = "You are a coding agent.\nToday: 2026-11-26\ncwd: /tmp/x\nkeep me";
    expect(sanitizeText(text, true).text).toBe("You are a coding agent.\nkeep me");
    expect(sanitizeText(text, false).text).toBe(text);
  });
});

describe("sortTools", () => {
  test("orders by name and leaves a sorted array identical", () => {
    const tools = [{ name: "z" }, { name: "a" }];
    expect(sortTools(tools).map((t) => (t as { name: string }).name)).toEqual(["a", "z"]);
    const sorted = [{ name: "a" }, { name: "z" }];
    expect(sortTools(sorted)).toBe(sorted);
  });
});

describe("append-only assert", () => {
  test("passes on append, flags a mutation", () => {
    resetBaselineForTests();
    expect(assertAppendOnly("a\u0000b", "m")).toBe(true);
    expect(assertAppendOnly("a\u0000b\u0000c", "m")).toBe(true);
    // Silent without OLLAMA_CACHE_DEBUG, but the return value still reports it.
    expect(assertAppendOnly("a\u0000X", "m")).toBe(false);
  });
});

describe("readCloudInfo", () => {
  test("parses plan, credits and 24h usage", () => {
    const info = readCloudInfo(
      {
        included: { balance_usd: 57.53, allowance_usd: 60, period: { until: "2026-12-22T00:00:00Z" } },
        purchased: { balance_usd: 40 },
      },
      { totals: { request_count: 41, usage_usd: 0.2894, input_tokens: 233000, cached_input_tokens: 121160, output_tokens: 366000 } },
    );
    expect(info.plan?.balance).toBe(57.53);
    expect(info.total).toBe(97.53);
    expect(info.usage?.requests).toBe(41);
  });
});

describe("proxy", () => {
  test("rewrites system + user reminders, sorts tools, leaves assistant bytes alone", async () => {
    seen.length = 0;
    scripted = null;
    const response = await chat({
      model: "qwen3-coder:30b",
      stream: false,
      messages: [
        { role: "system", content: `You are a coding agent.\nToday: 2026-11-26\n${reminder}\n` },
        { role: "user", content: `${reminder}\nhello` },
        { role: "assistant", content: "  <system-reminder>Today: 2026-11-25</system-reminder> keep  " },
        { role: "user", content: "next" },
      ],
      tools: [{ type: "function", function: { name: "z_tool", parameters: {} } }, { type: "function", function: { name: "a_tool", parameters: {} } }],
    });
    expect(response.status).toBe(200);
    const body = seen[0];
    const messages = body.messages as { role: string; content: string }[];
    expect(messages[0].content).toBe("You are a coding agent.");
    expect(messages[1].content).toBe("hello");
    // Assistant messages are never rewritten.
    expect(messages[2].content).toBe("  <system-reminder>Today: 2026-11-25</system-reminder> keep  ");
    const tools = body.tools as { function: { name: string } }[];
    expect(tools.map((t) => t.function.name)).toEqual(["a_tool", "z_tool"]);
  });

  test("non-stream body passes through byte-identical and is metered", async () => {
    seen.length = 0;
    scripted = null;
    const before = state().requests as number;
    const response = await chat({ model: "gpt-oss:20b", stream: false, messages: [{ role: "user", content: "hi" }] });
    expect(response.status).toBe(200);
    const parsed = JSON.parse(response.text) as { usage: { prompt_tokens: number } };
    expect(parsed.usage.prompt_tokens).toBe(100);
    const after = state();
    expect(after.requests as number).toBe(before + 1);
    expect(after.input_tokens as number).toBeGreaterThanOrEqual(100);
  });

  test("stream SSE bytes pass through unchanged and usage is metered", async () => {
    seen.length = 0;
    const chunks = [
      'data: {"id":"c","choices":[{"index":0,"delta":{"content":"he"}}]}\n\n',
      'data: {"id":"c","choices":[{"index":0,"delta":{"content":"y"}}]}\n\n',
      'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n',
      "data: [DONE]\n\n",
    ];
    scripted = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    const response = await chat({ model: "gpt-oss:20b", stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(response.status).toBe(200);
    expect(response.text).toBe(chunks.join(""));
    expect(response.type).toContain("text/event-stream");
    expect(state().output_tokens as number).toBeGreaterThanOrEqual(3);
    scripted = null;
  });

  test("/v1/models maps the ollama catalog with display names", async () => {
    const response = await fetch(`${BASE}/v1/models`);
    const body = (await response.json()) as { data: { id: string }[] };
    // Embedding tags are not chat models.
    expect(body.data.map((m) => m.id)).toEqual(["qwen3-coder:30b", "gpt-oss:20b"]);
  });

  test("/api/state reports metering and no key", async () => {
    const response = await fetch(`${BASE}/api/state`);
    const body = (await response.json()) as { hasKey: boolean; requests: number; service: string };
    expect(body.hasKey).toBe(false);
    expect(body.requests).toBeGreaterThan(0);
    expect(body.service).toBe("ollama-cache-opencode");
  });

  test("/healthz identifies the service", async () => {
    const body = (await (await fetch(`${BASE}/healthz`)).json()) as { service: string; upstream: string };
    expect(body.service).toBe("ollama-cache-opencode");
    expect(body.upstream).toBe(MOCK);
  });

  test("a taken port is not silently shared: the second bind fails, the first keeps serving", async () => {
    // The module already bound OC_PORT; a second bind on it must throw.
    let threw = false;
    try {
      Bun.serve({ port: OC_PORT, hostname: "127.0.0.1", fetch: () => new Response("") });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect((await fetch(`${BASE}/healthz`)).ok).toBe(true);
  });

  test("an unknown route answers a JSON 404", async () => {
    const response = await fetch(`${BASE}/v1/nope`, { method: "POST" });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("unknown route");
  });
});

describe("recordUsage", () => {
  test("accumulates prompt, completion and cached counters", async () => {
    const before = (await (await fetch(`${BASE}/api/state`)).json()) as { input_tokens: number };
    recordUsage({ prompt_tokens: 5, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } });
    const after = (await (await fetch(`${BASE}/api/state`)).json()) as { input_tokens: number };
    expect(after.input_tokens - before.input_tokens).toBe(5);
  });
});

test("upstream fixture shuts down", () => {
  upstream.stop(true);
});
