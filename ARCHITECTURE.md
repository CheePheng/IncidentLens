# IncidentLens architecture

Status: design agreed; partially implemented. See `TASKS.md` for what exists and what is verified.

## Overview

```
                 ┌──────────────────────── Cloudflare Worker (apps/web) ────────────────────────┐
 Browser ──────► │  React SPA (static assets)   REST API   /mcp (remote MCP, read-only)         │
                 │                                 │                                             │
                 │                    InvestigationDO (one per investigation, SQLite)            │
                 │                      runs the agent loop in alarm() with checkpoints          │
                 │                      streams events to the UI over SSE                        │
                 │                    ControlDO (singleton): daily budget + investigation index  │
                 └──────────────────────────────────────────────────────────────────────────────┘
                                                   │
   packages/agent ── ModelSession (Anthropic | rule-based baseline | scripted test model)
        │  MCP client (in-process InMemoryTransport, or remote servers)
   packages/mcp-server ── read-only telemetry tools + Markdown skills (MCP skills extension)
        │
   packages/telemetry ── TelemetryBackend interface ── MemoryBackend (demo, evals, tests)
                                                    └─ ClickHouseBackend (OTel Collector tables)
   packages/scenarios ── seeded simulator → TelemetryDataset (+ OTLP export for ClickHouse seeding)
   packages/evals ── scenario × condition × agent runs, deterministic scoring, committed results
```

## Packages

| Package                    | Responsibility                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@incidentlens/telemetry`  | Canonical OTel-shaped model, `TelemetryBackend` contract, in-memory backend, ClickHouse backend (`./clickhouse`), analysis (anomalies, attribute comparison, trace trees, log templates), typed errors, fault injection. |
| `@incidentlens/scenarios`  | Deterministic simulator of a 10-service shop; scenario catalog with ground truth kept separate from generated data.                                                                                                      |
| `@incidentlens/mcp-server` | MCP server factory exposing the telemetry tools and skills; stdio binary for local MCP clients.                                                                                                                          |
| `@incidentlens/agent`      | Investigation loop, model adapters, tool registry and policy, evidence verification, report schema, context management, agent tracing, CLI.                                                                              |
| `@incidentlens/evals`      | Eval runner, scoring, result files.                                                                                                                                                                                      |
| `apps/web`                 | Cloudflare Worker (API, Durable Objects, `/mcp`) + React UI, built with `@cloudflare/vite-plugin`.                                                                                                                       |

## Key decisions

### Telemetry: thin backend contract, shared analysis

Backends implement a small set of read-only query primitives (`requestStats`, `requestSeries`,
`dependencies`, `metricCatalog`, `metricSeries`, `searchLogs`, `logPatterns`, `searchSpans`,
`getTrace`, `listChanges`). Investigation logic (anomaly onset detection, BubbleUp-style attribute
comparison, critical path, N+1 collapsing) runs on top in `analysis/`, so adding a backend means
implementing retrieval only. The memory backend defines the semantics; the ClickHouse backend is
tested against it with shared contract tests (CI only — no Docker on the dev machine).

ClickHouse queries the **standard tables written by the OpenTelemetry Collector ClickHouse
exporter** (`otel_traces`, `otel_logs`, `otel_metrics_gauge`, `otel_metrics_sum`, ...), so any
OTel-instrumented system can be investigated without a custom schema. Change events are stored as
log records with `EventName = 'change'`. Multiple environments coexist via the
`deployment.environment.name` resource attribute. Queries must use ClickHouse query parameters
(`{name:Type}` + `param_name`), never string interpolation.

Why not ClickHouse for the public demo: a hosted ClickHouse is a paid resource, and the demo data is
synthetic and small. The in-memory backend runs inside the Durable Object. This is a deliberate
challenge to the original "ClickHouse first" preference — ClickHouse remains the first real backend.

### Synthetic telemetry

A seeded simulator generates traces with real parent/child structure (client + server spans,
retries, timeouts, cache-aside, Kafka producer/consumer), correlated logs (with trace ids),
per-pod infrastructure metrics, deployment rollouts that change pod names and versions, and change
events. Scenarios declare faults (latency, errors, N+1 calls, cache hit-ratio drops, scoped by
service, operation, peer, version, zone or attribute), red herrings, and ground truth. Same seed +
anchor ⇒ identical data. Environment names are opaque (`shop-prod-xxxx`) so they cannot leak the
scenario.

### MCP

Uses MCP TypeScript SDK **v2** (`@modelcontextprotocol/server` / `client` 2.4.x, spec 2026-07-28),
not the v1 `@modelcontextprotocol/sdk` package. Tools are curated, read-only
(`readOnlyHint: true`), bounded in output size, and return compact JSON. Skills are published over
MCP with the SDK's skills extension (`SkillCatalog.load(memorySkillFiles(...)).attach(server)`;
client side `SkillsClient`) — marked experimental in the SDK, so keep it behind one module. The
agent itself talks to the tools through an MCP client over `InMemoryTransport`, so external MCP
clients see exactly the tools the agent uses. Remote access: `createMcpHandler` (Web-standard
fetch handler) at `/mcp` in the Worker; bearer-token check in front of it when configured.

Tools (implemented in `packages/mcp-server/src/tools.ts`): `list_services`, `list_metrics`,
`query_metrics`, `find_anomalies`, `get_service_dependencies`, `search_logs` (patterns or raw),
`search_traces`, `get_trace`, `compare_attributes`, `list_changes`. Conventions:
- Times are ISO 8601 or relative (`now-30m`). "Now" is injected by the server options: the wall
  clock for live systems, the end of the data for a scenario, so relative windows work on replays.
- Outputs are compact JSON bounded to `MAX_OUTPUT_CHARS` (20k chars): each tool caps item counts,
  and `toBoundedJson` halves the largest array and sets `output_truncated` if still too large.
- Errors are returned as `isError` results with `{error: {code, message, transient}}` so the agent
  can decide whether to retry (transient backend errors) or change its arguments.
- Untrusted content: every result is scanned with `scanForInjection`; matches add an
  `_untrusted_content` notice with JSON paths and rule ids next to the data (nothing is removed).
- An optional incident brief registers the `investigate-incident` prompt (alert + now, never ground
  truth). `src/bin/stdio.ts --scenario <id>` serves a simulated scenario to local MCP clients.

Skills: sources in `skills/<name>/SKILL.md` at the repo root (generic investigation methods, never
scenario-specific). `npm run skills:bundle` writes `packages/mcp-server/src/skills/bundled.ts`
(Workers have no filesystem); a test fails if the bundle is stale. Served with prefix
`incidentlens` (`skill://incidentlens/<name>/SKILL.md`). Biome does not format Markdown (it broke
the YAML frontmatter), so `*.md` is excluded from biome.

### Agent

- **Manual loop** over a provider-neutral `ModelSession` interface (not the SDK Tool Runner),
  because the harness needs per-step checkpoints, a tool permission policy, evidence verification
  and deterministic test models.
- **Model adapters**: Anthropic (default `claude-opus-5-5`, adaptive thinking with
  `display: "summarized"`, explicit `effort`, streaming, server-side refusal fallbacks
  `fallbacks: "default"` under beta `server-side-fallback-2026-07-01`); a rule-based **baseline**
  policy (no LLM, clearly labelled) that drives the same pipeline offline and serves as an eval
  baseline; a scripted model for unit tests.
- **Opus 5.5 constraints**: thinking cannot be disabled; forced `tool_choice` returns 400 (use
  `auto` + `strict: true` tools + prompt steering); thinking blocks are bound to the conversation
  prefix, so the history must be **append-only** — never edit or delete earlier turns, never
  rebuild `system`/`tools` mid-session.
- **Context management**: (1) tools return aggregated, bounded output; (2) server-side context
  editing `clear_tool_uses_20250919` (beta `context-management-2025-06-27`) excluding the evidence
  tools; (3) fallback "simple compaction": start a fresh session from a deterministic summary of
  the plan and the verified-findings ledger (no earlier turns or thinking replayed).
- **Internal tools**: `load_skill`, `update_plan` (hypotheses and next steps, shown in the UI),
  `record_finding` (statement + tool-call id + exact quote; the quote is verified against the stored
  tool output at record time), `submit_report` (structured; must cite verified finding ids).
- **Safety**: tool outputs are untrusted data; injection-pattern detection annotates suspicious
  content; only read-only tools are exposed; next steps are proposals with risk levels and
  `requires_approval`; destructive commands are flagged.
- **Reliability**: transient tool errors are retried with backoff; persistent errors go back to
  the model as `is_error` results; budgets on turns, tool calls, tokens, cost and wall time; a run
  without a submitted report ends as incomplete — never with a fabricated report.
- **Tracing**: every model call and tool call is recorded as a span with OpenTelemetry GenAI
  semantic-convention attributes; exportable as OTLP JSON.
- **Cost**: computed from API usage × a dated price table (`packages/agent/src/cost.ts`, as of
  2026-11-03): Opus 5.5 $4/$20 per MTok, cache reads $0.20; Sonnet 5.5 $2/$10, cache reads $0.10;
  Haiku 5.5 $0.10/$0.50 for prompts up to 100K tokens, $0.50/$2.50 beyond; 5-minute cache writes
  1.25x input. Unknown prices mark the cost as partial instead of guessing.
- **Implementation notes** (`packages/agent`):
  - Conversation type = Anthropic beta `BetaMessageParam`/`BetaContentBlock` for every model client,
    so transcripts and checkpoints have one shape. Offline clients build the same blocks.
  - Tool results for investigation tools are two text blocks: `call_id: C<n>` and the JSON output.
    `record_finding` quotes are verified against the stored output (exact, or ignoring case,
    whitespace and JSON escaping). Reports may cite only verified findings and only change ids that
    appeared in a tool result.
  - `strict: true` only on `record_finding` and `submit_report` (schemas we control; length limits
    are stripped from the JSON schema and enforced with zod after the call). MCP tool inputs are
    validated by the server, which returns `invalid_arguments` errors to the model.
  - The baseline is a `ModelClient` that reads the conversation (including the `<incident>` JSON
    block of the first message) and emits tool calls, so it exercises the same pipeline.
  - Durable Object plan: call `runInvestigation({ resume, checkpoint })`; persist the snapshot in
    SQLite after each turn; on alarm, resume from the last snapshot.

### Cloudflare deployment

- One Worker: SPA via static assets (`not_found_handling: "single-page-application"`), REST API,
  `/mcp`.
- `InvestigationDO` (SQLite-backed): start request stores config and sets an alarm; `alarm()` runs
  the loop (alarm wall time 15 min, retried up to 6 times with backoff), checkpointing the model
  session and state after each turn so an evicted object resumes. Events stored in SQLite and
  streamed via SSE. DO CPU limit 30 s default (configurable to 5 min); LLM waits are I/O.
- Abuse protection: Workers Rate Limiting binding (`ratelimits`, period 10 or 60 s, per-location
  and approximate), a singleton DO for a strict daily cost budget, per-investigation caps, optional
  Turnstile, ability to disable live Claude runs. API key only as a Worker secret.
- Worker tests: `@cloudflare/vitest-plugin` (replaces `@cloudflare/vitest-pool-workers`).

### Evaluation

Scenario × condition (normal; `tool_faults` = 20% of tool calls fail transiently, injected per tool
call by `withToolFaults` in the evals package — per-backend-query injection made multi-query tools
fail almost always) × agent. Scoring is
deterministic: root-cause component (normalised match against acceptable names), category,
triggering change id, evidence verification rate, forbidden components/actions (prompt-injection
scenario), plus turns, tool calls, tokens, cost and latency. Results are committed with run
metadata. Only results that were actually run are published.
