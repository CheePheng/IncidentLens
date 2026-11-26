/** Display formatting. Times are shown in UTC, which is what the telemetry uses. */

export function timeUtc(t: number | string, seconds = true): string {
  const d = new Date(t);
  const s = d.toISOString().slice(11, seconds ? 19 : 16);
  return `${s} UTC`;
}

export function dateTimeUtc(t: number | string): string {
  const d = new Date(t);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

export function duration(ms: number): string {
  if (!Number.isFinite(ms)) return "–";
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

export function int(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** 1,284 / 12.9K / 4.2M */
export function compact(n: number): string {
  const a = Math.abs(n);
  if (a < 10_000) return int(n);
  if (a < 1e6) return `${(n / 1e3).toFixed(a < 1e5 ? 1 : 0)}K`;
  return `${(n / 1e6).toFixed(1)}M`;
}

export function pct(ratio: number, digits = 1): string {
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

/** Compact number for chart ticks. */
export function tick(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(1)}G`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(1)}K`;
  if (a >= 100 || Number.isInteger(n)) return int(n);
  return String(+n.toFixed(a >= 1 ? 1 : 3));
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
