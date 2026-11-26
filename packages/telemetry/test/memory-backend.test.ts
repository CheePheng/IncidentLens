import { beforeEach, describe, expect, it } from "vitest";
import { MemoryTelemetryBackend } from "../src/index.js";
import { fixtureDataset, MIN, T0 } from "./fixtures.js";

const range = { start: T0 - 5 * MIN, end: T0 + 5 * MIN };

describe("MemoryTelemetryBackend", () => {
  let backend: MemoryTelemetryBackend;
  beforeEach(() => {
    backend = new MemoryTelemetryBackend(fixtureDataset());
  });

  it("describes the environment", async () => {
    const d = await backend.describe();
    expect(d).toEqual({
      environment: "test-env",
      backend: "memory",
      coverage: range,
      services: ["api", "frontend", "worker"],
    });
  });

  it("computes RED stats over server and consumer spans only", async () => {
    const stats = await backend.requestStats({ range, groupBy: "service" });
    expect(stats.map((s) => [s.service, s.count, s.errors])).toEqual([
      ["api", 3, 1],
      ["frontend", 3, 0],
      ["worker", 1, 0],
    ]);
    const api = stats.find((s) => s.service === "api")!;
    // Nearest-rank percentiles over [20, 40, 100].
    expect([api.p50, api.p95, api.p99]).toEqual([40, 100, 100]);
  });

  it("groups stats by operation and filters by service", async () => {
    const stats = await backend.requestStats({ range, groupBy: "operation", services: ["api"] });
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ service: "api", operation: "GET /api", count: 3 });
  });

  it("buckets request series and keeps empty buckets", async () => {
    const [api] = await backend.requestSeries({
      range: { start: T0, end: T0 + 3 * MIN },
      stepSeconds: 60,
      services: ["api"],
    });
    expect(api!.operation).toBeUndefined();
    expect(api!.buckets.map((b) => [b.time, b.count, b.errors])).toEqual([
      [T0, 2, 1],
      [T0 + MIN, 1, 0],
      [T0 + 2 * MIN, 0, 0],
    ]);
  });

  it("splits request series by operation when asked", async () => {
    const series = await backend.requestSeries({
      range: { start: T0, end: T0 + 2 * MIN },
      stepSeconds: 60,
      groupBy: "operation",
    });
    expect(series.map((s) => `${s.service} ${s.operation}`)).toEqual([
      "api GET /api",
      "frontend GET /",
      "worker orders process",
    ]);
  });

  it("derives dependencies from instrumented children, attributes and messaging", async () => {
    const deps = await backend.dependencies({ range });
    expect(deps.map((d) => [d.caller, d.callee, d.calleeType, d.calls, d.errors])).toEqual([
      ["api", "items-db", "database", 3, 0],
      ["api", "orders", "messaging", 1, 0],
      ["api", "pay.example", "external", 1, 1],
      ["frontend", "api", "service", 3, 1],
      ["orders", "worker", "service", 1, 0],
    ]);
  });

  it("separates data-point attribute keys from resource keys in the metric catalog", async () => {
    const [d] = await backend.metricCatalog({ service: "api" });
    expect(d).toEqual({
      name: "db.client.connection.count",
      service: "api",
      kind: "gauge",
      unit: "{connection}",
      attributeKeys: ["db.client.connection.state"],
      resourceKeys: ["k8s.pod.name", "service.name"],
    });
    expect(await backend.metricCatalog({ service: "nope" })).toEqual([]);
  });

  it("aggregates metric series per group and bucket", async () => {
    const r = { start: T0, end: T0 + 2 * MIN };
    const [all] = await backend.metricSeries({
      name: "db.client.connection.count",
      range: r,
      stepSeconds: 60,
      aggregation: "sum",
    });
    expect(all!.points).toEqual([
      { time: T0, value: 30 },
      { time: T0 + MIN, value: 18 },
    ]);
    const byState = await backend.metricSeries({
      name: "db.client.connection.count",
      range: r,
      stepSeconds: 60,
      aggregation: "max",
      groupBy: ["db.client.connection.state"],
    });
    expect(byState.map((s) => [s.group, s.points.map((p) => p.value)])).toEqual([
      [{ "db.client.connection.state": "idle" }, [20]],
      [{ "db.client.connection.state": "used" }, [6, 10]],
    ]);
    // Resource attributes can be used to group too.
    const byPod = await backend.metricSeries({
      name: "db.client.connection.count",
      range: r,
      stepSeconds: 60,
      aggregation: "avg",
      groupBy: ["k8s.pod.name"],
    });
    expect(byPod.map((s) => s.group["k8s.pod.name"])).toEqual(["api-pod-a", "api-pod-b"]);
    expect(byPod[0]!.points[0]!.value).toBe(12);
  });

  it("searches logs by severity, substring, trace and reports truncation", async () => {
    const errors = await backend.searchLogs({ range, minSeverity: "WARN", limit: 10 });
    expect(errors.items.map((l) => l.severity)).toEqual(["ERROR", "WARN", "ERROR"]);
    expect(errors.truncated).toBe(false);

    const retry = await backend.searchLogs({ range, contains: "retrying", limit: 10 });
    expect(retry.items).toHaveLength(1);

    const byTrace = await backend.searchLogs({ range, traceId: "b".repeat(32), limit: 1 });
    expect(byTrace.items).toHaveLength(1);
    expect(byTrace.truncated).toBe(true);
  });

  it("groups logs into templates ordered by severity then count", async () => {
    const patterns = await backend.logPatterns({ range, limit: 10 });
    expect(patterns.items[0]).toMatchObject({
      service: "api",
      severity: "ERROR",
      template: "Payment failed for order <id>: HTTP <num>",
      count: 2,
      firstSeen: T0 + 2050,
      lastSeen: T0 + MIN + 2050,
    });
    expect(patterns.items.map((p) => p.severity)).toEqual(["ERROR", "WARN", "INFO", "INFO"]);
  });

  it("filters spans and orders by duration", async () => {
    const slow = await backend.searchSpans({
      range,
      service: "api",
      kinds: ["server"],
      limit: 2,
      orderBy: "duration_desc",
    });
    expect(slow.items.map((s) => s.duration)).toEqual([100, 40]);
    expect(slow.truncated).toBe(true);

    const byResource = await backend.searchSpans({
      range,
      attributes: { "service.version": "2.0.0" },
      limit: 10,
      orderBy: "time_asc",
    });
    expect(byResource.items).toHaveLength(1);
    expect(byResource.items[0]!.status).toBe("error");

    const errors = await backend.searchSpans({
      range,
      status: "error",
      minDuration: 10,
      limit: 10,
      orderBy: "time_asc",
    });
    expect(errors.items.map((s) => s.name)).toEqual(["GET /api", "GET /api"]);
  });

  it("returns whole traces and empty results for unknown ids", async () => {
    const trace = await backend.getTrace("b".repeat(32), 100);
    expect(trace.items).toHaveLength(5);
    expect(trace.truncated).toBe(false);
    expect((await backend.getTrace("0".repeat(32), 100)).items).toEqual([]);
    expect((await backend.getTrace("b".repeat(32), 2)).truncated).toBe(true);
  });

  it("lists changes in range with service and type filters", async () => {
    expect((await backend.listChanges({ range })).map((c) => c.id)).toEqual(["chg-1", "chg-2"]);
    expect((await backend.listChanges({ range, service: "api" })).map((c) => c.id)).toEqual([
      "chg-1",
    ]);
    expect(
      (await backend.listChanges({ range, types: ["feature_flag"] })).map((c) => c.id),
    ).toEqual(["chg-2"]);
    expect(await backend.listChanges({ range: { start: T0 + MIN, end: T0 + 2 * MIN } })).toEqual(
      [],
    );
  });

  it("treats range ends as exclusive", async () => {
    // Trace A starts at T0+1000 (included); trace B's root starts exactly at T0+2000 (excluded).
    const r = { start: T0 + 1000, end: T0 + 2000 };
    const stats = await backend.requestStats({ range: r, groupBy: "service" });
    expect(stats.map((s) => [s.service, s.count])).toEqual([
      ["api", 1],
      ["frontend", 1],
    ]);
  });
});
