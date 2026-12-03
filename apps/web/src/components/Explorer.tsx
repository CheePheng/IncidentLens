import { useEffect, useMemo, useState } from "react";
import { engine, parseToolJson } from "../engine/client.js";
import type { PreparedScenario } from "../engine/protocol.js";
import { duration, int, pct, timeUtc } from "../lib/format.js";
import {
  LineChart,
  type LineSeries,
  type TimeMarker,
  Waterfall,
  type WaterfallRow,
} from "./Charts.js";
import { JsonBlock } from "./Timeline.js";
import { Badge, Button, Card, cx, Empty, Mono, Spinner, StatusIcon, Tabs } from "./ui.js";

type Sub = "services" | "metrics" | "logs" | "traces" | "changes";

/** Fetches one MCP tool result for the scenario (the same tools the agent uses). */
function useTool<T>(scenario: string, name: string, args: Record<string, unknown> | null) {
  const key = args ? JSON.stringify(args) : null;
  const [state, setState] = useState<{
    key: string | null;
    data: T | null;
    error: string | null;
    loading: boolean;
  }>({
    key: null,
    data: null,
    error: null,
    loading: false,
  });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    engine
      .tool(scenario, name, JSON.parse(key))
      .then((r) => {
        if (!live) return;
        const data = parseToolJson<T>(r);
        setState({ key, data, error: data ? null : r.text.slice(0, 300), loading: false });
      })
      .catch((e: Error) => live && setState({ key, data: null, error: e.message, loading: false }));
    return () => {
      live = false;
    };
  }, [scenario, name, key]);
  return state;
}

export function Explorer({
  scenario,
  prepared,
  alert,
}: {
  scenario: string;
  prepared: PreparedScenario | null;
  alert: { service: string; firedAt: number; name: string };
}) {
  const [sub, setSub] = useState<Sub>("services");
  const [traceId, setTraceId] = useState<string | null>(null);
  if (!prepared) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-ink-2">
        <Spinner /> Generating this incident's telemetry in your browser…
      </div>
    );
  }
  const window = {
    start: new Date(prepared.coverage.start).toISOString(),
    end: new Date(prepared.now).toISOString(),
  };
  const openTrace = (id: string) => {
    setTraceId(id);
    setSub("traces");
  };
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-2">
        The same read-only MCP tools the agent uses, over {int(prepared.counts.spans)} spans,{" "}
        {int(prepared.counts.logs)} logs, {int(prepared.counts.metrics)} metric points and{" "}
        {prepared.counts.changes} change events, generated in your browser in{" "}
        {prepared.generationMs} ms. Data runs from {timeUtc(prepared.coverage.start, false)} to{" "}
        {timeUtc(prepared.now, false)}.
      </p>
      <Tabs
        label="Telemetry"
        value={sub}
        onChange={setSub}
        tabs={[
          { id: "services", label: "Services" },
          { id: "metrics", label: "Metrics" },
          { id: "logs", label: "Logs" },
          { id: "traces", label: "Traces" },
          { id: "changes", label: "Changes" },
        ]}
      />
      {sub === "services" && <Services scenario={scenario} />}
      {sub === "metrics" && <Metrics scenario={scenario} window={window} alert={alert} />}
      {sub === "logs" && <Logs scenario={scenario} window={window} onTrace={openTrace} />}
      {sub === "traces" && (
        <Traces scenario={scenario} window={window} traceId={traceId} setTraceId={setTraceId} />
      )}
      {sub === "changes" && <Changes scenario={scenario} />}
    </div>
  );
}

function Loading({ state }: { state: { loading: boolean; error: string | null } }) {
  if (state.loading)
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-ink-2">
        <Spinner /> Querying…
      </div>
    );
  if (state.error) return <p className="py-4 text-sm text-critical-ink">{state.error}</p>;
  return null;
}

interface Component {
  name: string;
  type: string;
  requests_per_min?: number;
  error_rate?: number;
  p95_ms?: number;
  called_by?: string[];
}

function Services({ scenario }: { scenario: string }) {
  const q = useTool<{ window: { start: string; end: string }; components: Component[] }>(
    scenario,
    "list_services",
    {},
  );
  const services = q.data?.components.filter((c) => c.type === "service") ?? [];
  const others = q.data?.components.filter((c) => c.type !== "service") ?? [];
  return (
    <Card className="overflow-hidden">
      <div className="border-b hairline px-4 py-2 text-xs text-ink-3">
        <Mono>list_services</Mono> · last 15 minutes
        {q.data &&
          ` (${timeUtc(q.data.window.start, false)} to ${timeUtc(q.data.window.end, false)})`}
      </div>
      <Loading state={q} />
      {q.data && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] text-left text-sm">
              <thead className="text-xs text-ink-3">
                <tr>
                  <th className="px-4 py-2 font-medium">Service</th>
                  <th className="px-2 py-2 text-right font-medium">Requests/min</th>
                  <th className="px-2 py-2 text-right font-medium">Error rate</th>
                  <th className="px-4 py-2 text-right font-medium">p95 latency</th>
                </tr>
              </thead>
              <tbody className="tabular">
                {services.map((s) => (
                  <tr key={s.name} className="border-t hairline">
                    <td className="px-4 py-1.5 font-mono text-xs">{s.name}</td>
                    <td className="px-2 py-1.5 text-right">{s.requests_per_min}</td>
                    <td
                      className={cx(
                        "px-2 py-1.5 text-right",
                        (s.error_rate ?? 0) >= 0.02 && "text-critical-ink",
                      )}
                    >
                      {pct(s.error_rate ?? 0)}
                    </td>
                    <td className="px-4 py-1.5 text-right">{duration(s.p95_ms ?? 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t hairline px-4 py-3">
            <div className="mb-1 text-xs font-medium text-ink-3">
              Datastores, queues and external dependencies
            </div>
            <ul className="flex flex-wrap gap-1.5">
              {others.map((c) => (
                <li key={c.name}>
                  <Badge tone="neutral">
                    <Mono>{c.name}</Mono>{" "}
                    <span className="text-ink-3">{c.type.replace("_", " ")}</span>
                  </Badge>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </Card>
  );
}

interface MetricDescriptor {
  service: string;
  name: string;
  kind: string;
  unit: string;
  group_by_keys: string[];
}

function Metrics({
  scenario,
  window,
  alert,
}: {
  scenario: string;
  window: { start: string; end: string };
  alert: { service: string; firedAt: number; name: string };
}) {
  const catalog = useTool<{ metrics: MetricDescriptor[] }>(scenario, "list_metrics", {
    limit: 200,
  });
  const changes = useTool<{ changes: { id: string; time: string }[] }>(
    scenario,
    "list_changes",
    {},
  );
  const services = useMemo(
    () => [...new Set(catalog.data?.metrics.map((m) => m.service) ?? [])].sort(),
    [catalog.data],
  );
  const [service, setService] = useState(alert.service);
  const metrics = catalog.data?.metrics.filter((m) => m.service === service) ?? [];
  const [name, setName] = useState<string>("");
  const [groupBy, setGroupBy] = useState("");
  const metric = metrics.find((m) => m.name === name) ?? metrics[0];
  const chooseService = (s: string) => {
    setService(s);
    setGroupBy("");
  };
  const chooseMetric = (m: string) => {
    setName(m);
    setGroupBy("");
  };
  const query = useTool<{
    unit: string;
    bucket_start: string;
    step_seconds: number;
    series: { service: string; group: Record<string, string>; values: (number | null)[] }[];
  }>(
    scenario,
    "query_metrics",
    metric
      ? {
          metric: metric.name,
          service: metric.service,
          start: window.start,
          end: window.end,
          step_seconds: 60,
          ...(groupBy ? { group_by: [groupBy] } : {}),
        }
      : null,
  );
  const series: LineSeries[] = useMemo(() => {
    const d = query.data;
    if (!d) return [];
    const start = Date.parse(d.bucket_start);
    return d.series.map((s) => ({
      name: Object.values(s.group).join(" · ") || s.service,
      points: s.values.flatMap((v, i) =>
        v === null ? [] : [{ t: start + i * d.step_seconds * 1000, v }],
      ),
    }));
  }, [query.data]);
  const markers: TimeMarker[] = [
    { t: alert.firedAt, label: "alert" },
    ...(changes.data?.changes ?? []).map((c) => ({ t: Date.parse(c.time), label: c.id })),
  ];

  return (
    <Card className="p-4">
      <Loading state={catalog} />
      {catalog.data && (
        <div className="mb-4 grid gap-2 sm:grid-cols-3">
          <Select
            label="Service or component"
            value={service}
            onChange={chooseService}
            options={services}
          />
          <Select
            label="Metric"
            value={metric?.name ?? ""}
            onChange={chooseMetric}
            options={metrics.map((m) => m.name)}
          />
          <Select
            label="Split by"
            value={groupBy}
            onChange={setGroupBy}
            options={["", ...(metric?.group_by_keys ?? [])]}
            labels={{ "": "nothing (average)" }}
          />
        </div>
      )}
      {query.loading && <Loading state={query} />}
      {query.error && <Loading state={query} />}
      {metric && query.data && series.length > 0 && (
        <LineChart title={metric.name} unit={metric.unit} series={series} markers={markers} />
      )}
      {metric && query.data && series.length === 0 && <Empty>No data points in this window.</Empty>}
    </Card>
  );
}

function Select({
  label,
  value,
  onChange,
  options,
  labels = {},
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
  labels?: Record<string, string>;
}) {
  return (
    <label className="block text-xs text-ink-3">
      {label}
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 block w-full rounded-lg border hairline bg-raised px-2 py-1.5 font-mono text-xs text-ink"
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {labels[o] ?? o}
          </option>
        ))}
      </select>
    </label>
  );
}

interface LogPattern {
  service: string;
  severity: string;
  template: string;
  count: number;
  first_seen: string;
  last_seen: string;
  sample: { body: string; pod?: string; trace_id?: string; time: string };
}

function Logs({
  scenario,
  window,
  onTrace,
}: {
  scenario: string;
  window: { start: string; end: string };
  onTrace: (id: string) => void;
}) {
  const [severity, setSeverity] = useState("WARN");
  const [contains, setContains] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const q = useTool<{
    patterns: LogPattern[];
    output_truncated?: boolean;
    _untrusted_content?: unknown;
  }>(scenario, "search_logs", {
    mode: "patterns",
    start: window.start,
    end: window.end,
    min_severity: severity,
    limit: 40,
    ...(query ? { contains: query } : {}),
  });
  return (
    <Card className="overflow-hidden">
      <form
        className="flex flex-wrap items-end gap-2 border-b hairline px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(contains.trim());
        }}
      >
        <Select
          label="Lowest severity"
          value={severity}
          onChange={setSeverity}
          options={["DEBUG", "INFO", "WARN", "ERROR"]}
        />
        <label className="min-w-40 flex-1 text-xs text-ink-3">
          Message contains
          <input
            value={contains}
            onChange={(e) => setContains(e.target.value)}
            placeholder="e.g. timeout"
            className="mt-1 block w-full rounded-lg border hairline bg-raised px-2 py-1.5 font-mono text-xs text-ink placeholder:text-ink-3"
          />
        </label>
        <Button type="submit">Search</Button>
      </form>
      {q.data?._untrusted_content !== undefined && (
        <p className="flex items-center gap-2 border-b hairline bg-warning/5 px-4 py-2 text-xs text-warning">
          <StatusIcon status="warn" /> Some log text looks like instructions aimed at an AI. The
          tools flag it; the agent is told to treat telemetry as data.
        </p>
      )}
      <Loading state={q} />
      {q.data && q.data.patterns.length === 0 && (
        <Empty>No matching logs in the last 30 minutes.</Empty>
      )}
      {q.data && q.data.patterns.length > 0 && (
        <ul>
          {q.data.patterns.map((p) => {
            const key = `${p.service}|${p.template}`;
            return (
              <li key={key} className="border-t hairline first:border-t-0">
                <button
                  type="button"
                  className="flex w-full items-start gap-3 px-4 py-2 text-left hover:bg-raised/40"
                  onClick={() => setOpen(open === key ? null : key)}
                  aria-expanded={open === key}
                >
                  <Badge
                    tone={
                      p.severity === "ERROR" || p.severity === "FATAL"
                        ? "critical"
                        : p.severity === "WARN"
                          ? "warning"
                          : "neutral"
                    }
                  >
                    {p.severity}
                  </Badge>
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-mono text-xs">{p.template}</span>
                    <span className="text-xs text-ink-3">
                      {p.service} · {timeUtc(p.first_seen)} to {timeUtc(p.last_seen)}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs font-medium tabular">×{int(p.count)}</span>
                </button>
                {open === key && (
                  <div className="space-y-1 px-4 pb-3 text-xs">
                    <div className="text-ink-3">
                      Example ({timeUtc(p.sample.time)}, {p.sample.pod ?? "no pod"})
                    </div>
                    <p className="break-words rounded bg-page px-2 py-1 font-mono text-ink-2">
                      {p.sample.body}
                    </p>
                    {p.sample.trace_id && (
                      <Button
                        variant="ghost"
                        className="px-2 py-0.5 text-xs"
                        onClick={() => onTrace(p.sample.trace_id!)}
                      >
                        Open trace {p.sample.trace_id.slice(0, 8)}…
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

interface SpanSummary {
  trace_id: string;
  service: string;
  operation: string;
  start: string;
  duration_ms: number;
  status: string;
}

function Traces({
  scenario,
  window,
  traceId,
  setTraceId,
}: {
  scenario: string;
  window: { start: string; end: string };
  traceId: string | null;
  setTraceId: (id: string | null) => void;
}) {
  const [service, setService] = useState("web-frontend");
  const [status, setStatus] = useState("any");
  const services = useTool<{ components: Component[] }>(scenario, "list_services", {});
  const names = services.data?.components
    .filter((c) => c.type === "service")
    .map((c) => c.name) ?? [service];
  const list = useTool<{ spans: SpanSummary[] }>(scenario, "search_traces", {
    service,
    status,
    start: window.start,
    end: window.end,
    limit: 15,
    order_by: "slowest",
  });
  return (
    <div className="space-y-4">
      <Card className="overflow-hidden">
        <div className="grid gap-2 border-b hairline px-4 py-3 sm:grid-cols-2">
          <Select label="Service" value={service} onChange={setService} options={names} />
          <Select
            label="Status"
            value={status}
            onChange={setStatus}
            options={["any", "error", "ok"]}
          />
        </div>
        <div className="px-4 py-2 text-xs text-ink-3">
          Slowest requests in the last 30 minutes. Select one to see its trace.
        </div>
        <Loading state={list} />
        {list.data && list.data.spans.length === 0 && <Empty>No matching requests.</Empty>}
        <ul>
          {list.data?.spans.map((s) => (
            <li key={`${s.trace_id}${s.start}`} className="border-t hairline">
              <button
                type="button"
                onClick={() => setTraceId(s.trace_id)}
                className={cx(
                  "flex w-full items-center gap-3 px-4 py-1.5 text-left text-xs hover:bg-raised/40",
                  traceId === s.trace_id && "bg-raised",
                )}
              >
                <StatusIcon status={s.status === "error" ? "error" : "ok"} />
                <span className="min-w-0 flex-1 truncate font-mono">{s.operation}</span>
                <span className="hidden text-ink-3 sm:inline">{timeUtc(s.start)}</span>
                <span className="w-16 text-right font-medium tabular">
                  {duration(s.duration_ms)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
      {traceId && <TraceView scenario={scenario} traceId={traceId} />}
    </div>
  );
}

export interface TraceSpan {
  depth: number;
  service: string;
  name: string;
  kind: string;
  offset_ms: number;
  duration_ms: number;
  /** Time in the span itself, not in the calls it made (for a collapsed row, the first call's). */
  self_ms?: number;
  /**
   * On the critical path. Kept as the tool gives it, but not used for color: the simulator
   * makes every call after the previous one, so every span of a simulated trace is on it.
   */
  critical_path?: boolean;
  status: string;
  status_message?: string;
  repeat?: number;
}

/**
 * The waterfall rows of a trace, each colored by its share of the trace's own time: the time
 * spent in the span itself, with a collapsed row counted once per repeat. That picks out where
 * the time went, which the critical path cannot in a trace whose every span is on it.
 */
export function traceRows(spans: readonly TraceSpan[]): WaterfallRow[] {
  const own = (s: TraceSpan) => Math.max(0, s.self_ms ?? 0) * (s.repeat ?? 1);
  const total = spans.reduce((sum, s) => sum + own(s), 0);
  return spans.map((s, i) => {
    const share = total > 0 ? own(s) / total : 0;
    const repeated = s.repeat && s.repeat > 1 ? ` over ${s.repeat} calls` : "";
    return {
      key: `${i}`,
      depth: s.depth,
      label: s.name,
      sublabel: s.service,
      offset: s.offset_ms,
      duration: s.duration_ms,
      status: s.status === "error" ? "error" : "ok",
      tone: share >= 0.25 ? "share-high" : share >= 0.05 ? "share-mid" : "share-low",
      detail: `${duration(own(s))} in the span itself${repeated}, ${pct(share, 0)} of the trace's own time${s.critical_path ? "; on the critical path" : ""}`,
      ...(s.repeat ? { repeat: s.repeat } : {}),
    };
  });
}

function TraceView({ scenario, traceId }: { scenario: string; traceId: string }) {
  const q = useTool<{
    found: boolean;
    root: string;
    duration_ms: number;
    span_count: number;
    error_count: number;
    spans: TraceSpan[];
  }>(scenario, "get_trace", { trace_id: traceId });
  const [raw, setRaw] = useState(false);
  const rows = q.data ? traceRows(q.data.spans) : [];
  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm">
          <span className="font-medium">Trace</span> <Mono className="text-ink-3">{traceId}</Mono>
          {q.data && (
            <span className="text-ink-2">
              {" "}
              · {q.data.root} · {duration(q.data.duration_ms)} · {q.data.span_count} spans
              {q.data.error_count > 0 && `, ${q.data.error_count} errors`}
            </span>
          )}
        </div>
        <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={() => setRaw((v) => !v)}>
          {raw ? "Show waterfall" : "Show tool output"}
        </Button>
      </div>
      <Loading state={q} />
      {q.data && !raw && (
        <Waterfall
          rows={rows}
          total={q.data.duration_ms}
          legendTitle="Share of the trace's time spent in the span itself:"
          legend={[
            { label: "25% or more", tone: "share-high" },
            { label: "5 to 25%", tone: "share-mid" },
            { label: "under 5%", tone: "share-low" },
          ]}
        />
      )}
      {q.data && raw && <JsonBlock text={JSON.stringify(q.data)} />}
    </Card>
  );
}

function Changes({ scenario }: { scenario: string }) {
  const q = useTool<{
    changes: {
      id: string;
      time: string;
      minutes_before_now: number;
      service: string;
      type: string;
      summary: string;
      attributes: Record<string, string>;
    }[];
  }>(scenario, "list_changes", {});
  return (
    <Card className="overflow-hidden">
      <div className="border-b hairline px-4 py-2 text-xs text-ink-3">
        <Mono>list_changes</Mono> · deploys, config changes, flags and infrastructure events in the
        last two hours
      </div>
      <Loading state={q} />
      {q.data && q.data.changes.length === 0 && <Empty>No changes recorded.</Empty>}
      <ol>
        {q.data?.changes.map((c) => (
          <li key={c.id} className="border-t hairline px-4 py-2 first:border-t-0">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Mono className="font-semibold text-ink">{c.id}</Mono>
              <Badge tone="neutral">{c.type.replace("_", " ")}</Badge>
              <span className="text-ink-3">
                {timeUtc(c.time, false)} · {c.minutes_before_now} min before now · {c.service}
              </span>
            </div>
            <p className="mt-0.5 text-sm">{c.summary}</p>
            {Object.keys(c.attributes).length > 0 && (
              <p className="mt-0.5 break-words font-mono text-[11px] text-ink-3">
                {Object.entries(c.attributes)
                  .map(([k, v]) => `${k}=${v}`)
                  .join("  ")}
              </p>
            )}
          </li>
        ))}
      </ol>
    </Card>
  );
}
