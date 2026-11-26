/**
 * Canonical telemetry model used across IncidentLens.
 *
 * It mirrors the OpenTelemetry data model closely enough that it maps 1:1 onto
 * the tables written by the OpenTelemetry Collector ClickHouse exporter, while
 * staying small enough to hold a synthetic environment in memory.
 *
 * Conventions:
 * - All timestamps are epoch milliseconds (UTC). Durations are milliseconds.
 * - Attribute values are strings, matching `Map(String, String)` in ClickHouse.
 * - `resource` holds OTel resource attributes (service.version, k8s.pod.name, ...),
 *   `attributes` holds span/log/metric-point attributes.
 */

export type Attributes = Record<string, string>;

export type SpanKind = "server" | "client" | "internal" | "producer" | "consumer";
export type SpanStatus = "unset" | "ok" | "error";

export interface SpanEvent {
  time: number;
  name: string;
  attributes: Attributes;
}

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  service: string;
  start: number;
  duration: number;
  status: SpanStatus;
  statusMessage?: string;
  attributes: Attributes;
  resource: Attributes;
  events?: SpanEvent[];
}

export const SEVERITIES = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** OTel SeverityNumber for the first value of each severity range. */
export const SEVERITY_NUMBER: Record<Severity, number> = {
  TRACE: 1,
  DEBUG: 5,
  INFO: 9,
  WARN: 13,
  ERROR: 17,
  FATAL: 21,
};

export function severityFromNumber(n: number): Severity {
  if (n >= 21) return "FATAL";
  if (n >= 17) return "ERROR";
  if (n >= 13) return "WARN";
  if (n >= 9) return "INFO";
  if (n >= 5) return "DEBUG";
  return "TRACE";
}

export interface LogRecord {
  time: number;
  service: string;
  severity: Severity;
  body: string;
  traceId?: string;
  spanId?: string;
  attributes: Attributes;
  resource: Attributes;
}

export type MetricKind = "gauge" | "sum";

export interface MetricPoint {
  name: string;
  service: string;
  time: number;
  value: number;
  kind: MetricKind;
  unit: string;
  attributes: Attributes;
  resource: Attributes;
}

export const CHANGE_TYPES = [
  "deployment",
  "config_change",
  "feature_flag",
  "scaling",
  "infrastructure",
  "migration",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/**
 * A change to the environment (deploy, config change, flag flip...). Stored in
 * OTel as a log record with EventName "change" so it travels through a normal
 * logs pipeline.
 */
export interface ChangeEvent {
  id: string;
  time: number;
  service: string;
  type: ChangeType;
  summary: string;
  attributes: Attributes;
}

export const CHANGE_EVENT_NAME = "change";

export interface TimeRange {
  start: number;
  end: number;
}

export interface TelemetryDataset {
  environment: string;
  /** Time span the dataset covers. */
  coverage: TimeRange;
  spans: Span[];
  logs: LogRecord[];
  metrics: MetricPoint[];
  changes: ChangeEvent[];
}
