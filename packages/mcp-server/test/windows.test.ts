/**
 * Time windows against the telemetry's coverage, and what find_anomalies says about its rows.
 * Every scenario's data covers the hour before "now" (45 minutes before the fault, 15 after), so a
 * window that reaches further back reaches before the data.
 */
import { generateScenario, listScenarios } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend, type TelemetryBackend } from "@incidentlens/telemetry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTool, parseTime, resolveWindow } from "../src/index.js";

const MIN = 60_000;
const IDS = listScenarios().map((s) => s.id);

const loaded = new Map<string, ReturnType<typeof load>>();
function load(id: string) {
  const g = generateScenario(id);
  const now = g.brief.now;
  return {
    g,
    backend: new MemoryTelemetryBackend(g.dataset) as TelemetryBackend,
    now,
    /** Fault onset. */
    t0: g.anchor,
    coverage: g.dataset.coverage,
    /** ISO time `minutes` (and `seconds`) from now; negative is earlier. */
    at: (minutes: number, seconds = 0) =>
      new Date(now + minutes * MIN + seconds * 1000).toISOString(),
  };
}
function scenario(id: string) {
  let s = loaded.get(id);
  if (!s) {
    s = load(id);
    loaded.set(id, s);
  }
  return s;
}

/** Runs a tool on a scenario and returns its result before it is serialized. */
async function call(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  backend?: TelemetryBackend,
): Promise<Record<string, any>> {
  const s = scenario(id);
  return getTool(name)!.execute(args, { backend: backend ?? s.backend, now: () => s.now });
}

const iso = (t: number) => new Date(t).toISOString();
const covers = (id: string) => {
  const { coverage } = scenario(id);
  return `Telemetry covers ${iso(coverage.start)} to ${iso(coverage.end)}.`;
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe("get_service_dependencies against the telemetry's coverage", () => {
  it("compares calls per minute when the start of the data cuts the previous window short", async () => {
    // The previous window of a 45-minute window holds 15 minutes of data. Raw counts read as
    // 425 calls against 167 on checkout-service → inventory-service while traffic is flat.
    const s = scenario("checkout-errors-timeouts");
    const data = await call("checkout-errors-timeouts", "get_service_dependencies", {
      service: "inventory-service",
      start: "now-45m",
    });
    expect(data.window).toEqual({ start: s.at(-45), end: s.at(0) });
    expect(data.previous_window).toEqual({ start: s.at(-60), end: s.at(-45) });
    expect(data.note).toBe(
      `The previous window was shortened to the telemetry's coverage (15 minutes against this window's 45), so call counts are given per minute: compare calls_per_min. ${covers("checkout-errors-timeouts")}`,
    );
    expect(data.edges.map((e: any) => `${e.caller} → ${e.callee}`)).toEqual([
      "checkout-service → inventory-service",
      "inventory-service → inventory-db",
    ]);
    for (const e of data.edges) {
      // No raw counts from windows of different lengths, on either side.
      expect(e).not.toHaveProperty("calls");
      expect(e.previous).not.toHaveProperty("calls");
      const ratio = e.calls_per_min / e.previous.calls_per_min;
      expect(ratio).toBeGreaterThan(0.7);
      expect(ratio).toBeLessThan(1.3);
      // Error rate and p95 need no scaling: the lock contention still shows.
      expect(e.p95_ms).toBeGreaterThan(10 * e.previous.p95_ms);
    }
    // Each side is its own count over its own minutes, to three significant digits:
    // 425 calls in 45 minutes are 9.44 a minute, 167 calls in 15 minutes are 11.1.
    const reserve = data.edges[0];
    const calls = async (startMinutes: number, endMinutes: number) =>
      (
        await s.backend.dependencies({
          range: { start: s.now + startMinutes * MIN, end: s.now + endMinutes * MIN },
        })
      ).find((e) => e.caller === "checkout-service" && e.callee === "inventory-service")!.calls;
    expect(reserve.calls_per_min).toBe(Number(((await calls(-45, 0)) / 45).toPrecision(3)));
    expect(reserve.previous.calls_per_min).toBe(
      Number(((await calls(-60, -45)) / 15).toPrecision(3)),
    );
    expect(reserve.calls_per_min).toBeGreaterThan(9);
    expect(reserve.calls_per_min).toBeLessThan(10);
  });

  it("keeps a real rise in calls visible when the previous window is cut short", async () => {
    // The N+1 query: inventory-service calls its database about seven times as often as before,
    // while the calls it receives stay flat. Raw counts read 472 against 138 on the flat edge.
    const data = await call("order-latency-slo", "get_service_dependencies", {
      service: "inventory-service",
      start: "now-45m",
    });
    const edge = (callee: string) => data.edges.find((e: any) => e.callee === callee);
    const flat = edge("inventory-service");
    expect(flat.calls_per_min / flat.previous.calls_per_min).toBeGreaterThan(0.7);
    expect(flat.calls_per_min / flat.previous.calls_per_min).toBeLessThan(1.4);
    const db = edge("inventory-db");
    expect(db.calls_per_min / db.previous.calls_per_min).toBeGreaterThan(5);
    // From 100 a minute the rate is a whole number (5,684 calls in 45 minutes are 126), below
    // that it has three significant digits (276 calls in 15 minutes are 18.4).
    expect(db.calls_per_min).toBeGreaterThan(100);
    expect(Number.isInteger(db.calls_per_min)).toBe(true);
    expect(db.previous.calls_per_min).toBeLessThan(25);
    expect(db.previous.calls_per_min).toBe(Number(db.previous.calls_per_min.toPrecision(3)));
  });

  for (const id of IDS) {
    it(`${id}: a previous window cut short shows no rise that is only missing data`, async () => {
      for (const start of ["now-40m", "now-45m", "now-55m"]) {
        const data = await call(id, "get_service_dependencies", { start });
        expect(data.note).toMatch(/^The previous window was shortened to the telemetry's coverage/);
        expect(Date.parse(data.previous_window.start)).toBe(scenario(id).coverage.start);
        const ratios = data.edges
          .filter((e: any) => e.previous)
          .map((e: any) => e.calls_per_min / e.previous.calls_per_min);
        expect(ratios.length).toBeGreaterThan(15);
        // Read as raw counts, the median was 1.7 to 3.4 times (and 9 to 15 times at 56 minutes).
        expect(median(ratios)).toBeGreaterThan(0.6);
        expect(median(ratios)).toBeLessThan(1.4);
      }
    });
  }

  it("says so when there is no telemetry before the window, and where a comparison can start", async () => {
    // The window Gemma used most: the whole hour of data.
    const s = scenario("checkout-latency");
    const data = await call("checkout-latency", "get_service_dependencies", {
      service: "checkout-service",
      start: iso(s.coverage.start),
      end: s.at(0),
    });
    expect(data.window).toEqual({ start: s.at(-60), end: s.at(0) });
    expect(data.previous_window).toBeNull();
    expect(data.note).toBe(
      `No telemetry before this window to compare with, so previous is null on every edge. For a full previous window with the same end, start at or after ${s.at(-30)}. ${covers("checkout-latency")}`,
    );
    expect(data.edges).toHaveLength(5);
    for (const e of data.edges) {
      expect(e.previous).toBeNull();
      expect(Number.isInteger(e.calls)).toBe(true);
    }
    // The start the note names does give a full comparison.
    const later = await call("checkout-latency", "get_service_dependencies", {
      service: "checkout-service",
      start: s.at(-30),
    });
    expect(later.note).toBeUndefined();
    expect(later.previous_window).toEqual({ start: s.at(-60), end: s.at(-30) });
    expect(later.edges.every((e: any) => e.previous !== null)).toBe(true);
  });

  it("does not compare with a few minutes of data", async () => {
    // Start four minutes into the data (Gemma's other window): as raw counts every checkout edge
    // read 525 calls against 34.
    const s = scenario("checkout-latency");
    const data = await call("checkout-latency", "get_service_dependencies", {
      service: "checkout-service",
      start: s.at(-56),
      end: s.at(4), // also past the end of the data
    });
    expect(data.window).toEqual({ start: s.at(-56), end: s.at(0) });
    expect(data.previous_window).toBeNull();
    expect(data.note).toBe(
      `Only 4 minutes of telemetry before this window, too little to compare with, so previous is null on every edge. For a full previous window with the same end, start at or after ${s.at(-30)}. ${covers("checkout-latency")}`,
    );
    expect(data.edges.every((e: any) => e.previous === null)).toBe(true);

    // Five minutes is enough to compare per minute.
    const five = await call("checkout-latency", "get_service_dependencies", {
      service: "checkout-service",
      start: s.at(-55),
    });
    expect(five.previous_window).toEqual({ start: s.at(-60), end: s.at(-55) });
    expect(five.note).toMatch(/\(5 minutes against this window's 55\)/);
    const edge = five.edges.find((e: any) => e.callee === "payment-service");
    expect(edge.calls_per_min / edge.previous.calls_per_min).toBeGreaterThan(0.7);
    expect(edge.calls_per_min / edge.previous.calls_per_min).toBeLessThan(1.4);
    expect(edge.p95_ms).toBeGreaterThan(5 * edge.previous.p95_ms);
  });

  it("leaves a comparison inside the data as it was: raw counts, no note", async () => {
    const s = scenario("checkout-error-rate");
    for (const [args, minutes] of [
      [{}, 15],
      [{ start: "now-30m" }, 30],
      [{ start: "now-3m" }, 3],
    ] as const) {
      const data = await call("checkout-error-rate", "get_service_dependencies", args);
      expect(Object.keys(data)).toEqual(["window", "previous_window", "edges", "truncated"]);
      expect(data.window).toEqual({ start: s.at(-minutes), end: s.at(0) });
      expect(data.previous_window).toEqual({ start: s.at(-2 * minutes), end: s.at(-minutes) });
      const [now, before] = await Promise.all([
        s.backend.dependencies({ range: { start: s.now - minutes * MIN, end: s.now } }),
        s.backend.dependencies({
          range: { start: s.now - 2 * minutes * MIN, end: s.now - minutes * MIN },
        }),
      ]);
      expect(data.edges.map((e: any) => e.calls)).toEqual(now.map((e) => e.calls));
      for (const e of data.edges) {
        expect(Object.keys(e)).toEqual([
          "caller",
          "callee",
          "callee_type",
          "calls",
          "error_rate",
          "p95_ms",
          "previous",
        ]);
        const p = before.find((x) => x.caller === e.caller && x.callee === e.callee);
        expect(e.previous?.calls).toBe(p?.calls);
      }
    }
  });

  it("clips a window that reaches past the data, so both windows hold the same minutes", async () => {
    // 20 minutes of data in a 34-minute window used to be compared with a full 34 minutes.
    const s = scenario("order-latency-slo");
    const past = await call("order-latency-slo", "get_service_dependencies", {
      start: s.at(-20),
      end: s.at(14),
    });
    const exact = await call("order-latency-slo", "get_service_dependencies", {
      start: s.at(-20),
      end: s.at(0),
    });
    expect(past.window).toEqual({ start: s.at(-20), end: s.at(0) });
    expect(past.previous_window).toEqual({ start: s.at(-40), end: s.at(-20) });
    expect(past).toEqual(exact);
    expect(past.note).toBeUndefined();
  });

  it("reports a window with no telemetry in it", async () => {
    const s = scenario("checkout-latency");
    const data = await call("checkout-latency", "get_service_dependencies", {
      start: s.at(-200),
      end: s.at(-100),
    });
    expect(data).toEqual({
      window: { start: s.at(-200), end: s.at(-100) },
      previous_window: null,
      note: `No telemetry in this window. ${covers("checkout-latency")}`,
      edges: [],
      truncated: false,
    });
  });

  it("does not clip when the backend reports no coverage", async () => {
    const s = scenario("checkout-latency");
    const noCoverage = new Proxy(s.backend, {
      get(target, prop, receiver) {
        if (prop === "describe") {
          return async () => ({ ...(await target.describe()), coverage: null });
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const data = await call(
      "checkout-latency",
      "get_service_dependencies",
      { service: "web-frontend", start: "now-45m" },
      noCoverage,
    );
    expect(data.previous_window).toEqual({ start: s.at(-90), end: s.at(-45) });
    expect(data.note).toBeUndefined();
    expect(data.edges[0]).toHaveProperty("calls");
  });
});

describe("list_services against the telemetry's coverage", () => {
  const rates = (data: Record<string, any>) =>
    Object.fromEntries(
      data.components
        .filter((c: any) => c.type === "service")
        .map((c: any) => [c.name, c.requests_per_min]),
    );

  it("divides request counts by the minutes that hold telemetry", async () => {
    // Two hours back from now is one hour of data: the rates were half those of the last hour
    // (payment-service read 4.9 requests a minute, against 9.7 over the hour).
    const s = scenario("checkout-error-rate");
    const hour = await call("checkout-error-rate", "list_services", { start: "now-1h" });
    const two = await call("checkout-error-rate", "list_services", { start: "now-2h" });
    const stats = await s.backend.requestStats({
      range: { start: s.now - 60 * MIN, end: s.now },
      groupBy: "service",
    });
    const payments = stats.find((x) => x.service === "payment-service")!;
    expect(rates(two)["payment-service"]).toBe(Math.round((payments.count / 60) * 10) / 10);
    expect(rates(two)["payment-service"]).toBeGreaterThan(8);
    expect(rates(two)).toEqual(rates(hour));
    expect(hour.note).toBeUndefined();
    expect(two.note).toBe(
      "Only 60 of this window's 120 minutes hold telemetry (see data_coverage); requests_per_min counts those minutes only.",
    );
    expect(two.window).toEqual({ start: s.at(-120), end: s.at(0) });
  });

  it("does the same for a window that ends after the data", async () => {
    const s = scenario("checkout-latency");
    const inside = await call("checkout-latency", "list_services", { start: s.at(-56) });
    const past = await call("checkout-latency", "list_services", {
      start: s.at(-56),
      end: s.at(4),
    });
    expect(rates(past)).toEqual(rates(inside));
    expect(past.note).toMatch(/^Only 56 of this window's 60 minutes hold telemetry/);
  });

  it("is unchanged inside the data, and says when the window holds no telemetry", async () => {
    const s = scenario("checkout-latency");
    const inside = await call("checkout-latency", "list_services", {});
    expect(Object.keys(inside)).toEqual([
      "environment",
      "backend",
      "now",
      "data_coverage",
      "window",
      "components",
    ]);
    const stats = await s.backend.requestStats({
      range: { start: s.now - 15 * MIN, end: s.now },
      groupBy: "service",
    });
    const web = stats.find((x) => x.service === "web-frontend")!;
    expect(rates(inside)["web-frontend"]).toBe(Math.round((web.count / 15) * 10) / 10);

    const before = await call("checkout-latency", "list_services", {
      start: s.at(-200),
      end: s.at(-100),
    });
    expect(before.note).toBe("No telemetry in this window (see data_coverage).");
  });
});

describe("find_anomalies notes", () => {
  for (const id of IDS) {
    it(`${id}: the overview's note says the baseline was shortened, not "the windows"`, async () => {
      const s = scenario(id);
      const data = await call(id, "find_anomalies", {
        start: s.at(-30),
        end: s.at(0),
        group_by: "service",
      });
      expect(data.window).toEqual({ start: s.at(-30), end: s.at(0) }); // as asked
      expect(data.baseline_window).toEqual({ start: s.at(-60), end: s.at(-30) });
      expect(data.note).toBe(
        `The baseline window was shortened to the telemetry's coverage (30 minutes instead of 60). ${covers(id)}`,
      );
    });
  }

  it("names the window to check when that is the one cut, and both when both are", async () => {
    const s = scenario("order-latency-slo");
    const checked = await call("order-latency-slo", "find_anomalies", {
      start: s.at(-10),
      end: s.at(10),
      baseline_start: s.at(-40),
    });
    expect(checked.window).toEqual({ start: s.at(-10), end: s.at(0) });
    expect(checked.note).toBe(
      `The window to check was shortened to the telemetry's coverage (10 minutes instead of 20). ${covers("order-latency-slo")}`,
    );

    const both = await call("order-latency-slo", "find_anomalies", {
      start: s.at(-30),
      end: s.at(5),
    });
    expect(both.note).toBe(
      `The window to check was shortened to the telemetry's coverage (30 minutes instead of 35). The baseline window was shortened to the telemetry's coverage (30 minutes instead of 60). ${covers("order-latency-slo")}`,
    );

    const neither = await call("order-latency-slo", "find_anomalies", {
      start: s.at(-10),
      baseline_start: s.at(-40),
    });
    expect(neither).not.toHaveProperty("note");
  });

  it("the 'under five buckets' note agrees with the result when the baseline ends inside a minute", async () => {
    const s = scenario("order-latency-slo");
    // 4.5 minutes of baseline are five buckets (the fifth starts inside it): anomalies are found,
    // so the note must not say the baseline was too short.
    const five = await call("order-latency-slo", "find_anomalies", {
      start: s.at(-56, 30),
      group_by: "service",
    });
    expect(five.baseline_window).toEqual({ start: s.at(-60), end: s.at(-56, 30) });
    expect(five.anomalies.length).toBeGreaterThan(0);
    expect(five.note).not.toMatch(/under five buckets/);
    expect(five.note).toMatch(/\(4\.5 minutes instead of 60\)/);

    // Four minutes are four buckets: nothing can be compared, and the note says why.
    const four = await call("order-latency-slo", "find_anomalies", {
      start: s.at(-56),
      group_by: "service",
    });
    expect(four.anomalies).toEqual([]);
    expect(four.note).toMatch(
      /\(4 minutes instead of 60\).* The baseline is under five buckets long, too short to compare with\.$/,
    );
  });
});

describe("find_anomalies and a window that ends inside a minute", () => {
  for (const id of IDS) {
    it(`${id}: the half-filled last minute is not a drop in throughput`, async () => {
      const s = scenario(id);
      const args = { start: s.at(-30), group_by: "service" };
      const partial = await call(id, "find_anomalies", { ...args, end: s.at(0, -30) });
      const whole = await call(id, "find_anomalies", { ...args, end: s.at(-1) });
      expect(
        partial.anomalies.filter((a: any) => a.signal === "throughput" && a.direction === "down"),
      ).toEqual(
        whole.anomalies.filter((a: any) => a.signal === "throughput" && a.direction === "down"),
      );
      // Only whole buckets are checked, so the result is that of the window ending a minute earlier.
      expect(partial.anomalies).toEqual(whole.anomalies);
      expect(partial.window).toEqual({ start: s.at(-30), end: s.at(0, -30) });
      expect(partial.note).toMatch(
        new RegExp(`Only whole 60-second buckets are checked: ${s.at(-30)} to ${s.at(-1)}\\.$`),
      );
      expect(whole.note).not.toMatch(/whole 60-second buckets/);
    });
  }

  it("says when the window holds no whole bucket", async () => {
    const s = scenario("order-latency-slo");
    const data = await call("order-latency-slo", "find_anomalies", {
      start: s.at(-1, 10),
      end: s.at(-1, 50),
    });
    expect(data.anomalies).toEqual([]);
    expect(data.note).toMatch(
      /The window to check holds no whole 60-second bucket, so nothing was checked\.$/,
    );
  });
});

describe("find_anomalies onsets in the overview", () => {
  // The overview a run starts with: the last 30 minutes, by service or by operation.
  const overview = (id: string, group_by: "service" | "operation" = "service") =>
    call(id, "find_anomalies", {
      start: scenario(id).at(-30),
      end: scenario(id).at(0),
      group_by,
    });
  const row = (data: Record<string, any>, match: Record<string, unknown>) =>
    data.anomalies.find((a: any) => Object.entries(match).every(([k, v]) => a[k] === v));

  it("dates intermittent errors from their first anomalous minute, not the window's last", async () => {
    // web-frontend errors are anomalous at 17:31, 17:34, 17:37, 17:43 and 17:45, never two
    // minutes in a row. The alert fired at 17:35; the onset used to read 17:45.
    const s = scenario("checkout-error-rate");
    const data = await overview("checkout-error-rate");
    const web = row(data, { signal: "error_rate", service: "web-frontend" });
    expect(web.anomalous_buckets).toBe(5);
    expect(web.onset).toBe(iso(s.t0));
    expect(Date.parse(web.onset)).toBeLessThan(s.g.brief.alert.firedAt);
    const gateway = row(data, { signal: "error_rate", service: "api-gateway" });
    expect(gateway.anomalous_buckets).toBe(3);
    expect(gateway.onset).toBe(iso(s.t0 + 3 * MIN));
  });

  it("dates a level shift that crosses the threshold twice from the first crossing", async () => {
    const s = scenario("order-latency-slo");
    const used = (await overview("order-latency-slo")).anomalies.find(
      (a: any) =>
        a.metric === "db.client.connection.count" &&
        a.attributes["db.client.connection.state"] === "used",
    );
    expect(used.anomalous_buckets).toBe(2);
    expect(used.onset).toBe(iso(s.t0));
  });

  it("dates that level shift the same way in the by-operation overview", async () => {
    // Metric rows do not depend on how request signals are grouped.
    const s = scenario("order-latency-slo");
    const used = (await overview("order-latency-slo", "operation")).anomalies.find(
      (a: any) =>
        a.metric === "db.client.connection.count" &&
        a.attributes["db.client.connection.state"] === "used",
    );
    expect(used).toMatchObject({ anomalous_buckets: 2, onset: iso(s.t0) });
  });

  for (const id of IDS) {
    it(`${id}: no by-service overview row with several anomalous minutes starts in the last one`, async () => {
      const s = scenario(id);
      const data = await overview(id);
      const lastMinute = s.at(-1);
      expect(
        data.anomalies.filter((a: any) => a.onset === lastMinute && a.anomalous_buckets > 1),
      ).toEqual([]);
    });

    it(`${id}: the overview still leads with a symptom of the fault, by service and by operation`, async () => {
      const s = scenario(id);
      for (const group_by of ["service", "operation"] as const) {
        const data = await overview(id, group_by);
        // The rows and their order are decided as before: by score, highest first.
        const scores = data.anomalies.map((a: any) => a.score);
        expect(scores).toEqual([...scores].sort((a, b) => b - a));
        // The top row is a symptom of the fault: it starts within three minutes of it.
        const top = Date.parse(data.anomalies[0].onset);
        expect(top).toBeGreaterThanOrEqual(s.t0);
        expect(top).toBeLessThanOrEqual(s.t0 + 3 * MIN);
      }
    });
  }

  it("keeps the last minute as the onset when the earlier anomalous minute was a passing blip", async () => {
    // A window ending a minute after the fault began: checkout-service's p95 was anomalous once
    // at 17:04, normal for 26 minutes, and jumps at 17:31. The jump is the onset.
    const s = scenario("checkout-error-rate");
    const data = await call("checkout-error-rate", "find_anomalies", {
      start: s.at(-44),
      end: s.at(-14),
      group_by: "service",
    });
    const p95 = row(data, { signal: "latency_p95", service: "checkout-service" });
    expect(p95.anomalous_buckets).toBe(2);
    expect(p95.onset).toBe(iso(s.t0));
  });
});

describe("find_anomalies metric rows", () => {
  it("say when they are an average over a service's pods", async () => {
    // One pod per service sits in the slowed zone; the row is the average of three.
    const s = scenario("api-latency-broad");
    const data = await call("api-latency-broad", "find_anomalies", {
      start: s.at(-30),
      end: s.at(0),
      group_by: "service",
    });
    const cpu = data.anomalies.filter((a: any) => a.metric === "k8s.pod.cpu.utilization");
    expect(cpu.map((a: any) => a.service)).toEqual([
      "api-gateway",
      "payment-service",
      "checkout-service",
      "web-frontend",
      "catalog-service",
    ]);
    for (const a of cpu) expect(a.aggregation).toBe("avg of 3 pods");
    expect(Object.keys(cpu[0])).toEqual([
      "signal",
      "service",
      "metric",
      "unit",
      "attributes",
      "aggregation",
      "direction",
      "baseline",
      "peak",
      "relative_change",
      "score",
      "onset",
      "anomalous_buckets",
    ]);
    // The numbers are the same averages as before, so the ranking is too.
    expect(cpu[0]).toMatchObject({ baseline: 0.179, peak: 0.445, score: 29.8 });
    // query_metrics by pod shows what the average hides.
    const pods = await call("api-latency-broad", "query_metrics", {
      metric: "k8s.pod.cpu.utilization",
      service: "api-gateway",
      start: s.at(-30),
      group_by: ["k8s.pod.name"],
    });
    expect(pods.series).toHaveLength(3);
    expect(pods.series.filter((x: any) => x.max > 0.6)).toHaveLength(1);
  });

  it("say nothing more for a metric with one source, or for request signals", async () => {
    const s = scenario("product-page-latency");
    const data = await call("product-page-latency", "find_anomalies", {
      start: s.at(-30),
      end: s.at(0),
      group_by: "service",
    });
    const evicted = data.anomalies.find((a: any) => a.metric === "redis.keys.evicted");
    expect(evicted.service).toBe("catalog-cache");
    expect(evicted).not.toHaveProperty("aggregation");
    const pool = data.anomalies.find(
      (a: any) => a.metric === "db.client.connection.pending_requests",
    );
    expect(pool.aggregation).toBe("avg of 3 pods");
    for (const a of data.anomalies.filter((x: any) => x.signal !== "metric")) {
      expect(a).not.toHaveProperty("aggregation");
    }
  });

  for (const id of IDS) {
    it(`${id}: the overview still fits in 4,000 characters, by service and by operation`, async () => {
      const s = scenario(id);
      for (const group_by of ["service", "operation"]) {
        const data = await call(id, "find_anomalies", {
          start: s.at(-30),
          end: s.at(0),
          group_by,
        });
        expect(JSON.stringify(data).length).toBeLessThanOrEqual(4000);
      }
    });
  }
});

describe("query_metrics default step", () => {
  const pending = (args: Record<string, unknown>) =>
    call("checkout-latency", "query_metrics", {
      metric: "db.client.connection.pending_requests",
      service: "payment-service",
      ...args,
    });

  it("is a minute for windows under an hour, so no bucket is empty", async () => {
    // Metrics arrive once a minute: 30- and 15-second buckets left half or more of the values null.
    for (const [start, buckets] of [
      ["now-30m", 30],
      ["now-15m", 15],
      ["now-5m", 5],
    ] as const) {
      const data = await pending({ start });
      expect(data.step_seconds).toBe(60);
      expect(data.series[0].values).toHaveLength(buckets);
      expect(data.series[0].values).not.toContain(null);
    }
  });

  it("is unchanged for an hour and longer, and an explicit step is still honoured", async () => {
    expect((await pending({})).step_seconds).toBe(60);
    expect((await pending({ start: "now-3h" })).step_seconds).toBe(300);
    expect((await pending({ start: "now-24h" })).step_seconds).toBe(1800);
    const fine = await pending({ start: "now-30m", step_seconds: 30 });
    expect(fine.step_seconds).toBe(30);
    expect(fine.series[0].values).toHaveLength(60);
  });
});

describe("times without a UTC offset", () => {
  const NOW = Date.UTC(2026, 9, 14, 15, 0);
  // Date.parse reads such a string in the process's time zone. Use one that is not UTC, so the
  // test means the same on every machine (Node applies an assignment to TZ at once).
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  beforeAll(() => {
    process.env.TZ = "America/New_York";
  });
  afterAll(() => {
    process.env.TZ = zone;
  });

  it("are read as UTC", () => {
    const half = NOW - 30 * MIN;
    expect(parseTime("2026-10-14T14:30:00", NOW)).toBe(half);
    expect(parseTime("2026-10-14T14:30", NOW)).toBe(half);
    expect(parseTime("2026-10-14T14:30:00.000", NOW)).toBe(half);
    expect(parseTime(" 2026-10-14T14:30:00 ", NOW)).toBe(half);
    expect(
      resolveWindow({ start: "2026-10-14T14:00:00", end: "2026-10-14T14:30:00" }, NOW, 5),
    ).toEqual({ start: NOW - 60 * MIN, end: half });
  });

  it("leave times with an offset as they are", () => {
    const half = NOW - 30 * MIN;
    expect(parseTime("2026-10-14T14:30:00Z", NOW)).toBe(half);
    expect(parseTime("2026-10-14T14:30:00z", NOW)).toBe(half);
    expect(parseTime("2026-10-14T14:30:00.000Z", NOW)).toBe(half);
    expect(parseTime("2026-10-14T16:30:00+02:00", NOW)).toBe(half);
    expect(parseTime("2026-10-14T09:30:00-0500", NOW)).toBe(half);
    expect(() => parseTime("2026-10-14", NOW)).toThrow(/invalid time/);
    expect(() => parseTime("2026-10-14T14:30:00 UTC", NOW)).toThrow(/invalid time/);
  });

  it("give a tool the same window as the same times with Z", async () => {
    const s = scenario("checkout-latency");
    const withZ = { start: s.at(-30), end: s.at(0), group_by: "service" };
    const without = {
      ...withZ,
      start: withZ.start.replace(/\.000Z$/, ""),
      end: withZ.end.replace(/Z$/, ""),
    };
    const data = await call("checkout-latency", "find_anomalies", without);
    expect(data.window).toEqual({ start: s.at(-30), end: s.at(0) });
    expect(data.anomalies.length).toBeGreaterThan(5);
    expect(data).toEqual(await call("checkout-latency", "find_anomalies", withZ));
  });
});
