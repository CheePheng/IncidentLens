/** Messages between the page and the engine worker. */
import type { InvestigationEvent, RunRecording } from "@incidentlens/agent";

export interface PreparedScenario {
  id: string;
  alert: { name: string; severity: string; service: string; description: string; firedAt: number };
  environment: string;
  now: number;
  coverage: { start: number; end: number };
  counts: { spans: number; logs: number; metrics: number; changes: number };
  generationMs: number;
}

export type RunRequest =
  | { scenario: string; agent: "baseline" }
  | {
      scenario: string;
      agent: "workers-ai";
      model: string;
      gatewayUrl: string;
      run: { id: string; token: string; reserved: number };
    };

export type EngineRequest =
  | { id: number; method: "prepare"; scenario: string }
  | { id: number; method: "tool"; scenario: string; name: string; args: Record<string, unknown> }
  | { id: number; method: "run"; request: RunRequest }
  | { id: number; method: "cancel"; target: number };

export interface ToolResult {
  text: string;
  isError: boolean;
}

export type EngineMessage =
  | { id: number; type: "result"; value: unknown }
  | { id: number; type: "error"; message: string }
  | { id: number; type: "event"; event: InvestigationEvent }
  | { id: number; type: "meter"; spent: number; reserved: number };

export type RunOutcome = { recording: RunRecording };
