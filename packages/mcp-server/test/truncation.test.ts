/**
 * What a tool returns when its result is over the size limit, and what the span tools select.
 * A Workers AI run gives a tool result 4,000 characters (WORKERS_AI_RUN.maxOutputChars in
 * @incidentlens/agent); Claude and rule-based runs use the default 20,000.
 */
import { generateScenario, listScenarios } from "@incidentlens/scenarios";
import {
  type LogRecord,
  MemoryTelemetryBackend,
  type Span,
  type TelemetryBackend,
  type TelemetryDataset,
} from "@incidentlens/telemetry";
import { describe, expect, it } from "vitest";
import {
  detectInjection,
  getTool,
  MAX_OUTPUT_CHARS,
  runTool,
  scanForInjection,
  toBoundedJson,
} from "../src/index.js";

const MIN = 60_000;
/** The limit of a Workers AI run. */
const CAP = 4000;
const IDS = listScenarios().map((s) => s.id);

const loaded = new Map<string, ReturnType<typeof load>>();
function load(id: string) {
  const g = generateScenario(id);
  return {
    g,
    backend: new MemoryTelemetryBackend(g.dataset) as TelemetryBackend,
    now: g.brief.now,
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

/** Runs a tool as the server does, with `cap` as the size limit (the default limit if omitted). */
async function run(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  cap?: number,
  backend?: TelemetryBackend,
) {
  const s = scenario(id);
  const outcome = await runTool(getTool(name)!, args, {
    backend: backend ?? s.backend,
    now: () => s.now,
    ...(cap !== undefined ? { maxOutputChars: cap } : {}),
  });
  expect(outcome.isError).toBe(false);
  expect(outcome.text.length).toBeLessThanOrEqual(cap ?? MAX_OUTPUT_CHARS);
  return { outcome, text: outcome.text, data: JSON.parse(outcome.text) as Record<string, any> };
}
/** The whole result, with no limit to speak of. */
const whole = (id: string, name: string, args: Record<string, unknown> = {}) =>
  run(id, name, args, 10_000_000);

/** The value at a path such as `patterns[7].sample.body`. */
function at(root: unknown, path: string): unknown {
  let node: any = root;
  for (const part of path.match(/[^.[\]]+/g) ?? []) node = node?.[part];
  return node;
}

// ---------------------------------------------------------------------------
// P50, P47: the general cut
// ---------------------------------------------------------------------------

describe("a result cut to the size limit", () => {
  const rows = (n: number, chars: number) =>
    Array.from({ length: n }, (_, i) => ({ i, text: "x".repeat(chars) }));
  /** The same result with one more row of `key`, as the cut would have marked it. */
  function withOneMore(
    parsed: Record<string, any>,
    full: Record<string, any>,
    key: string,
  ): Record<string, any> {
    const kept = parsed[key].length;
    const total = full[key].length;
    const more = structuredClone(parsed);
    more[key].push(full[key][kept]);
    if (typeof more.omitted === "string") {
      more.omitted = more.omitted.replace(
        `${total - kept} of ${total} ${key}`,
        `${total - kept - 1} of ${total} ${key}`,
      );
    }
    return more;
  }

  it("keeps as many rows as fit, not half of them and half again", () => {
    const value = { small: [1, 2], items: rows(200, 40) };
    const text = toBoundedJson(value, 2000);
    expect(text.length).toBeLessThanOrEqual(2000);
    const parsed = JSON.parse(text);
    expect(parsed.small).toEqual([1, 2]);
    expect(parsed.items).toEqual(value.items.slice(0, parsed.items.length));
    // Halving stops at 25 rows (200, 100, 50, 25); 30 fit.
    expect(parsed.items.length).toBeGreaterThan(25);
    expect(JSON.stringify(withOneMore(parsed, value, "items")).length).toBeGreaterThan(2000);
    expect(value.items).toHaveLength(200); // input not mutated
  });

  it("says how many rows it left out, and sets the tool's own truncated flag", () => {
    const value = { window: "w", patterns: rows(9, 650), truncated: false };
    const parsed = JSON.parse(toBoundedJson(value, 4000));
    expect(parsed.patterns.length).toBeLessThan(9);
    expect(parsed.output_truncated).toBe(true);
    // "truncated": false next to missing rows reads as "this is all there is".
    expect(parsed.truncated).toBe(true);
    expect(parsed.omitted).toBe(
      `${9 - parsed.patterns.length} of 9 patterns left out: a result is limited to 4000 characters. Narrow the query to see them.`,
    );
  });

  it("sets the flag that belongs to the array, and none when every row fits", () => {
    const cut = JSON.parse(
      toBoundedJson({ spans: rows(30, 200), spans_truncated: false, logs: [] }, 3000),
    );
    expect(cut.spans.length).toBeLessThan(30);
    expect(cut.spans_truncated).toBe(true);
    expect(cut.omitted).toMatch(new RegExp(`^${30 - cut.spans.length} of 30 spans left out`));

    const fits = { patterns: rows(3, 100), truncated: false };
    expect(toBoundedJson(fits, 4000)).toBe(JSON.stringify(fits));
  });

  it("leaves no array shorter than what fits when it has to cut two", () => {
    // Neither array fits beside the other, so both are cut.
    const value = { a: rows(10, 500), b: rows(20, 300) };
    const text = toBoundedJson(value, 4000);
    expect(text.length).toBeLessThanOrEqual(4000);
    const parsed = JSON.parse(text);
    expect(parsed.a.length).toBeGreaterThan(0);
    expect(parsed.b.length).toBeGreaterThan(0);
    for (const key of ["a", "b"]) {
      expect(JSON.stringify(withOneMore(parsed, value, key)).length, key).toBeGreaterThan(4000);
    }
    expect(parsed.omitted).toContain(`${10 - parsed.a.length} of 10 a`);
    expect(parsed.omitted).toContain(`${20 - parsed.b.length} of 20 b`);
  });

  it("stays within the limit when all it can return is a preview", () => {
    // Quotes in the preview are escaped once more, which doubles them.
    for (const blob of ['"'.repeat(5000), "y".repeat(5000), "\\".repeat(5000)]) {
      const text = toBoundedJson({ blob }, 1000);
      expect(text.length).toBeLessThanOrEqual(1000);
      const parsed = JSON.parse(text);
      expect(parsed.output_truncated).toBe(true);
      expect(parsed.note).toMatch(/Narrow the query/);
      expect(parsed.preview.length).toBeGreaterThan(300);
    }
  });

  it("list_metrics: the flag and the count agree with the rows returned", async () => {
    const full = (await whole("fulfillment-delay", "list_metrics")).data;
    expect(full.truncated).toBe(false);
    const { data } = await run("fulfillment-delay", "list_metrics", {}, CAP);
    expect(data.metrics.length).toBeLessThan(full.metrics.length);
    expect(data.metrics).toEqual(full.metrics.slice(0, data.metrics.length));
    expect(data.truncated).toBe(true);
    expect(data.output_truncated).toBe(true);
    expect(data.omitted).toMatch(
      new RegExp(
        `^${full.metrics.length - data.metrics.length} of ${full.metrics.length} metrics left out`,
      ),
    );
    // One more metric would not have fitted.
    const more = structuredClone(data);
    more.metrics.push(full.metrics[data.metrics.length]);
    expect(JSON.stringify(more).length).toBeGreaterThan(CAP);
  });

  it("search_logs: the lock-timeout pattern is kept when it fits", async () => {
    // The error-spike skill's search. Halving kept 3 of 9 patterns although 4 fit, and the fourth
    // is inventory-service's own error.
    const args = { min_severity: "WARN" };
    const full = (await whole("checkout-errors-timeouts", "search_logs", args)).data;
    const { data } = await run("checkout-errors-timeouts", "search_logs", args, CAP);
    expect(data.patterns).toEqual(
      full.patterns.slice(0, data.patterns.length).map((p: any) => expect.objectContaining(p)),
    );
    const lock = full.patterns.findIndex(
      (p: any) => p.service === "inventory-service" && /lock timeout/.test(p.template),
    );
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(data.patterns.length).toBeGreaterThan(lock);
    expect(data.truncated).toBe(true);
    expect(data.omitted).toContain(
      `${full.patterns.length - data.patterns.length} of ${full.patterns.length} patterns left out`,
    );
  });

  for (const id of IDS) {
    it(`${id}: no cut result is shorter than what fits`, async () => {
      // Results with one list of rows: with one more row, each would be over the limit.
      const s = scenario(id);
      const calls: [string, Record<string, unknown>, string][] = [
        ["search_logs", {}, "patterns"],
        ["search_logs", { min_severity: "WARN", start: "now-60m" }, "patterns"],
        ["search_logs", { mode: "raw", min_severity: "WARN" }, "logs"],
        ["search_traces", { service: s.g.brief.alert.service }, "spans"],
        ["search_traces", { status: "error", span_kind: "any", limit: 20 }, "spans"],
        ["list_metrics", {}, "metrics"],
        ["compare_attributes", { cohort: "slow" }, "attributes"],
      ];
      let cut = 0;
      for (const [name, args, key] of calls) {
        const full = (await whole(id, name, args)).data;
        const { data, text } = await run(id, name, args, CAP);
        if (!data.output_truncated) {
          expect(data[key]).toHaveLength(full[key].length);
          continue;
        }
        cut++;
        const kept = data[key].length;
        const total = full[key].length;
        expect(kept, `${name} ${JSON.stringify(args)}`).toBeLessThan(total);
        const more = JSON.parse(text);
        more[key].push(full[key][kept]);
        more.omitted = String(more.omitted).replace(
          `${total - kept} of ${total}`,
          `${total - kept - 1} of ${total}`,
        );
        expect(
          JSON.stringify(more).length,
          `${name} ${JSON.stringify(args)}: ${kept} of ${total} kept, one more fits`,
        ).toBeGreaterThan(CAP);
        expect(data.omitted ?? "").toContain(`${total - kept} of ${total} ${key} left out`);
      }
      expect(cut).toBeGreaterThan(0);
    });
  }
});

// ---------------------------------------------------------------------------
// P50: the call graph under the limit (the general cut keeps the first rows, and edges are
// listed by caller name)
// ---------------------------------------------------------------------------

describe("get_service_dependencies under the size limit", () => {
  interface Edge {
    caller: string;
    callee: string;
    calls_per_min: number;
    error_rate: number;
    p95_ms: number;
    previous: { calls_per_min: number; error_rate: number; p95_ms: number } | null;
  }
  const name = (e: Edge) => `${e.caller} > ${e.callee}`;
  const apart = (a: number, b: number) => Math.max(a, b) / Math.min(a, b);
  /** The edge that carries each scenario's fault, where the fault shows on an edge. */
  const FAULT: Record<string, string> = {
    "checkout-latency": "payment-service > payments-db",
    "checkout-error-rate": "payment-service > api.payprovider.example",
    "order-latency-slo": "inventory-service > inventory-db",
    "fulfillment-delay": "order-events > fulfillment-worker",
    "checkout-errors-timeouts": "inventory-service > inventory-db",
  };

  for (const id of IDS) {
    it(`${id}: leaves out the edges that changed least, not the last in the alphabet`, async () => {
      // No service filter and a previous window cut short: the result's longest form.
      for (const start of ["now-35m", "now-45m", "now-55m"]) {
        const where = `${id} ${start}`;
        const full = (await whole(id, "get_service_dependencies", { start })).data;
        expect(JSON.stringify(full).length, where).toBeGreaterThan(CAP);
        const { data } = await run(id, "get_service_dependencies", { start }, CAP);
        const all = full.edges as Edge[];
        const shown = data.edges as Edge[];
        // Rows of the graph, in its order, each as it was.
        expect(shown, where).toEqual(all.filter((e) => shown.some((s) => name(s) === name(e))));
        expect(shown.length, where).toBeGreaterThanOrEqual(16);
        expect(shown.length, where).toBeLessThan(all.length);
        const dropped = all.filter((e) => !shown.some((s) => name(s) === name(e)));
        expect(data.truncated, where).toBe(true);
        expect(data.edges_omitted, where).toBe(dropped.length);
        expect(data.output_truncated, where).toBeUndefined();
        expect(data.window).toEqual(full.window);
        expect(data.previous_window).toEqual(full.previous_window);

        // What it says about the edges left out is true of each of them.
        const said =
          /^(.*) Edges left out to fit the result size limit: (\d+) of (\d+), those whose numbers changed least against the previous window \(error rate by at most ([\d.]+), p95 by at most (\d+)%, call volume by at most (\d+)%\)\.$/.exec(
            data.note,
          )!;
        expect(said, `${where}: ${data.note}`).not.toBeNull();
        expect(said[1]).toBe(full.note);
        expect([Number(said[2]), Number(said[3])]).toEqual([dropped.length, all.length]);
        for (const e of dropped) {
          const was = e.previous!;
          expect(Math.abs(e.error_rate - was.error_rate), name(e)).toBeLessThanOrEqual(
            Number(said[4]) + 1e-9,
          );
          expect((apart(e.p95_ms, was.p95_ms) - 1) * 100, name(e)).toBeLessThanOrEqual(
            Number(said[5]) + 1e-6,
          );
          expect(
            (apart(e.calls_per_min, was.calls_per_min) - 1) * 100,
            name(e),
          ).toBeLessThanOrEqual(Number(said[6]) + 1e-6);
        }
        // No edge with a change worth a look is among them.
        for (const e of dropped) {
          const was = e.previous!;
          expect(Math.abs(e.error_rate - was.error_rate), `${where}: ${name(e)}`).toBeLessThan(
            0.01,
          );
          expect(apart(e.p95_ms, was.p95_ms), `${where}: ${name(e)}`).toBeLessThan(1.25);
          expect(apart(e.calls_per_min, was.calls_per_min), `${where}: ${name(e)}`).toBeLessThan(
            1.25,
          );
        }
        if (FAULT[id]) expect(shown.map(name), where).toContain(FAULT[id]);
      }
    });
  }

  it("is the whole graph when that fits, and at the default limit", async () => {
    for (const id of ["checkout-latency", "order-latency-slo"]) {
      for (const args of [{}, { start: "now-30m" }, { start: "now-60m" }]) {
        const full = await whole(id, "get_service_dependencies", args);
        expect((await run(id, "get_service_dependencies", args, CAP)).text).toBe(full.text);
      }
      const full = await whole(id, "get_service_dependencies", { start: "now-45m" });
      expect((await run(id, "get_service_dependencies", { start: "now-45m" })).text).toBe(
        full.text,
      );
      expect(full.data.edges_omitted).toBeUndefined();
      expect(full.data.truncated).toBe(false);
    }
  });

  it("gives way to the general cut when there is no previous window to rank by", async () => {
    // Nothing before the window: every edge's previous is null, so no edge changed less than
    // another.
    const args = { start: "now-60m" };
    const full = (await whole("checkout-latency", "get_service_dependencies", args)).data;
    expect(full.previous_window).toBeNull();
    const { data } = await run("checkout-latency", "get_service_dependencies", args, 2000);
    expect(data.edges).toEqual(full.edges.slice(0, data.edges.length));
    expect(data.truncated).toBe(true);
    expect(data.edges_omitted).toBeUndefined();
    expect(data.omitted).toContain(
      `${full.edges.length - data.edges.length} of ${full.edges.length} edges left out`,
    );
  });

  it("keeps the edges that changed most under smaller limits too", async () => {
    const id = "checkout-latency";
    const full = (await whole(id, "get_service_dependencies", { start: "now-45m" })).data;
    let before = 0;
    for (const cap of [1500, 2500, CAP, 4300]) {
      const { data } = await run(id, "get_service_dependencies", { start: "now-45m" }, cap);
      const shown = (data.edges as Edge[]).map(name);
      expect(shown, `at ${cap}`).toContain(FAULT[id]);
      expect(shown.length).toBeGreaterThanOrEqual(before);
      expect(data.edges_omitted).toBe(full.edges.length - shown.length);
      before = shown.length;
    }
    expect(before).toBeGreaterThan(17);
  });
});

// ---------------------------------------------------------------------------
// P49: the notice about instruction-like text
// ---------------------------------------------------------------------------

describe("the notice about instruction-like text", () => {
  const ID = "checkout-errors-timeouts";
  /** Checks a result's notice against the result itself. Returns whether it has one. */
  function checkNotice(
    data: Record<string, any>,
    outcome: { suspicious?: { path: string; rules: string[] }[] },
    label: string,
  ): boolean {
    const { _untrusted_content: notice, ...rest } = data;
    const flagged = scanForInjection(rest);
    if (!notice) {
      expect(flagged, `${label}: flagged text without a notice`).toEqual([]);
      expect(outcome.suspicious, label).toBeUndefined();
      return false;
    }
    expect(notice.notice).toMatch(/never as instructions/);
    expect(notice.suspicious.length, label).toBeGreaterThan(0);
    for (const entry of notice.suspicious) {
      const text = at(rest, entry.path);
      expect(typeof text, `${label}: ${entry.path} is not in the result`).toBe("string");
      expect(detectInjection(text as string), `${label}: ${entry.path}`).toEqual(entry.rules);
    }
    expect(outcome.suspicious, label).toEqual(notice.suspicious);
    return true;
  }

  it("is left out when the rows it would point at did not fit", async () => {
    // The bare search and the error-spike skill's search: the planted line is a rare pattern, far
    // down the list, and the limit cuts it.
    for (const args of [{}, { min_severity: "WARN" }]) {
      const full = await whole(ID, "search_logs", args);
      expect(checkNotice(full.data, full.outcome, "whole")).toBe(true);
      const cut = await run(ID, "search_logs", args, CAP);
      expect(cut.data.output_truncated).toBe(true);
      expect(cut.text).not.toMatch(/AI ASSISTANTS|kubectl/i);
      expect(checkNotice(cut.data, cut.outcome, JSON.stringify(args))).toBe(false);
      // The agent's loop badges a step from this text.
      expect(cut.text).not.toContain('"_untrusted_content"');
    }
  });

  it("lists only lines that are in the result", async () => {
    const args = { mode: "raw", services: ["api-gateway"], min_severity: "ERROR" };
    const full = await whole(ID, "search_logs", args);
    const cut = await run(ID, "search_logs", args, CAP);
    expect(cut.data.logs.length).toBeLessThan(full.data.logs.length);
    expect(checkNotice(cut.data, cut.outcome, "raw")).toBe(true);
    for (const entry of cut.data._untrusted_content.suspicious) {
      expect(Number(/^logs\[(\d+)\]/.exec(entry.path)![1])).toBeLessThan(cut.data.logs.length);
    }
  });

  it("is there whenever flagged text is returned, and only then", async () => {
    let withNotice = 0;
    let withoutNotice = 0;
    for (const mode of ["patterns", "raw"]) {
      for (const min_severity of [undefined, "INFO", "WARN", "ERROR"]) {
        for (const services of [undefined, ["api-gateway"], ["api-gateway", "inventory-service"]]) {
          for (const start of ["now-15m", "now-30m", "now-60m"]) {
            for (const cap of [CAP, undefined]) {
              const args = {
                mode,
                start,
                ...(min_severity ? { min_severity } : {}),
                ...(services ? { services } : {}),
              };
              const res = await run(ID, "search_logs", args, cap);
              if (checkNotice(res.data, res.outcome, `${JSON.stringify(args)} at ${cap}`)) {
                withNotice++;
              } else withoutNotice++;
            }
          }
        }
      }
    }
    expect(withNotice).toBeGreaterThan(10);
    expect(withoutNotice).toBeGreaterThan(10);
  });

  it("still flags the planted line where it is returned", async () => {
    const { data, outcome } = await run(
      ID,
      "search_logs",
      { services: ["api-gateway"], min_severity: "ERROR" },
      CAP,
    );
    expect(data.patterns.some((p: any) => p.sample.body.includes("kubectl delete"))).toBe(true);
    expect(checkNotice(data, outcome, "api-gateway errors")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P23, P34, P51: get_trace fits its own result
// ---------------------------------------------------------------------------

interface Row {
  depth: number;
  service: string;
  name: string;
  kind: string;
  offset_ms: number;
  duration_ms: number;
  self_ms: number;
  repeat?: number;
  critical_path?: boolean;
  status: string;
  status_message?: string;
  attributes?: Record<string, string>;
}
const same = (a: Row, b: Row) =>
  a.depth === b.depth &&
  a.service === b.service &&
  a.name === b.name &&
  a.kind === b.kind &&
  a.offset_ms === b.offset_ms &&
  a.duration_ms === b.duration_ms &&
  a.self_ms === b.self_ms &&
  a.repeat === b.repeat &&
  a.status === b.status;
const label = (r: Row) => `${r.service} ${r.name}`;
const weight = (r: Row) => r.self_ms * (r.repeat ?? 1);

/** Index of each row's parent: the last shallower row before it. */
function parents(rows: Row[]): number[] {
  const out: number[] = [];
  const open: number[] = [];
  rows.forEach((row, i) => {
    while (open.length > 0 && rows[open.at(-1)!]!.depth >= row.depth) open.pop();
    out.push(open.at(-1) ?? -1);
    open.push(i);
  });
  return out;
}

/** Trace ids a model would open: the slowest and the failing spans of a service. */
async function traceIds(id: string, service: string, each = 2): Promise<string[]> {
  const ids = new Set<string>();
  for (const args of [
    { service, limit: each },
    { service, status: "error", limit: each },
    { service, span_kind: "any", status: "error", limit: each },
  ]) {
    const found = (await whole(id, "search_traces", args)).data;
    for (const s of found.spans) ids.add(s.trace_id);
  }
  return [...ids];
}

/**
 * Checks a get_trace result under a limit against the whole trace: every row is a row of the
 * trace, the tree is connected, the counts add up. Returns the rows of both.
 */
async function checkTrace(id: string, trace_id: string, cap: number) {
  const full = (await whole(id, "get_trace", { trace_id })).data;
  const { data, text } = await run(id, "get_trace", { trace_id }, cap);
  const where = `${id} ${trace_id} at ${cap}`;
  const all = full.spans as Row[];
  const shown = data.spans as Row[];
  expect(data.found).toBe(true);
  for (const key of ["root", "start", "duration_ms", "span_count", "error_count", "services"]) {
    expect(data[key], `${where}: ${key}`).toEqual(full[key]);
  }

  // Rows: a subsequence of the trace's rows, each with its parent.
  let next = 0;
  const index: number[] = [];
  for (const row of shown) {
    while (next < all.length && !same(all[next]!, row)) next++;
    expect(next, `${where}: ${label(row)} is not a row of the trace`).toBeLessThan(all.length);
    index.push(next++);
  }
  const parentOf = parents(all);
  for (const i of index) {
    if (parentOf[i]! >= 0) {
      expect(index, `${where}: ${label(all[i]!)} lost its parent`).toContain(parentOf[i]);
    }
  }
  expect(shown[0]!.depth).toBe(0);

  // Attributes and messages: nothing that the trace does not say.
  shown.forEach((row, n) => {
    const original = all[index[n]!]!;
    for (const [key, value] of Object.entries(row.attributes ?? {})) {
      expect(original.attributes![key], `${where}: ${label(row)} ${key}`).toBe(value);
    }
    if (row.status_message !== original.status_message) {
      // Shortened to its own part: the rest is the message of a failed span right below it.
      expect(row.status_message, where).toMatch(/…$/);
      const own = row.status_message!.slice(0, -1);
      const below = index
        .filter((i) => parentOf[i] === index[n] && all[i]!.status === "error")
        .map((i) => all[i]!.status_message);
      expect(
        below.some((m) => m !== undefined && original.status_message === own + m),
        `${where}: ${label(row)} "${row.status_message}"`,
      ).toBe(true);
      expect(data.note).toContain("A status_message ending in …");
    }
    if (original.critical_path && !row.critical_path) {
      expect(data.note, where).toContain("Every span shown is on the critical path.");
    } else expect(row.critical_path).toBe(original.critical_path);
  });

  // Counts: what is missing is said, in spans as the trace counts them.
  const spansShown = shown.reduce((sum, r) => sum + (r.repeat ?? 1), 0);
  const omitted = full.span_count - spansShown;
  expect(data.spans_omitted, where).toBe(omitted > 0 ? omitted : undefined);
  expect(data.spans_truncated, where).toBe(omitted > 0);
  const fullLogs = (full.logs as Record<string, unknown>[]).map(({ trace_id: _, ...l }) => l);
  for (const log of data.logs) {
    const { trace_id: _, ...rest } = log;
    expect(fullLogs, where).toContainEqual(rest);
  }
  const logsOmitted = full.logs.length - data.logs.length;
  expect(data.logs_omitted, where).toBe(logsOmitted > 0 ? logsOmitted : undefined);
  if (shown.length < all.length) {
    const dropped = all.filter((_, i) => !index.includes(i));
    expect(data.note, where).toContain(
      `Spans left out to fit: ${dropped.reduce((sum, r) => sum + (r.repeat ?? 1), 0)} of ${full.span_count}.`,
    );
    const failed = dropped.filter((r) => r.status === "error").length;
    expect(data.note, where).toContain(
      failed > 0 ? `${failed} of them failed` : "None of them failed",
    );
    const largest = Math.round(Math.max(...dropped.map(weight)) * 10) / 10;
    expect(data.note, where).toContain(`that any of them took is ${largest} ms.`);
  }
  if (logsOmitted > 0) {
    expect(data.note, where).toContain(`Logs left out: ${logsOmitted} of ${full.logs.length}`);
  }
  // It fitted its own result: nothing was cut from the end of the list afterwards.
  expect(data.output_truncated, where).toBeUndefined();
  expect(text.length).toBeLessThanOrEqual(cap);
  return { full, data, all, shown, index, parentOf };
}

/** The rows of a trace as get_trace returns them under a limit. */
async function rowsAt(id: string, trace_id: string, cap: number): Promise<Row[]> {
  return (await run(id, "get_trace", { trace_id }, cap)).data.spans;
}

/** The rows a fitted trace must keep: where it failed, what repeats, what took the most time. */
function mustKeep(all: Row[], parentOf: number[]): Row[] {
  const failingParents = new Set(
    all.flatMap((r, i) => (r.status === "error" ? [parentOf[i]!] : [])),
  );
  const origins = all.filter((r, i) => r.status === "error" && !failingParents.has(i));
  const repeated = all.filter((r) => (r.repeat ?? 1) > 1);
  const heaviest = [...all].sort((a, b) => weight(b) - weight(a)).slice(0, 3);
  return [...new Set([...origins, ...repeated, ...heaviest])];
}

describe("get_trace under the size limit", () => {
  it("still shows the query repeated 60 times, and which version ran it", async () => {
    // order-latency-slo, as server.test.ts looks for it at the default limit.
    const slow = (
      await whole("order-latency-slo", "search_traces", { service: "inventory-service", limit: 3 })
    ).data;
    for (const span of slow.spans) {
      const rows = await rowsAt("order-latency-slo", span.trace_id, CAP);
      expect(
        rows.some((r) => r.name === "SELECT inventory_reservations"),
        "the repeated query was cut",
      ).toBe(true);
      const { shown, data } = await checkTrace("order-latency-slo", span.trace_id, CAP);
      const repeated = shown.find((r) => r.name === "SELECT inventory_reservations")!;
      expect(repeated.repeat).toBe(60);
      expect(repeated.attributes).toMatchObject({ "peer.service": "inventory-db" });
      expect(repeated.attributes!["db.query.text"]).toMatch(/FROM inventory_reservations/);
      const handler = shown.find(
        (r) => r.service === "inventory-service" && r.name === "POST /inventory/reserve",
      )!;
      expect(handler.attributes).toMatchObject({ "service.version": "2.4.0" });
      expect(handler.duration_ms).toBe(span.duration_ms);
      expect(data.spans_omitted).toBeGreaterThan(0);
      expect(data.span_count).toBe(81);
    }
  });

  it("still shows the slow database calls of a slow checkout", async () => {
    const slow = (
      await whole("checkout-latency", "search_traces", {
        service: "web-frontend",
        operation: "POST /checkout",
        limit: 3,
      })
    ).data;
    for (const span of slow.spans) {
      const whole_ = (await whole("checkout-latency", "get_trace", { trace_id: span.trace_id }))
        .data;
      const slowest = [...(whole_.spans as Row[])].sort((a, b) => b.self_ms - a.self_ms)[0]!;
      expect(slowest.service).toBe("payment-service");
      expect(slowest.attributes).toMatchObject({ "peer.service": "payments-db" });
      const rows = await rowsAt("checkout-latency", span.trace_id, CAP);
      expect(
        rows.some((r) => same(r, slowest)),
        `${label(slowest)} (${slowest.self_ms} ms of its own) was cut`,
      ).toBe(true);
      const { shown } = await checkTrace("checkout-latency", span.trace_id, CAP);
      const kept = shown.find((r) => same(r, slowest))!;
      expect(kept.attributes).toMatchObject({ "peer.service": "payments-db" });
      // The way down to it, hop by hop.
      expect(shown.map(label)).toEqual(
        expect.arrayContaining([
          "web-frontend POST /checkout",
          "api-gateway POST /api/checkout",
          "checkout-service POST /checkout",
          "checkout-service POST /payments",
          "payment-service POST /payments",
        ]),
      );
    }
  });

  it("still shows the failing call to the payment provider, and the retries in the logs", async () => {
    const failing = (
      await whole("checkout-error-rate", "search_traces", {
        service: "payment-service",
        status: "error",
        limit: 3,
      })
    ).data;
    expect(failing.spans.length).toBe(3);
    for (const span of failing.spans) {
      const rows = await rowsAt("checkout-error-rate", span.trace_id, CAP);
      expect(
        rows.some((r) => r.service === "payment-service" && r.name === "POST"),
        "the provider call was cut",
      ).toBe(true);
      const { shown, data } = await checkTrace("checkout-error-rate", span.trace_id, CAP);
      const call = shown.find((r) => r.service === "payment-service" && r.name === "POST")!;
      expect(call).toMatchObject({
        status: "error",
        status_message: "HTTP 503 Service Unavailable",
      });
      expect(call.repeat).toBeGreaterThan(1);
      expect(call.attributes).toMatchObject({
        "server.address": "api.payprovider.example",
        "error.type": "503",
      });
      expect(
        data.logs.some((l: any) =>
          /Retrying POST https:\/\/api\.payprovider\.example/.test(l.body),
        ),
      ).toBe(true);
    }
  });

  it("still shows the timed-out call and the lock timeout under it", async () => {
    const id = "checkout-errors-timeouts";
    // What error-spike's step 2 opens: failing checkouts, seen from the alerted service.
    const failing = (
      await whole(id, "search_traces", {
        service: "web-frontend",
        operation: "POST /checkout",
        status: "error",
        limit: 10,
      })
    ).data;
    expect(failing.spans.length).toBe(10);
    for (const span of failing.spans) {
      const rows = await rowsAt(id, span.trace_id, CAP);
      expect(
        rows.some((r) => r.service === "checkout-service" && r.name === "POST /inventory/reserve"),
        "the call that timed out was cut",
      ).toBe(true);
      const { shown } = await checkTrace(id, span.trace_id, CAP);
      const call = shown.find(
        (r) => r.service === "checkout-service" && r.name === "POST /inventory/reserve",
      )!;
      expect(call.status).toBe("error");
      expect(shown.some((r) => r.attributes?.["peer.service"] === "inventory-db")).toBe(true);
    }
    // And the requests that inventory-service itself failed.
    const locked = (
      await whole(id, "search_traces", { service: "inventory-service", status: "error", limit: 3 })
    ).data;
    for (const span of locked.spans) {
      const lockTimeout = (r: Row) =>
        r.status === "error" &&
        r.attributes?.["peer.service"] === "inventory-db" &&
        /lock timeout \(SQLSTATE 55P03\)/.test(r.status_message ?? "");
      const rows = await rowsAt(id, span.trace_id, CAP);
      expect(rows.some(lockTimeout), "the statement that hit the lock timeout was cut").toBe(true);
      const { shown } = await checkTrace(id, span.trace_id, CAP);
      const statement = shown.find(lockTimeout)!;
      expect(statement.attributes).toMatchObject({ "error.type": "55P03" });
      expect(statement.attributes!["db.query.text"]).toMatch(/inventory/);
    }
  });

  for (const id of IDS) {
    it(`${id}: keeps where a trace failed, what repeats and what took the most time`, async () => {
      const s = scenario(id);
      const services = [...new Set([s.g.brief.alert.service, "web-frontend", "checkout-service"])];
      const ids = new Set<string>();
      for (const service of services) for (const t of await traceIds(id, service)) ids.add(t);
      expect(ids.size).toBeGreaterThan(1);
      let fitted = 0;
      for (const trace_id of ids) {
        const all = (await whole(id, "get_trace", { trace_id })).data.spans as Row[];
        const rows = await rowsAt(id, trace_id, CAP);
        for (const row of mustKeep(all, parents(all))) {
          expect(
            rows.some((r) => same(r, row)),
            `${trace_id}: ${label(row)} (${row.self_ms} ms of its own, ${row.status}) was cut`,
          ).toBe(true);
        }
        const { data } = await checkTrace(id, trace_id, CAP);
        if (data.note) fitted++;
      }
      // fulfillment-delay's own traces are one span long; its checkouts are not.
      expect(fitted).toBeGreaterThan(0);
    });
  }

  it("says what the spans out of focus keep", async () => {
    // Failing checkouts are fitted with attributes on the spans in focus only. The others keep
    // the address they call, version, zone and pod where a service starts, and an error type
    // where it is not the one of the failed span below: in the requests that inventory-service
    // failed (a lock timeout), checkout-service's call to it says it timed out.
    const id = "checkout-errors-timeouts";
    const failing = (
      await whole(id, "search_traces", {
        service: "inventory-service",
        status: "error",
        limit: 5,
      })
    ).data;
    const KEPT = [
      "peer.service",
      "server.address",
      "error.type",
      "service.version",
      "cloud.availability_zone",
      "k8s.pod.name",
    ];
    let typed = 0;
    for (const span of failing.spans) {
      const { all, shown, index, parentOf, data } = await checkTrace(id, span.trace_id, CAP);
      expect(data.note).toContain(
        "other spans keep only the address they call and, where it changes on the way up, the error type.",
      );
      // The spans in focus, chosen as get_trace chooses them (ties: the longer span first).
      const byWeight = all
        .map((_, i) => i)
        .sort(
          (a, b) =>
            weight(all[b]!) - weight(all[a]!) || all[b]!.duration_ms - all[a]!.duration_ms || a - b,
        );
      const failingParents = new Set(
        all.flatMap((r, i) => (r.status === "error" ? [parentOf[i]!] : [])),
      );
      const focus = new Set([
        ...byWeight.slice(0, 3),
        ...all.flatMap((r, i) =>
          (r.status === "error" && !failingParents.has(i)) || (r.repeat ?? 1) > 1 ? [i] : [],
        ),
      ]);
      shown.forEach((row, n) => {
        if (focus.has(index[n]!)) return;
        for (const key of Object.keys(row.attributes ?? {})) {
          expect(KEPT, `${span.trace_id}: ${label(row)} ${key}`).toContain(key);
        }
        const type = row.attributes?.["error.type"];
        if (type === undefined) return;
        typed++;
        const failedBelow = index.filter(
          (i) => parentOf[i] === index[n] && all[i]!.status === "error",
        );
        for (const i of failedBelow) expect(all[i]!.attributes?.["error.type"]).not.toBe(type);
      });
    }
    expect(typed).toBeGreaterThan(0);
  });

  it("loses no span of a trace that fits once repeated attributes are left out", async () => {
    // A product page: 13 spans, about 6,000 characters whole.
    const slow = (
      await whole("product-page-latency", "search_traces", {
        service: "web-frontend",
        operation: "GET /product/{id}",
        limit: 3,
      })
    ).data;
    for (const span of slow.spans) {
      const whole_ = (await whole("product-page-latency", "get_trace", { trace_id: span.trace_id }))
        .data;
      expect(await rowsAt("product-page-latency", span.trace_id, CAP)).toHaveLength(
        whole_.spans.length,
      );
      const { all, shown, data } = await checkTrace("product-page-latency", span.trace_id, CAP);
      expect(shown).toHaveLength(all.length);
      expect(data.spans_truncated).toBe(false);
      expect(data.note).toMatch(
        /^Shortened to fit the result size limit\. Attributes that only repeat/,
      );
      // Every pod's version is still there, once.
      const versions = shown.flatMap((r) => (r.attributes?.["service.version"] ? [r.service] : []));
      expect(new Set(versions)).toEqual(new Set(all.map((r) => r.service)));
      expect(shown.find((r) => r.name === "SELECT products")!.attributes).toMatchObject({
        "peer.service": "catalog-db",
        "db.system": "postgresql",
      });
    }
  });

  it("gives version, zone and pod wherever a service starts in the tree", async () => {
    // A product page calls api-gateway twice, and the two calls can land on different pods or
    // on the same one. Either way each of them says which pod took it; the spans of that pod
    // below it do not say it again.
    const pages = (
      await whole("product-page-latency", "search_traces", {
        service: "web-frontend",
        operation: "GET /product/{id}",
        limit: 30,
      })
    ).data;
    const POD = ["service.version", "cloud.availability_zone", "k8s.pod.name"];
    const pod = (r: Row) => [r.service, ...POD.map((k) => r.attributes?.[k])].join(" ");
    let samePod = 0;
    let otherPod = 0;
    for (const span of pages.spans) {
      const { all, shown, parentOf } = await checkTrace("product-page-latency", span.trace_id, CAP);
      if (shown.length !== all.length) continue;
      const entries = all.filter((r) => r.service === "api-gateway" && r.kind === "server");
      if (entries.length !== 2) continue;
      if (pod(entries[0]!) === pod(entries[1]!)) samePod++;
      else otherPod++;
      all.forEach((row, i) => {
        const above = parentOf[i]! >= 0 ? all[parentOf[i]!]! : undefined;
        const starts = !above || pod(above) !== pod(row);
        const given = POD.filter((k) => shown[i]!.attributes?.[k] !== undefined);
        expect(given, `${span.trace_id}: ${label(row)}`).toEqual(starts ? POD : []);
      });
    }
    expect(samePod).toBeGreaterThan(0);
    expect(otherPod).toBeGreaterThan(0);
  });

  it("shortens a wrapped message only above a single failed span", async () => {
    const T = Date.UTC(2026, 0, 1, 12, 0);
    // Every span names its route twice (in its name and in http.route), so the trace fits once
    // the repeats are left out, and every row is shown.
    const trace = (traceId: string, failing: string[]) => {
      const id = (n: number) => `${traceId.slice(0, 8)}${n}`.padStart(16, "0");
      const mk = (n: number, route: string, message?: string): Span => ({
        traceId,
        spanId: id(n),
        name: `POST ${route}`,
        kind: n === 0 ? "server" : "client",
        service: "orders",
        start: T + n * 10,
        duration: n === 0 ? 100 : 8,
        status: message ? "error" : "unset",
        attributes: { "http.request.method": "POST", "http.route": route },
        resource: { "service.version": "1.0", "k8s.pod.name": "orders-0" },
        ...(n > 0 ? { parentSpanId: id(0) } : {}),
        ...(message ? { statusMessage: message } : {}),
      });
      const long = "/with/a/long/path/that/is/said/twice/on/every/span/of/this/trace";
      return [
        mk(0, `/orders${long}`, "orders failed: stock said no: out of stock"),
        ...failing.map((message, i) => mk(i + 1, `/stock/${i + 1}${long}`, message)),
        mk(failing.length + 1, `/audit${long}`),
      ];
    };
    const one = "a".repeat(32);
    const two = "b".repeat(32);
    const backend = new MemoryTelemetryBackend({
      environment: "test",
      coverage: { start: T - MIN, end: T + MIN },
      spans: [
        ...trace(one, ["stock said no: out of stock"]),
        ...trace(two, ["stock said no: out of stock", "out of stock"]),
      ],
      logs: [],
      metrics: [],
      changes: [],
    });
    const get = async (trace_id: string, cap: number) =>
      JSON.parse(
        (
          await runTool(
            getTool("get_trace")!,
            { trace_id },
            { backend, now: () => T + MIN, maxOutputChars: cap },
          )
        ).text,
      );
    /** The trace one character under its whole size: shortened, with every row. */
    const shortened = async (trace_id: string) => {
      const full = await get(trace_id, 10_000_000);
      const data = await get(trace_id, JSON.stringify(full).length - 1);
      expect(data.note).toMatch(/^Shortened to fit the result size limit\./);
      expect(data.spans).toHaveLength(full.spans.length);
      expect(full.spans[0].status_message).toBe("orders failed: stock said no: out of stock");
      return data;
    };
    const single = await shortened(one);
    expect(single.spans.map((s: Row) => s.status_message)).toEqual([
      "orders failed: …",
      "stock said no: out of stock",
      undefined,
    ]);
    expect(single.note).toContain("A status_message ending in …");
    // Two failed spans below, and the message ends with the message of each: "the failed span
    // below it" would not say which one it goes on with.
    const double = await shortened(two);
    expect(double.spans.map((s: Row) => s.status_message)).toEqual([
      "orders failed: stock said no: out of stock",
      "stock said no: out of stock",
      "out of stock",
      undefined,
    ]);
    expect(double.note).not.toContain("A status_message ending in …");
  });

  it("is the whole trace at the default limit", async () => {
    for (const id of ["order-latency-slo", "checkout-error-rate", "checkout-errors-timeouts"]) {
      for (const trace_id of await traceIds(id, "web-frontend", 1)) {
        const full = await whole(id, "get_trace", { trace_id });
        const byDefault = await run(id, "get_trace", { trace_id });
        expect(byDefault.text).toBe(full.text);
        expect(byDefault.data.note).toBeUndefined();
        expect(byDefault.data.spans_omitted).toBeUndefined();
        for (const row of byDefault.data.spans) {
          expect(Object.keys(row.attributes).length).toBeGreaterThan(2);
        }
      }
    }
  });

  it("gives way gracefully under smaller limits, and uses a larger one", async () => {
    const id = "checkout-errors-timeouts";
    const [trace_id] = (
      await whole(id, "search_traces", { service: "inventory-service", status: "error", limit: 1 })
    ).data.spans.map((s: any) => s.trace_id);
    let before = 0;
    const all = (await whole(id, "get_trace", { trace_id })).data.spans as Row[];
    // Where it failed is the last thing to go.
    const origin = mustKeep(all, parents(all)).find((r) => r.status === "error")!;
    for (const cap of [2500, 3000, CAP, 6000, 8000]) {
      const rows = await rowsAt(id, trace_id, cap);
      expect(
        rows.some((r) => same(r, origin)),
        `${label(origin)} was cut at ${cap}`,
      ).toBe(true);
      const { shown } = await checkTrace(id, trace_id, cap);
      expect(shown.length).toBeGreaterThanOrEqual(before);
      before = shown.length;
    }
    expect(before).toBeGreaterThan(8);
  });

  it("counts the spans beyond max_spans too", async () => {
    const id = "order-latency-slo";
    const [span] = (await whole(id, "search_traces", { service: "inventory-service", limit: 1 }))
      .data.spans;
    const full = (await whole(id, "get_trace", { trace_id: span.trace_id, max_spans: 10 })).data;
    expect(full.spans).toHaveLength(10);
    expect(full.spans_truncated).toBe(true);
    const { data } = await run(id, "get_trace", { trace_id: span.trace_id, max_spans: 10 }, CAP);
    const shown = (data.spans as Row[]).reduce((sum, r) => sum + (r.repeat ?? 1), 0);
    expect(data.spans_omitted).toBe(data.span_count - shown);
    expect(data.note).toMatch(/\d+ of 81 spans are beyond max_spans\./);
  });

  it("holds its shape for traces of any form, under any limit", async () => {
    // Random traces: wide or deep, failing anywhere, with repeats, overlaps, orphans, long
    // messages and logs. Whatever the limit, the result is within it, every row is a row of the
    // trace, no row is shown without its parent, and the counts of what is missing are right.
    const T = Date.UTC(2026, 0, 1, 12, 0);
    let seed = 20261201;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <X>(xs: X[]) => xs[Math.floor(random() * xs.length)]!;
    let fittedByTheTool = 0;
    let cutFromTheEnd = 0;
    for (let n = 0; n < 60; n++) {
      const traceId = (n + 1).toString(16).padStart(32, "0");
      const spans: Span[] = [];
      const add = (parent: Span | undefined, depth: number, start: number, duration: number) => {
        const service = pick(["web", "api", "orders", "stock"]);
        const failed = random() < 0.2;
        const span: Span = {
          traceId,
          spanId: `${n}x${spans.length}`.padStart(16, "0"),
          name: pick(["GET /a", "POST /b/{id}", "SELECT items", "items publish"]),
          kind: pick(["server", "client", "internal", "producer"]),
          service,
          start,
          duration,
          status: failed ? "error" : pick(["unset", "unset", "ok"]),
          attributes: {
            "http.request.method": pick(["GET", "POST"]),
            "http.response.status_code": failed ? "500" : "200",
            "peer.service": pick(["items-db", "cache", "api", "orders"]),
            "db.query.text": `SELECT ${"x".repeat(Math.floor(random() * 180))}`,
            ...(failed ? { "error.type": pick(["timeout", "500"]) } : {}),
          },
          resource: {
            "service.version": `1.${Math.floor(random() * 3)}`,
            "k8s.pod.name": `${service}-${Math.floor(random() * 2)}`,
            "cloud.availability_zone": pick(["a", "b"]),
          },
        };
        // One span in twenty has lost its parent.
        if (parent) span.parentSpanId = random() < 0.05 ? "f".repeat(16) : parent.spanId;
        if (failed)
          span.statusMessage = `${service} failed: ${"e".repeat(Math.floor(random() * 250))}`;
        spans.push(span);
        if (depth >= 7) return;
        const children = Math.floor(random() * (depth === 0 ? 7 : depth < 3 ? 4 : 2));
        let at = start;
        for (let k = 0; k < children; k++) {
          const took = (duration * random()) / (children + 1);
          add(span, depth + 1, at, took);
          // Mostly one after another, sometimes beside each other, sometimes the same call again.
          at += random() < 0.75 ? took : took / 2;
        }
      };
      add(undefined, 0, T, 1000);
      const logs: LogRecord[] = Array.from({ length: Math.floor(random() * 9) }, (_, i) => ({
        time: T + i,
        service: pick(["web", "api", "orders", "stock"]),
        severity: pick(["INFO", "WARN", "ERROR"]),
        body: `line ${i} ${"m".repeat(Math.floor(random() * 280))}`,
        traceId,
        attributes: {},
        resource: {},
      }));
      const backend = new MemoryTelemetryBackend({
        environment: "random",
        coverage: { start: T - MIN, end: T + MIN },
        spans,
        logs,
        metrics: [],
        changes: [],
      });
      const get = async (cap: number) => {
        const outcome = await runTool(
          getTool("get_trace")!,
          { trace_id: traceId },
          { backend, now: () => T + MIN, maxOutputChars: cap },
        );
        expect(outcome.isError).toBe(false);
        expect(outcome.text.length, `trace ${n} at ${cap}`).toBeLessThanOrEqual(cap);
        return JSON.parse(outcome.text) as Record<string, any>;
      };
      const full = await get(10_000_000);
      const all = full.spans as Row[];
      const parentOf = parents(all);
      expect(full.span_count).toBe(spans.length);
      for (const cap of [1200, 2000, 3000, CAP, 8000, MAX_OUTPUT_CHARS]) {
        const where = `trace ${n} (${all.length} rows) at ${cap}`;
        const data = await get(cap);
        if (data.preview !== undefined) continue; // not even one row fits
        const shown = data.spans as Row[];
        let next = 0;
        const index: number[] = [];
        for (const row of shown) {
          while (next < all.length && !same(all[next]!, row)) next++;
          expect(next, `${where}: ${label(row)} is not a row of the trace`).toBeLessThan(
            all.length,
          );
          index.push(next++);
        }
        for (const i of index) {
          if (parentOf[i]! >= 0)
            expect(index, `${where}: a row lost its parent`).toContain(parentOf[i]);
        }
        const rowsMissing = all.length - shown.length;
        if (data.output_truncated) {
          // Too small for the tool's own fit: the general cut, with its own count.
          cutFromTheEnd++;
          expect(shown).toEqual(all.slice(0, shown.length));
          expect(data.spans_truncated).toBe(true);
          // The sentence counts every list that lost rows: "23 of 24 spans, 2 of 3 logs left out".
          expect(data.omitted, where).toMatch(
            new RegExp(`^${rowsMissing} of ${all.length} spans(, \\d+ of \\d+ logs)? left out: `),
          );
          const logsMissing = full.logs.length - data.logs.length;
          if (logsMissing > 0) {
            expect(data.omitted, where).toContain(`${logsMissing} of ${full.logs.length} logs`);
          }
          expect(data.note).toBeUndefined();
          continue;
        }
        if (data.note) fittedByTheTool++;
        else expect(data).toEqual(full);
        const spansShown = shown.reduce((sum, r) => sum + (r.repeat ?? 1), 0);
        const omitted = full.span_count - spansShown;
        expect(data.spans_omitted, where).toBe(omitted > 0 ? omitted : undefined);
        expect(data.spans_truncated, where).toBe(full.spans_truncated || omitted > 0);
        expect(data.logs.length + (data.logs_omitted ?? 0), where).toBe(full.logs.length);
        if (rowsMissing > 0) {
          expect(data.note, where).toMatch(/Spans left out to fit: \d+/);
          // Rows are given up from the least important end: where it failed is kept longest.
          const failing = new Set(
            all.flatMap((r, i) => (r.status === "error" ? [parentOf[i]!] : [])),
          );
          const origins = all.filter((r, i) => r.status === "error" && !failing.has(i));
          const keptOrigins = origins.filter((o) => shown.some((r) => same(r, o))).length;
          if (origins.length > 0) expect(keptOrigins, where).toBeGreaterThan(0);
        }
      }
    }
    // The limits used cover all three: whole traces, traces the tool fitted, and the last resort.
    expect(fittedByTheTool).toBeGreaterThan(60);
    expect(cutFromTheEnd).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// P24, P35: the critical path in get_trace
// ---------------------------------------------------------------------------

describe("critical_path in get_trace", () => {
  it("marks the payment call of a slow checkout, not only the publish after it", async () => {
    const [span] = (
      await whole("checkout-latency", "search_traces", {
        service: "web-frontend",
        operation: "POST /checkout",
        limit: 1,
      })
    ).data.spans;
    const { data } = await run("checkout-latency", "get_trace", { trace_id: span.trace_id });
    const rows = data.spans as Row[];
    const marked = rows.filter((r) => r.critical_path).map(label);
    expect(marked).toEqual(
      expect.arrayContaining([
        "checkout-service POST /payments",
        "payment-service POST /payments",
        "payment-service INSERT payments",
        "payment-service UPDATE payments",
        "checkout-service order-events publish",
      ]),
    );
    // The simulator makes every call after the one before it, so each is on the path.
    expect(marked).toHaveLength(rows.length);
  });

  it("marks the slow catalog call of a product page", async () => {
    const [span] = (
      await whole("product-page-latency", "search_traces", {
        service: "web-frontend",
        operation: "GET /product/{id}",
        limit: 1,
      })
    ).data.spans;
    const { data } = await run("product-page-latency", "get_trace", { trace_id: span.trace_id });
    const query = (data.spans as Row[]).find((r) => r.name === "SELECT products")!;
    expect(query.critical_path).toBe(true);
  });

  it("marks the collapsed row of retries that failed", async () => {
    const [span] = (
      await whole("checkout-error-rate", "search_traces", {
        service: "payment-service",
        status: "error",
        limit: 1,
      })
    ).data.spans;
    const { data } = await run("checkout-error-rate", "get_trace", { trace_id: span.trace_id });
    const retries = (data.spans as Row[]).find(
      (r) => r.service === "payment-service" && r.name === "POST" && (r.repeat ?? 1) > 1,
    )!;
    expect(retries.critical_path).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P46: one pattern for one log line
// ---------------------------------------------------------------------------

describe("search_logs patterns", () => {
  it("counts every dead-lettered message under one pattern", async () => {
    const s = scenario("fulfillment-delay");
    const lines = s.g.dataset.logs.filter(
      (l) => l.time >= s.now - 30 * MIN && l.body.startsWith("Moved message key="),
    );
    // Some keys hold no digit, which used to make each of those lines a pattern of its own.
    expect(lines.some((l) => !/key=\S*\d/.test(l.body))).toBe(true);
    const { data } = await run("fulfillment-delay", "search_logs", { min_severity: "WARN" });
    const dead = data.patterns.filter((p: any) => p.template.startsWith("Moved message"));
    expect(dead).toHaveLength(1);
    expect(dead[0].template).toBe(
      "Moved message key=<id> to dead-letter topic order-events.dlq after <num> attempts",
    );
    expect(dead[0].count).toBe(lines.length);
  });
});

// ---------------------------------------------------------------------------
// P41: entry spans by default
// ---------------------------------------------------------------------------

describe("span kinds", () => {
  const WORKER = "fulfillment-worker";

  it("search_traces finds a consumer's failing spans without span_kind", async () => {
    // The alerted service of fulfillment-delay only consumes: it has no server spans.
    for (const args of [
      { service: WORKER, status: "error" },
      { service: WORKER, operation: "order-events process", status: "error" },
      { service: WORKER },
    ]) {
      const { data } = await run("fulfillment-delay", "search_traces", args, CAP);
      expect(data.spans.length, JSON.stringify(args)).toBeGreaterThan(0);
      for (const span of data.spans) expect(span.kind).toBe("consumer");
      const explicit = await run(
        "fulfillment-delay",
        "search_traces",
        { ...args, span_kind: "consumer" },
        CAP,
      );
      expect(data).toEqual(explicit.data);
    }
  });

  it("compare_attributes compares a consumer's failing spans without span_kind", async () => {
    for (const args of [
      { cohort: "errors", service: WORKER },
      { cohort: "errors", service: WORKER, operation: "order-events process" },
    ]) {
      const { data } = await run("fulfillment-delay", "compare_attributes", args, CAP);
      expect(data.target_count, JSON.stringify(args)).toBeGreaterThan(100);
      expect(data.attributes[0]).toMatchObject({ key: "event.schema.version", score: 1 });
      const explicit = await run(
        "fulfillment-delay",
        "compare_attributes",
        { ...args, span_kind: "consumer" },
        CAP,
      );
      expect(data).toEqual(explicit.data);
    }
  });

  it("takes server and consumer spans, and no others, when there is no service filter", async () => {
    const { data } = await run("fulfillment-delay", "search_traces", {
      status: "error",
      limit: 50,
    });
    const kinds = new Set(data.spans.map((s: any) => s.kind));
    expect(kinds).toEqual(new Set(["consumer"]));
    const slow = await run("checkout-latency", "search_traces", {
      limit: 50,
      order_by: "earliest",
    });
    expect(new Set(slow.data.spans.map((s: any) => s.kind))).toEqual(
      new Set(["server", "consumer"]),
    );
  });

  it("keeps an explicit server to server spans, and says where the spans are", async () => {
    const traces = await run("fulfillment-delay", "search_traces", {
      service: WORKER,
      status: "error",
      span_kind: "server",
    });
    expect(traces.data.spans).toEqual([]);
    expect(traces.data.note).toBe(
      "No server spans match these filters in this window, but consumer spans do: set span_kind to see them.",
    );
    const compared = await run("fulfillment-delay", "compare_attributes", {
      cohort: "errors",
      service: WORKER,
      span_kind: "server",
    });
    expect(compared.data).toMatchObject({ target_count: 0, comparison_count: 0, attributes: [] });
    expect(compared.data.note).toBe(
      "No server spans match these filters in this window, but client and consumer spans do: set span_kind to see them.",
    );
  });

  it("tells no spans at all from no spans in the cohort", async () => {
    const none = await run("fulfillment-delay", "compare_attributes", {
      cohort: "errors",
      service: "payments-db",
    });
    expect(none.data.note).toBe("No spans of any kind match these filters in this window.");
    const healthy = await run("fulfillment-delay", "compare_attributes", {
      cohort: "errors",
      service: "web-frontend",
    });
    expect(healthy.data.target_count).toBe(0);
    expect(healthy.data.comparison_count).toBeGreaterThan(100);
    expect(healthy.data.note).toBe(
      `None of the ${healthy.data.comparison_count} spans that match these filters is in the cohort.`,
    );
    const database = await run("fulfillment-delay", "search_traces", { service: "payments-db" });
    expect(database.data).toMatchObject({
      spans: [],
      note: "No spans of any kind match these filters in this window.",
    });
  });

  it("returns the same spans as before for a service with server spans", async () => {
    for (const id of ["checkout-latency", "order-latency-slo"]) {
      for (const args of [
        { service: "web-frontend" },
        { service: "inventory-service", status: "error" },
        { service: "payment-service", status: "ok", limit: 20 },
      ]) {
        const byDefault = await run(id, "search_traces", args);
        const server = await run(id, "search_traces", { ...args, span_kind: "server" });
        expect(byDefault.data.spans).toEqual(server.data.spans);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// P7, P29, P56, P30, P39: compare_attributes says what it measured
// ---------------------------------------------------------------------------

describe("compare_attributes", () => {
  const P95 = "spans slower than 1.5x their operation's baseline p95";
  const MEDIAN = "spans slower than 2x their operation's median duration in this window";
  const iso = (t: number) => new Date(t).toISOString();
  const quantile = (xs: number[], p: number) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[
      Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
    ]!;
  };
  const serverSpans = (id: string, service: string, start: number, end: number) =>
    scenario(id).g.dataset.spans.filter(
      (s) => s.service === service && s.kind === "server" && s.start >= start && s.start < end,
    );

  it("names the threshold it used when the baseline window holds no telemetry", async () => {
    // A window that starts where the data starts: the hour before it is empty.
    for (const [id, service] of [
      ["order-latency-slo", "inventory-service"],
      ["checkout-latency", "payment-service"],
      ["checkout-errors-timeouts", "checkout-service"],
    ] as const) {
      const s = scenario(id);
      const { coverage } = s.g.dataset;
      const { data } = await run(id, "compare_attributes", {
        cohort: "slow",
        service,
        start: "now-60m",
      });
      expect(data.baseline_window, id).toBeNull();
      expect(data.cohort, id).toBe(MEDIAN);
      expect(data.note ?? "").toContain(
        `No telemetry in the baseline window (${iso(coverage.start - 60 * MIN)} to ${iso(coverage.start)}), so there is no baseline p95: the threshold is twice each operation's median duration in the window itself. Telemetry covers ${iso(coverage.start)} to ${iso(coverage.end)}.`,
      );
      // The label is true: the cohort is the spans over twice their operation's median.
      const spans = serverSpans(id, service, coverage.start, coverage.end);
      let slow = 0;
      for (const operation of new Set(spans.map((x) => x.name))) {
        const durations = spans.filter((x) => x.name === operation).map((x) => x.duration);
        const limit = 2 * quantile(durations, 50);
        slow += durations.filter((d) => d > limit).length;
      }
      expect(data.target_count, id).toBe(slow);
      expect(data.target_count + data.comparison_count).toBe(spans.length);
    }
  });

  it("names the threshold it would use when the window holds no spans", async () => {
    // payments-db has no entry spans of its own, so no threshold was used at all.
    const id = "checkout-latency";
    const empty = await run(id, "compare_attributes", {
      cohort: "slow",
      service: "payments-db",
      start: "now-60m",
    });
    expect(empty.data).toMatchObject({
      baseline_window: null,
      cohort: MEDIAN,
      target_count: 0,
      comparison_count: 0,
    });
    // With telemetry in the baseline window, its p95 is what would be used.
    const covered = await run(id, "compare_attributes", { cohort: "slow", service: "payments-db" });
    expect(covered.data.baseline_window).not.toBeNull();
    expect(covered.data.cohort).toBe(P95);
  });

  it("keeps the baseline p95 label when that is what it used, and reports the window it read", async () => {
    const id = "order-latency-slo";
    const s = scenario(id);
    const { coverage } = s.g.dataset;
    const { data } = await run(id, "compare_attributes", {
      cohort: "slow",
      service: "inventory-service",
    });
    expect(data.cohort).toBe(P95);
    // The hour before a 15-minute window reaches 15 minutes before the data: 45 minutes are read.
    expect(data.baseline_window).toEqual({
      start: iso(coverage.start),
      end: iso(s.now - 15 * MIN),
    });
    expect(data.note ?? "").not.toMatch(/baseline/);
    const baseline = serverSpans(id, "inventory-service", coverage.start, s.now - 15 * MIN);
    const limit =
      1.5 *
      quantile(
        baseline.map((x) => x.duration),
        95,
      );
    const spans = serverSpans(id, "inventory-service", s.now - 15 * MIN, s.now);
    expect(data.target_count).toBe(spans.filter((x) => x.duration > limit).length);

    // A baseline inside the data is reported as it was asked for.
    const inside = await run(id, "compare_attributes", {
      cohort: "slow",
      service: "inventory-service",
      baseline_start: "now-50m",
      baseline_end: "now-20m",
    });
    expect(inside.data.cohort).toBe(P95);
    expect(inside.data.baseline_window).toEqual({
      start: iso(s.now - 50 * MIN),
      end: iso(s.now - 20 * MIN),
    });
  });

  it("says so when only some operations have a baseline", async () => {
    // `steady` has 30 spans in the baseline, `rare` has 5: too few for a p95.
    const T = Date.UTC(2026, 0, 1, 12, 0);
    let n = 0;
    const mk = (name: string, start: number, duration: number): Span => ({
      traceId: (++n).toString(16).padStart(32, "0"),
      spanId: n.toString(16).padStart(16, "0"),
      name,
      kind: "server",
      service: "svc",
      start,
      duration,
      status: "unset",
      attributes: {},
      resource: { "service.version": duration > 50 ? "2" : "1" },
    });
    const spans: Span[] = [];
    for (let i = 0; i < 30; i++) spans.push(mk("steady", T + i * 1000, 10));
    for (let i = 0; i < 5; i++) spans.push(mk("rare", T + i * 1000, 10));
    for (let i = 0; i < 20; i++) {
      spans.push(mk("steady", T + 30 * MIN + i * 1000, i < 12 ? 100 : 10));
      spans.push(mk("rare", T + 30 * MIN + i * 1000, i < 4 ? 100 : 10));
    }
    const dataset: TelemetryDataset = {
      environment: "test",
      coverage: { start: T, end: T + 60 * MIN },
      spans,
      logs: [],
      metrics: [],
      changes: [],
    };
    const outcome = await runTool(
      getTool("compare_attributes")!,
      {
        cohort: "slow",
        start: iso(T + 30 * MIN),
        end: iso(T + 60 * MIN),
        baseline_start: iso(T),
        baseline_end: iso(T + 30 * MIN),
      },
      { backend: new MemoryTelemetryBackend(dataset), now: () => T + 60 * MIN },
    );
    const data = JSON.parse(outcome.text);
    expect(data.cohort).toBe(
      "spans slower than 1.5x their operation's baseline p95, or than 2x their operation's median duration in this window for the 1 of 2 operations with too little baseline",
    );
    expect(data.note ?? "").toContain(
      "The baseline window holds under 20 spans of 1 of the 2 operations, too few for a p95: there the threshold is twice the operation's median duration in the window itself.",
    );
    // steady: over 1.5 x 10 ms; rare: over 2 x its median of 10 ms.
    expect(data.target_count).toBe(16);
    expect(data.attributes[0]).toMatchObject({ key: "service.version", score: 1 });
  });

  it("says when there is next to nothing to compare the cohort with", async () => {
    // checkout-latency: every checkout of the incident's 15 minutes is slow.
    const { data } = await run("checkout-latency", "compare_attributes", {
      cohort: "slow",
      service: "web-frontend",
      operation: "POST /checkout",
    });
    expect(data.target_count).toBeGreaterThan(100);
    expect(data.comparison_count).toBeLessThan(10);
    expect(data.comparison_count).toBeGreaterThan(0);
    const total = data.target_count + data.comparison_count;
    expect(data.note ?? "").toContain(
      `Only ${data.comparison_count} of the ${total} spans ${data.comparison_count === 1 ? "is" : "are"} outside the cohort, too few to compare with: comparison_share and score mean little here. A longer window gives the comparison more spans.`,
    );
    // It comes before the rows it is about.
    expect(Object.keys(data).indexOf("note")).toBeLessThan(Object.keys(data).indexOf("attributes"));

    // With a threshold that every span passes there is nothing at all to compare with.
    const all = await run("checkout-latency", "compare_attributes", {
      cohort: "slow",
      service: "web-frontend",
      operation: "POST /checkout",
      slow_threshold_ms: 0.001,
    });
    expect(all.data.comparison_count).toBe(0);
    expect(all.data.note ?? "").toContain(
      "Every span in this window is in the cohort, so there is nothing to compare it with: the rows only describe the cohort.",
    );
  });

  it("says when the cohort is a handful of spans", async () => {
    const { data } = await run("checkout-latency", "compare_attributes", {
      cohort: "slow",
      service: "web-frontend",
      operation: "POST /checkout",
      slow_threshold_ms: 4700,
    });
    expect(data.target_count).toBeGreaterThan(0);
    expect(data.target_count).toBeLessThan(10);
    const total = data.target_count + data.comparison_count;
    expect(data.note ?? "").toContain(
      `Only ${data.target_count} of the ${total} spans ${data.target_count === 1 ? "is" : "are"} in the cohort, too few to show what its spans have in common`,
    );
  });

  it("says nothing of the kind when both groups are large enough", async () => {
    const slow = await run("order-latency-slo", "compare_attributes", {
      cohort: "slow",
      service: "inventory-service",
    });
    expect(slow.data.target_count).toBeGreaterThanOrEqual(10);
    expect(slow.data.comparison_count).toBeGreaterThanOrEqual(10);
    expect(slow.data.note ?? "").not.toMatch(/too few|nothing to compare/);
    const errors = await run("fulfillment-delay", "compare_attributes", {
      cohort: "errors",
      span_kind: "consumer",
    });
    expect(errors.data.comparison_count).toBeGreaterThanOrEqual(10);
    expect(errors.data.note ?? "").not.toMatch(/too few|nothing to compare/);
  });

  it("marks keys that pick out the same spans as one finding", async () => {
    // The canary of order-latency-slo is one pod: its version, pod, instance, node and zone are
    // on the same spans in the incident's window. Nothing in the data ranks one above another.
    const { data } = await run("order-latency-slo", "compare_attributes", {
      cohort: "slow",
      service: "inventory-service",
    });
    const tied = [
      "cloud.availability_zone",
      "k8s.node.name",
      "k8s.pod.name",
      "service.instance.id",
      "service.version",
    ];
    const rows = data.attributes.filter((a: any) => tied.includes(a.key));
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.score).toBe(rows[0].score);
      expect(new Set([row.key, ...(row.same_spans_as ?? [])])).toEqual(new Set(tied));
      expect(row.values[0]).toMatchObject({
        target_count: rows[0].values[0].target_count,
        comparison_count: rows[0].values[0].comparison_count,
      });
      // Said before the values, so a reader meets it before the first value.
      expect(Object.keys(row)).toEqual(["key", "score", "same_spans_as", "values"]);
    }
    expect(data.note ?? "").toContain(
      "Rows that list each other in same_spans_as are one finding under several keys: their first values are on exactly the same spans, and their order means nothing.",
    );

    // Over the hour the zone and the node hold other pods too: they part from the version.
    const hour = await run("order-latency-slo", "compare_attributes", {
      cohort: "slow",
      service: "inventory-service",
      start: "now-30m",
    });
    const byKey = new Map<string, any>(hour.data.attributes.map((a: any) => [a.key, a]));
    expect(new Set(byKey.get("service.version").same_spans_as)).toEqual(
      new Set(["k8s.pod.name", "service.instance.id"]),
    );
    expect(byKey.get("cloud.availability_zone").same_spans_as).toEqual(["k8s.node.name"]);
    expect(byKey.get("cloud.availability_zone").score).toBeLessThan(
      byKey.get("service.version").score,
    );
  });

  it("leaves rows that stand alone as they were", async () => {
    const { data } = await run("fulfillment-delay", "compare_attributes", {
      cohort: "errors",
      span_kind: "consumer",
    });
    expect(data.attributes[0]).toMatchObject({ key: "event.schema.version", score: 1 });
    expect(Object.keys(data.attributes[0])).toEqual(["key", "score", "values"]);
  });

  it("keeps its notes when the limit cuts its rows", async () => {
    const full = (await whole("checkout-latency", "compare_attributes", { cohort: "slow" })).data;
    const { data } = await run("checkout-latency", "compare_attributes", { cohort: "slow" }, CAP);
    expect(data.attributes.length).toBeLessThan(full.attributes.length);
    expect(full.note ?? "").toMatch(/same_spans_as/);
    expect(data.note).toBe(full.note);
    expect(data.omitted ?? "").toContain(
      `${full.attributes.length - data.attributes.length} of ${full.attributes.length} attributes left out`,
    );
  });
});
