import {
  type Budgets,
  connectInProcess,
  type InvestigationResult,
  type ModelClient,
  runInvestigation,
  type ToolProvider,
} from "@incidentlens/agent";
import {
  generateScenario,
  getGroundTruth,
  hashSeed,
  listScenarios,
  Rng,
} from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import { type Score, scoreRun } from "./scoring.js";

export interface EvalAgent {
  name: string;
  create(): ModelClient;
}

export const CONDITIONS = {
  /** Tools behave normally. */
  normal: { failureRate: 0 },
  /**
   * 20% of tool calls fail with a transient error (deterministic per scenario).
   * Faults are injected per tool call, not per backend query: one tool call can
   * make dozens of backend queries, and per-query faults made such tools fail
   * almost every time.
   */
  tool_faults: { failureRate: 0.2 },
} as const;
export type ConditionName = keyof typeof CONDITIONS;

/** Makes a deterministic fraction of tool calls fail with a transient error before they run. */
export function withToolFaults(
  tools: ToolProvider,
  opts: { failureRate: number; seed: number },
): ToolProvider {
  const rng = new Rng(opts.seed);
  return {
    listTools: () => tools.listTools(),
    async callTool(name, args, signal) {
      if (rng.chance(opts.failureRate)) {
        return {
          text: JSON.stringify({
            error: {
              code: "backend_unavailable",
              message: "telemetry backend timed out (injected fault)",
              transient: true,
            },
          }),
          isError: true,
        };
      }
      return tools.callTool(name, args, signal);
    },
  };
}

export interface EvalRunRecord {
  scenario: string;
  condition: ConditionName;
  agent: string;
  provider: string;
  model: string;
  status: InvestigationResult["status"];
  reason: string;
  score: Score;
  report: {
    component: string;
    category: string;
    triggering_change_id: string | null;
    confidence: string;
  } | null;
  metrics: {
    turns: number;
    toolCalls: number;
    toolErrors: number;
    toolRetries: number;
    findings: number;
    verifiedFindings: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    costUsd: number;
    costComplete: boolean;
    durationMs: number;
  };
}

export interface EvalOptions {
  agents: EvalAgent[];
  scenarios?: string[];
  conditions?: ConditionName[];
  budgets?: Partial<Budgets>;
  onProgress?: (record: EvalRunRecord, index: number, total: number) => void;
}

export async function runEvalCase(
  agent: EvalAgent,
  scenario: string,
  condition: ConditionName,
  budgets?: Partial<Budgets>,
): Promise<EvalRunRecord> {
  const g = generateScenario(scenario);
  const conn = await connectInProcess({
    backend: new MemoryTelemetryBackend(g.dataset),
    incident: g.brief,
  });
  const { failureRate } = CONDITIONS[condition];
  const tools =
    failureRate > 0
      ? withToolFaults(conn.tools, { failureRate, seed: hashSeed(`${scenario}/${condition}`) })
      : conn.tools;
  const model = agent.create();
  let result: InvestigationResult;
  try {
    const opts: Parameters<typeof runInvestigation>[0] = {
      model,
      tools,
      skills: conn.skills,
      brief: g.brief,
    };
    if (budgets) opts.budgets = budgets;
    result = await runInvestigation(opts);
  } finally {
    await conn.close();
  }
  // Ground truth is read only after the run, for scoring.
  const score = scoreRun(result, getGroundTruth(scenario));
  const r = result.report;
  return {
    scenario,
    condition,
    agent: agent.name,
    provider: model.provider,
    model: model.model,
    status: result.status,
    reason: result.reason,
    score,
    report: r
      ? {
          component: r.root_cause.component,
          category: r.root_cause.category,
          triggering_change_id: r.root_cause.triggering_change_id,
          confidence: r.confidence,
        }
      : null,
    metrics: {
      turns: result.turns,
      toolCalls: result.toolCalls.length,
      toolErrors: result.toolCalls.filter((c) => c.isError).length,
      toolRetries: result.toolCalls.reduce((n, c) => n + c.attempts - 1, 0),
      findings: result.findings.length,
      verifiedFindings: result.findings.filter((f) => f.verified).length,
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
      cacheReadTokens: result.usage.cache_read_input_tokens,
      costUsd: result.costUsd,
      costComplete: result.costComplete,
      durationMs: result.durationMs,
    },
  };
}

/** Runs every scenario × condition × agent, sequentially. */
export async function runEval(opts: EvalOptions): Promise<EvalRunRecord[]> {
  const scenarios = opts.scenarios ?? listScenarios().map((s) => s.id);
  const conditions = opts.conditions ?? (Object.keys(CONDITIONS) as ConditionName[]);
  const cases = opts.agents.flatMap((agent) =>
    conditions.flatMap((condition) =>
      scenarios.map((scenario) => ({ agent, condition, scenario })),
    ),
  );
  const records: EvalRunRecord[] = [];
  for (const [i, c] of cases.entries()) {
    const record = await runEvalCase(c.agent, c.scenario, c.condition, opts.budgets);
    records.push(record);
    opts.onProgress?.(record, i + 1, cases.length);
  }
  return records;
}
