/**
 * Runs one investigation on a simulated scenario.
 *
 *   npm run investigate -- --scenario checkout-latency                      # rule-based baseline (offline, free)
 *   npm run investigate -- --scenario checkout-latency --agent claude       # Claude (billed API calls)
 *   npm run investigate -- --scenario checkout-latency --agent workers-ai \
 *     --gateway https://<worker>.workers.dev \
 *     --record checkout-latency.gemma-4.json                                # Workers AI via the metered gateway
 *
 * Workers AI runs go through the hosted gateway, which counts every neuron
 * against the app's daily cap. They need INCIDENTLENS_RECORDER_KEY (the
 * gateway's RECORDER_KEY secret) so they are not limited like a visitor.
 *
 * Progress goes to stderr; the full result is written to .incidentlens/runs/
 * (gitignored). --record also writes a replayable recording, which the web app
 * publishes as it is, so:
 * - the file name must start with the scenario id (the site reads the incident from it);
 * - an existing file is replaced only with --force;
 * - the agent must be an AI (workers-ai or claude): a rule-based run is refused unless
 *   --allow-baseline is given, for a test;
 * - the harness must be committed: uncommitted changes under the harness paths, or a commit
 *   git cannot read, are refused unless --allow-dirty-harness is given, for a test;
 * - a run that ends as "failed" (a model call could not be made: allowance used up,
 *   timeouts, network) is not a result. Its recording is kept beside the result file
 *   instead and the command exits 1. Run that scenario again.
 * All but the last are checked before anything is reserved or spent. The recording says which
 * commit made it, and whether the harness had uncommitted changes.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
  type GatewayMeter,
  type GatewayRun,
  gatewayRunner,
  WorkersAiModelClient,
} from "../workers-ai.js";
import { WORKERS_AI_RUN } from "../workers-ai-settings.js";
import { HARNESS_PATHS, readHarnessVersion } from "./harness.js";
import {
  agentRecordingProblem,
  exitCodeFor,
  harnessRecordingProblem,
  recordPathProblem,
  type SavedRecording,
  saveRecording,
  timeoutNotice,
} from "./record.js";

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    agent: { type: "string", default: "baseline" },
    model: { type: "string" },
    effort: { type: "string", default: "high" },
    "max-cost": { type: "string", default: "2" },
    gateway: { type: "string" },
    record: { type: "string" },
    force: { type: "boolean", default: false },
    "allow-baseline": { type: "boolean", default: false },
    "allow-dirty-harness": { type: "boolean", default: false },
    out: { type: "string", default: ".incidentlens/runs" },
    quiet: { type: "boolean", default: false },
  },
});

const err = (s: string) => process.stderr.write(`${s}\n`);

if (!values.scenario || !hasScenario(values.scenario)) {
  err(
    "Usage: npm run investigate -- --scenario <id> [--agent baseline|claude|workers-ai] [--model id] [--gateway url] [--record file [--force] [--allow-baseline] [--allow-dirty-harness]]",
  );
  err("Scenarios:");
  for (const s of listScenarios()) err(`  ${s.id.padEnd(26)} ${s.title}`);
  process.exit(1);
}

const harness = readHarnessVersion();
// Checked before anything is reserved or spent: a run that could not be saved, or that the
// site must not publish, is not started.
if (values.record) {
  const problem =
    recordPathProblem(values.record, values.scenario, values.force) ??
    agentRecordingProblem(values.agent!, values["allow-baseline"]!) ??
    harnessRecordingProblem(harness, values["allow-dirty-harness"]!);
  if (problem) {
    err(problem);
    process.exit(1);
  }
  if (!harness) {
    err("Could not read the commit from git: the recording will not say which harness made it.");
  } else if (harness.dirty) {
    err(
      `Uncommitted changes under ${HARNESS_PATHS.join(", ")}: the recording will say it was made on commit ${harness.commit.slice(0, 7)} with a modified harness.`,
    );
  }
}
await mkdir(values.out!, { recursive: true });

const g = generateScenario(values.scenario);
let model: ModelClient;
let label: string;
let budgets: Partial<Budgets> = { maxCostUsd: Number(values["max-cost"]) };
let maxOutputChars: number | undefined;
let keepRecentToolResults: number | undefined;
let finishRun: (() => Promise<void>) | undefined;
/** What the gateway says the run has used, as of the last call it answered. */
let meter: GatewayMeter | undefined;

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
    runner: gatewayRunner({
      url: `${base}/api/ai/run`,
      run,
      modelKey: config.key,
      onMeter: (m) => {
        meter = m;
      },
    }),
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
    case "model_retry": {
      const what =
        e.reason === "empty_reply"
          ? "came back empty"
          : e.reason === "timeout"
            ? "timed out"
            : "failed";
      const counted = e.neurons
        ? `; ${e.estimated ? "an estimated " : ""}${e.neurons} neurons counted for it`
        : "";
      err(
        `  ↻ a model call ${what} after ${(e.duration_ms / 1000).toFixed(1)} s (${short(e.message)}) and was sent again${counted}`,
      );
      break;
    }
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
const timedOut = timeoutNotice(result.status, events);
if (timedOut) err(timedOut);

// The gateway charges what Workers AI reports, and its own estimate for a call that timed out.
// The run counts the same, so the two totals should agree: say whether they do.
const gatewayMeter = meter as GatewayMeter | undefined;
if (gatewayMeter) {
  const spent = Math.round(gatewayMeter.spent * 10) / 10;
  const counted = Math.round(result.neurons * 10) / 10;
  if (result.status === "failed") {
    err(
      `Gateway meter after the last call it answered: ${spent} of ${gatewayMeter.reserved} neurons.`,
    );
  } else if (Math.abs(gatewayMeter.spent - result.neurons) > 0.5) {
    err(
      `Gateway meter: ${spent} of ${gatewayMeter.reserved} neurons, but the run counted ${counted}. The recording carries the run's count.`,
    );
  } else {
    err(
      `Gateway meter: ${spent} of ${gatewayMeter.reserved} neurons, the same as the run counted.`,
    );
  }
}

const file = join(
  values.out!,
  `${new Date().toISOString().replace(/[:.]/g, "-")}-${values.scenario}-${values.agent}.json`,
);
const { state: _state, ...rest } = result;
await writeFile(
  file,
  JSON.stringify(
    {
      scenario: g.info,
      brief: g.brief,
      provider: model.provider,
      model: model.model,
      ...(harness ? { harness } : {}),
      ...(gatewayMeter ? { gatewayMeter } : {}),
      ...rest,
    },
    null,
    2,
  ),
);
err(`Saved ${file}`);

let saved: SavedRecording | undefined;
if (values.record) {
  const settings: Parameters<typeof toRecording>[0]["settings"] = { budgets };
  if (maxOutputChars !== undefined) settings.maxOutputChars = maxOutputChars;
  if (keepRecentToolResults !== undefined) settings.keepRecentToolResults = keepRecentToolResults;
  const recording = toRecording({
    scenario: g.info.id,
    agent: { provider: model.provider, model: model.model, label },
    harness,
    settings,
    brief: g.brief,
    events,
    result,
  });
  saved = await saveRecording({
    recording,
    file: values.record,
    force: values.force,
    resultFile: file,
  });
  err(
    saved.published
      ? `Recording written to ${saved.file}`
      : `${saved.reason} The recording is kept at ${saved.file}`,
  );
}

// With --quiet the run's last event was not printed, and a failure must not pass unseen.
if (result.status === "failed" && values.quiet) err(`failed: ${result.reason}`);
// 1 for a failed run, or a recording that is not where --record said (see exitCodeFor).
if (exitCodeFor(result.status, saved) !== 0) process.exitCode = 1;
