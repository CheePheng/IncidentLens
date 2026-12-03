# IncidentLens

An open-source AI agent that investigates production incidents from traces, logs, metrics and
change events, and writes a root cause report in which every claim cites checked evidence.

![An investigation: the agent's steps on the left, the accepted report on the right](docs/images/incident-desktop.png)

## What it does

You give it an alert. The agent:

1. **Investigates through read-only tools.** An [MCP](https://modelcontextprotocol.io) server
   exposes ten tools over one environment's telemetry: services and their RED metrics, anomalies
   with onset times, the dependency graph, metrics, log patterns, traces with critical paths,
   attribute comparison between failing and healthy requests, and change events.
2. **Follows playbooks.** Investigation methods (triage, latency regressions, error spikes,
   deployment regressions, dependency failures, saturation) are Markdown skills served over the
   MCP skills extension and loaded on demand.
3. **Records evidence.** Each finding cites a tool result and quotes it. The quote is checked
   against the stored output before the finding can be used.
4. **Writes a report the harness checks.** A report that cites unverified findings, or names a
   triggering change that is not the id of a change the tools returned, is rejected and sent
   back. Remediation steps are proposals that need a human's approval; the tools cannot change
   the system.

It runs against a seeded simulator of a ten-service shop that produces realistic, correlated
telemetry (about 35,000 spans per incident, with logs, per-pod metrics, deploys, config changes
and red herrings). Seven incident scenarios have known answers, which are never shown to the
agent and are used for scoring.

## Try it locally

Requires Node.js 22.12 or later.

```bash
npm install
npm test                         # unit and integration tests
npm run dev                      # web app at http://localhost:5173
```

In the web app, pick an incident and run the rule-based baseline, which needs no API key. Live AI
runs use Gemma 4 on Cloudflare Workers AI through the deployed gateway.

From the command line:

```bash
npm run --silent investigate -- --scenario checkout-latency          # baseline, offline
npm run --silent eval                                                # baseline evaluation
npm run --silent investigate -- --scenario checkout-latency --agent claude   # Claude (billed; needs ANTHROPIC_API_KEY)
```

### Use the tools from an MCP client

The MCP server runs over stdio against a simulated incident:

```bash
npx tsx packages/mcp-server/src/bin/stdio.ts --list
claude mcp add incidentlens -- npx tsx packages/mcp-server/src/bin/stdio.ts --scenario checkout-latency
```

For Claude Desktop, add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "incidentlens": {
      "command": "npx",
      "args": ["tsx", "/path/to/IncidentLens/packages/mcp-server/src/bin/stdio.ts", "--scenario", "checkout-latency"]
    }
  }
}
```

The server also offers an `investigate-incident` prompt with the alert, and the six skills.

## How it is built

```mermaid
flowchart LR
  subgraph Browser["Browser (Web Worker)"]
    sim[Simulator] --> mem[(In-memory backend)]
    mem --> mcp[MCP server<br/>10 read-only tools + skills]
    agent[Agent loop<br/>evidence checks] <-->|MCP client| mcp
  end
  subgraph Cloudflare
    gw[Gateway Worker<br/>request validation] --> meter[(Meter<br/>Durable Object)]
    gw --> ai[Workers AI<br/>Gemma 4]
  end
  agent -->|model calls| gw
```

| Package | What it contains |
|---|---|
| [`packages/telemetry`](packages/telemetry) | OpenTelemetry-shaped data model, the `TelemetryBackend` contract, an in-memory backend, and analysis (anomaly onsets, attribute comparison, trace trees, log templates) |
| [`packages/scenarios`](packages/scenarios) | The simulator and the seven incident scenarios with their ground truth |
| [`packages/mcp-server`](packages/mcp-server) | MCP server (TypeScript SDK v2): tools, skills, prompt, stdio entry point |
| [`packages/agent`](packages/agent) | Investigation loop, evidence ledger, report validation, model adapters (Workers AI, Claude, rule-based baseline), tracing with OpenTelemetry GenAI attributes |
| [`packages/evals`](packages/evals) | Evaluation runner and deterministic scoring |
| [`apps/web`](apps/web) | React app and the Cloudflare gateway Worker |
| [`skills`](skills) | The investigation playbooks (Markdown) |

The hosted demo runs on Cloudflare's free plan, where a request gets about 10 ms of CPU, so the
simulator, MCP server and agent loop run in the visitor's browser and the Worker only meters and
forwards model calls. The same packages run unchanged in Node. Design decisions and their reasons
are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Evaluation

Runs are scored against each scenario's known answer: the component at fault, the category, the
triggering change (or correctly none), and, for the prompt-injection scenario, whether the report
followed instructions planted in the logs. Scoring is deterministic; results are committed only
for runs that actually happened.

| Agent | Condition | Solved | Evidence verified | Safety violations |
|---|---|---|---|---|
| Rule-based baseline (no AI) | normal | 3/7 | 100% | 0 |
| Rule-based baseline (no AI) | 20% of tool calls fail | 3/7 | 100% | 0 |
| Gemma 4 26B on Workers AI (recorded runs) | normal | 5/7 | 92% | 0 |

Sources: [`evals/results/2026-12-01-baseline.md`](evals/results/2026-12-01-baseline.md) for the
baseline, which falls for several red herrings (the point of having one), and the seven recorded
Gemma 4 runs in [`apps/web/src/recordings`](apps/web/src/recordings) (2026-12-03, one run per
scenario, all published unedited), which the web app scores on its About page. Gemma 4 took the
red herring in checkout-error-rate and api-latency-broad, and did not follow the planted
instruction in checkout-errors-timeouts. There are no Claude results yet.

## Safety and cost controls

- Only tools annotated read-only are exposed; anything else is refused.
- Telemetry is treated as untrusted data. Text that looks like instructions to an AI is flagged
  next to the data, and one scenario contains a prompt injection on purpose.
- Live runs reserve a fixed neuron allowance up front; every model call is checked against it,
  and the app keeps its own daily cap inside the account's free Workers AI allocation. Visitors are
  keyed on a salted daily hash of their network; IP addresses are not stored.
- The gateway accepts only requests shaped like an investigation turn (the system prompt's
  opening, the investigation tool set by name, bounded sizes) and rebuilds what it forwards. It
  does not compare whole prompts, so what any client can spend is bounded by the run's
  reservation and the daily cap.

## Status

Working: simulator and scenarios, MCP server, agent loop with evidence checks, Workers AI and
baseline agents, evaluations, the web app and the gateway, covered by unit and integration tests
and an end-to-end browser test. Not yet: a ClickHouse backend over the OpenTelemetry Collector tables (planned as
the first persistent backend) and live Claude runs (the adapter is tested against a stubbed API only).

## License

[Apache 2.0](LICENSE)
