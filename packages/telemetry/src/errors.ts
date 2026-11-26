/**
 * Error raised by telemetry backends. `transient` tells callers whether a retry
 * may succeed (timeouts, overload) or not (bad query, unknown trace).
 */
export class TelemetryError extends Error {
  readonly transient: boolean;
  readonly code: string;

  constructor(code: string, message: string, options: { transient: boolean; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TelemetryError";
    this.code = code;
    this.transient = options.transient;
  }
}

export function isTransientError(err: unknown): boolean {
  return err instanceof TelemetryError && err.transient;
}
