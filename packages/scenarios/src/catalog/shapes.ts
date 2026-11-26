import type { MetricShape } from "../types.js";

/** Linear interpolation from v0 at minute `from` to v1 at minute `to` (minutes relative to t0). */
export function ramp(t: number, from: number, to: number, v0: number, v1: number): number {
  if (t <= from) return v0;
  if (t >= to) return v1;
  return v0 + ((t - from) / (to - from)) * (v1 - v0);
}

export const rampShape =
  (from: number, to: number, v0: number, v1: number): MetricShape =>
  (t) =>
    ramp(t, from, to, v0, v1);

/** Value `before` until minute `at`, then `after`. */
export const stepShape =
  (at: number, before: number, after: number): MetricShape =>
  (t) =>
    t < at ? before : after;
