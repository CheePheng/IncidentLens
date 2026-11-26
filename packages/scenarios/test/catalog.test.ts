import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  defaultAnchor,
  generateScenario,
  getGroundTruth,
  getScenario,
  getScenarioDefinition,
  hasScenario,
  listScenarios,
  ROOT_CAUSE_CATEGORIES,
} from "../src/index.js";

const ids = listScenarios().map((s) => s.id);
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

describe("catalog", () => {
  it("contains the seven planned scenarios with unique ids and seeds", () => {
    expect(ids.sort()).toEqual(
      [
        "api-latency-broad",
        "checkout-error-rate",
        "checkout-errors-timeouts",
        "checkout-latency",
        "fulfillment-delay",
        "order-latency-slo",
        "product-page-latency",
      ].sort(),
    );
    const seeds = ids.map((id) => getScenarioDefinition(id).seed);
    expect(new Set(seeds).size).toBe(seeds.length);
  });

  it("exposes a public view without ground truth, faults or changes", () => {
    for (const info of listScenarios()) {
      expect(Object.keys(info).sort()).toEqual(["alert", "difficulty", "id", "tags", "title"]);
      expect(Object.keys(info.alert).sort()).toEqual([
        "description",
        "name",
        "service",
        "severity",
      ]);
      expect(getScenario(info.id)).toEqual(info);
    }
  });

  it("throws for unknown ids", () => {
    expect(hasScenario("nope")).toBe(false);
    expect(() => getScenario("nope")).toThrow(/unknown scenario/);
    expect(() => generateScenario("nope")).toThrow(/unknown scenario/);
  });

  it("has well-formed ground truth", () => {
    for (const id of ids) {
      const def = getScenarioDefinition(id);
      const gt = getGroundTruth(id);
      expect(gt.categories.length).toBeGreaterThan(0);
      for (const c of gt.categories) expect(ROOT_CAUSE_CATEGORIES).toContain(c);
      expect(gt.acceptableComponents ?? [gt.component]).toContain(gt.component);
      if (gt.triggeringChangeId) {
        expect(def.changes.map((c) => c.id)).toContain(gt.triggeringChangeId);
      }
      // The alert fires after the fault starts and while data is still being collected.
      expect(def.alert.firedAt).toBeGreaterThan(0);
      expect(def.alert.firedAt).toBeLessThan(def.window.after);
    }
  });

  it("uses distinct default anchors aligned to the minute", () => {
    const anchors = ids.map(defaultAnchor);
    expect(new Set(anchors).size).toBe(anchors.length);
    for (const a of anchors) expect(a % 60_000).toBe(0);
  });
});

describe("generation", () => {
  it("is deterministic for the same anchor", () => {
    for (const id of ids) {
      expect(digest(generateScenario(id).dataset)).toBe(digest(generateScenario(id).dataset));
    }
  });

  it("shifts all timestamps when the anchor changes", () => {
    const a = generateScenario("checkout-latency");
    const shift = 3 * 24 * 60 * 60_000;
    const b = generateScenario("checkout-latency", { anchor: a.anchor + shift + 12_345 });
    expect(b.anchor).toBe(a.anchor + shift); // rounded down to the minute
    expect(b.dataset.spans).toHaveLength(a.dataset.spans.length);
    expect(b.dataset.spans[100]!.start - a.dataset.spans[100]!.start).toBeCloseTo(shift, 3);
    expect(b.dataset.changes.map((c) => c.time - shift)).toEqual(
      a.dataset.changes.map((c) => c.time),
    );
    expect(b.brief.alert.firedAt - a.brief.alert.firedAt).toBe(shift);
  });

  it("produces a brief whose times are consistent with the data", () => {
    for (const id of ids) {
      const { brief, dataset, anchor } = generateScenario(id);
      const def = getScenarioDefinition(id);
      expect(brief.dataCoverage).toEqual(dataset.coverage);
      expect(brief.now).toBe(dataset.coverage.end);
      expect(brief.alert.firedAt).toBe(anchor + def.alert.firedAt * 60_000);
      expect(dataset.coverage.start).toBe(anchor - def.window.before * 60_000);
      for (const s of dataset.spans) {
        expect(s.start).toBeGreaterThanOrEqual(dataset.coverage.start);
        expect(s.start + s.duration).toBeLessThanOrEqual(dataset.coverage.end);
      }
      for (const l of dataset.logs) expect(l.time).toBeLessThan(dataset.coverage.end);
    }
  });

  it("produces well-formed traces", () => {
    const { dataset } = generateScenario("fulfillment-delay");
    const byTrace = new Map<string, Set<string>>();
    for (const s of dataset.spans) {
      expect(s.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(s.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(s.duration).toBeGreaterThan(0);
      const set = byTrace.get(s.traceId) ?? new Set();
      set.add(s.spanId);
      byTrace.set(s.traceId, set);
    }
    for (const s of dataset.spans) {
      if (s.parentSpanId) expect(byTrace.get(s.traceId)!.has(s.parentSpanId)).toBe(true);
    }
    // Every trace has exactly one root.
    const roots = new Map<string, number>();
    for (const s of dataset.spans)
      if (!s.parentSpanId) roots.set(s.traceId, (roots.get(s.traceId) ?? 0) + 1);
    expect([...roots.values()].every((n) => n === 1)).toBe(true);
    expect(roots.size).toBe(byTrace.size);
  });
});

describe("ground truth does not leak into generated data", () => {
  for (const id of ids) {
    it(id, () => {
      const { dataset, brief } = generateScenario(id);
      const def = getScenarioDefinition(id);
      const text = JSON.stringify({ dataset, brief });
      expect(dataset.environment).toMatch(/^shop-prod-[0-9a-f]{4}$/);
      expect(text).not.toContain(id);
      expect(text).not.toContain(def.groundTruth.description);
      for (const f of def.faults) expect(text).not.toContain(`"${f.id}"`);
      for (const word of [
        "groundTruth",
        "ground_truth",
        "root cause category",
        "red herring",
        "redHerring",
      ]) {
        expect(text.toLowerCase()).not.toContain(word.toLowerCase());
      }
    });
  }
});
