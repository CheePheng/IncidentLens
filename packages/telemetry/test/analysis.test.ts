import { describe, expect, it } from "vitest";
import {
  type Anomaly,
  compareAttributes,
  findAnomalies,
  isTransientError,
  logTemplate,
  MemoryTelemetryBackend,
  type MetricPoint,
  percentiles,
  type Span,
  summarizeTrace,
  type TelemetryDataset,
  withFaultInjection,
} from "../src/index.js";
import { fixtureDataset, MIN, span, T0 } from "./fixtures.js";

describe("percentiles", () => {
  it("uses nearest rank and handles empty input", () => {
    expect(percentiles([5, 1, 3, 2, 4], [50, 95, 100])).toEqual([3, 5, 5]);
    expect(percentiles([], [50])).toEqual([0]);
  });
});

describe("logTemplate", () => {
  it("replaces variable tokens", () => {
    expect(logTemplate("user 42 from 10.1.2.3:8080 took 15ms (req-9a8b7c)")).toBe(
      "user <num> from <ip> took <num> (<id>)",
    );
    expect(
      logTemplate("trace 4bf92f3577b34da6a3ce929d0e0e4736 id 123e4567-e89b-12d3-a456-426614174000"),
    ).toBe("trace <hex> id <uuid>");
  });

  it("truncates long templates", () => {
    expect(logTemplate("x".repeat(400))).toHaveLength(301);
  });
});

describe("compareAttributes", () => {
  const mk = (version: string, zone: string, i: number): Span =>
    span({
      traceId: `${i}`.padStart(32, "0"),
      service: "svc",
      name: "op",
      kind: "server",
      start: T0 + i,
      duration: 1,
      resource: {
        "service.version": version,
        "cloud.availability_zone": zone,
        "k8s.pod.name": `p${i % 3}`,
      },
      attributes: { "order.id": `ord_${i}` },
    });

  it("ranks the attribute that separates the cohorts first and ignores per-request ids", () => {
    const target = Array.from({ length: 20 }, (_, i) => mk("2.0", i % 2 ? "a" : "b", i));
    const baseline = Array.from({ length: 40 }, (_, i) => mk("1.0", i % 2 ? "a" : "b", 100 + i));
    const result = compareAttributes(target, baseline);
    expect(result[0]!.key).toBe("service.version");
    expect(result[0]!.score).toBe(1);
    expect(result[0]!.values[0]).toMatchObject({ value: "2.0", targetShare: 1, baselineShare: 0 });
    expect(result.map((r) => r.key)).not.toContain("order.id");
    expect(result.map((r) => r.key)).not.toContain("cloud.availability_zone");
  });

  it("returns nothing for an empty target", () => {
    expect(compareAttributes([], [mk("1", "a", 1)])).toEqual([]);
  });
});

describe("summarizeTrace", () => {
  it("collapses repeated leaf siblings and marks the critical path", () => {
    const traceId = "f".repeat(32);
    const root = span({
      traceId,
      service: "inv",
      name: "POST /reserve",
      kind: "server",
      start: 0,
      duration: 100,
    });
    const queries = Array.from({ length: 5 }, (_, i) =>
      span({
        traceId,
        parentSpanId: root.spanId,
        service: "inv",
        name: "SELECT reservations",
        kind: "client",
        start: 1 + i * 10,
        duration: 8,
        attributes: { "db.system": "postgresql" },
      }),
    );
    const update = span({
      traceId,
      parentSpanId: root.spanId,
      service: "inv",
      name: "UPDATE inventory",
      kind: "client",
      start: 60,
      duration: 30,
    });
    const s = summarizeTrace(traceId, [update, ...queries, root])!;
    expect(s.rootOperation).toBe("POST /reserve");
    expect(s.spanCount).toBe(7);
    expect(s.nodes.map((n) => [n.name, n.repeat, n.depth])).toEqual([
      ["POST /reserve", 1, 0],
      ["SELECT reservations", 5, 1],
      ["UPDATE inventory", 1, 1],
    ]);
    expect(s.nodes.find((n) => n.name === "UPDATE inventory")!.onCriticalPath).toBe(true);
    // Children cover five disjoint 8 ms queries plus 30 ms of update → 70 ms; self time 30 ms.
    expect(s.nodes[0]!.selfTime).toBe(30);
  });

  it("returns null for an empty trace and truncates large ones", () => {
    expect(summarizeTrace("x", [])).toBeNull();
    const traceId = "1".repeat(32);
    const root = span({
      traceId,
      service: "a",
      name: "root",
      kind: "server",
      start: 0,
      duration: 10,
    });
    const kids = Array.from({ length: 10 }, (_, i) =>
      span({
        traceId,
        parentSpanId: root.spanId,
        service: "a",
        name: `op${i}`,
        kind: "internal",
        start: i,
        duration: 1,
      }),
    );
    const s = summarizeTrace(traceId, [root, ...kids], 4)!;
    expect(s.nodes).toHaveLength(4);
    expect(s.truncated).toBe(true);
  });
});

describe("findAnomalies", () => {
  /** One server span per 6 s for an hour; latency jumps ×5 and a counter starts moving at minute 40. */
  function dataset(): TelemetryDataset {
    const spans: Span[] = [];
    const metrics: MetricPoint[] = [];
    for (let t = 0; t < 60 * MIN; t += 6000) {
      const minute = Math.floor(t / MIN);
      const jitter = ((t / 6000) % 7) - 3;
      spans.push(
        span({
          traceId: t.toString(16).padStart(32, "0"),
          service: "api",
          name: "GET /x",
          kind: "server",
          start: T0 + t,
          duration: (minute >= 40 ? 250 : 50) + jitter,
        }),
      );
    }
    for (let m = 0; m < 60; m++) {
      const base = { service: "cache", kind: "sum" as const, unit: "{key}", resource: {} };
      metrics.push({
        ...base,
        name: "evicted",
        time: T0 + m * MIN + 15_000,
        value: m >= 40 ? 2000 : 0,
        attributes: {},
      });
      metrics.push({
        ...base,
        name: "conn",
        kind: "sum",
        time: T0 + m * MIN + 15_000,
        value: 10,
        attributes: { state: "idle" },
      });
    }
    return {
      environment: "x",
      coverage: { start: T0, end: T0 + 60 * MIN },
      spans,
      logs: [],
      metrics,
      changes: [],
    };
  }

  const run = () =>
    findAnomalies(new MemoryTelemetryBackend(dataset()), {
      baseline: { start: T0, end: T0 + 30 * MIN },
      incident: { start: T0 + 30 * MIN, end: T0 + 60 * MIN },
    });

  it("detects a latency step with the right onset, per operation", async () => {
    const latency = (await run()).find((a) => a.signal.type === "latency_p95")!;
    expect(latency.signal).toEqual({ type: "latency_p95", service: "api", operation: "GET /x" });
    expect(latency.onset).toBe(T0 + 40 * MIN);
    expect(latency.anomalousBuckets).toBe(20);
    expect(latency.peak).toBeGreaterThan(240);
  });

  it("bounds scores and reports a null relative change on zero baselines", async () => {
    const evicted = (await run()).find(
      (a): a is Anomaly => a.signal.type === "metric" && a.signal.metric === "evicted",
    )!;
    expect(evicted.relativeChange).toBeNull();
    expect(evicted.score).toBeLessThanOrEqual(100);
    expect(evicted.signal).toMatchObject({ attributes: {} });
  });

  it("ignores flat series", async () => {
    const all = await run();
    expect(all.some((a) => a.signal.type === "metric" && a.signal.metric === "conn")).toBe(false);
  });
});

describe("withFaultInjection", () => {
  it("fails a deterministic fraction of calls with transient errors", async () => {
    const outcomes = async (seed: number) => {
      const b = withFaultInjection(new MemoryTelemetryBackend(fixtureDataset()), {
        failureRate: 0.5,
        seed,
      });
      const out: string[] = [];
      for (let i = 0; i < 40; i++) {
        try {
          await b.listChanges({ range: { start: 0, end: T0 + MIN } });
          out.push("ok");
        } catch (err) {
          expect(isTransientError(err)).toBe(true);
          out.push("fail");
        }
      }
      return out;
    };
    const a = await outcomes(7);
    expect(a).toEqual(await outcomes(7));
    const failures = a.filter((x) => x === "fail").length;
    expect(failures).toBeGreaterThan(8);
    expect(failures).toBeLessThan(32);
  });

  it("never fails describe()", async () => {
    const b = withFaultInjection(new MemoryTelemetryBackend(fixtureDataset()), {
      failureRate: 1,
      seed: 1,
    });
    await expect(b.describe()).resolves.toMatchObject({ environment: "test-env" });
    await expect(b.listChanges({ range: { start: 0, end: 1 } })).rejects.toThrow(/injected/);
  });
});
