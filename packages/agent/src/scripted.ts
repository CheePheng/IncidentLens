import {
  type ContentBlock,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type StopReason,
  type TokenUsage,
  textBlock,
  ZERO_USAGE,
} from "./model.js";

export interface ScriptContext {
  request: ModelRequest;
  /** 0-based index of the turn being produced (number of assistant messages so far). */
  turn: number;
}

export type ScriptStep = (
  ctx: ScriptContext,
) => ContentBlock[] | { content: ContentBlock[]; stop_reason?: StopReason; usage?: TokenUsage };

/**
 * A deterministic model for tests: turn N returns step N. The step index is
 * derived from the conversation, so the script also works across resumes.
 */
export class ScriptedModelClient implements ModelClient {
  readonly provider = "scripted";
  readonly billed = false;

  constructor(
    private readonly steps: readonly ScriptStep[],
    readonly model = "scripted-v1",
    private readonly usagePerTurn: TokenUsage = ZERO_USAGE,
  ) {}

  async createTurn(request: ModelRequest): Promise<ModelResponse> {
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const step = this.steps[turn];
    if (!step) {
      return {
        content: [textBlock("(script exhausted)")],
        stop_reason: "end_turn",
        usage: this.usagePerTurn,
        model: this.model,
      };
    }
    const out = step({ request, turn });
    const res = Array.isArray(out) ? { content: out } : out;
    const usesTools = res.content.some((b) => b.type === "tool_use");
    return {
      content: res.content,
      stop_reason: res.stop_reason ?? (usesTools ? "tool_use" : "end_turn"),
      usage: res.usage ?? this.usagePerTurn,
      model: this.model,
    };
  }
}
