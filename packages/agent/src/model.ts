import type Anthropic from "@anthropic-ai/sdk";

/**
 * The conversation format is the Anthropic Messages API (beta namespace) for
 * every model client, including the offline ones, so the loop, transcripts
 * and checkpoints have one shape.
 */
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlock = Anthropic.Beta.BetaContentBlock;
export type ToolParam = Anthropic.Beta.BetaTool;
export type StopReason = Anthropic.Beta.BetaStopReason;
export type ToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
export type ToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export interface ModelRequest {
  system: string;
  tools: ToolParam[];
  messages: MessageParam[];
}

/** A model call that did not give the turn its reply and was sent again. */
export interface ModelRetry {
  /** The model did not answer in time, the call failed, or the reply had nothing readable in it. */
  reason: "timeout" | "error" | "empty_reply";
  /** The transport's error code, when it gave one (the gateway's "model_timeout", for example). */
  code?: string;
  message: string;
  /** How long the call ran before it was given up on, failed or came back empty. */
  duration_ms: number;
  /** Workers AI: the neurons counted for this call. The turn's `neurons` include them. */
  neurons?: number;
  /** True when `neurons` is an estimate: a call that was given up on may still run and be billed. */
  estimated?: boolean;
}

export interface ModelResponse {
  content: ContentBlock[];
  stop_reason: StopReason | null;
  usage: TokenUsage;
  /** The model that produced the response (may differ from the requested one after a fallback). */
  model: string;
  /** Workers AI neurons this turn consumed, as reported by the platform (or estimated after a timeout). */
  neurons?: number;
  /** Calls made before the one that answered, oldest first. Absent when the first call answered. */
  retries?: ModelRetry[];
}

/**
 * What a turn consumed before it failed. A model client attaches this to the error it throws, so
 * the run's totals still count calls that were given up on (the gateway charges an estimate for
 * a call that timed out) and its events keep the retries.
 */
export interface FailedTurn {
  usage: TokenUsage;
  neurons?: number;
  /** True when `neurons` includes an estimate for a call that was given up on. */
  estimated?: boolean;
  /** Calls that were sent again before the one that failed the turn. */
  retries?: ModelRetry[];
}

const failedTurns = new WeakMap<object, FailedTurn>();

/** Attaches what a failed turn consumed to the error about to be thrown. The error itself is unchanged. */
export function noteFailedTurn(err: unknown, turn: FailedTurn): void {
  if ((typeof err === "object" && err !== null) || typeof err === "function") {
    failedTurns.set(err, turn);
  }
}

/** What the turn that threw `err` consumed, if its model client said. */
export function failedTurnOf(err: unknown): FailedTurn | undefined {
  return (typeof err === "object" && err !== null) || typeof err === "function"
    ? failedTurns.get(err)
    : undefined;
}

export interface TurnOptions {
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface ModelClient {
  /** e.g. "anthropic", "incidentlens.baseline", "scripted". */
  readonly provider: string;
  readonly model: string;
  /** True when calls cost money. */
  readonly billed: boolean;
  createTurn(request: ModelRequest, options?: TurnOptions): Promise<ModelResponse>;
  /**
   * What one call for `request` can be charged at most, in Workers AI neurons, as the gateway
   * estimates it before letting the call through. Clients that are not metered leave it out.
   */
  estimateTurn?(request: ModelRequest): number;
}

export const ZERO_USAGE: Readonly<TokenUsage> = Object.freeze({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_input_tokens: a.cache_read_input_tokens + b.cache_read_input_tokens,
    cache_creation_input_tokens: a.cache_creation_input_tokens + b.cache_creation_input_tokens,
  };
}

/** Total prompt size of a turn (uncached + cached + cache writes). */
export function promptTokens(u: TokenUsage): number {
  return u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
}

export function textBlock(text: string): Anthropic.Beta.BetaTextBlock {
  return { type: "text", text, citations: null };
}

export function toolUseBlock(id: string, name: string, input: unknown): ToolUseBlock {
  return { type: "tool_use", id, name, input };
}

/** Text of a message's content, joined. */
export function messageText(content: MessageParam["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? [])
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}
