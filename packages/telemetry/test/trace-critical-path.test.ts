/**
 * The critical path of a trace, log templates for identifiers without a digit, and attribute
 * comparisons whose keys pick out the same spans.
 */
import { describe, expect, it } from "vitest";
import { compareAttributes, logTemplate, type Span, summarizeTrace } from "../src/index.js";
import { span, T0 } from "./fixtures.js";

const TRACE = "c".repeat(32);

/** A span of the test trace: `at` and `ms` are milliseconds from the trace start. */
function sp(name: string, at: number, ms: number, parent?: Span, extra: Partial<Span> = {}): Span {
  return span({
    traceId: TRACE,
    service: "svc",
    name,
    kind: parent ? "client" : "server",
    start: T0 + at,
    duration: ms,
    ...(parent ? { parentSpanId: parent.spanId } : {}),
    ...extra,
  });
}

/** Names of the rows on the critical path, in tree order. */
function critical(spans: Span[]): string[] {
  return summarizeTrace(TRACE, spans)!
    .nodes.filter((n) => n.onCriticalPath)
    .map((n) => n.name);
}

describe("critical path", () => {
  it("marks calls made one after another, not only the one that finishes last", () => {
    // B holds 490 of the 505 ms; C is a short call after it. Each starts when the one before ends.
    const root = sp("root", 0, 505);
    const a = sp("A", 0, 10, root);
    const b = sp("B", 10, 490, root);
    const c = sp("C", 500, 2, root);
    expect(critical([root, a, b, c])).toEqual(["root", "A", "B", "C"]);
  });

  it("goes into every call on the path, down to the leaves", () => {
    const root = sp("root", 0, 100);
    const first = sp("first", 0, 60, root);
    const firstQuery = sp("first query", 5, 50, first);
    const second = sp("second", 60, 40, root);
    const secondQuery = sp("second query", 62, 30, second);
    const secondLate = sp("second late", 92, 5, second);
    expect(critical([root, first, firstQuery, second, secondQuery, secondLate])).toEqual([
      "root",
      "first",
      "first query",
      "second",
      "second query",
      "second late",
    ]);
  });

  it("leaves out a call that ran beside a longer one", () => {
    // fast and slow start together; the parent waits for slow, then calls after.
    const root = sp("root", 0, 200);
    const fast = sp("fast", 10, 20, root);
    const slow = sp("slow", 10, 150, root);
    const after = sp("after", 160, 30, root);
    expect(critical([root, fast, slow, after])).toEqual(["root", "slow", "after"]);
  });

  it("takes the longer of two calls that end together", () => {
    const root = sp("root", 0, 100);
    const long = sp("long", 10, 80, root);
    const short = sp("short", 70, 20, root);
    expect(critical([root, long, short])).toEqual(["root", "long"]);
  });

  it("still joins calls whose times differ by rounding", () => {
    // Epoch milliseconds hold about a quarter of a microsecond, so start + duration of the first
    // call lands one step after the start of the second, although they were made back to back.
    const root = sp("root", 0, 1);
    const a = sp("A", 0.1, 0.3, root);
    const b = sp("B", 0.4, 0.5, root);
    expect(a.start + a.duration).toBeGreaterThan(b.start);
    expect(a.start + a.duration - b.start).toBeLessThan(0.001);
    expect(critical([root, a, b])).toEqual(["root", "A", "B"]);
  });

  it("marks a collapsed row of repeated calls when any of them is on the path", () => {
    // Three attempts that overlap: only the last to finish is on the path, and the row is keyed by
    // the first.
    const root = sp("root", 0, 100);
    const attempts = [0, 10, 20].map((at) => sp("POST", at, 70, root, { status: "error" }));
    const s = summarizeTrace(TRACE, [root, ...attempts])!;
    expect(s.nodes.map((n) => [n.name, n.repeat, n.onCriticalPath])).toEqual([
      ["root", 1, true],
      ["POST", 3, true],
    ]);
  });

  it("marks five queries run one after another, and the update after them", () => {
    const root = sp("POST /reserve", 0, 100);
    const queries = Array.from({ length: 5 }, (_, i) => sp("SELECT", 1 + i * 10, 8, root));
    const update = sp("UPDATE", 60, 30, root);
    const s = summarizeTrace(TRACE, [update, ...queries, root])!;
    expect(s.nodes.map((n) => [n.name, n.repeat, n.onCriticalPath])).toEqual([
      ["POST /reserve", 1, true],
      ["SELECT", 5, true],
      ["UPDATE", 1, true],
    ]);
  });

  it("follows a call that outlives its caller only as far as the caller waited", () => {
    // The client gives up after 50 ms; the server works on until 120 ms. What the server did
    // before the client gave up held the request up; what it did after did not.
    const root = sp("root", 0, 60);
    const client = sp("call", 5, 50, root, { status: "error" });
    const server = sp("handle", 6, 114, client, { kind: "server" });
    const early = sp("query", 10, 30, server);
    const waiting = sp("lock wait", 40, 75, server);
    const late = sp("cleanup", 116, 3, server);
    expect(critical([root, client, server, early, waiting, late])).toEqual([
      "root",
      "call",
      "handle",
      "query",
      "lock wait",
    ]);
  });

  it("does not mark a call that starts after its caller has ended", () => {
    const root = sp("root", 0, 50);
    const work = sp("work", 5, 40, root);
    const afterwards = sp("async follow-up", 60, 100, root);
    expect(critical([root, work, afterwards])).toEqual(["root", "work"]);
  });

  it("marks a lone span", () => {
    expect(critical([sp("root", 0, 5)])).toEqual(["root"]);
  });

  it("does not go round in a loop when a span id comes back below itself", () => {
    // Ids that repeat in a trace: the grandchild carries the root's id, so the root's children
    // are also the grandchild's. The old walk followed them forever.
    const root = sp("root", 0, 100);
    const child = sp("child", 1, 90, root);
    const grandchild = sp("grandchild", 2, 80, child, { spanId: root.spanId });
    // The map from id to span keeps the last span with an id: the root, which has no parent.
    const s = summarizeTrace(TRACE, [grandchild, child, root])!;
    expect(s.nodes.map((n) => [n.depth, n.name, n.onCriticalPath])).toEqual([
      [0, "root", true],
      [1, "child", true],
      [2, "grandchild", true],
    ]);
    expect(s.truncated).toBe(false);
  });
});

describe("log templates for identifiers without a digit", () => {
  const dead = (key: string) =>
    `Moved message key=${key} to dead-letter topic order-events.dlq after 5 attempts`;

  it("templates the value of key= whether or not it holds a digit", () => {
    const template =
      "Moved message key=<id> to dead-letter topic order-events.dlq after <num> attempts";
    expect(logTemplate(dead("ord_8f3k2zq1ab"))).toBe(template);
    // About 4 in 100 random ten-character keys hold no digit.
    expect(logTemplate(dead("ord_ktrfxzgqfh"))).toBe(template);
    expect(logTemplate(dead("ktrfxzgqfh"))).toBe(template);
  });

  it("does the same for other identifier keys, however the value ends", () => {
    expect(logTemplate("retry order_id=ord_abcdefghij")).toBe("retry order_id=<id>");
    expect(logTemplate("retry orderId=abcdef, attempt 2")).toBe(
      "retry orderId=<id>, attempt <num>",
    );
    expect(logTemplate("(request.id=abcdef) done")).toBe("(request.id=<id>) done");
    expect(logTemplate("x-request-id=abcdef; ID=ghijkl messageKey=mnopqr")).toBe(
      "x-request-id=<id>; ID=<id> messageKey=<id>",
    );
  });

  it("leaves words and other key=value pairs alone", () => {
    for (const line of [
      "Moved message to dead-letter topic order-events.dlq",
      "pool state=idle valid=true paid=false monkey=banana",
      "HikariPool-1 - configuration: minimumIdle=ten",
      "lock_timeout exceeded on order_events",
    ]) {
      expect(logTemplate(line)).toBe(line.replace("HikariPool-1", "<id>"));
    }
  });

  it("keeps the placeholders the other rules set", () => {
    expect(logTemplate("id=42 key=10.1.2.3 trace_id=4bf92f3577b34da6a3ce929d0e0e4736")).toBe(
      "id=<num> key=<ip> trace_id=<hex>",
    );
    expect(logTemplate("key=123e4567-e89b-12d3-a456-426614174000 done")).toBe("key=<uuid> done");
    // A value that another rule replaced only in part stays as that rule left it.
    expect(logTemplate("key=order-123-xyz")).toBe("key=<id>-xyz");
  });

  it("gives one pattern, whatever the key", () => {
    const keys = ["ord_ktrfxzgqfh", "ord_a1b2c3d4e5", "ord_zzzzzzzzzz", "ord_0000000000"];
    expect(new Set(keys.map((k) => logTemplate(dead(k)))).size).toBe(1);
  });
});

describe("attributes that pick out the same spans", () => {
  /**
   * 20 target spans and 40 others. Three keys score 0.6 with 12 target spans and none of the
   * others: `first` and `second` on target spans 0 to 11, `third` on target spans 8 to 19.
   * `first` is a resource attribute, `second` a span attribute.
   */
  function cohorts(names: { first: string; second: string; third: string }) {
    const mk = (i: number, target: boolean): Span =>
      span({
        traceId: `${target ? "a" : "b"}${i}`.padStart(32, "0"),
        service: "svc",
        name: "op",
        kind: "server",
        start: T0 + i,
        duration: 1,
        resource: {
          [names.first]: target && i < 12 ? "hot" : "cold",
          [names.third]: target && i >= 8 ? "late" : "early",
        },
        attributes: { [names.second]: target && i < 12 ? "H" : "C" },
      });
    return {
      target: Array.from({ length: 20 }, (_, i) => mk(i, true)),
      others: Array.from({ length: 40 }, (_, i) => mk(i, false)),
    };
  }

  it("are marked as one finding and kept together", () => {
    // By name, `m` sorts between `a` and `z`.
    const { target, others } = cohorts({ first: "a", second: "z", third: "m" });
    const result = compareAttributes(target, others);
    expect(result.map((r) => [r.key, r.score, r.sameSpansAs])).toEqual([
      ["a", 0.6, ["z"]],
      ["z", 0.6, ["a"]],
      ["m", 0.6, undefined],
    ]);
    for (const r of result) {
      expect(r.values[0]).toMatchObject({ targetCount: 12, baselineCount: 0 });
    }
  });

  it("are the same set whatever the keys are called", () => {
    // The names carry nothing: with the names moved around, the same two keys are one finding.
    for (const names of [
      { first: "a", second: "z", third: "m" },
      { first: "z", second: "a", third: "m" },
      { first: "m", second: "z", third: "a" },
      { first: "service.version", second: "cloud.availability_zone", third: "k8s.pod.name" },
      { first: "cloud.availability_zone", second: "k8s.pod.name", third: "service.version" },
    ]) {
      const { target, others } = cohorts(names);
      const byKey = new Map(compareAttributes(target, others).map((r) => [r.key, r]));
      expect(byKey.get(names.first)!.sameSpansAs).toEqual([names.second]);
      expect(byKey.get(names.second)!.sameSpansAs).toEqual([names.first]);
      expect(byKey.get(names.third)!.sameSpansAs).toBeUndefined();
      const order = [...byKey.keys()];
      expect(
        Math.abs(order.indexOf(names.first) - order.indexOf(names.second)),
        "the two are next to each other",
      ).toBe(1);
    }
  });

  it("need the same spans in the comparison group too", () => {
    // Both values are on the same 12 target spans, but on different spans of the others.
    const mk = (i: number, target: boolean): Span =>
      span({
        traceId: `${target ? "c" : "d"}${i}`.padStart(32, "0"),
        service: "svc",
        name: "op",
        kind: "server",
        start: T0 + i,
        duration: 1,
        resource: {
          left: (target ? i < 12 : i < 5) ? "v" : "-",
          right: (target ? i < 12 : i >= 35) ? "w" : "-",
        },
      });
    const result = compareAttributes(
      Array.from({ length: 20 }, (_, i) => mk(i, true)),
      Array.from({ length: 40 }, (_, i) => mk(i, false)),
    );
    expect(result.map((r) => [r.key, r.score, r.sameSpansAs])).toEqual([
      ["left", 0.475, undefined],
      ["right", 0.475, undefined],
    ]);
  });

  it("leaves a key that stands alone as it was", () => {
    const { target, others } = cohorts({ first: "a", second: "z", third: "m" });
    const alone = compareAttributes(
      target.map((s) => ({ ...s, attributes: {} })),
      others.map((s) => ({ ...s, attributes: {} })),
    );
    expect(alone.map((r) => r.key)).toEqual(["a", "m"]);
    for (const r of alone) expect(r).not.toHaveProperty("sameSpansAs");
  });
});
