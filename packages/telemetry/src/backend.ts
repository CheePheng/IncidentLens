import type {
  Attributes,
  ChangeEvent,
  ChangeType,
  LogRecord,
  MetricKind,
  Severity,
  Span,
  SpanKind,
  SpanStatus,
  TimeRange,
} from "./model.js";

/**
 * The storage-facing contract every telemetry backend implements.
 *
 * It is deliberately a small set of query primitives. Higher-level analysis
 * (anomaly detection, attribute comparison, critical paths) lives in
 * `analysis/` and runs on top of these primitives, so a new backend only has to
 * implement retrieval and aggregation — not investigation logic.
 *
 * All primitives are read-only. Implementations must bound result sizes using
 * the `limit` fields and report truncation rather than returning unbounded data.
 */
export interface TelemetryBackend {
  /** Stable identifier, e.g. "memory" or "clickhouse". */
  readonly kind: string;

  describe(): Promise<EnvironmentDescription>;

  /** RED statistics over server/consumer spans, grouped by service or by service+operation. */
  requestStats(query: RequestStatsQuery): Promise<RequestStats[]>;

  /** RED statistics bucketed over time. */
  requestSeries(query: RequestSeriesQuery): Promise<RequestSeries[]>;

  /** Call graph derived from client/producer spans. */
  dependencies(query: DependencyQuery): Promise<DependencyEdge[]>;

  metricCatalog(query: { service?: string }): Promise<MetricDescriptor[]>;

  metricSeries(query: MetricSeriesQuery): Promise<MetricSeries[]>;

  searchLogs(query: LogSearchQuery): Promise<LimitedResult<LogRecord>>;

  /** Logs grouped by normalised message template (see `analysis/log-patterns.ts`). */
  logPatterns(query: LogSearchQuery): Promise<LimitedResult<LogPattern>>;

  searchSpans(query: SpanSearchQuery): Promise<LimitedResult<Span>>;

  getTrace(traceId: string, limit: number): Promise<LimitedResult<Span>>;

  listChanges(query: ChangeQuery): Promise<ChangeEvent[]>;
}

export interface EnvironmentDescription {
  environment: string;
  backend: string;
  coverage: TimeRange | null;
  services: string[];
}

export interface LimitedResult<T> {
  items: T[];
  /** True when more matching items existed than were returned. */
  truncated: boolean;
}

export interface RequestStatsQuery {
  range: TimeRange;
  services?: string[];
  groupBy: "service" | "operation";
}

export interface RequestStats {
  service: string;
  /** Present when grouped by operation. */
  operation?: string;
  count: number;
  errors: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface RequestSeriesQuery {
  range: TimeRange;
  stepSeconds: number;
  services?: string[];
  operation?: string;
  /** Default "service". */
  groupBy?: "service" | "operation";
}

export interface RequestBucket {
  /** Bucket start (epoch ms). */
  time: number;
  count: number;
  errors: number;
  p50: number;
  p95: number;
}

export interface RequestSeries {
  service: string;
  operation?: string;
  buckets: RequestBucket[];
}

export interface DependencyQuery {
  range: TimeRange;
}

export interface DependencyEdge {
  caller: string;
  callee: string;
  /** "service" when the callee emits its own spans; otherwise db/cache/messaging/external. */
  calleeType: "service" | "database" | "cache" | "messaging" | "external";
  calls: number;
  errors: number;
  p95: number;
}

export interface MetricDescriptor {
  name: string;
  service: string;
  kind: MetricKind;
  unit: string;
  /** Data-point attribute keys (e.g. `db.client.connection.state`). */
  attributeKeys: string[];
  /** Resource attribute keys (e.g. `k8s.pod.name`). */
  resourceKeys: string[];
}

export type MetricAggregation = "avg" | "max" | "min" | "sum";

export interface MetricSeriesQuery {
  name: string;
  range: TimeRange;
  stepSeconds: number;
  service?: string;
  aggregation: MetricAggregation;
  /** Attribute or resource-attribute keys to split series by. */
  groupBy?: string[];
}

export interface MetricSeries {
  name: string;
  service: string;
  unit: string;
  group: Attributes;
  points: { time: number; value: number }[];
}

export interface LogSearchQuery {
  range: TimeRange;
  services?: string[];
  minSeverity?: Severity;
  /** Case-insensitive substring match on the body. */
  contains?: string;
  traceId?: string;
  limit: number;
}

export interface LogPattern {
  service: string;
  severity: Severity;
  template: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
  sample: LogRecord;
}

export interface SpanSearchQuery {
  range: TimeRange;
  service?: string;
  operation?: string;
  kinds?: SpanKind[];
  status?: SpanStatus;
  minDuration?: number;
  /** Exact-match filters over span attributes and resource attributes. */
  attributes?: Attributes;
  limit: number;
  orderBy: "duration_desc" | "time_asc";
}

export interface ChangeQuery {
  range: TimeRange;
  service?: string;
  types?: ChangeType[];
}
