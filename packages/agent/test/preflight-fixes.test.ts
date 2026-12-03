/**
 * Regression tests for the bugs the 2026-12-01 pre-flight found in the agent loop, the Workers
 * AI client and the investigate CLI (their numbers are in the test names). Every bug has tests
 * here that failed on the code as it was at b93f874. A few others passed there too, on purpose:
 * they guard what a fix must not change (the report tool's schema, the gateway's size limits,
 * a refused call, a quote that is not in the result).
 * Nothing here calls a model: model replies are scripted, the gateway is a local function and
 * the CLI runs its offline rule-based agent.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateScenario, listScenarios } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import { afterAll, describe, expect, it } from "vitest";
import { HARNESS_PATHS, readHarnessVersion } from "../src/cli/harness.js";
import { exitCodeFor, recordPathProblem, saveRecording } from "../src/cli/record.js";
import {
  type ChatInput,
  type ChatResponse,
  connectInProcess,
  EvidenceLedger,
  failedTurnOf,
  findWorkersAiModel,
  gatewayRunner,
  type InvestigationEvent,
  type InvestigationResult,
  isRunRecording,
  type ModelClient,
  neuronsFor,
  normalizeChangeId,
  OVERVIEW_MESSAGE,
  runInvestigation,
  ScriptedModelClient,
  type ScriptStep,
  textBlock,
  toRecording,
  WORKERS_AI_RUN,
  WorkersAiError,
  WorkersAiModelClient,
} from "../src/index.js";
import { internalToolParams } from "../src/tools.js";
import { BRIEF, call, ok, stubTools, validReport } from "./helpers.js";

const gemma = findWorkersAiModel("gemma-4")!;

const reply = (
  message: { content?: string | null; tool_calls?: unknown[] },
  neurons = 12,
): ChatResponse => ({
  choices: [{ finish_reason: "stop", message: message as never }],
  usage: { prompt_tokens: 1000, completion_tokens: 100, neurons },
});

const fnCall = (id: string, name: string, args: unknown) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

const eventsOf = <T extends InvestigationEvent["type"]>(events: InvestigationEvent[], type: T) =>
  events.filter((e): e is Extract<InvestigationEvent, { type: T }> => e.type === type);

// ---------------------------------------------------------------------------
// P42: the overview hid the alerted route's own symptom
// ---------------------------------------------------------------------------

/** The first request of a Workers AI run, built as the CLI and the browser build it. */
async function firstRequest(scenario: string) {
  const g = generateScenario(scenario);
  const backend = new MemoryTelemetryBackend(g.dataset);
  const conn = await connectInProcess({
    backend,
    incident: g.brief,
    maxOutputChars: WORKERS_AI_RUN.maxOutputChars,
  });
  const inputs: ChatInput[] = [];
  try {
    const res = await runInvestigation({
      model: new WorkersAiModelClient({
        model: "gemma-4",
        keepRecentToolResults: WORKERS_AI_RUN.keepRecentToolResults,
        maxOutputTokens: WORKERS_AI_RUN.maxOutputTokens,
        runner: async (_model, input) => {
          inputs.push(structuredClone(input));
          return reply({ content: "Stopping here." });
        },
      }),
      tools: conn.tools,
      skills: conn.skills,
      brief: g.brief,
      budgets: { ...WORKERS_AI_RUN.budgets(900), maxTurns: 1 },
    });
    return { g, backend, input: inputs[0]!, overview: res.toolCalls };
  } finally {
    await conn.close();
  }
}

interface AnomalyRow {
  signal: string;
  service: string;
  operation?: string;
}

describe("P42: the overview lists request anomalies by operation", () => {
  it("asks find_anomalies by operation and tells the model so", async () => {
    const tools = stubTools({
      find_anomalies: () => ok({ anomalies: [] }),
      list_changes: () => ok({ changes: [] }),
    });
    let first = "";
    await runInvestigation({
      model: new ScriptedModelClient([
        ({ request }) => {
          first = String(request.messages[0]!.content);
          return [textBlock("stop")];
        },
        () => [textBlock("stop")],
      ]),
      tools,
      brief: BRIEF,
      budgets: { prefetchOverview: true },
    });
    expect(tools.calls[0]).toEqual({
      name: "find_anomalies",
      args: {
        start: new Date(BRIEF.now - 30 * 60_000).toISOString(),
        end: new Date(BRIEF.now).toISOString(),
        group_by: "operation",
      },
    });
    expect(OVERVIEW_MESSAGE).toContain("anomalies by operation in the last 30 minutes");
    expect(OVERVIEW_MESSAGE).not.toContain("by service");
    expect(first).toContain(OVERVIEW_MESSAGE);
    expect(first).toContain('"group_by":"operation"');
  });

  it("shows a request anomaly on the alerted service in every scenario", async () => {
    // Grouped by service, api-latency-broad and product-page-latency had no web-frontend row at
    // all: POST /checkout's normal tail hid the rise on the routes the alert is about.
    for (const { id } of listScenarios()) {
      const { g, overview } = await firstRequest(id);
      expect(overview.map((c) => c.tool)).toEqual(["find_anomalies", "list_changes"]);
      expect(overview[0]!.args).toMatchObject({ group_by: "operation" });
      const rows = (JSON.parse(overview[0]!.output) as { anomalies: AnomalyRow[] }).anomalies;
      const alerted = rows.filter((r) => r.service === g.brief.alert.service);
      expect(
        alerted.some((r) => r.signal !== "metric" && typeof r.operation === "string"),
        `${id}: no request anomaly on ${g.brief.alert.service} in the overview`,
      ).toBe(true);
    }
  });

  it("names the alerted routes where the by-service view had none", async () => {
    const latencyRoutes = async (id: string) => {
      const { g, overview } = await firstRequest(id);
      const rows = (JSON.parse(overview[0]!.output) as { anomalies: AnomalyRow[] }).anomalies;
      return rows
        .filter((r) => r.signal === "latency_p95" && r.service === g.brief.alert.service)
        .map((r) => r.operation);
    };
    // The routes come from the alerts' own descriptions, which the model is given.
    expect(await latencyRoutes("api-latency-broad")).toEqual(
      expect.arrayContaining(["GET /", "GET /cart", "GET /product/{id}"]),
    );
    expect(await latencyRoutes("product-page-latency")).toContain("GET /product/{id}");
  });

  it("fits the 4,000-character cap and the gateway's limits in every scenario", async () => {
    // The gateway's limits (apps/web/worker/validate.ts and http.ts) when this was written.
    const GATEWAY = { message: 30_000, system: 12_000, tools: 40_000, body: 320 * 1024 };
    for (const { id } of listScenarios()) {
      const { g, backend, input, overview } = await firstRequest(id);
      // Neither overview result is cut: the capped result is the uncapped one.
      const uncapped = await connectInProcess({ backend, incident: g.brief, skills: false });
      try {
        for (const c of overview) {
          const full = await uncapped.tools.callTool(c.tool, c.args);
          expect(c.output.length, `${id} ${c.id}`).toBeLessThanOrEqual(
            WORKERS_AI_RUN.maxOutputChars,
          );
          expect(c.output, `${id}: ${c.id} ${c.tool} is cut by the cap`).toBe(full.text);
          expect(c.output).not.toContain('"output_truncated"');
        }
      } finally {
        await uncapped.close();
      }
      const [system, user] = input.messages;
      expect(user!.role).toBe("user");
      expect(user!.content).toContain(OVERVIEW_MESSAGE);
      expect(user!.content).toContain(overview[0]!.output);
      expect(user!.content).toContain(overview[1]!.output);
      expect(user!.content.length, `${id}: first message`).toBeLessThan(GATEWAY.message);
      expect(system!.content.length).toBeLessThan(GATEWAY.system);
      expect(JSON.stringify(input.tools).length).toBeLessThan(GATEWAY.tools);
      expect(JSON.stringify({ run: "run_0", model: "gemma-4", input }).length).toBeLessThan(
        GATEWAY.body,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// P16, P26, P36: "no triggering change" written as a word
// ---------------------------------------------------------------------------

const reportWith = (triggering_change_id: unknown, findingIds = ["F1"]) =>
  validReport(findingIds, {
    root_cause: { ...validReport(findingIds).root_cause, triggering_change_id },
  });

/** list_changes, one verified finding, then a report with the given change id (sent twice). */
async function submitWith(changeId: unknown, changes: unknown = { changes: [{ id: "chg-1" }] }) {
  const events: InvestigationEvent[] = [];
  const res = await runInvestigation({
    model: new ScriptedModelClient([
      () => [call("list_changes")],
      () => [call("record_finding", { statement: "s", call_id: "C1", quote: '"id":"chg-1"' })],
      () => [call("submit_report", reportWith(changeId))],
      () => [call("submit_report", reportWith(changeId))],
    ]),
    tools: stubTools({ list_changes: () => ok(changes) }),
    brief: BRIEF,
    budgets: { maxTurns: 4 },
    onEvent: (e) => events.push(e),
  });
  return { res, events };
}

describe("P16/P26/P36: a 'no triggering change' answer written as a word is stored as null", () => {
  it("reads the empty string, 'null' and 'none' as no change, and nothing else", () => {
    for (const none of [null, undefined, "", "  ", "null", "NULL", " Null ", "none", "None"]) {
      expect(normalizeChangeId(none), JSON.stringify(none)).toBeNull();
    }
    expect(normalizeChangeId("chg-4417")).toBe("chg-4417");
    expect(normalizeChangeId("  chg-4417\n")).toBe("chg-4417");
    // Only the whole value counts: an id that merely contains the word is an id.
    expect(normalizeChangeId("null-route-change")).toBe("null-route-change");
    expect(normalizeChangeId("nonesuch")).toBe("nonesuch");
    expect(normalizeChangeId("N/A")).toBe("N/A");
  });

  it.each([["null"], ["NULL"], ["none"], [" None "], [""], ["   "]])(
    "accepts %j although no tool result contains it, and stores null",
    async (written) => {
      const { res, events } = await submitWith(written);
      expect(eventsOf(events, "report_rejected")).toEqual([]);
      expect(res.status).toBe("completed");
      expect(res.turns).toBe(3);
      expect(res.report!.root_cause.triggering_change_id).toBeNull();
      expect(eventsOf(events, "report_submitted")[0]!.report.root_cause.triggering_change_id).toBe(
        null,
      );
      // What the model wrote stays in the conversation as it wrote it.
      expect(JSON.stringify(res.state.messages)).toContain(
        `"triggering_change_id":${JSON.stringify(written)}`,
      );
    },
  );

  it("stores null, not the word, when a tool result happens to contain a JSON null", async () => {
    // The old check looked the word up as a change id and found it in "relative_change":null.
    const { res } = await submitWith("null", {
      changes: [{ id: "chg-1" }],
      anomalies: [{ relative_change: null }],
    });
    expect(res.status).toBe("completed");
    expect(res.report!.root_cause.triggering_change_id).toBeNull();
  });

  it("accepts 'null' in the scenarios whose results contain no null, on the Workers AI settings", async () => {
    for (const id of ["order-latency-slo", "api-latency-broad"]) {
      const g = generateScenario(id);
      const conn = await connectInProcess({
        backend: new MemoryTelemetryBackend(g.dataset),
        incident: g.brief,
        maxOutputChars: WORKERS_AI_RUN.maxOutputChars,
      });
      const events: InvestigationEvent[] = [];
      const submit: ScriptStep = () => [call("submit_report", reportWith("null"))];
      try {
        const res = await runInvestigation({
          model: new ScriptedModelClient([
            () => [
              call("record_finding", { statement: "s", call_id: "C1", quote: '"anomalies":[' }),
            ],
            submit,
            submit,
            submit,
          ]),
          tools: conn.tools,
          skills: conn.skills,
          brief: g.brief,
          budgets: WORKERS_AI_RUN.budgets(900),
          onEvent: (e) => events.push(e),
        });
        expect(eventsOf(events, "report_rejected"), id).toEqual([]);
        expect(res.status, id).toBe("completed");
        expect(res.turns).toBe(2);
        expect(res.report!.root_cause.triggering_change_id).toBeNull();
      } finally {
        await conn.close();
      }
    }
  });

  it("keeps a real id (without the spaces around it) and still rejects one no tool returned", async () => {
    const spaced = await submitWith(" chg-1 ");
    expect(spaced.res.status).toBe("completed");
    expect(spaced.res.report!.root_cause.triggering_change_id).toBe("chg-1");

    const unknown = await submitWith("chg-404");
    expect(unknown.res.status).toBe("incomplete");
    expect(unknown.res.report).toBeNull();
    expect(eventsOf(unknown.events, "report_rejected")[0]!.issues).toEqual([
      'Change id "chg-404" does not appear in any tool result. Use an id from list_changes, or null.',
    ]);

    const real = await submitWith(null);
    expect(real.res.report!.root_cause.triggering_change_id).toBeNull();
  });

  it("leaves the schema the model is given as it was", () => {
    const tool = internalToolParams({ skills: [], strict: true }).find(
      (t) => t.name === "submit_report",
    )!;
    const rootCause = (tool.input_schema.properties as Record<string, any>).root_cause;
    expect(rootCause.properties.triggering_change_id).toEqual({
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Id of the change event that triggered the incident, or null if none did",
    });
  });
});

// ---------------------------------------------------------------------------
// P11: a call that timed out at the gateway was charged but not counted
// ---------------------------------------------------------------------------

type GatewayStep = "timeout" | "error" | "budget" | ChatResponse;

/**
 * The gateway's side of a run, as apps/web/worker/api.ts does it: a call that times out is
 * answered 504 "model_timeout" and charged its estimate (about three characters per token plus
 * the full reply length); a failed call is answered 502 and not charged; an answered call is
 * charged what Workers AI reported, and the reply carries the meter.
 */
function fakeGateway(steps: GatewayStep[]) {
  const meter = { spent: 0, reserved: 900 };
  const bodies: string[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = String(init!.body);
    bodies.push(body);
    const { input } = JSON.parse(body) as { input: ChatInput };
    const step = steps.shift();
    if (step === undefined) throw new Error("the fake gateway has no more replies");
    const error = (status: number, code: string, message: string) =>
      Response.json({ error: { code, message } }, { status });
    if (step === "timeout") {
      const chars = JSON.stringify(input.messages).length + JSON.stringify(input.tools).length;
      meter.spent += neuronsFor(gemma, Math.ceil(chars / 3), input.max_completion_tokens);
      return error(504, "model_timeout", "The model did not answer in time.");
    }
    if (step === "error") return error(502, "model_error", "The model call failed.");
    if (step === "budget") {
      return error(429, "run_budget_exhausted", "This run has used its neuron allowance.");
    }
    meter.spent += step.usage?.neurons ?? 0;
    return Response.json({ response: step, meter: { ...meter } });
  }) as typeof globalThis.fetch;
  const client = new WorkersAiModelClient({
    model: "gemma-4",
    runner: gatewayRunner({
      url: "https://gateway.invalid/api/ai/run",
      run: { id: "run_0000000000000000", token: "t" },
      modelKey: "gemma-4",
      fetch,
    }),
  });
  return { client, meter, bodies };
}

const listChanges = () =>
  reply({ content: "Changes first.", tool_calls: [fnCall("c1", "list_changes", {})] }, 31);
const recordFinding = () =>
  reply(
    {
      tool_calls: [
        fnCall("c2", "record_finding", { statement: "s", call_id: "C1", quote: '"id":"chg-1"' }),
      ],
    },
    33,
  );
const submitReport = () =>
  reply({ tool_calls: [fnCall("c3", "submit_report", validReport(["F1"]))] }, 35);

async function runThrough(steps: GatewayStep[]) {
  const gateway = fakeGateway(steps);
  const events: InvestigationEvent[] = [];
  const res = await runInvestigation({
    model: gateway.client,
    tools: stubTools({ list_changes: () => ok({ changes: [{ id: "chg-1" }] }) }),
    brief: BRIEF,
    strictTools: false,
    onEvent: (e) => events.push(e),
  });
  return { ...gateway, res, events };
}

describe("P11: a model call that timed out at the gateway is counted and leaves a trace", () => {
  it.concurrent("counts the gateway's estimate, so the run's total is what the meter charged", async () => {
    const { res, events, meter, bodies } = await runThrough([
      "timeout",
      listChanges(),
      recordFinding(),
      submitReport(),
    ]);
    expect(res.status).toBe("completed");
    expect(bodies).toHaveLength(4);
    // The retry sent the model exactly what the call that timed out had sent.
    expect(bodies[1]).toBe(bodies[0]);

    const estimate = meter.spent - (31 + 33 + 35);
    expect(estimate).toBeGreaterThan(40);
    // The old client counted 99 here: the three answered calls only.
    expect(res.neurons).toBeCloseTo(meter.spent, 2);
    expect(res.state.neurons).toBeCloseTo(meter.spent, 2);

    const retries = eventsOf(events, "model_retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      turn: 1,
      reason: "timeout",
      code: "model_timeout",
      message: "The model did not answer in time.",
      estimated: true,
    });
    expect(retries[0]!.neurons).toBeCloseTo(estimate, 2);
    expect(retries[0]!.duration_ms).toBeGreaterThanOrEqual(0);

    // The retry is reported before the turn's usage, whose neurons include it.
    const usage = eventsOf(events, "usage");
    expect(usage).toHaveLength(3);
    expect(retries[0]!.seq).toBeLessThan(usage[0]!.seq);
    expect(usage[0]!.neurons).toBeCloseTo(31 + estimate, 2);
    expect(usage[0]!.usage.input_tokens).toBe(1000);
    expect(usage.at(-1)!.total_neurons).toBeCloseTo(meter.spent, 2);
    // The call that was given up on reported no tokens, so the cost is marked as partial.
    expect(res.costComplete).toBe(false);

    const chat = res.trace.spans.find((s) => s.attributes["incidentlens.turn"] === 1)!;
    expect(chat.attributes["incidentlens.model.retries"]).toBe(1);
    expect(chat.attributes["incidentlens.model.retry_reasons"]).toEqual(["timeout"]);
    const later = res.trace.spans.find((s) => s.attributes["incidentlens.turn"] === 2)!;
    expect(later.attributes).not.toHaveProperty("incidentlens.model.retries");
  });

  it.concurrent("counts both calls of a turn that fails after two timeouts", async () => {
    const { res, events, meter, bodies } = await runThrough([listChanges(), "timeout", "timeout"]);
    expect(bodies).toHaveLength(3);
    expect(res.status).toBe("failed");
    expect(res.reason).toBe("model call failed: The model did not answer in time.");
    // The old client counted 31: nothing for the two calls the gateway charged.
    expect(meter.spent).toBeGreaterThan(31 + 2 * 40);
    expect(res.neurons).toBeCloseTo(meter.spent, 2);

    const retries = eventsOf(events, "model_retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ turn: 2, reason: "timeout", estimated: true });
    const usage = eventsOf(events, "usage");
    expect(usage.map((u) => u.turn)).toEqual([1, 2]);
    expect(usage[1]!.usage.input_tokens).toBe(0);
    expect(usage[1]!.neurons).toBeCloseTo(meter.spent - 31, 2);
    expect(usage[1]!.total_neurons).toBeCloseTo(meter.spent, 2);
    expect(events.at(-1)).toMatchObject({ type: "finished", status: "failed" });
    expect(res.costComplete).toBe(false);
  });

  it.concurrent("traces a retry the gateway did not charge for, without counting anything", async () => {
    const { res, events, meter } = await runThrough([
      "error",
      listChanges(),
      recordFinding(),
      submitReport(),
    ]);
    expect(res.status).toBe("completed");
    expect(meter.spent).toBe(99);
    expect(res.neurons).toBe(99);
    const retries = eventsOf(events, "model_retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ turn: 1, reason: "error", code: "model_error" });
    expect(retries[0]).not.toHaveProperty("neurons");
    expect(retries[0]).not.toHaveProperty("estimated");
    expect(res.costComplete).toBe(true);
  });

  it.concurrent("traces an empty reply that was asked again, with what it cost", async () => {
    const { res, events, meter } = await runThrough([
      reply({ content: "</div>" }, 7),
      listChanges(),
      recordFinding(),
      submitReport(),
    ]);
    expect(res.status).toBe("completed");
    expect(res.neurons).toBe(meter.spent);
    expect(meter.spent).toBe(7 + 99);
    const retries = eventsOf(events, "model_retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ turn: 1, reason: "empty_reply", neurons: 7 });
    expect(retries[0]).not.toHaveProperty("estimated");
    expect(res.costComplete).toBe(true);
  });

  it.concurrent("does not retry, count or trace a call the gateway refused", async () => {
    const { res, events, meter, bodies } = await runThrough([listChanges(), "budget"]);
    expect(bodies).toHaveLength(2);
    expect(res.status).toBe("failed");
    expect(res.reason).toBe("model call failed: This run has used its neuron allowance.");
    expect(res.neurons).toBe(31);
    expect(meter.spent).toBe(31);
    expect(eventsOf(events, "model_retry")).toEqual([]);
    expect(eventsOf(events, "usage")).toHaveLength(1);
  });

  it.concurrent("reports what a turn used when the client itself gives up twice", async () => {
    const client = new WorkersAiModelClient({ timeoutMs: 30, runner: () => new Promise(() => {}) });
    const request = {
      system: "You are IncidentLens.",
      tools: [],
      messages: [{ role: "user" as const, content: "brief" }],
    };
    const error = await client.createTurn(request).catch((e: unknown) => e);
    const estimate = client.estimateNeurons(client.toChatInput(request));
    const spent = failedTurnOf(error)!;
    expect(spent.neurons).toBeCloseTo(2 * estimate, 2);
    expect(spent.estimated).toBe(true);
    expect(spent.retries).toHaveLength(1);
    expect(spent.retries![0]).toMatchObject({ reason: "timeout", estimated: true });
    expect(spent.retries![0]).not.toHaveProperty("code");
    // An error no model client threw has nothing attached.
    expect(failedTurnOf(new Error("other"))).toBeUndefined();
    expect(failedTurnOf("a string")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// P10, P15: what --record writes, and where
// ---------------------------------------------------------------------------

const scratch: string[] = [];
const scratchDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "incidentlens-preflight-"));
  scratch.push(dir);
  return dir;
};
afterAll(async () => {
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
});

const recordingOf = (result: InvestigationResult, events: InvestigationEvent[] = []) =>
  toRecording({
    scenario: "checkout-latency",
    agent: { provider: "workers-ai", model: gemma.id, label: gemma.label },
    settings: { budgets: {} },
    brief: BRIEF,
    events,
    result,
  });

/** A run whose first model call fails the way an exhausted daily allowance does. */
async function failedRun() {
  const model: ModelClient = {
    provider: "workers-ai",
    model: gemma.id,
    billed: false,
    createTurn: async () => {
      throw new WorkersAiError(
        "allowance_used",
        "The account's free AI allowance is used up for today.",
        false,
      );
    },
  };
  return runInvestigation({ model, tools: stubTools({}), brief: BRIEF });
}

/** A run that ends without a report: a result, although not a good one. */
const incompleteRun = () =>
  runInvestigation({
    model: new ScriptedModelClient([() => [textBlock("no idea")], () => [textBlock("none")]]),
    tools: stubTools({}),
    brief: BRIEF,
  });

describe("P10: --record keeps failed runs and other incidents' files out of the recordings", () => {
  it("refuses a file name that does not start with the scenario id", () => {
    const file = join("no-such-folder", "recordings", "checkout-latency.gemma-4.json");
    expect(recordPathProblem(file, "checkout-latency", false)).toBeUndefined();
    expect(recordPathProblem(file, "order-latency-slo", false)).toContain(
      'must start with "order-latency-slo."',
    );
    // A scenario id that only shares its beginning with the file's is another incident.
    expect(
      recordPathProblem("checkout-error-rate.gemma-4.json", "checkout-errors-timeouts", false),
    ).toContain('must start with "checkout-errors-timeouts."');
    expect(recordPathProblem("checkout-latency-gemma-4.json", "checkout-latency", false)).toContain(
      "must start with",
    );
    expect(recordPathProblem("run.json", "checkout-latency", true)).toContain("must start with");
  });

  it("refuses to replace an existing recording unless forced", async () => {
    const dir = await scratchDir();
    const file = join(dir, "checkout-latency.gemma-4.json");
    expect(recordPathProblem(file, "checkout-latency", false)).toBeUndefined();
    await writeFile(file, "earlier recording");
    expect(recordPathProblem(file, "checkout-latency", false)).toContain("already exists");
    expect(recordPathProblem(file, "checkout-latency", true)).toBeUndefined();
  });

  it("keeps a failed run beside the result file, never at the --record path", async () => {
    const result = await failedRun();
    expect(result.status).toBe("failed");
    for (const force of [false, true]) {
      const dir = await scratchDir();
      const file = join(dir, "published", "checkout-latency.gemma-4.json");
      const resultFile = join(dir, "2026-12-01T00-00-00-000Z-checkout-latency-workers-ai.json");
      const saved = await saveRecording({
        recording: recordingOf(result),
        file,
        force,
        resultFile,
      });
      expect(saved.published).toBe(false);
      expect(saved.file).toBe(
        join(dir, "2026-12-01T00-00-00-000Z-checkout-latency-workers-ai.recording.json"),
      );
      expect(saved.reason).toContain("The run failed (model call failed: The account's free AI");
      expect(saved.reason).toContain("not a result");
      expect(existsSync(file)).toBe(false);
      expect(existsSync(join(dir, "published"))).toBe(false);
      const kept = JSON.parse(await readFile(saved.file, "utf8"));
      expect(isRunRecording(kept)).toBe(true);
      expect(kept.result.status).toBe("failed");
      expect(exitCodeFor(result.status, saved)).toBe(1);
    }
  });

  it("exits 1 for a failed run, with or without --record, and 0 for a run that is a result", () => {
    // A failed run stops a script that records several incidents, even one that records nothing.
    expect(exitCodeFor("failed")).toBe(1);
    expect(exitCodeFor("failed", { file: "aside.recording.json", published: false })).toBe(1);
    expect(exitCodeFor("completed")).toBe(0);
    expect(exitCodeFor("incomplete")).toBe(0);
    expect(
      exitCodeFor("incomplete", { file: "checkout-latency.gemma-4.json", published: true }),
    ).toBe(0);
    // A result whose recording is not where --record said (the file appeared, or cannot be written).
    expect(exitCodeFor("completed", { file: "aside.recording.json", published: false })).toBe(1);
  });

  it("does not let a failed run replace an earlier recording, even when forced", async () => {
    const dir = await scratchDir();
    const file = join(dir, "checkout-latency.gemma-4.json");
    await writeFile(file, "earlier recording");
    const saved = await saveRecording({
      recording: recordingOf(await failedRun()),
      file,
      force: true,
      resultFile: join(dir, "run.json"),
    });
    expect(saved.published).toBe(false);
    expect(await readFile(file, "utf8")).toBe("earlier recording");
  });

  it("writes a run that ended without a report: that is a result", async () => {
    const result = await incompleteRun();
    expect(result.status).toBe("incomplete");
    const dir = await scratchDir();
    const file = join(dir, "new-folder", "checkout-latency.gemma-4.json");
    const saved = await saveRecording({
      recording: recordingOf(result),
      file,
      force: false,
      resultFile: join(dir, "run.json"),
    });
    expect(saved).toEqual({ file, published: true });
    expect(isRunRecording(JSON.parse(await readFile(file, "utf8")))).toBe(true);
    expect(existsSync(join(dir, "run.recording.json"))).toBe(false);
  });

  it("keeps a recording aside when the file appeared during the run, and replaces it when forced", async () => {
    const result = await incompleteRun();
    const dir = await scratchDir();
    const file = join(dir, "checkout-latency.gemma-4.json");
    await writeFile(file, "earlier recording");
    const kept = await saveRecording({
      recording: recordingOf(result),
      file,
      force: false,
      resultFile: join(dir, "run.json"),
    });
    expect(kept.published).toBe(false);
    expect(kept.file).toBe(join(dir, "run.recording.json"));
    expect(kept.reason).toContain("already exists and --force was not given");
    expect(await readFile(file, "utf8")).toBe("earlier recording");
    expect(isRunRecording(JSON.parse(await readFile(kept.file, "utf8")))).toBe(true);

    const forced = await saveRecording({
      recording: recordingOf(result),
      file,
      force: true,
      resultFile: join(dir, "run.json"),
    });
    expect(forced).toEqual({ file, published: true });
    expect(isRunRecording(JSON.parse(await readFile(file, "utf8")))).toBe(true);
  });
});

describe("P15: a recording says which harness made it", () => {
  const commit = "b93f874faa32191fe777c8ad3f76db0cd05ee748";

  it("carries the harness it is given, and loads without one", async () => {
    const result = await incompleteRun();
    const made = toRecording({
      scenario: "checkout-latency",
      agent: { provider: "workers-ai", model: gemma.id, label: gemma.label },
      harness: { commit, dirty: false },
      settings: { budgets: {} },
      brief: BRIEF,
      events: [],
      result,
    });
    expect(made.harness).toEqual({ commit, dirty: false });
    expect(isRunRecording(JSON.parse(JSON.stringify(made)))).toBe(true);
    // Runs made in the browser, and recordings from before the field, have none.
    const without = recordingOf(result);
    expect(without).not.toHaveProperty("harness");
    expect(isRunRecording(JSON.parse(JSON.stringify(without)))).toBe(true);
  });

  it("reads the commit and whether the harness paths have uncommitted changes", () => {
    const asked: string[][] = [];
    const git = (status: string) => (args: string[]) => {
      asked.push(args);
      return args[0] === "rev-parse" ? `${commit}\n` : status;
    };
    expect(readHarnessVersion(git(""))).toEqual({ commit, dirty: false });
    expect(readHarnessVersion(git(" M packages/agent/src/loop.ts\n"))).toEqual({
      commit,
      dirty: true,
    });
    expect(readHarnessVersion(git("?? packages/agent/src/new.ts\n"))?.dirty).toBe(true);
    // Only the harness code counts: a new recording or a note in the docs is not a change to it.
    expect(asked[1]).toEqual([
      "status",
      "--porcelain",
      "--",
      ...HARNESS_PATHS.map((p) => `:(top)${p}`),
    ]);
    expect(HARNESS_PATHS).toContain("packages/agent/src");
    expect(HARNESS_PATHS.some((p) => p.startsWith("apps/") || p.endsWith(".md"))).toBe(false);
  });

  it("says nothing when git cannot answer", () => {
    expect(
      readHarnessVersion(() => {
        throw new Error("git: not found");
      }),
    ).toBeUndefined();
    expect(readHarnessVersion(() => "fatal: not a git repository")).toBeUndefined();
  });

  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  it.skipIf(!existsSync(join(repository, ".git")))("reads this checkout's commit", () => {
    const version = readHarnessVersion();
    expect(version?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof version?.dirty).toBe("boolean");
  });
});

describe("the investigate CLI, with its offline rule-based agent", () => {
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  /**
   * Runs the CLI as `npm run investigate` does. A $0 cost budget ends the run before its first
   * turn. These tests record the rule-based agent on whatever the checkout holds, which --record
   * refuses for publishing since the verification pass, so they say it is for a test.
   */
  const investigate = (args: string[]) =>
    new Promise<{ code: number; stderr: string }>((done) => {
      execFile(
        process.execPath,
        [
          "--import",
          "tsx",
          "packages/agent/src/cli/investigate.ts",
          "--quiet",
          "--max-cost",
          "0",
          "--allow-baseline",
          "--allow-dirty-harness",
          ...args,
        ],
        { cwd: repository },
        (error, _stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          done({ code, stderr });
        },
      );
    });

  it("refuses a wrong name or an existing file before running, and records the harness commit", async () => {
    const dir = await scratchDir();
    const out = join(dir, "runs");
    const file = join(dir, "recordings", "checkout-latency.gemma-4.json");

    // P10: the name of another incident. Nothing runs and nothing is written.
    const wrong = await investigate([
      "--scenario",
      "order-latency-slo",
      "--out",
      out,
      "--record",
      file,
    ]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('must start with "order-latency-slo."');
    expect(existsSync(out)).toBe(false);
    expect(existsSync(file)).toBe(false);

    const first = await investigate([
      "--scenario",
      "checkout-latency",
      "--out",
      out,
      "--record",
      file,
    ]);
    expect(first.stderr).toContain(`Recording written to ${file}`);
    expect(first.code).toBe(0);
    const written = await readFile(file, "utf8");
    const recording = JSON.parse(written);
    expect(isRunRecording(recording)).toBe(true);
    expect(recording.scenario).toBe("checkout-latency");
    expect(recording.result.status).toBe("incomplete");
    // P15: the commit comes from git, when there is a repository git can read here.
    const checkedOut = readHarnessVersion();
    if (checkedOut) {
      expect(recording.harness.commit).toBe(checkedOut.commit);
      expect(typeof recording.harness.dirty).toBe("boolean");
    } else {
      expect(recording).not.toHaveProperty("harness");
    }
    // The run's own result file says the same.
    const [resultFile] = await readdir(out);
    expect(JSON.parse(await readFile(join(out, resultFile!), "utf8")).harness).toEqual(
      recording.harness,
    );
    expect(await readdir(out)).toHaveLength(1);

    // P10: the same command again does not replace the recording, and does not run.
    const again = await investigate([
      "--scenario",
      "checkout-latency",
      "--out",
      out,
      "--record",
      file,
    ]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
    expect(await readFile(file, "utf8")).toBe(written);
    expect(await readdir(out)).toHaveLength(1);

    const forced = await investigate([
      "--scenario",
      "checkout-latency",
      "--out",
      out,
      "--record",
      file,
      "--force",
    ]);
    expect(forced.code).toBe(0);
    expect(await readdir(out)).toHaveLength(2);
    expect(JSON.parse(await readFile(file, "utf8")).recordedAt).not.toBe(recording.recordedAt);
  }, 120_000);

  it("keeps a recording it cannot put at the --record path, says why and exits 1", async () => {
    // The branch a failed run takes too: the recording goes beside the result file, never lost.
    const dir = await scratchDir();
    const out = join(dir, "runs");
    // A file stands where the recordings folder should be, so nothing can be written in it.
    await writeFile(join(dir, "recordings"), "not a folder");
    const file = join(dir, "recordings", "checkout-latency.gemma-4.json");

    const run = await investigate([
      "--scenario",
      "checkout-latency",
      "--out",
      out,
      "--record",
      file,
    ]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`${file} could not be written`);
    expect(run.stderr).not.toContain("Recording written to");
    const saved = await readdir(out);
    expect(saved).toHaveLength(2);
    const kept = join(out, saved.find((name) => name.endsWith(".recording.json"))!);
    expect(run.stderr).toContain(`The recording is kept at ${kept}`);
    const recording = JSON.parse(await readFile(kept, "utf8"));
    expect(isRunRecording(recording)).toBe(true);
    expect(recording.scenario).toBe("checkout-latency");
    expect(await readFile(join(dir, "recordings"), "utf8")).toBe("not a folder");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Evidence: one JSON field quoted with a space after its colon
// ---------------------------------------------------------------------------

describe("evidence: a single JSON field written with a space after the colon", () => {
  const output = JSON.stringify({
    window: { start: "2026-10-09T17:13:00.000Z", end: "2026-10-09T17:43:00.000Z" },
    step_seconds: 60,
    note: 'The baseline was shortened to the telemetry\'s "coverage".',
    anomalies: [
      { signal: "latency_p95", service: "inventory-service", baseline: 14.4, peak: 341.6 },
      { signal: "error_rate", service: "payment-service", baseline: 0, relative_change: null },
    ],
  });
  const verification = (quote: string) => {
    const ledger = new EvidenceLedger();
    ledger.addCall({
      id: "C1",
      tool: "find_anomalies",
      args: {},
      output,
      isError: false,
      turn: 0,
      attempts: 1,
      durationMs: 1,
    });
    return ledger.recordFinding({ statement: "s", call_id: "C1", quote }, 1).verification;
  };

  it("verifies it like the compact form", () => {
    expect(verification('"peak":341.6')).toBe("exact");
    expect(verification('"peak": 341.6')).toBe("fields");
    expect(verification('"service" : "inventory-service"')).toBe("fields");
    expect(verification('"step_seconds": 60')).toBe("fields");
    expect(verification('"relative_change": null')).toBe("fields");
    expect(verification('{ "peak": 341.6 }')).toBe("fields");
    // A string value with escaped quotes in it, copied as it stands in the result.
    expect(
      verification('"note": "The baseline was shortened to the telemetry\'s \\"coverage\\"."'),
    ).toBe("fields");
  });

  it("still verifies nothing that is not in the result", () => {
    // Another value, another key, a key the result has only inside a longer key or a string.
    expect(verification('"peak": 999.9')).toBe("quote_not_found");
    expect(verification('"peak": "341.6"')).toBe("quote_not_found");
    expect(verification('"p99": 341.6')).toBe("quote_not_found");
    expect(verification('"service": "inventory"')).toBe("quote_not_found");
    expect(verification('"coverage": 60')).toBe("quote_not_found");
    // A field with words around it is not a quote of the result.
    expect(verification('the "peak": 341.6 proves it')).toBe("quote_not_found");
    expect(verification('"peak": 341.6 on payment-service')).toBe("quote_not_found");
    // Two fields must still be members of one object.
    expect(verification('"service": "payment-service", "peak": 341.6')).toBe("quote_not_found");
    // An object value written with spaces is not a field (unchanged).
    expect(
      verification(
        '"window": {"start": "2026-10-09T17:13:00.000Z", "end": "2026-10-09T17:43:00.000Z"}',
      ),
    ).toBe("quote_not_found");
  });
});
