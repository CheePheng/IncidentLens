/**
 * A finished investigation as a portable file: the event stream (what the UI
 * replays) plus the result. Recordings are made by real runs — the CLI through
 * the hosted gateway, or a live run in the browser — never written by hand.
 */
import type { InvestigationEvent } from "./events.js";
import type { Budgets, InvestigationResult } from "./loop.js";
import type { IncidentBriefLike } from "./prompts.js";

export const RECORDING_FORMAT = "incidentlens.run/v1" as const;

/** The result without the resumable state, and without tool outputs (the events carry them). */
export type RecordedResult = Omit<InvestigationResult, "state" | "toolCalls">;

export interface RunRecording {
  format: typeof RECORDING_FORMAT;
  /** Scenario id. */
  scenario: string;
  /** ISO time the run finished. */
  recordedAt: string;
  agent: { provider: string; model: string; label: string };
  /** The harness settings the run used (budget overrides, output caps). */
  settings: {
    budgets: Partial<Budgets>;
    maxOutputChars?: number;
    keepRecentToolResults?: number;
  };
  brief: IncidentBriefLike;
  events: InvestigationEvent[];
  result: RecordedResult;
}

export function toRecording(opts: {
  scenario: string;
  agent: RunRecording["agent"];
  settings: RunRecording["settings"];
  brief: IncidentBriefLike;
  events: InvestigationEvent[];
  result: InvestigationResult;
  recordedAt?: number;
}): RunRecording {
  const { state: _state, toolCalls: _calls, ...result } = opts.result;
  return {
    format: RECORDING_FORMAT,
    scenario: opts.scenario,
    recordedAt: new Date(opts.recordedAt ?? Date.now()).toISOString(),
    agent: opts.agent,
    settings: opts.settings,
    brief: opts.brief,
    events: opts.events,
    result,
  };
}

export function isRunRecording(value: unknown): value is RunRecording {
  const v = value as Partial<RunRecording> | null;
  return (
    !!v &&
    v.format === RECORDING_FORMAT &&
    typeof v.scenario === "string" &&
    Array.isArray(v.events) &&
    typeof v.result === "object"
  );
}
