import type { Finding } from "./evidence.js";
import type { ModelRetry, TokenUsage } from "./model.js";
import type { InvestigationReport } from "./report.js";

export interface Plan {
  hypotheses: { statement: string; status: "open" | "supported" | "rejected" }[];
  next_steps: string[];
}

export type InvestigationStatus = "running" | "completed" | "incomplete" | "failed";

/** Events streamed to the UI and the CLI while an investigation runs. */
export type InvestigationEventBody =
  | { type: "started"; provider: string; model: string; resumed: boolean }
  | { type: "turn_started"; turn: number }
  /**
   * A model call of this turn timed out, failed or came back empty, and was sent again. Comes
   * before the turn's `usage` event, whose neurons include the ones counted here.
   */
  | ({ type: "model_retry"; turn: number } & ModelRetry)
  | { type: "assistant_text"; turn: number; text: string }
  | { type: "thinking"; turn: number; text: string }
  | { type: "tool_call"; turn: number; call_id: string; tool: string; args: unknown }
  | {
      type: "tool_result";
      turn: number;
      call_id: string;
      tool: string;
      is_error: boolean;
      attempts: number;
      duration_ms: number;
      output: string;
      /** Telemetry in the output that looks like injected instructions. */
      suspicious: boolean;
    }
  | { type: "skill_loaded"; turn: number; name: string }
  | { type: "plan_updated"; turn: number; plan: Plan }
  | { type: "finding_recorded"; turn: number; finding: Finding }
  | { type: "report_rejected"; turn: number; issues: string[] }
  | { type: "report_submitted"; turn: number; report: InvestigationReport }
  | {
      type: "usage";
      turn: number;
      model: string;
      usage: TokenUsage;
      cost_usd: number;
      total_cost_usd: number;
      /** Workers AI only: neurons this turn and so far. */
      neurons?: number;
      total_neurons?: number;
    }
  | { type: "compacted"; session: number }
  | { type: "finished"; status: InvestigationStatus; reason: string };

export type InvestigationEvent = InvestigationEventBody & { seq: number; time: number };
