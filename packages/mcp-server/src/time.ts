import type { TimeRange } from "@incidentlens/telemetry";

const MIN = 60_000;
const UNIT_MS: Record<string, number> = { s: 1000, m: MIN, h: 60 * MIN, d: 24 * 60 * MIN };
const RELATIVE = /^now(?:\s*-\s*(\d+(?:\.\d+)?)\s*([smhd]))?$/i;
/** A trailing UTC offset of an ISO 8601 date-time: "Z", "+08:00" or "-0500". */
const UTC_OFFSET = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const MAX_WINDOW_MS = 7 * 24 * 60 * MIN;

/** Invalid tool arguments. Reported to the caller as a tool error, never retried. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

/**
 * Parses an ISO 8601 timestamp or a time relative to `now` ("now", "now-15m", "now-2h").
 * A timestamp without a UTC offset is read as UTC.
 */
export function parseTime(input: string, now: number): number {
  const s = input.trim();
  const rel = RELATIVE.exec(s);
  if (rel) {
    if (!rel[1]) return now;
    return now - Number(rel[1]) * UNIT_MS[rel[2]!.toLowerCase()]!;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    // A date-time without a UTC offset is UTC, like every time the tools return. Date.parse would
    // read it in the server's local time zone, so the same call would give different windows on
    // different machines.
    const t = Date.parse(UTC_OFFSET.test(s) ? s : `${s}Z`);
    if (!Number.isNaN(t)) return t;
  }
  throw new ToolInputError(
    `invalid time "${input}": use ISO 8601 (e.g. 2026-10-14T15:30:00Z) or a relative time such as now, now-15m, now-2h`,
  );
}

/** Resolves optional start/end arguments into a range ending at `now` by default. */
export function resolveWindow(
  args: { start?: string | undefined; end?: string | undefined },
  now: number,
  defaultMinutes: number,
): TimeRange {
  const end = args.end ? parseTime(args.end, now) : now;
  const start = args.start ? parseTime(args.start, now) : end - defaultMinutes * MIN;
  if (!(start < end)) throw new ToolInputError("start must be before end");
  if (end - start > MAX_WINDOW_MS) throw new ToolInputError("time window is limited to 7 days");
  return { start, end };
}

/** The part of `range` inside `within`, or null when they don't overlap. */
export function overlap(range: TimeRange, within: TimeRange): TimeRange | null {
  const start = Math.max(range.start, within.start);
  const end = Math.min(range.end, within.end);
  return start < end ? { start, end } : null;
}

/** The window of the same length immediately before `range`. */
export function previousWindow(range: TimeRange): TimeRange {
  return { start: range.start - (range.end - range.start), end: range.start };
}

const STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400];

/**
 * A bucket size giving at most ~`maxPoints` buckets over the range, and never under a minute:
 * metrics usually arrive once a minute, so finer buckets are mostly empty.
 */
export function autoStepSeconds(range: TimeRange, maxPoints = 60): number {
  const needed = (range.end - range.start) / 1000 / maxPoints;
  return STEPS.find((s) => s >= needed) ?? STEPS.at(-1)!;
}

/**
 * The part of `range` made of whole buckets (aligned to multiples of the step), or null when it
 * holds none.
 */
export function wholeBuckets(range: TimeRange, stepMs: number): TimeRange | null {
  const start = Math.ceil(range.start / stepMs) * stepMs;
  const end = Math.floor(range.end / stepMs) * stepMs;
  return start < end ? { start, end } : null;
}

/** How many buckets start inside `range`. */
export function bucketStartsIn(range: TimeRange, stepMs: number): number {
  return Math.max(0, Math.ceil(range.end / stepMs) - Math.ceil(range.start / stepMs));
}

/** The length of `range` in minutes, to one decimal. */
export function minutesIn(range: TimeRange): number {
  return Math.round((range.end - range.start) / (MIN / 10)) / 10;
}

export function iso(t: number): string {
  return new Date(Math.round(t)).toISOString();
}

export function isoRange(r: TimeRange): { start: string; end: string } {
  return { start: iso(r.start), end: iso(r.end) };
}
