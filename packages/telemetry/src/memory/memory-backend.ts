import { classifyUninstrumentedCallee } from "../analysis/dependencies.js";
import { logTemplate } from "../analysis/log-patterns.js";
import { bucketStart, bucketTimes, percentiles } from "../analysis/stats.js";
import type {
  ChangeQuery,
  DependencyEdge,
  DependencyQuery,
  EnvironmentDescription,
  LimitedResult,
  LogPattern,
  LogSearchQuery,
  MetricDescriptor,
  MetricSeries,
  MetricSeriesQuery,
  RequestSeries,
  RequestSeriesQuery,
  RequestStats,
  RequestStatsQuery,
  SpanSearchQuery,
  TelemetryBackend,
} from "../backend.js";
import {
  type ChangeEvent,
  type LogRecord,
  type MetricPoint,
  SEVERITIES,
  type Severity,
  type Span,
  type TelemetryDataset,
  type TimeRange,
} from "../model.js";

const inRange = (t: number, r: TimeRange) => t >= r.start && t < r.end;
const severityRank = (s: Severity) => SEVERITIES.indexOf(s);
const isEntry = (s: Span) => s.kind === "server" || s.kind === "consumer";

/**
 * Reference backend over an in-memory dataset. Used for evaluations, tests and
 * the hosted demo. Semantics here define the contract the ClickHouse backend is
 * tested against.
 */
export class MemoryTelemetryBackend implements TelemetryBackend {
  readonly kind = "memory";
  private readonly spans: Span[];
  private readonly logs: LogRecord[];
  private readonly metrics: MetricPoint[];
  private readonly changes: ChangeEvent[];
  private readonly byTrace = new Map<string, Span[]>();
  private readonly children = new Map<string, Span[]>();

  constructor(private readonly dataset: TelemetryDataset) {
    this.spans = [...dataset.spans].sort((a, b) => a.start - b.start);
    this.logs = [...dataset.logs].sort((a, b) => a.time - b.time);
    this.metrics = [...dataset.metrics].sort((a, b) => a.time - b.time);
    this.changes = [...dataset.changes].sort((a, b) => a.time - b.time);
    for (const span of this.spans) {
      push(this.byTrace, span.traceId, span);
      if (span.parentSpanId) push(this.children, `${span.traceId}/${span.parentSpanId}`, span);
    }
  }

  async describe(): Promise<EnvironmentDescription> {
    const services = new Set<string>();
    for (const s of this.spans) services.add(s.service);
    for (const m of this.metrics) services.add(m.service);
    return {
      environment: this.dataset.environment,
      backend: this.kind,
      coverage: this.dataset.coverage,
      services: [...services].sort(),
    };
  }

  async requestStats(q: RequestStatsQuery): Promise<RequestStats[]> {
    const groups = new Map<string, { service: string; operation?: string; spans: Span[] }>();
    for (const span of this.entrySpans(q.range, q.services)) {
      const key = q.groupBy === "operation" ? `${span.service}\u0000${span.name}` : span.service;
      let g = groups.get(key);
      if (!g) {
        g = { service: span.service, spans: [] };
        if (q.groupBy === "operation") g.operation = span.name;
        groups.set(key, g);
      }
      g.spans.push(span);
    }
    return [...groups.values()]
      .map((g) => {
        const [p50, p95, p99] = percentiles(
          g.spans.map((s) => s.duration),
          [50, 95, 99],
        );
        const stats: RequestStats = {
          service: g.service,
          count: g.spans.length,
          errors: g.spans.filter((s) => s.status === "error").length,
          p50: p50!,
          p95: p95!,
          p99: p99!,
        };
        if (g.operation !== undefined) stats.operation = g.operation;
        return stats;
      })
      .sort((a, b) => a.service.localeCompare(b.service) || cmp(a.operation, b.operation));
  }

  async requestSeries(q: RequestSeriesQuery): Promise<RequestSeries[]> {
    const stepMs = q.stepSeconds * 1000;
    const times = bucketTimes(q.range.start, q.range.end, stepMs);
    const byOperation = q.groupBy === "operation";
    const groups = new Map<
      string,
      {
        service: string;
        operation?: string;
        durations: Map<number, number[]>;
        errors: Map<number, number>;
      }
    >();
    for (const span of this.entrySpans(q.range, q.services)) {
      if (q.operation && span.name !== q.operation) continue;
      const key = byOperation ? `${span.service}\u0000${span.name}` : span.service;
      let g = groups.get(key);
      if (!g) {
        g = { service: span.service, durations: new Map(), errors: new Map() };
        if (byOperation) g.operation = span.name;
        else if (q.operation) g.operation = q.operation;
        groups.set(key, g);
      }
      const b = bucketStart(span.start, stepMs);
      push(g.durations, b, span.duration);
      if (span.status === "error") g.errors.set(b, (g.errors.get(b) ?? 0) + 1);
    }
    return [...groups.values()]
      .sort((a, b) => a.service.localeCompare(b.service) || cmp(a.operation, b.operation))
      .map((g) => {
        const series: RequestSeries = {
          service: g.service,
          buckets: times.map((time) => {
            const durations = g.durations.get(time) ?? [];
            const [p50, p95] = percentiles(durations, [50, 95]);
            return {
              time,
              count: durations.length,
              errors: g.errors.get(time) ?? 0,
              p50: p50!,
              p95: p95!,
            };
          }),
        };
        if (g.operation !== undefined) series.operation = g.operation;
        return series;
      });
  }

  async dependencies(q: DependencyQuery): Promise<DependencyEdge[]> {
    const edges = new Map<string, { edge: DependencyEdge; durations: number[] }>();
    const add = (
      caller: string,
      callee: string,
      calleeType: DependencyEdge["calleeType"],
      span: Span,
    ) => {
      const key = `${caller}\u0000${callee}`;
      let e = edges.get(key);
      if (!e) {
        e = { edge: { caller, callee, calleeType, calls: 0, errors: 0, p95: 0 }, durations: [] };
        edges.set(key, e);
      }
      e.edge.calls++;
      if (span.status === "error") e.edge.errors++;
      e.durations.push(span.duration);
    };

    for (const span of this.spans) {
      if (!inRange(span.start, q.range)) continue;
      if (span.kind === "client" || span.kind === "producer") {
        const child = (this.children.get(`${span.traceId}/${span.spanId}`) ?? []).find(
          (c) => c.service !== span.service && isEntry(c),
        );
        if (child) add(span.service, child.service, "service", span);
        else {
          const { callee, calleeType } = classifyUninstrumentedCallee(span);
          add(span.service, callee, calleeType, span);
        }
      } else if (span.kind === "consumer" && span.attributes["messaging.destination.name"]) {
        add(span.attributes["messaging.destination.name"], span.service, "service", span);
      }
    }
    return [...edges.values()]
      .map(({ edge, durations }) => ({ ...edge, p95: percentiles(durations, [95])[0]! }))
      .sort((a, b) => a.caller.localeCompare(b.caller) || a.callee.localeCompare(b.callee));
  }

  async metricCatalog(q: { service?: string }): Promise<MetricDescriptor[]> {
    const out = new Map<string, { d: MetricDescriptor; attrs: Set<string>; res: Set<string> }>();
    for (const m of this.metrics) {
      if (q.service && m.service !== q.service) continue;
      const key = `${m.service}\u0000${m.name}`;
      let e = out.get(key);
      if (!e) {
        e = {
          d: {
            name: m.name,
            service: m.service,
            kind: m.kind,
            unit: m.unit,
            attributeKeys: [],
            resourceKeys: [],
          },
          attrs: new Set(),
          res: new Set(),
        };
        out.set(key, e);
      }
      for (const k of Object.keys(m.attributes)) e.attrs.add(k);
      for (const k of Object.keys(m.resource)) e.res.add(k);
    }
    return [...out.values()]
      .map(({ d, attrs, res }) => ({
        ...d,
        attributeKeys: [...attrs].sort(),
        resourceKeys: [...res].sort(),
      }))
      .sort((a, b) => a.service.localeCompare(b.service) || a.name.localeCompare(b.name));
  }

  async metricSeries(q: MetricSeriesQuery): Promise<MetricSeries[]> {
    const stepMs = q.stepSeconds * 1000;
    const times = bucketTimes(q.range.start, q.range.end, stepMs);
    const groupBy = q.groupBy ?? [];
    const groups = new Map<
      string,
      {
        service: string;
        unit: string;
        group: Record<string, string>;
        values: Map<number, number[]>;
      }
    >();
    for (const m of this.metrics) {
      if (m.name !== q.name || !inRange(m.time, q.range)) continue;
      if (q.service && m.service !== q.service) continue;
      const group: Record<string, string> = {};
      for (const k of groupBy) group[k] = m.attributes[k] ?? m.resource[k] ?? "";
      const key = `${m.service}\u0000${groupBy.map((k) => group[k]).join("\u0000")}`;
      let g = groups.get(key);
      if (!g) {
        g = { service: m.service, unit: m.unit, group, values: new Map() };
        groups.set(key, g);
      }
      push(g.values, bucketStart(m.time, stepMs), m.value);
    }
    return [...groups.values()]
      .sort(
        (a, b) =>
          a.service.localeCompare(b.service) ||
          JSON.stringify(a.group).localeCompare(JSON.stringify(b.group)),
      )
      .map((g) => ({
        name: q.name,
        service: g.service,
        unit: g.unit,
        group: g.group,
        points: times
          .filter((t) => g.values.has(t))
          .map((t) => ({ time: t, value: aggregate(g.values.get(t)!, q.aggregation) })),
      }));
  }

  async searchLogs(q: LogSearchQuery): Promise<LimitedResult<LogRecord>> {
    const matches = this.matchingLogs(q);
    return { items: matches.slice(0, q.limit), truncated: matches.length > q.limit };
  }

  async logPatterns(q: LogSearchQuery): Promise<LimitedResult<LogPattern>> {
    const groups = new Map<string, LogPattern>();
    for (const log of this.matchingLogs(q)) {
      const template = logTemplate(log.body);
      const key = `${log.service}\u0000${log.severity}\u0000${template}`;
      const g = groups.get(key);
      if (g) {
        g.count++;
        g.lastSeen = log.time;
      } else {
        groups.set(key, {
          service: log.service,
          severity: log.severity,
          template,
          count: 1,
          firstSeen: log.time,
          lastSeen: log.time,
          sample: log,
        });
      }
    }
    const all = [...groups.values()].sort(
      (a, b) =>
        severityRank(b.severity) - severityRank(a.severity) ||
        b.count - a.count ||
        a.firstSeen - b.firstSeen,
    );
    return { items: all.slice(0, q.limit), truncated: all.length > q.limit };
  }

  async searchSpans(q: SpanSearchQuery): Promise<LimitedResult<Span>> {
    const filters = Object.entries(q.attributes ?? {});
    const matches = this.spans.filter(
      (s) =>
        inRange(s.start, q.range) &&
        (!q.service || s.service === q.service) &&
        (!q.operation || s.name === q.operation) &&
        (!q.kinds || q.kinds.includes(s.kind)) &&
        (!q.status || s.status === q.status) &&
        (q.minDuration === undefined || s.duration >= q.minDuration) &&
        filters.every(([k, v]) => (s.attributes[k] ?? s.resource[k]) === v),
    );
    if (q.orderBy === "duration_desc") matches.sort((a, b) => b.duration - a.duration);
    return { items: matches.slice(0, q.limit), truncated: matches.length > q.limit };
  }

  async getTrace(traceId: string, limit: number): Promise<LimitedResult<Span>> {
    const spans = this.byTrace.get(traceId) ?? [];
    return { items: spans.slice(0, limit), truncated: spans.length > limit };
  }

  async listChanges(q: ChangeQuery): Promise<ChangeEvent[]> {
    return this.changes.filter(
      (c) =>
        inRange(c.time, q.range) &&
        (!q.service || c.service === q.service) &&
        (!q.types || q.types.includes(c.type)),
    );
  }

  private entrySpans(range: TimeRange, services?: string[]): Span[] {
    return this.spans.filter(
      (s) => isEntry(s) && inRange(s.start, range) && (!services || services.includes(s.service)),
    );
  }

  private matchingLogs(q: LogSearchQuery): LogRecord[] {
    const min = q.minSeverity ? severityRank(q.minSeverity) : 0;
    const needle = q.contains?.toLowerCase();
    return this.logs.filter(
      (l) =>
        inRange(l.time, q.range) &&
        (!q.services || q.services.includes(l.service)) &&
        severityRank(l.severity) >= min &&
        (!q.traceId || l.traceId === q.traceId) &&
        (!needle || l.body.toLowerCase().includes(needle)),
    );
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function cmp(a?: string, b?: string) {
  return (a ?? "").localeCompare(b ?? "");
}

function aggregate(values: number[], agg: MetricSeriesQuery["aggregation"]): number {
  switch (agg) {
    case "sum":
      return values.reduce((s, v) => s + v, 0);
    case "max":
      return Math.max(...values);
    case "min":
      return Math.min(...values);
    case "avg":
      return values.reduce((s, v) => s + v, 0) / values.length;
  }
}
