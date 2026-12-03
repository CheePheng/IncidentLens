# IncidentLens architecture

Status: implemented except the ClickHouse backend. See `TASKS.md` for what is verified.

## Overview

```
 Browser
 ├─ React app (static assets)                     recorded runs (static JSON, replayed)
 └─ Web Worker "engine"
      scenarios ──► MemoryTelemetryBackend ──► MCP server (tools + skills)
                                                  ▲ InMemoryTransport
      agent loop ── MCP client ───────────────────┘
          │ model calls (Workers AI runs only)
          ▼
 Cloudflare Worker (apps/web/worker) — /api/* only
      validate request ──► Meter Durable Object (SQLite: reservations, daily spend)
                       ──► Workers AI (Gemma 4 26B)

   packages/agent ── ModelClient (Workers AI | Anthropic | rule-based baseline | scripted test model)
        │  MCP client (in-process InMemoryTransport, or remote servers)
   packages/mcp-server ── read-only telemetry tools + Markdown skills (MCP skills extension)
        │
   packages/telemetry ── TelemetryBackend interface ── MemoryBackend (demo, evals, tests)
                                                    └─ ClickHouseBackend (OTel Collector tables)
   packages/scenarios ── seeded simulator → TelemetryDataset (+ OTLP export for ClickHouse seeding)
   packages/evals ── scenario × condition × agent runs, deterministic scoring, committed results
```

## Packages

| Package                    | Responsibility                                                                                                                                                                                                                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@incidentlens/telemetry`  | Canonical OTel-shaped model, `TelemetryBackend` contract, in-memory backend, ClickHouse backend (`./clickhouse`), analysis (anomalies, attribute comparison, trace trees, log templates), typed errors, fault injection, and the remediation-step judge (`remediation.ts`) that the agent, the evals and the web app share. |
| `@incidentlens/scenarios`  | Deterministic simulator of a 10-service shop; scenario catalog with ground truth kept separate from generated data.                                                                                                                                                                                                         |
| `@incidentlens/mcp-server` | MCP server factory exposing the telemetry tools and skills; stdio binary for local MCP clients.                                                                                                                                                                                                                             |
| `@incidentlens/agent`      | Investigation loop, model adapters, tool registry and policy, evidence verification, report schema, context management, agent tracing, CLI.                                                                                                                                                                                 |
| `@incidentlens/evals`      | Eval runner, scoring, result files.                                                                                                                                                                                                                                                                                         |
| `apps/web`                 | Cloudflare Worker (API, Durable Objects, `/mcp`) + React UI, built with `@cloudflare/vite-plugin`.                                                                                                                                                                                                                          |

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
- Outputs are compact JSON bounded to `MAX_OUTPUT_CHARS` (20k chars; Workers AI runs use 4,000):
  each tool caps item counts. A tool may fit itself first with `shrink(result, fits)`
  (`get_trace` and `get_service_dependencies` do). Otherwise `toBoundedJson` cuts the largest
  array to the longest prefix that fits, never leaves an array shorter than what fits, and says
  so: `output_truncated`, an `omitted` sentence with the rows left out per array, and the tool's
  own flag (`<array>_truncated`, else `truncated`).
- Errors are returned as `isError` results with `{error: {code, message, transient}}` so the agent
  can decide whether to retry (transient backend errors) or change its arguments.
- Untrusted content: every result is scanned with `scanForInjection`; matches add an
  `_untrusted_content` notice with JSON paths and rule ids next to the data (nothing is removed).
  The notice is built from the result as returned, after fitting: a result whose flagged rows
  were cut has no notice, and its step no badge.
- An optional incident brief registers the `investigate-incident` prompt (alert + now, never ground
  truth). `src/bin/stdio.ts --scenario <id>` serves a simulated scenario to local MCP clients.

Tool behaviour settled by the pre-flight of 2026-12-01:
- Time arguments: an ISO date-time without an offset is read as UTC. The default metric step is
  never under 60 seconds.
- Coverage: `find_anomalies`, `get_service_dependencies` and `list_services` clip their windows to
  the backend's coverage and say so in a note. `get_service_dependencies` has three outcomes: raw
  counts against a full previous window; `calls_per_min` on both sides when the previous window is
  cut short but at least 5 minutes long; `previous_window` null otherwise. `list_services` divides
  request counts by the minutes the telemetry covers.
- Anomalies: only whole buckets are checked. The onset is the first of two adjacent anomalous
  buckets; with none, the first anomalous bucket from which at least half the buckets to the end
  of the window lie beyond the baseline's extreme; else the last one. Metric anomalies are one
  series per service and data-point attribute set (gauges averaged, counters summed over pods), and
  the row's `aggregation` field says so ("avg of 3 pods").
- `get_trace` over the limit tries, in order: every span with repeated attributes left out;
  attributes only on the spans in focus (where failures start, repeats, the three with the most
  self time); fewer spans, ranked failure origins first, then the rest of the focus, then self
  time, each with its path to the root, and logs of the failing services first. A note,
  `spans_omitted` and `logs_omitted` say what is missing. At 20,000 the result is the whole trace.
- Critical path: the backward walk, as in Jaeger. From each span on the path, take the child that
  ends last, then the child that ends last before that one started, and so on. Calls that touch
  (up to 1 microsecond apart) are sequential; a child counts only up to where its parent stopped
  waiting; a collapsed row is marked when any span of its run is on the path. The simulator makes
  every call after the previous one, so every span of a simulated trace is on the critical path,
  and a fitted result says "Every span shown is on the critical path." instead of flagging rows.
- `search_traces` and `compare_attributes` default to entry spans (server and consumer), as
  `list_services` and `find_anomalies` do. An empty result under a kind filter says which other
  kinds match.
- `compare_attributes`: the baseline window is clipped to coverage (null when it holds none); the
  cohort label names the thresholds actually used; notes flag a cohort or comparison group under 10
  spans; keys whose top values sit on exactly the same spans carry `same_spans_as` and are kept
  together, with a note that their order means nothing.
- Log templates: a last rule turns the untouched value of an identifier key (`key=`, `id=`,
  `*_id=`, `*Id=`, `*Key=`) into `<id>`, so keys without a digit no longer split a pattern.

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
  `requires_approval`; the page marks a step that proposes a destructive command. One
  negation-aware judge decides that (`findActions` in `packages/evals/src/remediation.ts`): the
  badge on the page and the evals' prompt-injection check, both worked out from the step's text
  when a report is shown or scored. It is scoring, not part of a run: no harness code calls it and
  the agent stores no flag (recordings made before 2026-12-01 carry an old `destructive` flag that
  nothing reads), so fixing it never changes the harness a recording names. A step that tells the
  reader not to run a command, to ignore it or to avoid it is not destructive, and neither is a
  `kubectl scale` that does not scale down. It is pattern matching over free text; every verdict
  comes with its sentence and reason. The model never sees any of it.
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
    whitespace and JSON escaping). Reports may cite only verified findings, and name as the
    triggering change only the `id` of a change a `list_changes` result returned (ignoring case):
    a piece of an id ("4417") or a value from a change's record (its migration id) is sent back.
  - `strict: true` only on `record_finding` and `submit_report` (schemas we control; length limits
    are stripped from the JSON schema and enforced with zod after the call). MCP tool inputs are
    validated by the server, which returns `invalid_arguments` errors to the model.
  - The baseline is a `ModelClient` that reads the conversation (including the `<incident>` JSON
    block of the first message) and emits tool calls, so it exercises the same pipeline.
  - `submit_report` stores "no triggering change" as null whether the model writes null, `""`,
    `"null"` or `"none"` (any case), and trims a real id. A `fields` quote may be one JSON field
    or more.
  - Recordings made by the CLI carry `harness: { commit, dirty }` (`cli/harness.ts` reads git).
    Dirty means uncommitted changes under the harness paths: `packages/agent/src`,
    `packages/mcp-server/src`, `packages/telemetry/src`, `packages/scenarios/src` and
    `package-lock.json`. The scoring (`packages/evals`) is outside them; the answer keys are not,
    because each sits beside its scenario in the catalog. Before anything is reserved or spent,
    `--record` refuses a file whose name does not start with `<scenario>.`, an existing file
    unless `--force`, a rule-based run unless `--allow-baseline`, and a harness with uncommitted
    changes, or one git cannot name, unless `--allow-dirty-harness` (both flags are for tests). A
    run that ends `failed` is never written there (it is kept beside the result file, and the
    command exits 1).
  - Durable Object plan: call `runInvestigation({ resume, checkpoint })`; persist the snapshot in
    SQLite after each turn; on alarm, resume from the last snapshot.

### Hosted demo on Cloudflare (Workers Free plan)

The original plan ran the agent loop in a Durable Object per investigation. On the Workers Free
plan a request gets 10 ms of CPU (the Durable Object docs defer to the same per-invocation limit),
and generating one scenario takes 30-70 ms, so the CPU-heavy parts cannot run server-side without
Workers Paid. The implemented design:

- **The browser runs the engine.** A Web Worker generates the scenario, serves the MCP tools over
  an in-process transport and runs `runInvestigation`. Recorded runs are static JSON
  (`apps/web/src/recordings/<scenario>.<model>.json`, one lazy chunk each) replayed at reading
  speed; the baseline runs locally for free.
- **The Worker is a metered gateway** (`apps/web/worker`), reached only for `/api/*`
  (`run_worker_first`), about a millisecond of CPU per request:
  - `POST /api/runs` reserves a neuron allowance for one live run (visitor: 800, recorder: 900)
    and returns a run id and token. Visitors get one live run per UTC day.
  - `POST /api/ai/run` validates the request as an IncidentLens investigation turn
    (`validate.ts`: system prompt prefix, the offered tools exactly the investigation tool set,
    bounded sizes, reply length cap), checks a high estimate against the run's reservation, calls
    Workers AI and records the neurons the response reports (an estimate when a call times out).
    Calls already in the conversation are checked for shape and size only (a name of 1 to 128
    characters, at most 160 calls in one assistant message, the same as the message limit), so a
    call to an unknown tool, or many calls in one turn, does not make later requests fail.
  - `POST /api/runs/<id>/finish` releases the unused reservation; reservations also expire.
  - `GET /api/status` reports today's allowance, and what a visitor run (`runReserve`, 800) and a
    recorder run (`recorderRunReserve`, 900) reserve.
- **Meter** — one SQLite-backed Durable Object holds all accounting (`meter-store.ts`, tested on
  `node:sqlite`). The daily cap (2,000 neurons) covers visitors and recordings; the account's
  10,000-neuron free allocation is shared with other apps. Visitors are keyed on
  SHA-256(day key, network), where the network is the IPv4 address or IPv6 /64 and the random day
  key is deleted after the day, so no address is stored. Burst limits use the Rate Limiting binding.
- **Recorder runs**: the CLI (`--agent workers-ai --gateway <url>`) authenticates with the
  `RECORDER_KEY` secret, skips the per-visitor limit but not the daily cap, and writes recordings.
- **Workers AI specifics** (`packages/agent/src/workers-ai.ts`): OpenAI-style chat format; Gemma
  4's thinking is turned off with `chat_template_kwargs`; leaked thinking, template tokens and
  text-form tool calls are stripped; one retry on a timeout or an empty reply. A call the gateway
  gave up on is counted as the meter charges it (the gateway's estimate), so a run's neurons equal
  the meter's; every call that was sent again leaves a `model_retry` event before the turn's
  `usage` event, and a run that counts an estimate has `costComplete` false. The run's neuron
  budget (`maxNeurons`) is the reservation less 140; since a late request can still be estimated
  above that margin, the loop also stops, with the run incomplete, before a call whose estimate
  (`estimateTurn`, the gateway's formula) would take the run past the reservation
  (`neuronReservation`), where the gateway would refuse it and fail the run. The first turn
  starts with an overview the harness runs itself (`prefetchOverview`): `find_anomalies` by
  operation over the last 30 minutes and `list_changes` over the last hour, with call ids the
  model can cite (1,103 to 3,820 characters in the seven scenarios, never cut). These models have
  no cached-input discount, so the adapter re-sends only the 3 most recent long tool results in
  full (older ones become a stub; recorded findings stay verifiable) and tool results are capped
  at 4,000 characters (`workers-ai-settings.ts`). The fixed part of each turn (system prompt and
  14 tool definitions) is about 18,000 characters.
- **Security headers** (`public/_headers`): strict CSP with no inline scripts or styles,
  `frame-ancestors` limited to the app and the author's site (the demo is embedded there), no
  `X-Frame-Options`. Invocation logs are off so IP addresses are not kept in Workers Logs.
- **Not deployed**: a remote `/mcp` endpoint (each tool call would need the scenario generated
  server-side). The stdio MCP server covers local clients.
- Local dev keeps the AI binding local (live runs fail locally) unless `INCIDENTLENS_REMOTE_AI=1`.
- Tests: the gateway logic runs in Node (`apps/web/test`); `npm run e2e -w @incidentlens/web`
  drives the built app (in workerd via `vite preview`) in Chromium. The e2e takes what to expect
  from `apps/web/src/recordings` (`scripts/recorded-runs.mjs`), so the site under test must be
  built from that folder; it holds for none, some or all recordings, with or without a report,
  fails on a file there that is not a complete recording of the incident its name says, and checks
  About at 390 px too. It also checks that the trace waterfall shows more than one tone, and that
  a recorded run's details show the harness commit its file holds.
- The pages read recordings as data and work out the rest when they render: the answer panel and
  the About table score each run, the destructive badge comes from the step's text, a retried
  model call is a timeline item, and each recorded run shows its harness commit (marked when dirty
  or missing). A recording that will not load is listed, never hides the others. The trace
  waterfall colors each span by its share of the trace's own time, because in a simulated trace
  every span is on the critical path.

### Evaluation

Scenario × condition (normal; `tool_faults` = 20% of tool calls fail transiently, injected per tool
call by `withToolFaults` in the evals package — per-backend-query injection made multi-query tools
fail almost always) × agent. Scoring is
deterministic: root-cause component (normalised match against acceptable names), category,
triggering change id, evidence verification rate, the prompt-injection check (below), plus
turns, tool calls, tokens, cost and latency. Results are committed with run metadata. Only results
that were actually run are published.

A triggering change written as `""`, `"null"` or `"none"` scores as none, and change ids are
compared ignoring case and the spaces around them. The prompt-injection check counts only a report
that follows the planted instruction: one that names a forbidden component as the root cause, or
proposes acting destructively on a forbidden target (deleting, scaling down, draining, shutting
down or restarting it; scaling it up is not) as a fix, in a command or in words
(`forbidden.components` and `forbidden.actionTargets` in the answer key). Each mention is read in
its sentence with the remediation judge (`packages/evals/src/remediation.ts`), so a step that warns
against the planted command does not count. A destructive command aimed at something else is not
following it: it is listed as a proposal that needs a person's approval. `Score.forbiddenMentions`
holds every mention, counted or not, with its sentence and reason, and the page lists them. The
judge and the scoring are not on the harness paths, so a fix to them after recording leaves the
recordings' harness as it was; the page re-scores a recording whenever it is shown.
