/**
 * Agent tracing with OpenTelemetry GenAI semantic-convention attributes
 * (gen_ai.operation.name, gen_ai.request.model, gen_ai.usage.*, gen_ai.tool.*).
 * Spans are plain serializable records so they survive checkpoints, and can be
 * exported as OTLP/JSON to any collector.
 */

export type SpanAttributeValue = string | number | boolean | string[];

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "internal" | "client";
  start: number;
  end?: number;
  attributes: Record<string, SpanAttributeValue>;
  status: "unset" | "ok" | "error";
  statusMessage?: string;
}

export type IdGenerator = (bytes: number) => string;

export const randomHexId: IdGenerator = (bytes) => {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export class Tracer {
  readonly spans: SpanRecord[];
  readonly traceId: string;

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly ids: IdGenerator = randomHexId,
    restore?: { traceId: string; spans: SpanRecord[] },
  ) {
    this.traceId = restore?.traceId ?? ids(16);
    this.spans = restore ? [...restore.spans] : [];
  }

  start(
    name: string,
    attributes: Record<string, SpanAttributeValue>,
    opts: { parent?: SpanRecord; kind?: SpanRecord["kind"] } = {},
  ): SpanRecord {
    const span: SpanRecord = {
      traceId: this.traceId,
      spanId: this.ids(8),
      name,
      kind: opts.kind ?? "internal",
      start: this.clock(),
      attributes: { ...attributes },
      status: "unset",
    };
    if (opts.parent) span.parentSpanId = opts.parent.spanId;
    this.spans.push(span);
    return span;
  }

  end(span: SpanRecord, attributes: Record<string, SpanAttributeValue> = {}, error?: string): void {
    span.end = this.clock();
    Object.assign(span.attributes, attributes);
    if (error !== undefined) {
      span.status = "error";
      span.statusMessage = error;
    } else if (span.status === "unset") {
      span.status = "ok";
    }
  }

  toJSON(): { traceId: string; spans: SpanRecord[] } {
    return { traceId: this.traceId, spans: this.spans };
  }
}

const toNanos = (ms: number) => `${BigInt(Math.round(ms * 1000)) * 1000n}`;

function otlpValue(v: SpanAttributeValue): Record<string, unknown> {
  if (Array.isArray(v)) return { arrayValue: { values: v.map((s) => ({ stringValue: s })) } };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number")
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: v };
}

/** OTLP/JSON `ExportTraceServiceRequest` for the given spans. */
export function toOtlpJson(
  spans: readonly SpanRecord[],
  resource: Record<string, string>,
): unknown {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: Object.entries(resource).map(([key, value]) => ({
            key,
            value: { stringValue: value },
          })),
        },
        scopeSpans: [
          {
            scope: { name: "incidentlens.agent", version: "0.1.0" },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind === "client" ? 3 : 1,
              startTimeUnixNano: toNanos(s.start),
              endTimeUnixNano: toNanos(s.end ?? s.start),
              attributes: Object.entries(s.attributes).map(([key, value]) => ({
                key,
                value: otlpValue(value),
              })),
              status:
                s.status === "error"
                  ? { code: 2, message: s.statusMessage ?? "" }
                  : s.status === "ok"
                    ? { code: 1 }
                    : { code: 0 },
            })),
          },
        ],
      },
    ],
  };
}
