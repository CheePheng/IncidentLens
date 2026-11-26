import { generateScenario } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import {
  connectInProcess,
  type ExternalToolSpec,
  type IncidentBriefLike,
  type ModelRequest,
  observedCalls,
  type ToolCallOutcome,
  type ToolProvider,
  toolUseBlock,
} from "../src/index.js";

export const BRIEF: IncidentBriefLike = {
  environment: "test-env",
  alert: {
    name: "TestAlert",
    severity: "critical",
    service: "frontend",
    description: "Something is slow.",
    firedAt: Date.UTC(2026, 9, 1, 12, 0),
  },
  now: Date.UTC(2026, 9, 1, 12, 10),
};

let n = 0;
export const call = (name: string, input: unknown = {}) =>
  toolUseBlock(`toolu_test_${++n}`, name, input);

/** Tool provider backed by plain functions. */
export function stubTools(
  handlers: Record<string, (args: unknown) => ToolCallOutcome | Promise<ToolCallOutcome>>,
  extra: ExternalToolSpec[] = [],
): ToolProvider & { calls: { name: string; args: unknown }[] } {
  const calls: { name: string; args: unknown }[] = [];
  return {
    calls,
    async listTools() {
      return [
        ...Object.keys(handlers).map((name) => ({
          name,
          description: `stub ${name}`,
          inputSchema: { type: "object", properties: {} },
          readOnly: true,
        })),
        ...extra,
      ];
    },
    async callTool(name, args) {
      calls.push({ name, args });
      const h = handlers[name];
      if (!h) throw new Error(`no handler for ${name}`);
      return h(args);
    },
  };
}

export const ok = (data: unknown): ToolCallOutcome => ({
  text: JSON.stringify(data),
  isError: false,
});

/** Results seen so far in a scripted request, by harness call id. */
export function results(request: ModelRequest) {
  return observedCalls(request.messages);
}

export async function scenarioConnection(id: string) {
  const g = generateScenario(id);
  const conn = await connectInProcess({
    backend: new MemoryTelemetryBackend(g.dataset),
    incident: g.brief,
  });
  return { g, conn };
}

export function validReport(findingIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    summary: "Test summary.",
    root_cause: {
      component: "payment-service",
      category: "configuration_change",
      description: "A config change.",
      triggering_change_id: null,
      finding_ids: findingIds,
    },
    causal_chain: [{ step: "cause", finding_ids: findingIds }],
    ruled_out: [],
    remediation: [
      {
        action: "Revert the config change.",
        risk: "low",
        rationale: "Restores the previous setting.",
      },
    ],
    confidence: "medium",
    open_questions: [],
    ...overrides,
  };
}
