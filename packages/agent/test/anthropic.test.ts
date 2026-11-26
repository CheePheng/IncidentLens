/**
 * Offline checks of the Claude adapter: the request it builds and how it reads
 * a streamed response. The transport is stubbed — no API call is made, so this
 * does not prove the live API accepts the request.
 */
import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AnthropicModelClient, internalToolsForTest } from "./anthropic-fixtures.js";

function sse(events: unknown[]): string {
  return events
    .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
}

const STREAM = sse([
  {
    type: "message_start",
    message: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 1200,
        output_tokens: 1,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 0,
      },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "", signature: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Check changes first." },
  },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Looking at changes." },
  },
  { type: "content_block_stop", index: 1 },
  {
    type: "content_block_start",
    index: 2,
    content_block: { type: "tool_use", id: "toolu_1", name: "list_changes", input: {} },
  },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: '{"start": "now-90m"}' },
  },
  { type: "content_block_stop", index: 2 },
  {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 57 },
  },
  { type: "message_stop" },
]);

function stubClient() {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const client = new Anthropic({
    apiKey: "test-key-not-real",
    maxRetries: 0,
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(STREAM, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { client, requests };
}

describe("AnthropicModelClient", () => {
  it("builds an Opus 5.5 request with adaptive thinking, effort, fallbacks, context editing and caching", async () => {
    const { client, requests } = stubClient();
    const model = new AnthropicModelClient({ client });
    const deltas: string[] = [];
    const res = await model.createTurn(
      {
        system: "system prompt",
        tools: internalToolsForTest(),
        messages: [{ role: "user", content: "brief" }],
      },
      { onTextDelta: (d) => deltas.push(d) },
    );

    expect(requests).toHaveLength(1);
    const { url, headers, body } = requests[0]!;
    expect(url).toMatch(/\/v1\/messages/);
    expect(headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(headers.get("anthropic-beta")).toContain("context-management-2025-06-27");
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      stream: true,
      max_tokens: 64000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      fallbacks: "default",
      context_management: {
        edits: [
          {
            type: "clear_tool_uses_20250919",
            exclude_tools: ["record_finding", "update_plan", "load_skill", "submit_report"],
          },
        ],
      },
      system: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
    });
    expect(body).not.toHaveProperty("tool_choice");
    expect(body).not.toHaveProperty("temperature");
    const tools = body.tools as Record<string, unknown>[];
    expect(tools.every((t) => t.eager_input_streaming === true)).toBe(true);
    expect(tools.at(-1)!.cache_control).toEqual({ type: "ephemeral" });
    expect(tools.find((t) => t.name === "submit_report")!.strict).toBe(true);

    expect(res.stop_reason).toBe("tool_use");
    expect(res.model).toBe("claude-opus-5-5");
    expect(res.usage).toEqual({
      input_tokens: 1200,
      output_tokens: 57,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 0,
    });
    expect(res.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    const use = res.content[2] as Anthropic.Beta.BetaToolUseBlock;
    expect(use.input).toEqual({ start: "now-90m" });
    expect(deltas.join("")).toBe("Looking at changes.");
  });

  it("can turn off fallbacks and context editing and choose model and effort", () => {
    const { client } = stubClient();
    const params = new AnthropicModelClient({
      client,
      model: "claude-sonnet-5-5",
      effort: "medium",
      fallbacks: false,
      contextEditing: false,
    }).buildParams({ system: "s", tools: [], messages: [{ role: "user", content: "x" }] });
    expect(params.model).toBe("claude-sonnet-5-5");
    expect(params.output_config).toEqual({ effort: "medium" });
    expect(params).not.toHaveProperty("fallbacks");
    expect(params).not.toHaveProperty("context_management");
  });

  it("does not retry API errors itself", async () => {
    let calls = 0;
    const client = new Anthropic({
      apiKey: "test-key-not-real",
      maxRetries: 0,
      fetch: async () => {
        calls++;
        return new Response(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "bad" },
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });
    await expect(
      new AnthropicModelClient({ client }).createTurn({
        system: "s",
        tools: [],
        messages: [{ role: "user", content: "x" }],
      }),
    ).rejects.toBeInstanceOf(Anthropic.BadRequestError);
    expect(calls).toBe(1);
  });
});
