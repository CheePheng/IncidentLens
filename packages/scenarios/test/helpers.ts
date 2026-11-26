import {
  type Anomaly,
  findAnomalies,
  MemoryTelemetryBackend,
  percentiles,
  type Span,
  type TimeRange,
} from "@incidentlens/telemetry";
import { type GeneratedScenario, generateScenario } from "../src/index.js";

export const MIN = 60_000;

export interface Loaded {
  g: GeneratedScenario;
  backend: MemoryTelemetryBackend;
  t0: number;
  /** [t0-45m, t0) */
  before: TimeRange;
  /** [t0+2m, now): after the fault has fully ramped up. */
  after: TimeRange;
  all: TimeRange;
}

const cache = new Map<string, Loaded>();

export function load(id: string): Loaded {
  let l = cache.get(id);
  if (!l) {
    const g = generateScenario(id);
    const t0 = g.anchor;
    l = {
      g,
      backend: new MemoryTelemetryBackend(g.dataset),
      t0,
      before: { start: g.brief.dataCoverage.start, end: t0 },
      after: { start: t0 + 2 * MIN, end: g.brief.now },
      all: g.brief.dataCoverage,
    };
    cache.set(id, l);
  }
  return l;
}

export async function spans(
  l: Loaded,
  range: TimeRange,
  q: {
    service?: string;
    operation?: string;
    kinds?: Span["kind"][];
    attributes?: Record<string, string>;
  },
): Promise<Span[]> {
  const r = await l.backend.searchSpans({ range, limit: 1_000_000, orderBy: "time_asc", ...q });
  return r.items;
}

export function p95(xs: Span[]): number {
  return percentiles(
    xs.map((s) => s.duration),
    [95],
  )[0]!;
}

export function errorRate(xs: Span[]): number {
  return xs.length === 0 ? 0 : xs.filter((s) => s.status === "error").length / xs.length;
}

/** Client spans from `service` to a peer (server.address), split before/after onset. */
export async function peerSpans(l: Loaded, service: string, peer: string) {
  const pick = async (range: TimeRange) =>
    (await spans(l, range, { service, kinds: ["client"] })).filter(
      (s) => s.attributes["server.address"] === peer,
    );
  return { before: await pick(l.before), after: await pick(l.after) };
}

/** Anomalies as an investigator would see them: baseline before the alert window, incident up to now. */
export async function anomaliesAroundAlert(l: Loaded): Promise<Anomaly[]> {
  const split = l.g.brief.alert.firedAt - 20 * MIN;
  return findAnomalies(l.backend, {
    baseline: { start: l.all.start, end: split },
    incident: { start: split, end: l.g.brief.now },
    limit: 50,
  });
}
