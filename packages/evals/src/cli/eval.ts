/**
 * Runs the evaluation suite and writes results to evals/results/.
 *
 *   npm run eval                                   # rule-based baseline, all scenarios, both conditions
 *   npm run eval -- --agent claude --allow-billed  # Claude (billed: one investigation per scenario × condition)
 *   npm run eval -- --scenarios checkout-latency --conditions normal --out .incidentlens/evals
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  AnthropicModelClient,
  BaselineModelClient,
  DEFAULT_BUDGETS,
  DEFAULT_CLAUDE_MODEL,
  type Effort,
  PRICES_AS_OF,
} from "@incidentlens/agent";
import { hasScenario } from "@incidentlens/scenarios";
import { CONDITIONS, type ConditionName, type EvalAgent, runEval } from "../runner.js";
import { renderMarkdown } from "../summary.js";

const { values } = parseArgs({
  options: {
    agent: { type: "string", default: "baseline" },
    model: { type: "string", default: DEFAULT_CLAUDE_MODEL },
    effort: { type: "string", default: "high" },
    scenarios: { type: "string" },
    conditions: { type: "string" },
    out: { type: "string", default: "evals/results" },
    "allow-billed": { type: "boolean", default: false },
  },
});
const err = (s: string) => process.stderr.write(`${s}\n`);

let agent: EvalAgent;
if (values.agent === "baseline") {
  agent = { name: "baseline", create: () => new BaselineModelClient() };
} else if (values.agent === "claude") {
  if (!values["allow-billed"]) {
    err(
      "Evaluating Claude makes billed API calls (one investigation per scenario and condition). Re-run with --allow-billed to proceed.",
    );
    process.exit(1);
  }
  const model = values.model!;
  const effort = values.effort as Effort;
  agent = { name: `claude-${effort}`, create: () => new AnthropicModelClient({ model, effort }) };
} else {
  err(`unknown --agent "${values.agent}" (use baseline or claude)`);
  process.exit(1);
}

const scenarios = values.scenarios?.split(",").map((s) => s.trim());
for (const s of scenarios ?? []) {
  if (!hasScenario(s)) {
    err(`unknown scenario ${s}`);
    process.exit(1);
  }
}
const conditions = values.conditions?.split(",").map((c) => c.trim()) as
  | ConditionName[]
  | undefined;
for (const c of conditions ?? []) {
  if (!(c in CONDITIONS)) {
    err(`unknown condition ${c} (use ${Object.keys(CONDITIONS).join(", ")})`);
    process.exit(1);
  }
}

const startedAt = new Date();
const records = await runEval({
  agents: [agent],
  ...(scenarios ? { scenarios } : {}),
  ...(conditions ? { conditions } : {}),
  onProgress: (r, i, total) =>
    err(
      `[${i}/${total}] ${r.scenario} (${r.condition}): ${r.score.solved ? "solved" : "not solved"} — ${r.report ? `${r.report.component} / ${r.report.category} / ${r.report.triggering_change_id ?? "none"}` : r.status}`,
    ),
});

let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const dirty = execFileSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  if (dirty) commit += " (with uncommitted changes)";
} catch {
  commit = "not a git commit (working tree)";
}
const meta = {
  generated_at: startedAt.toISOString(),
  agent: agent.name,
  provider: records[0]?.provider ?? "",
  model: records[0]?.model ?? "",
  conditions: conditions ?? Object.keys(CONDITIONS),
  budgets: DEFAULT_BUDGETS,
  prices_as_of: PRICES_AS_OF,
  code_version: commit,
  node: process.version,
  note: "Scenarios are synthetic and generated deterministically; each run is one investigation per scenario and condition.",
};

await mkdir(values.out!, { recursive: true });
const base = join(values.out!, `${startedAt.toISOString().slice(0, 10)}-${agent.name}`);
await writeFile(`${base}.json`, `${JSON.stringify({ meta, records }, null, 2)}\n`);
await writeFile(`${base}.md`, renderMarkdown(records, meta));
err(`Wrote ${base}.json and ${base}.md`);
