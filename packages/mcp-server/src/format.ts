/** Default upper bound for a tool result, in characters of JSON (~5k tokens). */
export const MAX_OUTPUT_CHARS = 20_000;

/** Rounds to `digits` decimals; keeps integers and non-finite values as they are. */
export function r(value: number, digits = 1): number {
  if (!Number.isFinite(value) || Number.isInteger(value)) return value;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function truncateText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Serializes a tool result as compact JSON that fits in `maxChars`. When it
 * does not, the largest array is halved repeatedly and `output_truncated` is
 * set, so callers always get valid JSON and know that data was dropped.
 */
export function toBoundedJson(value: Record<string, unknown>, maxChars = MAX_OUTPUT_CHARS): string {
  let text = JSON.stringify(value);
  if (text.length <= maxChars) return text;

  const copy = structuredClone(value);
  for (let i = 0; i < 40 && text.length > maxChars; i++) {
    const largest = largestArray(copy);
    if (!largest || largest.length <= 1) break;
    largest.length = Math.ceil(largest.length / 2);
    copy.output_truncated = true;
    text = JSON.stringify(copy);
  }
  if (text.length <= maxChars) return text;
  return JSON.stringify({
    output_truncated: true,
    note: "Result too large to return. Narrow the query (shorter window, a service filter or a lower limit).",
    preview: text.slice(0, Math.max(0, maxChars - 300)),
  });
}

function largestArray(root: unknown): unknown[] | undefined {
  let best: unknown[] | undefined;
  let bestSize = 0;
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      const size = JSON.stringify(node).length;
      if (size > bestSize && node.length > 1) {
        best = node;
        bestSize = size;
      }
      for (const item of node) visit(item);
    } else if (node && typeof node === "object") {
      for (const v of Object.values(node)) visit(v);
    }
  };
  visit(root);
  return best;
}
