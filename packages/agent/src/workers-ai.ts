/**
 * Workers AI model adapter.
 *
 * Cloudflare Workers AI serves open models through an OpenAI-style chat format:
 * `messages` (system/user/assistant with `tool_calls`, then `tool` results) and
 * `tools` as JSON-schema functions. This adapter converts the loop's
 * conversation (Anthropic message blocks, the shape every client shares) to
 * that format on each turn and converts the reply back.
 *
 * Two things differ from the Claude adapter on purpose:
 * - These models have no prompt-caching discount and no conversation-bound
 *   thinking, so rebuilding the request each turn costs nothing extra. Older
 *   long tool results are replaced by a short stub to keep prompts small
 *   (input tokens are what a run mostly spends). Recorded findings stay
 *   verifiable: quotes are checked against the stored full results.
 * - Calls are metered in neurons, Workers AI's unit for the free daily
 *   allocation. Each response reports what it cost.
 *
 * The transport is a `WorkersAiRunner`: the `AI` binding inside a Worker, or
 * `gatewayRunner` for the metered HTTP gateway used by the browser and the CLI.
 */
import type {
  ContentBlock,
  MessageParam,
  ModelClient,
  ModelRequest,
  ModelResponse,
  ModelRetry,
  StopReason,
  TurnOptions,
} from "./model.js";
import { noteFailedTurn, textBlock, toolUseBlock } from "./model.js";

export interface WorkersAiModel {
  /** Short key used in URLs and configuration. */
  key: string;
  /** Workers AI model id. */
  id: string;
  label: string;
  /** Passed to the model's chat template, e.g. to turn off a reasoning phase. */
  templateKwargs?: Record<string, unknown>;
  /** List price in neurons per million tokens, for estimates (each call reports its actual cost). */
  neuronsPerMTok: { input: number; output: number };
}

/** Date the neuron prices below were taken from the Workers AI pricing page. */
export const WORKERS_AI_PRICES_AS_OF = "2026-11-26";

/** Workers AI bills neurons above the free daily allocation at $0.011 per 1,000. */
export const USD_PER_NEURON = 0.011 / 1000;

export const WORKERS_AI_MODELS: readonly WorkersAiModel[] = [
  {
    key: "gemma-4",
    id: "@cf/google/gemma-4-26b-a4b-it",
    label: "Gemma 4 26B",
    templateKwargs: { enable_thinking: false },
    neuronsPerMTok: { input: 9091, output: 27273 },
  },
  {
    key: "mistral-small",
    id: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    label: "Mistral Small 3.1 24B",
    neuronsPerMTok: { input: 31876, output: 50488 },
  },
];

export const DEFAULT_WORKERS_AI_MODEL = "gemma-4";

export function findWorkersAiModel(keyOrId: string): WorkersAiModel | undefined {
  return WORKERS_AI_MODELS.find((m) => m.key === keyOrId || m.id === keyOrId);
}

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatInput {
  messages: ChatMessage[];
  tools: ChatTool[];
  tool_choice?: "auto" | "none";
  max_completion_tokens: number;
  temperature: number;
  chat_template_kwargs?: Record<string, unknown>;
}

interface RawToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
  name?: string;
  arguments?: unknown;
}

/** The response shapes Workers AI text models return (OpenAI-style `choices`, or the older top-level form). */
export interface ChatResponse {
  choices?: {
    finish_reason?: string | null;
    message?: { content?: string | null; tool_calls?: RawToolCall[] | null };
  }[];
  response?: unknown;
  tool_calls?: RawToolCall[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    neurons?: number;
  };
}

export type WorkersAiRunner = (
  modelId: string,
  input: ChatInput,
  options: { signal?: AbortSignal },
) => Promise<ChatResponse>;

/** A failed Workers AI call. `retryable` is false for errors a retry cannot fix (budget, allowance, bad request). */
export class WorkersAiError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "WorkersAiError";
    this.code = code;
    this.retryable = retryable;
  }
}

// Workers AI's error once the account's daily free neurons are gone:
// "4006: you have used up your daily free allocation of 10,000 neurons ...".
const ALLOWANCE_USED = /\b4006\b|daily free allocation/i;

export function isAllowanceError(err: unknown): boolean {
  return (
    (err instanceof WorkersAiError && err.code === "allowance_used") ||
    ALLOWANCE_USED.test(String(err))
  );
}

/**
 * The gateway's answer (HTTP 504, "model_timeout") when Workers AI did not reply within the
 * gateway's own time limit. The call may still run and be billed, so the gateway has charged the
 * run its estimate for it.
 */
function isGatewayTimeout(err: unknown): boolean {
  return err instanceof WorkersAiError && err.code === "model_timeout";
}

// ---------------------------------------------------------------------------
// Reply cleanup
// ---------------------------------------------------------------------------

/**
 * Gemma 4 can open a reply with its thinking channel even with thinking off
 * ("thought\n<channel|>..."), or wrap one in <|channel>...<channel|>. Neither is
 * part of the answer.
 */
export function withoutThinking(text: string): string {
  return text
    .replace(/^\s*[_▁]?thought\b[\s\S]*?<channel\|>\s*/, "")
    .replace(/<\|channel>[\s\S]*?(?:<channel\|>|$)\s*/g, "")
    .trim();
}

/** Tool calls written out as text instead of structured calls: unusable, so removed. */
const TOOL_CALL_TEXT = /<\|tool_call>[\s\S]*?(?:<tool_call\|>|$)|\[TOOL_CALLS\][\s\S]*$/g;
/** Chat-template tokens models sometimes leak into text (Gemma's <|turn>, <end_of_turn>; Mistral's [INST], </s>). */
const TEMPLATE_TOKEN =
  /<\|"\|>|<\|[a-z_]+\|?>|<[a-z_]+\|>|<(?:start_of_turn|end_of_turn|bos|eos|\/?s)>|\[\/?(?:INST|AVAILABLE_TOOLS|TOOL_RESULTS|TOOL_CONTENT|SYSTEM_PROMPT)\]/gi;

/** HTML tags, which these plain-text replies never need: inline ones go, block ones become line breaks. */
const HTML_TAG =
  /<\/?(?:a|b|br|code|div|em|h[1-6]|hr|i|li|ol|p|pre|span|strong|table|tbody|td|th|thead|tr|u|ul)\b[^<>]*>/gi;
const INLINE_TAG = /^<\/?(?:a|b|code|em|i|span|strong|u)\b/i;

/** The reply text without leaked thinking, template tokens, HTML or text-form tool calls; "" if nothing readable is left. */
export function cleanReply(raw: string): string {
  const text = withoutThinking(raw)
    .replace(TOOL_CALL_TEXT, "")
    .replace(TEMPLATE_TOKEN, "")
    .replace(HTML_TAG, (tag) => (INLINE_TAG.test(tag) ? "" : "\n"))
    .replace(/[ \t]+\n|\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // A reply that is only tags ("</section>") says nothing, listed tag or not.
  return /[\p{L}\p{N}]/u.test(text.replace(/<\/?[a-z][\w-]*\s*\/?>/gi, "")) ? text : "";
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface WorkersAiOptions {
  runner: WorkersAiRunner;
  /** Model key or id. Default "gemma-4". */
  model?: string;
  /** Upper bound for one reply. Default 1500. */
  maxOutputTokens?: number;
  /** Default 0.2. */
  temperature?: number;
  /**
   * How many of the most recent long tool results are sent in full; older
   * ones are replaced by a stub. Default 4.
   */
  keepRecentToolResults?: number;
  /** Per call; the call is retried once after a timeout. Default 60 s. */
  timeoutMs?: number;
}

/** Tool results shorter than this are always sent in full. */
const ELIDE_MIN_CHARS = 600;

/**
 * Results the model needs for the whole run (a loaded playbook, its plan, recorded
 * findings) are never elided. The same list as EVIDENCE_TOOLS in tools.ts, which is
 * not imported here so that zod stays out of the gateway's bundle.
 */
export const NEVER_ELIDED_TOOLS: readonly string[] = [
  "record_finding",
  "update_plan",
  "load_skill",
];

export const ELIDED_RESULT_NOTE =
  "[Older result omitted to keep the prompt short. Findings recorded from it stay valid; call the tool again if you need this data.]";

export class WorkersAiModelClient implements ModelClient {
  readonly provider = "workers-ai";
  /** Runs on the free daily allocation; usage is metered in neurons instead. */
  readonly billed = false;
  readonly model: string;
  readonly config: WorkersAiModel;
  private readonly runner: WorkersAiRunner;
  private readonly maxOutputTokens: number;
  private readonly temperature: number;
  private readonly keepRecent: number;
  private readonly timeoutMs: number;
  private callSeq = 0;
  private readonly seenIds = new Set<string>();

  constructor(opts: WorkersAiOptions) {
    const config = findWorkersAiModel(opts.model ?? DEFAULT_WORKERS_AI_MODEL);
    if (!config) throw new Error(`unknown Workers AI model: ${opts.model}`);
    this.config = config;
    this.model = config.id;
    this.runner = opts.runner;
    this.maxOutputTokens = opts.maxOutputTokens ?? 1500;
    this.temperature = opts.temperature ?? 0.2;
    this.keepRecent = opts.keepRecentToolResults ?? 4;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  /** The request for one turn (exposed for tests and for validating gateway requests). */
  toChatInput(request: ModelRequest): ChatInput {
    const input: ChatInput = {
      messages: toChatMessages(request, this.keepRecent),
      tools: toChatTools(request.tools),
      max_completion_tokens: this.maxOutputTokens,
      temperature: this.temperature,
    };
    if (this.config.templateKwargs) input.chat_template_kwargs = this.config.templateKwargs;
    return input;
  }

  /** A deliberately high estimate of one call's neurons (about three characters per token). */
  estimateNeurons(input: ChatInput): number {
    const promptTokens = Math.ceil(
      (JSON.stringify(input.messages).length + JSON.stringify(input.tools).length) / 3,
    );
    return neuronsFor(this.config, promptTokens, input.max_completion_tokens);
  }

  /** The gateway's estimate for a turn's request: what it checks against the reservation. */
  estimateTurn(request: ModelRequest): number {
    return this.estimateNeurons(this.toChatInput(request));
  }

  async createTurn(request: ModelRequest, opts: TurnOptions = {}): Promise<ModelResponse> {
    const input = this.toChatInput(request);
    // What the turn has consumed so far. Kept here, not in the calls below, so that a turn
    // which fails in the end still reports what its calls cost.
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    let neurons = 0;
    let estimated = false;
    const retries: ModelRetry[] = [];
    const rounded = (n: number) => Math.round(n * 1000) / 1000;

    type Call =
      | { ok: true; raw: ChatResponse; ms: number }
      | { ok: false; error: unknown; failure: ModelRetry };
    const once = async (): Promise<Call> => {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      const started = Date.now();
      try {
        const raw = await raceSignal(this.runner(this.model, input, { signal }), signal);
        return { ok: true, raw, ms: Date.now() - started };
      } catch (error) {
        const gaveUp = timeout.aborted && !opts.signal?.aborted;
        const failure: ModelRetry = {
          reason: gaveUp || isGatewayTimeout(error) ? "timeout" : "error",
          message: error instanceof Error ? error.message : String(error),
          duration_ms: Date.now() - started,
        };
        if (error instanceof WorkersAiError) failure.code = error.code;
        // A call given up on may still run and be billed, so it counts as an estimate. The
        // gateway does the same when it is the one that gives up (its 504 "model_timeout"):
        // it charges the run its estimate for the call, which is this figure.
        if (failure.reason === "timeout") {
          const estimate = this.estimateNeurons(input);
          neurons += estimate;
          estimated = true;
          failure.neurons = rounded(estimate);
          failure.estimated = true;
        }
        return { ok: false, error, failure };
      }
    };
    /** One call, sent a second time if the first fails in a way a retry can fix. */
    const attempt = async (): Promise<{ raw: ChatResponse; ms: number }> => {
      const first = await once();
      if (first.ok) return first;
      if (opts.signal?.aborted || isAllowanceError(first.error)) throw first.error;
      if (first.error instanceof WorkersAiError && !first.error.retryable) throw first.error;
      retries.push(first.failure);
      await new Promise((r) => setTimeout(r, 500));
      const second = await once();
      if (second.ok) return second;
      throw second.error;
    };
    const reply = async () => {
      const { raw, ms } = await attempt();
      const parsed = this.parse(raw);
      neurons += parsed.neurons;
      usage.input_tokens += parsed.usage.input_tokens;
      usage.output_tokens += parsed.usage.output_tokens;
      return { parsed, ms };
    };

    try {
      const first = await reply();
      let parsed = first.parsed;
      // Now and then a model ends its turn with nothing readable; ask once more.
      if (!parsed.text && parsed.calls.length === 0 && parsed.finish !== "length") {
        retries.push({
          reason: "empty_reply",
          message: "The reply had no readable text and no tool call.",
          duration_ms: first.ms,
          neurons: rounded(parsed.neurons),
        });
        parsed = (await reply()).parsed;
      }

      const content: ContentBlock[] = [];
      if (parsed.text) content.push(textBlock(parsed.text));
      for (const call of parsed.calls) content.push(toolUseBlock(call.id, call.name, call.input));
      let stop: StopReason = "end_turn";
      if (parsed.calls.length > 0) stop = "tool_use";
      if (parsed.finish === "length") stop = "max_tokens";
      const response: ModelResponse = {
        content,
        stop_reason: stop,
        usage,
        model: this.model,
        neurons: rounded(neurons),
      };
      if (retries.length > 0) response.retries = retries;
      return response;
    } catch (error) {
      noteFailedTurn(error, { usage, neurons: rounded(neurons), retries, estimated });
      throw error;
    }
  }

  private parse(raw: ChatResponse) {
    const choice = raw.choices?.[0];
    const message = choice?.message ?? {};
    const rawText =
      typeof message.content === "string"
        ? message.content
        : typeof raw.response === "string"
          ? raw.response
          : "";
    const calls = (message.tool_calls ?? raw.tool_calls ?? []).flatMap((call) => {
      const name = call.function?.name ?? call.name ?? "";
      if (!name) return [];
      return [
        {
          id: this.uniqueId(call.id),
          name,
          input: parseArguments(call.function?.arguments ?? call.arguments),
        },
      ];
    });
    const promptTokens = raw.usage?.prompt_tokens ?? 0;
    const completionTokens = raw.usage?.completion_tokens ?? 0;
    const neurons = raw.usage?.neurons ?? neuronsFor(this.config, promptTokens, completionTokens);
    return {
      text: cleanReply(rawText),
      calls,
      finish: choice?.finish_reason ?? undefined,
      usage: { input_tokens: promptTokens, output_tokens: completionTokens },
      neurons,
    };
  }

  /** Tool call ids must be unique within a conversation; providers are not consistent about that. */
  private uniqueId(provided: string | undefined): string {
    this.callSeq++;
    let id = provided && /^[A-Za-z0-9_-]{1,64}$/.test(provided) ? provided : `call_${this.callSeq}`;
    while (this.seenIds.has(id)) id = `${id.slice(0, 48)}_${this.callSeq}`;
    this.seenIds.add(id);
    return id;
  }
}

export function neuronsFor(
  model: WorkersAiModel,
  inputTokens: number,
  outputTokens: number,
): number {
  return (
    (inputTokens * model.neuronsPerMTok.input + outputTokens * model.neuronsPerMTok.output) / 1e6
  );
}

function parseArguments(raw: unknown): unknown {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return raw;
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    // Passed through so the tool reports an argument error the model can fix.
    return { _unparsed_arguments: raw.slice(0, 500) };
  }
}

/** Stops waiting at the deadline even if the transport ignores the signal. */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Conversation conversion
// ---------------------------------------------------------------------------

type Block = Exclude<NonNullable<MessageParam["content"]>, string>[number];

function blocksOf(content: MessageParam["content"]): Block[] {
  if (content === undefined || content === null) return [];
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

function toolResultText(block: Extract<Block, { type: "tool_result" }>): string {
  const c = block.content;
  if (c === undefined) return "";
  if (typeof c === "string") return c;
  return c.map((b) => (b.type === "text" ? b.text : `[${b.type} omitted]`)).join("\n");
}

export function toChatMessages(
  request: ModelRequest,
  keepRecentToolResults: number,
): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: request.system }];
  const toolNames = new Map<string, string>();
  const kept = new Set<ChatMessage>();
  const pushUser = (text: string) => {
    const last = out.at(-1)!;
    // Keep user/assistant alternation: chat templates may reject two user turns in a row.
    if (last.role === "user") last.content = `${last.content}\n\n${text}`;
    else out.push({ role: "user", content: text });
  };

  for (const m of request.messages) {
    const blocks = blocksOf(m.content);
    if (m.role === "assistant") {
      const text = blocks
        .map((b) => (b.type === "text" ? b.text : ""))
        .filter(Boolean)
        .join("\n");
      for (const b of blocks) if (b.type === "tool_use") toolNames.set(b.id, b.name);
      const calls: ChatToolCall[] = blocks.flatMap((b) =>
        b.type === "tool_use"
          ? [
              {
                id: b.id,
                type: "function" as const,
                function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
              },
            ]
          : [],
      );
      if (!text && calls.length === 0) continue; // an empty reply: nothing to show the model
      const msg: ChatMessage = { role: "assistant", content: text };
      if (calls.length > 0) msg.tool_calls = calls;
      out.push(msg);
      continue;
    }
    const texts: string[] = [];
    let lastTool: ChatMessage | undefined;
    for (const b of blocks) {
      if (b.type === "tool_result") {
        lastTool = { role: "tool", tool_call_id: b.tool_use_id, content: toolResultText(b) };
        if (NEVER_ELIDED_TOOLS.includes(toolNames.get(b.tool_use_id) ?? "")) kept.add(lastTool);
        out.push(lastTool);
      } else if (b.type === "text" && b.text.trim()) {
        texts.push(b.text);
      }
    }
    if (texts.length === 0) continue;
    // Notes sent after tool results (budget reminders) ride along with the last result,
    // so the conversation never has a user turn directly after tool results.
    if (lastTool) lastTool.content = `${lastTool.content}\n\n${texts.join("\n\n")}`;
    else pushUser(texts.join("\n\n"));
  }

  // Replace all but the most recent long tool results with a stub.
  const long = out.filter(
    (m) => m.role === "tool" && m.content.length >= ELIDE_MIN_CHARS && !kept.has(m),
  );
  for (const m of long.slice(0, Math.max(0, long.length - keepRecentToolResults))) {
    const firstLine = m.content.split("\n", 1)[0] ?? "";
    m.content = firstLine.startsWith("call_id:")
      ? `${firstLine}\n${ELIDED_RESULT_NOTE}`
      : ELIDED_RESULT_NOTE;
  }
  return out;
}

export function toChatTools(tools: ModelRequest["tools"]): ChatTool[] {
  return tools.map((t) => {
    const { $schema: _schema, ...parameters } = t.input_schema as Record<string, unknown>;
    return {
      type: "function",
      function: { name: t.name, description: t.description ?? "", parameters },
    };
  });
}

// ---------------------------------------------------------------------------
// Gateway transport
// ---------------------------------------------------------------------------

export interface GatewayRun {
  id: string;
  token: string;
}

export interface GatewayMeter {
  /** Neurons this run has used so far, as recorded by the gateway. */
  spent: number;
  /** Neurons reserved for this run. */
  reserved: number;
}

export interface GatewayOptions {
  /** Absolute URL of the gateway's model endpoint, e.g. https://example.workers.dev/api/ai/run. */
  url: string;
  run: GatewayRun;
  modelKey: string;
  fetch?: typeof fetch;
  onMeter?: (meter: GatewayMeter) => void;
}

/**
 * Sends each model call to the IncidentLens gateway, which checks the run's
 * neuron reservation, calls Workers AI and records what the call cost.
 */
export function gatewayRunner(opts: GatewayOptions): WorkersAiRunner {
  const doFetch = opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  return async (_modelId, input, { signal }) => {
    const init: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.run.token}`,
      },
      body: JSON.stringify({ run: opts.run.id, model: opts.modelKey, input }),
    };
    if (signal) init.signal = signal;
    const res = await doFetch(opts.url, init);
    const body = (await res.json().catch(() => ({}))) as {
      response?: ChatResponse;
      meter?: GatewayMeter;
      error?: { code?: string; message?: string };
    };
    if (body.meter) opts.onMeter?.(body.meter);
    if (!res.ok || !body.response) {
      const code = body.error?.code ?? `http_${res.status}`;
      const message = body.error?.message ?? `gateway returned HTTP ${res.status}`;
      // A failed or timed-out model call may succeed on a retry; budgets, limits,
      // an exhausted allowance and bad requests will not.
      const retryable =
        code === "model_error" ||
        code === "model_timeout" ||
        (res.status >= 500 && code.startsWith("http_"));
      throw new WorkersAiError(code, message, retryable);
    }
    return body.response;
  };
}
