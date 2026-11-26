/**
 * Runs one investigation on a simulated scenario.
 *
 *   npm run investigate -- --scenario checkout-latency                 # rule-based baseline (offline, free)
 *   npm run investigate -- --scenario checkout-latency --agent claude  # Claude (billed API calls)
 *
 * Progress goes to stderr; the full result (report, findings, tool calls,
 * usage, trace) is written to .incidentlens/runs/ (gitignored).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { generateScenario, hasScenario, listScenarios } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import { AnthropicModelClient, DEFAULT_CLAUDE_MODEL, type Effort } from "../anthropic.js";
import { BaselineModelClient } from "../baseline.js";
import type { InvestigationEvent } from "../events.js";
import { runInvestigation } from "../loop.js";
import { connectInProcess } from "../mcp.js";
import type { ModelClient } from "../model.js";

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    agent: { type: "string", default: "baseline" },
    model: { type: "string", default: DEFAULT_CLAUDE_MODEL },
    effort: { type: "string", default: "high" },
    "max-cost": { type: "string", default: "2" },
    out: { type: "string", default: ".incidentlens/runs" },
    quiet: { type: "boolean", default: false },
  },
});

const err = (s: string) => process.stderr.write(`${s}\n`);

if (!values.scenario || !hasScenario(values.scenario)) {
  err(
    "Usage: npm run investigate -- --scenario <id> [--agent baseline|claude] [--model id] [--effort level] [--max-cost usd]",
  );
  err("Scenarios:");
  for (const s of listScenarios()) err(`  ${s.id.padEnd(26)} ${s.title}`);
  process.exit(1);
}

let model: ModelClient;
if (values.agent === "baseline") model = new BaselineModelClient();
else if (values.agent === "claude") {
  model = new AnthropicModelClient({ model: values.model, effort: values.effort as Effort });
  err(
    `Using ${values.model} (effort ${values.effort}). This makes billed API calls; budget $${values["max-cost"]}.`,
  );
} else {
  err(`unknown --agent "${values.agent}" (use baseline or claude)`);
  process.exit(1);
}

const g = generateScenario(values.scenario);
const conn = await connectInProcess({
  backend: new MemoryTelemetryBackend(g.dataset),
  incident: g.brief,
});

const short = (v: unknown, n = 120) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const onEvent = (e: InvestigationEvent) => {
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
    case "finished":
      err(`\n${e.status}: ${e.reason}`);
      break;
  }
};

err(
  `Scenario ${g.info.id}: ${g.info.title}. Alert ${g.brief.alert.name} on ${g.brief.alert.service}.`,
);
const result = await runInvestigation({
  model,
  tools: conn.tools,
  skills: conn.skills,
  brief: g.brief,
  onEvent,
  budgets: { maxCostUsd: Number(values["max-cost"]) },
});
await conn.close();

if (result.report) {
  const r = result.report;
  err(
    `\nRoot cause: ${r.root_cause.component} (${r.root_cause.category}), trigger ${r.root_cause.triggering_change_id ?? "none"}, confidence ${r.confidence}`,
  );
  err(r.summary);
}
err(
  `Turns ${result.turns}, tool calls ${result.toolCalls.length}, findings ${result.findings.filter((f) => f.verified).length}/${result.findings.length} verified, cost $${result.costUsd.toFixed(4)}${result.costComplete ? "" : " (incomplete)"}`,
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
