import type { RequestSeriesQuery, TelemetryBackend } from "../backend.js";
import type { Attributes, TimeRange } from "../model.js";
import { mad, median, round } from "./stats.js";

export type AnomalySignal =
  | {
      type: "latency_p95" | "error_rate" | "throughput";
      service: string;
      /** Present when detection ran per operation. */
      operation?: string;
    }
  | {
      type: "metric";
      service: string;
      metric: string;
      unit: string;
      /** Data-point attributes identifying the series (e.g. pool name and state). */
      attributes: Attributes;
    };

export interface Anomaly {
  signal: AnomalySignal;
  direction: "up" | "down";
  baseline: number;
  peak: number;
  /** Relative change of the peak versus baseline (2.5 = +250%); null when the baseline is 0. */
  relativeChange: number | null;
  /** Robust z-score of the peak (median/MAD based), capped at 1000. */
  score: number;
  /** Start of the first sustained anomalous bucket. */
  onset: number;
  anomalousBuckets: number;
}

export interface AnomalyOptions {
  incident: TimeRange;
  baseline: TimeRange;
  stepSeconds?: number;
  services?: string[];
  /** Detect request anomalies per service or per service+operation. Default "operation". */
  groupBy?: "service" | "operation";
  includeMetrics?: boolean;
  limit?: number;
}

interface Detector {
  minScore: number;
  /** Minimum relative change of a bucket versus baseline to count as anomalous. */
  minRelative: number;
  /**
   * Lower bound for the spread, so flat or zero baselines do not turn tiny
   * changes into huge scores. `scale` is the largest absolute value in the series.
   */
  spreadFloor: (baselineMedian: number, scale: number) => number;
  directions: Array<"up" | "down">;
}

const MAX_SCORE = 1000;
const MAX_SERIES_PER_METRIC = 20;

const DETECTORS: Record<AnomalySignal["type"], Detector> = {
  latency_p95: {
    minScore: 4,
    minRelative: 0.3,
    spreadFloor: (m) => Math.max(1, 0.05 * m),
    directions: ["up"],
  },
  error_rate: {
    minScore: 4,
    minRelative: 0,
    spreadFloor: () => 0.01,
    directions: ["up"],
  },
  throughput: {
    minScore: 4,
    minRelative: 0.3,
    spreadFloor: (m) => Math.max(1, 0.1 * m),
    directions: ["down", "up"],
  },
  metric: {
    minScore: 5,
    minRelative: 0.25,
    spreadFloor: (m, scale) => Math.max(1e-6, 0.05 * Math.abs(m), 0.01 * scale),
    directions: ["up", "down"],
  },
};

/**
 * Finds signals that deviate from their own baseline during the incident window
 * and estimates when each deviation started. It does not decide causality: a
 * cascade shows up as several anomalies whose onsets and topology the
 * investigator has to interpret.
 */
export async function findAnomalies(
  backend: TelemetryBackend,
  opts: AnomalyOptions,
): Promise<Anomaly[]> {
  const stepSeconds = opts.stepSeconds ?? 60;
  const full: TimeRange = { start: opts.baseline.start, end: opts.incident.end };
  const results: Anomaly[] = [];

  const reqQuery: RequestSeriesQuery = {
    range: full,
    stepSeconds,
    groupBy: opts.groupBy ?? "operation",
  };
  if (opts.services) reqQuery.services = opts.services;
  for (const s of await backend.requestSeries(reqQuery)) {
    const where =
      s.operation === undefined
        ? { service: s.service }
        : { service: s.service, operation: s.operation };
    const active = s.buckets.filter((b) => b.count > 0);
    const latency = active.map((b) => ({ time: b.time, value: b.p95 }));
    const errors = active.map((b) => ({ time: b.time, value: b.errors / b.count }));
    const throughput = s.buckets.map((b) => ({ time: b.time, value: b.count }));
    results.push(...detect(latency, opts, { type: "latency_p95", ...where }, (v) => round(v, 1)));
    results.push(...detect(errors, opts, { type: "error_rate", ...where }, (v) => round(v, 4)));
    results.push(...detect(throughput, opts, { type: "throughput", ...where }, (v) => round(v, 1)));
  }

  if (opts.includeMetrics !== false) {
    for (const d of await backend.metricCatalog({})) {
      if (opts.services && !opts.services.includes(d.service)) continue;
      const series = await backend.metricSeries({
        name: d.name,
        service: d.service,
        range: full,
        stepSeconds,
        aggregation: d.kind === "sum" ? "sum" : "avg",
        groupBy: d.attributeKeys,
      });
      for (const ms of series.slice(0, MAX_SERIES_PER_METRIC)) {
        const signal: AnomalySignal = {
          type: "metric",
          service: d.service,
          metric: d.name,
          unit: d.unit,
          attributes: ms.group,
        };
        results.push(...detect(ms.points, opts, signal, (v) => round(v, 3)));
      }
    }
  }

  return results.sort((a, b) => b.score - a.score || a.onset - b.onset).slice(0, opts.limit ?? 20);
}

function detect(
  points: { time: number; value: number }[],
  opts: AnomalyOptions,
  signal: AnomalySignal,
  fmt: (v: number) => number,
): Anomaly[] {
  const detector = DETECTORS[signal.type];
  const base = points
    .filter((p) => p.time >= opts.baseline.start && p.time < opts.baseline.end)
    .map((p) => p.value);
  const incident = points.filter(
    (p) => p.time >= opts.incident.start && p.time < opts.incident.end,
  );
  if (base.length < 5 || incident.length === 0) return [];

  const m = median(base);
  const scale = Math.max(...points.map((p) => Math.abs(p.value)));
  const spread = Math.max(mad(base), detector.spreadFloor(m, scale));
  const out: Anomaly[] = [];

  for (const direction of detector.directions) {
    const sign = direction === "up" ? 1 : -1;
    const flags = incident.map((p) => {
      const score = (sign * (p.value - m)) / spread;
      const rel =
        m === 0
          ? p.value === 0
            ? 0
            : Number.POSITIVE_INFINITY
          : (sign * (p.value - m)) / Math.abs(m);
      return score >= detector.minScore && rel >= detector.minRelative;
    });
    const anomalousBuckets = flags.filter(Boolean).length;
    if (anomalousBuckets === 0) continue;

    // Onset: first anomalous bucket followed by another anomalous bucket (sustained),
    // or the first anomalous bucket when it is the last one in the window.
    let onsetIndex = -1;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] && (i === flags.length - 1 || flags[i + 1])) {
        onsetIndex = i;
        break;
      }
    }
    if (onsetIndex < 0) continue; // isolated single-bucket blips are ignored

    const peakPoint = incident.reduce((best, p) => (sign * p.value > sign * best.value ? p : best));
    const score = Math.min(MAX_SCORE, (sign * (peakPoint.value - m)) / spread);
    out.push({
      signal,
      direction,
      baseline: fmt(m),
      peak: fmt(peakPoint.value),
      relativeChange: m === 0 ? null : round((peakPoint.value - m) / Math.abs(m), 3),
      score: round(score, 1),
      onset: incident[onsetIndex]!.time,
      anomalousBuckets,
    });
  }
  return out;
}
