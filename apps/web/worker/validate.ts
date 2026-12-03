/**
 * Validation of model requests sent to the gateway.
 *
 * The browser runs the investigation harness; the gateway only forwards model
 * calls. To keep it from being useful as a general-purpose model proxy, a
 * request must look like an IncidentLens investigation turn: the IncidentLens
 * system prompt, exactly the IncidentLens tool set, bounded sizes and a capped
 * reply length. The forwarded input is rebuilt from the validated fields only.
 * The neuron reservation per run is the hard limit; this is the soft one.
 *
 * "Exactly the tool set" applies to the tools a request offers, which decide
 * what the model can call. The calls already in the conversation are a record
 * of what the model did, including calls the harness refused (a tool that does
 * not exist, or several calls in one reply), so they are only checked for
 * shape and size. Rejecting them would end a run the harness is built to
 * continue: every later request carries the same history.
 */
import type {
  ChatInput,
  ChatMessage,
  ChatTool,
  WorkersAiModel,
} from "@incidentlens/agent/workers-ai";

/** The tools an investigation offers the model (checked against the packages in a test). */
export const INVESTIGATION_TOOLS = [
  "list_services",
  "list_metrics",
  "query_metrics",
  "find_anomalies",
  "get_service_dependencies",
  "search_logs",
  "search_traces",
  "get_trace",
  "compare_attributes",
  "list_changes",
  "load_skill",
  "update_plan",
  "record_finding",
  "submit_report",
] as const;

/** The tools a run offers once it closes the investigation tools near a limit (the packages' FINISH_TOOL_NAMES). */
export const FINISH_TOOLS = ["record_finding", "submit_report"] as const;

/** The only tool on the last turn of such a run (the packages' LAST_TURN_TOOL_NAMES). */
export const LAST_TURN_TOOLS = ["submit_report"] as const;

const isExactly = (seen: Set<string>, names: readonly string[]) =>
  seen.size === names.length && names.every((n) => seen.has(n));

export const SYSTEM_PREFIX = "You are IncidentLens, an incident investigator.";

export const LIMITS = {
  maxMessages: 160,
  maxSystemChars: 12_000,
  maxMessageChars: 30_000,
  /**
   * Calls in one assistant message of the conversation. One reply can hold many: a run's
   * tool-call budget (16 for Workers AI runs) does not count record_finding, and a reply cut
   * off at the token limit can repeat a small call about eighty times. The harness answers
   * every call with a message of its own, so a conversation within `maxMessages` never has
   * more calls than that in one message: the two limits are the same number, and this one
   * only stops a request that is not such a conversation. Tests check it against
   * `maxMessages` and against the packages' budget.
   */
  maxToolCallsPerMessage: 160,
  /** Length of a tool name in such a call (the names offered in `tools` are checked exactly). */
  maxToolNameChars: 128,
  maxArgumentChars: 8_000,
  maxToolsChars: 40_000,
  maxCompletionTokens: 1_500,
} as const;

export type Validated =
  | { ok: true; input: ChatInput; promptChars: number }
  | { ok: false; message: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isShortId = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(v);
const toolNames = new Set<string>(INVESTIGATION_TOOLS);
/**
 * The name of a call the model made in an earlier turn. Any name of sensible length: a
 * model can call a tool that was never offered ("run_command", "default_api:search_logs"),
 * the harness answers such a call with an error, and the call stays in the conversation
 * for the rest of the run.
 */
const isCalledName = (v: unknown): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= LIMITS.maxToolNameChars;

export function validateChatInput(raw: unknown, model: WorkersAiModel): Validated {
  const fail = (message: string): Validated => ({ ok: false, message });
  if (!isObject(raw)) return fail("input must be an object");
  const { messages, tools } = raw;

  if (!Array.isArray(messages) || messages.length < 2 || messages.length > LIMITS.maxMessages) {
    return fail(`messages must be an array of 2 to ${LIMITS.maxMessages} items`);
  }
  if (!Array.isArray(tools)) return fail("tools must be an array");

  const outMessages: ChatMessage[] = [];
  for (const [i, m] of messages.entries()) {
    if (!isObject(m) || typeof m.content !== "string") return fail(`messages[${i}] is malformed`);
    const content = m.content;
    if (i === 0) {
      if (m.role !== "system" || !content.startsWith(SYSTEM_PREFIX)) {
        return fail("messages[0] must be the IncidentLens system prompt");
      }
      if (content.length > LIMITS.maxSystemChars) return fail("system prompt too long");
      outMessages.push({ role: "system", content });
      continue;
    }
    if (content.length > LIMITS.maxMessageChars) return fail(`messages[${i}] too long`);
    switch (m.role) {
      case "user":
        outMessages.push({ role: "user", content });
        break;
      case "tool":
        if (!isShortId(m.tool_call_id)) return fail(`messages[${i}].tool_call_id is malformed`);
        outMessages.push({ role: "tool", content, tool_call_id: m.tool_call_id as string });
        break;
      case "assistant": {
        const msg: ChatMessage = { role: "assistant", content };
        if (m.tool_calls !== undefined) {
          if (!Array.isArray(m.tool_calls) || m.tool_calls.length > LIMITS.maxToolCallsPerMessage) {
            return fail(`messages[${i}].tool_calls is malformed`);
          }
          msg.tool_calls = [];
          for (const c of m.tool_calls) {
            const fn = isObject(c) && isObject(c.function) ? c.function : undefined;
            if (
              !fn ||
              !isShortId((c as Record<string, unknown>).id) ||
              !isCalledName(fn.name) ||
              typeof fn.arguments !== "string" ||
              fn.arguments.length > LIMITS.maxArgumentChars
            ) {
              return fail(`messages[${i}].tool_calls contains an invalid call`);
            }
            msg.tool_calls.push({
              id: (c as { id: string }).id,
              type: "function",
              function: { name: fn.name, arguments: fn.arguments },
            });
          }
        }
        outMessages.push(msg);
        break;
      }
      default:
        return fail(`messages[${i}].role is not allowed`);
    }
  }

  const outTools: ChatTool[] = [];
  const seen = new Set<string>();
  for (const t of tools) {
    const fn =
      isObject(t) && t.type === "function" && isObject(t.function) ? t.function : undefined;
    if (!fn || typeof fn.name !== "string" || !toolNames.has(fn.name) || seen.has(fn.name)) {
      return fail("tools must be the IncidentLens investigation tools");
    }
    if (typeof fn.description !== "string" || !isObject(fn.parameters))
      return fail(`tool ${fn.name} is malformed`);
    seen.add(fn.name);
    outTools.push({
      type: "function",
      function: { name: fn.name, description: fn.description, parameters: fn.parameters },
    });
  }
  // Either the whole set (load_skill is only offered when skills exist) or, near a run's
  // limit, exactly the finishing tools, or on its last turn exactly submit_report.
  if (!isExactly(seen, FINISH_TOOLS) && !isExactly(seen, LAST_TURN_TOOLS)) {
    for (const name of INVESTIGATION_TOOLS) {
      if (name !== "load_skill" && !seen.has(name))
        return fail("tools must be the IncidentLens investigation tools");
    }
  }
  const toolsChars = JSON.stringify(outTools).length;
  if (toolsChars > LIMITS.maxToolsChars) return fail("tool definitions too large");

  const maxTokens = raw.max_completion_tokens;
  if (
    typeof maxTokens !== "number" ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > LIMITS.maxCompletionTokens
  ) {
    return fail(`max_completion_tokens must be an integer from 1 to ${LIMITS.maxCompletionTokens}`);
  }
  const temperature = raw.temperature ?? 0.2;
  if (typeof temperature !== "number" || temperature < 0 || temperature > 1) {
    return fail("temperature must be between 0 and 1");
  }
  const toolChoice = raw.tool_choice;
  if (toolChoice !== undefined && toolChoice !== "auto" && toolChoice !== "none") {
    return fail('tool_choice must be "auto" or "none"');
  }

  const input: ChatInput = {
    messages: outMessages,
    tools: outTools,
    max_completion_tokens: maxTokens,
    temperature,
  };
  if (toolChoice) input.tool_choice = toolChoice;
  // Template options come from the server's model table, never from the client.
  if (model.templateKwargs) input.chat_template_kwargs = model.templateKwargs;
  return { ok: true, input, promptChars: JSON.stringify(outMessages).length + toolsChars };
}
