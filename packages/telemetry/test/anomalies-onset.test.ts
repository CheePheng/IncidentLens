import { describe, expect, it } from "vitest";
import {
  type Anomaly,
  findAnomalies,
  MemoryTelemetryBackend,
  type MetricPoint,
  type Span,
  type TelemetryDataset,
} from "../src/index.js";
import { MIN, span, T0 } from "./fixtures.js";

/** One hour of data: the first half is the baseline, the second half is checked. */
const BASELINE = { start: T0, end: T0 + 30 * MIN };
const INCIDENT = { start: T0 + 30 * MIN, end: T0 + 60 * MIN };
const minute = (m: number) => T0 + m * MIN;

function dataset(spans: Span[], metrics: MetricPoint[] = []): TelemetryDataset {
  return {
    environment: "x",
    coverage: { start: T0, end: T0 + 60 * MIN },
    spans,
    logs: [],
    metrics,
    changes: [],
  };
}

/** `count` server spans spread over one minute, the first `errors` of them failing. */
function requests(m: number, count: number, o: { errors?: number; duration?: number } = {}) {
  return Array.from({ length: count }, (_, i) =>
    span({
      traceId: `${m}-${i}`.padStart(32, "0"),
      service: "api",
      name: "GET /x",
      kind: "server",
      start: minute(m) + Math.floor((i * MIN) / count),
      duration: (o.duration ?? 50) + (i % 5),
      status: i < (o.errors ?? 0) ? "error" : "unset",
    }),
  );
}

const run = (data: TelemetryDataset, incident = INCIDENT) =>
  findAnomalies(new MemoryTelemetryBackend(data), {
    baseline: BASELINE,
    incident,
    groupBy: "service",
  });

const only = (all: Anomaly[], type: Anomaly["signal"]["type"], direction = "up") =>
  all.filter((a) => a.signal.type === type && a.direction === direction);

describe("onset of a deviation whose anomalous buckets are never adjacent", () => {
  it("is the first anomalous bucket of an intermittent deviation, not the window's last bucket", async () => {
    // Errors from minute 45 on: 6% in minutes 45, 48, 51, 57 and 59 (anomalous), 2% or none in
    // the others. None before. No two anomalous minutes are adjacent.
    const errors: Record<number, number> = {
      45: 3,
      46: 1,
      47: 1,
      48: 3,
      49: 1,
      51: 3,
      52: 1,
      53: 1,
      55: 1,
      56: 1,
      57: 3,
      58: 1,
      59: 3,
    };
    const spans = Array.from({ length: 60 }, (_, m) =>
      requests(m, 50, { errors: errors[m] ?? 0 }),
    ).flat();
    const [row, ...rest] = only(await run(dataset(spans)), "error_rate");
    expect(rest).toEqual([]);
    expect(row!.anomalousBuckets).toBe(5);
    expect(row!.onset).toBe(minute(45));
  });

  it("is the first anomalous bucket of a level shift that crosses the threshold only now and then", async () => {
    // A gauge around 3 that moves to about 5 at minute 45 and peaks at 7.5 in minutes 45 and 59.
    const value = (m: number) => {
      if (m < 45) return 3 + (m % 3 === 0 ? 0.5 : m % 3 === 1 ? -0.5 : 0);
      return m === 45 || m === 59 ? 7.5 : 5 + (m % 2 === 0 ? 0.5 : -0.5);
    };
    const metrics: MetricPoint[] = Array.from({ length: 60 }, (_, m) => ({
      name: "pool.used",
      service: "api",
      time: minute(m) + 15_000,
      value: value(m),
      kind: "gauge" as const,
      unit: "{connection}",
      attributes: {},
      resource: { "service.name": "api" },
    }));
    const [row, ...rest] = only(await run(dataset(requests(0, 1), metrics)), "metric");
    expect(rest).toEqual([]);
    expect(row!.anomalousBuckets).toBe(2);
    expect(row!.onset).toBe(minute(45));
  });

  it("stays the last bucket when an earlier blip was followed by a return to the baseline", async () => {
    // Latency jumps in minute 33, is back to normal for 25 minutes, and jumps again in the
    // window's last minute: the deviation that is still there began in the last minute.
    const spans = Array.from({ length: 60 }, (_, m) =>
      requests(m, 10, { duration: m === 33 || m === 59 ? 250 : 50 }),
    ).flat();
    const [row, ...rest] = only(await run(dataset(spans)), "latency_p95");
    expect(rest).toEqual([]);
    expect(row!.anomalousBuckets).toBe(2);
    expect(row!.onset).toBe(minute(59));
  });

  it("stays the last bucket when that is the only anomalous one", async () => {
    const spans = Array.from({ length: 60 }, (_, m) =>
      requests(m, 10, { duration: m === 59 ? 250 : 50 }),
    ).flat();
    const [row] = only(await run(dataset(spans)), "latency_p95");
    expect(row!.anomalousBuckets).toBe(1);
    expect(row!.onset).toBe(minute(59));
  });

  it("still ignores isolated blips that are over by the end of the window", async () => {
    const spans = Array.from({ length: 60 }, (_, m) =>
      requests(m, 10, { duration: m === 40 || m === 50 ? 250 : 50 }),
    ).flat();
    expect(only(await run(dataset(spans)), "latency_p95")).toEqual([]);
  });

  it("is still the first of two adjacent anomalous buckets when there is such a pair", async () => {
    const spans = Array.from({ length: 60 }, (_, m) =>
      requests(m, 10, { duration: m === 40 || m >= 50 ? 250 : 50 }),
    ).flat();
    const [row] = only(await run(dataset(spans)), "latency_p95");
    expect(row!.anomalousBuckets).toBe(11);
    expect(row!.onset).toBe(minute(50));
  });
});

describe("a window that ends inside a bucket", () => {
  const steady = () => Array.from({ length: 60 }, (_, m) => requests(m, 10)).flat();

  it("does not read the half-filled last bucket as a drop in traffic", async () => {
    // The window ends 30 seconds into minute 59, so that bucket holds 5 requests, not 10.
    const all = await run(dataset(steady()), { start: T0 + 30 * MIN, end: T0 + 59.5 * MIN });
    expect(only(all, "throughput", "down")).toEqual([]);
    expect(all).toEqual([]);
  });

  it("does not read it as a drop in a counter either", async () => {
    // Two points a minute, 100 each: the last bucket of a window ending at :30 holds one.
    const metrics: MetricPoint[] = Array.from({ length: 120 }, (_, i) => ({
      name: "requests.served",
      service: "api",
      time: T0 + i * 30_000 + 5000,
      value: 100,
      kind: "sum" as const,
      unit: "{request}",
      attributes: {},
      resource: { "service.name": "api" },
    }));
    const all = await run(dataset(requests(0, 1), metrics), {
      start: T0 + 30 * MIN,
      end: T0 + 59.5 * MIN,
    });
    expect(only(all, "metric", "down")).toEqual([]);
  });

  it("still checks every whole bucket of the window", async () => {
    // Traffic really halves from minute 50: found, with the partial bucket left out of the count.
    const spans = Array.from({ length: 60 }, (_, m) => requests(m, m >= 50 ? 5 : 10)).flat();
    const [row] = only(
      await run(dataset(spans), { start: T0 + 30 * MIN, end: T0 + 59.5 * MIN }),
      "throughput",
      "down",
    );
    expect(row!.onset).toBe(minute(50));
    expect(row!.anomalousBuckets).toBe(9); // minutes 50 to 58
  });
});

describe("metric anomalies say which series they combine", () => {
  const pod = (name: string) => ({ "service.name": "api", "k8s.pod.name": name });
  /** A gauge per pod, 0.2 everywhere until `hot` goes to 0.95 at minute 40. */
  const cpu = (pods: (m: number) => string[], hot: string): MetricPoint[] =>
    Array.from({ length: 60 }, (_, m) =>
      pods(m).map((name) => ({
        name: "cpu.utilization",
        service: "api",
        time: minute(m) + 15_000,
        value: name === hot && m >= 40 ? 0.95 : 0.2,
        kind: "gauge" as const,
        unit: "1",
        attributes: {},
        resource: pod(name),
      })),
    ).flat();
  const metricRows = async (metrics: MetricPoint[]) =>
    only(await run(dataset(requests(0, 1), metrics)), "metric");

  it("a gauge reported by three pods is their average, and the row says so", async () => {
    const [row, ...rest] = await metricRows(cpu(() => ["api-a", "api-b", "api-c"], "api-c"));
    expect(rest).toEqual([]);
    expect(row!.signal).toEqual({
      type: "metric",
      service: "api",
      metric: "cpu.utilization",
      unit: "1",
      attributes: {},
      aggregation: "avg",
      seriesCount: 3,
      seriesKey: "k8s.pod.name",
    });
    // The numbers are the average over the pods: one pod at 0.95 moves it from 0.2 to 0.45.
    expect(row!.baseline).toBe(0.2);
    expect(row!.peak).toBe(0.45);
    expect(row!.onset).toBe(minute(40));
  });

  it("counts the pods of the peak bucket, not every pod seen in the window", async () => {
    // A rollout at minute 35 replaces all three pods: six names in the window, three at a time.
    const pods = (m: number) =>
      m < 35 ? ["api-a", "api-b", "api-c"] : ["api-d", "api-e", "api-f"];
    const [row] = await metricRows(cpu(pods, "api-f"));
    expect(row!.signal).toMatchObject({ aggregation: "avg", seriesCount: 3 });
  });

  it("a metric with one source combines nothing, and a counter is a sum", async () => {
    const metrics: MetricPoint[] = Array.from({ length: 60 }, (_, m) => ({
      name: "evicted",
      service: "cache",
      time: minute(m) + 15_000,
      value: m >= 40 ? 2000 : 0,
      kind: "sum" as const,
      unit: "{key}",
      attributes: {},
      resource: { "service.name": "cache" },
    }));
    const [row] = await metricRows(metrics);
    expect(row!.signal).toEqual({
      type: "metric",
      service: "cache",
      metric: "evicted",
      unit: "{key}",
      attributes: {},
      aggregation: "sum",
      seriesCount: 1,
    });
  });

  it("matches the series by its data-point attributes", async () => {
    // Two pods, two connection states: each row combines the two pods, not all four series.
    const metrics: MetricPoint[] = Array.from({ length: 60 }, (_, m) =>
      ["api-a", "api-b"].flatMap((name) =>
        ["used", "idle"].map((state) => ({
          name: "connections",
          service: "api",
          time: minute(m) + 15_000,
          value: state === "used" ? (m >= 40 ? 30 : 4) : m >= 40 ? 0 : 26,
          kind: "gauge" as const,
          unit: "{connection}",
          attributes: { state },
          resource: pod(name),
        })),
      ),
    ).flat();
    const rows = await metricRows(metrics);
    const down = only(await run(dataset(requests(0, 1), metrics)), "metric", "down");
    expect(rows.map((r) => r.signal)).toEqual([
      expect.objectContaining({ attributes: { state: "used" }, seriesCount: 2 }),
    ]);
    expect(down.map((r) => r.signal)).toEqual([
      expect.objectContaining({ attributes: { state: "idle" }, seriesCount: 2 }),
    ]);
  });
});
