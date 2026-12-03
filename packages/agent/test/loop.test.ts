import { getGroundTruth, listScenarios } from "@incidentlens/scenarios";
import { afterEach, describe, expect, it } from "vitest";
import {
  type InvestigationEvent,
  type InvestigationState,
  type ModelRequest,
  runInvestigation,
  ScriptedModelClient,
  type ScriptStep,
  textBlock,
} from "../src/index.js";
import { BRIEF, call, ok, results, scenarioConnection, stubTools, validReport } from "./helpers.js";

const noSleep = async () => {};
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

/** Script: look at changes, record the pool change as evidence, report it. */
const happyScript: ScriptStep[] = [
  () => [
    textBlock("Checking recent changes."),
    call("load_skill", { name: "triage-incident" }),
    call("list_changes", {}),
  ],
  ({ request }) => {
    const changes = results(request).find((r) => r.name === "list_changes")!;
    return [
      call("update_plan", {
        hypotheses: [{ statement: "The payment-service config change caused it", status: "open" }],
        next_steps: ["Record evidence"],
      }),
      call("record_finding", {
        statement: "A config change hit payment-service.",
        call_id: changes.callId,
        quote: '"id":"chg-4417"',
      }),
    ];
  },
  () => [
    call(
      "submit_report",
      validReport(["F1"], {
        root_cause: {
          ...validReport([]).root_cause,
          triggering_change_id: "chg-4417",
          finding_ids: ["F1"],
        },
      }),
    ),
  ],
];

describe("runInvestigation over the real MCP server", () => {
  it("completes with a verified, approval-gated report, events and a trace", async () => {
    const { g, conn } = await scenarioConnection("checkout-latency");
    closers.push(conn.close);
    const events: InvestigationEvent[] = [];
    const res = await runInvestigation({
      model: new ScriptedModelClient(happyScript),
      tools: conn.tools,
      skills: conn.skills,
      brief: g.brief,
      onEvent: (e) => events.push(e),
    });
    expect(res.status).toBe("completed");
    expect(res.turns).toBe(3);
    expect(res.findings).toEqual([
      expect.objectContaining({ id: "F1", call_id: "C1", verified: true }),
    ]);
    expect(res.report!.root_cause.triggering_change_id).toBe("chg-4417");
    expect(res.report!.remediation[0]).toMatchObject({ requires_approval: true });
    // Whether a step proposes a destructive command is worked out where the report is shown.
    expect(res.report!.remediation[0]).not.toHaveProperty("destructive");
    expect(res.plan!.hypotheses).toHaveLength(1);
    expect(res.toolCalls.map((c) => c.tool)).toEqual(["list_changes"]);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("started");
    expect(types).toEqual(
      expect.arrayContaining([
        "skill_loaded",
        "tool_call",
        "tool_result",
        "plan_updated",
        "finding_recorded",
        "report_submitted",
      ]),
    );
    expect(types.at(-1)).toBe("finished");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));

    const names = res.trace.spans.map((s) => s.name);
    expect(names.filter((n) => n.startsWith("chat "))).toHaveLength(3);
    expect(names).toContain("execute_tool list_changes");
    const root = res.trace.spans.find((s) => s.name === "invoke_agent incidentlens")!;
    expect(root.attributes["incidentlens.status"]).toBe("completed");
    expect(res.trace.spans.every((s) => s.end !== undefined)).toBe(true);
  });

  it("tool results carry call ids and the model sees untrusted-content notices", async () => {
    const { g, conn } = await scenarioConnection("checkout-errors-timeouts");
    closers.push(conn.close);
    let seen = "";
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        () => [call("search_logs", { services: ["api-gateway"], min_severity: "ERROR" })],
        ({ request }) => {
          seen = results(request)[0]!.text;
          return [textBlock("done")];
        },
      ]),
      tools: conn.tools,
      brief: g.brief,
    });
    expect(seen).toContain("_untrusted_content");
    expect(res.status).toBe("incomplete");
  });
});

describe("runInvestigation harness rules", () => {
  it("rejects reports that cite unverified findings or unknown change ids, then accepts a fixed one", async () => {
    const tools = stubTools({ list_changes: () => ok({ changes: [{ id: "chg-1" }] }) });
    const events: InvestigationEvent[] = [];
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        () => [call("list_changes")],
        () => [
          call("record_finding", { statement: "bad quote", call_id: "C1", quote: "chg-999" }),
          call("record_finding", { statement: "good quote", call_id: "C1", quote: '"id":"chg-1"' }),
        ],
        () => [call("submit_report", validReport(["F1"]))],
        () => [
          call(
            "submit_report",
            validReport(["F2"], {
              root_cause: { ...validReport(["F2"]).root_cause, triggering_change_id: "chg-404" },
            }),
          ),
        ],
        () => [call("submit_report", validReport(["F2"]))],
      ]),
      tools,
      brief: BRIEF,
      onEvent: (e) => events.push(e),
    });
    expect(res.status).toBe("completed");
    const rejections = events.filter((e) => e.type === "report_rejected");
    expect(rejections).toHaveLength(2);
    expect(JSON.stringify(rejections[0])).toContain("F1 is not verified");
    expect(JSON.stringify(rejections[1])).toContain("chg-404");
    expect(res.findings.map((f) => f.verified)).toEqual([false, true]);
  });

  it("only exposes read-only tools and refuses anything else", async () => {
    const tools = stubTools({ list_changes: () => ok({ changes: [] }) }, [
      {
        name: "restart_service",
        description: "restarts",
        inputSchema: { type: "object" },
        readOnly: false,
      },
    ]);
    let offered: string[] = [];
    let refusal = "";
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        ({ request }) => {
          offered = request.tools.map((t) => t.name);
          return [call("restart_service", { name: "auth-service" })];
        },
        ({ request }) => {
          refusal = results(request)[0]!.text;
          return [textBlock("ok")];
        },
        () => [textBlock("still nothing")],
      ]),
      tools,
      brief: BRIEF,
    });
    expect(offered).toContain("list_changes");
    expect(offered).not.toContain("restart_service");
    expect(offered).toEqual(
      expect.arrayContaining(["update_plan", "record_finding", "submit_report"]),
    );
    expect(refusal).toMatch(/disallowed/);
    expect(tools.calls).toEqual([]);
    expect(res.status).toBe("incomplete");
  });

  it("nudges once when the model stops without a report, then ends incomplete", async () => {
    let nudge = "";
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        () => [textBlock("I think it is the database.")],
        ({ request }) => {
          const last = request.messages.at(-1)!;
          nudge = typeof last.content === "string" ? last.content : "";
          return [textBlock("Still thinking.")];
        },
      ]),
      tools: stubTools({}),
      brief: BRIEF,
    });
    expect(nudge).toMatch(/submit_report/);
    expect(res).toMatchObject({
      status: "incomplete",
      reason: "the model stopped without submitting a report",
      report: null,
    });
  });

  it("enforces tool-call and turn budgets", async () => {
    const tools = stubTools({ list_changes: () => ok({ changes: [] }) });
    let second = "";
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        () => [call("list_changes")],
        () => [call("list_changes")],
        ({ request }) => {
          second = results(request)[1]!.text;
          return [call("list_changes")];
        },
      ]),
      tools,
      brief: BRIEF,
      budgets: { maxToolCalls: 1, maxTurns: 3 },
    });
    expect(tools.calls).toHaveLength(1);
    expect(second).toMatch(/budget is used up/);
    expect(res.status).toBe("incomplete");
    expect(res.reason).toMatch(/turn budget/);
  });

  it("retries transient tool errors and records one call", async () => {
    let attempts = 0;
    const tools = stubTools({
      list_changes: () => {
        attempts++;
        return attempts < 3
          ? {
              text: JSON.stringify({
                error: { code: "backend_unavailable", message: "x", transient: true },
              }),
              isError: true,
            }
          : ok({ changes: [] });
      },
    });
    const sleeps: number[] = [];
    const res = await runInvestigation({
      model: new ScriptedModelClient([() => [call("list_changes")], () => [textBlock("done")]]),
      tools,
      brief: BRIEF,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ attempts: 3, isError: false });
    expect(sleeps).toEqual([200, 400]);
  });

  it("returns persistent tool errors to the model without retrying", async () => {
    let attempts = 0;
    const tools = stubTools({
      get_trace: () => {
        attempts++;
        return {
          text: JSON.stringify({
            error: { code: "invalid_arguments", message: "bad", transient: false },
          }),
          isError: true,
        };
      },
    });
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        () => [call("get_trace", { trace_id: "x" })],
        () => [textBlock("done")],
      ]),
      tools,
      brief: BRIEF,
      sleep: noSleep,
    });
    expect(attempts).toBe(1);
    expect(res.toolCalls[0]!.isError).toBe(true);
  });

  it("stops on refusal and does not run tool calls cut off by max_tokens", async () => {
    const tools = stubTools({ list_changes: () => ok({}) });
    const truncated = await runInvestigation({
      model: new ScriptedModelClient([
        () => ({ content: [call("list_changes")], stop_reason: "max_tokens" }),
        () => ({ content: [textBlock("")], stop_reason: "refusal" }),
      ]),
      tools,
      brief: BRIEF,
    });
    expect(tools.calls).toEqual([]);
    expect(truncated.status).toBe("incomplete");
    expect(truncated.reason).toMatch(/refusal/);
  });

  it("accounts cost and stops at the cost budget", async () => {
    const usage = {
      input_tokens: 100_000,
      output_tokens: 10_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    const res = await runInvestigation({
      model: new ScriptedModelClient(
        [() => [call("list_changes")], () => [call("list_changes")], () => [call("list_changes")]],
        "claude-opus-5-5",
        usage,
      ),
      tools: stubTools({ list_changes: () => ok({}) }),
      brief: BRIEF,
      budgets: { maxCostUsd: 1 },
    });
    // Each turn costs 0.4 + 0.2 = $0.60, so the third turn is not started.
    expect(res.turns).toBe(2);
    expect(res.costUsd).toBeCloseTo(1.2, 6);
    expect(res.reason).toMatch(/cost budget/);
  });

  it("compacts into a new session when the prompt grows too large, keeping findings", async () => {
    const usage = (input: number) => ({
      input_tokens: input,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    const events: InvestigationEvent[] = [];
    const compacted = (request: ModelRequest) =>
      String(request.messages[0]!.content).includes("was compacted");
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        // After compaction the conversation restarts, so the script index restarts at 0.
        ({ request }) =>
          compacted(request)
            ? { content: [call("submit_report", validReport(["F1"]))], usage: usage(50) }
            : { content: [call("list_changes")], usage: usage(100) },
        () => ({
          content: [call("record_finding", { statement: "s", call_id: "C1", quote: '"chg-1"' })],
          usage: usage(500),
        }),
      ]),
      tools: stubTools({ list_changes: () => ok({ changes: ["chg-1"] }) }),
      brief: BRIEF,
      budgets: { compactAtPromptTokens: 400 },
      onEvent: (e) => {
        events.push(e);
      },
    });
    expect(events.filter((e) => e.type === "compacted")).toHaveLength(1);
    expect(res.status).toBe("completed");
    expect(res.state.session).toBe(2);
    const compactedPrompt = String(res.state.messages[0]!.content);
    expect(compactedPrompt).toContain("F1 (verified, from C1)");
    expect(compactedPrompt).toContain("<incident>");
    expect(compactedPrompt).toContain("- C1 list_changes {}");
    expect(res.report!.root_cause.finding_ids).toEqual(["F1"]);
  });

  it("resumes from a checkpoint to the same result as an uninterrupted run", async () => {
    const tools = () => stubTools({ list_changes: () => ok({ changes: [{ id: "chg-1" }] }) });
    const script: ScriptStep[] = [
      () => [call("list_changes")],
      () => [call("record_finding", { statement: "s", call_id: "C1", quote: '"id":"chg-1"' })],
      () => [call("submit_report", validReport(["F1"]))],
    ];
    const full = await runInvestigation({
      model: new ScriptedModelClient(script),
      tools: tools(),
      brief: BRIEF,
    });

    let saved: InvestigationState | undefined;
    const crash = new Error("evicted");
    await expect(
      runInvestigation({
        model: new ScriptedModelClient(script),
        tools: tools(),
        brief: BRIEF,
        checkpoint: (s) => {
          saved = s;
          if (s.turns === 2) throw crash;
        },
      }),
    ).rejects.toBe(crash);
    expect(saved!.turns).toBe(2);
    const resumedEvents: InvestigationEvent[] = [];
    const resumed = await runInvestigation({
      model: new ScriptedModelClient(script),
      tools: tools(),
      brief: BRIEF,
      resume: saved!,
      onEvent: (e) => resumedEvents.push(e),
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.turns).toBe(full.turns);
    expect(resumed.report).toEqual(full.report);
    expect(resumed.findings).toEqual(full.findings);
    expect(resumed.toolCalls.map((c) => c.output)).toEqual(full.toolCalls.map((c) => c.output));
    expect(resumedEvents[0]).toMatchObject({ type: "started", resumed: true });
    expect(resumedEvents[0]!.seq).toBeGreaterThan(1);
  });
});

describe("ground truth isolation", () => {
  it("never puts ground truth into the system prompt or the first message", async () => {
    for (const { id } of listScenarios()) {
      const { g, conn } = await scenarioConnection(id);
      closers.push(conn.close);
      let seen = "";
      await runInvestigation({
        model: new ScriptedModelClient([
          ({ request }) => {
            seen =
              request.system + JSON.stringify(request.messages) + JSON.stringify(request.tools);
            return [textBlock("stop")];
          },
          () => [textBlock("stop")],
        ]),
        tools: conn.tools,
        skills: conn.skills,
        brief: g.brief,
      });
      const truth = getGroundTruth(id);
      expect(seen).not.toContain(id);
      expect(seen).not.toContain(truth.description);
      if (truth.triggeringChangeId) expect(seen).not.toContain(truth.triggeringChangeId);
      expect(seen).toContain(g.brief.alert.name);
    }
  });
});
