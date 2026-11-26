import type { TelemetryBackend } from "./backend.js";
import { TelemetryError } from "./errors.js";

export interface FaultInjectionOptions {
  /** Probability (0..1) that any call fails with a transient error. */
  failureRate: number;
  /** Deterministic seed so evaluation runs are reproducible. */
  seed: number;
  /** Extra latency added to every call, in ms. */
  latencyMs?: number;
}

/**
 * Wraps a backend and makes a fraction of calls fail with transient errors.
 * Used by reliability evaluations to verify that the agent recovers from tool
 * failures instead of giving up or hallucinating results.
 */
export function withFaultInjection(
  backend: TelemetryBackend,
  opts: FaultInjectionOptions,
): TelemetryBackend {
  let state = opts.seed >>> 0 || 1;
  const next = () => {
    // xorshift32
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
  return new Proxy(backend, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || prop === "describe") return value;
      return async (...args: unknown[]) => {
        if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
        if (next() < opts.failureRate) {
          throw new TelemetryError(
            "backend_unavailable",
            "telemetry backend timed out (injected fault)",
            {
              transient: true,
            },
          );
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
