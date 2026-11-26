import type { Span } from "../model.js";
import { round } from "./stats.js";

export interface TraceNode {
  spanId: string;
  depth: number;
  service: string;
  name: string;
  kind: Span["kind"];
  /** Offset from trace start (ms). */
  offset: number;
  duration: number;
  selfTime: number;
  status: Span["status"];
  statusMessage?: string;
  onCriticalPath: boolean;
  /** >1 when consecutive identical sibling calls were collapsed into this node. */
  repeat: number;
  attributes: Record<string, string>;
  events?: { name: string; attributes: Record<string, string> }[];
}

export interface TraceSummary {
  traceId: string;
  rootService: string;
  rootOperation: string;
  start: number;
  duration: number;
  spanCount: number;
  errorCount: number;
  services: string[];
  nodes: TraceNode[];
  truncated: boolean;
}

/** Span attributes worth showing in a trace view; everything else is noise for RCA. */
const INTERESTING_ATTRIBUTES = [
  "http.request.method",
  "http.route",
  "http.response.status_code",
  "server.address",
  "peer.service",
  "db.system",
  "db.operation.name",
  "db.query.text",
  "messaging.destination.name",
  "error.type",
  "rpc.method",
  "service.version",
  "cloud.availability_zone",
  "k8s.pod.name",
];

/**
 * Builds a readable tree for a trace: computes self time, marks the critical
 * path and collapses runs of identical sibling calls (e.g. N+1 queries).
 */
export function summarizeTrace(
  traceId: string,
  spans: readonly Span[],
  maxNodes = 60,
): TraceSummary | null {
  if (spans.length === 0) return null;
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const children = new Map<string, Span[]>();
  const roots: Span[] = [];
  for (const s of spans) {
    if (s.parentSpanId && byId.has(s.parentSpanId)) {
      const list = children.get(s.parentSpanId) ?? [];
      list.push(s);
      children.set(s.parentSpanId, list);
    } else roots.push(s);
  }
  for (const list of children.values()) list.sort((a, b) => a.start - b.start);
  roots.sort((a, b) => a.start - b.start);
  const root = roots[0]!;
  const traceStart = Math.min(...spans.map((s) => s.start));

  // Critical path: from each node follow the child that finishes last.
  const critical = new Set<string>();
  let cursor: Span | undefined = root;
  while (cursor) {
    critical.add(cursor.spanId);
    const kids: Span[] = children.get(cursor.spanId) ?? [];
    cursor = kids.reduce<Span | undefined>(
      (best, k) => (!best || k.start + k.duration > best.start + best.duration ? k : best),
      undefined,
    );
  }

  const nodes: TraceNode[] = [];
  let truncated = false;
  const visit = (span: Span, depth: number, repeat: number) => {
    if (nodes.length >= maxNodes) {
      truncated = true;
      return;
    }
    const kids = children.get(span.spanId) ?? [];
    const childTime = mergedDuration(kids);
    const attributes: Record<string, string> = {};
    for (const k of INTERESTING_ATTRIBUTES) {
      const v = span.attributes[k] ?? span.resource[k];
      if (v !== undefined) attributes[k] = v.length > 200 ? `${v.slice(0, 200)}…` : v;
    }
    const node: TraceNode = {
      spanId: span.spanId,
      depth,
      service: span.service,
      name: span.name,
      kind: span.kind,
      offset: round(span.start - traceStart, 1),
      duration: round(span.duration, 1),
      selfTime: round(Math.max(0, span.duration - childTime), 1),
      status: span.status,
      onCriticalPath: critical.has(span.spanId),
      repeat,
      attributes,
    };
    if (span.statusMessage) node.statusMessage = span.statusMessage;
    if (span.events?.length) {
      node.events = span.events.map((e) => ({ name: e.name, attributes: e.attributes }));
    }
    nodes.push(node);

    // Collapse consecutive siblings with the same service+name and no children.
    for (let i = 0; i < kids.length; ) {
      const k = kids[i]!;
      let j = i + 1;
      if (!children.get(k.spanId)?.length) {
        while (
          j < kids.length &&
          kids[j]!.service === k.service &&
          kids[j]!.name === k.name &&
          kids[j]!.status === k.status &&
          !children.get(kids[j]!.spanId)?.length
        ) {
          j++;
        }
      }
      visit(k, depth + 1, j - i);
      i = j;
    }
  };
  for (const r of roots) visit(r, 0, 1);

  return {
    traceId,
    rootService: root.service,
    rootOperation: root.name,
    start: traceStart,
    duration: round(root.duration, 1),
    spanCount: spans.length,
    errorCount: spans.filter((s) => s.status === "error").length,
    services: [...new Set(spans.map((s) => s.service))].sort(),
    nodes,
    truncated,
  };
}

/** Total wall time covered by a set of (possibly overlapping) child spans. */
function mergedDuration(spans: readonly Span[]): number {
  if (spans.length === 0) return 0;
  const intervals = spans
    .map((s) => [s.start, s.start + s.duration] as const)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (const [s, e] of intervals.slice(1)) {
    if (s > curEnd) {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else curEnd = Math.max(curEnd, e);
  }
  return total + (curEnd - curStart);
}
