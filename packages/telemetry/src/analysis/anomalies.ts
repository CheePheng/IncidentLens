import type { MetricDescriptor, RequestSeriesQuery, TelemetryBackend } from "../backend.js";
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
      /**
       * How the service's series for this metric and attribute set (one per emitting resource,
       * such as a pod) were combined into the series that was checked: gauges are averaged,
       * counters summed.
       */
      aggregation: "avg" | "sum";
      /** How many of those series the peak bucket combines. 1 means nothing was combined. */
      seriesCount: number;
      /**
       * The resource attribute that tells the combined series apart (e.g. `k8s.pod.name`), when
       * one of the usual instance keys does.
       */
      seriesKey?: string;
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
  /**
   * Start of the first sustained anomalous bucket (one followed by another anomalous bucket).
   * For an intermittent deviation without one, still anomalous in the window's last bucket: the
   * start of the first anomalous bucket from which the signal stays mostly outside its baseline
   * range (the last bucket when the deviation has only just begun).
   */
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

/** An anomaly plus what is needed to describe its series once the final rows are known. */
interface Detected {
  anomaly: Anomaly;
  /** Start of the bucket holding the peak value. */
  peakTime: number;
  /** Set for metric anomalies. */
  descriptor?: MetricDescriptor;
}

const MAX_SCORE = 1000;
const MAX_SERIES_PER_METRIC = 20;
/** Resource attributes that identify one emitter of a metric, most specific name first. */
const INSTANCE_KEYS = ["k8s.pod.name", "service.instance.id", "host.name"];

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
 *
 * Metrics are checked as one series per service and data-point attribute set:
 * the series of a service's pods are averaged (gauges) or summed (counters).
 * Each metric anomaly says so in its signal (`aggregation`, `seriesCount`).
 */
export async function findAnomalies(
  backend: TelemetryBackend,
  opts: AnomalyOptions,
): Promise<Anomaly[]> {
  const stepSeconds = opts.stepSeconds ?? 60;
  const stepMs = stepSeconds * 1000;
  const full: TimeRange = { start: opts.baseline.start, end: opts.incident.end };
  const results: Detected[] = [];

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
    results.push(
      ...detect(latency, opts, stepMs, { type: "latency_p95", ...where }, (v) => round(v, 1)),
      ...detect(errors, opts, stepMs, { type: "error_rate", ...where }, (v) => round(v, 4)),
      ...detect(throughput, opts, stepMs, { type: "throughput", ...where }, (v) => round(v, 1)),
    );
  }

  if (opts.includeMetrics !== false) {
    for (const d of await backend.metricCatalog({})) {
      if (opts.services && !opts.services.includes(d.service)) continue;
      const aggregation = d.kind === "sum" ? "sum" : "avg";
      const series = await backend.metricSeries({
        name: d.name,
        service: d.service,
        range: full,
        stepSeconds,
        aggregation,
        groupBy: d.attributeKeys,
      });
      for (const ms of series.slice(0, MAX_SERIES_PER_METRIC)) {
        const signal: AnomalySignal = {
          type: "metric",
          service: d.service,
          metric: d.name,
          unit: d.unit,
          attributes: ms.group,
          aggregation,
          seriesCount: 1,
        };
        for (const found of detect(ms.points, opts, stepMs, signal, (v) => round(v, 3))) {
          results.push({ ...found, descriptor: d });
        }
      }
    }
  }

  const top = results
    .sort((a, b) => b.anomaly.score - a.anomaly.score || a.anomaly.onset - b.anomaly.onset)
    .slice(0, opts.limit ?? 20);
  // Only the rows that are returned are worth another query each.
  for (const { anomaly, peakTime, descriptor } of top) {
    if (anomaly.signal.type !== "metric" || !descriptor) continue;
    const bucket = { start: peakTime, end: peakTime + stepMs };
    anomaly.signal = {
      ...anomaly.signal,
      ...(await combinedSeries(
        backend,
        descriptor,
        anomaly.signal.attributes,
        bucket,
        stepSeconds,
      )),
    };
  }
  return top.map((x) => x.anomaly);
}

/**
 * How many series of the metric (one per emitting resource) one bucket of a
 * checked series combines, and the instance key that tells them apart.
 */
async function combinedSeries(
  backend: TelemetryBackend,
  d: MetricDescriptor,
  attributes: Attributes,
  bucket: TimeRange,
  stepSeconds: number,
): Promise<{ seriesCount: number; seriesKey?: string }> {
  const split = await backend.metricSeries({
    name: d.name,
    service: d.service,
    range: bucket,
    stepSeconds,
    aggregation: "max",
    groupBy: [...new Set([...d.attributeKeys, ...d.resourceKeys])],
  });
  const combined = split.filter((s) => d.attributeKeys.every((k) => s.group[k] === attributes[k]));
  if (combined.length < 2) return { seriesCount: 1 };
  const seriesKey = INSTANCE_KEYS.find((k) => {
    const values = combined.map((s) => s.group[k]);
    return values.every(Boolean) && new Set(values).size === values.length;
  });
  return seriesKey ? { seriesCount: combined.length, seriesKey } : { seriesCount: combined.length };
}

function detect(
  points: { time: number; value: number }[],
  opts: AnomalyOptions,
  stepMs: number,
  signal: AnomalySignal,
  fmt: (v: number) => number,
): Detected[] {
  const detector = DETECTORS[signal.type];
  // A bucket that reaches past the end of the window holds only part of a step of data. Counted
  // as a whole bucket it reads as a drop in traffic (or in a counter), so it is left out.
  const whole = points.filter((p) => p.time + stepMs <= opts.incident.end);
  // Baseline buckets are those that start inside the baseline window, incident buckets those
  // that start inside the incident window.
  const base = whole
    .filter((p) => p.time >= opts.baseline.start && p.time < opts.baseline.end)
    .map((p) => p.value);
  const incident = whole.filter((p) => p.time >= opts.incident.start);
  if (base.length < 5 || incident.length === 0) return [];

  const m = median(base);
  const scale = Math.max(...whole.map((p) => Math.abs(p.value)));
  const spread = Math.max(mad(base), detector.spreadFloor(m, scale));
  const out: Detected[] = [];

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

    // Reported: a deviation with an anomalous bucket followed by another (sustained), or one
    // that is anomalous in the window's last bucket. Isolated blips that are over by the end of
    // the window are ignored.
    // Onset: the first sustained anomalous bucket.
    let onsetIndex = flags.findIndex((flagged, i) => flagged && flags[i + 1] === true);
    if (onsetIndex < 0 && flags.at(-1) === true) {
      // No two anomalous buckets are adjacent. The last bucket is the onset of a deviation that
      // has only just begun, but not of an intermittent one (an error rate that crosses the
      // threshold every few minutes), which began at its first anomalous bucket. What tells them
      // apart is whether the signal stayed outside its baseline range in between: the onset is
      // the first anomalous bucket from which at least half the buckets, up to the end of the
      // window, do. An earlier blip followed by a return to the baseline does not qualify, so
      // the first anomalous bucket of the window is not simply taken: in a window that ends soon
      // after a fault begins, that bucket is usually an unrelated blip from before the fault.
      const limit = sign * Math.max(...base.map((v) => sign * v));
      let beyondFromHere = 0;
      onsetIndex = flags.length - 1;
      for (let i = flags.length - 1; i >= 0; i--) {
        if (sign * (incident[i]!.value - limit) > 0) beyondFromHere++;
        if (flags[i] && 2 * beyondFromHere >= flags.length - i) onsetIndex = i;
      }
    }
    if (onsetIndex < 0) continue;

    const peakPoint = incident.reduce((best, p) => (sign * p.value > sign * best.value ? p : best));
    const score = Math.min(MAX_SCORE, (sign * (peakPoint.value - m)) / spread);
    out.push({
      anomaly: {
        signal,
        direction,
        baseline: fmt(m),
        peak: fmt(peakPoint.value),
        relativeChange: m === 0 ? null : round((peakPoint.value - m) / Math.abs(m), 3),
        score: round(score, 1),
        onset: incident[onsetIndex]!.time,
        anomalousBuckets,
      },
      peakTime: peakPoint.time,
    });
  }
  return out;
}
