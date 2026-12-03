import { z } from "zod";
import { costOf } from "./cost.js";
import type {
  InvestigationEvent,
  InvestigationEventBody,
  InvestigationStatus,
  Plan,
} from "./events.js";
import { EvidenceLedger, type Finding, type LedgerState, type ToolCallRecord } from "./evidence.js";
import {
  addUsage,
  failedTurnOf,
  type MessageParam,
  type ModelClient,
  type ModelResponse,
  type ModelRetry,
  promptTokens,
  type TokenUsage,
  type ToolParam,
  type ToolResultBlockParam,
  type ToolUseBlock,
  ZERO_USAGE,
} from "./model.js";
import {
  BUDGET_MESSAGE,
  briefMessage,
  compactionSummary,
  FINISH_MESSAGE,
  type IncidentBriefLike,
  LAST_TURN_MESSAGE,
  NUDGE_MESSAGE,
  OVERVIEW_MESSAGE,
  systemPrompt,
  TOOLS_CLOSED_MESSAGE,
  WRAP_UP_MESSAGE,
} from "./prompts.js";
import {
  citedFindingIds,
  finalizeReport,
  type InvestigationReport,
  normalizeReport,
  ReportSchema,
} from "./report.js";
import {
  type ExternalToolSpec,
  FINISH_TOOL_NAMES,
  internalToolParams,
  isInternalTool,
  LAST_TURN_TOOL_NAMES,
  LoadSkillInput,
  RecordFindingInput,
  type SkillProvider,
  type ToolProvider,
  UpdatePlanInput,
} from "./tools.js";
import { type IdGenerator, randomHexId, type SpanRecord, Tracer } from "./tracing.js";

export interface Budgets {
  maxTurns: number;
  maxToolCalls: number;
  /** Stops before starting a turn once the spend reaches this (USD). */
  maxCostUsd: number;
  /** Stops before starting a turn once Workers AI neurons reach this. */
  maxNeurons: number;
  /**
   * The neurons the gateway reserved for the run. It refuses a model call whose estimate would
   * take the run past them, and a refused call fails the run. So the loop stops before such a
   * call, with the run incomplete, when the model client can estimate it (`estimateTurn`).
   * Unset: no reservation.
   */
  neuronReservation?: number;
  maxWallMs: number;
  /** Start a new session from a summary when a turn's prompt exceeds this many tokens. */
  compactAtPromptTokens: number;
  /** Retries for transient tool errors. */
  maxToolRetries: number;
  /**
   * Close the investigation tools once the run is close to a limit: from then on only
   * record_finding and submit_report are offered, so the last turns go to the report.
   * A note alone is not enough for small models, which treat text next to tool results
   * as telemetry. Off by default: changing the tool list mid-run breaks prompt caching.
   */
  finishNearLimit: boolean;
  /**
   * Before the first turn, run the two checks every investigation starts with (anomalies by
   * operation, changes in the last hour) and hand their results to the model with citable call
   * ids. Small models otherwise spend a third of their turns getting there. Off by default.
   */
  prefetchOverview: boolean;
}

export const DEFAULT_BUDGETS: Readonly<Budgets> = Object.freeze({
  maxTurns: 40,
  maxToolCalls: 80,
  maxCostUsd: 5,
  maxNeurons: Number.POSITIVE_INFINITY,
  maxWallMs: 15 * 60_000,
  compactAtPromptTokens: 400_000,
  maxToolRetries: 2,
  finishNearLimit: false,
  prefetchOverview: false,
});

/** Everything needed to resume an investigation (serializable). */
export interface InvestigationState {
  version: 1;
  status: InvestigationStatus;
  reason: string;
  provider: string;
  model: string;
  brief: IncidentBriefLike;
  /** 1 + the number of compactions. */
  session: number;
  /** The current session's conversation. Append-only within a session. */
  messages: MessageParam[];
  ledger: LedgerState;
  plan: Plan | null;
  report: InvestigationReport | null;
  loadedSkills: string[];
  turns: number;
  toolCalls: number;
  nudges: number;
  lastPromptTokens: number;
  usage: TokenUsage;
  costUsd: number;
  costComplete: boolean;
  /** Workers AI neurons consumed (absent in checkpoints from before neuron accounting). */
  neurons?: number;
  /** True once the "close to the limit" note was sent. */
  wrapUpSent?: boolean;
  /** True once the investigation tools were closed (`finishNearLimit`). */
  toolsClosed?: boolean;
  elapsedMs: number;
  trace: { traceId: string; spans: SpanRecord[] };
  rootSpanId: string;
  eventSeq: number;
}

export interface RunOptions {
  model: ModelClient;
  tools: ToolProvider;
  skills?: SkillProvider | undefined;
  brief: IncidentBriefLike;
  budgets?: Partial<Budgets>;
  /** Continue from a checkpoint instead of starting over. */
  resume?: InvestigationState;
  onEvent?: (event: InvestigationEvent) => void;
  /** Called with a snapshot after every turn (and when the run ends). */
  checkpoint?: (state: InvestigationState) => Promise<void> | void;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  /** Set `strict: true` on the internal evidence/report tools. Default true. */
  strictTools?: boolean;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  ids?: IdGenerator;
}

export interface InvestigationResult {
  status: InvestigationStatus;
  reason: string;
  report: InvestigationReport | null;
  findings: Finding[];
  toolCalls: ToolCallRecord[];
  plan: Plan | null;
  turns: number;
  usage: TokenUsage;
  costUsd: number;
  costComplete: boolean;
  neurons: number;
  durationMs: number;
  trace: { traceId: string; spans: SpanRecord[] };
  state: InvestigationState;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs the investigation loop: model turn → tool calls → results, until the
 * model submits a valid report or a budget runs out. A run that ends without
 * an accepted report is "incomplete"; the harness never writes a report itself.
 */
export async function runInvestigation(opts: RunOptions): Promise<InvestigationResult> {
  const clock = opts.clock ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...opts.budgets };
  const model = opts.model;

  const resumed = opts.resume !== undefined;
  const tracer = new Tracer(clock, opts.ids ?? randomHexId, opts.resume?.trace);
  const state: InvestigationState = opts.resume
    ? structuredClone(opts.resume)
    : {
        version: 1,
        status: "running",
        reason: "",
        provider: model.provider,
        model: model.model,
        brief: opts.brief,
        session: 1,
        messages: [{ role: "user", content: briefMessage(opts.brief) }],
        ledger: { calls: [], findings: [] },
        plan: null,
        report: null,
        loadedSkills: [],
        turns: 0,
        toolCalls: 0,
        nudges: 0,
        lastPromptTokens: 0,
        usage: { ...ZERO_USAGE },
        costUsd: 0,
        costComplete: true,
        neurons: 0,
        elapsedMs: 0,
        trace: { traceId: tracer.traceId, spans: [] },
        rootSpanId: "",
        eventSeq: 0,
      };
  const ledger = new EvidenceLedger(state.ledger);
  const segmentStart = clock();
  const baseElapsed = state.elapsedMs;
  const elapsed = () => baseElapsed + (clock() - segmentStart);

  const emit = (body: InvestigationEventBody) => {
    state.eventSeq++;
    opts.onEvent?.({ ...body, seq: state.eventSeq, time: clock() } as InvestigationEvent);
  };

  let root = tracer.spans.find((s) => s.spanId === state.rootSpanId);
  if (!root) {
    root = tracer.start("invoke_agent incidentlens", {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "incidentlens",
      "gen_ai.provider.name": model.provider,
      "gen_ai.request.model": model.model,
    });
    state.rootSpanId = root.spanId;
  }
  const rootSpan = root;

  // Tools are fixed for the whole run so the request prefix never changes.
  const external = (await opts.tools.listTools()).filter(
    (t: ExternalToolSpec) => t.readOnly && !isInternalTool(t.name),
  );
  const allowed = new Set(external.map((t) => t.name));
  const skillList = opts.skills ? await opts.skills.list() : [];
  const toolParams: ToolParam[] = [
    ...external.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as ToolParam["input_schema"],
    })),
    ...internalToolParams({
      skills: skillList.map((s) => s.name),
      strict: opts.strictTools ?? true,
    }),
  ];
  const finishNames = new Set<string>(FINISH_TOOL_NAMES);
  const finishParams = toolParams.filter((t) => finishNames.has(t.name));
  const lastTurnNames = new Set<string>(LAST_TURN_TOOL_NAMES);
  const lastTurnParams = toolParams.filter((t) => lastTurnNames.has(t.name));
  /** Closed tools leave record_finding and submit_report; the last turn leaves submit_report. */
  const toolsFor = (turn: number) =>
    !state.toolsClosed ? toolParams : turn >= budgets.maxTurns ? lastTurnParams : finishParams;
  const system = systemPrompt({
    skills: skillList,
    maxToolCalls: budgets.maxToolCalls,
    maxTurns: budgets.maxTurns,
  });

  const snapshot = (): InvestigationState => {
    state.ledger = ledger.toJSON();
    state.trace = tracer.toJSON();
    const copy = structuredClone(state);
    copy.elapsedMs = elapsed();
    return copy;
  };
  const checkpoint = async () => {
    if (opts.checkpoint) await opts.checkpoint(snapshot());
  };
  const finish = (status: InvestigationStatus, reason: string) => {
    state.status = status;
    state.reason = reason;
  };

  emit({ type: "started", provider: model.provider, model: model.model, resumed });

  /** Reports the calls of a turn that were sent again: timed out, failed or came back empty. */
  const reportRetries = (turn: number, retries: readonly ModelRetry[] | undefined) => {
    for (const retry of retries ?? []) emit({ type: "model_retry", turn, ...retry });
  };

  /**
   * Adds what a turn consumed to the run's totals: its reply's usage, or what its calls used
   * before the turn failed.
   */
  const accountUsage = (
    turn: number,
    spent: {
      model: string;
      usage: TokenUsage;
      neurons?: number | undefined;
      /** The neurons include an estimate for a call that was given up on. */
      estimated?: boolean | undefined;
    },
  ) => {
    const cost = costOf(spent.model, spent.usage);
    state.usage = addUsage(state.usage, spent.usage);
    state.costUsd += cost.usd;
    // A call that was given up on reported no tokens, so its cost is not in the total.
    if (!cost.complete || spent.estimated) state.costComplete = false;
    state.lastPromptTokens = promptTokens(spent.usage);
    const body: InvestigationEventBody = {
      type: "usage",
      turn,
      model: spent.model,
      usage: spent.usage,
      cost_usd: cost.usd,
      total_cost_usd: state.costUsd,
    };
    if (spent.neurons !== undefined) {
      state.neurons = (state.neurons ?? 0) + spent.neurons;
      body.neurons = spent.neurons;
      body.total_neurons = state.neurons;
    }
    emit(body);
  };

  const compact = () => {
    state.session++;
    const plan = state.plan
      ? [
          ...state.plan.hypotheses.map((h) => `- [${h.status}] ${h.statement}`),
          ...state.plan.next_steps.map((s) => `- next: ${s}`),
        ].join("\n")
      : "(no plan recorded)";
    const findings =
      ledger.findings
        .map(
          (f) =>
            `- ${f.id} (${f.verified ? "verified" : "NOT verified"}, from ${f.call_id}): ${f.statement} Quote: ${JSON.stringify(f.quote)}`,
        )
        .join("\n") || "(none)";
    const calls =
      ledger.calls
        .map((c) => `- ${c.id} ${c.tool} ${JSON.stringify(c.args).slice(0, 200)}`)
        .join("\n") || "(none)";
    state.messages = [
      {
        role: "user",
        content: `${briefMessage(state.brief)}\n\n${compactionSummary({ plan, findings, calls })}`,
      },
    ];
    state.lastPromptTokens = 0;
    emit({ type: "compacted", session: state.session });
  };

  // -------------------------------------------------------------------------
  // Tool execution
  // -------------------------------------------------------------------------

  const result = (use: ToolUseBlock, text: string, isError = false): ToolResultBlockParam => {
    const block: ToolResultBlockParam = { type: "tool_result", tool_use_id: use.id, content: text };
    if (isError) block.is_error = true;
    return block;
  };

  const runInternal = async (use: ToolUseBlock, turn: number): Promise<ToolResultBlockParam> => {
    switch (use.name) {
      case "load_skill": {
        const parsed = LoadSkillInput.safeParse(use.input);
        if (!parsed.success) return result(use, z.prettifyError(parsed.error), true);
        const text = opts.skills ? await opts.skills.read(parsed.data.name) : undefined;
        if (text === undefined) {
          return result(
            use,
            `No skill named "${parsed.data.name}". Available: ${skillList.map((s) => s.name).join(", ")}`,
            true,
          );
        }
        if (!state.loadedSkills.includes(parsed.data.name))
          state.loadedSkills.push(parsed.data.name);
        emit({ type: "skill_loaded", turn, name: parsed.data.name });
        return result(use, text);
      }
      case "update_plan": {
        const parsed = UpdatePlanInput.safeParse(use.input);
        if (!parsed.success) return result(use, z.prettifyError(parsed.error), true);
        state.plan = parsed.data;
        emit({ type: "plan_updated", turn, plan: parsed.data });
        return result(use, "Plan updated.");
      }
      case "record_finding": {
        const parsed = RecordFindingInput.safeParse(use.input);
        if (!parsed.success) return result(use, z.prettifyError(parsed.error), true);
        const finding = ledger.recordFinding(parsed.data, turn);
        emit({ type: "finding_recorded", turn, finding });
        const notes: Record<string, string> = {
          exact: "Verified: the quote occurs in the cited result.",
          normalized: "Verified (ignoring case, whitespace and JSON escaping).",
          fields:
            "Verified field by field: each JSON field you quoted is in that result, in one object.",
          quote_not_found: `NOT verified: the quote does not occur in ${finding.call_id}. Copy an exact substring of that result.`,
          unknown_call: `NOT verified: there is no tool result with id ${parsed.data.call_id}.`,
          error_result: `NOT verified: ${finding.call_id} is an error result, not evidence about the system.`,
        };
        return result(
          use,
          JSON.stringify({
            finding_id: finding.id,
            verified: finding.verified,
            note: notes[finding.verification],
          }),
        );
      }
      case "submit_report": {
        if (state.report) return result(use, "A report was already accepted.");
        const reject = (issues: string[]) => {
          emit({ type: "report_rejected", turn, issues });
          return result(
            use,
            `Report rejected. Fix these issues and submit again:\n- ${issues.join("\n- ")}`,
            true,
          );
        };
        const parsed = ReportSchema.safeParse(use.input);
        if (!parsed.success) return reject([z.prettifyError(parsed.error)]);
        // "No triggering change" often arrives as the word "null" or "none", or as an empty
        // string, where the schema asks for a JSON null. The report is stored with what that
        // means, null, and the word is not looked up as a change id.
        const r = normalizeReport(parsed.data);
        const issues: string[] = [];
        if (r.root_cause.finding_ids.length === 0) {
          issues.push("root_cause.finding_ids must cite at least one verified finding.");
        }
        for (const id of new Set(citedFindingIds(r))) {
          const f = ledger.getFinding(id);
          if (!f) issues.push(`Finding ${id} does not exist.`);
          else if (!f.verified) issues.push(`Finding ${id} is not verified and cannot be cited.`);
        }
        const change = r.root_cause.triggering_change_id;
        if (change && !ledger.seenInOutputs(change)) {
          issues.push(
            `Change id "${change}" does not appear in any tool result. Use an id from list_changes, or null.`,
          );
        } else if (change && !ledger.isChangeId(change)) {
          // "9810", or the migration id in a change's record: it names the change, but the
          // report is scored and shown by the change's own id.
          issues.push(
            `"${change}" is not the id of a change. Use the "id" field of a change from list_changes, or null.`,
          );
        }
        if (issues.length > 0) return reject(issues);
        state.report = finalizeReport(r);
        emit({ type: "report_submitted", turn, report: state.report });
        return result(use, "Report accepted. The investigation is complete.");
      }
      default:
        return result(use, `Unknown tool ${use.name}`, true);
    }
  };

  const runExternal = async (use: ToolUseBlock, turn: number): Promise<ToolResultBlockParam> => {
    if (state.toolsClosed) return result(use, TOOLS_CLOSED_MESSAGE, true);
    if (!allowed.has(use.name)) {
      return result(
        use,
        `Unknown or disallowed tool "${use.name}". Only the listed read-only tools are available.`,
        true,
      );
    }
    if (state.toolCalls >= budgets.maxToolCalls) return result(use, BUDGET_MESSAGE, true);

    const callId = ledger.nextCallId();
    emit({ type: "tool_call", turn, call_id: callId, tool: use.name, args: use.input });
    const span = tracer.start(
      `execute_tool ${use.name}`,
      {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": use.name,
        "gen_ai.tool.call.id": use.id,
        "gen_ai.tool.type": "function",
        "incidentlens.call_id": callId,
      },
      { parent: rootSpan },
    );
    const started = clock();
    let outcome = { text: "", isError: true };
    let attempts = 0;
    while (true) {
      attempts++;
      try {
        outcome = await opts.tools.callTool(use.name, use.input, opts.signal);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        outcome = {
          text: JSON.stringify({
            error: { code: "tool_transport_error", message, transient: true },
          }),
          isError: true,
        };
      }
      if (!(outcome.isError && isTransient(outcome.text)) || attempts > budgets.maxToolRetries)
        break;
      await sleep(200 * 2 ** (attempts - 1));
    }
    const record: ToolCallRecord = {
      id: callId,
      tool: use.name,
      args: use.input,
      output: outcome.text,
      isError: outcome.isError,
      turn,
      attempts,
      durationMs: clock() - started,
    };
    ledger.addCall(record);
    state.toolCalls++;
    tracer.end(
      span,
      { "incidentlens.tool.attempts": attempts },
      outcome.isError ? errorCode(outcome.text) : undefined,
    );
    emit({
      type: "tool_result",
      turn,
      call_id: callId,
      tool: use.name,
      is_error: outcome.isError,
      attempts,
      duration_ms: record.durationMs,
      output: outcome.text,
      suspicious: outcome.text.includes('"_untrusted_content"'),
    });
    const block: ToolResultBlockParam = {
      type: "tool_result",
      tool_use_id: use.id,
      content: [
        { type: "text", text: `call_id: ${callId}` },
        { type: "text", text: outcome.text },
      ],
    };
    if (outcome.isError) block.is_error = true;
    return block;
  };

  // -------------------------------------------------------------------------
  // Overview (prefetchOverview): the first two checks, run by the harness
  // -------------------------------------------------------------------------

  if (budgets.prefetchOverview && !resumed && ledger.calls.length === 0) {
    const end = new Date(opts.brief.now).toISOString();
    const minutesAgo = (m: number) => new Date(opts.brief.now - m * 60_000).toISOString();
    // Anomalies in the last half hour against the hour before it (the tool's defaults; a longer
    // window can leave no telemetry to compare with), and every change in the last hour.
    // Request signals are grouped by operation, which is also the tool's default: grouped by
    // service, one busy route's normal tail hides a rise on the others, the alerted one included.
    const checks: [string, Record<string, unknown>][] = [
      ["find_anomalies", { start: minutesAgo(30), end, group_by: "operation" }],
      ["list_changes", { start: minutesAgo(60), end }],
    ];
    const parts: string[] = [];
    for (const [name, input] of checks) {
      if (!allowed.has(name)) continue;
      const use = { type: "tool_use", id: `overview-${name}`, name, input } as ToolUseBlock;
      const block = await runExternal(use, 0);
      const text =
        typeof block.content === "string"
          ? block.content
          : (block.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
      parts.push(`${name} ${JSON.stringify(input)}\n${text}`);
    }
    const first = state.messages[0];
    if (parts.length > 0 && first && typeof first.content === "string") {
      first.content = `${first.content}\n\n${OVERVIEW_MESSAGE}\n\n${parts.join("\n\n")}`;
    }
  }

  // -------------------------------------------------------------------------
  // Main loop
  // -------------------------------------------------------------------------

  while (state.status === "running") {
    if (opts.signal?.aborted) {
      finish("incomplete", "aborted");
      break;
    }
    if (state.turns >= budgets.maxTurns) {
      finish("incomplete", `turn budget exhausted (${budgets.maxTurns} turns) without a report`);
      break;
    }
    if (elapsed() >= budgets.maxWallMs) {
      finish("incomplete", "time budget exhausted without a report");
      break;
    }
    if (state.costUsd >= budgets.maxCostUsd) {
      finish("incomplete", `cost budget exhausted ($${budgets.maxCostUsd}) without a report`);
      break;
    }
    if ((state.neurons ?? 0) >= budgets.maxNeurons) {
      finish("incomplete", `neuron budget exhausted (${budgets.maxNeurons}) without a report`);
      break;
    }
    if (state.lastPromptTokens >= budgets.compactAtPromptTokens) compact();
    // Below maxNeurons, a late turn's request can still be estimated past the reservation (the
    // estimate counts the whole reply): the gateway would refuse it and fail the run. Stop first.
    if (budgets.neuronReservation !== undefined && model.estimateTurn) {
      const used = state.neurons ?? 0;
      const next = model.estimateTurn({
        system,
        tools: toolsFor(state.turns + 1),
        messages: state.messages,
      });
      if (used + next > budgets.neuronReservation) {
        finish(
          "incomplete",
          `neuron budget exhausted (${Math.round(used)} of ${budgets.neuronReservation} reserved, too few for another model call) without a report`,
        );
        break;
      }
    }

    state.turns++;
    const turn = state.turns;
    emit({ type: "turn_started", turn });
    const chat = tracer.start(
      `chat ${model.model}`,
      {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": model.provider,
        "gen_ai.request.model": model.model,
        "incidentlens.turn": turn,
      },
      { parent: rootSpan, kind: "client" },
    );
    let response: ModelResponse;
    try {
      const turnOpts: Parameters<ModelClient["createTurn"]>[1] = {};
      if (opts.signal) turnOpts.signal = opts.signal;
      if (opts.onTextDelta) turnOpts.onTextDelta = opts.onTextDelta;
      response = await model.createTurn(
        { system, tools: toolsFor(turn), messages: state.messages },
        turnOpts,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The turn's calls may have cost something before it failed: the gateway charges its
      // estimate for a call that timed out. Count that, and keep the retries in the events.
      const spent = failedTurnOf(err);
      if (spent) {
        reportRetries(turn, spent.retries);
        if (promptTokens(spent.usage) + spent.usage.output_tokens + (spent.neurons ?? 0) > 0) {
          accountUsage(turn, { model: model.model, ...spent });
        }
      }
      tracer.end(chat, retryAttributes(spent?.retries), message);
      finish(opts.signal?.aborted ? "incomplete" : "failed", `model call failed: ${message}`);
      break;
    }
    tracer.end(chat, {
      "gen_ai.response.model": response.model,
      "gen_ai.response.finish_reasons": [response.stop_reason ?? "unknown"],
      "gen_ai.usage.input_tokens": promptTokens(response.usage),
      "gen_ai.usage.output_tokens": response.usage.output_tokens,
      "gen_ai.usage.cache_read.input_tokens": response.usage.cache_read_input_tokens,
      "gen_ai.usage.cache_creation.input_tokens": response.usage.cache_creation_input_tokens,
      ...retryAttributes(response.retries),
    });
    reportRetries(turn, response.retries);
    accountUsage(turn, {
      model: response.model,
      usage: response.usage,
      neurons: response.neurons,
      estimated: response.retries?.some((r) => r.estimated),
    });
    state.messages.push({ role: "assistant", content: response.content });
    for (const block of response.content) {
      if (block.type === "text" && block.text.trim())
        emit({ type: "assistant_text", turn, text: block.text });
      if (block.type === "thinking" && block.thinking.trim())
        emit({ type: "thinking", turn, text: block.thinking });
    }

    if (response.stop_reason === "refusal") {
      finish("incomplete", "the model declined to continue (refusal)");
      break;
    }

    const uses = response.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
    if (uses.length === 0) {
      if (response.stop_reason === "pause_turn") {
        await checkpoint();
        continue;
      }
      if (state.nudges < 1) {
        state.nudges++;
        state.messages.push({ role: "user", content: NUDGE_MESSAGE });
        await checkpoint();
        continue;
      }
      finish("incomplete", "the model stopped without submitting a report");
      break;
    }

    const results: Array<ToolResultBlockParam | ReturnType<typeof textBlockParam>> = [];
    // Once the tools are closed, only what this turn offered may run (small models call others anyway).
    const offered = state.toolsClosed ? new Set(toolsFor(turn).map((t) => t.name)) : null;
    for (const use of uses) {
      if (response.stop_reason === "max_tokens") {
        results.push(
          result(
            use,
            "This tool call hit the output token limit and may be truncated, so it was not run. Retry with a smaller call.",
            true,
          ),
        );
      } else if (offered && !offered.has(use.name)) {
        results.push(
          result(use, `Not available now. Only ${[...offered].join(" and ")} can be called.`, true),
        );
      } else if (isInternalTool(use.name)) {
        results.push(await runInternal(use, turn));
      } else {
        results.push(await runExternal(use, turn));
      }
    }
    // Small models tend to keep exploring until a budget cuts them off. Once the
    // run is close to a limit, say so once, after the tool results (an append,
    // so earlier turns stay untouched).
    if (!state.report && !state.wrapUpSent && nearLimit(state, budgets)) {
      state.wrapUpSent = true;
      if (budgets.finishNearLimit) state.toolsClosed = true;
      results.push(
        textBlockParam(
          budgets.finishNearLimit
            ? `${FINISH_MESSAGE} ${citable(ledger.findings)}`
            : WRAP_UP_MESSAGE,
        ),
      );
    }
    if (state.toolsClosed && !state.report && state.turns === budgets.maxTurns - 1) {
      results.push(textBlockParam(`${LAST_TURN_MESSAGE} ${citable(ledger.findings)}`));
    }
    state.messages.push({ role: "user", content: results });
    if (state.report) finish("completed", "report submitted");
    await checkpoint();
  }

  tracer.end(
    rootSpan,
    {
      "incidentlens.status": state.status,
      "incidentlens.turns": state.turns,
      "incidentlens.tool_calls": state.toolCalls,
      "incidentlens.cost_usd": Math.round(state.costUsd * 1e6) / 1e6,
    },
    state.status === "failed" ? state.reason : undefined,
  );
  emit({ type: "finished", status: state.status, reason: state.reason });
  const final = snapshot();
  if (opts.checkpoint) await opts.checkpoint(final);

  return {
    status: final.status,
    reason: final.reason,
    report: final.report,
    findings: final.ledger.findings,
    toolCalls: final.ledger.calls,
    plan: final.plan,
    turns: final.turns,
    usage: final.usage,
    costUsd: final.costUsd,
    costComplete: final.costComplete,
    neurons: final.neurons ?? 0,
    durationMs: final.elapsedMs,
    trace: final.trace,
    state: final,
  };
}

/** True when the next turns should be spent on the report rather than more exploration. */
/** The verified findings a report can cite, for the notes near the limit. */
function citable(findings: readonly Finding[]): string {
  const ok = findings.filter((f) => f.verified);
  return ok.length === 0
    ? "No finding is verified yet; record one with an exact quote before submitting."
    : `Verified findings you can cite: ${ok.map((f) => `${f.id} (${f.statement})`).join("; ")}.`;
}

function nearLimit(state: InvestigationState, budgets: Budgets): boolean {
  // Closing the tools leaves four turns: findings (one a turn, for small models), submit, fix a
  // rejected report.
  const turnsLeft = budgets.finishNearLimit ? 4 : 2;
  return (
    budgets.maxTurns - state.turns <= turnsLeft ||
    budgets.maxToolCalls - state.toolCalls <= 1 ||
    state.costUsd >= 0.7 * budgets.maxCostUsd ||
    (state.neurons ?? 0) >= 0.7 * budgets.maxNeurons
  );
}

function textBlockParam(text: string) {
  return { type: "text" as const, text };
}

/** Span attributes for a model call that took more than one try. */
function retryAttributes(
  retries: readonly ModelRetry[] | undefined,
): Record<string, number | string[]> {
  if (!retries || retries.length === 0) return {};
  return {
    "incidentlens.model.retries": retries.length,
    "incidentlens.model.retry_reasons": retries.map((r) => r.reason),
  };
}

function parseError(text: string): { code?: string; transient?: boolean } | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; transient?: boolean } };
    return parsed.error;
  } catch {
    return undefined;
  }
}

function isTransient(text: string): boolean {
  return parseError(text)?.transient === true;
}

function errorCode(text: string): string {
  return parseError(text)?.code ?? "tool_error";
}
