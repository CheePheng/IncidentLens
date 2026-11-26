---
name: error-spike
description: How to trace an increase in failed requests back to where the errors originate — the deepest failing span, the real error message, retries and timeouts, and what failing requests have in common.
---

# Error spike

Errors propagate upwards and get rewrapped at each hop ("payment failed",
"502 from upstream"). Find the first place that failed and read its own error.

## Find where errors originate

1. `find_anomalies`: which operations' error rates rose, and when?
2. `search_traces` with `status: "error"` on the alerted operation, then
   `get_trace` on a few. Walk down to the deepest span with an error: that
   span's `status_message` and its correlated logs are the real error.
3. `get_service_dependencies`: which edge's `error_rate` rose versus the
   previous window? An edge to a database, cache, topic or external API with
   errors points at that dependency (see `dependency-failure`).

## Read the errors

- `search_logs` with `min_severity: "WARN"` in patterns mode over the incident
  window, then compare with the same query over a window before the onset.
  Patterns that exist before the onset at a similar rate are background noise.
- Retry logs show a dependency failing intermittently; the final error rate is
  lower than the per-attempt failure rate.
- Timeouts (`error.type` = timeout, durations at the timeout value) mean the
  callee was too slow, not that it returned an error: switch to
  `latency-regression` for the callee.

## Find what failing requests share

`compare_attributes` with `cohort: "errors"` on the failing operation. Look for
a version, pod, zone, peer or message attribute (for consumers: event type or
schema version) that is over-represented among failures.

- Failures on every version and pod point away from a deploy of that service.
- Failures only for one message type or schema point at the producer of those
  messages.

## Asynchronous pipelines

For consumers, check consumer lag, retry and dead-letter logs, and whether
failures depend on message content. A producer change can break a consumer
without any change to the consumer.

## Confirm

The originating error should start at the onset, account for most failed
requests, and be explained by a cause (a change, a dependency, a resource).
