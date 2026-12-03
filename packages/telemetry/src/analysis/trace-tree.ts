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
  /**
   * The span is one of those whose time made up the root's duration: the last call to finish,
   * the calls made before it one after another, and the same inside each of them. Calls that
   * ran beside a longer one are not.
   */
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
 * Two calls made one after the other touch: the second starts when the first ends. Timestamps are
 * epoch milliseconds in floating point, which hold about a quarter of a microsecond at today's
 * dates, so "start + duration" of the first can land a step after the start of the second. One
 * microsecond of overlap still counts as one after the other.
 */
const TOUCHING_MS = 0.001;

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

  // Critical path: the spans whose time made up the root's duration. Each span is walked
  // backwards from its end: the child that finished last, then the child that finished last
  // before that one started, and so on, and the same inside every child taken. Following only
  // the child that finishes last would skip every call made before it, however long it took.
  const critical = new Set<string>();
  const markCritical = (span: Span, until: number) => {
    // A span id met again on the way down (ids that repeat in a trace can make a loop) ends it.
    if (critical.has(span.spanId)) return;
    critical.add(span.spanId);
    // A child counts up to where its parent stopped waiting: a call that outlives its caller (the
    // caller timed out) is on the path until then, and one that starts after it is not.
    const kids = (children.get(span.spanId) ?? [])
      .filter((k) => k.start < until)
      .map((k) => ({ span: k, end: Math.min(k.start + k.duration, until) }))
      .sort((a, b) => b.end - a.end || a.span.start - b.span.start);
    let before = until;
    for (const k of kids) {
      // Calls made back to back touch, so "ended by then" includes ending at that moment, and a
      // little after it: a start plus a duration can land a rounding step past the next start.
      if (k.end > before + TOUCHING_MS) continue; // ran beside a call already on the path
      markCritical(k.span, k.end);
      before = k.span.start;
    }
  };
  markCritical(root, root.start + root.duration);

  const nodes: TraceNode[] = [];
  let truncated = false;
  /** Ids of the spans from the root down to the one being visited. */
  const above = new Set<string>();
  const visit = (span: Span, depth: number, repeat: number, onCriticalPath: boolean) => {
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
      onCriticalPath,
      repeat,
      attributes,
    };
    if (span.statusMessage) node.statusMessage = span.statusMessage;
    if (span.events?.length) {
      node.events = span.events.map((e) => ({ name: e.name, attributes: e.attributes }));
    }
    nodes.push(node);
    // A span whose id is already above it (ids that repeat in a trace) would lead round in a
    // loop: what is below it has been shown.
    if (above.has(span.spanId)) return;
    above.add(span.spanId);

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
      // The row stands for the whole run kids[i..j): it is on the path when any of them is, not
      // only the first (of three overlapping retries, the last to finish is the one on the path).
      let runOnPath = false;
      for (let n = i; n < j; n++) runOnPath ||= critical.has(kids[n]!.spanId);
      visit(k, depth + 1, j - i, runOnPath);
      i = j;
    }
    above.delete(span.spanId);
  };
  for (const r of roots) visit(r, 0, 1, critical.has(r.spanId));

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
