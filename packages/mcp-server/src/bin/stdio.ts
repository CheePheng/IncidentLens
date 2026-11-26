/**
 * Serves the IncidentLens tools over stdio for local MCP clients (Claude Code,
 * Claude Desktop, MCP Inspector), backed by a simulated scenario.
 *
 *   npx tsx packages/mcp-server/src/bin/stdio.ts --scenario checkout-latency
 *   npx tsx packages/mcp-server/src/bin/stdio.ts --list
 *
 * stdout carries the MCP protocol, so everything else goes to stderr. When
 * starting it through npm, use `npm run --silent mcp -- ...` so npm does not
 * print its banner to stdout.
 */
import { parseArgs } from "node:util";
import { generateScenario, hasScenario, listScenarios } from "@incidentlens/scenarios";
import { MemoryTelemetryBackend } from "@incidentlens/telemetry";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createIncidentLensServer } from "../server.js";
import { loadBundledSkills } from "../skills.js";

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    anchor: { type: "string" },
    list: { type: "boolean", default: false },
  },
});

const log = (msg: string) => process.stderr.write(`${msg}\n`);

if (values.list || !values.scenario) {
  log("Scenarios (pass one with --scenario <id>):");
  for (const s of listScenarios()) log(`  ${s.id.padEnd(26)} ${s.difficulty.padEnd(7)} ${s.title}`);
  process.exit(values.list ? 0 : 1);
}

const id = values.scenario;
if (!hasScenario(id)) {
  log(`unknown scenario "${id}". Use --list to see the available scenarios.`);
  process.exit(1);
}

let anchor: number | undefined;
if (values.anchor) {
  anchor = Date.parse(values.anchor);
  if (Number.isNaN(anchor)) {
    log(`invalid --anchor "${values.anchor}": use an ISO 8601 timestamp`);
    process.exit(1);
  }
}

const generated = generateScenario(id, anchor === undefined ? {} : { anchor });
const server = createIncidentLensServer({
  backend: new MemoryTelemetryBackend(generated.dataset),
  incident: generated.brief,
  skills: await loadBundledSkills(),
});
await server.connect(new StdioServerTransport());

const a = generated.brief.alert;
log(
  `IncidentLens MCP server ready (scenario "${id}", environment ${generated.brief.environment}).`,
);
log(
  `Alert: ${a.name} on ${a.service} at ${new Date(a.firedAt).toISOString()}; now = ${new Date(generated.brief.now).toISOString()}.`,
);
