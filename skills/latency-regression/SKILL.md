---
name: latency-regression
description: How to find where added latency comes from when requests got slower — locating the slow hop in the call graph, separating self time from waiting, and finding what slow requests have in common.
---

# Latency regression

Latency adds up along the call chain, so every service above the slow hop looks
slow too. The job is to find the lowest hop whose own behaviour changed.

## Locate the slow hop

1. `find_anomalies` with `group_by: "operation"`: which operations' p95 moved,
   and in what order did they start?
2. `get_service_dependencies` for the alerted service, then for each callee
   whose p95 rose versus the previous window. Repeat downstream until the
   increase stops. Compare `p95_ms` with `previous.p95_ms` on each edge.
3. `search_traces` for the slowest spans of the alerted operation and open two
   or three with `get_trace`. Follow `critical_path` spans down. Large
   `self_ms` means time spent in that span itself (CPU, locks, waiting for a
   connection); large child durations mean waiting on a dependency.

## Read the trace shapes

- One child call that got slower: that dependency, or the path to it.
- Many identical sequential calls (`repeat` > 1 that was not there before): an
  N+1 query or call pattern, usually from new code. Check versions.
- Gaps where nothing runs: waiting for a resource that is not traced, such as a
  connection pool, a thread pool or a lock.
- Timeouts at a round number (e.g. exactly 2500 ms): a client timeout cut the
  request; the callee may still be running.

## Find what slow requests share

`compare_attributes` with `cohort: "slow"` on the slow operation (and on the
slow downstream operation):

- `service.version` → a deploy or canary.
- `k8s.pod.name` or `k8s.node.name` → one bad pod or node.
- `cloud.availability_zone` → a zone-level problem (noisy neighbours, network).
- `server.address` / peer → one dependency.

If nothing stands out, the slowdown is uniform: think shared dependencies,
saturation or load.

## Check saturation

Latency rises sharply when something fills up. Check connection pool metrics
(used, pending, max), CPU and memory per pod, cache hit ratios and evictions,
and database load for the components on the slow path. See `saturation`.

## Confirm

Show that the slow hop explains the symptom: its added latency should account
for most of the alerted operation's added latency, and its onset should match.
