/**
 * Runs one investigation on a simulated scenario.
 *
 *   npm run investigate -- --scenario checkout-latency                      # rule-based baseline (offline, free)
 *   npm run investigate -- --scenario checkout-latency --agent claude       # Claude (billed API calls)
 *   npm run investigate -- --scenario checkout-latency --agent workers-ai \
 *     --gateway https://<worker>.workers.dev --record run.json              # Workers AI via the metered gateway
 *
 * Workers AI runs go through the hosted gateway, which counts every neuron
 * against the app's daily cap. They need INCIDENTLENS_RECORDER_KEY (the
 * gateway's RECORDER_KEY secret) so they are not limited like a visitor.
 *
 * Progress goes to stderr; the full result is written to .incidentlens/runs/
 * (gitignored). --record also writes a replayable recording.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { generateScenario, hasScenario, listScenarios } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import { AnthropicModelClient, DEFAULT_CLAUDE_MODEL, type Effort } from "../anthropic.js";
import { BaselineModelClient } from "../baseline.js";
import type { InvestigationEvent } from "../events.js";
import { type Budgets, runInvestigation } from "../loop.js";
import { connectInProcess } from "../mcp.js";
import type { ModelClient } from "../model.js";
import { toRecording } from "../recording.js";
import {
  DEFAULT_WORKERS_AI_MODEL,
  findWorkersAiModel,
  type GatewayRun,
  gatewayRunner,
  WorkersAiModelClient,
} from "../workers-ai.js";
import { WORKERS_AI_RUN } from "../workers-ai-settings.js";

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    agent: { type: "string", default: "baseline" },
    model: { type: "string" },
    effort: { type: "string", default: "high" },
    "max-cost": { type: "string", default: "2" },
    gateway: { type: "string" },
    record: { type: "string" },
    out: { type: "string", default: ".incidentlens/runs" },
    quiet: { type: "boolean", default: false },
  },
});

const err = (s: string) => process.stderr.write(`${s}\n`);

if (!values.scenario || !hasScenario(values.scenario)) {
  err(
    "Usage: npm run investigate -- --scenario <id> [--agent baseline|claude|workers-ai] [--model id] [--gateway url] [--record file]",
  );
  err("Scenarios:");
  for (const s of listScenarios()) err(`  ${s.id.padEnd(26)} ${s.title}`);
  process.exit(1);
}

const g = generateScenario(values.scenario);
let model: ModelClient;
let label: string;
let budgets: Partial<Budgets> = { maxCostUsd: Number(values["max-cost"]) };
let maxOutputChars: number | undefined;
let keepRecentToolResults: number | undefined;
let finishRun: (() => Promise<void>) | undefined;

if (values.agent === "baseline") {
  model = new BaselineModelClient();
  label = "Rule-based baseline (no AI)";
} else if (values.agent === "claude") {
  const id = values.model ?? DEFAULT_CLAUDE_MODEL;
  model = new AnthropicModelClient({ model: id, effort: values.effort as Effort });
  label = id;
  err(
    `Using ${id} (effort ${values.effort}). This makes billed API calls; budget $${values["max-cost"]}.`,
  );
} else if (values.agent === "workers-ai") {
  const config = findWorkersAiModel(values.model ?? DEFAULT_WORKERS_AI_MODEL);
  const key = process.env.INCIDENTLENS_RECORDER_KEY;
  if (!config || !values.gateway || !key) {
    err("--agent workers-ai needs --gateway <url>, a known --model and INCIDENTLENS_RECORDER_KEY.");
    process.exit(1);
  }
  const base = values.gateway.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/runs`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-incidentlens-recorder": key },
    body: JSON.stringify({ model: config.key, scenario: values.scenario }),
  });
  const body = (await res.json()) as {
    run?: GatewayRun & { reserved: number };
    error?: { message: string };
  };
  if (!res.ok || !body.run) {
    err(`The gateway refused the run: ${body.error?.message ?? `HTTP ${res.status}`}`);
    process.exit(1);
  }
  const run = body.run;
  err(`Workers AI ${config.label} through ${base}; ${run.reserved} neurons reserved for this run.`);
  model = new WorkersAiModelClient({
    model: config.key,
    keepRecentToolResults: WORKERS_AI_RUN.keepRecentToolResults,
    maxOutputTokens: WORKERS_AI_RUN.maxOutputTokens,
    runner: gatewayRunner({ url: `${base}/api/ai/run`, run, modelKey: config.key }),
  });
  label = config.label;
  budgets = WORKERS_AI_RUN.budgets(run.reserved);
  maxOutputChars = WORKERS_AI_RUN.maxOutputChars;
  keepRecentToolResults = WORKERS_AI_RUN.keepRecentToolResults;
  finishRun = async () => {
    await fetch(`${base}/api/runs/${run.id}/finish`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${run.token}` },
      body: "{}",
    }).catch(() => undefined);
  };
} else {
  err(`unknown --agent "${values.agent}" (use baseline, claude or workers-ai)`);
  process.exit(1);
}

const connectOpts: Parameters<typeof connectInProcess>[0] = {
  backend: new MemoryTelemetryBackend(g.dataset),
  incident: g.brief,
};
if (maxOutputChars !== undefined) connectOpts.maxOutputChars = maxOutputChars;
const conn = await connectInProcess(connectOpts);

const short = (v: unknown, n = 120) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const events: InvestigationEvent[] = [];
const onEvent = (e: InvestigationEvent) => {
  events.push(e);
  if (values.quiet) return;
  switch (e.type) {
    case "turn_started":
      err(`\n— turn ${e.turn}`);
      break;
    case "assistant_text":
      err(`  ${short(e.text, 400)}`);
      break;
    case "tool_call":
      err(`  → ${e.call_id} ${e.tool} ${short(e.args)}`);
      break;
    case "tool_result":
      err(
        `  ← ${e.call_id} ${e.is_error ? "ERROR " : ""}${e.output.length} chars${e.attempts > 1 ? `, ${e.attempts} attempts` : ""}${e.suspicious ? ", suspicious content flagged" : ""}`,
      );
      break;
    case "finding_recorded":
      err(
        `  ✎ ${e.finding.id} ${e.finding.verified ? "verified" : "NOT verified"}: ${short(e.finding.statement)}`,
      );
      break;
    case "report_rejected":
      err(`  ✗ report rejected: ${short(e.issues.join("; "), 300)}`);
      break;
    case "usage":
      if (e.neurons !== undefined)
        err(
          `  · ${e.usage.input_tokens} in / ${e.usage.output_tokens} out tokens, ${e.neurons} neurons`,
        );
      break;
    case "finished":
      err(`\n${e.status}: ${e.reason}`);
      break;
  }
};

err(
  `Scenario ${g.info.id}: ${g.info.title}. Alert ${g.brief.alert.name} on ${g.brief.alert.service}.`,
);
let result: Awaited<ReturnType<typeof runInvestigation>>;
try {
  result = await runInvestigation({
    model,
    tools: conn.tools,
    skills: conn.skills,
    brief: g.brief,
    onEvent,
    budgets,
  });
} finally {
  await conn.close();
  await finishRun?.();
}

if (result.report) {
  const r = result.report;
  err(
    `\nRoot cause: ${r.root_cause.component} (${r.root_cause.category}), trigger ${r.root_cause.triggering_change_id ?? "none"}, confidence ${r.confidence}`,
  );
  err(r.summary);
}
err(
  `Turns ${result.turns}, tool calls ${result.toolCalls.length}, findings ${result.findings.filter((f) => f.verified).length}/${result.findings.length} verified, ${result.usage.input_tokens + result.usage.cache_read_input_tokens} input / ${result.usage.output_tokens} output tokens${result.neurons ? `, ${Math.round(result.neurons)} neurons` : ""}, cost $${result.costUsd.toFixed(4)}${result.costComplete ? "" : " (incomplete)"}`,
);

await mkdir(values.out!, { recursive: true });
const file = join(
  values.out!,
  `${new Date().toISOString().replace(/[:.]/g, "-")}-${values.scenario}-${values.agent}.json`,
);
const { state: _state, ...rest } = result;
await writeFile(
  file,
  JSON.stringify(
    { scenario: g.info, brief: g.brief, provider: model.provider, model: model.model, ...rest },
    null,
    2,
  ),
);
err(`Saved ${file}`);

if (values.record) {
  const settings: Parameters<typeof toRecording>[0]["settings"] = { budgets };
  if (maxOutputChars !== undefined) settings.maxOutputChars = maxOutputChars;
  if (keepRecentToolResults !== undefined) settings.keepRecentToolResults = keepRecentToolResults;
  const recording = toRecording({
    scenario: g.info.id,
    agent: { provider: model.provider, model: model.model, label },
    settings,
    brief: g.brief,
    events,
    result,
  });
  await mkdir(dirname(values.record), { recursive: true });
  await writeFile(values.record, `${JSON.stringify(recording)}\n`);
  err(`Recording written to ${values.record}`);
}
