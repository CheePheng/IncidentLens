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

export interface BoundOptions {
  /**
   * Called on every candidate before it is measured; what it returns is what gets serialized.
   * For anything that must describe what is actually returned, such as a notice that points at
   * rows of the result: computed before the limit is applied, it would point at rows the limit
   * removed.
   */
  annotate?: (candidate: Record<string, unknown>) => Record<string, unknown>;
}

export interface BoundedJson {
  /** Compact JSON, at most the limit long. */
  text: string;
  /** The object that `text` serializes. */
  value: Record<string, unknown>;
  /** True when rows were left out, or only a preview could be returned. */
  truncated: boolean;
}

/**
 * Serializes a tool result as compact JSON that fits in `maxChars`. When it does not fit, the
 * largest array is cut to the longest prefix that fits. Whatever is removed shows in the result:
 * `output_truncated` is set, `omitted` says how many rows of which array were left out, and the
 * tool's own `truncated` flag is set too, so it cannot read "false" next to missing rows.
 * Callers always get valid JSON.
 */
export function boundJson(
  value: Record<string, unknown>,
  maxChars = MAX_OUTPUT_CHARS,
  opts: BoundOptions = {},
): BoundedJson {
  const annotate = opts.annotate ?? ((v: Record<string, unknown>) => v);
  const render = (v: Record<string, unknown>) => {
    const out = annotate(v);
    return { value: out, text: JSON.stringify(out) };
  };
  let rendered = render(value);
  if (rendered.text.length <= maxChars) return { ...rendered, truncated: false };

  const copy = structuredClone(value);
  /** Arrays that have lost rows, with all the rows they had. */
  const cut = new Map<unknown[], { path: string; all: unknown[] }>();
  const fits = () => {
    markTruncated(copy, value, cut, maxChars);
    rendered = render(copy);
    return rendered.text.length <= maxChars;
  };
  const resize = (array: unknown[], all: unknown[], length: number) => {
    array.length = 0;
    for (let i = 0; i < length; i++) array.push(all[i]);
  };
  /** The longest prefix of `all`, between `from` and `to` rows, with which the result fits. */
  const longestFit = (array: unknown[], all: unknown[], from: number, to: number) => {
    let best = -1;
    let lo = from;
    let hi = to;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      resize(array, all, mid);
      if (fits()) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return best;
  };

  let fitted = false;
  for (let i = 0; i < 40 && !fitted; i++) {
    const largest = largestArray(copy);
    if (!largest) break;
    const { array, path } = largest;
    const info = cut.get(array) ?? { path, all: array.slice() };
    cut.set(array, info);
    const rows = array.length;
    const keep = longestFit(array, info.all, 1, rows - 1);
    if (keep > 0) {
      resize(array, info.all, keep);
      fitted = true;
    } else {
      // Not even one row of it fits next to the rest: halve it and go on to the next largest.
      resize(array, info.all, Math.ceil(rows / 2));
    }
  }
  if (!fitted) fitted = fits();
  if (fitted) {
    // The arrays that were halved on the way may have room again now: none stays shorter than
    // what fits.
    for (const [array, info] of cut) {
      const now = array.length;
      const keep = longestFit(array, info.all, now, info.all.length);
      resize(array, info.all, Math.max(keep, now));
      if (array.length === info.all.length) cut.delete(array);
    }
    if (fits()) return { ...rendered, truncated: true };
  }

  // Nothing left to cut (one huge string, or a row that is over the limit by itself).
  const whole = JSON.stringify(value);
  const preview = (length: number) =>
    render({
      output_truncated: true,
      note: "Result too large to return. Narrow the query (shorter window, a service filter or a lower limit).",
      preview: whole.slice(0, length),
    });
  // Quotes in the preview are escaped when it is serialized, so its length is found by measuring.
  let lo = 0;
  let hi = Math.max(0, maxChars);
  rendered = preview(0);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = preview(mid);
    if (candidate.text.length <= maxChars) {
      rendered = candidate;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return { ...rendered, truncated: true };
}

/** `boundJson`, for callers that only need the text. */
export function toBoundedJson(
  value: Record<string, unknown>,
  maxChars = MAX_OUTPUT_CHARS,
  opts: BoundOptions = {},
): string {
  return boundJson(value, maxChars, opts).text;
}

/**
 * Writes into `copy` what the limit removed: `output_truncated`, an `omitted` sentence with the
 * number of rows per array, and the tool's own flag for that array (`spans_truncated` for
 * `spans`, else `truncated`) when it has one. Called for every candidate, so it starts from the
 * flags of the untouched `original`.
 */
function markTruncated(
  copy: Record<string, unknown>,
  original: Record<string, unknown>,
  cut: Map<unknown[], { path: string; all: unknown[] }>,
  maxChars: number,
) {
  const flagOf = (path: string) =>
    typeof original[`${path}_truncated`] === "boolean"
      ? `${path}_truncated`
      : typeof original.truncated === "boolean"
        ? "truncated"
        : undefined;
  const parts: string[] = [];
  for (const info of cut.values()) {
    const flag = flagOf(info.path);
    if (flag) copy[flag] = original[flag];
  }
  for (const [array, info] of cut) {
    const missing = info.all.length - array.length;
    if (missing <= 0) continue;
    parts.push(`${missing} of ${info.all.length} ${info.path}`);
    const flag = flagOf(info.path);
    if (flag) copy[flag] = true;
  }
  if (parts.length === 0) {
    delete copy.output_truncated;
    delete copy.omitted;
    return;
  }
  copy.output_truncated = true;
  copy.omitted = `${parts.join(", ")} left out: a result is limited to ${maxChars} characters. Narrow the query to see them.`;
}

/** The array with the longest JSON that still has more than one row, and where it is. */
function largestArray(root: unknown): { array: unknown[]; path: string } | undefined {
  let best: { array: unknown[]; path: string } | undefined;
  let bestSize = 0;
  const visit = (node: unknown, path: string) => {
    if (Array.isArray(node)) {
      const size = JSON.stringify(node).length;
      if (size > bestSize && node.length > 1) {
        best = { array: node, path };
        bestSize = size;
      }
      for (const [i, item] of node.entries()) visit(item, `${path}[${i}]`);
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) visit(v, path ? `${path}.${k}` : k);
    }
  };
  visit(root, "");
  return best;
}
