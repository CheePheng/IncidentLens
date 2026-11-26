/**
 * The engine: simulator, telemetry backend, MCP server and investigation loop,
 * all inside a Web Worker. The page asks it to prepare a scenario (generate
 * its telemetry), call MCP tools for the explorer, or run an investigation.
 *
 * Live runs call the model through the gateway (/api/ai/run), which meters
 * every call; everything else runs here, at no server cost.
 */
import {
  BaselineModelClient,
  connectInProcess,
  gatewayRunner,
  type InProcessConnection,
  type InvestigationEvent,
  type ModelClient,
  runInvestigation,
  toRecording,
  WORKERS_AI_RUN,
  WorkersAiModelClient,
} from "@incidentlens/agent";
import { type GeneratedScenario, generateScenario } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import type { EngineMessage, EngineRequest, PreparedScenario, RunRequest } from "./protocol.js";

interface Loaded {
  g: GeneratedScenario;
  backend: MemoryTelemetryBackend;
  generationMs: number;
}

const scope = self as unknown as {
  postMessage(message: EngineMessage): void;
  onmessage: ((ev: MessageEvent<EngineRequest>) => void) | null;
};
const post = (m: EngineMessage) => scope.postMessage(m);

const loaded = new Map<string, Loaded>();
const explorers = new Map<string, Promise<InProcessConnection>>();
const runs = new Map<number, AbortController>();

function load(id: string): Loaded {
  let l = loaded.get(id);
  if (!l) {
    const t0 = performance.now();
    const g = generateScenario(id);
    l = { g, backend: new MemoryTelemetryBackend(g.dataset), generationMs: performance.now() - t0 };
    // Keep at most two scenarios in memory (each is ~25 MB).
    if (loaded.size >= 2) {
      const oldest = loaded.keys().next().value!;
      loaded.delete(oldest);
      explorers.get(oldest)?.then((c) => c.close());
      explorers.delete(oldest);
    }
    loaded.set(id, l);
  }
  return l;
}

function explorer(id: string): Promise<InProcessConnection> {
  let c = explorers.get(id);
  if (!c) {
    const l = load(id);
    c = connectInProcess({ backend: l.backend, incident: l.g.brief, skills: false });
    explorers.set(id, c);
  }
  return c;
}

function prepare(id: string): PreparedScenario {
  const l = load(id);
  const d = l.g.dataset;
  return {
    id,
    alert: l.g.brief.alert,
    environment: d.environment,
    now: l.g.brief.now,
    coverage: d.coverage,
    counts: {
      spans: d.spans.length,
      logs: d.logs.length,
      metrics: d.metrics.length,
      changes: d.changes.length,
    },
    generationMs: Math.round(l.generationMs),
  };
}

async function run(msgId: number, req: RunRequest) {
  const l = load(req.scenario);
  const controller = new AbortController();
  runs.set(msgId, controller);
  let model: ModelClient;
  let label: string;
  let budgets = {};
  let maxOutputChars: number | undefined;
  let keepRecentToolResults: number | undefined;
  if (req.agent === "baseline") {
    model = new BaselineModelClient();
    label = "Rule-based baseline (no AI)";
  } else {
    const client = new WorkersAiModelClient({
      model: req.model,
      keepRecentToolResults: WORKERS_AI_RUN.keepRecentToolResults,
      maxOutputTokens: WORKERS_AI_RUN.maxOutputTokens,
      runner: gatewayRunner({
        url: req.gatewayUrl,
        run: req.run,
        modelKey: req.model,
        onMeter: (m) => post({ id: msgId, type: "meter", spent: m.spent, reserved: m.reserved }),
      }),
    });
    model = client;
    label = client.config.label;
    budgets = WORKERS_AI_RUN.budgets(req.run.reserved);
    maxOutputChars = WORKERS_AI_RUN.maxOutputChars;
    keepRecentToolResults = WORKERS_AI_RUN.keepRecentToolResults;
  }

  const connectOpts: Parameters<typeof connectInProcess>[0] = {
    backend: l.backend,
    incident: l.g.brief,
  };
  if (maxOutputChars !== undefined) connectOpts.maxOutputChars = maxOutputChars;
  const conn = await connectInProcess(connectOpts);
  const events: InvestigationEvent[] = [];
  try {
    const result = await runInvestigation({
      model,
      tools: conn.tools,
      skills: conn.skills,
      brief: l.g.brief,
      budgets,
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event);
        post({ id: msgId, type: "event", event });
      },
    });
    const settings: Parameters<typeof toRecording>[0]["settings"] = { budgets };
    if (maxOutputChars !== undefined) settings.maxOutputChars = maxOutputChars;
    if (keepRecentToolResults !== undefined) settings.keepRecentToolResults = keepRecentToolResults;
    const recording = toRecording({
      scenario: req.scenario,
      agent: { provider: model.provider, model: model.model, label },
      settings,
      brief: l.g.brief,
      events,
      result,
    });
    post({ id: msgId, type: "result", value: { recording } });
  } finally {
    runs.delete(msgId);
    await conn.close();
  }
}

scope.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    switch (msg.method) {
      case "prepare":
        post({ id: msg.id, type: "result", value: prepare(msg.scenario) });
        break;
      case "tool": {
        const conn = await explorer(msg.scenario);
        const out = await conn.tools.callTool(msg.name, msg.args);
        post({ id: msg.id, type: "result", value: out });
        break;
      }
      case "run":
        await run(msg.id, msg.request);
        break;
      case "cancel":
        runs.get(msg.target)?.abort();
        post({ id: msg.id, type: "result", value: true });
        break;
    }
  } catch (err) {
    post({ id: msg.id, type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
