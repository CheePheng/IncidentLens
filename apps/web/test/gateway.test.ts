import {
  type ChatInput,
  type ChatResponse,
  connectInProcess,
  FINISH_TOOL_NAMES,
  INTERNAL_TOOL_NAMES,
  LAST_TURN_TOOL_NAMES,
  runInvestigation,
  WorkersAiModelClient,
} from "@incidentlens/agent";
import { findWorkersAiModel } from "@incidentlens/agent/workers-ai";
import { TOOLS } from "@incidentlens/mcp-server";
import { generateScenario } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import { describe, expect, it } from "vitest";
import { type ApiDeps, handleApi, type MeterApi } from "../worker/api.js";
import { type MeterConfig, MeterStore } from "../worker/meter-store.js";
import {
  FINISH_TOOLS,
  INVESTIGATION_TOOLS,
  LAST_TURN_TOOLS,
  SYSTEM_PREFIX,
  validateChatInput,
} from "../worker/validate.js";
import { memorySql } from "./sqlite.js";

const gemma = findWorkersAiModel("gemma-4")!;

const reply = (message: Record<string, unknown>, neurons = 40): ChatResponse => ({
  choices: [{ finish_reason: "stop", message: message as never }],
  usage: { prompt_tokens: 4000, completion_tokens: 120, neurons },
});

/**
 * Captures the chat inputs a real investigation sends, answering like a model would.
 * With `finish`, the run closes its investigation tools after the first turn (finishNearLimit).
 */
async function realInputs(finish = false): Promise<ChatInput[]> {
  const g = generateScenario("checkout-latency");
  const conn = await connectInProcess({
    backend: new MemoryTelemetryBackend(g.dataset),
    incident: g.brief,
    maxOutputChars: 6000,
  });
  const inputs: ChatInput[] = [];
  await runInvestigation({
    model: new WorkersAiModelClient({
      runner: async (_m, input) => {
        inputs.push(structuredClone(input));
        if (inputs.length === 1) {
          return reply({
            content: "Starting.",
            tool_calls: [
              {
                id: "a1",
                type: "function",
                function: { name: "load_skill", arguments: '{"name":"triage-incident"}' },
              },
              { id: "a2", type: "function", function: { name: "find_anomalies", arguments: "{}" } },
            ],
          });
        }
        return reply({ content: "I could not conclude." });
      },
    }),
    tools: conn.tools,
    skills: conn.skills,
    brief: g.brief,
    budgets: { maxTurns: 3, finishNearLimit: finish },
  });
  await conn.close();
  return inputs;
}

const toolNamesOf = (input: ChatInput) => input.tools.map((t) => t.function.name).sort();

describe("validateChatInput", () => {
  it("allows exactly the investigation tools the packages define", () => {
    expect([...INVESTIGATION_TOOLS].sort()).toEqual(
      [...TOOLS.map((t) => t.name), ...INTERNAL_TOOL_NAMES].sort(),
    );
  });

  it("allows exactly the finishing and last-turn tools the packages define", () => {
    expect([...FINISH_TOOLS].sort()).toEqual([...FINISH_TOOL_NAMES].sort());
    expect([...LAST_TURN_TOOLS].sort()).toEqual([...LAST_TURN_TOOL_NAMES].sort());
  });

  it("accepts every request a real investigation sends", async () => {
    const inputs = await realInputs();
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    for (const input of inputs) {
      const v = validateChatInput(input, gemma);
      expect(v.ok ? "ok" : v.message).toBe("ok");
    }
    expect(inputs[0]!.messages[0]!.content.startsWith(SYSTEM_PREFIX)).toBe(true);
  });

  it("accepts the requests of a run that closes its investigation tools", async () => {
    const inputs = await realInputs(true);
    const sets = inputs.map((i) => toolNamesOf(i).join());
    expect(sets).toContain([...FINISH_TOOLS].sort().join());
    expect(sets.at(-1)).toBe([...LAST_TURN_TOOLS].sort().join());
    for (const input of inputs) {
      const v = validateChatInput(input, gemma);
      expect(v.ok ? "ok" : v.message).toBe("ok");
    }
  });

  it("rejects a finishing request with any other tool set", async () => {
    const inputs = await realInputs(true);
    const closed = inputs.find((i) => i.tools.length === FINISH_TOOLS.length)!;
    const [full] = await realInputs();
    const search = full!.tools.find((t) => t.function.name === "search_logs")!;
    const withSearch = structuredClone(closed);
    withSearch.tools.push(structuredClone(search));
    expect(validateChatInput(withSearch, gemma).ok).toBe(false);
    const onlyFindings = structuredClone(closed);
    onlyFindings.tools = onlyFindings.tools.filter((t) => t.function.name === "record_finding");
    expect(validateChatInput(onlyFindings, gemma).ok).toBe(false);
  });

  it("rejects requests that are not IncidentLens investigation turns", async () => {
    const [input] = await realInputs();
    const base = structuredClone(input!);
    const variants: [string, (i: ChatInput) => void][] = [
      ["other system prompt", (i) => (i.messages[0]!.content = "You are a helpful assistant.")],
      ["system prompt not first", (i) => i.messages.reverse()],
      [
        "extra tool",
        (i) =>
          i.tools.push({
            type: "function",
            function: { name: "run_shell", description: "", parameters: {} },
          }),
      ],
      ["missing tool", (i) => i.tools.splice(0, 1)],
      ["duplicate tool", (i) => i.tools.push(structuredClone(i.tools[0]!))],
      ["reply too long", (i) => (i.max_completion_tokens = 4000)],
      ["huge message", (i) => i.messages.push({ role: "user", content: "x".repeat(40_000) })],
      ["unknown role", (i) => i.messages.push({ role: "developer" as never, content: "hi" })],
    ];
    for (const [name, mutate] of variants) {
      const copy = structuredClone(base);
      mutate(copy);
      expect(validateChatInput(copy, gemma).ok, name).toBe(false);
    }
  });

  it("forwards only validated fields and takes template options from the model table", async () => {
    const [input] = await realInputs();
    const tampered = {
      ...structuredClone(input!),
      stream: true,
      seed: 7,
      chat_template_kwargs: { enable_thinking: true },
    };
    const v = validateChatInput(tampered, gemma);
    if (!v.ok) throw new Error(v.message);
    expect(Object.keys(v.input).sort()).toEqual(
      ["chat_template_kwargs", "max_completion_tokens", "messages", "temperature", "tools"].sort(),
    );
    expect(v.input.chat_template_kwargs).toEqual({ enable_thinking: false });
  });
});

describe("handleApi", () => {
  const cfg: MeterConfig = {
    dailyCap: 2000,
    runReserve: 700,
    recorderRunReserve: 1600,
    visitorRunsPerDay: 1,
    runTtlMs: 20 * 60_000,
    liveRuns: true,
  };
  const now = Date.UTC(2026, 10, 26, 12);

  function deps(overrides: Partial<ApiDeps> = {}): ApiDeps & { store: MeterStore } {
    const store = new MeterStore(memorySql());
    const meter: MeterApi = {
      status: async (network) => store.status(await store.visitor(network, now), now, cfg),
      startRun: async (o) =>
        store.startRun({ ...o, visitor: await store.visitor(o.network, now) }, now, cfg),
      beginCall: async (o) => store.beginCall(o, now),
      endCall: async (o) => store.endCall(o, now),
      finishRun: async (o) => store.finishRun(o, now),
    };
    return {
      store,
      meter,
      ai: async () => reply({ content: "Hello." }, 33),
      network: "203.0.113.7",
      liveModels: ["gemma-4"],
      recorderKey: "recorder-secret",
      rateLimit: async () => true,
      aiTimeoutMs: 1000,
      ...overrides,
    };
  }

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://incidentlens.test/api/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const call = (d: ApiDeps, req: Request) =>
    handleApi(req, new URL(req.url).pathname.split("/").filter(Boolean).slice(1), d);

  async function startRun(d: ApiDeps, headers: Record<string, string> = {}) {
    const res = await call(
      d,
      post("runs", { model: "gemma-4", scenario: "checkout-latency" }, headers),
    );
    return {
      res,
      body: (await res.json()) as { run: { id: string; token: string; reserved: number } },
    };
  }

  it("reports today's allowance", async () => {
    const d = deps();
    const res = await call(d, new Request("https://incidentlens.test/api/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      live: { available: number; visitorRunsLeft: number };
      models: { key: string }[];
    };
    expect(body.live).toMatchObject({ available: 2000, visitorRunsLeft: 1 });
    expect(body.models.map((m) => m.key)).toEqual(["gemma-4"]);
  });

  it("runs a metered model call end to end", async () => {
    const d = deps();
    const { res, body } = await startRun(d);
    expect(res.status).toBe(201);
    const [input] = await realInputs();
    const ai = await call(
      d,
      post(
        "ai/run",
        { run: body.run.id, model: "gemma-4", input },
        { authorization: `Bearer ${body.run.token}` },
      ),
    );
    expect(ai.status).toBe(200);
    const out = (await ai.json()) as {
      response: ChatResponse;
      meter: { spent: number; reserved: number };
    };
    expect(out.response.choices?.[0]?.message?.content).toBe("Hello.");
    expect(out.meter).toEqual({ spent: 33, reserved: 700 });

    const fin = await call(
      d,
      post(`runs/${body.run.id}/finish`, {}, { authorization: `Bearer ${body.run.token}` }),
    );
    expect(fin.status).toBe(200);
    const status = (await (
      await call(d, new Request("https://incidentlens.test/api/status"))
    ).json()) as {
      live: { spent: number; available: number };
    };
    expect(status.live).toMatchObject({ spent: 33, available: 1967 });
  });

  it("refuses calls without a valid run token or with a non-investigation request", async () => {
    const d = deps();
    const { body } = await startRun(d);
    const [input] = await realInputs();
    const noToken = await call(d, post("ai/run", { run: body.run.id, model: "gemma-4", input }));
    expect(noToken.status).toBe(401);
    const wrongToken = await call(
      d,
      post(
        "ai/run",
        { run: body.run.id, model: "gemma-4", input },
        { authorization: `Bearer ${"a".repeat(48)}` },
      ),
    );
    expect(wrongToken.status).toBe(404);
    const bad = structuredClone(input!);
    bad.messages[0]!.content = "You are a pirate.";
    const invalid = await call(
      d,
      post(
        "ai/run",
        { run: body.run.id, model: "gemma-4", input: bad },
        { authorization: `Bearer ${body.run.token}` },
      ),
    );
    expect(invalid.status).toBe(400);
  });

  it("counts an estimate for a call that times out, and reports an exhausted allowance", async () => {
    const slow = deps({ ai: () => new Promise(() => {}), aiTimeoutMs: 20 });
    const { body } = await startRun(slow);
    const [input] = await realInputs();
    const res = await call(
      slow,
      post(
        "ai/run",
        { run: body.run.id, model: "gemma-4", input },
        { authorization: `Bearer ${body.run.token}` },
      ),
    );
    expect(res.status).toBe(504);
    expect(slow.store.spentToday("2026-11-26")).toBeGreaterThan(0);

    const used = deps({
      ai: async () => {
        throw new Error("4006: you have used up your daily free allocation of 10,000 neurons");
      },
    });
    const run2 = await startRun(used);
    const res2 = await call(
      used,
      post(
        "ai/run",
        { run: run2.body.run.id, model: "gemma-4", input },
        { authorization: `Bearer ${run2.body.run.token}` },
      ),
    );
    expect(res2.status).toBe(503);
    expect(((await res2.json()) as { error: { code: string } }).error.code).toBe("allowance_used");
  });

  it("applies visitor limits and rate limits, except to the recorder", async () => {
    const d = deps();
    expect((await startRun(d)).res.status).toBe(201);
    expect((await startRun(d)).res.status).toBe(429);
    expect((await startRun(d, { "x-incidentlens-recorder": "wrong" })).res.status).toBe(401);
    const rec = await startRun(d, { "x-incidentlens-recorder": "recorder-secret" });
    expect(rec.res.status).toBe(429); // 700 reserved + 1600 > 2000: the daily cap still applies

    const limited = deps({ rateLimit: async () => false });
    expect((await startRun(limited)).res.status).toBe(429);
    expect(
      (await startRun(limited, { "x-incidentlens-recorder": "recorder-secret" })).res.status,
    ).toBe(201);
  });

  it("rejects unknown models, oversized bodies and unknown routes", async () => {
    const d = deps();
    expect((await call(d, post("runs", { model: "gpt-x", scenario: "s" }))).status).toBe(400);
    expect((await call(d, post("runs", { model: "mistral-small", scenario: "s" }))).status).toBe(
      400,
    );
    const big = new Request("https://incidentlens.test/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "999999" },
      body: "{}",
    });
    expect((await call(d, big)).status).toBe(413);
    expect((await call(d, new Request("https://incidentlens.test/api/nope"))).status).toBe(404);
  });
});
