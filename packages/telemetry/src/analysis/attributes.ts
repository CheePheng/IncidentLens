import type { Span } from "../model.js";
import { round } from "./stats.js";

export interface AttributeValueDelta {
  value: string;
  targetCount: number;
  baselineCount: number;
  /** Share of the target cohort with this value (0..1). */
  targetShare: number;
  baselineShare: number;
}

export interface AttributeComparison {
  key: string;
  /** Max share difference across values; higher means more distinctive. */
  score: number;
  values: AttributeValueDelta[];
  /**
   * Other keys whose top value (`values[0]`) is on exactly the same spans as this key's top
   * value, so their scores are equal too: one finding under several names (a canary that is one
   * pod has its own version, pod name, node and zone). Their order among themselves says
   * nothing. Absent when there are none.
   */
  sameSpansAs?: string[];
}

/** Keys that are unique per request and therefore never explain a cohort. */
const IGNORED_KEYS = new Set([
  "trace_id",
  "span_id",
  "http.request.id",
  "request.id",
  "user.id",
  "enduser.id",
  "order.id",
  "cart.id",
  "messaging.message.id",
  "db.query.text",
  "url.full",
  "user_agent.original",
  "search.query",
]);

/**
 * Attributes that record the outcome of a failed request. When the target
 * cohort is defined as "spans with errors", these differ by construction and
 * explain nothing, so callers should pass them in `ignoreKeys`.
 */
export const ERROR_ATTRIBUTE_KEYS: readonly string[] = [
  "error.type",
  "http.response.status_code",
  "rpc.grpc.status_code",
  "exception.type",
  "exception.message",
];

const MAX_CARDINALITY = 40;

export interface CompareAttributesOptions {
  limit?: number;
  /** Extra keys to leave out of the comparison. */
  ignoreKeys?: readonly string[];
}

/**
 * Compares attribute value distributions between a target cohort (e.g. failed or
 * slow spans) and a baseline cohort (everything else), in the spirit of
 * "BubbleUp"-style analysis. Returns the attributes whose value distribution
 * differs most.
 *
 * Keys that tie because their top values are on the very same spans are marked as such
 * (`sameSpansAs`) and kept next to each other: nothing in the data tells them apart, so no order
 * of them is a ranking.
 */
export function compareAttributes(
  target: readonly Span[],
  baseline: readonly Span[],
  opts: CompareAttributesOptions = {},
): AttributeComparison[] {
  if (target.length === 0) return [];
  const limit = opts.limit ?? 8;
  const ignored = new Set([...IGNORED_KEYS, ...(opts.ignoreKeys ?? [])]);
  const counts = (spans: readonly Span[]) => {
    const m = new Map<string, Map<string, number>>();
    for (const s of spans) {
      for (const [k, v] of Object.entries({ ...s.resource, ...s.attributes })) {
        if (ignored.has(k)) continue;
        let byValue = m.get(k);
        if (!byValue) {
          byValue = new Map();
          m.set(k, byValue);
        }
        byValue.set(v, (byValue.get(v) ?? 0) + 1);
      }
    }
    return m;
  };
  const t = counts(target);
  const b = counts(baseline);
  const out: AttributeComparison[] = [];

  for (const key of new Set([...t.keys(), ...b.keys()])) {
    const tv = t.get(key) ?? new Map<string, number>();
    const bv = b.get(key) ?? new Map<string, number>();
    const values = new Set([...tv.keys(), ...bv.keys()]);
    if (values.size > MAX_CARDINALITY || values.size < 1) continue;
    const deltas: AttributeValueDelta[] = [...values].map((value) => {
      const targetCount = tv.get(value) ?? 0;
      const baselineCount = bv.get(value) ?? 0;
      return {
        value,
        targetCount,
        baselineCount,
        targetShare: round(targetCount / target.length, 3),
        baselineShare: baseline.length ? round(baselineCount / baseline.length, 3) : 0,
      };
    });
    deltas.sort((x, y) => y.targetShare - y.baselineShare - (x.targetShare - x.baselineShare));
    const score = round(Math.max(...deltas.map((d) => d.targetShare - d.baselineShare)), 3);
    if (score <= 0.05) continue;
    out.push({ key, score, values: deltas.slice(0, 4) });
  }

  // Which keys are the same finding: their top values are on exactly the same spans. Only keys
  // whose top values have the same counts can be, so only those are compared span by span.
  const all = [...target, ...baseline];
  const candidates = new Map<string, AttributeComparison[]>();
  for (const c of out) {
    const top = c.values[0]!;
    const counted = `${c.score}/${top.targetCount}/${top.baselineCount}`;
    candidates.set(counted, [...(candidates.get(counted) ?? []), c]);
  }
  /** The first key, by name, of the set of keys a key shares its spans with (itself if none). */
  const anchor = new Map<string, string>();
  for (const sameCounts of candidates.values()) {
    if (sameCounts.length < 2) continue;
    const sameSpans = new Map<string, AttributeComparison[]>();
    for (const c of sameCounts) {
      const value = c.values[0]!.value;
      const carriers = all.map((s) =>
        (s.attributes[c.key] ?? s.resource[c.key]) === value ? 1 : 0,
      );
      const spans = carriers.join("");
      sameSpans.set(spans, [...(sameSpans.get(spans) ?? []), c]);
    }
    for (const group of sameSpans.values()) {
      if (group.length < 2) continue;
      const keys = group.map((c) => c.key).sort((x, y) => x.localeCompare(y));
      for (const c of group) {
        c.sameSpansAs = keys.filter((k) => k !== c.key);
        anchor.set(c.key, keys[0]!);
      }
    }
  }
  const anchorOf = (c: AttributeComparison) => anchor.get(c.key) ?? c.key;
  return out
    .sort(
      (x, y) =>
        y.score - x.score || anchorOf(x).localeCompare(anchorOf(y)) || x.key.localeCompare(y.key),
    )
    .slice(0, limit);
}
