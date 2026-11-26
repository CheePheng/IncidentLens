import { listScenarios } from "@incidentlens/scenarios";
import { afterEach, describe, expect, it } from "vitest";
import { BaselineModelClient, runInvestigation } from "../src/index.js";
import { scenarioConnection } from "./helpers.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

async function run(id: string) {
  const { g, conn } = await scenarioConnection(id);
  closers.push(conn.close);
  return runInvestigation({
    model: new BaselineModelClient(),
    tools: conn.tools,
    skills: conn.skills,
    brief: g.brief,
  });
}

// These tests check that the baseline runs the whole pipeline. Whether its
// conclusions are right is measured by the evals, not asserted here.
describe("rule-based baseline", () => {
  for (const { id } of listScenarios()) {
    it(`${id}: completes with only verified findings and a valid report`, async () => {
      const res = await run(id);
      expect(res.status).toBe("completed");
      expect(res.findings.length).toBeGreaterThan(0);
      expect(res.findings.every((f) => f.verified)).toBe(true);
      expect(res.report!.root_cause.finding_ids.length).toBeGreaterThan(0);
      expect(res.report!.remediation.every((r) => r.requires_approval)).toBe(true);
      expect(res.costUsd).toBe(0);
    });
  }

  it("is deterministic", async () => {
    const a = await run("checkout-latency");
    const b = await run("checkout-latency");
    expect(a.report).toEqual(b.report);
    expect(a.toolCalls.map((c) => [c.tool, c.args])).toEqual(
      b.toolCalls.map((c) => [c.tool, c.args]),
    );
  });
});
