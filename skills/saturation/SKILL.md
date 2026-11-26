---
name: saturation
description: How to find a resource that has run out — connection pools, CPU, memory, caches, queues — and tell whether its saturation is the cause of an incident or a consequence of something upstream.
---

# Saturation

When a resource fills up, latency rises sharply and timeouts follow. The
question is always what filled it.

## Where to look

Use `list_metrics` for a component, then `query_metrics` with `group_by` to
split by pod, zone or a data-point attribute (for example connection state).

| Resource         | Signals                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------- |
| Connection pool  | used close to max, pending requests above zero, pool timeout errors, a max that changed     |
| CPU              | utilization near the limit on some pods (group by pod, node or zone)                        |
| Memory           | working set near the limit, restarts                                                        |
| Cache            | memory used at its maximum, evictions, hit ratio dropping, more reads reaching the database |
| Queue / consumer | consumer lag growing, retries, dead-letter messages                                         |
| Database         | backends, locks, CPU                                                                        |

## Cause or consequence?

Saturation often moves in a chain. Order the onsets (`find_anomalies`) and ask
what pushed the resource over its limit:

- **Less capacity**: a smaller limit (config change), fewer healthy pods, a
  noisy neighbour on the same nodes or zone.
- **More demand**: more requests, more work per request (new query patterns,
  bigger payloads), lower cache hit ratio sending more work downstream.
- **Slower release**: a slow dependency holding connections or threads longer.

A metric that saturates after the symptom started is usually a consequence.

## Partial saturation

If only some pods, nodes or zones are saturated, `compare_attributes` on slow
requests should point at the same pods, nodes or zone. Services without a pod
in the affected place should be healthy; checking them is a cheap confirmation.

## Report

Name the saturated resource, what consumed or reduced it, and the change or
event that started it. Mitigations (raise a limit, scale out, move a workload,
disable a feature) are proposals for a human, with their risks.
