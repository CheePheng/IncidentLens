/** Nearest-rank percentile on an ascending-sorted array. Returns 0 for empty input. */
export function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

export function percentiles(values: readonly number[], ps: readonly number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  return ps.map((p) => percentileSorted(sorted, p));
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function stddev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  let acc = 0;
  for (const v of values) acc += (v - m) ** 2;
  return Math.sqrt(acc / (values.length - 1));
}

export function median(values: readonly number[]): number {
  return percentiles(values, [50])[0]!;
}

/** Median absolute deviation, scaled to be comparable with a standard deviation. */
export function mad(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const m = median(values);
  return 1.4826 * median(values.map((v) => Math.abs(v - m)));
}

export function round(value: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** Aligns a timestamp down to the start of its bucket. */
export function bucketStart(time: number, stepMs: number): number {
  return Math.floor(time / stepMs) * stepMs;
}

/** All bucket start times in [start, end). */
export function bucketTimes(start: number, end: number, stepMs: number): number[] {
  const out: number[] = [];
  for (let t = bucketStart(start, stepMs); t < end; t += stepMs) out.push(t);
  return out;
}
