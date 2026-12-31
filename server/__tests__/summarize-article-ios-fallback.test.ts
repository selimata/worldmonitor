// @vitest-environment node

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { __testing__ as llmHealth } from "../_shared/llm-health";
import { summarizeArticle } from "../worldmonitor/news/v1/summarize-article";

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
const GROQ_SUMMARY = "Groq provides a healthy fallback summary for this headline.";
const CLAUDE_SUMMARY = "Claude provides a healthy fallback summary for this headline.";

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
}

function summarize(client?: string) {
  const headers: Record<string, string> = client ? { "x-wm-client": client } : {};
  return summarizeArticle(
    {
      request: new Request("https://www.worldmonitor.app/api/news/v1/summarize-article", { headers }),
      pathParams: {},
      headers,
    },
    {
      provider: "openrouter",
      headlines: ["A headline that needs a summary"],
      mode: "brief",
      geoContext: "",
      variant: "full",
      lang: "en",
      systemAppend: "",
      bodies: [],
    },
  );
}

/** OpenRouter always answers 401, as it does with a revoked key. */
function stubProviders(groqStatus: number): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://redis.test")) {
      return Response.json({ result: url.includes("/get/") ? null : "OK" });
    }
    if ((init?.method || "GET") === "GET") return new Response("", { status: 200 });
    if (url.includes("openrouter.ai")) {
      calls.push("openrouter");
      return Response.json({ error: { message: "User not found.", code: 401 } }, { status: 401 });
    }
    if (url.includes("api.groq.com")) {
      calls.push("groq");
      return groqStatus === 200
        ? Response.json({ choices: [{ message: { content: GROQ_SUMMARY } }], usage: { total_tokens: 9 } })
        : Response.json({ error: { message: "Rate limit reached" } }, { status: groqStatus });
    }
    if (url.includes("api.anthropic.com")) {
      const body = init?.body ?? (input instanceof Request ? await input.clone().text() : "{}");
      calls.push(`anthropic:${JSON.parse(String(body)).model}`);
      return Response.json({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: CLAUDE_SUMMARY }],
        stop_reason: "end_turn",
        usage: { input_tokens: 5, output_tokens: 9 },
      });
    }
    return Response.json({ result: "OK" });
  }) as typeof fetch;
  return calls;
}

beforeEach(() => {
  restoreEnv();
  llmHealth.reset();
  process.env.OPENROUTER_API_KEY = "or-test-key";
  process.env.GROQ_API_KEY = "groq-test-key";
  process.env.ANTHROPIC_API_KEY = "anthropic-test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "redis-token";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  llmHealth.reset();
  restoreEnv();
});

describe("summarizeArticle server-side fallback for iOS", () => {
  test("a rejected OpenRouter key falls through to Groq", async () => {
    const calls = stubProviders(200);
    expect(await summarize("ios")).toMatchObject({
      summary: GROQ_SUMMARY,
      provider: "groq",
      fallback: false,
      error: "",
      status: "SUMMARIZE_STATUS_SUCCESS",
    });
    expect(calls).toEqual(["openrouter", "groq"]);
  });

  test("Claude answers when Groq is rate limited too", async () => {
    const calls = stubProviders(429);
    expect(await summarize("ios")).toMatchObject({
      summary: CLAUDE_SUMMARY,
      provider: "anthropic",
      model: "claude-haiku-5-5",
      status: "SUMMARIZE_STATUS_SUCCESS",
    });
    expect(calls).toEqual(["openrouter", "groq", "anthropic:claude-haiku-5-5"]);
  });

  test("the requested provider's error survives when every provider fails", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    stubProviders(429);
    expect(await summarize("ios")).toMatchObject({
      summary: "",
      provider: "openrouter",
      error: "openrouter API error",
      status: "SUMMARIZE_STATUS_ERROR",
    });
  });

  test("other clients keep walking their own chain", async () => {
    const calls = stubProviders(200);
    expect(await summarize()).toMatchObject({
      provider: "openrouter",
      error: "openrouter API error",
      status: "SUMMARIZE_STATUS_ERROR",
    });
    expect(calls).toEqual(["openrouter"]);
  });
});
