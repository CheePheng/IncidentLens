/**
 * Turns an investigation's event stream into what the UI shows: turns with
 * their items, the findings ledger, the plan, the report and running totals.
 * The same function serves live runs (events arriving) and replays (events
 * revealed one by one), so both look identical.
 */
import type {
  Finding,
  InvestigationEvent,
  InvestigationReport,
  InvestigationStatus,
  ModelRetry,
  Plan,
} from "@incidentlens/agent";

export type TimelineItem =
  | { kind: "text"; key: string; text: string }
  | { kind: "thinking"; key: string; text: string }
  | {
      kind: "tool";
      key: string;
      callId: string;
      tool: string;
      args: unknown;
      result?: {
        isError: boolean;
        output: string;
        durationMs: number;
        attempts: number;
        suspicious: boolean;
      };
    }
  | { kind: "skill"; key: string; name: string }
  | { kind: "plan"; key: string; plan: Plan }
  | { kind: "finding"; key: string; finding: Finding }
  | { kind: "rejected"; key: string; issues: string[] }
  | { kind: "report"; key: string }
  /** A model call of this step timed out, failed or came back empty, and was sent again. */
  | { kind: "retry"; key: string; retry: ModelRetry };

export interface TurnView {
  turn: number;
  items: TimelineItem[];
}

export interface RunTotals {
  turns: number;
  toolCalls: number;
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  neurons: number | null;
  costUsd: number;
}

export interface DerivedRun {
  provider: string | null;
  model: string | null;
  turns: TurnView[];
  findings: Finding[];
  plan: Plan | null;
  report: InvestigationReport | null;
  status: InvestigationStatus | null;
  reason: string | null;
  totals: RunTotals;
  /** Time of the first and last event (epoch ms). */
  span: { start: number; end: number } | null;
}

export function deriveRun(events: readonly InvestigationEvent[]): DerivedRun {
  const out: DerivedRun = {
    provider: null,
    model: null,
    turns: [],
    findings: [],
    plan: null,
    report: null,
    status: null,
    reason: null,
    totals: {
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      inputTokens: 0,
      outputTokens: 0,
      neurons: null,
      costUsd: 0,
    },
    span: events.length ? { start: events[0]!.time, end: events.at(-1)!.time } : null,
  };
  const tools = new Map<string, Extract<TimelineItem, { kind: "tool" }>>();
  let current: TurnView | undefined;
  const push = (item: TimelineItem) => {
    if (!current) {
      current = { turn: 0, items: [] };
      out.turns.push(current);
    }
    current.items.push(item);
  };

  for (const e of events) {
    const key = `e${e.seq}`;
    switch (e.type) {
      case "started":
        out.provider = e.provider;
        out.model = e.model;
        break;
      case "turn_started":
        current = { turn: e.turn, items: [] };
        out.turns.push(current);
        out.totals.turns = e.turn;
        break;
      case "assistant_text":
        push({ kind: "text", key, text: e.text });
        break;
      case "thinking":
        push({ kind: "thinking", key, text: e.text });
        break;
      case "tool_call": {
        const item: Extract<TimelineItem, { kind: "tool" }> = {
          kind: "tool",
          key,
          callId: e.call_id,
          tool: e.tool,
          args: e.args,
        };
        tools.set(e.call_id, item);
        push(item);
        out.totals.toolCalls++;
        break;
      }
      case "tool_result": {
        const item = tools.get(e.call_id);
        if (item) {
          item.result = {
            isError: e.is_error,
            output: e.output,
            durationMs: e.duration_ms,
            attempts: e.attempts,
            suspicious: e.suspicious,
          };
        }
        if (e.is_error) out.totals.toolErrors++;
        break;
      }
      case "skill_loaded":
        push({ kind: "skill", key, name: e.name });
        break;
      case "plan_updated":
        out.plan = e.plan;
        push({ kind: "plan", key, plan: e.plan });
        break;
      case "finding_recorded":
        out.findings.push(e.finding);
        push({ kind: "finding", key, finding: e.finding });
        break;
      case "report_rejected":
        push({ kind: "rejected", key, issues: e.issues });
        break;
      case "report_submitted":
        out.report = e.report;
        push({ kind: "report", key });
        break;
      case "model_retry": {
        const { type: _type, turn: _turn, seq: _seq, time: _time, ...retry } = e;
        push({ kind: "retry", key, retry });
        break;
      }
      case "usage":
        out.totals.inputTokens +=
          e.usage.input_tokens +
          e.usage.cache_read_input_tokens +
          e.usage.cache_creation_input_tokens;
        out.totals.outputTokens += e.usage.output_tokens;
        out.totals.costUsd = e.total_cost_usd;
        if (e.total_neurons !== undefined) out.totals.neurons = e.total_neurons;
        break;
      case "finished":
        out.status = e.status;
        out.reason = e.reason;
        break;
      case "compacted":
        break;
    }
  }
  return out;
}

/** Short one-line summary of tool arguments, e.g. `service=payment-service, min_severity=WARN`. */
export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  return Object.entries(args as Record<string, unknown>)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");
}
