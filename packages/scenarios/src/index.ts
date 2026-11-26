import type { TelemetryDataset, TimeRange } from "@incidentlens/telemetry";
import { SCENARIOS } from "./catalog/index.js";
import { simulate } from "./engine.js";
import { hashSeed } from "./rng.js";
import type { AlertDef, GroundTruth, ScenarioDef } from "./types.js";

export { type SimulationResult, simulate } from "./engine.js";
export { hashSeed, Rng } from "./rng.js";
export { defaultMetrics, defaultTopology } from "./topology.js";
export * from "./types.js";

const MIN = 60_000;

/**
 * Public description of a scenario. Safe to show anywhere: it contains no
 * ground truth, faults or change ids.
 */
export interface ScenarioInfo {
  id: string;
  title: string;
  difficulty: ScenarioDef["difficulty"];
  tags: string[];
  alert: Omit<AlertDef, "firedAt">;
}

/** What an investigator (human or agent) is told when the incident starts. */
export interface IncidentBrief {
  environment: string;
  alert: Omit<AlertDef, "firedAt"> & { firedAt: number };
  /** "Now" from the investigator's point of view: the end of the available data. */
  now: number;
  dataCoverage: TimeRange;
}

export interface GeneratedScenario {
  info: ScenarioInfo;
  brief: IncidentBrief;
  dataset: TelemetryDataset;
  /**
   * Epoch ms the scenario was anchored at; equals the fault onset, so it is
   * ground truth. Used by evaluation and the post-run comparison only.
   */
  anchor: number;
}

export interface GenerateOptions {
  /** Fault onset (epoch ms), rounded down to the minute. Defaults to `defaultAnchor(id)`. */
  anchor?: number;
}

const byId = new Map(SCENARIOS.map((s) => [s.id, s]));

export function listScenarios(): ScenarioInfo[] {
  return SCENARIOS.map(toInfo);
}

export function hasScenario(id: string): boolean {
  return byId.has(id);
}

/** Public view of one scenario. Throws for unknown ids. */
export function getScenario(id: string): ScenarioInfo {
  return toInfo(definition(id));
}

/**
 * Full scenario definition, including faults and ground truth. For the
 * simulator, evaluations and tests only: never pass it to an agent.
 */
export function getScenarioDefinition(id: string): ScenarioDef {
  return definition(id);
}

/** Ground truth for scoring and the post-run comparison. Never pass it to an agent. */
export function getGroundTruth(id: string): GroundTruth {
  return definition(id).groundTruth;
}

/**
 * Deterministic default anchor per scenario: a weekday in October 2026 between
 * 13:00 and 18:59 UTC. Different scenarios get different times so that the
 * clock does not identify a scenario.
 */
export function defaultAnchor(id: string): number {
  const h = hashSeed(id);
  const day = 5 + (h % 5) + 7 * ((h >>> 3) % 3); // Mon 2026-10-05 + weekday + weeks
  const hour = 13 + ((h >>> 8) % 6);
  const minute = (h >>> 12) % 60;
  return Date.UTC(2026, 9, day, hour, minute);
}

/** Simulates a scenario. Same id + same anchor ⇒ identical dataset. */
export function generateScenario(id: string, opts: GenerateOptions = {}): GeneratedScenario {
  const def = definition(id);
  const anchor = Math.floor((opts.anchor ?? defaultAnchor(id)) / MIN) * MIN;
  const result = simulate(def, anchor);
  const { firedAt: _relative, ...alert } = def.alert;
  return {
    info: toInfo(def),
    brief: {
      environment: result.dataset.environment,
      alert: { ...alert, firedAt: result.alertTime },
      now: result.now,
      dataCoverage: result.dataset.coverage,
    },
    dataset: result.dataset,
    anchor,
  };
}

function definition(id: string): ScenarioDef {
  const def = byId.get(id);
  if (!def) throw new Error(`unknown scenario: ${id}`);
  return def;
}

function toInfo(def: ScenarioDef): ScenarioInfo {
  const { firedAt: _relative, ...alert } = def.alert;
  return { id: def.id, title: def.title, difficulty: def.difficulty, tags: [...def.tags], alert };
}
