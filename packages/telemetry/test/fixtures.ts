import type { ChangeEvent, LogRecord, MetricPoint, Span, TelemetryDataset } from "../src/index.js";

export const T0 = Date.UTC(2026, 0, 1, 12, 0);
export const MIN = 60_000;

const res = (service: string, pod: string, extra: Record<string, string> = {}) => ({
  "service.name": service,
  "k8s.pod.name": pod,
  ...extra,
});

let id = 0;
const nextId = () => (++id).toString(16).padStart(16, "0");

export function span(
  p: Partial<Span> & Pick<Span, "traceId" | "service" | "name" | "kind" | "start" | "duration">,
): Span {
  return {
    spanId: nextId(),
    status: "unset",
    attributes: {},
    resource: res(p.service, `${p.service}-pod-a`),
    ...p,
  };
}

/**
 * A tiny, hand-checkable environment:
 * - trace A (ok):   frontend GET / → api GET /api (client+server) → api → postgres SELECT
 * - trace B (error): frontend GET / → api GET /api errors, external call to pay.example 503
 * - trace C (ok, minute 1): same shape as A, slower
 * - one producer/consumer pair over topic "orders"
 */
export function fixtureDataset(): TelemetryDataset {
  const spans: Span[] = [];

  const request = (traceId: string, start: number, apiDuration: number, fail: boolean) => {
    const root = span({
      traceId,
      service: "frontend",
      name: "GET /",
      kind: "server",
      start,
      duration: apiDuration + 10,
    });
    const client = span({
      traceId,
      parentSpanId: root.spanId,
      service: "frontend",
      name: "GET /api",
      kind: "client",
      start: start + 2,
      duration: apiDuration + 4,
      attributes: { "server.address": "api", "peer.service": "api" },
      status: fail ? "error" : "unset",
    });
    const server = span({
      traceId,
      parentSpanId: client.spanId,
      service: "api",
      name: "GET /api",
      kind: "server",
      start: start + 4,
      duration: apiDuration,
      status: fail ? "error" : "unset",
      resource: res("api", fail ? "api-pod-b" : "api-pod-a", {
        "service.version": fail ? "2.0.0" : "1.0.0",
      }),
    });
    const db = span({
      traceId,
      parentSpanId: server.spanId,
      service: "api",
      name: "SELECT items",
      kind: "client",
      start: start + 5,
      duration: apiDuration / 2,
      attributes: { "db.system": "postgresql", "server.address": "items-db" },
    });
    spans.push(root, client, server, db);
    if (fail) {
      spans.push(
        span({
          traceId,
          parentSpanId: server.spanId,
          service: "api",
          name: "POST",
          kind: "client",
          start: start + 6,
          duration: 3,
          status: "error",
          attributes: { "server.address": "pay.example", "http.response.status_code": "503" },
        }),
      );
    }
  };
  request("a".repeat(32), T0 + 1000, 20, false);
  request("b".repeat(32), T0 + 2000, 40, true);
  request("c".repeat(32), T0 + MIN + 1000, 100, false);

  const producer = span({
    traceId: "d".repeat(32),
    service: "api",
    name: "orders publish",
    kind: "producer",
    start: T0 + 3000,
    duration: 2,
    attributes: { "messaging.system": "kafka", "messaging.destination.name": "orders" },
  });
  const consumer = span({
    traceId: "e".repeat(32),
    service: "worker",
    name: "orders process",
    kind: "consumer",
    start: T0 + 4000,
    duration: 15,
    attributes: { "messaging.system": "kafka", "messaging.destination.name": "orders" },
  });
  spans.push(producer, consumer);

  const log = (
    time: number,
    service: string,
    severity: LogRecord["severity"],
    body: string,
    traceId?: string,
  ): LogRecord => {
    const r: LogRecord = {
      time,
      service,
      severity,
      body,
      attributes: {},
      resource: res(service, `${service}-pod-a`),
    };
    if (traceId) r.traceId = traceId;
    return r;
  };
  const logs: LogRecord[] = [
    log(T0 + 100, "api", "INFO", "Started api in 3.2s"),
    log(T0 + 2050, "api", "ERROR", "Payment failed for order ord_123abc: HTTP 503", "b".repeat(32)),
    log(
      T0 + 2060,
      "api",
      "WARN",
      "Retrying POST https://pay.example/v1/charges (attempt 2/3)",
      "b".repeat(32),
    ),
    log(T0 + MIN + 2050, "api", "ERROR", "Payment failed for order ord_999xyz: HTTP 503"),
    log(T0 + MIN + 3000, "frontend", "INFO", "GET / 200 110ms"),
  ];

  const metric = (time: number, value: number, pod: string, state: string): MetricPoint => ({
    name: "db.client.connection.count",
    service: "api",
    time,
    value,
    kind: "gauge",
    unit: "{connection}",
    attributes: { "db.client.connection.state": state },
    resource: res("api", pod),
  });
  const metrics: MetricPoint[] = [
    metric(T0 + 15_000, 4, "api-pod-a", "used"),
    metric(T0 + 15_000, 6, "api-pod-b", "used"),
    metric(T0 + 15_000, 20, "api-pod-a", "idle"),
    metric(T0 + MIN + 15_000, 8, "api-pod-a", "used"),
    metric(T0 + MIN + 15_000, 10, "api-pod-b", "used"),
  ];

  const changes: ChangeEvent[] = [
    {
      id: "chg-1",
      time: T0 - MIN,
      service: "api",
      type: "deployment",
      summary: "Deploy api 2.0.0",
      attributes: {},
    },
    {
      id: "chg-2",
      time: T0 + 30_000,
      service: "frontend",
      type: "feature_flag",
      summary: "Flag x on",
      attributes: {},
    },
  ];

  return {
    environment: "test-env",
    coverage: { start: T0 - 5 * MIN, end: T0 + 5 * MIN },
    spans,
    logs,
    metrics,
    changes,
  };
}
