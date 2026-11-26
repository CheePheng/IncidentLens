/**
 * Claude model adapter (Anthropic Messages API, beta namespace).
 *
 * Not exercised against the live API yet: the project runs offline until a
 * key is configured and spend is approved. Tests check the request it builds
 * and the response handling against a stubbed transport.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ModelClient, ModelRequest, ModelResponse, TurnOptions } from "./model.js";
import { EVIDENCE_TOOLS } from "./tools.js";

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const ANTHROPIC_BETAS = [
  "server-side-fallback-2026-07-01",
  "context-management-2025-06-27",
] as const;

export interface AnthropicModelOptions {
  model?: string;
  /** Default "high" (the model's own default on Opus 5.5 is "medium"). */
  effort?: Effort;
  maxTokens?: number;
  /** Server-side clearing of old tool results (beta). Default true. */
  contextEditing?: boolean;
  /** Server-side refusal fallbacks (`fallbacks: "default"`, beta). Default true. */
  fallbacks?: boolean;
  /** Supply a configured client (e.g. with a custom fetch). Default: credentials from the environment. */
  client?: Anthropic;
}

export class AnthropicModelClient implements ModelClient {
  readonly provider = "anthropic";
  readonly billed = true;
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: Effort;
  private readonly maxTokens: number;
  private readonly contextEditing: boolean;
  private readonly fallbacks: boolean;

  constructor(opts: AnthropicModelOptions = {}) {
    this.model = opts.model ?? DEFAULT_CLAUDE_MODEL;
    this.client = opts.client ?? new Anthropic();
    this.effort = opts.effort ?? "high";
    this.maxTokens = opts.maxTokens ?? 64_000;
    this.contextEditing = opts.contextEditing ?? true;
    this.fallbacks = opts.fallbacks ?? true;
  }

  /** The request body for one turn (exposed for tests and logging). */
  buildParams(request: ModelRequest): Anthropic.Beta.MessageCreateParamsStreaming {
    const tools = request.tools.map((t, i) => ({
      ...t,
      eager_input_streaming: true,
      ...(i === request.tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
    }));
    const params: Anthropic.Beta.MessageCreateParamsStreaming = {
      model: this.model,
      max_tokens: this.maxTokens,
      stream: true,
      system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
      tools,
      messages: request.messages,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: this.effort },
      betas: [...ANTHROPIC_BETAS],
    };
    if (this.fallbacks) params.fallbacks = "default";
    if (this.contextEditing) {
      params.context_management = {
        edits: [
          { type: "clear_tool_uses_20250919", exclude_tools: [...EVIDENCE_TOOLS, "submit_report"] },
        ],
      };
    }
    return params;
  }

  async createTurn(request: ModelRequest, opts: TurnOptions = {}): Promise<ModelResponse> {
    const params = this.buildParams(request);
    let jsonRetries = 0;
    while (true) {
      const stream = this.client.beta.messages.stream(
        params,
        opts.signal ? { signal: opts.signal } : undefined,
      );
      if (opts.onTextDelta) stream.on("text", opts.onTextDelta);
      try {
        const message = await stream.finalMessage();
        return {
          content: message.content,
          stop_reason: message.stop_reason,
          usage: {
            input_tokens: message.usage.input_tokens,
            output_tokens: message.usage.output_tokens,
            cache_read_input_tokens: message.usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: message.usage.cache_creation_input_tokens ?? 0,
          },
          model: message.model,
        };
      } catch (err) {
        // With eager input streaming, an unparseable tool input or a dropped
        // connection rejects without an APIError: re-issue the turn (twice at
        // most). API errors are already retried by the SDK and are rethrown.
        if (err instanceof Anthropic.APIError || opts.signal?.aborted || jsonRetries++ >= 2)
          throw err;
      }
    }
  }
}
