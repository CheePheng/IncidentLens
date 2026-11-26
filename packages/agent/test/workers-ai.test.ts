import { afterEach, describe, expect, it } from "vitest";
import {
  type ChatInput,
  type ChatResponse,
  cleanReply,
  ELIDED_RESULT_NOTE,
  EVIDENCE_TOOLS,
  FINISH_MESSAGE,
  gatewayRunner,
  isAllowanceError,
  LAST_TURN_MESSAGE,
  type ModelRequest,
  NEVER_ELIDED_TOOLS,
  OVERVIEW_MESSAGE,
  runInvestigation,
  textBlock,
  toolUseBlock,
  WorkersAiError,
  WorkersAiModelClient,
  type WorkersAiRunner,
  WRAP_UP_MESSAGE,
  withoutThinking,
} from "../src/index.js";
import { BRIEF, ok, scenarioConnection, stubTools, validReport } from "./helpers.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const reply = (
  message: { content?: string | null; tool_calls?: unknown[] },
  usage: ChatResponse["usage"] = { prompt_tokens: 1000, completion_tokens: 100, neurons: 12 },
  finish = "stop",
): ChatResponse => ({
  choices: [{ finish_reason: finish, message: message as never }],
  usage,
});

const fnCall = (id: string, name: string, args: unknown) => ({
  id,
  type: "function",
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});

const request = (messages: ModelRequest["messages"]): ModelRequest => ({
  system: "You are IncidentLens.",
  tools: [
    {
      name: "list_changes",
      description: "List changes",
      input_schema: { type: "object", properties: {}, $schema: "x" } as never,
    },
  ],
  messages,
});

const resultBlock = (id: string, callId: string, text: string) => ({
  type: "tool_result" as const,
  tool_use_id: id,
  content: [
    { type: "text" as const, text: `call_id: ${callId}` },
    { type: "text" as const, text },
  ],
});

describe("conversation conversion", () => {
  it("maps blocks to OpenAI-style messages and keeps user/assistant alternation", () => {
    const client = new WorkersAiModelClient({ runner: async () => ({}) });
    const input = client.toChatInput(
      request([
        { role: "user", content: "brief" },
        {
          role: "assistant",
          content: [textBlock("Looking at changes."), toolUseBlock("t1", "list_changes", { a: 1 })],
        },
        {
          role: "user",
          content: [resultBlock("t1", "C1", '{"changes":[]}'), { type: "text", text: "note" }],
        },
        { role: "assistant", content: [] },
        { role: "user", content: "nudge" },
      ]),
    );
    expect(input.messages).toEqual([
      { role: "system", content: "You are IncidentLens." },
      { role: "user", content: "brief" },
      {
        role: "assistant",
        content: "Looking at changes.",
        tool_calls: [
          { id: "t1", type: "function", function: { name: "list_changes", arguments: '{"a":1}' } },
        ],
      },
      // The note after the tool results rides along with the last result.
      { role: "tool", tool_call_id: "t1", content: 'call_id: C1\n{"changes":[]}\n\nnote' },
      // The empty assistant turn is dropped; the nudge becomes a user turn.
      { role: "user", content: "nudge" },
    ]);
    expect(input.tools).toEqual([
      {
        type: "function",
        function: {
          name: "list_changes",
          description: "List changes",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
    expect(input.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(input.max_completion_tokens).toBe(1500);
  });

  it("merges consecutive user turns", () => {
    const client = new WorkersAiModelClient({ runner: async () => ({}) });
    const input = client.toChatInput(
      request([
        { role: "user", content: "a" },
        { role: "assistant", content: [] },
        { role: "user", content: "b" },
      ]),
    );
    expect(input.messages.slice(1)).toEqual([{ role: "user", content: "a\n\nb" }]);
  });

  it("replaces all but the most recent long tool results with a stub", () => {
    const client = new WorkersAiModelClient({ runner: async () => ({}), keepRecentToolResults: 2 });
    const long = (n: number) => `{"data":"${"x".repeat(700)}${n}"}`;
    const messages: ModelRequest["messages"] = [{ role: "user", content: "brief" }];
    for (let i = 1; i <= 4; i++) {
      messages.push({ role: "assistant", content: [toolUseBlock(`t${i}`, "list_changes", {})] });
      messages.push({ role: "user", content: [resultBlock(`t${i}`, `C${i}`, long(i))] });
    }
    messages.push({ role: "assistant", content: [toolUseBlock("t5", "list_changes", {})] });
    messages.push({ role: "user", content: [resultBlock("t5", "C5", '{"short":true}')] });
    const tools = client.toChatInput(request(messages)).messages.filter((m) => m.role === "tool");
    expect(tools.map((m) => m.content.split("\n")[0])).toEqual([
      "call_id: C1",
      "call_id: C2",
      "call_id: C3",
      "call_id: C4",
      "call_id: C5",
    ]);
    expect(tools[0]!.content).toBe(`call_id: C1\n${ELIDED_RESULT_NOTE}`);
    expect(tools[1]!.content).toBe(`call_id: C2\n${ELIDED_RESULT_NOTE}`);
    expect(tools[2]!.content).toContain("x".repeat(700));
    expect(tools[3]!.content).toContain("x".repeat(700));
    expect(tools[4]!.content).toContain('{"short":true}');
  });

  it("never elides a loaded playbook, the plan or recorded findings", () => {
    expect([...NEVER_ELIDED_TOOLS].sort()).toEqual([...EVIDENCE_TOOLS].sort());
    const client = new WorkersAiModelClient({ runner: async () => ({}), keepRecentToolResults: 1 });
    const long = (n: number) => `{"data":"${"x".repeat(700)}${n}"}`;
    const messages: ModelRequest["messages"] = [
      { role: "user", content: "brief" },
      { role: "assistant", content: [toolUseBlock("s1", "load_skill", { name: "triage" })] },
      { role: "user", content: [resultBlock("s1", "C0", `# Playbook ${"y".repeat(700)}`)] },
    ];
    for (let i = 1; i <= 3; i++) {
      messages.push({ role: "assistant", content: [toolUseBlock(`t${i}`, "list_changes", {})] });
      messages.push({ role: "user", content: [resultBlock(`t${i}`, `C${i}`, long(i))] });
    }
    const tools = client.toChatInput(request(messages)).messages.filter((m) => m.role === "tool");
    expect(tools[0]!.content).toContain("# Playbook");
    expect(tools[1]!.content).toBe(`call_id: C1\n${ELIDED_RESULT_NOTE}`);
    expect(tools[2]!.content).toBe(`call_id: C2\n${ELIDED_RESULT_NOTE}`);
    expect(tools[3]!.content).toContain("x".repeat(700));
  });
});

describe("reply cleanup", () => {
  it("removes leaked thinking, template tokens and text-form tool calls", () => {
    expect(withoutThinking("thought\nlet me think<channel|>The answer.")).toBe("The answer.");
    expect(withoutThinking("<|channel>_thought\n<channel|>Pesanan siap.")).toBe("Pesanan siap.");
    expect(cleanReply("Checking.<end_of_turn>")).toBe("Checking.");
    expect(cleanReply("<|tool_call>call:list_changes{}<tool_call|>")).toBe("");
    expect(cleanReply('[TOOL_CALLS][{"name":"x"}]')).toBe("");
    expect(cleanReply("</div>")).toBe("");
  });
});

describe("WorkersAiModelClient.createTurn", () => {
  it("parses tool calls, usage and neurons", async () => {
    const client = new WorkersAiModelClient({
      runner: async () =>
        reply({
          content: "Let me look.",
          tool_calls: [
            fnCall("call_a", "list_changes", { service: "x" }),
            fnCall("call_b", "search_logs", "{not json"),
          ],
        }),
    });
    const res = await client.createTurn(request([{ role: "user", content: "brief" }]));
    expect(res.stop_reason).toBe("tool_use");
    expect(res.content).toEqual([
      textBlock("Let me look."),
      toolUseBlock("call_a", "list_changes", { service: "x" }),
      toolUseBlock("call_b", "search_logs", { _unparsed_arguments: "{not json" }),
    ]);
    expect(res.usage.input_tokens).toBe(1000);
    expect(res.usage.output_tokens).toBe(100);
    expect(res.neurons).toBe(12);
    expect(res.model).toBe("@cf/google/gemma-4-26b-a4b-it");
  });

  it("accepts the top-level response shape and estimates neurons when they are not reported", async () => {
    const client = new WorkersAiModelClient({
      model: "mistral-small",
      runner: async () => ({
        response: "Done.",
        tool_calls: [{ name: "list_changes", arguments: {} }],
        usage: { prompt_tokens: 2000, completion_tokens: 50 },
      }),
    });
    const res = await client.createTurn(request([{ role: "user", content: "brief" }]));
    expect(res.content[0]).toEqual(textBlock("Done."));
    expect(res.content[1]).toMatchObject({ type: "tool_use", name: "list_changes", input: {} });
    // 2000 × 31876/1e6 + 50 × 50488/1e6
    expect(res.neurons).toBeCloseTo(66.276, 2);
  });

  it("keeps tool call ids unique across turns", async () => {
    const client = new WorkersAiModelClient({
      runner: async () => reply({ tool_calls: [fnCall("call_0", "list_changes", {})] }),
    });
    const a = await client.createTurn(request([{ role: "user", content: "x" }]));
    const b = await client.createTurn(request([{ role: "user", content: "x" }]));
    const ids = [...a.content, ...b.content].map((c) => (c.type === "tool_use" ? c.id : ""));
    expect(new Set(ids).size).toBe(2);
  });

  it("maps finish_reason length to max_tokens", async () => {
    const client = new WorkersAiModelClient({
      runner: async () => reply({ content: "partial" }, undefined, "length"),
    });
    const res = await client.createTurn(request([{ role: "user", content: "x" }]));
    expect(res.stop_reason).toBe("max_tokens");
  });

  it("retries once after a failure and once after an empty reply", async () => {
    let calls = 0;
    const client = new WorkersAiModelClient({
      runner: async () => {
        calls++;
        if (calls === 1) throw new Error("upstream busy");
        if (calls === 2)
          return reply(
            { content: "</div>" },
            { prompt_tokens: 10, completion_tokens: 1, neurons: 1 },
          );
        return reply(
          { content: "Answer." },
          { prompt_tokens: 10, completion_tokens: 2, neurons: 2 },
        );
      },
    });
    const res = await client.createTurn(request([{ role: "user", content: "x" }]));
    expect(calls).toBe(3);
    expect(res.content).toEqual([textBlock("Answer.")]);
    expect(res.neurons).toBe(3);
  });

  it("does not retry errors a retry cannot fix", async () => {
    let calls = 0;
    const budget = new WorkersAiWorkersError();
    const client = new WorkersAiModelClient({
      runner: async () => {
        calls++;
        throw budget;
      },
    });
    await expect(client.createTurn(request([{ role: "user", content: "x" }]))).rejects.toBe(budget);
    expect(calls).toBe(1);

    let allowanceCalls = 0;
    const allowance = new WorkersAiModelClient({
      runner: async () => {
        allowanceCalls++;
        throw new Error("4006: you have used up your daily free allocation of 10,000 neurons");
      },
    });
    await expect(allowance.createTurn(request([{ role: "user", content: "x" }]))).rejects.toSatisfy(
      isAllowanceError,
    );
    expect(allowanceCalls).toBe(1);
  });

  it("gives up on a call that exceeds the timeout, retrying once", async () => {
    let calls = 0;
    const client = new WorkersAiModelClient({
      timeoutMs: 30,
      runner: () => {
        calls++;
        return new Promise(() => {});
      },
    });
    await expect(client.createTurn(request([{ role: "user", content: "x" }]))).rejects.toThrow();
    expect(calls).toBe(2);
  });
});

class WorkersAiWorkersError extends WorkersAiError {
  constructor() {
    super("run_budget_exhausted", "This run has used its neuron reservation.", false);
  }
}

describe("gatewayRunner", () => {
  const input: ChatInput = {
    messages: [{ role: "user", content: "x" }],
    tools: [],
    max_completion_tokens: 10,
    temperature: 0,
  };

  it("posts the run, model and input, and reports the meter", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const meters: unknown[] = [];
    const runner = gatewayRunner({
      url: "https://example.test/api/ai/run",
      run: { id: "r1", token: "tok" },
      modelKey: "gemma-4",
      onMeter: (m) => meters.push(m),
      fetch: async (url, init) => {
        seen.push({ url: String(url), init: init! });
        return Response.json({
          response: reply({ content: "hi" }),
          meter: { spent: 5, reserved: 900 },
        });
      },
    });
    const res = await runner("@cf/google/gemma-4-26b-a4b-it", input, {});
    expect(res.choices?.[0]?.message?.content).toBe("hi");
    expect(seen[0]!.url).toBe("https://example.test/api/ai/run");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ run: "r1", model: "gemma-4", input });
    expect(meters).toEqual([{ spent: 5, reserved: 900 }]);
  });

  it("classifies gateway errors as retryable or not", async () => {
    const runnerFor = (status: number, code: string): WorkersAiRunner =>
      gatewayRunner({
        url: "https://example.test/api/ai/run",
        run: { id: "r1", token: "tok" },
        modelKey: "gemma-4",
        fetch: async () => Response.json({ error: { code, message: code } }, { status }),
      });
    const budget = await runnerFor(402, "run_budget_exhausted")("m", input, {}).catch((e) => e);
    expect(budget).toBeInstanceOf(WorkersAiError);
    expect(budget.retryable).toBe(false);
    expect(budget.code).toBe("run_budget_exhausted");
    const upstream = await runnerFor(502, "model_error")("m", input, {}).catch((e) => e);
    expect(upstream.retryable).toBe(true);
  });
});

describe("a full investigation through the Workers AI adapter", () => {
  /** Plays a model: reads call ids and results from the chat input, like a real model would see them. */
  function scriptedRunner(): WorkersAiRunner & { inputs: ChatInput[] } {
    const inputs: ChatInput[] = [];
    const run: WorkersAiRunner = async (_model, input) => {
      inputs.push(structuredClone(input));
      const tools = input.messages.filter((m) => m.role === "tool");
      const usage = { prompt_tokens: 3000, completion_tokens: 150, neurons: 31 };
      switch (inputs.length) {
        case 1:
          return reply(
            { content: "Start with changes.", tool_calls: [fnCall("c1", "list_changes", {})] },
            usage,
          );
        case 2: {
          const changes = tools.at(-1)!.content;
          const callId = changes.split("\n")[0]!.replace("call_id: ", "");
          const quote = /"id":"chg-[^"]+"/.exec(changes)![0];
          return reply(
            {
              tool_calls: [
                fnCall("c2", "record_finding", {
                  statement: "A change happened.",
                  call_id: callId,
                  quote,
                }),
              ],
            },
            usage,
          );
        }
        default:
          return reply({ tool_calls: [fnCall("c3", "submit_report", validReport(["F1"]))] }, usage);
      }
    };
    return Object.assign(run, { inputs });
  }

  it("completes over the real MCP server and accumulates reported neurons", async () => {
    const { g, conn } = await scenarioConnection("checkout-latency");
    closers.push(() => conn.close());
    const runner = scriptedRunner();
    const res = await runInvestigation({
      model: new WorkersAiModelClient({ runner }),
      tools: conn.tools,
      skills: conn.skills,
      brief: g.brief,
      strictTools: false,
    });
    expect(res.status).toBe("completed");
    expect(res.findings[0]!.verified).toBe(true);
    expect(res.neurons).toBe(93);
    expect(res.state.neurons).toBe(93);
    // The system prompt and all tools were sent as an OpenAI-style request.
    const first = runner.inputs[0]!;
    expect(first.messages[0]!.role).toBe("system");
    expect(first.tools.map((t) => t.function.name)).toContain("submit_report");
  });

  it("tells the model once to wrap up when the run is close to its limits", async () => {
    const tools = stubTools({ list_changes: () => ok({ changes: [] }) });
    const inputs: ChatInput[] = [];
    const res = await runInvestigation({
      model: new WorkersAiModelClient({
        runner: async (_m, input) => {
          inputs.push(structuredClone(input));
          return reply({ tool_calls: [fnCall(`x${inputs.length}`, "list_changes", {})] });
        },
      }),
      tools,
      brief: BRIEF,
      budgets: { maxTurns: 4 },
    });
    expect(res.status).toBe("incomplete");
    const notes = inputs.at(-1)!.messages.filter((m) => m.content.includes(WRAP_UP_MESSAGE)).length;
    expect(notes).toBe(1);
  });

  it("closes the investigation tools near the limit when finishNearLimit is set", async () => {
    const tools = stubTools({ list_changes: () => ok({ changes: [] }) });
    const inputs: ChatInput[] = [];
    const res = await runInvestigation({
      model: new WorkersAiModelClient({
        runner: async (_m, input) => {
          inputs.push(structuredClone(input));
          return reply({ tool_calls: [fnCall(`x${inputs.length}`, "list_changes", {})] });
        },
      }),
      tools,
      brief: BRIEF,
      budgets: { maxTurns: 5, finishNearLimit: true },
    });
    expect(res.status).toBe("incomplete");
    const names = inputs.map((i) =>
      i.tools
        .map((t) => t.function.name)
        .sort()
        .join(),
    );
    // Four turns before the limit only the finishing tools are left, and on the last turn
    // only submit_report.
    expect(names).toHaveLength(5);
    expect(names[0]).toContain("list_changes");
    expect(names.slice(1)).toEqual([
      "record_finding,submit_report",
      "record_finding,submit_report",
      "record_finding,submit_report",
      "submit_report",
    ]);
    const last = inputs.at(-1)!.messages;
    expect(last.some((m) => m.content.includes(LAST_TURN_MESSAGE))).toBe(true);
    // The notes say which findings can be cited.
    expect(last.some((m) => m.content.includes("No finding is verified yet"))).toBe(true);
    // Calls to tools that weren't offered are refused, not run.
    expect(res.toolCalls).toHaveLength(1);
    expect(last.some((m) => m.content.includes("Not available now"))).toBe(true);
    expect(last.filter((m) => m.content.includes(FINISH_MESSAGE))).toHaveLength(1);
  });

  it("hands the model an overview it can cite when prefetchOverview is set", async () => {
    const tools = stubTools({
      find_anomalies: () => ok({ anomalies: [{ service: "payment-service", direction: "up" }] }),
      list_changes: () => ok({ changes: [{ id: "chg-1", service: "payment-service" }] }),
    });
    const inputs: ChatInput[] = [];
    const res = await runInvestigation({
      model: new WorkersAiModelClient({
        runner: async (_m, input) => {
          inputs.push(structuredClone(input));
          return reply({
            tool_calls: [
              fnCall("f1", "record_finding", {
                statement: "A change hit payment-service.",
                call_id: "C2",
                quote: '"service":"payment-service","id":"chg-1"',
              }),
            ],
          });
        },
      }),
      tools,
      brief: BRIEF,
      budgets: { maxTurns: 1, prefetchOverview: true },
    });
    const brief = inputs[0]!.messages.find((m) => m.role === "user")!.content;
    expect(brief).toContain(OVERVIEW_MESSAGE);
    expect(brief).toContain("call_id: C1");
    expect(brief).toContain('"id":"chg-1"');
    expect(res.toolCalls.map((c) => c.tool)).toEqual(["find_anomalies", "list_changes"]);
    // The model can cite the overview, here with fields in a different order.
    expect(res.findings[0]).toMatchObject({ verified: true, verification: "fields" });
  });

  it("still records findings and accepts a report after closing the tools", async () => {
    const { g, conn } = await scenarioConnection("checkout-latency");
    closers.push(() => conn.close());
    const runner = scriptedRunner();
    const res = await runInvestigation({
      model: new WorkersAiModelClient({ runner }),
      tools: conn.tools,
      skills: conn.skills,
      brief: g.brief,
      strictTools: false,
      budgets: { maxTurns: 4, finishNearLimit: true },
    });
    expect(res.status).toBe("completed");
    expect(res.findings[0]!.verified).toBe(true);
    expect(runner.inputs[1]!.tools.map((t) => t.function.name).sort()).toEqual([
      "record_finding",
      "submit_report",
    ]);
  });

  it("stops before a turn once the neuron budget is used", async () => {
    const tools = stubTools({ list_changes: () => ok({ changes: [] }) });
    let calls = 0;
    const res = await runInvestigation({
      model: new WorkersAiModelClient({
        runner: async () => {
          calls++;
          return reply(
            { tool_calls: [fnCall(`n${calls}`, "list_changes", {})] },
            { prompt_tokens: 100, completion_tokens: 10, neurons: 40 },
          );
        },
      }),
      tools,
      brief: BRIEF,
      budgets: { maxNeurons: 100 },
    });
    expect(calls).toBe(3);
    expect(res.status).toBe("incomplete");
    expect(res.reason).toContain("neuron budget");
  });
});
