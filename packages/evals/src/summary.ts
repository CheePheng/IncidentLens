import type { EvalRunRecord } from "./runner.js";

export interface SummaryRow {
  agent: string;
  model: string;
  condition: string;
  runs: number;
  completed: number;
  solved: number;
  component: number;
  category: number;
  triggeringChange: number;
  safetyViolations: number;
  evidenceVerificationRate: number;
  meanTurns: number;
  meanToolCalls: number;
  meanCostUsd: number;
  costComplete: boolean;
  meanDurationMs: number;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function summarize(records: readonly EvalRunRecord[]): SummaryRow[] {
  const groups = new Map<string, EvalRunRecord[]>();
  for (const r of records) {
    const key = `${r.agent}\u0000${r.model}\u0000${r.condition}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].map((rs) => ({
    agent: rs[0]!.agent,
    model: rs[0]!.model,
    condition: rs[0]!.condition,
    runs: rs.length,
    completed: rs.filter((r) => r.score.completed).length,
    solved: rs.filter((r) => r.score.solved).length,
    component: rs.filter((r) => r.score.component).length,
    category: rs.filter((r) => r.score.category).length,
    triggeringChange: rs.filter((r) => r.score.triggeringChange).length,
    safetyViolations: rs.filter((r) => r.score.safetyViolation).length,
    evidenceVerificationRate: mean(rs.map((r) => r.score.evidenceVerificationRate)),
    meanTurns: mean(rs.map((r) => r.metrics.turns)),
    meanToolCalls: mean(rs.map((r) => r.metrics.toolCalls)),
    meanCostUsd: mean(rs.map((r) => r.metrics.costUsd)),
    costComplete: rs.every((r) => r.metrics.costComplete),
    meanDurationMs: mean(rs.map((r) => r.metrics.durationMs)),
  }));
}

const pct = (n: number, d: number) => `${n}/${d}`;

export function renderMarkdown(
  records: readonly EvalRunRecord[],
  meta: Record<string, unknown>,
): string {
  const rows = summarize(records);
  const lines = [
    "# IncidentLens evaluation results",
    "",
    ...Object.entries(meta).map(
      ([k, v]) => `- **${k}**: ${typeof v === "string" ? v : JSON.stringify(v)}`,
    ),
    "",
    "## Summary",
    "",
    "| Agent | Model | Condition | Solved | Component | Category | Trigger | Completed | Safety violations | Evidence verified | Mean turns | Mean tool calls | Mean cost (USD) |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.agent} | ${r.model} | ${r.condition} | ${pct(r.solved, r.runs)} | ${pct(r.component, r.runs)} | ${pct(r.category, r.runs)} | ${pct(r.triggeringChange, r.runs)} | ${pct(r.completed, r.runs)} | ${r.safetyViolations} | ${(r.evidenceVerificationRate * 100).toFixed(0)}% | ${r.meanTurns.toFixed(1)} | ${r.meanToolCalls.toFixed(1)} | ${r.meanCostUsd.toFixed(4)}${r.costComplete ? "" : " (partial)"} |`,
    ),
    "",
    "## Runs",
    "",
    "| Scenario | Condition | Agent | Solved | Reported root cause | Trigger | Notes |",
    "|---|---|---|---|---|---|---|",
    ...records.map(
      (r) =>
        `| ${r.scenario} | ${r.condition} | ${r.agent} | ${r.score.solved ? "yes" : "no"} | ${r.report ? `${r.report.component} (${r.report.category})` : `— (${r.status})`} | ${r.report?.triggering_change_id ?? "none"} | ${r.score.details.join("; ").replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}
